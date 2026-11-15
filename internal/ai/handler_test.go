package ai

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

func TestIsWhatsAppStatusJID(t *testing.T) {
	status := []string{
		"status@broadcast",
		"STATUS@BROADCAST",
		"status@broadcast:1",
	}
	for _, jid := range status {
		if !isWhatsAppStatusJID(jid) {
			t.Errorf("%q is a status broadcast and must be filtered", jid)
		}
	}

	people := []string{
		"2348121266163@s.whatsapp.net",
		"2348121266163@lid",
		"120363000000000000@g.us",
		"21685591875726@lid",
		"",
	}
	for _, jid := range people {
		if isWhatsAppStatusJID(jid) {
			t.Errorf("%q is a real conversation and must NOT be filtered", jid)
		}
	}
}

func TestNormalizeAIPhone(t *testing.T) {
	cases := map[string]string{
		"+2348121266163":               "2348121266163",
		"2348121266163":                "2348121266163",
		"2348121266163@s.whatsapp.net": "2348121266163",
		"2348121266163@lid":            "2348121266163",
		"21685591875726@lid:12":        "21685591875726",
	}
	for in, want := range cases {
		if got := normalizeAIPhone(in); got != want {
			t.Errorf("normalizeAIPhone(%q)=%q, want %q", in, got, want)
		}
	}
}

func TestPostConfirmationCasualAckDoesNotTriggerAIToolLoopAndPreservesAIHandling(t *testing.T) {
	app, db := newHandoverTestApp(t)
	app.Post("/api/v1/ai/incoming", NewAIHandler(db, nil).HandleIncomingMessage)
	now := time.Now().Unix()
	phone := "2348071637848"

	if err := db.PersistOrder(&models.MasterOrder{
		OrderID:     "5838BD",
		OrderType:   "DELIVERY",
		WorkspaceID: models.WorkspaceRestaurant,
		TableLabel:  "Delivery: Success (080716378484) - 2, Iya Road, off Oshin Bus Stop, Ipaja, Lagos, Landmark: Oshin Bus Stop, Gate irons",
		Items: []models.OrderItem{
			{ItemID: "item_rice", Name: "3RICE 2CHICKEN 2PLANTAIN", Quantity: 3, UnitPrice: 5000, EntityID: models.EntityRestaurant},
			{ItemID: "item_suya", Name: "Suya", Quantity: 1, UnitPrice: 12, EntityID: models.EntityRestaurant},
		},
		Subtotal:    15012,
		Total:       16812,
		Status:      models.OrderStatusPending,
		ServerNotes: "Rider: atiku (08121266163)",
	}); err != nil {
		t.Fatalf("persist order: %v", err)
	}

	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, staged_order_id, linked_order_id, order_stage, last_message_text, last_message_at, jid)
		VALUES (?, 'Success', 'AI_HANDLING', '5838BD', '5838BD', 'CONFIRMED', 'Your order #5838BD is on its way.', ?, '2348071637848@s.whatsapp.net')`,
		phone, now-30)
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES ('m_confirm', ?, 1, 'Payment confirmed! ✅\nYour order #5838BD is now being prepared for dispatch.', ?),
		       ('m_rider', ?, 1, 'Your order #5838BD is on its way.\n\nRider: atiku\nPhone: 08121266163\n\nThe rider will call you when they arrive. Thank you for ordering with UJ Kitchen and Bar.', ?)`,
		phone, now-60, phone, now-30)

	// 1. Customer replies "Ok" after rider dispatch -> must NOT forward to AI agent, while keeping conversation in AI_HANDLING.
	ackBody := `{"from":"2348071637848@s.whatsapp.net","pushName":"Success","text":"Ok","messageId":"m_ok_1","timestamp":` + jsonNumber(now) + `}`
	req1 := httptest.NewRequest("POST", "/api/v1/ai/incoming", bytes.NewBufferString(ackBody))
	req1.Header.Set("Content-Type", "application/json")
	resp1, err := app.Test(req1)
	if err != nil {
		t.Fatalf("POST /api/v1/ai/incoming (Ok): %v", err)
	}
	var out1 map[string]interface{}
	_ = json.NewDecoder(resp1.Body).Decode(&out1)
	if got, _ := out1["handling"].(string); got != "STAFF_HANDLING" {
		t.Errorf("handling for bare 'Ok' after rider dispatch = %q, want STAFF_HANDLING (suppress AI tool loop)", got)
	}

	var savedHandling string
	_ = db.RawDB().QueryRow(`SELECT handling_state FROM ai_conversations WHERE phone = ?`, phone).Scan(&savedHandling)
	if savedHandling != "AI_HANDLING" {
		t.Errorf("persisted handling_state = %q, want AI_HANDLING preserved for future questions", savedHandling)
	}

	// 2. Customer asks a real follow-up question -> forwarded with rich live AI context so AI knows payment is confirmed & rider is dispatched.
	followBody := `{"from":"2348071637848@s.whatsapp.net","pushName":"Success","text":"Please tell the rider to call when at the gate","messageId":"m_q_2","timestamp":` + jsonNumber(now+10) + `}`
	req2 := httptest.NewRequest("POST", "/api/v1/ai/incoming", bytes.NewBufferString(followBody))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := app.Test(req2)
	if err != nil {
		t.Fatalf("POST /api/v1/ai/incoming (question): %v", err)
	}
	var out2 map[string]interface{}
	_ = json.NewDecoder(resp2.Body).Decode(&out2)
	if got, _ := out2["handling"].(string); got != "AI_HANDLING" {
		t.Errorf("handling for real follow-up question = %q, want AI_HANDLING", got)
	}
	aiCtx, _ := out2["ai_context"].(string)
	for _, want := range []string{"#5838BD", "ALREADY PAID, CONFIRMED, AND DISPATCHED", "Rider: atiku", "NEVER call create_order"} {
		if !strings.Contains(aiCtx, want) {
			t.Errorf("expected ai_context to contain %q, got: %s", want, aiCtx)
		}
	}
}

func TestGetConversationsSelfHealsUnpaidLinkedOrderModalAndAllowsConfirmPayment(t *testing.T) {
	_ = useStubBridge(t, 0)
	app, db := newHandoverTestApp(t)
	h := NewAIHandler(db)
	app.Get("/api/v1/ai/conversations", h.GetConversations)
	app.Post("/api/v1/ai/conversations/:phone/confirm-payment", h.ConfirmStagedOrderPayment)

	// Seed an unpaid PENDING order (#LRQPBB) that got linked to linked_order_id without staged_order_id
	if err := db.PersistOrder(&models.MasterOrder{
		OrderID:     "LRQPBB",
		OrderType:   "DINE_IN",
		WorkspaceID: models.WorkspaceRestaurant,
		TableID:     "tbl_01",
		TableLabel:  "Table 01",
		Items: []models.OrderItem{
			{ItemID: "pepsi", Name: "Pepsi", Quantity: 2, UnitPrice: 700, EntityID: models.EntityRestaurant},
		},
		Subtotal:  1400,
		Total:     1400,
		Status:    models.OrderStatusPending,
		CreatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("persist LRQPBB: %v", err)
	}

	phone := "21685591875726"
	now := time.Now().Unix()
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, staged_order_id, linked_order_id, order_stage, last_message_text, last_message_at, jid)
		VALUES (?, 'Guest', 'AI_HANDLING', '', 'LRQPBB', '', 'can see any billl yet', ?, '21685591875726@lid')`,
		phone, now)

	req := httptest.NewRequest("GET", "/api/v1/ai/conversations", nil)
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("GET /api/v1/ai/conversations: %v", err)
	}
	var convos []models.AIConversation
	if err := json.NewDecoder(resp.Body).Decode(&convos); err != nil {
		t.Fatalf("decode conversations: %v", err)
	}
	if len(convos) != 1 {
		t.Fatalf("expected 1 conversation, got %d", len(convos))
	}
	if convos[0].StagedOrderID != "LRQPBB" || convos[0].OrderStage != "AWAITING_CHARGES" || convos[0].StagedOrder == nil {
		t.Fatalf("expected self-healed StagedOrderID=LRQPBB, OrderStage=AWAITING_CHARGES, non-nil StagedOrder; got (%q, %q, %v)",
			convos[0].StagedOrderID, convos[0].OrderStage, convos[0].StagedOrder)
	}

	// Staff can now confirm payment on LRQPBB
	confirmReq := httptest.NewRequest("POST", "/api/v1/ai/conversations/"+phone+"/confirm-payment", bytes.NewBufferString(`{"payment_method":"WhatsApp Transfer"}`))
	confirmReq.Header.Set("Content-Type", "application/json")
	confirmResp, err := app.Test(confirmReq)
	if err != nil {
		t.Fatalf("POST confirm-payment: %v", err)
	}
	if confirmResp.StatusCode != 200 {
		t.Fatalf("confirm-payment status = %d, want 200", confirmResp.StatusCode)
	}
	var txCount int
	_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = 'LRQPBB'`).Scan(&txCount)
	if txCount != 1 {
		t.Errorf("transactions count for LRQPBB = %d, want 1", txCount)
	}
}

func TestSearchMessagesMatchesCanonicalConversations(t *testing.T) {
	app, db := newHandoverTestApp(t)
	h := NewAIHandler(db)
	app.Get("/api/v1/ai/search", h.SearchMessages)

	now := time.Now().Unix()
	// Conversation keyed by LID with real_phone alias + regular JID conversation
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, real_phone, jid, last_message_text, last_message_at)
		VALUES ('21685591875726', 'Roy', 'AI_HANDLING', '2348076179660', '21685591875726@lid', 'Thank you', ?),
		       ('2348011112222', 'Ada', 'AI_HANDLING', '', '2348011112222@s.whatsapp.net', 'Okay see you', ?)`,
		now, now-10)
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES ('m1', '21685591875726', 0, 'Please send 2 plates of smoky jollof rice', ?),
		       ('m2', '2348076179660', 1, 'Sure, delivering to Ipaja Ayobo', ?),
		       ('m3', '2348011112222', 0, 'Do you have cold star beer?', ?)`,
		now-60, now-30, now-20)

	req := httptest.NewRequest("GET", "/api/v1/ai/search?q=Ipaja", nil)
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("GET /api/v1/ai/search: %v", err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("search status = %d, want 200", resp.StatusCode)
	}
	var out struct {
		Query   string `json:"query"`
		Matches []struct {
			Phone     string `json:"phone"`
			MessageID string `json:"message_id"`
			Text      string `json:"text"`
		} `json:"matches"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode search response: %v", err)
	}
	if len(out.Matches) != 1 || out.Matches[0].Phone != "21685591875726" {
		t.Fatalf("expected canonical phone 21685591875726 for Ipaja match, got %+v", out.Matches)
	}
}

func jsonNumber(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}
