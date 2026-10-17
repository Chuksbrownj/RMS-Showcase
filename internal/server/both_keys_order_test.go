package server

import (
	"encoding/json"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

// The agent binary advertises `item_id` in its create_order schema and
// deserialises with a struct that wants `itemID` (see docs section 5.0). The
// menu therefore ships an order line carrying BOTH spellings with the same
// value, and this test pins the server half of that workaround: the exact
// payload the model is told to copy has to survive unmarshalling here.
//
// If the agent is ever rebuilt so its schema matches its own struct, the
// duplicate key becomes dead weight. It is not a contract, and this test is
// where you find out it is no longer needed.
func TestOrderPayloadWithBothIdSpellingsUnmarshals(t *testing.T) {
	const body = `{"table":"Restaurant table 4","items":[` +
		`{"itemID":"bargrill_bbq_chicken","item_id":"bargrill_bbq_chicken","quantity":1},` +
		`{"itemID":"rest_jollof","item_id":"rest_jollof","quantity":2}]}`

	var req models.CreateOrderRequest
	if err := json.Unmarshal([]byte(body), &req); err != nil {
		t.Fatalf("the payload the menu tells the assistant to send does not parse: %v", err)
	}

	if len(req.Items) != 2 {
		t.Fatalf("got %d items, want 2", len(req.Items))
	}

	for i, want := range []struct{ id string; qty int }{
		{"bargrill_bbq_chicken", 1},
		{"rest_jollof", 2},
	} {
		got := req.Items[i]
		// Whichever spelling the handler prefers, both must resolve to the same
		// item. Carrying one correct key and one wrong one would be worse than
		// carrying neither.
		if got.ItemID != want.id {
			t.Errorf("item %d: item_id = %q, want %q", i, got.ItemID, want.id)
		}
		if got.ItemIDAlt != want.id {
			t.Errorf("item %d: itemID = %q, want %q", i, got.ItemIDAlt, want.id)
		}
		if got.Quantity != want.qty {
			t.Errorf("item %d: quantity = %d, want %d", i, got.Quantity, want.qty)
		}
	}
}

// Both spellings must resolve to the SAME item. Carrying one correct key and one
// stale key would be worse than carrying neither, because the handler's
// precedence is item_id, then itemID, then id, then name - so the first key
// silently wins and the guest is served whatever it said. The menu always writes
// the same id into both, which is what makes the workaround safe.
func TestBothIdSpellingsCannotDisagree(t *testing.T) {
	const agree = `{"items":[{"itemID":"rest_jollof","item_id":"rest_jollof","quantity":1}]}`
	const clash = `{"items":[{"itemID":"rest_jollof","item_id":"bargrill_suya","quantity":1}]}`

	var ok models.CreateOrderRequest
	if err := json.Unmarshal([]byte(agree), &ok); err != nil {
		t.Fatalf("unexpected parse error: %v", err)
	}
	if len(ok.Items) != 1 {
		t.Fatalf("got %d items, want 1", len(ok.Items))
	}
	if ok.Items[0].ItemID != "rest_jollof" || ok.Items[0].ItemIDAlt != "rest_jollof" {
		t.Fatalf("agreeing keys parsed as item_id=%q itemID=%q", ok.Items[0].ItemID, ok.Items[0].ItemIDAlt)
	}

	// Record the precedence deliberately, so that changing it is a decision
	// somebody makes rather than an accident of struct field order.
	var bad models.CreateOrderRequest
	if err := json.Unmarshal([]byte(clash), &bad); err != nil {
		t.Fatalf("unexpected parse error: %v", err)
	}
	if bad.Items[0].ItemID != "bargrill_suya" {
		t.Errorf("item_id should win when the two disagree; got %q", bad.Items[0].ItemID)
	}
}