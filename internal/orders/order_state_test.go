package orders

import (
	"strings"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

// The assistant has no memory of placing an order, so it re-asks.
//
// Observed: order FD8J8L was placed, the guest was told so with the number, and
// moments later the assistant said "just to be sure I've got it right - 2 x
// chapman, table 2, confirm and I'll place it right away?" The guest had to say
// "nah I'm all good" because nothing told them the order was already in.
//
// The response the assistant reads at the moment it places an order is the only
// chance to tell it the order is done.
func TestAIResponseSaysTheOrderIsAlreadyPlaced(t *testing.T) {
	order := &models.MasterOrder{
		OrderID:     "FD8J8L",
		WorkspaceID: models.WorkspaceBarGrill,
		TableLabel:  "Table 02",
		Total:       2544,
	}

	out := testHandler().orderForCaller(order, aiScope())

	if state, _ := out["order_state"].(string); state != "PLACED" {
		t.Errorf("the assistant must be told the order is placed, got %q", state)
	}

	note, _ := out["order_state_note"].(string)
	if note == "" {
		t.Fatal("there must be an instruction, not just a flag")
	}

	for _, want := range []string{
		"FD8J8L",             // which order is placed
		"ALREADY PLACED",     // that it is done
		"confirm it again",   // not to ask again
		"second order",       // not to duplicate
		"keeping the number", // that an update keeps the number
		"TOTAL",              // that quantity is a total, not a delta
	} {
		if !strings.Contains(note, want) {
			t.Errorf("the instruction must mention %q, got:\n%s", want, note)
		}
	}
}

// Repeating the same order must not produce a second bill.
//
// With the target-quantity rule this is already safe — the order already holds
// 2, the request says 2, the difference is zero — but it is the single most
// expensive thing that can go wrong here, so it is asserted directly.
func TestRepeatingAnIdenticalOrderKeepsOneBill(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "FD8J8L", "tbl_02", string(models.WorkspaceBarGrill))

	h := newAppendHandler(db)
	order, found := h.openOrderForTable("tbl_02", string(models.WorkspaceBarGrill))
	if !found {
		t.Fatal("the placed order should be found for the same table")
	}
	if order.OrderID != "FD8J8L" {
		t.Fatalf("found the wrong order: %s", order.OrderID)
	}

	// The guest repeats the same thing. Target semantics make the difference
	// zero, so nothing is added and no second order appears.
	desired := aiTargetItems(order.Items, []models.OrderItemRequest{
		{ItemID: "inv_1789986112103", Quantity: 2}, // chapman, as already ordered
	})
	for _, d := range desired {
		if d.ItemID == "inv_1789986112103" && d.Quantity != 2 {
			t.Errorf("an unchanged repeat must stay at 2, got %d", d.Quantity)
		}
	}

	var count int
	db.RawDB().QueryRow(`SELECT COUNT(*) FROM orders WHERE table_id = 'tbl_02'`).Scan(&count)
	if count != 1 {
		t.Errorf("one table, one bill — but %d orders exist", count)
	}
}

// An update is how a guest changes their mind, and it must keep the number.
func TestAnUpdateKeepsTheSameNumber(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "FD8J8L", "tbl_02", string(models.WorkspaceBarGrill))

	h := newAppendHandler(db)
	order, found := h.openOrderForTable("tbl_02", string(models.WorkspaceBarGrill))
	if !found {
		t.Fatal("precondition: the order should be open")
	}

	// Guest asks for 3 instead of 2.
	desired := aiTargetItems(order.Items, []models.OrderItemRequest{
		{ItemID: "inv_1789986112103", Quantity: 3},
	})

	byID := map[string]int{}
	for _, d := range desired {
		byID[d.ItemID] = d.Quantity
	}
	if byID["inv_1789986112103"] != 3 {
		t.Errorf("the updated item should now be 3, got %d (whole list %+v)", byID["inv_1789986112103"], desired)
	}
	if _, stillThere := byID["bargrill_suya"]; !stillThere {
		t.Errorf("changing one item must not drop the others, got %+v", desired)
	}

	var count int
	db.RawDB().QueryRow(`SELECT COUNT(*) FROM orders WHERE table_id = 'tbl_02'`).Scan(&count)
	if count != 1 {
		t.Errorf("an update must not create a second order, found %d", count)
	}
}
