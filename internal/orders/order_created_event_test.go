package orders

import (
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

// An order taken over WhatsApp by the assistant is written to the database and
// the guest is told their number, but the bill it belongs to lives in the POS's
// memory. Nothing used to tell the terminal, so the order existed on the kitchen
// printer and nowhere else until a staff member happened to refresh — which is
// the state where a guest is waiting to pay a bill the system cannot show them.
//
// The payload is the whole contract. workspace_id in particular is load-bearing:
// the hub scopes delivery by reading it, and it is the only field that says
// which side of the house a bill belongs to.

func TestOrderChangedPayloadCarriesScopingAndIdentity(t *testing.T) {
	p := orderChangedPayload(&models.MasterOrder{
		OrderID:     "ABC123",
		OrderNumber: 7,
		TableID:     "tbl_03",
		TableLabel:  "Table 03",
		OrderType:   "DINE_IN",
		WorkspaceID: models.WorkspaceBarGrill,
		Total:       28.60,
	}, "created")

	for _, key := range []string{
		"order_id", "order_number", "table_id", "table_label",
		"order_type", "workspace_id", "change", "total",
	} {
		if _, ok := p[key]; !ok {
			t.Errorf("payload is missing %q; the POS cannot place the bill without it", key)
		}
	}

	if p["order_id"] != "ABC123" {
		t.Errorf("order_id = %v", p["order_id"])
	}
	if p["workspace_id"] != string(models.WorkspaceBarGrill) {
		t.Errorf("workspace_id = %v, want %s — the hub reads this to decide who hears about the bill",
			p["workspace_id"], models.WorkspaceBarGrill)
	}
	if p["table_label"] != "Table 03" {
		t.Errorf("table_label = %v", p["table_label"])
	}
	if p["change"] != "created" {
		t.Errorf("change = %v, want created", p["change"])
	}
}

// A guest who adds something to a bill already open at their table must also
// reach the terminal, or it keeps showing a total that is no longer the one they
// are about to be charged.
func TestOrderChangedPayloadDistinguishesAnUpdate(t *testing.T) {
	p := orderChangedPayload(&models.MasterOrder{
		OrderID:     "ABC123",
		WorkspaceID: models.WorkspaceRestaurant,
	}, "items_updated")

	if p["change"] != "items_updated" {
		t.Errorf("change = %v, want items_updated", p["change"])
	}
	if p["workspace_id"] != string(models.WorkspaceRestaurant) {
		t.Errorf("workspace_id = %v", p["workspace_id"])
	}
}

// A nil handler hub or a nil order must not panic. Order creation can happen
// before the websocket hub is wired, and a panic here would take the whole
// order down with it.
func TestAnnounceOrderChangedToleratesMissingHubAndOrder(t *testing.T) {
	h := &Handler{}
	h.announceOrderChanged(nil, "created") // nil order, nil hub: must not panic
	h.announceOrderChanged(&models.MasterOrder{OrderID: "X"}, "created")
}
