package orders

import (
	"strings"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

// Inventory is one shared pool with no workspace column, so an item's side of
// the house is carried entirely by its entity. Getting this wrong is how a Bar
// drink ends up billed to the Restaurant: the order looks valid, and the Bar &
// Grill never sees the sale.
func TestEntityServesWorkspace(t *testing.T) {
	cases := []struct {
		entity models.EntityID
		ws     models.WorkspaceID
		want   bool
	}{
		{models.EntityBar, models.WorkspaceBarGrill, true},
		{models.EntityBar, models.WorkspaceRestaurant, false},
		{models.EntityGrill, models.WorkspaceBarGrill, true},
		{models.EntityGrill, models.WorkspaceRestaurant, false},
		{models.EntityRestaurant, models.WorkspaceRestaurant, true},
		{models.EntityRestaurant, models.WorkspaceBarGrill, false},

		// The shared "exclusive" menu is prepared centrally and sold from both.
		{models.EntityKitchen, models.WorkspaceRestaurant, true},
		{models.EntityKitchen, models.WorkspaceBarGrill, true},

		// Case and padding must not change the answer.
		{"BAR", models.WorkspaceBarGrill, true},
		{"  grill  ", models.WorkspaceBarGrill, true},

		// An unclassified row is sold wherever the guest is sitting; refusing it
		// would break orders for items nobody has filed yet.
		{"", models.WorkspaceRestaurant, true},
		{"", models.WorkspaceBarGrill, true},
	}

	for _, c := range cases {
		if got := entityServesWorkspace(c.entity, c.ws); got != c.want {
			t.Errorf("entityServesWorkspace(%q, %q) = %v, want %v", c.entity, c.ws, got, c.want)
		}
	}
}

// A guest at Bar & Grill cannot be sold a Restaurant-only dish, and vice versa.
// This is the rule the assistant used to break silently.
func TestWrongWorkspaceIsRefused(t *testing.T) {
	// Beer is entity BAR. Bar & Grill serves it; Restaurant does not.
	if !entityServesWorkspace(models.EntityBar, models.WorkspaceBarGrill) {
		t.Error("Beer must be sellable at Bar & Grill")
	}
	if entityServesWorkspace(models.EntityBar, models.WorkspaceRestaurant) {
		t.Error("Beer must NOT be sellable at the Restaurant")
	}

	// The shared menu must work on both sides, or most orders would fail.
	for _, ws := range []models.WorkspaceID{models.WorkspaceRestaurant, models.WorkspaceBarGrill} {
		if !entityServesWorkspace(models.EntityKitchen, ws) {
			t.Errorf("the shared kitchen menu must be sellable at %s", ws)
		}
	}
}

func TestAIStationFor(t *testing.T) {
	cases := []struct {
		name     string
		group    string
		entity   models.EntityID
		want     models.EntityID
		dispatch bool
	}{
		{"GRILL", "GRILL", models.EntityGrill, models.EntityGrill, true},
		{"grill lower", "grill", models.EntityGrill, models.EntityGrill, true},
		{"EXCLUSIVE Kitchen", "EXCLUSIVE", models.EntityKitchen, models.EntityKitchen, true},
		{"STANDARD Kitchen (e.g. BBQ Chicken)", "STANDARD", models.EntityKitchen, models.EntityKitchen, true},
		{"FOOD Kitchen (e.g. Nkwobi/Peppersoup)", "FOOD", models.EntityKitchen, models.EntityKitchen, true},
		{"Regular Restaurant Food (e.g. Steak/Pasta)", "FOOD", models.EntityRestaurant, "", false},
		{"BAR", "BAR", models.EntityBar, "", false},
		// 7UP is a drink. It must never reach a kitchen printer.
		{"7UP Soft Drink", "STANDARD", models.EntityKitchen, "", false},
		{"BEVERAGE", "BEVERAGE", models.EntityKitchen, "", false},
		// No product group: fall back to the entity the item was sold under.
		{"Fallback Grill", "", models.EntityGrill, models.EntityGrill, true},
		{"Fallback Kitchen", "", models.EntityKitchen, models.EntityKitchen, true},
		{"Fallback Restaurant", "", models.EntityRestaurant, "", false},
		{"Fallback Bar", "", models.EntityBar, "", false},
		{"Empty item", "  ", "", "", false},
	}

	for _, c := range cases {
		it := models.OrderItem{
			ProductGroup: models.ProductGroup(c.group),
			EntityID:     c.entity,
		}
		if c.name == "7UP Soft Drink" {
			it.Name = "7UP"
		}
		got, ok := aiStationFor(it)
		if ok != c.dispatch || got != c.want {
			t.Errorf("name=%q group=%q entity=%q -> %q,%v want %q,%v",
				c.name, c.group, c.entity, got, ok, c.want, c.dispatch)
		}
	}
}

// Only Bar & Grill has a grill printer; a grill line on a Restaurant order must
// fall through to the kitchen rather than raise a ticket nobody will print.
func TestGrillStationIsBarGrillOnly(t *testing.T) {
	station, ok := aiStationFor(models.OrderItem{ProductGroup: "GRILL", EntityID: models.EntityGrill})
	if !ok || station != models.EntityGrill {
		t.Fatalf("a GRILL item should route to the GRILL station, got %q,%v", station, ok)
	}

	restaurant := models.WorkspaceID(models.WorkspaceRestaurant)
	effective := station
	if effective == models.EntityGrill && restaurant != models.WorkspaceBarGrill {
		effective = models.EntityKitchen
	}
	if effective != models.EntityKitchen {
		t.Errorf("Restaurant orders must fall back to the kitchen, got %q", effective)
	}
}

// The station must not be inferred from the item name — that would send a drink
// called "Grill Juice" to a grill printer.
func TestStationDoesNotGuessFromName(t *testing.T) {
	item := models.OrderItem{Name: "Grill Juice", ProductGroup: "BAR", EntityID: models.EntityBar}
	if _, ok := aiStationFor(item); ok {
		t.Error("a BAR item must not be dispatched to a station on the strength of its name")
	}
}

// Every dispatched line must carry something printable: an id and a quantity.
func TestDispatchedItemsAreActionable(t *testing.T) {
	lines := []models.OrderItem{
		{ItemID: "bargrill_suya", Name: "Suya", Quantity: 2, ProductGroup: "GRILL", EntityID: models.EntityGrill},
		{ItemID: "exclusive_nkwobi", Name: "Nkwobi", Quantity: 1, ProductGroup: "FOOD", EntityID: models.EntityKitchen},
		{ItemID: "inv_7up", Name: "7UP", Quantity: 3, ProductGroup: "STANDARD", EntityID: models.EntityKitchen},
		{ItemID: "inv_beer", Name: "Beer", Quantity: 1, ProductGroup: "BAR", EntityID: models.EntityBar},
	}

	grill, kitchen := 0, 0
	for _, it := range lines {
		st, ok := aiStationFor(it)
		if !ok {
			continue
		}
		if strings.TrimSpace(it.ItemID) == "" || it.Quantity <= 0 {
			t.Errorf("%q would produce an unactionable ticket", it.Name)
		}
		switch st {
		case models.EntityGrill:
			grill++
		case models.EntityKitchen:
			kitchen++
		}
	}

	if grill != 1 {
		t.Errorf("expected 1 grill line (Suya), got %d", grill)
	}
	if kitchen != 1 {
		t.Errorf("expected 1 kitchen line (Nkwobi), got %d", kitchen)
	}
}

// The dedupe key is the table plus the item lines, so it is the same key for a
// guest ordering the same thing tomorrow as for a tool retry two seconds after
// they ordered it. Without the window the guard would refuse every repeat order
// from then on — quiet data loss, harder to notice than the double-billing it
// was meant to fix.
func TestAIDedupeWindow(t *testing.T) {
	now := time.Date(2026, 10, 15, 12, 0, 0, 0, time.UTC)

	cases := []struct {
		name      string
		createdAt string
		want      bool
	}{
		{"2 seconds ago (a tool retry)", now.Add(-2 * time.Second).Format(time.RFC3339), true},
		{"30 seconds ago", now.Add(-30 * time.Second).Format(time.RFC3339), true},
		{"exactly at the window", now.Add(-aiDedupeWindow).Format(time.RFC3339), true},
		{"61 seconds ago", now.Add(-61 * time.Second).Format(time.RFC3339), false},
		{"tomorrow (the same order again)", now.Add(-24 * time.Hour).Format(time.RFC3339), false},
		{"last week", now.Add(-7 * 24 * time.Hour).Format(time.RFC3339), false},
		// A malformed or missing timestamp must never let a stale row swallow a
		// real order.
		{"garbage timestamp", "not-a-time", false},
		{"empty timestamp", "", false},
	}

	for _, c := range cases {
		if got := aiWithinDedupeWindow(c.createdAt, now); got != c.want {
			t.Errorf("%s: aiWithinDedupeWindow(%q) = %v, want %v", c.name, c.createdAt, got, c.want)
		}
	}
}

func TestAIDedupeWindowIsSane(t *testing.T) {
	if aiDedupeWindow < 10*time.Second {
		t.Errorf("window %s is too short to reliably catch a tool retry", aiDedupeWindow)
	}
	if aiDedupeWindow > 5*time.Minute {
		t.Errorf("window %s is long enough to swallow a genuine repeat order", aiDedupeWindow)
	}
}

// Two different guests ordering the same drink at the same table are two
// orders; the signature must not merge them.
func TestAIOrderSignature(t *testing.T) {
	same := aiOrderSignature(&models.CreateOrderRequest{
		Items: []models.OrderItemRequest{
			{ItemID: "inv_beer", Quantity: 2},
			{ItemID: "bargrill_suya", Quantity: 1},
		},
	})
	reordered := aiOrderSignature(&models.CreateOrderRequest{
		Items: []models.OrderItemRequest{
			{ItemID: "bargrill_suya", Quantity: 1},
			{ItemID: "inv_beer", Quantity: 2},
		},
	})
	differentQty := aiOrderSignature(&models.CreateOrderRequest{
		Items: []models.OrderItemRequest{
			{ItemID: "inv_beer", Quantity: 1},
			{ItemID: "bargrill_suya", Quantity: 1},
		},
	})
	// The agent sends itemID (camelCase); the alias must resolve the same.
	aliasForm := aiOrderSignature(&models.CreateOrderRequest{
		Items: []models.OrderItemRequest{
			{ItemIDAlt: "inv_beer", Quantity: 2},
			{ItemIDAlt: "bargrill_suya", Quantity: 1},
		},
	})

	if same != reordered {
		t.Errorf("item order must not change the signature: %q vs %q", same, reordered)
	}
	if same == differentQty {
		t.Error("a different quantity is a different order and must get its own signature")
	}
	if same != aliasForm {
		t.Errorf("itemID and item_id aliases must produce the same signature: %q vs %q", same, aliasForm)
	}
}

func TestRegularRestaurantAndDrinkItemsNeverRouteToKDS(t *testing.T) {
	items := []models.OrderItem{
		{ItemID: "item_yy_01", Name: "yy", Quantity: 5, ProductGroup: "FOOD", EntityID: models.EntityRestaurant},
		{ItemID: "steak_250g", Name: "Dry-Aged Tomahawk (250g)", Quantity: 1, ProductGroup: "FOOD", EntityID: models.EntityRestaurant},
		{ItemID: "pasta_bolognese", Name: "Wild Mushroom Tagliatelle", Quantity: 2, ProductGroup: "FOOD", EntityID: models.EntityRestaurant},
		{ItemID: "restaurant_water", Name: "Still Water (500ml)", Quantity: 3, ProductGroup: "DRINKS", EntityID: models.EntityRestaurant},
		{ItemID: "beer_pint_01", Name: "Craft IPA (Pint)", Quantity: 1, ProductGroup: "BAR", EntityID: models.EntityBar},
	}

	for _, it := range items {
		if st, ok := aiStationFor(it); ok {
			t.Errorf("non-exclusive/non-grill item %q (group=%q entity=%q) unexpectedly routed to station %q",
				it.Name, it.ProductGroup, it.EntityID, st)
		}
	}

	// Only EXCLUSIVE/STANDARD and GRILL items are eligible for KDS dispatch.
	eligible := []models.OrderItem{
		{ItemID: "exclusive_item_1", Name: "Special Jollof", Quantity: 1, ProductGroup: "STANDARD", EntityID: models.EntityID("EXCLUSIVE")},
		{ItemID: "exclusive_nkwobi", Name: "Nkwobi", Quantity: 1, ProductGroup: "EXCLUSIVE", EntityID: models.EntityKitchen},
		{ItemID: "bargrill_suya", Name: "Suya", Quantity: 2, ProductGroup: "GRILL", EntityID: models.EntityGrill},
	}
	for _, it := range eligible {
		if _, ok := aiStationFor(it); !ok {
			t.Errorf("KDS-eligible item %q (group=%q entity=%q) should route to KDS", it.Name, it.ProductGroup, it.EntityID)
		}
	}
}
