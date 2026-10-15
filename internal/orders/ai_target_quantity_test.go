package orders

import (
	"reflect"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

// The bug, exactly as a guest hit it.
//
// The bill held 3 TTT. The guest asked for 2 more. The assistant read the bill,
// worked out the new total, and sent quantity 5 meaning "five altogether". Read
// as an increment that turned 3 into 8 — and the next attempt into 13. The guest
// was quoted for drinks nobody had ordered, and correcting it only added more.
//
// The quantity on a WhatsApp order is therefore a TARGET for that item on that
// bill, never an increment.

func req(itemID string, qty int) models.OrderItemRequest {
	return models.OrderItemRequest{ItemID: itemID, Quantity: qty}
}

func line(itemID string, qty int) models.OrderItem {
	return models.OrderItem{ItemID: itemID, Quantity: qty, UnitPrice: 900}
}

// 3 on the bill, guest asks for 2 more, assistant sends 5 => still 5.
func TestTargetQuantityDoesNotDoubleCount(t *testing.T) {
	existing := []models.OrderItem{line("TTT", 3)}

	got := aiTargetItems(existing, []models.OrderItemRequest{req("TTT", 5)})

	if len(got) != 1 {
		t.Fatalf("expected one line, got %d: %+v", len(got), got)
	}
	if got[0].Quantity != 5 {
		t.Errorf("3 on the bill plus 2 more is 5, not %d — the assistant's number is a total, not an addition", got[0].Quantity)
	}
}

// Repeated attempts must converge, not run away. This is the "it kept adding
// more" case: asking twice for the same thing must not change the answer.
func TestRepeatedAddsConverge(t *testing.T) {
	existing := []models.OrderItem{line("TTT", 3)}

	first := aiTargetItems(existing, []models.OrderItemRequest{req("TTT", 5)})
	second := aiTargetItems(existing, []models.OrderItemRequest{req("TTT", 5)})

	if first[0].Quantity != second[0].Quantity {
		t.Errorf("the same request twice must give the same bill: %d then %d",
			first[0].Quantity, second[0].Quantity)
	}
}

// A genuine correction must actually reduce. The guest was quoted 8 when they
// wanted 5; they said so, and the bill has to follow.
func TestCorrectionReducesTheLine(t *testing.T) {
	existing := []models.OrderItem{line("TTT", 8)}

	got := aiTargetItems(existing, []models.OrderItemRequest{req("TTT", 5)})

	if len(got) != 1 || got[0].Quantity != 5 {
		t.Errorf("asking for 5 when 8 are on the bill must give 5, got %+v", got)
	}
}

// "Zero" means take it off the bill, and its stock comes back. Hiding it as a
// zero-quantity line would leave an item on the KDS that nobody ordered.
func TestZeroQuantityRemovesTheLine(t *testing.T) {
	existing := []models.OrderItem{line("TTT", 3), line("Suya", 2)}

	got := aiTargetItems(existing, []models.OrderItemRequest{req("TTT", 0)})

	if len(got) != 1 || got[0].ItemID != "Suya" {
		t.Errorf("only the Suya should remain, got %+v", got)
	}
}

// "Add 2 beers" must not silently cancel the food ordered earlier. Lines the
// assistant did not mention have to survive.
func TestUnmentionedLinesSurvive(t *testing.T) {
	existing := []models.OrderItem{line("Suya", 2), line("Ribs", 1)}

	got := aiTargetItems(existing, []models.OrderItemRequest{req("Craft IPA", 2)})

	if len(got) != 3 {
		t.Fatalf("adding a drink must not drop the food: got %d lines %+v", len(got), got)
	}
	byID := map[string]int{}
	for _, g := range got {
		byID[g.ItemID] = g.Quantity
	}
	if byID["Suya"] != 2 || byID["Ribs"] != 1 || byID["Craft IPA"] != 2 {
		t.Errorf("existing lines must be untouched and the new one added, got %v", byID)
	}
}

// Several additions on one message: each is a target for its own item.
func TestMultipleAdditionsInOneMessage(t *testing.T) {
	existing := []models.OrderItem{line("Suya", 2), line("Craft IPA", 2)}

	got := aiTargetItems(existing, []models.OrderItemRequest{
		req("Suya", 4), req("Craft IPA", 5), req("Crisps", 1),
	})

	byID := map[string]int{}
	for _, g := range got {
		byID[g.ItemID] = g.Quantity
	}
	want := map[string]int{"Suya": 4, "Craft IPA": 5, "Crisps": 1}
	if !reflect.DeepEqual(byID, want) {
		t.Errorf("got %v, want %v", byID, want)
	}
}

// "No onions" is a different order from plain. Merging them would make it
// impossible to send one without the other.
func TestDifferentNotesStaySeparate(t *testing.T) {
	existing := []models.OrderItem{
		{ItemID: "Steak", Quantity: 1, Notes: "no onions"},
		{ItemID: "Steak", Quantity: 1, Notes: ""},
	}

	got := aiTargetItems(existing, []models.OrderItemRequest{
		{ItemID: "Steak", Notes: "no onions", Quantity: 2},
	})

	if len(got) != 2 {
		t.Fatalf("two differently-specified steaks must stay two lines, got %d: %+v", len(got), got)
	}
	for _, g := range got {
		if g.Notes == "no onions" && g.Quantity != 2 {
			t.Errorf("the steak the guest asked about should be 2, got %d", g.Quantity)
		}
		if g.Notes == "" && g.Quantity != 1 {
			t.Errorf("the plain steak was not mentioned and must stay at 1, got %d", g.Quantity)
		}
	}
}

// The same item already split across two lines (an earlier add landed separately)
// must come back as one target, not two.
func TestSplitLinesCollapseToOne(t *testing.T) {
	existing := []models.OrderItem{line("TTT", 3), line("TTT", 2)}

	got := aiTargetItems(existing, []models.OrderItemRequest{req("TTT", 5)})

	if len(got) != 1 {
		t.Fatalf("the same item across two lines must become one, got %d: %+v", len(got), got)
	}
	if got[0].Quantity != 5 {
		t.Errorf("5 on the bill is 5, got %d", got[0].Quantity)
	}
}

// A table with nothing on it cannot be "added to" — the caller creates instead.
func TestEmptyExistingGivesJustTheRequest(t *testing.T) {
	got := aiTargetItems(nil, []models.OrderItemRequest{req("TTT", 2)})
	if len(got) != 1 || got[0].Quantity != 2 {
		t.Errorf("with an empty bill the request is the bill, got %+v", got)
	}
}

// Everything removed leaves nothing, and the caller must refuse rather than
// write an empty order.
func TestRemovingEverythingYieldsNothing(t *testing.T) {
	existing := []models.OrderItem{line("TTT", 3)}

	got := aiTargetItems(existing, []models.OrderItemRequest{req("TTT", 0)})
	if len(got) != 0 {
		t.Errorf("removing the only line must yield an empty list so the caller can refuse, got %+v", got)
	}
}
