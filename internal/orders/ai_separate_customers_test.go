package orders

import (
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

// Two guests ordering the same thing must not end up on one bill.
//
// Sharing a table's bill is correct and intended — that is what makes "another
// round" keep the same order number. Merging across tables, or across the two
// sides of the house, is not: each party is then quoted the same reference, the
// wrong terminal shows the sale, and separating them afterwards means undoing a
// bill a guest has already been told is theirs.
//
// This is the exact failure a Restaurant guest hit: their drink was appended to
// a Bar & Grill table's existing bill and both were quoted that order number.

// Two customers, same items, different tables: two separate bills.
func TestTwoTablesNeverShareAnOrder(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "AAAAAA", "tbl_01", string(models.WorkspaceRestaurant))
	h := newAppendHandler(db)

	if _, found := h.openOrderForTable("tbl_01", string(models.WorkspaceRestaurant)); !found {
		t.Fatal("the order already open on this table should be found")
	}
	if _, found := h.openOrderForTable("tbl_02", string(models.WorkspaceRestaurant)); found {
		t.Error("a different table was given the other table's order; " +
			"two guests would be quoted one order number")
	}
}

// The case that actually happened: the item said Bar & Grill, so the request
// resolved there, and a Restaurant guest's drink landed on that table's bill.
// The workspace must match exactly, never as a wildcard.
func TestAnOrderIsNeverFoundAcrossWorkspaces(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "AAAAAA", "tbl_01", string(models.WorkspaceRestaurant))
	h := newAppendHandler(db)

	if _, found := h.openOrderForTable("tbl_01", string(models.WorkspaceBarGrill)); found {
		t.Error("a Restaurant table's open bill was offered to a Bar & Grill request")
	}
}

// An unknown workspace must find nothing rather than match anything. The old
// query read "workspace_id = ? OR ? = ”", so an empty workspace matched every
// order on the table, including one belonging to the other business.
func TestAnUnknownWorkspaceMatchesNothing(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "AAAAAA", "tbl_01", string(models.WorkspaceRestaurant))
	seedOrder(t, db, "BBBBBB", "tbl_01", string(models.WorkspaceBarGrill))
	h := newAppendHandler(db)

	for _, ws := range []string{"", "   "} {
		if _, found := h.openOrderForTable("tbl_01", ws); found {
			t.Errorf("workspace %q matched an open bill; without a known side of the house "+
				"a fresh order must be created rather than merged into somebody else's", ws)
		}
	}
}

// Case and padding must not defeat the match: these are hand-typed values from a
// route parameter and a request body.
func TestWorkspaceMatchToleratesCaseAndPadding(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "AAAAAA", "tbl_01", string(models.WorkspaceRestaurant))
	h := newAppendHandler(db)

	if _, found := h.openOrderForTable("tbl_01", "  restaurant  "); !found {
		t.Error("a padded, lower-case workspace should still match its own table's bill")
	}
}

// Walk-ins have no table, so there is nothing to merge into and each one gets its
// own order number.
func TestWalkInOrdersAreNeverMerged(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "AAAAAA", "", string(models.WorkspaceRestaurant))
	seedOrder(t, db, "BBBBBB", "", string(models.WorkspaceRestaurant))
	h := newAppendHandler(db)

	if _, found := h.openOrderForTable("", string(models.WorkspaceRestaurant)); found {
		t.Error("two walk-in guests were merged onto one order number")
	}
}

// The dedupe key has to separate two customers at different tables ordering
// byte-identical items, while still colliding on a genuine retry.
func TestAIDedupeKeySeparatesTables(t *testing.T) {
	mk := func(table string) *models.CreateOrderRequest {
		return &models.CreateOrderRequest{
			TableID:     table,
			WorkspaceID: models.WorkspaceRestaurant,
			Items: []models.OrderItemRequest{
				{ItemID: "bargrill_suya", Quantity: 2},
				{ItemID: "inv_7up", Quantity: 1},
			},
		}
	}

	a := aiOrderSignature(mk("tbl_01")) + "@tbl_01"
	b := aiOrderSignature(mk("tbl_02")) + "@tbl_02"
	if a == b {
		t.Error("two customers at different tables produced the same dedupe key; " +
			"the second order would be collapsed onto the first")
	}
	if a != aiOrderSignature(mk("tbl_01"))+"@tbl_01" {
		t.Error("a retried order for the same table did not produce the same dedupe key")
	}
}

// Item order must not matter, or a retry listing the same drinks in a different
// order escapes the guard and creates a second bill.
func TestAIDedupeKeyIgnoresItemOrdering(t *testing.T) {
	one := models.CreateOrderRequest{
		TableID: "tbl_01",
		Items: []models.OrderItemRequest{
			{ItemID: "a", Quantity: 1}, {ItemID: "b", Quantity: 2},
		},
	}
	two := models.CreateOrderRequest{
		TableID: "tbl_01",
		Items: []models.OrderItemRequest{
			{ItemID: "b", Quantity: 2}, {ItemID: "a", Quantity: 1},
		},
	}
	if aiOrderSignature(&one) != aiOrderSignature(&two) {
		t.Error("the same lines in a different order produced different signatures")
	}
}

// Quantity is part of the identity. Two guests ordering one and two of the same
// drink at different tables are different orders.
func TestAIDedupeKeySeparatesQuantities(t *testing.T) {
	one := models.CreateOrderRequest{
		TableID: "tbl_01",
		Items:   []models.OrderItemRequest{{ItemID: "a", Quantity: 1}},
	}
	two := models.CreateOrderRequest{
		TableID: "tbl_01",
		Items:   []models.OrderItemRequest{{ItemID: "a", Quantity: 2}},
	}
	if aiOrderSignature(&one) == aiOrderSignature(&two) {
		t.Error("one and two of the same item produced the same signature")
	}
}
