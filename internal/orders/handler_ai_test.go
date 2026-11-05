package orders

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/currency"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/security"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

func testHandler() *Handler { return &Handler{} }

func testMoney() currency.CurrencyInfo {
	return currency.CurrencyInfo{Code: "NGN", Symbol: "₦"}
}

func aiScope() *middleware.UserScope {
	return &middleware.UserScope{Role: models.RoleAIAssistant}
}

// The prebuilt WhatsApp AI agent deserialises order responses into a fixed
// struct `Order { orderID, subtotal, tax }`. Without the camelCase alias it
// reads an EMPTY order id, so it cannot name the order to the customer and
// every follow-up tool call (status, kitchen notes) fails on a blank id.
func TestOrderForCallerExposesCamelCaseOrderID(t *testing.T) {
	order := &models.MasterOrder{
		OrderID:     "KP1GO9",
		Subtotal:    9.5,
		Tax:         0.95,
		Total:       10.45,
		Status:      models.OrderStatusPending,
		TableID:     "5",
		WorkspaceID: models.WorkspaceRestaurant,
	}

	out := testHandler().orderForCaller(order, nil)

	if out["orderID"] != "KP1GO9" {
		t.Errorf("orderID alias missing, got %v", out["orderID"])
	}
	if out["order_id"] != "KP1GO9" {
		t.Errorf("order_id must still be present for the POS, got %v", out["order_id"])
	}
	if out["subtotal"] != 9.5 || out["tax"] != 0.95 {
		t.Errorf("numeric totals must survive, got subtotal=%v tax=%v", out["subtotal"], out["tax"])
	}
}

// The agent's Order struct carries no currency, so a bare number leaves the
// model guessing (it reaches for "$"). The AI response must state the APP's
// configured currency and pre-render the amounts.
func TestOrderForCallerGivesAITheAppCurrency(t *testing.T) {
	order := &models.MasterOrder{OrderID: "KP1GO9", Subtotal: 31, Tax: 3.1, Total: 34.1}

	out := testHandler().orderForCaller(order, aiScope())

	code, _ := out["currency_code"].(string)
	symbol, _ := out["currency_symbol"].(string)
	if code == "" || symbol == "" {
		t.Fatalf("the AI must be told the app's currency, got code=%q symbol=%q", code, symbol)
	}
	if _, ok := out["total_display"].(string); !ok {
		t.Error("a pre-rendered total is what stops the model inventing a currency symbol")
	}
	note, _ := out["currency_note"].(string)
	if note == "" || !containsAll(note, code) {
		t.Errorf("the currency note must name the code so the model quotes it verbatim, got %q", note)
	}
}

// Staff callers must not see AI-only copy.
func TestOrderForCallerKeepsAICopyOffStaffResponses(t *testing.T) {
	order := &models.MasterOrder{OrderID: "KP1GO9", Total: 34.1}

	staff := testHandler().orderForCaller(order, &middleware.UserScope{Role: models.RoleWaiter})
	for _, key := range []string{"payment_status", "currency_note", "total_display"} {
		if _, present := staff[key]; present {
			t.Errorf("%q is AI-specific and must not appear for staff", key)
		}
	}
}

// A Bar drink must be billed to Bar & Grill, not to the Restaurant. Before this
// existed every AI order defaulted to RESTAURANT, so a guest ordering a beer was
// invoiced against a Restaurant table and the sale never appeared on the Bar &
// Grill screen.
//
// The assistant has no venue field of its own — its request struct is
// `{items, table}` — so the side of the house the guest was asked for travels
// inside the table label ("Bar & Grill table 2"). Every spelling the model can
// produce has to route, and words that merely contain "bar" must not.
func TestVenueWorkspaceToken(t *testing.T) {
	cases := map[string]struct {
		ws models.WorkspaceID
		ok bool
	}{
		"BAR":              {models.WorkspaceBarGrill, true},
		"bar":              {models.WorkspaceBarGrill, true},
		"BAR_GRILL":        {models.WorkspaceBarGrill, true},
		"BARGRILL":         {models.WorkspaceBarGrill, true},
		"Bar & Grill":      {models.WorkspaceBarGrill, true},
		"bar & grill":      {models.WorkspaceBarGrill, true},
		"bar and grill":    {models.WorkspaceBarGrill, true},
		"bar-and-grill":    {models.WorkspaceBarGrill, true},
		"bar/grill 4":      {models.WorkspaceBarGrill, true},
		"B&G table 3":      {models.WorkspaceBarGrill, true},
		"GRILL":            {models.WorkspaceBarGrill, true},
		"RESTAURANT":       {models.WorkspaceRestaurant, true},
		"restaurant":       {models.WorkspaceRestaurant, true},
		"REST table 7":     {models.WorkspaceRestaurant, true},
		"bar table 2":      {models.WorkspaceBarGrill, true},
		"Bar & Grill tbl":  {models.WorkspaceBarGrill, true},
		"restaurant - 4":   {models.WorkspaceRestaurant, true},
		"":                 {"", false},
		"2":                {"", false},
		"91d3d812-05a6-40": {"", false},
		"walk-in":          {"", false},
		"BARBER":           {"", false},
		"bargain table 3":  {"", false},
		"barstool 2":       {"", false},
	}
	for label, want := range cases {
		ws, ok := venueWorkspaceToken(label)
		if ok != want.ok || ws != want.ws {
			t.Errorf("venueWorkspaceToken(%q) = %q,%v want %q,%v", label, ws, ok, want.ws, want.ok)
		}
	}
}

// If a label somehow names both sides, Restaurant wins: the dining room is the
// larger of the two, and a misrouted food order costs more than a misrouted drink.
func TestVenueWorkspaceTokenPrefersRestaurant(t *testing.T) {
	if ws, ok := venueWorkspaceToken("bar and restaurant table 2"); !ok || ws != models.WorkspaceRestaurant {
		t.Errorf("restaurant must win over bar, got %q,%v", ws, ok)
	}
}

// A table label with the side of the house in it must still yield the number —
// otherwise routing by the label would break the very lookup it enables.
func TestTableNumberFromIgnoresVenueWords(t *testing.T) {
	cases := map[string]struct {
		want int
		ok   bool
	}{
		"bar table 2":          {2, true},
		"Bar & Grill table 12": {12, true},
		"bar-and-grill 3":      {3, true},
		"B&G table 1":          {1, true},
		"bar/grill 4":          {4, true},
		"at the bar, table 2":  {2, true},
		"restaurant - 4":       {4, true},
		"restaurant table 04":  {4, true},
		"2":                    {2, true},
		"tbl_02":               {2, true},
		"":                     {0, false},
		"walk-in":              {0, false},
		"bar":                  {0, false},
		"table":                {0, false},
	}
	for label, want := range cases {
		got, ok := tableNumberFrom(label)
		if ok != want.ok || got != want.want {
			t.Errorf("tableNumberFrom(%q) = %d,%v want %d,%v", label, got, ok, want.want, want.ok)
		}
	}
}

// The prebuilt agent sends `{ items, table }` — no `table_id`. If that field is
// not folded in, the table number the guest gives is lost and the dine-in bill
// is created with no table on it.
func TestApplyTableAlias(t *testing.T) {
	req := &models.CreateOrderRequest{Table: "7"}
	applyTableAlias(req)
	if req.TableID != "7" {
		t.Fatalf("agent's `table` must populate table_id, got %q", req.TableID)
	}

	// An explicit table_id must win over the alias.
	req = &models.CreateOrderRequest{Table: "7", TableID: "tbl_03"}
	applyTableAlias(req)
	if req.TableID != "tbl_03" {
		t.Fatalf("explicit table_id must win, got %q", req.TableID)
	}
}

// nil-safety: the helper is called on every create path.
func TestApplyTableAliasNil(t *testing.T) {
	applyTableAlias(nil)
}

// The numeric normalisation above rewrites "2" into "tbl_02" before the AI's
// table lookup runs, so the parser has to see through that prefix — otherwise
// the guest's table number is rejected while a table numbered 2 sits right
// there unused.
func TestTableNumberFrom(t *testing.T) {
	cases := map[string]struct {
		want int
		ok   bool
	}{
		"2":             {2, true},
		"02":            {2, true},
		"tbl_02":        {2, true},
		"tbl_2":         {2, true},
		"table 2":       {2, true},
		"Table 12":      {12, true},
		"T7":            {7, true},
		"tbl_00":        {0, true},
		"":              {0, false},
		"walk-in":       {0, false},
		"a9407b62-f465": {0, false},

		// A table id, not a table number. Parsing the trailing digit group out
		// of a UUID would silently bill the guest at a table they never named.
		"91d3d812-05a6-4047-8b7d-503d57840f9f": {0, false},
		"e28cb8bc-675a-4586-9d05-4dd069a23835": {0, false},
	}
	for label, want := range cases {
		got, ok := tableNumberFrom(label)
		if ok != want.ok || got != want.want {
			t.Errorf("tableNumberFrom(%q) = %d,%v want %d,%v", label, got, ok, want.want, want.ok)
		}
	}
}

// An AI order must say which side of the house it is for: that is what tells
// staff which POS/station has to process it.
func TestOrderForCallerAttributesVenue(t *testing.T) {
	order := &models.MasterOrder{
		OrderID: "KP1GO9",
		Items: []models.OrderItem{
			{ItemID: "bargrill_suya", EntityID: models.EntityGrill, Quantity: 1},
			{ItemID: "bargrill_suya2", EntityID: models.EntityBar, Quantity: 1},
		},
	}

	out := testHandler().orderForCaller(order, aiScope())

	venue, _ := out["venue"].(string)
	if venue != "Bar & Grill" {
		t.Errorf("a grill/bar order must be attributed to Bar & Grill, got %q", venue)
	}
}

// Mixed orders must name both sides so nothing is routed to the wrong POS.
func TestOrderForCallerAttributesMixedVenue(t *testing.T) {
	order := &models.MasterOrder{
		OrderID: "KP1GO9",
		Items: []models.OrderItem{
			{ItemID: "steak_250g", EntityID: models.EntityRestaurant},
			{ItemID: "bargrill_suya", EntityID: models.EntityGrill},
		},
	}

	out := testHandler().orderForCaller(order, aiScope())
	venue, _ := out["venue"].(string)
	if !containsAll(venue, "Restaurant") || !containsAll(venue, "Bar & Grill") {
		t.Errorf("a mixed order must name both sides, got %q", venue)
	}
}

// A shared kitchen line must not dilute a decided venue. The order was filed
// under Bar & Grill, so that is what the guest is told — not "Bar & Grill +
// Restaurant or Bar & Grill", which reads as though nobody had decided.
func TestOrderForCallerKeepsDecidedVenueClean(t *testing.T) {
	order := &models.MasterOrder{
		OrderID:     "KP1GO9",
		WorkspaceID: models.WorkspaceBarGrill,
		Items: []models.OrderItem{
			{ItemID: "bargrill_bbq_chicken", EntityID: models.EntityKitchen, Quantity: 1},
		},
	}

	venue, _ := testHandler().orderForCaller(order, aiScope())["venue"].(string)
	if venue != "Bar & Grill" {
		t.Errorf("a shared item on a Bar & Grill order must still read as Bar & Grill, got %q", venue)
	}
}

// Same on the Restaurant side.
func TestOrderForCallerKeepsRestaurantVenueClean(t *testing.T) {
	order := &models.MasterOrder{
		OrderID:     "KP1GO9",
		WorkspaceID: models.WorkspaceRestaurant,
		Items: []models.OrderItem{
			{ItemID: "pasta_bolognese", EntityID: models.EntityKitchen, Quantity: 1},
		},
	}

	venue, _ := testHandler().orderForCaller(order, aiScope())["venue"].(string)
	if venue != "Restaurant" {
		t.Errorf("a shared item on a Restaurant order must still read as Restaurant, got %q", venue)
	}
}

// A punctuation-marked venue phrase has to read as a venue. "at the bar, table 2"
// failed the whole-word match because of the comma, and the order then fell
// through to whichever workspace the table number happened to land in.
func TestVenueWorkspaceTokenIgnoresPunctuation(t *testing.T) {
	cases := map[string]models.WorkspaceID{
		"at the bar, table 2":    models.WorkspaceBarGrill,
		"bar (table 4)":          models.WorkspaceBarGrill,
		"bar's table 2":          models.WorkspaceBarGrill,
		"restaurant - table 7":   models.WorkspaceRestaurant,
		"at the restaurant, t 7": models.WorkspaceRestaurant,
	}
	for label, want := range cases {
		ws, ok := venueWorkspaceToken(label)
		if !ok {
			t.Errorf("%q should name a venue", label)
			continue
		}
		if ws != want {
			t.Errorf("%q routed to %q, want %q", label, ws, want)
		}
	}
}

// The guest's only handle on the order is the number: there is no receipt, no
// email and no link. Observed in the wild — the order reached the kitchen, the
// guest was told it was placed, and the number never made it into the message,
// so they had no way to ask about it afterwards.
func TestAIResponseCarriesTheOrderReference(t *testing.T) {
	order := &models.MasterOrder{
		OrderID:     "YOEZJM",
		WorkspaceID: models.WorkspaceBarGrill,
		TableLabel:  "Table 02",
		Total:       3106.40,
		Items: []models.OrderItem{
			{ItemID: "bargrill_suya", Name: "Suya", UnitPrice: 12, Quantity: 2},
		},
	}

	out := testHandler().orderForCaller(order, aiScope())

	if ref, _ := out["order_reference"].(string); ref != "YOEZJM" {
		t.Errorf("order_reference must expose the number the guest quotes, got %q", ref)
	}
	note, _ := out["order_reference_note"].(string)
	if !containsAll(note, "YOEZJM") {
		t.Errorf("the instruction to state the number must contain it, got %q", note)
	}

	msg, _ := out["customer_message"].(string)
	if !containsAll(msg, "YOEZJM") {
		t.Errorf("the confirmation must contain the order number, got %q", msg)
	}
	if strings.Count(msg, "YOEZJM") < 2 {
		t.Errorf("the number should appear near the top and again in the closing, got one mention in %q", msg)
	}
}

// The reply has to invite the next question. An order confirmation that just
// stops reads as a system message, not service.
func TestAIConfirmationClosesWarmly(t *testing.T) {
	order := &models.MasterOrder{
		OrderID:     "YOEZJM",
		WorkspaceID: models.WorkspaceBarGrill,
		TableLabel:  "Table 02",
		Total:       3106.40,
	}

	msg := buildAIOrderConfirmation(order, testMoney(), map[string]bool{"Bar & Grill": true}, PaymentDetails{})

	tail := msg
	if i := strings.LastIndex(msg, "Total:"); i >= 0 {
		tail = msg[i:]
	}
	if !containsAll(tail, "anything else I can help you with") {
		t.Errorf("the confirmation must close by offering further help, got tail %q", tail)
	}
	// Payment still belongs to a person, and that has to survive the warmer close.
	if !containsAll(msg, "staff will bring it over and take your payment") {
		t.Errorf("the assistant must not imply it took payment, got %q", msg)
	}
	if !containsAll(msg, "Delivery fees or extra charges may be applied to your order after everything is settled") {
		t.Errorf("the confirmation must inform the customer that delivery fees or extra charges may be applied after everything is settled, got %q", msg)
	}
}

func TestParseAIDeliveryOrTakeaway(t *testing.T) {
	cases := []struct {
		raw       string
		wantType  string
		wantAddr  string
		wantMatch bool
	}{
		{"Delivery: 1 Oyebola Tiamiyu Street, Oshin Welder Bus-Stop Ayobo-Ishefun", "DELIVERY", "1 Oyebola Tiamiyu Street, Oshin Welder Bus-Stop Ayobo-Ishefun", true},
		{"1 Oyebola Tiamiyu Street, Oshin Welder Bus-Stop Ayobo-Ishefun", "DELIVERY", "1 Oyebola Tiamiyu Street, Oshin Welder Bus-Stop Ayobo-Ishefun", true},
		{"Restaurant Delivery: 15 Admiralty Way, Lekki", "DELIVERY", "15 Admiralty Way, Lekki", true},
		{"Bar & Grill Delivery: No 4 Victoria Island", "DELIVERY", "No 4 Victoria Island", true},
		{"Restaurant delivery - 22 Marina Rd", "DELIVERY", "22 Marina Rd", true},
		{"Delivery", "DELIVERY", "", true},
		{"Restaurant Delivery", "DELIVERY", "", true},
		{"Bar & Grill Delivery: none", "DELIVERY", "", true},
		{"Restaurant Walk-in", "WALK_IN", "", true},
		{"Bar & Grill Takeaway", "WALK_IN", "", true},
		{"Restaurant table 4", "", "", false},
		{"Bar & Grill table 2", "", "", false},
	}

	for _, c := range cases {
		gotType, gotAddr, gotMatch := parseAIDeliveryOrTakeaway(c.raw)
		if gotMatch != c.wantMatch || gotType != c.wantType || gotAddr != c.wantAddr {
			t.Errorf("parseAIDeliveryOrTakeaway(%q) = (%q, %q, %v), want (%q, %q, %v)",
				c.raw, gotType, gotAddr, gotMatch, c.wantType, c.wantAddr, c.wantMatch)
		}
	}
}

// The number line has to be near the top, where a guest looks for it, not buried
// under the item list.
func TestAIConfirmationLeadsWithTheNumber(t *testing.T) {
	order := &models.MasterOrder{
		OrderID:     "YOEZJM",
		WorkspaceID: models.WorkspaceRestaurant,
		Total:       20,
		Items: []models.OrderItem{
			{ItemID: "steak_250g", Name: "Tomahawk", UnitPrice: 20, Quantity: 1},
		},
	}

	msg := buildAIOrderConfirmation(order, testMoney(), map[string]bool{"Restaurant": true}, PaymentDetails{})

	idx := strings.Index(msg, "YOEZJM")
	if idx < 0 || idx > 120 {
		t.Errorf("the order number must appear in the opening lines, got it at %d in %q", idx, msg)
	}
}

// Every confirmation must carry the order number, whatever the table and
// venue — a guest on any bill can be asked for it at the door, and the number
// is the only handle they have. There is no receipt, no email and no link.
//
// This is asserted against the real builder for every shape an order can take,
// because "it usually has the number" is exactly the failure being fixed: the
// guest was told the order was placed and left with nothing to quote.
func TestConfirmationAlwaysCarriesTheOrderNumber(t *testing.T) {
	shapes := []struct {
		name  string
		order *models.MasterOrder
	}{
		{
			"dine-in at the bar",
			&models.MasterOrder{
				OrderID: "YOEZJM", WorkspaceID: models.WorkspaceBarGrill,
				TableLabel: "Table 02", Total: 3106.40,
				Items: []models.OrderItem{{ItemID: "bargrill_suya", Name: "Suya", UnitPrice: 12, Quantity: 2}},
			},
		},
		{
			"dine-in at the restaurant",
			&models.MasterOrder{
				OrderID: "YOEZJM", WorkspaceID: models.WorkspaceRestaurant,
				TableLabel: "Table 01", Total: 20,
				Items: []models.OrderItem{{ItemID: "steak_250g", Name: "Tomahawk", UnitPrice: 20, Quantity: 1}},
			},
		},
		{
			"takeaway with no table",
			&models.MasterOrder{
				OrderID: "YOEZJM", WorkspaceID: models.WorkspaceBarGrill,
				Total: 24,
				Items: []models.OrderItem{{ItemID: "bargrill_suya", Name: "Suya", UnitPrice: 12, Quantity: 2}},
			},
		},
		{
			"an order with no items at all",
			&models.MasterOrder{
				OrderID: "YOEZJM", WorkspaceID: models.WorkspaceRestaurant, Total: 0,
			},
		},
	}

	for _, s := range shapes {
		msg := buildAIOrderConfirmation(s.order, testMoney(), venuesForOrder(s.order), PaymentDetails{})

		if !containsAll(msg, "YOEZJM") {
			t.Errorf("%s: the guest would not be given their order number, got %q", s.name, msg)
			continue
		}
		if strings.Count(msg, "YOEZJM") < 2 {
			t.Errorf("%s: the number must lead the message and be repeated in the closing, got %d mentions",
				s.name, strings.Count(msg, "YOEZJM"))
		}
		if idx := strings.Index(msg, "YOEZJM"); idx > 60 {
			t.Errorf("%s: the number must sit in the opening lines, found at %d", s.name, idx)
		}
		// The closing that invites the follow-up is what makes the second
		// mention useful rather than decorative.
		if !containsAll(msg, "anything else I can help you with") {
			t.Errorf("%s: the confirmation must close by offering further help, got %q", s.name, msg)
		}
	}
}

func containsAll(s, sub string) bool {
	return len(s) >= len(sub) && indexOfStr(s, sub) >= 0
}

func indexOfStr(h, n string) int {
	for i := 0; i+len(n) <= len(h); i++ {
		if h[i:i+len(n)] == n {
			return i
		}
	}
	return -1
}

// TestOrderForCallerSatisfiesRustAgentOrderStruct verifies that the JSON emitted
// by orderForCaller has every required field expected by whatsapp-agent-desktop.exe's
// serde structs:
//
//	Order     { orderID, items, subtotal, tax, status, table }
//	OrderItem { itemID, name, quantity, price }
//
// Missing any one of those fields caused serde_json deserialisation to fail after
// HTTP 201 Created, making the AI tell the customer "the ordering system is giving
// me an error right now" right after the order was actually placed!
func TestOrderForCallerSatisfiesRustAgentOrderStruct(t *testing.T) {
	order := &models.MasterOrder{
		OrderID:     "X9CJ3L",
		OrderType:   "DELIVERY",
		WorkspaceID: models.WorkspaceRestaurant,
		TableLabel:  "Delivery: 1 Oyebola Tiamiyu Street, Oshin Welder Bus-Stop Ayobo-Ishefun",
		Subtotal:    5000,
		Tax:         425,
		Total:       5425,
		Status:      models.OrderStatusPending,
		Items: []models.OrderItem{
			{
				ItemID:    "excl_3rice_2chicken",
				EntityID:  models.EntityKitchen,
				Name:      "3RICE 2CHICKEN 2PLANTAIN",
				UnitPrice: 5000,
				Quantity:  1,
			},
		},
	}

	raw, err := json.Marshal(testHandler().orderForCaller(order, aiScope()))
	if err != nil {
		t.Fatalf("marshal orderForCaller: %v", err)
	}

	var decoded map[string]json.RawMessage
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal top-level map: %v", err)
	}
	for _, required := range []string{"orderID", "items", "subtotal", "tax", "status", "table"} {
		val, ok := decoded[required]
		if !ok || string(val) == "null" {
			t.Fatalf("Rust Order struct requires non-null %q, got %s in %s", required, string(val), string(raw))
		}
	}

	var items []map[string]json.RawMessage
	if err := json.Unmarshal(decoded["items"], &items); err != nil {
		t.Fatalf("unmarshal items array: %v", err)
	}
	if len(items) != 1 {
		t.Fatalf("expected 1 item, got %d", len(items))
	}
	for _, itemReq := range []string{"itemID", "name", "quantity", "price", "item_id", "unit_price"} {
		val, ok := items[0][itemReq]
		if !ok || string(val) == "null" {
			t.Errorf("OrderItem requires non-null %q, got %s in %s", itemReq, string(val), string(decoded["items"]))
		}
	}

	// Empty items slice must still marshal as `[]`, never `null`, for Vec<OrderItem>.
	emptyRaw, _ := json.Marshal(testHandler().orderForCaller(&models.MasterOrder{OrderID: "EMPTY1"}, aiScope()))
	var emptyDecoded map[string]json.RawMessage
	_ = json.Unmarshal(emptyRaw, &emptyDecoded)
	if string(emptyDecoded["items"]) != "[]" {
		t.Errorf("empty items must marshal as [] for Rust Vec<OrderItem>, got %s", string(emptyDecoded["items"]))
	}
}

type noopSecurityBridge struct{}

func (noopSecurityBridge) ValidateJWT(string) (string, bool, error) { return "ADMIN", true, nil }
func (noopSecurityBridge) SanitizeInput(in string) (string, error)  { return in, nil }
func (noopSecurityBridge) SignTransaction([]byte) (string, error)   { return "sig", nil }

// TestAIDeliveryPlacesWithoutAskingRestaurantOrBar verifies that a delivery order
// ("Delivery: <address>") succeeds on the first call without asking for Restaurant
// or Bar & Grill — even for shared EXCLUSIVE items or mixed Restaurant + Bar items —
// and renders a delivery-appropriate confirmation message.
func TestAIDeliveryPlacesWithoutAskingRestaurantOrBar(t *testing.T) {
	db := newAppendTestDB(t)
	seedItem(t, db, "excl_combo", "3RICE 2CHICKEN 2PLANTAIN", "KITCHEN", "STANDARD")
	seedItem(t, db, "bar_drink", "Cold Chapman", "BAR", "BAR")
	seedItem(t, db, "rest_dish", "Jollof Special", "RESTAURANT", "FOOD")

	hub := wshub.NewHub()
	go hub.Run()
	h := NewHandler(NewOrderService(NewInMemoryCatalog()), security.NewSecurityService(noopSecurityBridge{}), hub, nil, db)
	app := fiber.New()
	app.Post("/orders", func(c *fiber.Ctx) error {
		c.Locals("user_id", "ai_assistant")
		c.Locals("user_role", string(models.RoleAIAssistant))
		c.Locals("user_name", "UJ AI Assistant")
		c.Locals(middleware.ScopeKey, &middleware.UserScope{
			UserID:   "ai_assistant",
			UserName: "UJ AI Assistant",
			Role:     models.RoleAIAssistant,
			IsGlobal: true,
		})
		return h.CreateOrder(c)
	})

	payload := map[string]interface{}{
		"table": "Delivery: 1 Oyebola Tiamiyu Street, Oshin Welder Bus-Stop Ayobo-Ishefun",
		"items": []map[string]interface{}{
			{"itemID": "excl_combo", "item_id": "excl_combo", "quantity": 1},
			{"itemID": "bar_drink", "item_id": "bar_drink", "quantity": 1},
			{"itemID": "rest_dish", "item_id": "rest_dish", "quantity": 1},
		},
	}
	bodyBytes, _ := json.Marshal(payload)

	req := httptest.NewRequest("POST", "/orders", bytes.NewReader(bodyBytes))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("POST /orders failed: %v", err)
	}
	if resp.StatusCode != fiber.StatusCreated {
		var errBody bytes.Buffer
		_, _ = errBody.ReadFrom(resp.Body)
		t.Fatalf("delivery order must succeed with 201 without asking for Restaurant or Bar & Grill, got %d: %s",
			resp.StatusCode, errBody.String())
	}

	var res map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if res["order_type"] != "DELIVERY" {
		t.Errorf("order_type = %v, want DELIVERY", res["order_type"])
	}
	if res["venue"] != "Delivery" {
		t.Errorf("venue = %v, want Delivery", res["venue"])
	}
	msg, _ := res["customer_message"].(string)
	if !strings.Contains(msg, "Delivery address: 1 Oyebola Tiamiyu Street") {
		t.Errorf("confirmation should show 'Delivery address: ...', got:\n%s", msg)
	}
	if strings.Contains(msg, "(Restaurant)") || strings.Contains(msg, "at your table") {
		t.Errorf("delivery confirmation must NOT mention '(Restaurant)' or 'at your table', got:\n%s", msg)
	}
}

func TestAITakeawayAllowsCrossWorkspaceItems(t *testing.T) {
	db := newAppendTestDB(t)
	seedItem(t, db, "bar_drink", "Cold Beer", "BAR", "BAR")
	seedItem(t, db, "rest_dish", "TTT Dish", "RESTAURANT", "FOOD")

	hub := wshub.NewHub()
	go hub.Run()
	h := NewHandler(NewOrderService(NewInMemoryCatalog()), security.NewSecurityService(noopSecurityBridge{}), hub, nil, db)
	app := fiber.New()
	app.Post("/orders", func(c *fiber.Ctx) error {
		c.Locals("user_id", "ai_assistant")
		c.Locals("user_role", string(models.RoleAIAssistant))
		c.Locals("user_name", "UJ AI Assistant")
		c.Locals(middleware.ScopeKey, &middleware.UserScope{
			UserID:   "ai_assistant",
			UserName: "UJ AI Assistant",
			Role:     models.RoleAIAssistant,
			IsGlobal: true,
		})
		return h.CreateOrder(c)
	})

	payload := map[string]interface{}{
		"table": "Restaurant Walk-in",
		"items": []map[string]interface{}{
			{"itemID": "bar_drink", "item_id": "bar_drink", "quantity": 1},
			{"itemID": "rest_dish", "item_id": "rest_dish", "quantity": 2},
		},
	}
	bodyBytes, _ := json.Marshal(payload)

	req := httptest.NewRequest("POST", "/orders", bytes.NewReader(bodyBytes))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("POST /orders failed: %v", err)
	}
	if resp.StatusCode != fiber.StatusCreated {
		var errBody bytes.Buffer
		_, _ = errBody.ReadFrom(resp.Body)
		t.Fatalf("takeout order with cross-workspace items must succeed with 201, got %d: %s",
			resp.StatusCode, errBody.String())
	}

	var res map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if res["order_type"] != "WALK_IN" {
		t.Errorf("order_type = %v, want WALK_IN", res["order_type"])
	}
}
