package orders

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

var cancelTestCounter int

func newCancelTestDB(t *testing.T) database.DB {
	t.Helper()
	cancelTestCounter++
	dsn := fmt.Sprintf("file:canceltest_%d_%s?mode=memory&cache=shared", cancelTestCounter, t.Name())
	opened, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	return opened
}

func TestOrderForCaller_AIQuotesTrueTotalAndCancelledState(t *testing.T) {
	db := newCancelTestDB(t)
	defer db.Close()

	h := &Handler{db: db}

	ord := &models.MasterOrder{
		OrderID:           "MZU80P",
		OrderNumber:       101,
		OrderType:         "DELIVERY",
		TableLabel:        "Delivery: Success (08056377475) - 5 Crescent Street, Landmark: Seplat Gas",
		Subtotal:          385.0,
		ExtraChargesTotal: 1800.0,
		Total:             2185.0,
		Status:            models.OrderStatusPending,
		Items: []models.OrderItem{
			{ItemID: "suya", Name: "Suya", UnitPrice: 385.0, Quantity: 1},
		},
		ExtraCharges: []models.ExtraCharge{
			{Name: "Delivery Fee", Amount: 1500.0, Type: "fixed"},
			{Name: "Takeaway Pack", Amount: 300.0, Type: "fixed"},
		},
	}

	scope := &middleware.UserScope{
		UserID: "ai_test",
		Role:   models.RoleAIAssistant,
	}

	out := h.orderForCaller(ord, scope)

	// Verify that the AI receives the TRUE total (2185) in "subtotal" because the Rust agent only deserializes subtotal!
	subtotalVal, ok := out["subtotal"].(float64)
	if !ok || subtotalVal != 2185.0 {
		t.Fatalf("expected out[subtotal] to be 2185.0 for AI requests, got %v", out["subtotal"])
	}

	totalVal, ok := out["total"].(float64)
	if !ok || totalVal != 2185.0 {
		t.Fatalf("expected out[total] to be 2185.0, got %v", out["total"])
	}

	// Check when the order is CANCELLED before payment was confirmed
	ord.Status = models.OrderStatusCancelled
	outCancelledUnpaid := h.orderForCaller(ord, scope)

	if outCancelledUnpaid["order_state"] != "CANCELLED" {
		t.Fatalf("expected order_state to be CANCELLED, got %v", outCancelledUnpaid["order_state"])
	}

	instructionUnpaid, _ := outCancelledUnpaid["status_instruction"].(string)
	if !strings.Contains(instructionUnpaid, "before payment was confirmed") {
		t.Fatalf("expected unpaid cancellation instruction, got: %s", instructionUnpaid)
	}

	// Now record confirmed transaction and check that refund is quoted and account details requested
	_, err := db.RawDB().Exec(`
		INSERT INTO transactions 
			(id, order_id, timestamp, items_json, subtotal, tax, total, payment_method, order_type, table_name, waiter, server_staff_id, server_role) 
		VALUES 
			('tx_test_1', ?, unixepoch(), '[]', 385, 0, 2185, 'CASH', 'DELIVERY', 'T1', 'staff', 'emp_1', 'WAITER')`, ord.OrderID)
	if err != nil {
		t.Fatalf("failed to insert transaction: %v", err)
	}
	outCancelledPaid := h.orderForCaller(ord, scope)

	instructionPaid, _ := outCancelledPaid["status_instruction"].(string)
	if !strings.Contains(instructionPaid, "2,185") && !strings.Contains(instructionPaid, "2185") {
		t.Fatalf("expected status_instruction to quote 2,185 refund for confirmed payment, got: %s", instructionPaid)
	}

	custMsg, _ := outCancelledPaid["customer_message"].(string)
	if !strings.Contains(custMsg, "2,185") && !strings.Contains(custMsg, "2185") {
		t.Fatalf("expected customer_message to quote 2,185 refund for confirmed payment, got: %s", custMsg)
	}
	if !strings.Contains(custMsg, "bank account details") {
		t.Fatalf("expected customer_message to ask where refund should be transferred, got: %s", custMsg)
	}
}

func TestCancelOrder_ClearsStagedModalAndSyncsConversation(t *testing.T) {
	db := newCancelTestDB(t)
	defer db.Close()

	orderID := "MZU80P"
	phone := "2348076179660"

	// Create test order directly in DB
	_, err := db.RawDB().Exec(`
		INSERT INTO orders (order_id, workspace_id, table_id, table_label, order_type,
		                    status, subtotal, tax, extra_charges_total, total, waiter_name, items_json, created_at)
		VALUES (?, 'workspace_restaurant', 'delivery', 'Delivery: Success (08056377475)', 'DELIVERY',
		        'PENDING', 385.0, 0, 1800.0, 2185.0, 'UJ AI Assistant',
		        '[{"item_id":"suya","name":"Suya","unit_price":385.0,"quantity":1}]', ?)`,
		orderID, time.Now().UTC().Format("2006-01-02T15:04:05.000Z"))
	if err != nil {
		t.Fatalf("insert order failed: %v", err)
	}

	// Create conversation with staged_order_id set to MZU80P
	_, err = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, staged_order_id, linked_order_id, order_stage, receipt_url, handling_state)
		VALUES (?, ?, ?, 'CONFIRMED', 'http://receipt.png', 'AI_HANDLING')`,
		phone, orderID, orderID)
	if err != nil {
		t.Fatalf("insert ai_conversations failed: %v", err)
	}

	_, err = db.RawDB().Exec(`
		INSERT INTO ai_conversation_orders (phone, order_id, linked_at, status)
		VALUES (?, ?, unixepoch(), 'PENDING')`,
		phone, orderID)
	if err != nil {
		t.Fatalf("insert ai_conversation_orders failed: %v", err)
	}

	app := fiber.New()
	hub := wshub.NewHub()
	h := &Handler{db: db, hub: hub}
	app.Put("/api/v1/orders/:orderID/cancel", func(c *fiber.Ctx) error {
		// Mock admin role and scope so no PIN prompt is required for test
		c.Locals("user_role", string(models.RoleAdmin))
		c.Locals("user_scope", &middleware.UserScope{
			UserID:   "admin_user",
			UserName: "Admin",
			Role:     models.RoleAdmin,
			IsGlobal: true,
		})
		return h.CancelOrder(c)
	})

	req := httptest.NewRequest("PUT", "/api/v1/orders/MZU80P/cancel", strings.NewReader(`{"reason":"Customer requested cancellation"}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("cancel request failed: %v", err)
	}
	if resp.StatusCode != fiber.StatusOK {
		t.Fatalf("expected 200 OK, got %d", resp.StatusCode)
	}

	// Check order status in DB
	ord, err := db.GetOrder(orderID)
	if err != nil || ord.Status != models.OrderStatusCancelled {
		t.Fatalf("expected order status CANCELLED, got %v (err: %v)", ord.Status, err)
	}

	// Check ai_conversations: staged_order_id must be cleared and order_stage CANCELLED!
	var stagedID, stage, receiptURL string
	err = db.RawDB().QueryRow("SELECT staged_order_id, order_stage, receipt_url FROM ai_conversations WHERE phone = ?", phone).Scan(&stagedID, &stage, &receiptURL)
	if err != nil {
		t.Fatalf("query ai_conversations failed: %v", err)
	}
	if stagedID != "" {
		t.Fatalf("expected staged_order_id to be cleared, got %q", stagedID)
	}
	if stage != "CANCELLED" {
		t.Fatalf("expected order_stage to be CANCELLED, got %q", stage)
	}
	if receiptURL != "" {
		t.Fatalf("expected receipt_url to be cleared, got %q", receiptURL)
	}

	// Check ai_conversation_orders status
	var orderStatus string
	_ = db.RawDB().QueryRow("SELECT status FROM ai_conversation_orders WHERE order_id = ?", orderID).Scan(&orderStatus)
	if orderStatus != "CANCELLED" {
		t.Fatalf("expected ai_conversation_orders status CANCELLED, got %q", orderStatus)
	}
}
