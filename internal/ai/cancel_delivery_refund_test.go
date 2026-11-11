package ai

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
)

var aiCancelCounter int

func newAICancelTestDB(t *testing.T) database.DB {
	t.Helper()
	aiCancelCounter++
	dsn := fmt.Sprintf("file:aicancel_%d_%s?mode=memory&cache=shared", aiCancelCounter, t.Name())
	opened, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	return opened
}

func TestBuildLiveAIContext_QuotesFullPaidTotalForCancelledOrder(t *testing.T) {
	db := newAICancelTestDB(t)
	defer db.Close()

	h := &AIHandler{db: db}
	phone := "2348076179660"
	orderID := "MZU80P"

	// Seed cancelled order in DB with Subtotal ₦385, Extra Charges ₦1,800, Total ₦2,185
	_, err := db.RawDB().Exec(`
		INSERT INTO orders (order_id, workspace_id, table_id, table_label, order_type,
		                    status, subtotal, tax, extra_charges_total, total, waiter_name, items_json, created_at)
		VALUES (?, 'workspace_restaurant', 'delivery', 'Delivery: Success (08056377475)', 'DELIVERY',
		        'CANCELLED', 385.0, 0, 1800.0, 2185.0, 'UJ AI Assistant',
		        '[{"item_id":"suya","name":"Suya","unit_price":385.0,"quantity":1}]', ?)`,
		orderID, time.Now().UTC().Format("2006-01-02T15:04:05.000Z"))
	if err != nil {
		t.Fatalf("insert order failed: %v", err)
	}

	// Record transaction so order is recognized as paid
	_, err = db.RawDB().Exec(`
		INSERT INTO transactions (id, order_id, timestamp, items_json, subtotal, tax, total, amount_paid, payment_method, order_type, table_name, waiter, server_staff_id, server_role, status)
		VALUES ('tx_123', ?, unixepoch(), '[]', 385.0, 0, 2185.0, 2185.0, 'WhatsApp Transfer', 'DELIVERY', 'Delivery', 'Staff', 'staff', 'ADMIN', 'COMPLETED')`,
		orderID)
	if err != nil {
		t.Fatalf("insert transaction failed: %v", err)
	}

	// Link conversation to order
	_, err = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, staged_order_id, linked_order_id, order_stage, handling_state)
		VALUES (?, '', ?, 'CANCELLED', 'AI_HANDLING')`,
		phone, orderID)
	if err != nil {
		t.Fatalf("insert ai_conversations failed: %v", err)
	}

	ctx := h.buildLiveAIContext(phone, "msg_current", "Please cancel the order and refund")

	// Context must state that order is cancelled and quote ₦2,185 refund
	if !strings.Contains(ctx, "CANCELLED") {
		t.Fatalf("expected context to mention CANCELLED, got: %s", ctx)
	}
	if !strings.Contains(ctx, "2,185") && !strings.Contains(ctx, "2185") {
		t.Fatalf("expected context to quote ₦2,185 full refund, got: %s", ctx)
	}
	if !strings.Contains(ctx, "NEVER quote the raw items subtotal") {
		t.Fatalf("expected context to warn against quoting subtotal, got: %s", ctx)
	}
}

func TestGetConversations_SelfHealsCancelledStagedOrder(t *testing.T) {
	db := newAICancelTestDB(t)
	defer db.Close()

	h := &AIHandler{db: db}
	phone := "2348076179660"
	orderID := "MZU80P"

	// Seed cancelled order in DB
	_, err := db.RawDB().Exec(`
		INSERT INTO orders (order_id, workspace_id, table_id, table_label, order_type,
		                    status, subtotal, tax, extra_charges_total, total, waiter_name, items_json, created_at)
		VALUES (?, 'workspace_restaurant', 'delivery', 'Delivery: Success (08056377475)', 'DELIVERY',
		        'CANCELLED', 385.0, 0, 1800.0, 2185.0, 'UJ AI Assistant',
		        '[{"item_id":"suya","name":"Suya","unit_price":385.0,"quantity":1}]', ?)`,
		orderID, time.Now().UTC().Format("2006-01-02T15:04:05.000Z"))
	if err != nil {
		t.Fatalf("insert order failed: %v", err)
	}

	// Conversation was previously stuck with staged_order_id = MZU80P
	_, err = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, staged_order_id, linked_order_id, order_stage, handling_state)
		VALUES (?, ?, ?, 'CONFIRMED', 'AI_HANDLING')`,
		phone, orderID, orderID)
	if err != nil {
		t.Fatalf("insert ai_conversations failed: %v", err)
	}

	app := fiber.New()
	app.Get("/api/v1/ai/conversations", h.GetConversations)

	req := httptest.NewRequest("GET", "/api/v1/ai/conversations", nil)
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("get conversations failed: %v", err)
	}
	if resp.StatusCode != fiber.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}

	// Check DB: staged_order_id must now be empty and order_stage CANCELLED!
	var stagedID, stage string
	err = db.RawDB().QueryRow("SELECT staged_order_id, order_stage FROM ai_conversations WHERE phone = ?", phone).Scan(&stagedID, &stage)
	if err != nil {
		t.Fatalf("query ai_conversations failed: %v", err)
	}
	if stagedID != "" {
		t.Fatalf("expected staged_order_id to be cleared by self-healing, got %q", stagedID)
	}
	if stage != "CANCELLED" {
		t.Fatalf("expected order_stage to be CANCELLED, got %q", stage)
	}
}

func TestMarkStagedOrderDelivered_HandlesAlreadyCancelledOrderGracefully(t *testing.T) {
	db := newAICancelTestDB(t)
	defer db.Close()

	h := &AIHandler{db: db}
	phone := "2348076179660"
	orderID := "MZU80P"

	// Seed cancelled order in DB
	_, err := db.RawDB().Exec(`
		INSERT INTO orders (order_id, workspace_id, table_id, table_label, order_type,
		                    status, subtotal, tax, extra_charges_total, total, waiter_name, items_json, created_at)
		VALUES (?, 'workspace_restaurant', 'delivery', 'Delivery: Success (08056377475)', 'DELIVERY',
		        'CANCELLED', 385.0, 0, 1800.0, 2185.0, 'UJ AI Assistant',
		        '[{"item_id":"suya","name":"Suya","unit_price":385.0,"quantity":1}]', ?)`,
		orderID, time.Now().UTC().Format("2006-01-02T15:04:05.000Z"))
	if err != nil {
		t.Fatalf("insert order failed: %v", err)
	}

	// Stuck conversation
	_, err = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, staged_order_id, linked_order_id, order_stage, handling_state)
		VALUES (?, ?, ?, 'CONFIRMED', 'AI_HANDLING')`,
		phone, orderID, orderID)
	if err != nil {
		t.Fatalf("insert ai_conversations failed: %v", err)
	}

	app := fiber.New()
	app.Post("/api/v1/ai/conversations/:phone/delivered", h.MarkStagedOrderDelivered)

	req := httptest.NewRequest("POST", "/api/v1/ai/conversations/"+phone+"/delivered", nil)
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("delivered request failed: %v", err)
	}
	// Instead of a 409 error that permanently stuck staff, it should return 200 and heal!
	if resp.StatusCode != fiber.StatusOK {
		t.Fatalf("expected 200 OK from delivered on cancelled order, got %d", resp.StatusCode)
	}

	// Verify conversation is healed
	var stagedID, stage string
	_ = db.RawDB().QueryRow("SELECT staged_order_id, order_stage FROM ai_conversations WHERE phone = ?", phone).Scan(&stagedID, &stage)
	if stagedID != "" {
		t.Fatalf("expected staged_order_id to be cleared, got %q", stagedID)
	}
	if stage != "CANCELLED" {
		t.Fatalf("expected order_stage to be CANCELLED, got %q", stage)
	}
}
