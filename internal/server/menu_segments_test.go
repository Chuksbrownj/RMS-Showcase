package server

import (
	"strings"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

func TestClassifyDishSegment_CategorizesAllCommonDishes(t *testing.T) {
	cases := []struct {
		name, entity, group, want string
	}{
		{"Eba", "RESTAURANT", "FOOD", models.SegmentSwallow},
		{"Semovita", "RESTAURANT", "FOOD", models.SegmentSwallow},
		{"Pounded Yam", "RESTAURANT", "FOOD", models.SegmentSwallow},
		{"Fried Rice", "RESTAURANT", "FOOD", models.SegmentRicePasta},
		{"Jollof Rice", "RESTAURANT", "FOOD", models.SegmentRicePasta},
		{"Chinese Rice", "RESTAURANT", "FOOD", models.SegmentRicePasta},
		{"Egusi Soup", "RESTAURANT", "FOOD", models.SegmentSoup},
		{"Vegetable Soup", "RESTAURANT", "FOOD", models.SegmentSoup},
		{"Okro Soup", "RESTAURANT", "FOOD", models.SegmentSoup},
		{"Beef", "RESTAURANT", "FOOD", models.SegmentProtein},
		{"Boiled Egg", "RESTAURANT", "FOOD", models.SegmentProtein},
		{"Titus Fish", "RESTAURANT", "FOOD", models.SegmentProtein},
		{"Pomo", "RESTAURANT", "FOOD", models.SegmentProtein},
		{"Moi Moi", "RESTAURANT", "FOOD", models.SegmentSidesExtras},
		{"Fried Plantain", "RESTAURANT", "FOOD", models.SegmentSidesExtras},
		{"Special Chef Bowl", "RESTAURANT", "FOOD", models.SegmentHouseSpecial},
		{"Hennessy VSOP", "BAR", "BAR", models.SegmentBarSpirits},
		{"7UP", "RESTAURANT", "DRINKS", models.SegmentSoftDrinks},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ClassifyDishSegment(tc.name, tc.entity, tc.group); got != tc.want {
				t.Errorf("ClassifyDishSegment(%q) = %q, want %q", tc.name, got, tc.want)
			}
		})
	}
}

func TestAIMenuFor_CompactSubsequentItemsKeepSegmentAndContract(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	if len(items) < 2 {
		t.Fatalf("expected at least 2 items, got %d", len(items))
	}

	firstCat, _ := items[0]["category"].(string)
	secondCat, _ := items[1]["category"].(string)

	if len(firstCat) <= len(secondCat) {
		t.Errorf("expected item 0 to carry rules (%d) while item 1 stays compact (%d)", len(firstCat), len(secondCat))
	}
	if len(secondCat) > 500 {
		t.Errorf("expected compact subsequent item category <= 500 bytes for fast LLM inference, got %d", len(secondCat))
	}
	if !strings.Contains(secondCat, "Segment:") {
		t.Errorf("expected subsequent item category to carry Segment label, got %q", secondCat)
	}
}

func TestAIMenuFor_OrdersRestaurantBeforeBarAndGrillAndUsesExplicitMenuSegment(t *testing.T) {
	inv := []models.InventoryRecord{
		{
			ItemID:            "inv_bar_beer",
			EntityID:          string(models.EntityGrill),
			ProductGroup:      "BAR",
			Name:              "Heineken",
			MenuSegment:       "beer",
			Quantity:          12,
			SellingPriceCents: 150000,
		},
		{
			ItemID:            "inv_excl_1",
			EntityID:          string(models.EntityKitchen),
			ProductGroup:      "FOOD",
			Name:              "Chef Wagyu",
			Quantity:          4,
			SellingPriceCents: 2500000,
		},
		{
			ItemID:            "inv_rest_custom",
			EntityID:          string(models.EntityRestaurant),
			ProductGroup:      "FOOD",
			Name:              "Custom Mystery Dish",
			MenuSegment:       "special dish",
			Quantity:          5,
			SellingPriceCents: 800000,
		},
		{
			ItemID:            "inv_rest_jollof",
			EntityID:          string(models.EntityRestaurant),
			ProductGroup:      "FOOD",
			Name:              "Jollof Rice",
			Quantity:          10,
			SellingPriceCents: 120000,
		},
		{
			ItemID:            "inv_bar_drink",
			EntityID:          string(models.EntityGrill),
			ProductGroup:      models.ProductGroupDrinks,
			Name:              "Chapman",
			Quantity:          8,
			SellingPriceCents: 150000,
		},
	}

	items := aiMenuFor(inv, naira(t))
	if len(items) != 5 {
		t.Fatalf("expected 5 items, got %d", len(items))
	}

	areaOrder := make([]string, 0, len(items))
	var mysteryCat, beerCat string
	for _, it := range items {
		name, _ := it["name"].(string)
		cat, _ := it["category"].(string)
		switch {
		case strings.Contains(cat, "RESTAURANT"):
			areaOrder = append(areaOrder, "RESTAURANT")
		case strings.Contains(cat, "BAR & GRILL"):
			areaOrder = append(areaOrder, "BAR & GRILL")
		case strings.Contains(cat, "EXCLUSIVE"):
			areaOrder = append(areaOrder, "EXCLUSIVE")
		default:
			t.Fatalf("unexpected area in category for %q: %q", name, cat)
		}
		if name == "Custom Mystery Dish" {
			mysteryCat = cat
		}
		if name == "Heineken" {
			beerCat = cat
		}
	}

	wantOrder := []string{"RESTAURANT", "RESTAURANT", "BAR & GRILL", "BAR & GRILL", "EXCLUSIVE"}
	for i, want := range wantOrder {
		if areaOrder[i] != want {
			t.Fatalf("item[%d] area = %s, want %s (full order=%v)", i, areaOrder[i], want, areaOrder)
		}
	}
	if !strings.Contains(mysteryCat, "Segment: Special Dish.") {
		t.Errorf("expected Custom Mystery Dish to carry Segment: Special Dish., got %q", mysteryCat)
	}
	if !strings.Contains(beerCat, "Segment: Beer.") {
		t.Errorf("expected Heineken to carry Segment: Beer., got %q", beerCat)
	}
}

