package ai

import (
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

func TestRecordOutgoing_PhoneSyncsTextAndMediaToCanonicalConversation(t *testing.T) {
	app, db := newHandoverTestApp(t)
	defer db.Close()

	phone := "2348099988877"
	lid := "78576628052161@lid"
	now := time.Now().Unix()

	_, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, jid, real_phone)
		VALUES (?, 'Amaka', 'AI_HANDLING', 'Hello', ?, ?, ?)`,
		phone, now-60, lid, phone)
	if err != nil {
		t.Fatalf("seed conversation: %v", err)
	}

	tinyPNG := base64.StdEncoding.EncodeToString([]byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A})
	payload := map[string]interface{}{
		"sessionId":   "default",
		"to":          lid,
		"phoneNumber": phone,
		"text":        "Yes we have Egusi and Pounded Yam right now",
		"messageId":   "wa_phone_msg_1",
		"timestamp":   now,
		"source":      "phone",
		"media": map[string]interface{}{
			"mimetype": "image/png",
			"base64":   tinyPNG,
			"filename": "menu.png",
		},
	}
	raw, _ := json.Marshal(payload)
	mustOK(t, postJSON(t, app, "/ai/outgoing", string(raw)), "record phone outgoing")

	var savedPhone, savedText, savedMedia string
	var isFromMe bool
	err = db.RawDB().QueryRow(`
		SELECT phone, is_from_me, text, COALESCE(media_url, '')
		FROM ai_messages WHERE id = 'wa_phone_msg_1'`).Scan(&savedPhone, &isFromMe, &savedText, &savedMedia)
	if err != nil {
		t.Fatalf("query saved message: %v", err)
	}
	if savedMedia != "" {
		diskPath := strings.TrimPrefix(savedMedia, "/")
		t.Cleanup(func() { _ = os.Remove(filepath.FromSlash(diskPath)) })
	}
	if savedPhone != phone {
		t.Errorf("saved phone = %q, want canonical %q", savedPhone, phone)
	}
	if !isFromMe {
		t.Errorf("is_from_me = false, want true")
	}
	if savedText != "Yes we have Egusi and Pounded Yam right now" {
		t.Errorf("saved text = %q", savedText)
	}
	if !strings.HasPrefix(savedMedia, "/media/receipts/") {
		t.Errorf("saved media_url = %q, want /media/receipts/...", savedMedia)
	}

	// Duplicate echo from WhatsApp with different stanza ID within 30s must be ignored.
	echoPayload := map[string]interface{}{
		"to":          phone + "@s.whatsapp.net",
		"text":        "Yes we have Egusi and Pounded Yam right now",
		"messageId":   "wa_phone_msg_echo_999",
		"timestamp":   now + 2,
		"source":      "phone",
	}
	echoRaw, _ := json.Marshal(echoPayload)
	mustOK(t, postJSON(t, app, "/ai/outgoing", string(echoRaw)), "record duplicate phone echo")

	var msgCount int
	_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM ai_messages WHERE phone = ?`, phone).Scan(&msgCount)
	if msgCount != 1 {
		t.Errorf("expected 1 message after echo suppression, got %d", msgCount)
	}

	// Older offline append message must record in history without overwriting newer preview.
	olderPayload := map[string]interface{}{
		"to":        phone + "@s.whatsapp.net",
		"text":      "Earlier phone reply",
		"messageId": "wa_phone_msg_old_0",
		"timestamp": now - 120,
		"source":    "phone",
	}
	olderRaw, _ := json.Marshal(olderPayload)
	mustOK(t, postJSON(t, app, "/ai/outgoing", string(olderRaw)), "record older phone outgoing")

	var lastText string
	_ = db.RawDB().QueryRow(`SELECT last_message_text FROM ai_conversations WHERE phone = ?`, phone).Scan(&lastText)
	if lastText != "Yes we have Egusi and Pounded Yam right now" {
		t.Errorf("older message overwrote last_message_text: got %q", lastText)
	}

	// Source "staff" still skipped here (recorded by SendMessage).
	staffResp := postJSON(t, app, "/ai/outgoing", `{"to":"`+phone+`","text":"Staff msg","messageId":"staff_1","timestamp":1,"source":"staff"}`)
	mustOK(t, staffResp, "staff echo")
	var staffOut map[string]interface{}
	_ = json.NewDecoder(staffResp.Body).Decode(&staffOut)
	if recorded, _ := staffOut["recorded"].(bool); recorded {
		t.Errorf("expected staff source not to be re-recorded by RecordOutgoing")
	}
}

func TestBuildLiveAIContext_IncludesRecentTranscriptAndMenuSegments(t *testing.T) {
	db := newAICancelTestDB(t)
	defer db.Close()

	h := &AIHandler{db: db}
	phone := "2348011122233"
	now := time.Now().Unix()

	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state)
		VALUES (?, 'Chidi', 'AI_HANDLING')`, phone)

	// Seed multi-turn history including customer, phone/staff reply, and current message (to exclude).
	msgs := []struct {
		id     string
		fromMe int
		text   string
		ts     int64
	}{
		{"m1", 0, "Good afternoon, I am outside the restaurant", now - 40},
		{"m2", 1, "Welcome back! Would you like to see our food menu?", now - 30},
		{"m3", 0, "Yes please send me the full menu in segments", now - 10},
		{"m_curr", 0, "send menu", now},
	}
	for _, m := range msgs {
		_, err := db.RawDB().Exec(`INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp) VALUES (?, ?, ?, ?, ?)`,
			m.id, phone, m.fromMe, m.text, m.ts)
		if err != nil {
			t.Fatalf("seed message %s: %v", m.id, err)
		}
	}

	// Seed categorized inventory items.
	items := []models.InventoryRecord{
		{ItemID: "i_eba", Name: "Eba", EntityID: "RESTAURANT", ProductGroup: "FOOD", Quantity: 10, SellingPriceCents: 100000},
		{ItemID: "i_jollof", Name: "Jollof Rice", EntityID: "RESTAURANT", ProductGroup: "FOOD", Quantity: 10, SellingPriceCents: 250000},
		{ItemID: "i_egusi", Name: "Egusi Soup", EntityID: "RESTAURANT", ProductGroup: "FOOD", Quantity: 10, SellingPriceCents: 300000},
		{ItemID: "i_beef", Name: "Peppered Beef", EntityID: "RESTAURANT", ProductGroup: "FOOD", Quantity: 10, SellingPriceCents: 200000},
		{ItemID: "i_moi", Name: "Moi Moi", EntityID: "RESTAURANT", ProductGroup: "FOOD", Quantity: 10, SellingPriceCents: 120000},
		{ItemID: "i_dodo", Name: "Fried Plantain", EntityID: "RESTAURANT", ProductGroup: "FOOD", Quantity: 10, SellingPriceCents: 100000},
	}
	for _, it := range items {
		if err := db.UpsertInventory(it); err != nil {
			t.Fatalf("seed inventory %s: %v", it.ItemID, err)
		}
	}

	ctx := h.buildLiveAIContext(phone, "m_curr", "Can you send me your menu please?")

	for _, want := range []string{
		"Recent Conversation History",
		"Customer: Good afternoon, I am outside the restaurant",
		"Restaurant/AI: Welcome back! Would you like to see our food menu?",
		"Menu Segmentation Guide",
		"*Swallow*:",
		"Eba",
		"*Rice & Pasta*:",
		"Jollof Rice",
		"*Soup & Stews*:",
		"Egusi Soup",
		"*Protein*:",
		"Peppered Beef",
		"*Sides & Extras*:",
		"Moi Moi",
		"Fried Plantain",
	} {
		if !strings.Contains(ctx, want) {
			t.Errorf("expected context to contain %q, got:\n%s", want, ctx)
		}
	}
	if strings.Contains(ctx, "- Customer: send menu") {
		t.Errorf("context must exclude currentMsgID m_curr from history, got:\n%s", ctx)
	}

	// Dummy check so httptest import isn't unused if edited later
	_ = httptest.NewRequest("GET", "/", nil)
}
