package orders

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/security"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type testSecurityBridge struct{}

func (testSecurityBridge) ValidateJWT(token string) (string, bool, error) {
	return "ADMIN", true, nil
}
func (testSecurityBridge) SanitizeInput(input string) (string, error) {
	return input, nil
}
func (testSecurityBridge) SignTransaction(payload []byte) (string, error) {
	return "sig_test", nil
}

type testPriceCatalog struct {
	db database.DB
}

func (c testPriceCatalog) GetUnitPrice(itemID string, _ models.EntityID) (float64, error) {
	return 100.0, nil
}

func (c testPriceCatalog) GetItemName(itemID string) string {
	if it, err := c.db.GetInventoryItem(itemID); err == nil && it != nil && it.Name != "" {
		return it.Name
	}
	return itemID
}

func newWhatsAppFlowTestApp(t *testing.T, role models.Role, ws string) (*fiber.App, *Handler) {
	t.Helper()
	db := newAppendTestDB(t)
	h := newAppendHandler(db)
	h.security = security.NewSecurityService(testSecurityBridge{})
	h.service = NewOrderService(testPriceCatalog{db: db})
	h.hub = wshub.NewHub()

	app := fiber.New()
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("user_id", "test_user")
		c.Locals("user_name", "Test Staff")
		c.Locals("user_role", string(role))
		if ws != "" {
			c.Locals("workspace_id", ws)
		}
		return c.Next()
	})
	app.Use(middleware.ScopeGuard())
	app.Post("/api/v1/orders", h.CreateOrder)
	app.Post("/api/v1/orders/:orderID/fulfill", h.FulfillOrder)
	return app, h
}

// Reproduces the exact CB1VRS bug:
// Customer in WhatsApp chat states "New order I'm in the restaurant" / "Table number 1"
// and orders a shared item ("yy") + a BAR drink ("Craft IPA (Pint)").
// Even when the prebuilt Rust agent sends `"table": 1` (a bare JSON integer with no venue word),
// CreateOrder must coerce the numeric table AND read the active conversation's Restaurant
// context so the order lands in RESTAURANT (not BAR_GRILL!).
func TestConversationVenueRoutesMixedOrderToRestaurantAndAcceptsNumericTable(t *testing.T) {
	app, h := newWhatsAppFlowTestApp(t, models.RoleAIAssistant, "")
	seedItem(t, h.db, "item_yy", "yy", "KITCHEN", "STANDARD")
	seedItem(t, h.db, "item_craft_ipa", "Craft IPA (Pint)", "BAR", "BAR")
	seedTable(t, h.db, models.WorkspaceRestaurant, 1)
	seedTable(t, h.db, models.WorkspaceBarGrill, 1)

	now := time.Now().Unix()
	phone := "21685591875726"
	_, err := h.db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, jid)
		VALUES (?, 'Guest', 'AI_HANDLING', 'Yh', ?, '21685591875726@lid')`, phone, now)
	if err != nil {
		t.Fatalf("seed conversation: %v", err)
	}
	for i, msg := range []struct {
		fromMe int
		text   string
	}{
		{0, "New order I'm in the restaurant"},
		{1, "Here's your order for the restaurant, table 1, dine-in: 2x yy, 3x Craft IPA (Pint). Shall I go ahead?"},
		{0, "Yh"},
	} {
		_, _ = h.db.RawDB().Exec(`
			INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
			VALUES (?, ?, ?, ?, ?)`,
			"m_"+itoa(i), phone, msg.fromMe, msg.text, now-int64(3-i))
	}

	body := `{"items":[{"itemID":"item_yy","item_id":"item_yy","quantity":2},{"itemID":"item_craft_ipa","item_id":"item_craft_ipa","quantity":3}],"table":1}`
	req := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, 10000)
	if err != nil {
		t.Fatalf("POST /orders: %v", err)
	}
	if resp.StatusCode != 201 {
		var raw bytes.Buffer
		_, _ = raw.ReadFrom(resp.Body)
		t.Fatalf("status = %d, want 201; body = %s", resp.StatusCode, raw.String())
	}

	var out map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if ws, _ := out["workspace_id"].(string); ws != string(models.WorkspaceRestaurant) {
		t.Fatalf("workspace_id = %q, want RESTAURANT (must not misroute to BAR_GRILL)", ws)
	}
	custMsg, _ := out["customer_message"].(string)
	orderID, _ := out["order_id"].(string)
	if !strings.Contains(custMsg, orderID) || !strings.Contains(strings.ToLower(custMsg), "noted") {
		t.Errorf("expected concise order-noted customer_message with order ID %q, got %q", orderID, custMsg)
	}
}

// Reproduces the Bar & Grill Table 4 bug:
// Even if Restaurant happens to have Table 4 while Bar & Grill only has Table 1 and Table 2,
// a guest at Bar & Grill asking for Table 4 must NOT be moved to Restaurant Table 4 —
// it must fail table lookup for BAR_GRILL, list Bar & Grill's valid tables, and suggest
// checking around their table for the right table number.
func TestBarGrillMissingTableDoesNotHijackToRestaurantAndSuggestsCheckingAround(t *testing.T) {
	app, h := newWhatsAppFlowTestApp(t, models.RoleAIAssistant, "")
	seedItem(t, h.db, "item_shawarma", "Shawarma", "GRILL", "GRILL")
	seedTable(t, h.db, models.WorkspaceRestaurant, 4)
	seedTable(t, h.db, models.WorkspaceBarGrill, 1)
	seedTable(t, h.db, models.WorkspaceBarGrill, 2)

	body := `{"items":[{"itemID":"item_shawarma","item_id":"item_shawarma","quantity":2}],"table":"Bar & Grill table 4"}`
	req := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, 10000)
	if err != nil {
		t.Fatalf("POST /orders: %v", err)
	}
	if resp.StatusCode != 400 {
		t.Fatalf("status = %d, want 400 when Bar & Grill has no Table 4", resp.StatusCode)
	}
	var raw bytes.Buffer
	_, _ = raw.ReadFrom(resp.Body)
	errBody := raw.String()
	if !strings.Contains(errBody, "BAR_GRILL") {
		t.Errorf("expected refusal for BAR_GRILL, got: %s", errBody)
	}
	if !strings.Contains(errBody, "check around their table") {
		t.Errorf("expected refusal to suggest checking around their table, got: %s", errBody)
	}
}

// Verifies GetActiveOrders populates IsPaid for prepaid WhatsApp orders and
// POST /api/v1/orders/:orderID/fulfill marks the order FULFILLED without creating a duplicate transaction.
func TestFulfillPrepaidOrderClosesPendingBillWithoutDoubleCharging(t *testing.T) {
	app, h := newWhatsAppFlowTestApp(t, models.RoleAdmin, string(models.WorkspaceRestaurant))

	order := &models.MasterOrder{
		OrderID:     "WA9901",
		OrderNumber: 501,
		OrderType:   "DINE_IN",
		WorkspaceID: models.WorkspaceRestaurant,
		Source:      models.SourceWhatsAppMiniApp,
		TableID:     "tbl_01",
		TableLabel:  "Table 01",
		Items: []models.OrderItem{
			{ItemID: "item_1", Name: "Rice", UnitPrice: 5000, Quantity: 1, EntityID: models.EntityRestaurant},
		},
		Subtotal:  5000,
		Total:     5000,
		Status:    models.OrderStatusPending,
		CreatedAt: time.Now().UTC(),
	}
	if err := h.db.PersistOrder(order); err != nil {
		t.Fatalf("persist order: %v", err)
	}

	// Unpaid order cannot be fulfilled via /fulfill (must use Settle Bill)
	unpaidReq := httptest.NewRequest("POST", "/api/v1/orders/WA9901/fulfill", nil)
	unpaidResp, err := app.Test(unpaidReq)
	if err != nil {
		t.Fatalf("POST fulfill unpaid: %v", err)
	}
	if unpaidResp.StatusCode != 409 {
		t.Fatalf("fulfill unpaid status = %d, want 409", unpaidResp.StatusCode)
	}

	// Record prepaid WhatsApp transaction
	tx := &models.Transaction{
		ID:            "tx_ai_WA9901",
		OrderID:       "WA9901",
		WorkspaceID:   string(models.WorkspaceRestaurant),
		Timestamp:     time.Now().UnixMilli(),
		Subtotal:      5000,
		Total:         5000,
		PaymentMethod: "WhatsApp Transfer",
		AmountPaid:    5000,
		Status:        "PAID",
	}
	if err := h.db.RecordTransaction(tx); err != nil {
		t.Fatalf("record transaction: %v", err)
	}

	active, err := h.db.GetActiveOrders("", "", string(models.WorkspaceRestaurant))
	if err != nil {
		t.Fatalf("GetActiveOrders: %v", err)
	}
	foundPaid := false
	for _, o := range active {
		if o.OrderID == "WA9901" {
			foundPaid = o.IsPaid
		}
	}
	if !foundPaid {
		t.Fatalf("expected WA9901 to appear in GetActiveOrders with IsPaid=true")
	}

	// Fulfill via POS Pending Bills
	paidReq := httptest.NewRequest("POST", "/api/v1/orders/WA9901/fulfill", nil)
	paidResp, err := app.Test(paidReq)
	if err != nil {
		t.Fatalf("POST fulfill paid: %v", err)
	}
	if paidResp.StatusCode != 200 {
		t.Fatalf("fulfill paid status = %d, want 200", paidResp.StatusCode)
	}

	updated, err := h.db.GetOrder("WA9901")
	if err != nil || updated == nil {
		t.Fatalf("GetOrder WA9901: %v", err)
	}
	if updated.Status != models.OrderStatusFulfilled {
		t.Errorf("status = %s, want FULFILLED", updated.Status)
	}

	var txCount int
	_ = h.db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = 'WA9901'`).Scan(&txCount)
	if txCount != 1 {
		t.Errorf("transaction count = %d, want 1 (must not double-charge)", txCount)
	}
}

func TestDeliveryDetailsPromptAndCustomerNamePhonePreservation(t *testing.T) {
	app, h := newWhatsAppFlowTestApp(t, models.RoleAIAssistant, "")
	seedItem(t, h.db, "item_jollof", "Jollof Rice", "RESTAURANT", "FOOD")

	// 1. Name + phone ONLY without street address must be rejected and prompt for full details
	incompleteBody := `{"items":[{"itemID":"item_jollof","item_id":"item_jollof","quantity":1}],"table":"Delivery: Chinedu Okafor (08031234567)"}`
	req1 := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(incompleteBody))
	req1.Header.Set("Content-Type", "application/json")
	resp1, err := app.Test(req1)
	if err != nil {
		t.Fatalf("POST incomplete delivery: %v", err)
	}
	if resp1.StatusCode != 400 {
		t.Fatalf("incomplete delivery status = %d, want 400", resp1.StatusCode)
	}
	var errBuf bytes.Buffer
	_, _ = errBuf.ReadFrom(resp1.Body)
	errText := errBuf.String()
	for _, want := range []string{"Name", "Active call line", "number and street name"} {
		if !strings.Contains(errText, want) {
			t.Errorf("expected incomplete delivery prompt to contain %q, got: %s", want, errText)
		}
	}

	// 2. Full delivery details (Name + Phone + Address + Landmark) preserve parentheses and sync customer_name
	now := time.Now().Unix()
	phone := "2348099990001"
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, jid)
		VALUES (?, 'Guest', 'AI_HANDLING', 'Yes proceed', ?, '2348099990001@s.whatsapp.net')`, phone, now)
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES ('m_del_1', ?, 0, 'Yes proceed', ?)`, phone, now)

	fullBody := `{"items":[{"itemID":"item_jollof","item_id":"item_jollof","quantity":1}],"table":"Delivery: Chinedu Okafor (08031234567) - 12B Admiralty Way, Lekki Phase 1, Landmark: Beside GTBank"}`
	req2 := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(fullBody))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := app.Test(req2, 10000)
	if err != nil {
		t.Fatalf("POST full delivery: %v", err)
	}
	if resp2.StatusCode != 201 {
		var raw bytes.Buffer
		_, _ = raw.ReadFrom(resp2.Body)
		t.Fatalf("full delivery status = %d, want 201; body = %s", resp2.StatusCode, raw.String())
	}
	var out map[string]interface{}
	_ = json.NewDecoder(resp2.Body).Decode(&out)
	delAddr, _ := out["delivery_address"].(string)
	if !strings.Contains(delAddr, "Chinedu Okafor (08031234567)") || !strings.Contains(delAddr, "12B Admiralty Way") || !strings.Contains(delAddr, "Beside GTBank") {
		t.Errorf("delivery_address = %q, want name, balanced phone parens, address and landmark", delAddr)
	}
	var savedCustomerName string
	_ = h.db.RawDB().QueryRow(`SELECT customer_name FROM ai_conversations WHERE phone = ?`, phone).Scan(&savedCustomerName)
	if savedCustomerName != "Chinedu Okafor" {
		t.Errorf("ai_conversations.customer_name = %q, want %q", savedCustomerName, "Chinedu Okafor")
	}
}

func TestPostConfirmationDuplicateAIOrderIsBlockedUntilExplicitReorder(t *testing.T) {
	app, h := newWhatsAppFlowTestApp(t, models.RoleAIAssistant, "")
	seedItem(t, h.db, "item_combo", "3RICE 2CHICKEN 2PLANTAIN", "RESTAURANT", "FOOD")
	seedItem(t, h.db, "item_suya", "Suya", "RESTAURANT", "FOOD")

	now := time.Now()
	nowUnix := now.Unix()
	phone := "2348071637848"

	// Confirmed, paid & dispatched order #5838BD where staff also edited the landmark
	if err := h.db.PersistOrder(&models.MasterOrder{
		OrderID:     "5838BD",
		OrderType:   "DELIVERY",
		WorkspaceID: models.WorkspaceRestaurant,
		TableLabel:  "Delivery: Success (080716378484) - 2, Iya Road, off Oshin Bus Stop, Ipaja, Lagos, Landmark: Oshin Bus Stop, Gate irons",
		Items: []models.OrderItem{
			{ItemID: "item_combo", Name: "3RICE 2CHICKEN 2PLANTAIN", Quantity: 3, UnitPrice: 5000, EntityID: models.EntityRestaurant},
			{ItemID: "item_suya", Name: "Suya", Quantity: 1, UnitPrice: 12, EntityID: models.EntityRestaurant},
		},
		Subtotal:          15012,
		ExtraChargesTotal: 1800,
		Total:             16812,
		Status:            models.OrderStatusPending,
		ServerNotes:       "Rider: atiku (08121266163)",
		CreatedAt:         now.Add(-4 * time.Minute),
	}); err != nil {
		t.Fatalf("persist confirmed order: %v", err)
	}
	if err := h.db.RecordTransaction(&models.Transaction{
		ID:             "tx_5838BD",
		OrderID:        "5838BD",
		WorkspaceID:    string(models.WorkspaceRestaurant),
		Timestamp:      now.UnixMilli(),
		PaymentMethod:  "WhatsApp Transfer",
		AmountPaid:     16812,
		Subtotal:       15012,
		Total:          16812,
		Status:         "PAID",
		ReceiptPrinted: true,
	}); err != nil {
		t.Fatalf("record transaction: %v", err)
	}

	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, staged_order_id, linked_order_id, order_stage, last_message_text, last_message_at, jid)
		VALUES (?, 'Success', 'AI_HANDLING', '5838BD', '5838BD', 'CONFIRMED', 'Ok', ?, '2348071637848@s.whatsapp.net')`,
		phone, nowUnix)
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_conversation_orders (phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, '5838BD', 'RESTAURANT', 16812, 'PENDING', ?)`,
		phone, nowUnix-120)
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES ('m_ok_dup', ?, 0, 'Ok', ?)`,
		phone, nowUnix)

	// 1. Confused AI tries to re-submit the exact same items with the older landmark -> MUST be blocked (200 OK, no new order, staged_order_id untouched)
	dupBody := `{"items":[{"item_id":"item_combo","quantity":3},{"item_id":"item_suya","quantity":1}],"table":"Delivery: Success (080716378484) - 2, Iya Road, off Oshin Bus Stop, Ipaja, Lagos, Landmark: Gate irons"}`
	req1 := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(dupBody))
	req1.Header.Set("Content-Type", "application/json")
	resp1, err := app.Test(req1)
	if err != nil {
		t.Fatalf("POST duplicate order: %v", err)
	}
	if resp1.StatusCode != 200 {
		var raw bytes.Buffer
		_, _ = raw.ReadFrom(resp1.Body)
		t.Fatalf("duplicate post-confirmation order status = %d, want 200 (blocked); body = %s", resp1.StatusCode, raw.String())
	}
	var out1 map[string]interface{}
	_ = json.NewDecoder(resp1.Body).Decode(&out1)
	if prevented, _ := out1["duplicate_order_prevented"].(bool); !prevented {
		t.Errorf("expected duplicate_order_prevented=true, got %v", out1["duplicate_order_prevented"])
	}
	if oid, _ := out1["order_id"].(string); oid != "5838BD" {
		t.Errorf("returned order_id = %q, want original 5838BD", oid)
	}

	var totalOrders int
	_ = h.db.RawDB().QueryRow(`SELECT COUNT(*) FROM orders`).Scan(&totalOrders)
	if totalOrders != 1 {
		t.Errorf("orders table count = %d, want 1 (no duplicate staged order created)", totalOrders)
	}

	var stagedID, orderStage string
	_ = h.db.RawDB().QueryRow(`SELECT staged_order_id, order_stage FROM ai_conversations WHERE phone = ?`, phone).Scan(&stagedID, &orderStage)
	if stagedID != "5838BD" || orderStage != "CONFIRMED" {
		t.Errorf("conversation state = (%q, %q), want (\"5838BD\", \"CONFIRMED\")", stagedID, orderStage)
	}

	// 2. Customer explicitly asks to place the same order again -> allowed to create a new staged order!
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES ('m_reorder', ?, 0, 'Please send me the exact same order again for my brother', ?)`,
		phone, nowUnix+30)
	_, _ = h.db.RawDB().Exec(`UPDATE ai_conversations SET last_message_text = 'Please send me the exact same order again for my brother', last_message_at = ? WHERE phone = ?`, nowUnix+30, phone)

	req2 := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(dupBody))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := app.Test(req2, 10000)
	if err != nil {
		t.Fatalf("POST explicit reorder: %v", err)
	}
	if resp2.StatusCode != 201 {
		var raw bytes.Buffer
		_, _ = raw.ReadFrom(resp2.Body)
		t.Fatalf("explicit reorder status = %d, want 201; body = %s", resp2.StatusCode, raw.String())
	}
}

// Reproduces the exact LRQPBB bug:
// An older unpaid PENDING order (#LRQPBB, yy × 3) exists on Table 1 in the database.
// When a WhatsApp customer (21685591875726) places a new order for Pepsi × 2 at Restaurant Table 1,
// CreateOrder must NOT merge into the unlinked #LRQPBB order; it must create a fresh AI_STAGED order
// and link staged_order_id + order_stage='AWAITING_CHARGES' to the customer's conversation so the
// staff payment confirmation modal is displayed in the AI Assistant UI.
func TestWhatsAppNewOrderDoesNotMergeIntoUnlinkedTableOrderAndLinksStagingModal(t *testing.T) {
	app, h := newWhatsAppFlowTestApp(t, models.RoleAIAssistant, "")
	seedItem(t, h.db, "item_yy", "yy", "RESTAURANT", "FOOD")
	seedItem(t, h.db, "item_pepsi", "Pepsi", "RESTAURANT", "BAR")
	seedTable(t, h.db, models.WorkspaceRestaurant, 1)

	// Unlinked PENDING order on Table 1 (#LRQPBB)
	if err := h.db.PersistOrder(&models.MasterOrder{
		OrderID:     "LRQPBB",
		OrderType:   "DINE_IN",
		WorkspaceID: models.WorkspaceRestaurant,
		TableID:     "tbl_RESTAURANT_01",
		TableLabel:  "Table 01",
		Items: []models.OrderItem{
			{ItemID: "item_yy", Name: "yy", Quantity: 3, UnitPrice: 77, EntityID: models.EntityRestaurant},
		},
		Subtotal:  231,
		Total:     231,
		Status:    models.OrderStatusPending,
		CreatedAt: time.Now().Add(-30 * time.Minute),
	}); err != nil {
		t.Fatalf("persist LRQPBB: %v", err)
	}

	nowUnix := time.Now().Unix()
	phone := "21685591875726"
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, staged_order_id, linked_order_id, order_stage, last_message_text, last_message_at, jid)
		VALUES (?, 'Guest', 'AI_HANDLING', '', '', '', 'yh', ?, '21685591875726@lid')`,
		phone, nowUnix)
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES ('m_pepsi_yh', ?, 0, 'yh', ?)`,
		phone, nowUnix)

	body := `{"items":[{"item_id":"item_pepsi","quantity":2}],"table":"Restaurant Table 1"}`
	req := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, 10000)
	if err != nil {
		t.Fatalf("POST /api/v1/orders: %v", err)
	}
	if resp.StatusCode != 201 {
		var raw bytes.Buffer
		_, _ = raw.ReadFrom(resp.Body)
		t.Fatalf("status = %d, want 201 (new staged order); body = %s", resp.StatusCode, raw.String())
	}

	var out map[string]interface{}
	_ = json.NewDecoder(resp.Body).Decode(&out)
	newOrderID, _ := out["order_id"].(string)
	if newOrderID == "" || newOrderID == "LRQPBB" {
		t.Fatalf("order_id = %q, must be a new staged order and NOT merged into LRQPBB", newOrderID)
	}

	var stagedID, orderStage string
	_ = h.db.RawDB().QueryRow(`SELECT staged_order_id, order_stage FROM ai_conversations WHERE phone = ?`, phone).Scan(&stagedID, &orderStage)
	if stagedID != newOrderID || orderStage != "AWAITING_CHARGES" {
		t.Errorf("conversation staging = (%q, %q), want (%q, \"AWAITING_CHARGES\") so staff confirmation modal appears", stagedID, orderStage, newOrderID)
	}
}

func TestConcurrentChuksAndRoyOrdersDoNotCrossContaminate(t *testing.T) {
	app, h := newWhatsAppFlowTestApp(t, models.RoleAIAssistant, "")
	seedItem(t, h.db, "item_catfish", "Grilled Catfish", "RESTAURANT", "FOOD")
	seedItem(t, h.db, "item_suya", "Suya Rice Bowl", "RESTAURANT", "FOOD")

	chuksPhone := "2348011111111"
	royPhone := "2348022222222"
	nowUnix := time.Now().Unix()

	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, staged_order_id, linked_order_id, order_stage, last_message_text, last_message_at)
		VALUES (?, 'Chuks', 'AI_HANDLING', '', '', '', '2 grilled catfish delivery to Wuse', ?)`,
		chuksPhone, nowUnix-3)
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES ('m_chuks_1', ?, 0, 'Please give me 2 grilled catfish for delivery to Wuse', ?)`,
		chuksPhone, nowUnix-3)

	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, staged_order_id, linked_order_id, order_stage, last_message_text, last_message_at)
		VALUES (?, 'Roy', 'AI_HANDLING', '', '', '', '1 suya rice bowl for delivery to Garki', ?)`,
		royPhone, nowUnix-1)
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES ('m_roy_1', ?, 0, 'I want 1 suya rice bowl delivered to Garki', ?)`,
		royPhone, nowUnix-1)

	// 1. Place Chuks's order (catfish) even though Roy sent the latest timestamp message.
	req1 := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(`{"items":[{"item_id":"item_catfish","quantity":2}],"table":"Delivery: Chuks (08011111111) - 14 Wuse II Street, Abuja, Landmark: Beside Banex"}`))
	req1.Header.Set("Content-Type", "application/json")
	resp1, err := app.Test(req1, 10000)
	if err != nil {
		t.Fatalf("POST Chuks order: %v", err)
	}
	if resp1.StatusCode != 201 {
		var raw bytes.Buffer
		_, _ = raw.ReadFrom(resp1.Body)
		t.Fatalf("Chuks order status = %d, want 201; body=%s", resp1.StatusCode, raw.String())
	}
	var out1 map[string]interface{}
	_ = json.NewDecoder(resp1.Body).Decode(&out1)
	chuksOrderID, _ := out1["order_id"].(string)

	var chuksStaged, royStaged string
	_ = h.db.RawDB().QueryRow(`SELECT staged_order_id FROM ai_conversations WHERE phone = ?`, chuksPhone).Scan(&chuksStaged)
	_ = h.db.RawDB().QueryRow(`SELECT staged_order_id FROM ai_conversations WHERE phone = ?`, royPhone).Scan(&royStaged)
	if chuksStaged != chuksOrderID || chuksStaged == "" {
		t.Errorf("Chuks staged_order_id = %q, want %q", chuksStaged, chuksOrderID)
	}
	if royStaged != "" {
		t.Errorf("Roy staged_order_id = %q, must NOT receive Chuks's order", royStaged)
	}

	// 2. Place Roy's order (suya rice bowl). Must link to Roy without overwriting Chuks's staged_order_id.
	req2 := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(`{"items":[{"item_id":"item_suya","quantity":1}],"table":"Delivery: Roy (08022222222) - 22 Garki Area 11, Abuja, Landmark: Opposite UTC"}`))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := app.Test(req2, 10000)
	if err != nil {
		t.Fatalf("POST Roy order: %v", err)
	}
	if resp2.StatusCode != 201 {
		var raw bytes.Buffer
		_, _ = raw.ReadFrom(resp2.Body)
		t.Fatalf("Roy order status = %d, want 201; body=%s", resp2.StatusCode, raw.String())
	}
	var out2 map[string]interface{}
	_ = json.NewDecoder(resp2.Body).Decode(&out2)
	royOrderID, _ := out2["order_id"].(string)

	_ = h.db.RawDB().QueryRow(`SELECT staged_order_id FROM ai_conversations WHERE phone = ?`, chuksPhone).Scan(&chuksStaged)
	_ = h.db.RawDB().QueryRow(`SELECT staged_order_id FROM ai_conversations WHERE phone = ?`, royPhone).Scan(&royStaged)
	if chuksStaged != chuksOrderID {
		t.Errorf("Chuks staged_order_id changed to %q, want %q", chuksStaged, chuksOrderID)
	}
	if royStaged != royOrderID || royOrderID == "" || royOrderID == chuksOrderID {
		t.Errorf("Roy staged_order_id = %q (order %q), must have his own distinct order", royStaged, royOrderID)
	}

	// 3. Ambiguous item with two concurrent chats having no clue must NOT guess and overwrite either chat.
	seedItem(t, h.db, "item_water", "Bottled Water", "RESTAURANT", "BAR")
	req3 := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(`{"items":[{"item_id":"item_water","quantity":1}],"table":"Takeaway"}`))
	req3.Header.Set("Content-Type", "application/json")
	resp3, err := app.Test(req3, 10000)
	if err != nil {
		t.Fatalf("POST ambiguous order: %v", err)
	}
	if resp3.StatusCode != 201 {
		t.Fatalf("ambiguous order status = %d, want 201", resp3.StatusCode)
	}
	var out3 map[string]interface{}
	_ = json.NewDecoder(resp3.Body).Decode(&out3)
	ambigID, _ := out3["order_id"].(string)
	_ = h.db.RawDB().QueryRow(`SELECT staged_order_id FROM ai_conversations WHERE phone = ?`, chuksPhone).Scan(&chuksStaged)
	_ = h.db.RawDB().QueryRow(`SELECT staged_order_id FROM ai_conversations WHERE phone = ?`, royPhone).Scan(&royStaged)
	if chuksStaged == ambigID || royStaged == ambigID {
		t.Errorf("ambiguous order %q must NOT overwrite Chuks (%q) or Roy (%q)", ambigID, chuksStaged, royStaged)
	}
}

func TestDeliveryWhatsAppPhoneAndOptionalLandmarkAllowed(t *testing.T) {
	app, h := newWhatsAppFlowTestApp(t, models.RoleAIAssistant, "")
	seedItem(t, h.db, "item_jollof", "Jollof Rice", "RESTAURANT", "FOOD")

	now := time.Now().Unix()
	phone := "213382682689900"
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, jid)
		VALUES (?, 'Tobi', 'AI_HANDLING', 'Deliver to 14 Admiralty Road', ?, '213382682689900@lid')`, phone, now)
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES ('m_wa_opt', ?, 0, 'Deliver to 14 Admiralty Road', ?)`, phone, now)

	body := `{"items":[{"itemID":"item_jollof","item_id":"item_jollof","quantity":1}],"table":"Delivery: Tobi (WhatsApp) - 14 Admiralty Road"}`
	req := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, 10000)
	if err != nil {
		t.Fatalf("POST delivery without landmark: %v", err)
	}
	if resp.StatusCode != 201 {
		var raw bytes.Buffer
		_, _ = raw.ReadFrom(resp.Body)
		t.Fatalf("status = %d, want 201; body = %s", resp.StatusCode, raw.String())
	}

	// Verify AI cannot order an item toggled OFF on today's AI menu availability list
	seedItem(t, h.db, "item_off", "Pounded Yam", "RESTAURANT", "FOOD")
	if err := database.SetAIMenuItemAvailability(h.db, "item_off", false, "Superadmin"); err != nil {
		t.Fatalf("SetAIMenuItemAvailability: %v", err)
	}
	offBody := `{"items":[{"itemID":"item_off","item_id":"item_off","quantity":1}],"table":"Restaurant Walk-in"}`
	reqOff := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(offBody))
	reqOff.Header.Set("Content-Type", "application/json")
	respOff, err := app.Test(reqOff, 10000)
	if err != nil {
		t.Fatalf("POST disabled AI item: %v", err)
	}
	if respOff.StatusCode != 400 {
		t.Fatalf("disabled AI item status = %d, want 400", respOff.StatusCode)
	}
}
