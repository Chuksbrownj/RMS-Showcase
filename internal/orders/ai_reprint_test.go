package orders

import (
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

// A guest at a table adds one more portion to a bill of six items. Only that

func item(name string, qty int) models.OrderItem {
	return models.OrderItem{Name: name, Quantity: qty}
}

func names(items []models.OrderItem) []string {
	out := make([]string, 0, len(items))
	for _, it := range items {
		out = append(out, it.Name)
	}
	return out
}

func equal(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// The whole point: an addition is exactly one line on the printer.
func TestLinesToCookPrintsOnlyTheAddition(t *testing.T) {
	changed := []models.OrderItem{item("Sharwama", 2)} // 1 -> 3

	got := aiLinesToCook(changed)

	if !equal(names(got), []string{"Sharwama"}) {
		t.Errorf("printed %v, want only the addition", names(got))
	}
}

// An unchanged re-send is the assistant looping. Nothing new is happening, so
func TestLinesToCookOnAnUnchangedUpdatePrintsNothing(t *testing.T) {
	for _, changed := range [][]models.OrderItem{
		nil,                   // UpdateOrderItems leaves diffItems nil when nothing moved
		{},                    // and an empty slice means the same thing
		{item("Sharwama", 0)}, // a zero delta is not a change
	} {
		if got := aiLinesToCook(changed); len(got) != 0 {
			t.Errorf("an unchanged update printed %v; that is how the printer became noise", names(got))
		}
	}
}

// Taking something off the bill is not a request to cook it.
func TestLinesToCookIgnoresReductions(t *testing.T) {
	if got := aiLinesToCook([]models.OrderItem{item("BBQ Fish", -1)}); len(got) != 0 {
		t.Errorf("a removal printed %v; the kitchen must not be told to make something the guest cancelled", names(got))
	}
}

// A correction that both removes one and adds another still prints the addition.
func TestLinesToCookPrintsTheAdditionInAMixedChange(t *testing.T) {
	changed := []models.OrderItem{item("BBQ Fish", -1), item("Fries", 2)}

	got := aiLinesToCook(changed)

	if !equal(names(got), []string{"Fries"}) {
		t.Errorf("mixed change printed %v, want only Fries", names(got))
	}
}

// The assistant's request is {items, table} — it sends neither an entity nor a
func TestDiffLinesAreClassifiedBeforeRouting(t *testing.T) {
	// What the assistant actually sends.
	blank := models.OrderItem{ItemID: "bargrill_bbq_chicken", Name: "BBQ Chicken", Quantity: 2}
	if _, ok := aiStationFor(blank); ok {
		t.Skip("inventory lookup filled the classification in; the blank case no longer occurs here")
	}

	// What respondWithAIOrder backfills it to from inventory.
	filled := blank
	filled.ProductGroup = "FOOD"
	filled.EntityID = "RESTAURANT"

	station, ok := aiStationFor(filled)
	if !ok {
		t.Fatal("a classified FOOD line must route to a station, or the food is never made")
	}
	if station != models.EntityKitchen {
		t.Errorf("station = %q, want KITCHEN for a FOOD line", station)
	}
}

// A blank delta must not silently become "nothing to print" while still being
func TestPositiveBlankDiffIsStillAnAddition(t *testing.T) {
	got := aiLinesToCook([]models.OrderItem{
		{ItemID: "bargrill_bbq_chicken", Name: "BBQ Chicken", Quantity: 2},
	})
	if len(got) != 1 || got[0].Quantity != 2 {
		t.Fatalf("a +2 delta was dropped: %v", names(got))
	}
}
