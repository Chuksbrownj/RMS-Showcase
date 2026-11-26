package ai

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
)

func newCatchupTestApp(t *testing.T) (*fiber.App, database.DB) {
	t.Helper()
	aiTestDBCounter++
	dsn := fmt.Sprintf("file:ai_catchup_%d_%s?mode=memory&cache=shared", aiTestDBCounter, t.Name())
	opened, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	useStubBridge(t, http.StatusOK)
	h := NewAIHandler(opened)
	app := fiber.New()
	app.Post("/api/v1/ai/incoming", h.HandleIncomingMessage)
	app.Post("/api/v1/ai/outgoing", h.RecordOutgoing)
	app.Get("/api/v1/ai/conversations", h.GetConversations)
	app.Get("/api/v1/ai/unanswered-catchup", h.GetUnansweredCatchup)
	return app, opened
}

func TestOfflineLongClosureSyncUnansweredCatchup(t *testing.T) {
	app, db := newCatchupTestApp(t)
	defer db.Close()
	now := time.Now().Unix()

	// 1. Offline customer sent two messages 3 hours ago while app was closed;
	// synced on reopen with syncOnly=true.
	in1 := fmt.Sprintf(`{"from":"2348011112222@s.whatsapp.net","name":"Chidi","text":"Good afternoon","messageId":"off_1","timestamp":%d,"syncOnly":true}`, now-10800)
	resp1 := doJSONPost(t, app, "/api/v1/ai/incoming", in1)
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("incoming off_1 status = %d", resp1.StatusCode)
	}
	var r1Body map[string]interface{}
	_ = json.NewDecoder(resp1.Body).Decode(&r1Body)
	if r1Body["unanswered"] != true {
		t.Errorf("expected off_1 unanswered=true, got %#v", r1Body)
	}

	in2 := fmt.Sprintf(`{"from":"2348011112222@s.whatsapp.net","name":"Chidi","text":"Do you have Jollof Rice?","messageId":"off_2","timestamp":%d,"syncOnly":true}`, now-10790)
	resp2 := doJSONPost(t, app, "/api/v1/ai/incoming", in2)
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("incoming off_2 status = %d", resp2.StatusCode)
	}

	// 2. Unread count must reflect the newly synced unanswered messages so the UI surfaces them immediately.
	convos := fetchUnreadConvos(t, app)
	if len(convos) != 1 || convos[0].UnreadCount != 2 {
		t.Fatalf("expected UnreadCount=2 for Chidi's unanswered offline messages, got %+v", convos)
	}

	// 3. Another customer already got a reply AFTER their message — must NOT appear in catch-up.
	inAnswered := fmt.Sprintf(`{"from":"2348099998888@s.whatsapp.net","name":"Ngozi","text":"Are you open?","messageId":"ans_in_1","timestamp":%d,"syncOnly":true}`, now-7200)
	doJSONPost(t, app, "/api/v1/ai/incoming", inAnswered)
	outAnswered := fmt.Sprintf(`{"to":"2348099998888@s.whatsapp.net","source":"ai","messageId":"ans_out_1","timestamp":%d,"text":"Yes, we are open!"}`, now-7100)
	doJSONPost(t, app, "/api/v1/ai/outgoing", outAnswered)

	// 4. Another customer is in STAFF_HANDLING — must NOT appear in AI catch-up.
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, unread_count)
		VALUES ('2348055556666', 'Staff Guest', 'STAFF_HANDLING', 'Call me', ?, 1)`, now-3600); err != nil {
		t.Fatalf("seed staff convo: %v", err)
	}
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp, source_role)
		VALUES ('staff_in_1', '2348055556666', 0, 'Call me', ?, 'customer')`, now-3600); err != nil {
		t.Fatalf("seed staff msg: %v", err)
	}

	// 5. Query unanswered-catchup endpoint.
	req := httptest.NewRequest("GET", "/api/v1/ai/unanswered-catchup", nil)
	cResp, err := app.Test(req)
	if err != nil || cResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /unanswered-catchup failed: err=%v resp=%v", err, cResp)
	}
	var payload struct {
		Items []struct {
			Phone     string `json:"phone"`
			From      string `json:"from"`
			MessageID string `json:"message_id"`
			Text      string `json:"text"`
			Timestamp int64  `json:"timestamp"`
		} `json:"items"`
	}
	if err := json.NewDecoder(cResp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode catchup: %v", err)
	}
	if len(payload.Items) != 1 {
		t.Fatalf("expected exactly 1 unanswered catchup item (Chidi), got %d: %+v", len(payload.Items), payload.Items)
	}
	item := payload.Items[0]
	if item.Phone != "2348011112222" {
		t.Errorf("catchup Phone = %q, want 2348011112222", item.Phone)
	}
	if item.MessageID != "off_2" {
		t.Errorf("catchup MessageID = %q, want off_2", item.MessageID)
	}
	if !strings.Contains(item.Text, "Good afternoon") || !strings.Contains(item.Text, "Do you have Jollof Rice?") {
		t.Errorf("expected combined trailing texts, got %q", item.Text)
	}

	// 6. Once AI replies to Chidi, catch-up returns empty!
	replyChidi := fmt.Sprintf(`{"to":"2348011112222@s.whatsapp.net","source":"ai","messageId":"chidi_out_1","timestamp":%d,"text":"Yes! Jollof Rice is ready."}`, now)
	doJSONPost(t, app, "/api/v1/ai/outgoing", replyChidi)

	cResp2, err := app.Test(httptest.NewRequest("GET", "/api/v1/ai/unanswered-catchup", nil))
	if err != nil || cResp2.StatusCode != http.StatusOK {
		t.Fatalf("second catchup failed: %v", err)
	}
	var payload2 struct {
		Items []json.RawMessage `json:"items"`
	}
	_ = json.NewDecoder(cResp2.Body).Decode(&payload2)
	if len(payload2.Items) != 0 {
		t.Fatalf("expected 0 catchup items after AI reply, got %d", len(payload2.Items))
	}
}
