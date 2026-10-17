package orders

import (
	"strings"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

// The guest is owed three things once their order is in, and all three have to
// be in the message the assistant sends:
//
//  1. the order number, so they can quote it,
//  2. assurance the order was actually placed and is being worked on,
//  3. assurance that a person on site is dealing with it.
//
// Losing (2) leaves a guest who thinks nothing happened. Losing (3) leaves one
// who assumes a chatbot is cooking. Each is asserted separately so a future
// edit cannot quietly trade one away for another.
func TestConfirmationGivesNumberPlacementAndOnsiteAssurance(t *testing.T) {
	order := &models.MasterOrder{
		OrderID:     "YOEZJM",
		WorkspaceID: models.WorkspaceBarGrill,
		TableLabel:  "Table 02",
		Subtotal:    24,
		Tax:         2.40,
		Total:       26.40,
		Items: []models.OrderItem{
			{ItemID: "bargrill_suya", Name: "Suya", UnitPrice: 12, Quantity: 2},
		},
	}

	msg := buildAIOrderConfirmation(order, testMoney(), venuesForOrder(order), PaymentDetails{})

	t.Run("gives the order number", func(t *testing.T) {
		if !strings.Contains(msg, "YOEZJM") {
			t.Errorf("the guest must be given their order number, got %q", msg)
		}
		if strings.Count(msg, "YOEZJM") < 2 {
			t.Errorf("the number must lead the message and be repeated in the closing, got %d mentions",
				strings.Count(msg, "YOEZJM"))
		}
		if idx := strings.Index(msg, "YOEZJM"); idx > 60 {
			t.Errorf("the number must sit in the opening lines where a guest looks for it, found at %d", idx)
		}
	})

	t.Run("assures the order was placed", func(t *testing.T) {
		lower := strings.ToLower(msg)
		if !strings.Contains(lower, "your order has been placed") {
			t.Errorf("the guest must be told outright that the order was placed, got %q", msg)
		}
	})

	t.Run("assures it is being prepared now", func(t *testing.T) {
		lower := strings.ToLower(msg)
		if !strings.Contains(lower, "preparing it now") {
			t.Errorf("the guest must be told the order is being prepared, got %q", msg)
		}
	})

	t.Run("names on-site staff", func(t *testing.T) {
		lower := strings.ToLower(msg)
		if !strings.Contains(lower, "on-site") {
			t.Errorf("the guest must be told a person on site is handling it, got %q", msg)
		}
		if !strings.Contains(lower, "staff") {
			t.Errorf("the guest must be told staff will come to them, got %q", msg)
		}
	})

	t.Run("never implies the assistant took the money", func(t *testing.T) {
		lower := strings.ToLower(msg)
		for _, claim := range []string{"payment received", "payment taken", "you have paid", "paid successfully", "transaction successful"} {
			if strings.Contains(lower, claim) {
				t.Errorf("the assistant must not imply it took payment (%q), got %q", claim, msg)
			}
		}
		if !strings.Contains(lower, "take your payment") {
			t.Errorf("payment must be stated as something staff will do, got %q", msg)
		}
	})

	t.Run("closes by offering further help", func(t *testing.T) {
		if !strings.Contains(msg, "Is there anything else I can help you with?") {
			t.Errorf("the confirmation must close by inviting the next question, got %q", msg)
		}
	})
}

// These guarantees must hold for every shape an order can take, not just the
// happy one.
func TestConfirmationGivesNumberAndAssuranceForEveryOrderShape(t *testing.T) {
	shapes := map[string]*models.MasterOrder{
		"dine-in at the bar": {
			OrderID: "YOEZJM", WorkspaceID: models.WorkspaceBarGrill,
			TableLabel: "Table 02", Total: 26.40,
		},
		"dine-in at the restaurant": {
			OrderID: "YOEZJM", WorkspaceID: models.WorkspaceRestaurant,
			TableLabel: "Table 01", Total: 20,
		},
		"takeaway, no table": {
			OrderID: "YOEZJM", WorkspaceID: models.WorkspaceBarGrill, Total: 24,
		},
		"zero total": {
			OrderID: "YOEZJM", WorkspaceID: models.WorkspaceRestaurant, Total: 0,
		},
	}

	for name, order := range shapes {
		msg := buildAIOrderConfirmation(order, testMoney(), venuesForOrder(order), PaymentDetails{})
		lower := strings.ToLower(msg)

		if !strings.Contains(msg, order.OrderID) {
			t.Errorf("%s: no order number", name)
		}
		if !strings.Contains(lower, "your order has been placed") {
			t.Errorf("%s: no placement assurance", name)
		}
		if !strings.Contains(lower, "on-site") {
			t.Errorf("%s: no on-site staff assurance", name)
		}
		if !strings.Contains(msg, "Is there anything else I can help you with?") {
			t.Errorf("%s: no closing invitation", name)
		}
	}
}
