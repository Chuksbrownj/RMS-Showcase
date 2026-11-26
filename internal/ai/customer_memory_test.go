package ai

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

var memTestCounter int

func newTestMemoryDB(t *testing.T) database.DB {
	t.Helper()
	memTestCounter++
	dsn := fmt.Sprintf("file:ai_mem_%d_%s?mode=memory&cache=shared", memTestCounter, t.Name())
	db, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("failed to open test sqlite db: %v", err)
	}
	return db
}

func TestCustomerMemory_PreferencesAndReorder(t *testing.T) {
	db := newTestMemoryDB(t)
	defer db.Close()

	phone := "2348011223344"

	// Insert an order for this customer with item notes
	order1 := &models.MasterOrder{
		OrderID:    "ORD101",
		OrderType:  "DINE_IN",
		TableID:    "tbl_01",
		TableLabel: "Restaurant table 1",
		Total:      12000,
		Status:     models.OrderStatusFulfilled,
		Items: []models.OrderItem{
			{ItemID: "shawarma", Name: "Shawarma", Quantity: 2, Notes: "extra spicy with no onions"},
			{ItemID: "chapman", Name: "Chapman", Quantity: 1, Notes: "cold with extra lemon"},
		},
	}
	itemsJSON, _ := json.Marshal(order1.Items)

	_, err := db.RawDB().Exec(`
		INSERT INTO orders (order_id, order_type, table_id, table_label, total, status, items_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch() - 1000)`,
		order1.OrderID, order1.OrderType, order1.TableID, order1.TableLabel, order1.Total, string(order1.Status), string(itemsJSON),
	)
	if err != nil {
		t.Fatalf("failed to insert order: %v", err)
	}

	_, err = db.RawDB().Exec(`
		INSERT INTO ai_conversation_orders (phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, ?, 'RESTAURANT', ?, 'FULFILLED', unixepoch() - 1000)`,
		phone, order1.OrderID, order1.Total,
	)
	if err != nil {
		t.Fatalf("failed to insert ai_conversation_orders: %v", err)
	}

	// Refresh customer profile
	prof := RefreshCustomerProfile(db, phone)
	if prof == nil {
		t.Fatal("expected non-nil profile")
	}

	// Check Preferences Memory
	if pref, ok := prof.Preferences["Shawarma"]; !ok || pref != "extra spicy with no onions" {
		t.Errorf("expected Shawarma preference 'extra spicy with no onions', got %q", pref)
	}
	if pref, ok := prof.Preferences["Chapman"]; !ok || pref != "cold with extra lemon" {
		t.Errorf("expected Chapman preference 'cold with extra lemon', got %q", pref)
	}

	// Check Usual and Last order
	if prof.LastOrder == nil {
		t.Fatal("expected LastOrder to be set")
	}
	if prof.LastOrder.OrderID != "ORD101" {
		t.Errorf("expected LastOrder ID 'ORD101', got %q", prof.LastOrder.OrderID)
	}
	if prof.UsualOrder == nil {
		t.Fatal("expected UsualOrder to be set")
	}
	if prof.UsualOrder.Summary != "2x Shawarma, 1x Chapman" {
		t.Errorf("expected summary '2x Shawarma, 1x Chapman', got %q", prof.UsualOrder.Summary)
	}
}

func TestCustomerMemory_MultiAddressBook(t *testing.T) {
	db := newTestMemoryDB(t)
	defer db.Close()

	phone := "2348071637484"

	// 1. First order: Home in Ipaja
	ordHome := &models.MasterOrder{
		OrderID:    "ORD_H01",
		OrderType:  "DELIVERY",
		TableLabel: "Delivery: Success (08071637484) - 2, Iya Road, off Oshin Bus Stop, Ipaja, Lagos, Landmark: Gate irons",
		Total:      15000,
		Status:     models.OrderStatusFulfilled,
		Items: []models.OrderItem{
			{ItemID: "rice_chicken", Name: "Rice and Chicken", Quantity: 2},
		},
	}
	homeJSON, _ := json.Marshal(ordHome.Items)
	_, _ = db.RawDB().Exec(`
		INSERT INTO orders (order_id, order_type, table_label, total, status, items_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, unixepoch() - 2000)`,
		ordHome.OrderID, ordHome.OrderType, ordHome.TableLabel, ordHome.Total, string(ordHome.Status), string(homeJSON),
	)
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversation_orders (phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, ?, 'RESTAURANT', ?, 'FULFILLED', unixepoch() - 2000)`,
		phone, ordHome.OrderID, ordHome.Total,
	)

	// 2. Second order: Office in Lekki
	ordOffice := &models.MasterOrder{
		OrderID:    "ORD_O01",
		OrderType:  "DELIVERY",
		TableLabel: "Delivery: Success (08071637484) - 14 Admiralty Way, Lekki Phase 1 Office, Lagos, Landmark: Ebeano",
		Total:      18000,
		Status:     models.OrderStatusFulfilled,
		Items: []models.OrderItem{
			{ItemID: "suya", Name: "Suya", Quantity: 3},
		},
	}
	officeJSON, _ := json.Marshal(ordOffice.Items)
	_, _ = db.RawDB().Exec(`
		INSERT INTO orders (order_id, order_type, table_label, total, status, items_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, unixepoch() - 1000)`,
		ordOffice.OrderID, ordOffice.OrderType, ordOffice.TableLabel, ordOffice.Total, string(ordOffice.Status), string(officeJSON),
	)
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversation_orders (phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, ?, 'RESTAURANT', ?, 'FULFILLED', unixepoch() - 1000)`,
		phone, ordOffice.OrderID, ordOffice.Total,
	)

	// Refresh profile
	prof := RefreshCustomerProfile(db, phone)
	if prof.HomeAddress == "" {
		t.Error("expected HomeAddress to be resolved")
	}
	if prof.OfficeAddress == "" {
		t.Error("expected OfficeAddress to be resolved")
	}

	// Test ResolveCustomerSavedAddress
	addr, ok := ResolveCustomerSavedAddress(db, phone, "home")
	if !ok || addr != prof.HomeAddress {
		t.Errorf("resolve 'home' failed: got %q, want %q", addr, prof.HomeAddress)
	}

	addrOffice, okOffice := ResolveCustomerSavedAddress(db, phone, "deliver to my office")
	if !okOffice || addrOffice != prof.OfficeAddress {
		t.Errorf("resolve 'office' failed: got %q, want %q", addrOffice, prof.OfficeAddress)
	}
}

func TestDetectBillSplitRequest(t *testing.T) {
	cases := []struct {
		input       string
		total       float64
		wantPeople  int
		wantPer     float64
		wantMatched bool
	}{
		{"We are 4 people at Table 1, split the bill for us.", 24000, 4, 6000, true},
		{"split bill by 3", 15000, 3, 5000, true},
		{"split the bill for 4 people", 20000, 4, 5000, true},
		{"can you split the bill into 2", 10000, 2, 5000, true},
		{"how much per person for 5 of us", 25000, 5, 5000, true},
		{"split between two of us", 8000, 2, 4000, true},
		{"can we split 4 ways", 16000, 4, 4000, true},
		{"split the tab", 12000, 0, 0, false},
		{"just send the bill please", 12000, 0, 0, false},
	}

	for _, tc := range cases {
		people, per, matched := DetectBillSplitRequest(tc.input, tc.total)
		if matched != tc.wantMatched {
			t.Errorf("%q: matched = %v, want %v", tc.input, matched, tc.wantMatched)
			continue
		}
		if matched {
			if people != tc.wantPeople {
				t.Errorf("%q: people = %d, want %d", tc.input, people, tc.wantPeople)
			}
			if per != tc.wantPer {
				t.Errorf("%q: perPerson = %v, want %v", tc.input, per, tc.wantPer)
			}
		}
	}
}

func TestFormatPersonalizationContext(t *testing.T) {
	db := newTestMemoryDB(t)
	defer db.Close()

	phone := "2348099887766"

	// Setup profile directly
	prof := &CustomerProfile{
		Phone:         phone,
		CustomerName:  "Emeka",
		HomeAddress:   "Delivery: Emeka (08099887766) - 5 Green Street, Victoria Island, Landmark: Silverbird",
		OfficeAddress: "Delivery: Emeka (08099887766) - 10 Marina Plaza, Lagos Island, Landmark: Cathedral",
		Preferences: map[string]string{
			"Shawarma": "extra spicy no onions",
		},
		UsualOrder: &SavedOrderSummary{
			OrderID:   "ORD_U01",
			Summary:   "2x Shawarma, 1x Coke",
			Total:     10500,
			ItemsJSON: `[{"itemID":"shw","item_id":"shw","quantity":2},{"itemID":"ck","item_id":"ck","quantity":1}]`,
		},
	}
	_ = SaveCustomerProfile(db, prof)

	// 1. Bill Split formatting
	splitCtx := FormatPersonalizationContext(db, phone, "We are 3 people, split the bill for us", &models.MasterOrder{
		OrderID:    "ORD_LIVE",
		Total:      21000,
		TableLabel: "Table 2",
	})
	if splitCtx == "" {
		t.Fatal("expected non-empty context")
	}
	if !strings.Contains(splitCtx, "BILL SPLIT CALCULATION") {
		t.Error("expected BILL SPLIT CALCULATION in context")
	}
	if !strings.Contains(splitCtx, "7,000") {
		t.Error("expected 7,000 per person in context")
	}

	// 2. Preferences & Shortcuts in context
	normCtx := FormatPersonalizationContext(db, phone, "Hello I want to order food", nil)
	if !strings.Contains(normCtx, "extra spicy no onions") {
		t.Error("expected Shawarma preference in context")
	}
	if !strings.Contains(normCtx, "\"The Usual\" / \"Same thing\": 2x Shawarma, 1x Coke") {
		t.Error("expected The Usual shortcut in context")
	}
	if !strings.Contains(normCtx, "Green Street") || !strings.Contains(normCtx, "Marina Plaza") {
		t.Error("expected Home and Office addresses in context")
	}
	if !strings.Contains(normCtx, "Emeka") {
		t.Error("expected Customer Name 'Emeka' in context")
	}
	if !strings.Contains(normCtx, "DO NOT ASK FOR DETAILS ALREADY ON FILE") {
		t.Error("expected instructions not to re-ask for details already on file")
	}
}

func TestDetectAndProcessNameChange(t *testing.T) {
	db := newTestMemoryDB(t)
	defer db.Close()

	phone := "2348076179660"

	// Initial profile and conversation with name "Success"
	prof := &CustomerProfile{
		Phone:         phone,
		CustomerName:  "Success",
		HomeAddress:   "Delivery: Success (08071637484) - 2, Iya Road, off Oshin Bus Stop, Ipaja, Lagos, Landmark: Gate irons",
		OfficeAddress: "Delivery: Success (08071637484) - 14 Admiralty Way, Lekki Phase 1, Landmark: Ebeano",
	}
	_ = SaveCustomerProfile(db, prof)

	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, updated_at)
		VALUES (?, 'Success', 'AI_HANDLING', unixepoch())`, phone)

	// Test 1: "Please change my name to Roy"
	newName, changed, instr := DetectAndProcessNameChange(db, phone, "Please change my name to Roy")
	if !changed || newName != "Roy" {
		t.Fatalf("expected name change to 'Roy', got name=%q, changed=%v", newName, changed)
	}
	if !strings.Contains(instr, "Roy") {
		t.Errorf("expected instruction to mention Roy, got: %s", instr)
	}

	// Verify database was updated
	var dbName string
	_ = db.RawDB().QueryRow("SELECT customer_name FROM ai_conversations WHERE phone = ?", phone).Scan(&dbName)
	if dbName != "Roy" {
		t.Errorf("expected ai_conversations customer_name 'Roy', got %q", dbName)
	}

	// Verify customer_profile and saved delivery address recipient were updated to Roy!
	updatedProf := GetCustomerProfile(db, phone)
	if updatedProf.CustomerName != "Roy" {
		t.Errorf("expected profile name 'Roy', got %q", updatedProf.CustomerName)
	}
	if !strings.Contains(updatedProf.HomeAddress, "Delivery: Roy") {
		t.Errorf("expected HomeAddress recipient to be updated to Roy, got %q", updatedProf.HomeAddress)
	}
	if !strings.Contains(updatedProf.OfficeAddress, "Delivery: Roy") {
		t.Errorf("expected OfficeAddress recipient to be updated to Roy, got %q", updatedProf.OfficeAddress)
	}

	// Test 2: "Call me David"
	newName2, changed2, _ := DetectAndProcessNameChange(db, phone, "You can call me David please")
	if !changed2 || newName2 != "David" {
		t.Fatalf("expected name change to 'David', got name=%q, changed=%v", newName2, changed2)
	}

	// Test 3: Non-name phrases must NOT trigger name change
	ignoredPhrases := []string{
		"I am hungry",
		"I am ordering rice",
		"I am here",
		"I am ready",
		"deliver to table 1",
		"please send the bill",
	}
	for _, phrase := range ignoredPhrases {
		_, chg, _ := DetectAndProcessNameChange(db, phone, phrase)
		if chg {
			t.Errorf("phrase %q should NOT have triggered name change", phrase)
		}
	}
}

func TestResolveCustomerSavedAddress_GenericQueries(t *testing.T) {
	db := newTestMemoryDB(t)
	defer db.Close()

	phone := "2348076179660"
	prof := &CustomerProfile{
		Phone:        phone,
		CustomerName: "Success",
		HomeAddress:  "Delivery: Success (08071637484) - 2, Iya Road, off Oshin Bus Stop, Ipaja, Lagos, Landmark: Gate irons",
	}
	_ = SaveCustomerProfile(db, prof)

	// "delivery" or "default" or "saved address" should all resolve to HomeAddress
	for _, query := range []string{"delivery", "deliver", "saved address", "my address", "default"} {
		addr, ok := ResolveCustomerSavedAddress(db, phone, query)
		if !ok || addr != prof.HomeAddress {
			t.Errorf("query %q failed to resolve: got ok=%v, addr=%q", query, ok, addr)
		}
	}
}

func TestDetectComplementaryPairingSuggestion(t *testing.T) {
	// Scenario 1: Customer orders "1 portion of Grilled Catfish" with favorite drinks "Chapman" and "Craft IPA"
	prof := &CustomerProfile{
		Phone:          "2348076179660",
		CustomerName:   "Success",
		FavoriteDrinks: []string{"Chapman", "Craft IPA"},
		FavoriteFoods:  []string{"Suya"},
	}

	suggestion := DetectComplementaryPairingSuggestion(prof, "I want 1 portion of Grilled Catfish at Table 1.")
	if !strings.Contains(suggestion, "Chapman or Craft IPA") {
		t.Errorf("expected suggestion to mention 'Chapman or Craft IPA', got: %s", suggestion)
	}
	if !strings.Contains(suggestion, "You usually enjoy a chilled Chapman or Craft IPA with your grill") {
		t.Errorf("expected suggestion phrase 'You usually enjoy a chilled Chapman or Craft IPA with your grill', got: %s", suggestion)
	}

	// Scenario 2: Customer orders drinks only, has favorite food "Suya"
	drinkOnlySuggestion := DetectComplementaryPairingSuggestion(prof, "Bring 2 cold Heinekens to Table 2 please")
	if !strings.Contains(drinkOnlySuggestion, "Since you love Suya") {
		t.Errorf("expected drink suggestion to mention 'Since you love Suya', got: %s", drinkOnlySuggestion)
	}

	// Scenario 3: Customer orders both food AND drink
	bothSuggestion := DetectComplementaryPairingSuggestion(prof, "I want 1 Grilled Catfish and 1 Chapman")
	if bothSuggestion != "" {
		t.Errorf("expected no pairing suggestion when food and drink are both ordered, got: %s", bothSuggestion)
	}
}

func TestOperatingServiceStatus(t *testing.T) {
	db := newTestMemoryDB(t)
	defer db.Close()

	handler := NewAIHandler(db, nil, nil)

	// 1. Default hours (10:00 AM - 11:00 PM Daily)
	status := handler.getOperatingServiceStatus()
	if !strings.Contains(status, "Service Status:") {
		t.Errorf("expected status string, got %s", status)
	}

	// 2. Manual temporary closure
	_, _ = db.RawDB().Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('store_temporarily_closed', 'true')`)
	closedStatus := handler.getOperatingServiceStatus()
	if !strings.Contains(closedStatus, "TEMPORARILY CLOSED") {
		t.Errorf("expected TEMPORARILY CLOSED, got %s", closedStatus)
	}

	// 3. Reset closure and check custom operating hours from settings
	_, _ = db.RawDB().Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('store_temporarily_closed', 'false')`)
	_, _ = db.RawDB().Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('operating_hours_open', '08:00')`)
	_, _ = db.RawDB().Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('operating_hours_close', '22:00')`)
	_, _ = db.RawDB().Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('operating_days', 'Mon - Sat')`)
	customStatus := handler.getOperatingServiceStatus()
	if !strings.Contains(customStatus, "8:00 AM – 10:00 PM Mon - Sat") {
		t.Errorf("expected custom range '8:00 AM – 10:00 PM Mon - Sat', got %s", customStatus)
	}
}

func TestExpireStaleUnconfirmedOrders(t *testing.T) {
	db := newTestMemoryDB(t)
	defer db.Close()

	handler := NewAIHandler(db)

	phone1 := "2348099887766"
	staleOrderID := "STALE1"

	// 1. Create an unconfirmed order created 70 minutes ago
	_, err := db.RawDB().Exec(`
		INSERT INTO orders (order_id, status, total, created_at)
		VALUES (?, 'PENDING', 5000, datetime('now', '-70 minutes'))`, staleOrderID)
	if err != nil {
		t.Fatalf("failed to insert stale order: %v", err)
	}
	_, err = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, staged_order_id, order_stage, updated_at)
		VALUES (?, ?, 'AWAITING_PAYMENT', unixepoch() - 4200)`, phone1, staleOrderID)
	if err != nil {
		t.Fatalf("failed to insert ai_conversation: %v", err)
	}

	// 2. Create a recent order created 10 minutes ago
	freshOrderID := "FRESH1"
	phone2 := "2348011112222"
	_, _ = db.RawDB().Exec(`
		INSERT INTO orders (order_id, status, total, created_at)
		VALUES (?, 'PENDING', 3000, datetime('now', '-10 minutes'))`, freshOrderID)
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, staged_order_id, order_stage, updated_at)
		VALUES (?, ?, 'AWAITING_PAYMENT', unixepoch() - 600)`, phone2, freshOrderID)

	// Run expiration
	cancelled, err := handler.ExpireStaleUnconfirmedOrders()
	if err != nil {
		t.Fatalf("ExpireStaleUnconfirmedOrders failed: %v", err)
	}

	foundStale := false
	for _, id := range cancelled {
		if id == staleOrderID {
			foundStale = true
		}
		if id == freshOrderID {
			t.Errorf("fresh order %s was prematurely cancelled!", freshOrderID)
		}
	}
	if !foundStale {
		t.Errorf("expected stale order %s to be cancelled, got %v", staleOrderID, cancelled)
	}

	// Verify order status in DB
	var ordStatus string
	_ = db.RawDB().QueryRow(`SELECT status FROM orders WHERE order_id = ?`, staleOrderID).Scan(&ordStatus)
	if ordStatus != "CANCELLED" {
		t.Errorf("expected order status CANCELLED, got %s", ordStatus)
	}

	var convStage, stagedID string
	_ = db.RawDB().QueryRow(`SELECT order_stage, staged_order_id FROM ai_conversations WHERE phone = ?`, phone1).Scan(&convStage, &stagedID)
	if convStage != "CANCELLED" || stagedID != "" {
		t.Errorf("expected convStage=CANCELLED, stagedID='', got %s, %s", convStage, stagedID)
	}
}

func TestCustomerMemory_SavedDeliveryAddress_NeverConcealed(t *testing.T) {
	db := newTestMemoryDB(t)
	defer db.Close()

	phone := "21685591875726"

	// 1. Past order #X10IX6 with full delivery address and SQLite standard datetime string
	orderX := &models.MasterOrder{
		OrderID:    "X10IX6",
		OrderType:  "DELIVERY",
		TableLabel: "Delivery: ...Roy (21685591875726) - 5 Halogen Street, off So Easy, Ipaja Ayobo, Lagos, Landmark: So Easy",
		Total:      2800,
		Status:     models.OrderStatusFulfilled,
		Items: []models.OrderItem{
			{ItemID: "beans", Name: "Beans", Quantity: 2},
		},
	}
	itemsJSON, _ := json.Marshal(orderX.Items)

	_, err := db.RawDB().Exec(`
		INSERT INTO orders (order_id, order_type, table_label, total, status, items_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, '2026-11-10 12:00:00')`,
		orderX.OrderID, orderX.OrderType, orderX.TableLabel, orderX.Total, string(orderX.Status), string(itemsJSON),
	)
	if err != nil {
		t.Fatalf("failed to insert order X10IX6: %v", err)
	}

	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversation_orders (phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, ?, 'RESTAURANT', ?, 'FULFILLED', unixepoch() - 3600)`,
		phone, orderX.OrderID, orderX.Total,
	)

	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, updated_at)
		VALUES (?, 'Roy', 'AI_HANDLING', unixepoch())`, phone)

	// 2. Refresh customer profile
	prof := RefreshCustomerProfile(db, phone)
	if prof == nil {
		t.Fatalf("expected customer profile, got nil")
	}
	if prof.HomeAddress == "" {
		t.Fatalf("expected prof.HomeAddress to be populated from order X10IX6, got empty")
	}
	if !strings.Contains(prof.HomeAddress, "5 Halogen Street") {
		t.Errorf("expected HomeAddress to contain '5 Halogen Street', got: %s", prof.HomeAddress)
	}

	// 3. Format personalization context
	ctx := FormatPersonalizationContext(db, phone, "I want 2 portions of beans delivered", nil)
	if !strings.Contains(ctx, "5 Halogen Street") {
		t.Errorf("expected personalization context to contain physical street address, got:\n%s", ctx)
	}
	if !strings.Contains(ctx, "READ OUT SAVED DELIVERY ADDRESS (NEVER CONCEAL)") {
		t.Errorf("expected context to instruct reading out address without concealing, got:\n%s", ctx)
	}

	// 4. ResolveCustomerSavedAddress
	resolved, ok := ResolveCustomerSavedAddress(db, phone, "saved address")
	if !ok || !strings.Contains(resolved, "5 Halogen Street") {
		t.Errorf("expected ResolveCustomerSavedAddress to return full address, got: %q (ok=%v)", resolved, ok)
	}

	// 5. Staged order #Q2T945 with placeholder address is auto-healed in GetConversations
	orderQ := &models.MasterOrder{
		OrderID:    "Q2T945",
		OrderType:  "DELIVERY",
		TableLabel: "Delivery: ...Roy (21685591875726) - saved delivery address on file",
		Total:      1400,
		Status:     models.OrderStatusStaged,
	}
	_, _ = db.RawDB().Exec(`
		INSERT INTO orders (order_id, order_type, table_label, total, status, created_at)
		VALUES (?, ?, ?, ?, 'AI_STAGED', datetime('now'))`,
		orderQ.OrderID, orderQ.OrderType, orderQ.TableLabel, orderQ.Total,
	)
	_, _ = db.RawDB().Exec(`
		UPDATE ai_conversations
		SET staged_order_id = 'Q2T945', order_stage = 'AWAITING_CHARGES'
		WHERE phone = ?`, phone)

	handler := NewAIHandler(db)
	app := fiber.New()
	app.Get("/conversations", handler.GetConversations)

	req := httptest.NewRequest("GET", "/conversations", nil)
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("failed to call /conversations: %v", err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 OK, got %d", resp.StatusCode)
	}

	// Verify orderQ's table_label in database was healed to the real physical address
	var healedLabel string
	_ = db.RawDB().QueryRow(`SELECT table_label FROM orders WHERE order_id = 'Q2T945'`).Scan(&healedLabel)
	if !strings.Contains(healedLabel, "5 Halogen Street") {
		t.Errorf("expected order Q2T945 table_label to be healed to physical address, got: %s", healedLabel)
	}
}

func TestFormatPersonalizationContext_FirstTimeGuestAndNoSavedAddress(t *testing.T) {
	db := newTestMemoryDB(t)
	defer db.Close()

	// Case 1: Completely unknown brand-new contact (prof == nil)
	ctxUnknown := FormatPersonalizationContext(db, "2348000009991", "Hello", nil)
	if !strings.Contains(ctxUnknown, "Welcome to UJ Kitchen and Bar today!") {
		t.Errorf("expected first-time greeting for unknown guest, got:\n%s", ctxUnknown)
	}
	if !strings.Contains(ctxUnknown, "NO SAVED DELIVERY ADDRESS ON FILE") {
		t.Errorf("expected NO SAVED DELIVERY ADDRESS guard for unknown guest, got:\n%s", ctxUnknown)
	}
	if strings.Contains(ctxUnknown, "READ OUT SAVED DELIVERY ADDRESS") {
		t.Errorf("did not expect saved address readout prompt for unknown guest, got:\n%s", ctxUnknown)
	}
	if strings.Contains(ctxUnknown, "the usual") || strings.Contains(ctxUnknown, "'The usual?'") {
		t.Errorf("did not expect 'The usual?' prompt for first-time guest, got:\n%s", ctxUnknown)
	}

	// Case 2: Contact whose WhatsApp PushName populated CustomerName, but OrderCount == 0 and no saved address
	phone := "2348000009992"
	_, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, updated_at)
		VALUES (?, 'Chinedu', 'AI_HANDLING', unixepoch())`, phone)
	if err != nil {
		t.Fatalf("failed to seed ai_conversations: %v", err)
	}
	_ = RefreshCustomerProfile(db, phone)

	ctxFirstName := FormatPersonalizationContext(db, phone, "Hi, I want to order", nil)
	if !strings.Contains(ctxFirstName, "Hello Chinedu, welcome to UJ Kitchen and Bar today!") {
		t.Errorf("expected personalized first-time greeting for Chinedu, got:\n%s", ctxFirstName)
	}
	if strings.Contains(ctxFirstName, "Welcome back, Chinedu") {
		t.Errorf("must NOT tell first-time guest 'Welcome back, Chinedu', got:\n%s", ctxFirstName)
	}
	if !strings.Contains(ctxFirstName, "NO SAVED DELIVERY ADDRESS ON FILE") {
		t.Errorf("expected NO SAVED DELIVERY ADDRESS guard when no address saved, got:\n%s", ctxFirstName)
	}
	if strings.Contains(ctxFirstName, "Shall we deliver to your saved address") {
		t.Errorf("must NOT prompt to ask about saved delivery address when none exists, got:\n%s", ctxFirstName)
	}
	if !strings.Contains(ctxFirstName, "Dine-in") || !strings.Contains(ctxFirstName, "Delivery") {
		t.Errorf("expected concise service options for first-time guest, got:\n%s", ctxFirstName)
	}
}

func TestFoodPairingRemindersIncludeProteinAddonsAndDrinks(t *testing.T) {
	// 1. Staple food order without protein OR drink should remind protein adds (Spag, Moi Moi, Plantain) and a drink briefly
	s1 := DetectComplementaryPairingSuggestion(nil, "I want 1 Jollof Rice")
	for _, want := range []string{"Spag", "Moi Moi", "Plantain", "drink"} {
		if !strings.Contains(s1, want) {
			t.Errorf("food without protein/drink reminder missing %q: %s", want, s1)
		}
	}

	// 2. Food + drink but without protein/add-on should remind protein adds briefly
	s2 := DetectComplementaryPairingSuggestion(nil, "I want 1 Jollof Rice and 1 Coke")
	for _, want := range []string{"Spag", "Moi Moi", "Plantain", "protein"} {
		if !strings.Contains(s2, want) {
			t.Errorf("food+drink without protein reminder missing %q: %s", want, s2)
		}
	}

	// 3. Food + protein + drink -> no nagging
	if s3 := DetectComplementaryPairingSuggestion(nil, "1 Jollof Rice with Chicken and 1 Coke"); s3 != "" {
		t.Errorf("expected empty reminder when protein and drink are already in order, got: %s", s3)
	}
}

func TestFormatPersonalizationContext_NameStickinessAndWhatsAppFallback(t *testing.T) {
	db := newTestMemoryDB(t)
	defer db.Close()

	phone := "213382682689697" // WhatsApp @lid hidden phone
	_, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, updated_at)
		VALUES (?, 'Amaka', 'AI_HANDLING', unixepoch())`, phone)
	if err != nil {
		t.Fatalf("seed ai_conversations: %v", err)
	}
	_ = RefreshCustomerProfile(db, phone)

	ctx := FormatPersonalizationContext(db, phone, "I want delivery", nil)
	for _, want := range []string{
		"Amaka",
		"NEVER ask for their name again during delivery",
		"stick with WhatsApp",
		"number and street name is enough; landmark is optional",
	} {
		if !strings.Contains(ctx, want) {
			t.Errorf("expected context to contain %q, got:\n%s", want, ctx)
		}
	}
}
