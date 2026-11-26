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
	"github.com/officialmsc/rms/internal/models"
)

const stagedTestPhone = "2348012345678"

// seedStagedDelivery writes the smallest order and conversation that exercise
// the payment and dispatch endpoints. The order is written through the normal
// repository so the test cannot accidentally pass against a shape the real
// CreateOrder path would never produce.
func seedStagedDelivery(t *testing.T, db database.DB, orderID string, status models.OrderStatus) {
	t.Helper()

	order := &models.MasterOrder{
		OrderID:     orderID,
		OrderNumber: 4101,
		OrderType:   "DELIVERY",
		WorkspaceID: models.WorkspaceRestaurant,
		TableLabel:  "Delivery: 12B Admiralty Way, Lekki Phase 1, Landmark: Beside GTBank",
		Items: []models.OrderItem{
			{
				ItemID:    "jollof_001",
				Name:      "Jollof Rice",
				Quantity:  2,
				UnitPrice: 2500,
				EntityID:  models.EntityRestaurant,
			},
		},
		Subtotal:  5000,
		Tax:       0,
		Total:     5000,
		Status:    status,
		CreatedAt: time.Now().UTC(),
	}
	if err := db.PersistOrder(order); err != nil {
		t.Fatalf("persist staged order: %v", err)
	}

	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations
			(phone, customer_name, handling_state, workspace_id, staged_order_id, order_stage, last_message_text, last_message_at)
		VALUES (?, 'Test Guest', 'STAFF_HANDLING', 'RESTAURANT', ?, 'AWAITING_PAYMENT', 'Receipt attached', unixepoch())`,
		stagedTestPhone, orderID); err != nil {
		t.Fatalf("seed conversation: %v", err)
	}
}

func newStagedDeliveryApp(t *testing.T, orderID string, status models.OrderStatus) (*fiber.App, database.DB, *stubBridge) {
	t.Helper()

	aiTestDBCounter++
	dsn := fmt.Sprintf("file:ai_staged_%d_%s?mode=memory&cache=shared", aiTestDBCounter, t.Name())
	db, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(db.Close)

	stub := useStubBridge(t, 0)
	seedStagedDelivery(t, db, orderID, status)

	h := NewAIHandler(db)
	app := fiber.New()
	app.Post("/ai/conversations/:phone/add-charges", h.AddStagedOrderCharges)
	app.Post("/ai/conversations/:phone/confirm-payment", h.ConfirmStagedOrderPayment)
	app.Post("/ai/conversations/:phone/delivered", h.MarkStagedOrderDelivered)
	app.Post("/ai/conversations/:phone/delivery-address", h.UpdateStagedDeliveryAddress)
	app.Post("/ai/conversations/:phone/rider", h.SendRiderDetails)
	return app, db, stub
}

func postStagedJSON(t *testing.T, app *fiber.App, path, body string) *http.Response {
	t.Helper()
	req := httptest.NewRequest("POST", path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}
	return resp
}

func TestStagedDeliveryPercentageChargeIsCalculated(t *testing.T) {
	app, db, _ := newStagedDeliveryApp(t, "STG100", models.OrderStatusStaged)

	resp := postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/add-charges",
		`{"extra_charges":[{"name":"Delivery Fee","type":"percent","amount":10}]}`)
	if resp.StatusCode != 200 {
		t.Fatalf("add charges status = %d, want 200", resp.StatusCode)
	}
	var body struct {
		Total   float64 `json:"total"`
		BillTxt string  `json:"bill_text"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&body)
	if body.Total != 5500 {
		t.Errorf("total = %.2f, want 5500 (10%% of 5000 added to 5000)", body.Total)
	}
	if !strings.Contains(body.BillTxt, "Delivery Fee (10%):") {
		t.Errorf("bill should name the percentage delivery fee, got:\n%s", body.BillTxt)
	}

	order, err := db.GetOrder("STG100")
	if err != nil || order == nil {
		t.Fatalf("reload order: %v", err)
	}
	if order.Total != 5500 {
		t.Errorf("stored total = %.2f, want 5500", order.Total)
	}
}

func TestConfirmStagedDeliveryRecordsPaymentAndKeepsDeliveredAction(t *testing.T) {
	app, db, stub := newStagedDeliveryApp(t, "STG200", models.OrderStatusStaged)

	// Give the order a 10% delivery fee first, so the confirmation also proves
	// the amount recorded is the amount on the bill.
	resp := postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/add-charges",
		`{"extra_charges":[{"name":"Delivery Fee","type":"percent","amount":10}]}`)
	if resp.StatusCode != 200 {
		t.Fatalf("add charges status = %d, want 200", resp.StatusCode)
	}

	resp = postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/confirm-payment",
		`{"payment_method":"WhatsApp Transfer"}`)
	if resp.StatusCode != 200 {
		t.Fatalf("confirm status = %d, want 200", resp.StatusCode)
	}

	var txCount int
	if err := db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = 'STG200'`).Scan(&txCount); err != nil {
		t.Fatalf("count transactions: %v", err)
	}
	if txCount != 1 {
		t.Fatalf("transactions = %d, want exactly 1 payment record", txCount)
	}
	var txTotal float64
	var method string
	if err := db.RawDB().QueryRow(`SELECT total, payment_method FROM transactions WHERE order_id = 'STG200'`).Scan(&txTotal, &method); err != nil {
		t.Fatalf("read transaction: %v", err)
	}
	if txTotal != 5500 {
		t.Errorf("transaction total = %.2f, want 5500", txTotal)
	}
	if method != "WhatsApp Transfer" {
		t.Errorf("payment method = %q, want WhatsApp Transfer", method)
	}

	order, err := db.GetOrder("STG200")
	if err != nil || order == nil {
		t.Fatalf("reload order: %v", err)
	}
	if order.Status != models.OrderStatusPending {
		t.Errorf("order status = %s, want PENDING", order.Status)
	}

	var stagedID, stage string
	if err := db.RawDB().QueryRow(`SELECT staged_order_id, order_stage FROM ai_conversations WHERE phone = ?`, stagedTestPhone).
		Scan(&stagedID, &stage); err != nil {
		t.Fatalf("read conversation: %v", err)
	}
	if stagedID != "STG200" {
		t.Errorf("staged_order_id = %q, want STG200 to keep the Delivered action attached", stagedID)
	}
	if stage != "CONFIRMED" {
		t.Errorf("order_stage = %q, want CONFIRMED", stage)
	}

	if len(stub.calls) == 0 {
		t.Fatal("expected the payment confirmation to be sent via the bridge")
	}
	sent := stub.calls[len(stub.calls)-1]["text"]
	want := "Payment confirmed! ✅\nOrder #STG200 is being prepared for dispatch. Our rider will contact you shortly."
	if sent != want {
		t.Errorf("confirmation text = %q, want %q", sent, want)
	}

	// A double-click must not record the same money twice.
	resp = postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/confirm-payment", `{}`)
	if resp.StatusCode != 200 {
		t.Fatalf("second confirm status = %d, want 200", resp.StatusCode)
	}
	if err := db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = 'STG200'`).Scan(&txCount); err != nil {
		t.Fatalf("count transactions after retry: %v", err)
	}
	if txCount != 1 {
		t.Errorf("transactions after retry = %d, want 1", txCount)
	}

	// Delivered is a fulfillment action only. The payment record must still be
	// exactly one, and the order must leave the active bill list.
	resp = postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/delivered", `{}`)
	if resp.StatusCode != 200 {
		t.Fatalf("delivered status = %d, want 200", resp.StatusCode)
	}
	order, err = db.GetOrder("STG200")
	if err != nil || order == nil {
		t.Fatalf("reload delivered order: %v", err)
	}
	if order.Status != models.OrderStatusFulfilled {
		t.Errorf("order status = %s, want FULFILLED", order.Status)
	}
	if err := db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = 'STG200'`).Scan(&txCount); err != nil {
		t.Fatalf("count transactions after delivered: %v", err)
	}
	if txCount != 1 {
		t.Errorf("transactions after delivered = %d, want 1 (Delivered must not record money)", txCount)
	}
	if err := db.RawDB().QueryRow(`SELECT staged_order_id FROM ai_conversations WHERE phone = ?`, stagedTestPhone).Scan(&stagedID); err != nil {
		t.Fatalf("read conversation after delivered: %v", err)
	}
	if stagedID != "" {
		t.Errorf("staged_order_id = %q, want empty after Delivered", stagedID)
	}
}

// Stage 11: once the money is in, staff hand the order to a rider and the
// customer is told who is coming. Without this the guest hears nothing between
// "payment confirmed" and the knock on the door and phones the restaurant to
// ask where their food is.
func TestRiderDetailsReachTheCustomerAndTheOrder(t *testing.T) {
	app, db, stub := newStagedDeliveryApp(t, "STG500", models.OrderStatusStaged)

	resp := postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/confirm-payment",
		`{"payment_method":"WhatsApp Transfer"}`)
	if resp.StatusCode != 200 {
		t.Fatalf("confirm status = %d, want 200", resp.StatusCode)
	}

	resp = postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/rider",
		`{"name":"Musa","phone":"08031234567"}`)
	if resp.StatusCode != 200 {
		t.Fatalf("rider status = %d, want 200", resp.StatusCode)
	}
	var body struct {
		Delivered   bool   `json:"delivered"`
		ServerNotes string `json:"server_notes"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&body)
	if !body.Delivered {
		t.Error("the rider details should be sent to the customer")
	}
	if !strings.Contains(body.ServerNotes, "Rider: Musa (08031234567)") {
		t.Errorf("server_notes = %q, want the rider recorded on the order", body.ServerNotes)
	}

	order, err := db.GetOrder("STG500")
	if err != nil || order == nil {
		t.Fatalf("reload order: %v", err)
	}
	if !strings.Contains(order.ServerNotes, "Rider: Musa (08031234567)") {
		t.Errorf("stored notes = %q, want the rider on the order the floor reads", order.ServerNotes)
	}
	// Assigning a rider is dispatch only. Payment and status must not move.
	if order.Status != models.OrderStatusPending {
		t.Errorf("order status = %s, want it left PENDING until Delivered", order.Status)
	}
	var txCount int
	if err := db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = 'STG500'`).Scan(&txCount); err != nil {
		t.Fatalf("count transactions: %v", err)
	}
	if txCount != 1 {
		t.Errorf("transactions = %d, want still 1 (a rider must not record money)", txCount)
	}

	sent := stub.calls[len(stub.calls)-1]["text"]
	if !strings.Contains(sent, "Musa") || !strings.Contains(sent, "08031234567") {
		t.Errorf("customer message should name the rider and their number, got:\n%s", sent)
	}

	// A corrected rider replaces the old one instead of stacking two names on
	// the bill.
	resp = postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/rider",
		`{"name":"Ada","phone":"08039999999"}`)
	if resp.StatusCode != 200 {
		t.Fatalf("rider replacement status = %d, want 200", resp.StatusCode)
	}
	order, err = db.GetOrder("STG500")
	if err != nil || order == nil {
		t.Fatalf("reload order: %v", err)
	}
	if got := strings.Count(order.ServerNotes, "Rider:"); got != 1 {
		t.Errorf("server_notes has %d rider lines, want 1: %q", got, order.ServerNotes)
	}
	if !strings.Contains(order.ServerNotes, "Ada") || strings.Contains(order.ServerNotes, "Musa") {
		t.Errorf("server_notes = %q, want the rider replaced with Ada", order.ServerNotes)
	}
}

func TestRiderDetailsRequireAPaidOrderAndAName(t *testing.T) {
	// Staged: the customer has not paid, so there is nothing to dispatch.
	app, _, _ := newStagedDeliveryApp(t, "STG600", models.OrderStatusStaged)
	resp := postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/rider",
		`{"name":"Musa","phone":"08031234567"}`)
	if resp.StatusCode != 409 {
		t.Fatalf("rider on an unpaid order = %d, want 409", resp.StatusCode)
	}

	resp = postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/rider",
		`{"phone":"08031234567"}`)
	if resp.StatusCode != 400 {
		t.Fatalf("rider without a name = %d, want 400", resp.StatusCode)
	}

	// PENDING but no transaction: the money was never recorded, so the rider
	// must not be dispatched on the strength of a status alone.
	pendingApp, _, _ := newStagedDeliveryApp(t, "STG601", models.OrderStatusPending)
	resp = postStagedJSON(t, pendingApp, "/ai/conversations/"+stagedTestPhone+"/rider",
		`{"name":"Musa","phone":"08031234567"}`)
	if resp.StatusCode != 409 {
		t.Fatalf("rider on an unrecorded payment = %d, want 409", resp.StatusCode)
	}
}

func TestDeliveredRefusesAnOrderWithNoPaymentRecord(t *testing.T) {
	app, _, _ := newStagedDeliveryApp(t, "STG300", models.OrderStatusPending)

	resp := postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/delivered", `{}`)
	if resp.StatusCode != 409 {
		t.Fatalf("delivered without payment status = %d, want 409", resp.StatusCode)
	}
}

func TestDeliveryAddressUpdateRequiresHouseStreetAndLandmark(t *testing.T) {
	app, db, _ := newStagedDeliveryApp(t, "STG400", models.OrderStatusStaged)

	resp := postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/delivery-address",
		`{"address":"Lekki","landmark":""}`)
	if resp.StatusCode != 400 {
		t.Fatalf("incomplete address status = %d, want 400", resp.StatusCode)
	}

	resp = postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/delivery-address",
		`{"address":"14 Admiralty Way, Lekki Phase 1","landmark":"Beside GTBank"}`)
	if resp.StatusCode != 200 {
		t.Fatalf("valid address status = %d, want 200", resp.StatusCode)
	}

	order, err := db.GetOrder("STG400")
	if err != nil || order == nil {
		t.Fatalf("reload order: %v", err)
	}
	if !strings.Contains(order.TableLabel, "14 Admiralty Way") ||
		!strings.Contains(order.TableLabel, "Beside GTBank") {
		t.Errorf("table label = %q, want full address and landmark", order.TableLabel)
	}
}

func TestStagedDineInAndWalkInConfirmationWording(t *testing.T) {
	dineIn := &models.MasterOrder{
		OrderID:    "CB1VRS",
		OrderType:  "DINE_IN",
		TableLabel: "Table 01",
		Total:      173.50,
	}
	dineMsg := stagedConfirmationMessage(dineIn)
	if !strings.Contains(dineMsg, "#CB1VRS") ||
		!strings.Contains(dineMsg, "has been received") ||
		!strings.Contains(dineMsg, "Table 01") ||
		!strings.Contains(dineMsg, "counter") {
		t.Errorf("unexpected dine-in confirmation wording:\n%s", dineMsg)
	}

	walkIn := &models.MasterOrder{
		OrderID:    "WK2200",
		OrderType:  "WALK_IN",
		TableLabel: "Takeout",
		Total:      2500,
	}
	walkMsg := stagedConfirmationMessage(walkIn)
	if !strings.Contains(walkMsg, "#WK2200") ||
		!strings.Contains(walkMsg, "has been received") ||
		!strings.Contains(walkMsg, "counter") {
		t.Errorf("unexpected walk-in confirmation wording:\n%s", walkMsg)
	}
}

func TestExtractDeliveryRecipientName(t *testing.T) {
	got := extractDeliveryRecipientName("Delivery: Chinedu Okafor (08031234567) - 12B Admiralty Way, Lekki Phase 1, Landmark: Beside GTBank")
	if got != "Chinedu Okafor" {
		t.Errorf("extractDeliveryRecipientName = %q, want %q", got, "Chinedu Okafor")
	}
	if empty := extractDeliveryRecipientName("Delivery: 12B Admiralty Way, Lekki Phase 1, Landmark: Beside GTBank"); empty != "" {
		t.Errorf("plain address without name prefix yielded %q, want empty", empty)
	}
}

func TestDeliveryAddressUpdateResolvesLIDAndUpdatesRiderPhoneInAwaitingPayment(t *testing.T) {
	aiTestDBCounter++
	dsn := fmt.Sprintf("file:ai_staged_lid_%d_%s?mode=memory&cache=shared", aiTestDBCounter, t.Name())
	db, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(db.Close)

	_ = useStubBridge(t, 0)
	order := &models.MasterOrder{
		OrderID:     "RK3B5T",
		OrderNumber: 4201,
		OrderType:   "DELIVERY",
		WorkspaceID: models.WorkspaceRestaurant,
		TableLabel:  "Delivery: Chuksbrownj (213382682689697) - 1 Oyebola Tiamiyu Street, Ayobo-Ishefun, Lagos, Landmark: Oshin Welder Bus-Stop",
		ServerNotes: "Delivery Address: Chuksbrownj (213382682689697) - 1 Oyebola Tiamiyu Street, Ayobo-Ishefun, Lagos, Landmark: Oshin Welder Bus-Stop",
		Items: []models.OrderItem{
			{ItemID: "beans_1", Name: "Beans", Quantity: 1, UnitPrice: 1400, EntityID: models.EntityRestaurant},
		},
		Subtotal:  1400,
		Total:     2600,
		Status:    models.OrderStatusStaged,
		CreatedAt: time.Now().UTC(),
	}
	if err := db.PersistOrder(order); err != nil {
		t.Fatalf("persist order: %v", err)
	}
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations
			(phone, real_phone, jid, customer_name, handling_state, workspace_id, staged_order_id, order_stage, last_message_text, last_message_at)
		VALUES ('213382682689697', '2348169999870', '213382682689697@lid', 'Chuksbrownj', 'STAFF_HANDLING', 'RESTAURANT', 'RK3B5T', 'AWAITING_PAYMENT', 'Bill sent', unixepoch())`); err != nil {
		t.Fatalf("seed conversation: %v", err)
	}

	h := NewAIHandler(db)
	app := fiber.New()
	app.Post("/ai/conversations/:phone/delivery-address", h.UpdateStagedDeliveryAddress)

	// Updating via @lid conversation key saves the edited rider phone cleanly.
	resp := postStagedJSON(t, app, "/ai/conversations/213382682689697/delivery-address",
		`{"customer_name":"Chuksbrownj","customer_phone":"08099988877","address":"1 Oyebola Tiamiyu Street, Ayobo-Ishefun, Lagos","landmark":"Oshin Welder Bus-Stop","notify":false}`)
	if resp.StatusCode != 200 {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	var resBody map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&resBody); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if gotLabel, _ := resBody["table_label"].(string); !strings.Contains(gotLabel, "08099988877") || strings.Contains(gotLabel, "213382682689697") {
		t.Fatalf("response table_label = %q, want edited phone and no @lid", gotLabel)
	}

	// Updating via real_phone alias also resolves the @lid conversation and updates rider phone.
	resp2 := postStagedJSON(t, app, "/ai/conversations/2348169999870/delivery-address",
		`{"customer_name":"Chuksbrownj","customer_phone":"2348169999870","address":"1 Oyebola Tiamiyu Street, Ayobo-Ishefun, Lagos","landmark":"Oshin Welder Bus-Stop","notify":false}`)
	if resp2.StatusCode != 200 {
		t.Fatalf("alias lookup status = %d, want 200", resp2.StatusCode)
	}

	updated, err := db.GetOrder("RK3B5T")
	if err != nil || updated == nil {
		t.Fatalf("reload order: %v", err)
	}
	if !strings.Contains(updated.TableLabel, "Chuksbrownj (2348169999870)") || strings.Contains(updated.TableLabel, "213382682689697") {
		t.Errorf("updated order TableLabel = %q, want updated phone without @lid", updated.TableLabel)
	}
}

func TestDeliveryAddressUpdateAllowsOptionalLandmarkAndWhatsAppFallback(t *testing.T) {
	app, db, _ := newStagedDeliveryApp(t, "STG_OPT", models.OrderStatusStaged)

	// Number + street name without landmark must succeed
	resp := postStagedJSON(t, app, "/ai/conversations/"+stagedTestPhone+"/delivery-address",
		`{"customer_name":"Amaka","customer_phone":"WhatsApp","address":"14 Admiralty Road","landmark":"","notify":false}`)
	if resp.StatusCode != 200 {
		t.Fatalf("number+street without landmark status = %d, want 200", resp.StatusCode)
	}

	order, err := db.GetOrder("STG_OPT")
	if err != nil || order == nil {
		t.Fatalf("reload order: %v", err)
	}
	if !strings.Contains(order.TableLabel, "Amaka (WhatsApp) - 14 Admiralty Road") {
		t.Errorf("TableLabel = %q, want Amaka (WhatsApp) - 14 Admiralty Road", order.TableLabel)
	}
}

func TestFormatShortOrderBillWithDottedLinesAndScreenshotReminder(t *testing.T) {
	delivOrder := &models.MasterOrder{
		OrderID:    "1WOQHY",
		OrderType:  "DELIVERY",
		TableLabel: "Delivery: (+2348121266163) - 1 Oyebola Tiamiyu Street, Oshin Welder Bus-Stop, Ayobo-Ishefun, Lagos",
		Items: []models.OrderItem{
			{Name: "Shawarma", Quantity: 2, UnitPrice: 16},
			{Name: "Chapman", Quantity: 2, UnitPrice: 1200},
		},
		Subtotal: 2432,
		Tax:      121.60,
		ExtraCharges: []models.ExtraCharge{
			{Name: "Delivery Fee", Type: "fixed", Amount: 1500},
			{Name: "Takeaway Pack", Type: "fixed", Amount: 300},
		},
		ExtraChargesTotal: 1800,
		Total:             4353.60,
	}
	paymentLines := []string{
		"Bank: First Bank PLC",
		"Account name: UJ Kitchen & Bar Ltd",
		"Account number: 0123456789",
	}

	delivBill := formatFinalBillMessageWithContext(delivOrder, paymentLines, "2348121266163", "")
	for _, want := range []string{
		"*UJ KITCHEN AND BAR - ORDER BILL*",
		"📍 1 Oyebola Tiamiyu Street, Oshin Welder Bus-Stop, Ayobo-Ishefun, Lagos | +2348121266163",
		"- 2x Shawarma - ₦32",
		"- 2x Chapman - ₦2,400",
		"Subtotal: ₦2,432",
		"Tax (5%): ₦121.60",
		"Delivery: ₦1,500",
		"Pack: ₦300",
		".................................\n*TOTAL: ₦4,353.60*\n.................................",
		"*Pay:* First Bank PLC - UJ Kitchen & Bar Ltd - *0123456789*",
		"Reply with your receipt screenshot of ₦4,353.60 here.*",
		"No cash on delivery.",
	} {
		if !strings.Contains(delivBill, want) {
			t.Errorf("delivery short bill missing %q\nGot:\n%s", want, delivBill)
		}
	}
	if strings.Contains(delivBill, "--------------------------------") || strings.Contains(delivBill, "*BANK PAYMENT DETAILS:*") {
		t.Errorf("short bill must not contain legacy dashed dividers or multi-line bank header:\n%s", delivBill)
	}
	// Screenshotting our own short bill must NEVER pass payment receipt classification.
	ocrCheck := ClassifyPaymentScreenshot(delivBill, 4353.60)
	if ocrCheck.IsBankReceipt {
		t.Errorf("short order bill screenshot must not verify as a bank receipt! reason=%q", ocrCheck.Reason)
	}

	pickupOrder := &models.MasterOrder{
		OrderID:    "PK9001",
		OrderType:  "WALK_IN",
		TableLabel: "Pickup",
		Items: []models.OrderItem{
			{Name: "Shawarma", Quantity: 2, UnitPrice: 16},
			{Name: "Chapman", Quantity: 2, UnitPrice: 1200},
		},
		Subtotal: 2432,
		Tax:      121.60,
		Total:    2553.60,
	}
	pickupBill := formatFinalBillMessageWithContext(pickupOrder, paymentLines, "", "10 Admiralty Road, Lekki")
	for _, want := range []string{
		"🛍️ Pickup (In-Restaurant) — 10 Admiralty Road, Lekki",
		"*TOTAL: ₦2,553.60*",
		"Reply with your receipt screenshot of ₦2,553.60 here.*",
		"Full payment required before prep.",
	} {
		if !strings.Contains(pickupBill, want) {
			t.Errorf("pickup short bill missing %q\nGot:\n%s", want, pickupBill)
		}
	}
	if strings.Contains(strings.ToLower(pickupBill), "no cash on delivery") {
		t.Errorf("pickup bill must not say cash on delivery:\n%s", pickupBill)
	}
}
