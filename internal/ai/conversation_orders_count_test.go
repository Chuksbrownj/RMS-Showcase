package ai

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

func TestGetConversations_CountsOnlyConfirmedOrDeliveredSuccessfulOrders(t *testing.T) {
	dsn := fmt.Sprintf("file:ai_succ_orders_%d?mode=memory&cache=shared", time.Now().UnixNano())
	db, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	phone := "2348076179660"
	_, err = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, workspace_id, last_message_text, last_message_at, updated_at)
		VALUES (?, 'Roy', 'AI_HANDLING', 'RESTAURANT', 'Ordered food', unixepoch(), unixepoch())`, phone)
	if err != nil {
		t.Fatalf("seed conversation: %v", err)
	}

	itemsJSON := `[{"item_id":"rice1","name":"Jollof Rice","unit_price":2500,"quantity":1,"entity_id":"RESTAURANT"}]`
	txItems := []models.TransactionItem{
		{ID: "rice1", Name: "Jollof Rice", Price: 2500, Quantity: 1, Subtotal: 2500, Entity: "RESTAURANT"},
	}
	now := time.Now().Unix()

	seedOrder := func(id, orderType, status string, total float64, linkedOffset int64) {
		t.Helper()
		_, e := db.RawDB().Exec(`
			INSERT INTO orders (order_id, workspace_id, order_type, table_label, items_json, total, status, created_at)
			VALUES (?, 'RESTAURANT', ?, ?, ?, ?, ?, datetime('now'))`,
			id, orderType, "Delivery: Roy ("+phone+") - 5 Halogen Street", itemsJSON, total, status)
		if e != nil {
			t.Fatalf("insert order %s: %v", id, e)
		}
		_, e = db.RawDB().Exec(`
			INSERT INTO ai_conversation_orders (phone, order_id, workspace_id, total, status, linked_at)
			VALUES (?, ?, 'RESTAURANT', ?, ?, ?)`,
			phone, id, total, status, now-linkedOffset)
		if e != nil {
			t.Fatalf("link order %s: %v", id, e)
		}
	}

	// 1. Cancelled order (even if a stale non-cancelled status was in ai_conversation_orders)
	seedOrder("FZXUFV", "DELIVERY", "CANCELLED", 2100, 600)
	if _, e := db.RawDB().Exec(`UPDATE ai_conversation_orders SET status = 'PENDING' WHERE order_id = 'FZXUFV'`); e != nil {
		t.Fatalf("update FZXUFV: %v", e)
	}

	// 2. Customer stalled before paying (AI_STAGED)
	seedOrder("VSY5LH", "DELIVERY", "AI_STAGED", 10000, 500)

	// 3. Unpaid PENDING WhatsApp order with 0 transactions (didn't go through / never confirmed)
	seedOrder("STALL1", "WALK_IN", "PENDING", 3500, 400)

	// 4. Paid then fully refunded order -> must NOT count
	seedOrder("RFND01", "WALK_IN", "PENDING", 4200, 300)
	if e := db.RecordTransaction(&models.Transaction{
		ID: "tx_rfnd", OrderID: "RFND01", WorkspaceID: "WHATSAPP", Timestamp: now - 300,
		Items: txItems, Subtotal: 4200, Tax: 0, Total: 4200, GrossAllocation: 4200, NetAmount: 4200, AmountPaid: 4200,
		RefundedAmount: 4200, PaymentMethod: "WhatsApp Transfer", OrderType: "WALK_IN",
		Waiter: "Staff", ServerStaffID: "s1", ServerRole: "ADMIN", Status: "REFUNDED",
	}); e != nil {
		t.Fatalf("record tx_rfnd: %v", e)
	}
	if e := db.RecordTransaction(&models.Transaction{
		ID: "ref_tx_rfnd", OrderID: "RFND01", WorkspaceID: "WHATSAPP", Timestamp: now - 290,
		Items: nil, Subtotal: -4200, Tax: 0, Total: -4200, GrossAllocation: -4200, NetAmount: -4200, AmountPaid: -4200,
		PaymentMethod: "WhatsApp Transfer", OrderType: "WALK_IN",
		Waiter: "Staff", ServerStaffID: "s1", ServerRole: "ADMIN", Status: "REFUNDED",
	}); e != nil {
		t.Fatalf("record ref_tx_rfnd: %v", e)
	}

	// 5. Successful Delivery order with confirmed payment (awaiting dispatch/delivery)
	seedOrder("PAIDD1", "DELIVERY", "PENDING", 6500, 200)
	if e := db.RecordTransaction(&models.Transaction{
		ID: "tx_paidd1", OrderID: "PAIDD1", WorkspaceID: "WHATSAPP", Timestamp: now - 200,
		Items: txItems, Subtotal: 6500, Tax: 0, Total: 6500, GrossAllocation: 6500, NetAmount: 6500, AmountPaid: 6500,
		PaymentMethod: "WhatsApp Transfer", OrderType: "DELIVERY",
		Waiter: "Staff", ServerStaffID: "s1", ServerRole: "ADMIN", Status: "COMPLETED",
	}); e != nil {
		t.Fatalf("record tx_paidd1: %v", e)
	}

	// 6. Successful Delivered / Fulfilled order
	seedOrder("DELV02", "DELIVERY", "FULFILLED", 8900, 100)
	if e := db.RecordTransaction(&models.Transaction{
		ID: "tx_delv02", OrderID: "DELV02", WorkspaceID: "WHATSAPP", Timestamp: now - 100,
		Items: txItems, Subtotal: 8900, Tax: 0, Total: 8900, GrossAllocation: 8900, NetAmount: 8900, AmountPaid: 8900,
		PaymentMethod: "WhatsApp Transfer", OrderType: "DELIVERY",
		Waiter: "Staff", ServerStaffID: "s1", ServerRole: "ADMIN", Status: "COMPLETED",
	}); e != nil {
		t.Fatalf("record tx_delv02: %v", e)
	}

	// 7. Customer who ONLY had cancelled & stalled orders
	phoneZero := "2348090001111"
	if _, e := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, workspace_id, last_message_text, last_message_at, updated_at)
		VALUES (?, 'Chisom', 'AI_HANDLING', 'RESTAURANT', 'Cancelled', unixepoch(), unixepoch())`, phoneZero); e != nil {
		t.Fatalf("seed Chisom: %v", e)
	}
	if _, e := db.RawDB().Exec(`
		INSERT INTO orders (order_id, workspace_id, order_type, total, status, created_at)
		VALUES ('ZTY589', 'RESTAURANT', 'DELIVERY', 15700, 'CANCELLED', datetime('now'))`); e != nil {
		t.Fatalf("seed ZTY589: %v", e)
	}
	if _, e := db.RawDB().Exec(`
		INSERT INTO ai_conversation_orders (phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, 'ZTY589', 'RESTAURANT', 15700, 'CANCELLED', unixepoch())`, phoneZero); e != nil {
		t.Fatalf("link ZTY589: %v", e)
	}

	h := NewAIHandler(db)
	app := fiber.New()
	app.Get("/api/v1/ai/conversations", h.GetConversations)

	req := httptest.NewRequest("GET", "/api/v1/ai/conversations", nil)
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("GET /conversations: %v", err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	var convos []models.AIConversation
	if err := json.NewDecoder(resp.Body).Decode(&convos); err != nil {
		t.Fatalf("decode: %v", err)
	}

	var roy, chisom *models.AIConversation
	for i := range convos {
		switch convos[i].Phone {
		case phone:
			roy = &convos[i]
		case phoneZero:
			chisom = &convos[i]
		}
	}
	if roy == nil || chisom == nil {
		t.Fatalf("missing test conversations: roy=%v chisom=%v", roy != nil, chisom != nil)
	}

	if roy.SuccessfulOrderCount != 2 || len(roy.SuccessfulOrders) != 2 {
		t.Fatalf("expected 2 successful orders for Roy (PAIDD1 + DELV02), got count=%d orders=%+v",
			roy.SuccessfulOrderCount, roy.SuccessfulOrders)
	}
	if roy.SuccessfulOrders[0].OrderID != "DELV02" || roy.SuccessfulOrders[1].OrderID != "PAIDD1" {
		t.Errorf("expected DELV02 then PAIDD1, got %+v", roy.SuccessfulOrders)
	}
	if !roy.SuccessfulOrders[0].PaymentConfirmed || !roy.SuccessfulOrders[1].PaymentConfirmed {
		t.Errorf("expected PaymentConfirmed=true on both paid orders, got %+v", roy.SuccessfulOrders)
	}

	if chisom.SuccessfulOrderCount != 0 || len(chisom.SuccessfulOrders) != 0 {
		t.Errorf("expected 0 successful orders for Chisom (cancelled order), got count=%d orders=%+v",
			chisom.SuccessfulOrderCount, chisom.SuccessfulOrders)
	}

	profRoy := RefreshCustomerProfile(db, phone)
	if profRoy.OrderCount != 2 {
		t.Errorf("RefreshCustomerProfile(Roy).OrderCount = %d, want 2", profRoy.OrderCount)
	}
	profChisom := RefreshCustomerProfile(db, phoneZero)
	if profChisom.OrderCount != 0 {
		t.Errorf("RefreshCustomerProfile(Chisom).OrderCount = %d, want 0", profChisom.OrderCount)
	}
}
