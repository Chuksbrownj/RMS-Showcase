package ai

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

// newHandoverTestApp wires the routes a handover travels through, against a
// real migrated database — the flag has to survive the schema migration and the
// SQL, not just the string matching.
func newHandoverTestApp(t *testing.T) (*fiber.App, database.DB) {
	t.Helper()
	aiTestDBCounter++
	dsn := fmt.Sprintf("file:ai_ho_%d_%s?mode=memory&cache=shared", aiTestDBCounter, t.Name())
	opened, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	h := NewAIHandler(opened)
	app := fiber.New()
	app.Post("/ai/outgoing", h.RecordOutgoing)
	app.Get("/ai/conversations", h.GetConversations)
	app.Post("/ai/conversations/:phone/handover", h.RaiseHandover)
	app.Post("/ai/conversations/:phone/handover/acknowledge", h.ClearHandover)
	app.Post("/ai/conversations/:phone/state", h.SetHandlingState)
	return app, opened
}

func postJSON(t *testing.T, app *fiber.App, path, body string) *http.Response {
	t.Helper()
	req := httptest.NewRequest("POST", path, bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, 10000)
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}
	return resp
}

func mustOK(t *testing.T, resp *http.Response, what string) {
	t.Helper()
	if resp.StatusCode != 200 {
		t.Fatalf("%s: HTTP %d", what, resp.StatusCode)
	}
}

func listConversations(t *testing.T, app *fiber.App) []models.AIConversation {
	t.Helper()
	req := httptest.NewRequest("GET", "/ai/conversations", nil)
	resp, err := app.Test(req, 10000)
	if err != nil {
		t.Fatalf("list conversations: %v", err)
	}
	mustOK(t, resp, "list conversations")
	var out []models.AIConversation
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode conversations: %v", err)
	}
	return out
}

func findConvo(t *testing.T, convos []models.AIConversation, phone string) models.AIConversation {
	t.Helper()
	for _, c := range convos {
		if c.Phone == phone {
			return c
		}
	}
	t.Fatalf("conversation %s not found", phone)
	return models.AIConversation{}
}

// A payment hand-off is the single most important signal on this screen: the
// guest is waiting for a person to come and take money, and nothing else tells
// staff that has happened.
func TestOutgoingPaymentHandoffRaisesTheFlag(t *testing.T) {
	app, _ := newHandoverTestApp(t)

	body := `{"to":"2348000000001","source":"agent","timestamp":1,` +
		`"text":"Your order AB12CD is placed. Payment is taken by a member of staff at your table when it arrives."}`
	mustOK(t, postJSON(t, app, "/ai/outgoing", body), "record outgoing")

	c := findConvo(t, listConversations(t, app), "2348000000001")
	if !c.NeedsHandover {
		t.Fatal("a payment hand-off must raise the handover flag")
	}
	if c.HandoverReason == "" {
		t.Error("staff need to be told why they are being called")
	}
	if c.HandoverAt == 0 {
		t.Error("the flag must be timestamped so a stale one can be recognised")
	}
}

// The flag is only worth having if it means something. Routine replies must
// leave it clear.
func TestOutgoingRoutineReplyLeavesTheFlagClear(t *testing.T) {
	app, _ := newHandoverTestApp(t)

	body := `{"to":"2348000000002","source":"agent","timestamp":1,` +
		`"text":"Here is our menu: Suya N12, Smoked Bourbon Ribs N26. What can I get you?"}`
	mustOK(t, postJSON(t, app, "/ai/outgoing", body), "record outgoing")

	if c := findConvo(t, listConversations(t, app), "2348000000002"); c.NeedsHandover {
		t.Errorf("a menu reply must not raise a handover, got %q", c.HandoverReason)
	}
}

// Staff clicking "I've got it" has to actually clear it. A badge that cannot be
// dismissed is noise, and noise gets ignored.
func TestAcknowledgeClearsTheHandover(t *testing.T) {
	app, _ := newHandoverTestApp(t)

	mustOK(t, postJSON(t, app, "/ai/outgoing",
		`{"to":"2348000000003","source":"agent","timestamp":1,"text":"A member of staff will come to your table."}`),
		"record outgoing")

	if c := findConvo(t, listConversations(t, app), "2348000000003"); !c.NeedsHandover {
		t.Fatal("precondition: the flag should be raised")
	}

	mustOK(t, postJSON(t, app, "/ai/conversations/2348000000003/handover/acknowledge", `{}`), "acknowledge")

	c := findConvo(t, listConversations(t, app), "2348000000003")
	if c.NeedsHandover {
		t.Error("acknowledging must clear the flag")
	}
	if c.HandoverReason != "" || c.HandoverAt != 0 {
		t.Errorf("acknowledging must leave nothing behind, got reason=%q at=%d", c.HandoverReason, c.HandoverAt)
	}
}

// Taking the chat over IS the answer to a handover — it must not leave the
// badge lit, or the screen teaches staff to ignore it.
func TestTakingOverClearsTheHandover(t *testing.T) {
	app, _ := newHandoverTestApp(t)

	mustOK(t, postJSON(t, app, "/ai/outgoing",
		`{"to":"2348000000004","source":"agent","timestamp":1,"text":"Our staff will bring it over."}`),
		"record outgoing")

	mustOK(t, postJSON(t, app, "/ai/conversations/2348000000004/state", `{"state":"STAFF_HANDLING"}`), "take over")

	c := findConvo(t, listConversations(t, app), "2348000000004")
	if c.NeedsHandover {
		t.Error("taking the chat over must clear the handover flag")
	}
	if c.HandlingState != "STAFF_HANDLING" {
		t.Errorf("the state itself must still change, got %q", c.HandlingState)
	}
}

// Some situations cannot be detected from wording — a distressed guest, a
// complaint. The explicit route covers them.
func TestExplicitRaiseSetsAReason(t *testing.T) {
	app, _ := newHandoverTestApp(t)

	mustOK(t, postJSON(t, app, "/ai/conversations/2348000000005/handover",
		`{"reason":"Guest is upset about a wrong order"}`), "raise")

	c := findConvo(t, listConversations(t, app), "2348000000005")
	if !c.NeedsHandover {
		t.Fatal("an explicit raise must flag the conversation")
	}
	if c.HandoverReason != "Guest is upset about a wrong order" {
		t.Errorf("the reason must be preserved, got %q", c.HandoverReason)
	}
}

// The whole point is that staff notice. A request buried at the bottom of a
// list of quiet chats is a request that goes unanswered.
func TestHandoverConversationsSortToTheTop(t *testing.T) {
	app, _ := newHandoverTestApp(t)

	// Three routine chats, then the one that needs a person.
	for i, phone := range []string{"2348000000010", "2348000000011", "2348000000012"} {
		body := fmt.Sprintf(`{"to":"%s","source":"agent","timestamp":%d,"text":"Our menu today is on the screen."}`, phone, i+1)
		mustOK(t, postJSON(t, app, "/ai/outgoing", body), "record outgoing")
	}
	mustOK(t, postJSON(t, app, "/ai/outgoing",
		`{"to":"2348000000013","source":"agent","timestamp":9,"text":"Payment is taken by a member of staff."}`),
		"record outgoing")

	convos := listConversations(t, app)
	if len(convos) < 4 {
		t.Fatalf("expected at least 4 conversations, got %d", len(convos))
	}
	if !convos[0].NeedsHandover {
		t.Errorf("the handover must sort first, got %q (needs_handover=%v) at the top",
			convos[0].Phone, convos[0].NeedsHandover)
	}
}
