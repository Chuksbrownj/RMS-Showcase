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

func TestGetZReportSummaryReconcilesRefundsFeesAndExcludesPhysicalDrawer(t *testing.T) {
	dsn := fmt.Sprintf("file:ai_zrep_%d_%s?mode=memory&cache=shared", time.Now().UnixNano(), t.Name())
	db, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	now := time.Now().UTC()
	lastClosed := now.Add(-10 * time.Minute)
	if err := db.SaveZReport(&models.ZReport{
		ID:          "z_wa_prev",
		Type:        "Z_REPORT",
		Title:       "Previous WhatsApp Shift",
		OpenedAt:    now.Add(-4 * time.Hour).Format(time.RFC3339),
		ClosedAt:    lastClosed.Format(time.RFC3339),
		WorkspaceID: "WHATSAPP",
		CashierID:   "ai",
		CashierName: "AI Hub",
		ManagerID:   "mgr",
		ManagerName: "Manager",
	}); err != nil {
		t.Fatalf("SaveZReport prior shift: %v", err)
	}

	// Prior shift WhatsApp transaction (must be ignored by current shift window).
	if err := db.RecordTransaction(&models.Transaction{
		ID:              "tx_ai_OLD0",
		OrderID:         "OLD0",
		WorkspaceID:     "WHATSAPP",
		Timestamp:       lastClosed.Add(-5 * time.Minute).UnixMilli(),
		Subtotal:        9999,
		Total:           9999,
		GrossAllocation: 9999,
		NetAmount:       9999,
		AmountPaid:      9999,
		PaymentMethod:   "WhatsApp Transfer",
		OrderType:       "DELIVERY",
		Status:          "PAID",
	}); err != nil {
		t.Fatalf("record prior shift tx: %v", err)
	}

	shiftTs := lastClosed.Add(2 * time.Minute).UnixMilli()

	// 1. WhatsApp Delivery with mixed Food + Bar items, Tax, Delivery, Percentage Packaging, and Service Fee.
	if err := db.RecordTransaction(&models.Transaction{
		ID:          "tx_ai_ORD1",
		OrderID:     "ORD1",
		WorkspaceID: "RESTAURANT",
		Timestamp:   shiftTs,
		Items: []models.TransactionItem{
			{ID: "f1", Name: "Jollof Rice", Price: 3000, Quantity: 2, Subtotal: 6000, Entity: "RESTAURANT"},
			{ID: "b1", Name: "Chapman", Price: 2000, Quantity: 1, Subtotal: 2000, Entity: "BAR"},
		},
		Subtotal: 8000,
		Tax:      600,
		ExtraCharges: []models.ExtraCharge{
			{Name: "Delivery Fee", Type: "fixed", Amount: 1500},
			{Name: "Packaging Fee", Type: "percent", Amount: 10}, // 10% of 8000 = 800
			{Name: "Service Charge", Type: "fixed", Amount: 500},
		},
		ExtraChargesTotal: 2800,
		Total:             11400,
		GrossAllocation:   11400,
		NetAmount:         11400,
		AmountPaid:        11400,
		PaymentMethod:     "WhatsApp Transfer",
		OrderType:         "DELIVERY",
		Status:            "PAID",
	}); err != nil {
		t.Fatalf("record tx_ai_ORD1: %v", err)
	}

	// 2. Same-shift refunded WhatsApp Pickup order via real RefundTransaction (updates status/refunded_amount AND inserts ref_* row; must count ONCE, not twice).
	if err := db.RecordTransaction(&models.Transaction{
		ID:          "tx_ai_ORD2",
		OrderID:     "ORD2",
		WorkspaceID: "WHATSAPP",
		Timestamp:   shiftTs + 1000,
		Items: []models.TransactionItem{
			{ID: "f2", Name: "Fried Rice", Price: 3000, Quantity: 1, Subtotal: 3000, Entity: "RESTAURANT"},
		},
		Subtotal:        3000,
		Total:           3000,
		GrossAllocation: 3000,
		NetAmount:       3000,
		AmountPaid:      3000,
		PaymentMethod:   "WhatsApp Transfer",
		OrderType:       "WALK_IN",
	}); err != nil {
		t.Fatalf("record tx_ai_ORD2: %v", err)
	}
	if err := db.RefundTransaction("tx_ai_ORD2", models.RefundRequest{
		RefundedItems: []int{0},
		ManagerName:   "Manager",
	}); err != nil {
		t.Fatalf("RefundTransaction tx_ai_ORD2: %v", err)
	}

	// 3. Refund issued in current shift for an earlier shift order (must be deducted in refunds_total).
	if err := db.RecordTransaction(&models.Transaction{
		ID:              "ref_prior_OLD99",
		OrderID:         "OLD99",
		WorkspaceID:     "WHATSAPP",
		Timestamp:       shiftTs + 2000,
		Total:           -1000,
		GrossAllocation: -1000,
		NetAmount:       -1000,
		AmountPaid:      -1000,
		PaymentMethod:   "WhatsApp Transfer",
		OrderType:       "DELIVERY",
		Status:          "REFUNDED",
	}); err != nil {
		t.Fatalf("record ref_prior_OLD99: %v", err)
	}

	// 4. Floor POS Cash & Card sales must NEVER appear in WhatsApp Z-Report.
	for _, floorTx := range []*models.Transaction{
		{
			ID: "pos_cash_1", OrderID: "POS_C1", WorkspaceID: "RESTAURANT", Timestamp: shiftTs + 3000,
			Total: 50000, GrossAllocation: 50000, NetAmount: 50000, AmountPaid: 50000, PaymentMethod: "Cash", OrderType: "DINE_IN", Status: "PAID",
		},
		{
			ID: "pos_card_1", OrderID: "POS_K1", WorkspaceID: "BAR_GRILL", Timestamp: shiftTs + 4000,
			Total: 25000, GrossAllocation: 25000, NetAmount: 25000, AmountPaid: 25000, PaymentMethod: "Card", OrderType: "DINE_IN", Status: "PAID",
		},
	} {
		if err := db.RecordTransaction(floorTx); err != nil {
			t.Fatalf("record floor tx %s: %v", floorTx.ID, err)
		}
	}

	h := NewAIHandler(db)
	app := fiber.New()
	app.Get("/api/v1/ai/z-report", h.GetZReportSummary)

	req := httptest.NewRequest("GET", "/api/v1/ai/z-report", nil)
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("GET /api/v1/ai/z-report: %v", err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	var out map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode response: %v", err)
	}

	checkNum := func(key string, want float64) {
		t.Helper()
		got, _ := out[key].(float64)
		if got != want {
			t.Errorf("%s = %.2f, want %.2f", key, got, want)
		}
	}

	if out["workspace_id"] != "WHATSAPP" {
		t.Errorf("workspace_id = %v, want WHATSAPP", out["workspace_id"])
	}
	checkNum("order_count", 2)
	checkNum("gross_sales", 14400)
	checkNum("refunds_total", 4000)
	checkNum("net_sales", 10400)
	checkNum("transfers_total", 10400)
	checkNum("cash_total", 0)
	checkNum("card_total", 0)
	checkNum("food_sales", 9000)
	checkNum("bar_sales", 2000)
	checkNum("delivery_fees", 1500)
	checkNum("packaging_fees", 800)
	checkNum("other_fees", 500)
	checkNum("tax_total", 600)
}

func TestConfirmStagedOrderPaymentRejectsCashCardAndKeepsPickupDineInInPendingBills(t *testing.T) {
	aiTestDBCounter++
	dsn := fmt.Sprintf("file:ai_wa_pay_%d_%s?mode=memory&cache=shared", aiTestDBCounter, t.Name())
	db, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	_ = useStubBridge(t, 200)
	phone := "2348099112233"
	orderID := "WADINE"

	order := &models.MasterOrder{
		OrderID:     orderID,
		OrderNumber: 6201,
		OrderType:   "DINE_IN",
		WorkspaceID: models.WorkspaceRestaurant,
		Source:      models.SourceWhatsAppMiniApp,
		TableID:     "tbl_03",
		TableLabel:  "Table 03",
		Items: []models.OrderItem{
			{ItemID: "rice_01", Name: "Jollof Rice", Quantity: 1, UnitPrice: 4500, EntityID: models.EntityRestaurant},
		},
		Subtotal:  4500,
		Total:     4500,
		Status:    models.OrderStatusStaged,
		CreatedAt: time.Now().UTC(),
	}
	if err := db.PersistOrder(order); err != nil {
		t.Fatalf("PersistOrder: %v", err)
	}
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, workspace_id, staged_order_id, linked_order_id, order_stage, last_message_text, last_message_at, jid)
		VALUES (?, 'Dine Guest', 'STAFF_HANDLING', 'RESTAURANT', ?, ?, 'AWAITING_PAYMENT', 'Sent payment', unixepoch(), ?)`,
		phone, orderID, orderID, phone+"@s.whatsapp.net"); err != nil {
		t.Fatalf("seed conversation: %v", err)
	}

	h := NewAIHandler(db)
	app := fiber.New()
	app.Post("/ai/conversations/:phone/confirm-payment", h.ConfirmStagedOrderPayment)
	app.Get("/ai/conversations", h.GetConversations)

	// 1. Cash and Card methods MUST be rejected with HTTP 400.
	for _, forbidden := range []string{"Cash", "Card", "ATM Card", "cash on delivery"} {
		resp := postStagedJSON(t, app, "/ai/conversations/"+phone+"/confirm-payment",
			fmt.Sprintf(`{"payment_method":%q}`, forbidden))
		if resp.StatusCode != 400 {
			t.Fatalf("payment_method=%q status = %d, want 400", forbidden, resp.StatusCode)
		}
	}
	var txCount int
	_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = ?`, orderID).Scan(&txCount)
	if txCount != 0 {
		t.Fatalf("rejected cash/card calls created %d transactions, want 0", txCount)
	}

	// 2. Empty/Transfer confirmation normalizes to "WhatsApp Transfer" and keeps DINE_IN in WhatsApp Pending Bills.
	resp := postStagedJSON(t, app, "/ai/conversations/"+phone+"/confirm-payment", `{}`)
	if resp.StatusCode != 200 {
		t.Fatalf("confirm with bank transfer default status = %d, want 200", resp.StatusCode)
	}

	var method string
	if err := db.RawDB().QueryRow(`SELECT payment_method FROM transactions WHERE order_id = ?`, orderID).Scan(&method); err != nil {
		t.Fatalf("read transaction: %v", err)
	}
	if method != "WhatsApp Transfer" {
		t.Errorf("payment_method = %q, want WhatsApp Transfer", method)
	}

	// Retry confirmation -> must remain 1 transaction (no double-charge).
	retryResp := postStagedJSON(t, app, "/ai/conversations/"+phone+"/confirm-payment", `{"payment_method":"WhatsApp Transfer"}`)
	if retryResp.StatusCode != 200 {
		t.Fatalf("retry confirm status = %d, want 200", retryResp.StatusCode)
	}
	_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = ?`, orderID).Scan(&txCount)
	if txCount != 1 {
		t.Errorf("transactions after retry = %d, want 1", txCount)
	}

	// 3. GetConversations must attach staged_order for CONFIRMED + PENDING DINE_IN/WALK_IN orders via linked_order_id.
	listReq := httptest.NewRequest("GET", "/ai/conversations", nil)
	listResp, err := app.Test(listReq)
	if err != nil || listResp.StatusCode != 200 {
		t.Fatalf("GET /ai/conversations failed: err=%v status=%v", err, listResp)
	}
	var convos []models.AIConversation
	if err := json.NewDecoder(listResp.Body).Decode(&convos); err != nil {
		t.Fatalf("decode convos: %v", err)
	}
	if len(convos) != 1 || convos[0].StagedOrder == nil || convos[0].StagedOrder.OrderID != orderID {
		t.Fatalf("expected active CONFIRMED DINE_IN order attached in GetConversations for WhatsApp Pending Bills; got %#v", convos)
	}

	// 4. Marking the order FULFILLED must remove it from active Pending Bills.
	if err := db.UpdateOrderStatus(orderID, models.OrderStatusFulfilled); err != nil {
		t.Fatalf("UpdateOrderStatus FULFILLED: %v", err)
	}
	listResp2, err := app.Test(httptest.NewRequest("GET", "/ai/conversations", nil))
	if err != nil || listResp2.StatusCode != 200 {
		t.Fatalf("GET /ai/conversations after fulfill failed: %v", err)
	}
	var convos2 []models.AIConversation
	_ = json.NewDecoder(listResp2.Body).Decode(&convos2)
	if len(convos2) != 1 || convos2[0].StagedOrder != nil {
		t.Fatalf("expected FULFILLED order to drop off StagedOrder; got %#v", convos2[0].StagedOrder)
	}
}

