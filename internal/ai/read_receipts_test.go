package ai

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
)

// A read receipt tells a guest their message was seen. Getting it wrong in the
// permissive direction claims a person read something they did not; getting it
// wrong in the strict direction leaves a paying customer staring at grey ticks
// while the restaurant believes it has their order. Both are pinned here.

type stubBridge struct {
	calls []map[string]string
	// status, when non-zero, is returned instead of 200 so a refusal can be
	// exercised.
	status int
}

// useStubBridge points the handler at a stand-in bridge for the duration of a
// test and returns it for inspection.
func useStubBridge(t *testing.T, status int) *stubBridge {
	t.Helper()
	stub := &stubBridge{status: status}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		stub.calls = append(stub.calls, body)
		if stub.status != 0 && stub.status != http.StatusOK {
			w.WriteHeader(stub.status)
			_, _ = w.Write([]byte("bridge said no"))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))

	original := bridgeBaseURL
	bridgeBaseURL = srv.URL
	t.Cleanup(func() {
		bridgeBaseURL = original
		srv.Close()
	})
	return stub
}

func newReadTestApp(t *testing.T, status int) (*fiber.App, database.DB, *stubBridge) {
	t.Helper()
	aiTestDBCounter++
	dsn := fmt.Sprintf("file:ai_rr_%d_%s?mode=memory&cache=shared", aiTestDBCounter, t.Name())
	opened, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	stub := useStubBridge(t, status)
	h := NewAIHandler(opened)
	app := fiber.New()
	app.Post("/ai/outgoing", h.RecordOutgoing)
	app.Post("/ai/conversations/:phone/read", h.MarkConversationRead)
	return app, opened, stub
}

func postRead(t *testing.T, app *fiber.App, phone string) (int, bool) {
	t.Helper()
	resp := postJSON(t, app, "/ai/conversations/"+phone+"/read", "{}")
	var body struct {
		Marked bool `json:"marked"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&body)
	return resp.StatusCode, body.Marked
}

// lastGuestMessageID is what the handler is expected to pick.
func lastGuestMessageID(t *testing.T, db database.DB, phone string) string {
	t.Helper()
	var id string
	err := db.RawDB().QueryRow(`
		SELECT id FROM ai_messages
		WHERE phone = ? AND is_from_me = 0
		ORDER BY timestamp DESC, rowid DESC
		LIMIT 1`, phone).Scan(&id)
	if err != nil {
		t.Fatalf("read newest guest message: %v", err)
	}
	return id
}

// Staff opening a thread ticks the guest's newest message.
func TestMarkReadSendsTheNewestGuestMessage(t *testing.T) {
	app, db, stub := newReadTestApp(t, http.StatusOK)
	const p = "2348001110001"
	say(t, app, db, p, true, "what is on the menu")
	say(t, app, db, p, false, "hello, are you open?")

	code, marked := postRead(t, app, p)
	if code != 200 || !marked {
		t.Fatalf("mark read: HTTP %d marked=%v, want 200/true", code, marked)
	}
	if len(stub.calls) != 1 {
		t.Fatalf("bridge called %d times, want 1", len(stub.calls))
	}
	if got := stub.calls[0]["remoteJid"]; got != p+"@s.whatsapp.net" {
		t.Errorf("remoteJid = %q, want %q", got, p+"@s.whatsapp.net")
	}
	if got := stub.calls[0]["messageId"]; got != lastGuestMessageID(t, db, p) {
		t.Errorf("messageId = %q, want the guest's message id", got)
	}
}

// The receipt is for the newest *guest* message. Our own replies are the wrong
// key: ticking one marks nothing on the guest's phone.
func TestMarkReadUsesTheNewestGuestMessage(t *testing.T) {
	app, db, stub := newReadTestApp(t, http.StatusOK)
	const p = "2348001110002"

	say(t, app, db, p, false, "first")
	say(t, app, db, p, false, "second")
	say(t, app, db, p, true, "our reply, which is not the guest's message")
	say(t, app, db, p, false, "third")

	postRead(t, app, p)
	if len(stub.calls) != 1 {
		t.Fatalf("bridge called %d times, want 1", len(stub.calls))
	}
	if got, want := stub.calls[0]["messageId"], lastGuestMessageID(t, db, p); got != want {
		t.Errorf("messageId = %q, want %q", got, want)
	}
}

// A conversation holding only our own messages has nothing to acknowledge, and
// must not reach for the bridge at all.
func TestMarkReadWithNothingFromTheGuest(t *testing.T) {
	app, db, stub := newReadTestApp(t, http.StatusOK)
	const p = "2348001110003"
	say(t, app, db, p, true, "unprompted greeting")

	code, marked := postRead(t, app, p)
	if code != 200 {
		t.Fatalf("mark read: HTTP %d, want 200", code)
	}
	if marked {
		t.Error("marked = true with nothing from the guest")
	}
	if len(stub.calls) != 0 {
		t.Errorf("bridge was called %d times, want 0", len(stub.calls))
	}
}

// A number nobody has written to is not an error, it is a conversation that
// does not exist.
func TestMarkReadOnAnUnknownConversation(t *testing.T) {
	app, _, stub := newReadTestApp(t, http.StatusOK)
	code, marked := postRead(t, app, "2348001119999")
	if code != 200 || marked {
		t.Fatalf("unknown conversation: HTTP %d marked=%v, want 200/false", code, marked)
	}
	if len(stub.calls) != 0 {
		t.Errorf("bridge was called %d times, want 0", len(stub.calls))
	}
}

// The "@lid" form newer WhatsApp uses is the chat key, not the phone number, so
// the receipt has to go out against it or it reaches nobody.
func TestMarkReadUsesTheStoredJID(t *testing.T) {
	app, db, stub := newReadTestApp(t, http.StatusOK)
	const p = "2348001110004"
	say(t, app, db, p, false, "hello")
	if _, err := db.RawDB().Exec(
		`INSERT INTO ai_conversations (phone, customer_name, handling_state, jid)
		 VALUES (?, 'Guest', 'STAFF_HANDLING', ?)`,
		p, p+"@lid"); err != nil {
		t.Fatalf("seed conversation: %v", err)
	}

	postRead(t, app, p)
	if len(stub.calls) != 1 {
		t.Fatalf("bridge called %d times, want 1", len(stub.calls))
	}
	if got := stub.calls[0]["remoteJid"]; got != p+"@lid" {
		t.Errorf("remoteJid = %q, want the stored @lid key", got)
	}
}

// A conversation created by an outgoing message before any inbound one arrived
// can carry a bare number instead of a JID. A receipt addressed to a bare
// number reaches no chat, so it has to be rebuilt rather than trusted.
func TestMarkReadRebuildsABareStoredJID(t *testing.T) {
	app, db, stub := newReadTestApp(t, http.StatusOK)
	const p = "2348001110006"
	say(t, app, db, p, false, "hello")
	if _, err := db.RawDB().Exec(
		`UPDATE ai_conversations SET jid = ? WHERE phone = ?`, p, p); err != nil {
		t.Fatalf("seed bare jid: %v", err)
	}

	postRead(t, app, p)
	if len(stub.calls) != 1 {
		t.Fatalf("bridge called %d times, want 1", len(stub.calls))
	}
	if got := stub.calls[0]["remoteJid"]; got != p+"@s.whatsapp.net" {
		t.Errorf("remoteJid = %q, want %q - a bare number addresses no chat",
			got, p+"@s.whatsapp.net")
	}
}

// If the bridge refuses, staff must be told the receipt did not go out rather
// than shown a cheerful success while the guest still sees grey ticks.
func TestMarkReadReportsABridgeRefusal(t *testing.T) {
	app, db, _ := newReadTestApp(t, http.StatusInternalServerError)
	const p = "2348001110005"
	say(t, app, db, p, false, "hello")

	resp := postJSON(t, app, "/ai/conversations/"+p+"/read", "{}")
	if resp.StatusCode == 200 {
		t.Error("a bridge refusal surfaced as HTTP 200; staff would think it worked")
	}
}
