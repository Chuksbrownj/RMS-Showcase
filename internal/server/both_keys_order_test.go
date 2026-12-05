package server

import (
	"encoding/json"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

// The agent binary advertises `item_id` in its create_order schema and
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

	var bad models.CreateOrderRequest
	if err := json.Unmarshal([]byte(clash), &bad); err != nil {
		t.Fatalf("unexpected parse error: %v", err)
	}
	if bad.Items[0].ItemID != "bargrill_suya" {
		t.Errorf("item_id should win when the two disagree; got %q", bad.Items[0].ItemID)
	}
}