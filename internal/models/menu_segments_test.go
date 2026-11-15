package models

import "testing"

func TestClassifyDishSegment_AllFoodAndDrinkCategories(t *testing.T) {
	cases := []struct {
		name, entity, group, want string
	}{
		// Swallow
		{"Eba", "RESTAURANT", "FOOD", SegmentSwallow},
		{"Semo", "RESTAURANT", "FOOD", SegmentSwallow},
		{"Pounded Yam", "RESTAURANT", "FOOD", SegmentSwallow},
		{"Amala", "RESTAURANT", "FOOD", SegmentSwallow},
		// Rice & Pasta
		{"Fried Rice", "RESTAURANT", "FOOD", SegmentRicePasta},
		{"Jollof Rice", "RESTAURANT", "FOOD", SegmentRicePasta},
		{"Chinese Rice", "RESTAURANT", "FOOD", SegmentRicePasta},
		{"Spaghetti", "RESTAURANT", "FOOD", SegmentRicePasta},
		// Soup & Stews
		{"Egusi Soup", "RESTAURANT", "FOOD", SegmentSoup},
		{"Vegetable", "RESTAURANT", "FOOD", SegmentSoup},
		{"Okro", "RESTAURANT", "FOOD", SegmentSoup},
		{"Catfish Pepper Soup", "RESTAURANT", "FOOD", SegmentSoup},
		// Protein
		{"Beef", "RESTAURANT", "FOOD", SegmentProtein},
		{"Egg", "RESTAURANT", "FOOD", SegmentProtein},
		{"Fish", "RESTAURANT", "FOOD", SegmentProtein},
		{"Pomo", "RESTAURANT", "FOOD", SegmentProtein},
		// Sides & Extras (including misspellings & standalone "Moi")
		{"Moi", "RESTAURANT", "FOOD", SegmentSidesExtras},
		{"Moi Moi", "RESTAURANT", "FOOD", SegmentSidesExtras},
		{"Plaintain", "RESTAURANT", "FOOD", SegmentSidesExtras},
		{"Fried Plantain", "RESTAURANT", "FOOD", SegmentSidesExtras},
		{"Coleslaw", "RESTAURANT", "FOOD", SegmentSidesExtras},
		// Regression guards on token boundaries
		{"Vanilla Ice Cream", "RESTAURANT", "FOOD", SegmentHouseSpecial},
		{"Veggie Stir Bowl", "RESTAURANT", "FOOD", SegmentHouseSpecial},
		// Beverages / Bar / Grill / Specials
		{"Malta Guinness", "RESTAURANT", "DRINKS", SegmentSoftDrinks},
		{"Heineken Beer", "BAR", "BAR", SegmentBarSpirits},
		{"Shawarma Combo", "GRILL", "GRILL", SegmentGrillBBQ},
		{"Chief Special Plate", "KITCHEN", "STANDARD", SegmentHouseSpecial},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ClassifyDishSegment(tc.name, tc.entity, tc.group)
			if got != tc.want {
				t.Errorf("ClassifyDishSegment(%q, %q, %q) = %q, want %q",
					tc.name, tc.entity, tc.group, got, tc.want)
			}
		})
	}
}

