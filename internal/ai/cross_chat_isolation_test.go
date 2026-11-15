package ai

import (
	"strings"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

func seedMenuItemForAITest(t *testing.T, db database.DB, id, name string) {
	t.Helper()
	if _, err := db.RawDB().Exec(`
		INSERT OR REPLACE INTO inventory (item_id, name, entity_id, product_group, selling_price_cents, quantity)
		VALUES (?, ?, 'RESTAURANT', 'FOOD', 350000, 25)`, id, name); err != nil {
		t.Fatalf("seed inventory item %s: %v", id, err)
	}
}

func TestConcurrentChuksAndRoyOrderResolutionByCluesAndAmbiguity(t *testing.T) {
	_, db := newHandoverTestApp(t)
	seedMenuItemForAITest(t, db, "item_catfish", "Barbecue Catfish")
	seedMenuItemForAITest(t, db, "item_suya", "Suya Beef")

	chuksPhone := "2348011111111"
	royPhone := "2348022222222"
	now := time.Now().Unix()

	seedIncoming(t, db, chuksPhone, now-2, "Please give me 2 barbecue catfish for delivery")
	seedIncoming(t, db, royPhone, now-1, "I want 1 suya beef")

	if got := ResolveActiveConversationPhoneForOrder(db, "DELIVERY", []models.OrderItemRequest{
		{ItemID: "item_catfish", Quantity: 2},
	}); got != chuksPhone {
		t.Errorf("catfish order resolved to %q, want Chuks (%s)", got, chuksPhone)
	}

	if got := ResolveActiveConversationPhoneForOrder(db, "DELIVERY", []models.OrderItemRequest{
		{ItemID: "item_suya", Quantity: 1},
	}); got != royPhone {
		t.Errorf("suya order resolved to %q, want Roy (%s)", got, royPhone)
	}

	// Ambiguous concurrent chats with no distinctive clues must refuse to guess.
	_, dbAmbig := newHandoverTestApp(t)
	seedIncoming(t, dbAmbig, chuksPhone, now-2, "yes go ahead")
	seedIncoming(t, dbAmbig, royPhone, now-1, "yes please")

	if got := ResolveActiveConversationPhoneForOrder(dbAmbig, "", []models.OrderItemRequest{
		{Name: "Bottled Water", Quantity: 1},
	}); got != "" {
		t.Errorf("ambiguous concurrent chats resolved to %q, want empty refusal", got)
	}
	if !HasAnyRecentConversation(dbAmbig) {
		t.Errorf("HasAnyRecentConversation = false, want true when active concurrent chats exist")
	}
}

func TestCrossChatOrderGuardsRejectStrayOperations(t *testing.T) {
	chuksPhone := "2348011111111"
	royPhone := "2348022222222"

	app, db, stub := newStagedDeliveryApp(t, "ORDCHK", models.OrderStatusStaged)
	h := NewAIHandler(db)
	app.Post("/ai/outgoing", h.RecordOutgoing)
	app.Get("/ai/conversations", h.GetConversations)
	app.Post("/ai/conversations/:phone/resend-bill", h.ResendStagedBill)
	app.Post("/ai/conversations/:phone/reject-payment", h.RejectStagedOrderPayment)

	// Wire Chuks as canonical owner via ai_conversations and ai_conversation_orders, and remove seeded stagedTestPhone.
	_, _ = db.RawDB().Exec(`DELETE FROM ai_conversations WHERE phone = ?`, stagedTestPhone)
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversations
			(phone, customer_name, handling_state, workspace_id, staged_order_id, linked_order_id, order_stage, last_message_text, last_message_at)
		VALUES (?, 'Chuks', 'STAFF_HANDLING', 'RESTAURANT', 'ORDCHK', 'ORDCHK', 'AWAITING_PAYMENT', 'Sent receipt', unixepoch())`,
		chuksPhone)
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversation_orders (phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, 'ORDCHK', 'RESTAURANT', 5000, 'STAGED', unixepoch())`,
		chuksPhone); err != nil {
		t.Fatalf("seed ai_conversation_orders for Chuks: %v", err)
	}

	// Roy has a concurrent active chat, initially clean.
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversations
			(phone, customer_name, handling_state, workspace_id, staged_order_id, linked_order_id, order_stage, last_message_text, last_message_at)
		VALUES (?, 'Roy', 'AI_HANDLING', 'RESTAURANT', '', '', '', 'Hello', unixepoch())`,
		royPhone)

	if owner := LookupOrderOwnerPhone(db, "ORDCHK"); owner != chuksPhone {
		t.Fatalf("LookupOrderOwnerPhone(ORDCHK) = %q, want %s", owner, chuksPhone)
	}
	if ownedByOther, owner := IsOrderOwnedByAnotherPhone(db, "ORDCHK", royPhone); !ownedByOther || owner != chuksPhone {
		t.Fatalf("IsOrderOwnedByAnotherPhone(ORDCHK, Roy) = (%v, %q), want (true, %s)", ownedByOther, owner, chuksPhone)
	}

	// Outgoing message to Roy that accidentally mentions #ORDCHK must NOT reassign link to Roy.
	resp := postStagedJSON(t, app, "/ai/outgoing",
		`{"to":"`+royPhone+`","text":"Checking update for #ORDCHK","source":"ai"}`)
	if resp.StatusCode != 200 {
		t.Fatalf("POST /ai/outgoing status = %d, want 200", resp.StatusCode)
	}
	var linkCountRoy int
	_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM ai_conversation_orders WHERE order_id = 'ORDCHK' AND phone = ?`, royPhone).Scan(&linkCountRoy)
	if linkCountRoy != 0 {
		t.Errorf("Roy linked to ORDCHK via outgoing text (%d rows), want 0", linkCountRoy)
	}

	// Even if Roy's staged_order_id row were accidentally poisoned to ORDCHK, endpoints + GetConversations must block cross-chat leak.
	_, _ = db.RawDB().Exec(`UPDATE ai_conversations SET staged_order_id = 'ORDCHK', order_stage = 'AWAITING_PAYMENT' WHERE phone = ?`, royPhone)

	convs := listConversations(t, app)
	for _, c := range convs {
		if c.Phone == royPhone && c.StagedOrderID == "ORDCHK" {
			t.Errorf("GetConversations left Chuks's ORDCHK attached to Roy's conversation")
		}
		if c.Phone == chuksPhone && c.StagedOrderID != "ORDCHK" {
			t.Errorf("GetConversations dropped Chuks's ORDCHK (got %q)", c.StagedOrderID)
		}
	}

	// Re-poison Roy's row and test explicit order_id targeting across every action endpoint.
	_, _ = db.RawDB().Exec(`UPDATE ai_conversations SET staged_order_id = 'ORDCHK', order_stage = 'AWAITING_PAYMENT' WHERE phone = ?`, royPhone)
	actions := []struct {
		path string
		body string
	}{
		{"/ai/conversations/" + royPhone + "/add-charges", `{"order_id":"ORDCHK","extra_charges":[]}`},
		{"/ai/conversations/" + royPhone + "/resend-bill", `{"order_id":"ORDCHK"}`},
		{"/ai/conversations/" + royPhone + "/confirm-payment", `{"order_id":"ORDCHK","payment_method":"Transfer"}`},
		{"/ai/conversations/" + royPhone + "/reject-payment", `{"order_id":"ORDCHK"}`},
		{"/ai/conversations/" + royPhone + "/delivered", `{}`},
		{"/ai/conversations/" + royPhone + "/delivery-address", `{"address":"10 Marina Road"}`},
		{"/ai/conversations/" + royPhone + "/rider", `{"name":"Musa","phone":"08031234567"}`},
	}
	for _, act := range actions {
		r := postStagedJSON(t, app, act.path, act.body)
		if r.StatusCode != 409 {
			t.Errorf("POST %s returned status %d, want 409 conflict on cross-chat order", act.path, r.StatusCode)
		}
	}
	if len(stub.calls) != 0 {
		t.Errorf("expected 0 WhatsApp bridge sends for blocked cross-chat actions, got %d: %+v", len(stub.calls), stub.calls)
	}

	// Live AI context for Roy must NEVER expose Chuks's ORDCHK order details.
	ctx := h.buildLiveAIContextWithScreenshot(royPhone, "m_roy", "What is my bill?", nil, "", 0)
	if strings.Contains(ctx, "Current Order Status") || strings.Contains(ctx, "5,000") {
		t.Errorf("Roy's AI context leaked Chuks's order ORDCHK:\n%s", ctx)
	}
	// Even if Roy's message literally mentions #ORDCHK, lookup must refuse because it belongs to Chuks.
	ctxMention := h.buildLiveAIContextWithScreenshot(royPhone, "m_roy2", "Status of #ORDCHK?", nil, "", 0)
	if strings.Contains(ctxMention, "Current Order Status") || strings.Contains(ctxMention, "5,000") {
		t.Errorf("Roy's AI context leaked Chuks's ORDCHK details when mentioned:\n%s", ctxMention)
	}

	// Confirming payment on Chuks's chat succeeds, messages Chuks only, and clears any stray staged_order_id on Roy.
	confirmResp := postStagedJSON(t, app, "/ai/conversations/"+chuksPhone+"/confirm-payment",
		`{"order_id":"ORDCHK","payment_method":"Transfer"}`)
	if confirmResp.StatusCode != 200 {
		t.Fatalf("Chuks confirm-payment status = %d, want 200", confirmResp.StatusCode)
	}
	if len(stub.calls) == 0 {
		t.Fatalf("expected WhatsApp bridge confirmation send to Chuks")
	}
	for _, call := range stub.calls {
		if call["to"] == royPhone || strings.Contains(call["to"], royPhone) {
			t.Errorf("payment confirmation was sent to Roy! call=%+v", call)
		}
	}
	var royStaged string
	_ = db.RawDB().QueryRow(`SELECT staged_order_id FROM ai_conversations WHERE phone = ?`, royPhone).Scan(&royStaged)
	if royStaged != "" {
		t.Errorf("Roy's stray staged_order_id = %q after Chuks confirmation, want empty", royStaged)
	}
}
