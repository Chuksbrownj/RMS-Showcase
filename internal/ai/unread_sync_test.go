package ai

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

func newUnreadTestApp(t *testing.T, bridgeStatus int) (*fiber.App, database.DB) {
	t.Helper()
	aiTestDBCounter++
	dsn := fmt.Sprintf("file:ai_unread_%d_%s?mode=memory&cache=shared", aiTestDBCounter, t.Name())
	opened, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	useStubBridge(t, bridgeStatus)
	h := NewAIHandler(opened)
	app := fiber.New()
	app.Post("/api/v1/ai/incoming", h.HandleIncomingMessage)
	app.Post("/api/v1/ai/outgoing", h.RecordOutgoing)
	app.Get("/api/v1/ai/conversations", h.GetConversations)
	app.Get("/api/v1/ai/conversations/:phone/messages", h.GetMessages)
	app.Post("/api/v1/ai/conversations/:phone/read", h.MarkConversationRead)
	return app, opened
}

func doJSONPost(t *testing.T, app *fiber.App, path, body string) *http.Response {
	t.Helper()
	req := httptest.NewRequest("POST", path, bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}
	return resp
}

func fetchUnreadConvos(t *testing.T, app *fiber.App) []models.AIConversation {
	t.Helper()
	req := httptest.NewRequest("GET", "/api/v1/ai/conversations", nil)
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("GET conversations: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET conversations status = %d", resp.StatusCode)
	}
	var out []models.AIConversation
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode conversations: %v", err)
	}
	return out
}

func TestIncomingMessageIncrementsUnreadAndSortsToTop(t *testing.T) {
	app, db := newUnreadTestApp(t, http.StatusOK)
	now := time.Now().Unix()

	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, needs_handover, unread_count)
		VALUES ('2348000001001', 'Old Handover', 'STAFF_HANDLING', 'Needs help', ?, 1, 0)`, now-500); err != nil {
		t.Fatalf("seed handover convo: %v", err)
	}

	body1 := fmt.Sprintf(`{"from":"2348000002002@s.whatsapp.net","name":"Tunde","text":"Hello, are you open?","messageId":"msg_in_1","timestamp":%d}`, (now-10)*1000)
	resp1 := doJSONPost(t, app, "/api/v1/ai/incoming", body1)
	if resp1.StatusCode != http.StatusOK {
		t.Fatalf("incoming 1 status = %d", resp1.StatusCode)
	}

	respDup := doJSONPost(t, app, "/api/v1/ai/incoming", body1)
	if respDup.StatusCode != http.StatusOK {
		t.Fatalf("dup incoming status = %d", respDup.StatusCode)
	}

	body2 := fmt.Sprintf(`{"from":"2348000002002@s.whatsapp.net","name":"Tunde","text":"I want Jollof rice","messageId":"msg_in_2","timestamp":%d}`, now)
	resp2 := doJSONPost(t, app, "/api/v1/ai/incoming", body2)
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("incoming 2 status = %d", resp2.StatusCode)
	}

	convos := fetchUnreadConvos(t, app)
	if len(convos) < 2 {
		t.Fatalf("expected 2 conversations, got %d", len(convos))
	}
	if convos[0].Phone != "2348000002002" {
		t.Errorf("unread conversation should sort first ahead of read handover; got %q", convos[0].Phone)
	}
	if convos[0].UnreadCount != 2 {
		t.Errorf("unread_count = %d, want 2", convos[0].UnreadCount)
	}
	if convos[0].LastMessageAt > 1_000_000_000_000 {
		t.Errorf("last_message_at = %d looks like milliseconds, want Unix seconds", convos[0].LastMessageAt)
	}
}

func TestIncomingSyncOnlyDoesNotIncrementUnreadOrRegressPreview(t *testing.T) {
	app, _ := newUnreadTestApp(t, http.StatusOK)
	now := time.Now().Unix()

	liveBody := fmt.Sprintf(`{"from":"2348000003003@s.whatsapp.net","name":"Amaka","text":"Latest message","messageId":"msg_live_1","timestamp":%d}`, now)
	if resp := doJSONPost(t, app, "/api/v1/ai/incoming", liveBody); resp.StatusCode != http.StatusOK {
		t.Fatalf("live status = %d", resp.StatusCode)
	}

	histBody := fmt.Sprintf(`{"from":"2348000003003@s.whatsapp.net","name":"Amaka","text":"Older history message","messageId":"msg_hist_1","timestamp":%d,"syncOnly":true}`, now-3600)
	if resp := doJSONPost(t, app, "/api/v1/ai/incoming", histBody); resp.StatusCode != http.StatusOK {
		t.Fatalf("hist status = %d", resp.StatusCode)
	}

	convos := fetchUnreadConvos(t, app)
	if len(convos) != 1 {
		t.Fatalf("expected 1 convo, got %d", len(convos))
	}
	if convos[0].UnreadCount != 1 {
		t.Errorf("syncOnly history must not increment unread_count; got %d, want 1", convos[0].UnreadCount)
	}
	if convos[0].LastMessageText != "Latest message" {
		t.Errorf("last_message_text regressed to %q on older syncOnly message", convos[0].LastMessageText)
	}
}

func TestMarkReadAndPhoneReplyClearUnreadCount(t *testing.T) {
	app, _ := newUnreadTestApp(t, http.StatusOK)
	now := time.Now().Unix()

	body1 := fmt.Sprintf(`{"from":"2348000004004@s.whatsapp.net","name":"Emeka","text":"Can I order?","messageId":"msg_r_1","timestamp":%d}`, now-5)
	doJSONPost(t, app, "/api/v1/ai/incoming", body1)

	readResp := doJSONPost(t, app, "/api/v1/ai/conversations/2348000004004/read", "{}")
	if readResp.StatusCode != http.StatusOK {
		t.Fatalf("read status = %d", readResp.StatusCode)
	}

	convos := fetchUnreadConvos(t, app)
	if len(convos) == 0 || convos[0].UnreadCount != 0 {
		t.Fatalf("unread_count after read = %+v, want 0", convos)
	}

	body2 := fmt.Sprintf(`{"from":"2348000004004@s.whatsapp.net","name":"Emeka","text":"Hello?","messageId":"msg_r_2","timestamp":%d}`, now-1)
	doJSONPost(t, app, "/api/v1/ai/incoming", body2)

	phoneOut := fmt.Sprintf(`{"to":"2348000004004@s.whatsapp.net","source":"phone","messageId":"msg_out_1","timestamp":%d,"text":"Yes, sending menu now!"}`, now)
	doJSONPost(t, app, "/api/v1/ai/outgoing", phoneOut)

	convos2 := fetchUnreadConvos(t, app)
	if convos2[0].UnreadCount != 0 {
		t.Errorf("unread_count after phone reply = %d, want 0", convos2[0].UnreadCount)
	}
	if !convos2[0].LastMessageFromMe {
		t.Errorf("last_message_is_from_me = false after phone reply, want true")
	}
}
