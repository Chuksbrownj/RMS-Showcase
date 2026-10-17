package server

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

// sampleInventory is a small slice that exercises the shapes that matter: a
// normal priced item, a raw ingredient that must be filtered out, an
// out-of-stock item, and a nameless row.
func sampleInventory() []models.InventoryRecord {
	return []models.InventoryRecord{
		{ItemID: "bargrill_suya", Name: "Suya", SellingPriceCents: 1200, Quantity: 40,
			EntityID: string(models.EntityGrill), ProductGroup: "GRILL"},
		{ItemID: "inv_7up", Name: "7UP", SellingPriceCents: 70000, Quantity: 109,
			EntityID: string(models.EntityKitchen), ProductGroup: "STANDARD"},
		{ItemID: "raw_gin", Name: "Artisanal Dry Gin", SellingPriceCents: 2475, Quantity: 14,
			IsRawIngredient: true, EntityID: string(models.EntityBar)},
		{ItemID: "fnd", Name: "Dark Chocolate Fondant", SellingPriceCents: 5000, Quantity: 0,
			EntityID: string(models.EntityRestaurant)},
		{ItemID: "blank", Name: "   ", SellingPriceCents: 100, Quantity: 5},
	}
}

func naira(t *testing.T) CurrencyInfo {
	t.Helper()
	return CurrencyInfo{Code: "NGN", Symbol: "₦"}
}

// The prebuilt WhatsApp agent deserialises GET /api/v1/inventory into a fixed
// struct whose `price` is a JSON number.
//
// That contract is invisible from this side of the wire: sending a string still
// returns HTTP 200 with a body that looks perfect, and the only symptom is the
// assistant telling the customer "I can't load the menu". So the type is pinned
// here instead of being left to be discovered in production.
func TestAIMenuPriceIsNumeric(t *testing.T) {
	raw, err := json.Marshal(aiMenuFor(sampleInventory(), naira(t)))
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	var items []map[string]interface{}
	if err := json.Unmarshal(raw, &items); err != nil {
		t.Fatalf("menu did not parse: %v", err)
	}
	if len(items) == 0 {
		t.Fatal("no menu items to check")
	}

	for _, item := range items {
		price, ok := item["price"]
		if !ok {
			t.Fatalf("item %v has no price", item["id"])
		}
		if _, isString := price.(string); isString {
			t.Errorf("item %q: price is a STRING %q — the agent's MenuItem.price is numeric, "+
				"so the whole menu fails to deserialise and the AI reports it as unavailable",
				item["name"], price)
		}
		if _, isNumber := price.(float64); !isNumber {
			t.Errorf("item %q: price is %T, want a JSON number", item["name"], price)
		}
	}
}

// Prices must be major units, matching what the order catalog bills, or the AI
// quotes 2,200 for a 22.00 dish.
func TestAIMenuPriceIsMajorUnits(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))

	want := map[string]float64{"Suya": 12.00, "7UP": 700.00}
	for _, item := range items {
		price := item["price"].(float64)
		name := item["name"].(string)
		if expected, ok := want[name]; ok {
			if price != expected {
				t.Errorf("%s: price %.2f, want %.2f (major units, not cents)", name, price, expected)
			}
		}
	}
}

// The agent drops every key except id/name/price/category/in_stock, so
// `category` is the only channel for telling the model what currency to quote
// and which side of the house the guest is on.
func TestAIMenuCategoryCarriesCurrencyAndVenue(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))

	for _, item := range items {
		category, _ := item["category"].(string)
		if category == "" {
			t.Errorf("item %v has an empty category", item["id"])
			continue
		}
		if !strings.Contains(category, "₦") {
			// The guest is shown the naira sign, never the letters NGN. "price"
			// is a bare JSON number by contract and says nothing about the unit,
			// so this field is the only place the unit can be stated.
			t.Errorf("item %q category does not carry the naira sign", item["name"])
		}
	}

	// Suya is a GRILL item; it must be attributed to Bar & Grill so the model
	// asks the right side-of-house question.
	var suyaCategory string
	for _, item := range items {
		if item["name"] == "Suya" {
			suyaCategory, _ = item["category"].(string)
		}
	}
	if suyaCategory == "" {
		t.Fatal("Suya missing from the menu")
	}
	if !containsFold(suyaCategory, "bar & grill") {
		t.Errorf("Suya category %q does not attribute it to Bar & Grill", suyaCategory)
	}
}

// Raw ingredients are stock, not menu; a nameless row cannot be quoted.
func TestAIMenuFiltersStockAndBlanks(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))

	for _, item := range items {
		if item["name"] == "Artisanal Dry Gin" {
			t.Error("a raw ingredient was offered to customers as menu")
		}
		if id, _ := item["id"].(string); id == "blank" {
			t.Error("a nameless row was included in the menu")
		}
	}

	if len(items) != 3 {
		t.Errorf("expected 3 menu items (Suya, 7UP, Fondant), got %d: %v", len(items), items)
	}
}

// in_stock must reflect the actual quantity, so the assistant can say when
// something is sold out instead of taking an order for it.
func TestAIMenuInStockMatchesQuantity(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))

	for _, item := range items {
		inStock, _ := item["in_stock"].(bool)
		note, _ := item["in_stock_note"].(string)
		switch item["name"] {
		case "Dark Chocolate Fondant":
			if inStock {
				t.Error("a zero-quantity item was reported as in stock")
			}
			if !containsFold(note, "out of stock") {
				t.Errorf("stock note for a sold-out item is %q", note)
			}
		case "Suya":
			if !inStock {
				t.Error("an in-stock item was reported as sold out")
			}
		}
	}
}

func containsFold(haystack, needle string) bool {
	h, n := []rune(haystack), []rune(needle)
	if len(n) == 0 || len(n) > len(h) {
		return false
	}
	for i := 0; i+len(n) <= len(h); i++ {
		match := true
		for j := range n {
			a, b := h[i+j], n[j]
			if 'A' <= a && a <= 'Z' {
				a += 32
			}
			if 'A' <= b && b <= 'Z' {
				b += 32
			}
			if a != b {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}
