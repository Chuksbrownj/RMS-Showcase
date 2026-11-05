package ai

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
)

var aiTestDBCounter int

func newDeleteTestApp(t *testing.T) (*fiber.App, database.DB) {
	t.Helper()
	// A named in-memory database per test: `cache=shared` with the same empty
	// name hands every test the SAME database, so rows seeded by one test leak
	// into the next.
	aiTestDBCounter++
	dsn := fmt.Sprintf("file:ai_test_%d_%s?mode=memory&cache=shared", aiTestDBCounter, t.Name())
	opened, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	h := NewAIHandler(opened)
	app := fiber.New()
	app.Delete("/ai/conversations/:phone/messages/:messageID", h.DeleteMessage)
	app.Delete("/ai/conversations/:phone/messages", h.ClearConversation)
	return app, opened
}

func seedConversation(t *testing.T, db database.DB, phone string) {
	t.Helper()
	_, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, jid)
		VALUES (?, 'Test Customer', 'AI_HANDLING', 'third', 300, ?)`,
		phone, phone+"@s.whatsapp.net")
	if err != nil {
		t.Fatalf("seed conversation: %v", err)
	}
	for i, text := range []string{"first", "second", "third"} {
		if _, err := db.RawDB().Exec(`
			INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
			VALUES (?, ?, 0, ?, ?)`,
			"msg_"+phone+"_"+string(rune('a'+i)), phone, text, (i+1)*100); err != nil {
			t.Fatalf("seed message: %v", err)
		}
	}
}

func TestDeleteMessageRemovesOneAndRefreshesPreview(t *testing.T) {
	app, db := newDeleteTestApp(t)
	const phone = "2348000000001"
	seedConversation(t, db, phone)

	req := httptest.NewRequest("DELETE", "/ai/conversations/"+phone+"/messages/msg_"+phone+"_c", nil)
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}

	var body map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	// Staff must never be led to think the message was retracted for the customer.
	if body["deleted_for_everyone"] != false {
		t.Errorf("response must state the message was NOT deleted on WhatsApp, got %v", body["deleted_for_everyone"])
	}

	var remaining int
	_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM ai_messages WHERE phone = ?`, phone).Scan(&remaining)
	if remaining != 2 {
		t.Errorf("expected 2 messages left, got %d", remaining)
	}

	// The conversation preview must no longer advertise the deleted message.
	var preview string
	_ = db.RawDB().QueryRow(`SELECT last_message_text FROM ai_conversations WHERE phone = ?`, phone).Scan(&preview)
	if preview != "second" {
		t.Errorf("preview should fall back to the newest surviving message, got %q", preview)
	}
}

func TestDeleteMessageRejectsAnotherConversationsRow(t *testing.T) {
	app, db := newDeleteTestApp(t)
	seedConversation(t, db, "2348000000001")
	seedConversation(t, db, "2348000000002")

	// The message id exists, but under a different phone — deleting it through
	// this conversation must not touch it.
	req := httptest.NewRequest("DELETE", "/ai/conversations/2348000000001/messages/msg_2348000000002_a", nil)
	resp, _ := app.Test(req, -1)
	if resp.StatusCode != 404 {
		t.Fatalf("expected 404 for a message outside this conversation, got %d", resp.StatusCode)
	}

	var remaining int
	_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM ai_messages WHERE phone = ?`, "2348000000002").Scan(&remaining)
	if remaining != 3 {
		t.Errorf("the other conversation must be untouched, got %d messages", remaining)
	}
}

func TestClearConversationRemovesEverything(t *testing.T) {
	app, db := newDeleteTestApp(t)
	seedConversation(t, db, "2348000000001")
	seedConversation(t, db, "2348000000002")

	req := httptest.NewRequest("DELETE", "/ai/conversations/2348000000001/messages", nil)
	resp, _ := app.Test(req, -1)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}

	var msgs, convos int
	_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM ai_messages WHERE phone = ?`, "2348000000001").Scan(&msgs)
	_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM ai_conversations WHERE phone = ?`, "2348000000001").Scan(&convos)
	if msgs != 0 || convos != 1 {
		t.Errorf("messages should be gone and conversation reset, got %d messages / %d rows", msgs, convos)
	}

	// The other conversation must survive.
	_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM ai_messages WHERE phone = ?`, "2348000000002").Scan(&convos)
	if convos != 3 {
		t.Errorf("other conversation must be untouched, got %d messages", convos)
	}
}

func TestStatusUpdateNeverOpensAConversation(t *testing.T) {
	app, db := newDeleteTestApp(t)

	body, _ := json.Marshal(map[string]interface{}{
		"sessionId": "default_restaurant_line",
		"from":      "status@broadcast",
		"name":      "Some Contact",
		"text":      "My evening at the restaurant",
		"messageId": "ST1",
		"timestamp": 1234,
	})
	req := httptest.NewRequest("POST", "/api/v1/ai/incoming", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")

	// Register the real route so the handler under test runs.
	h := NewAIHandler(db)
	full := fiber.New()
	full.Post("/api/v1/ai/incoming", h.HandleIncomingMessage)
	resp, _ := full.Test(req, -1)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}

	var out map[string]interface{}
	_ = json.NewDecoder(resp.Body).Decode(&out)
	if out["handling"] != "IGNORED_STATUS" {
		t.Errorf("a status update must be ignored, got %v", out["handling"])
	}

	var count int
	_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM ai_conversations WHERE phone LIKE 'status%'`).Scan(&count)
	if count != 0 {
		t.Errorf("a status update must not create a conversation, found %d", count)
	}
	_ = app // keep the app referenced for the delete tests above
}
