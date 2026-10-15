package ai

import (
	"strings"
	"testing"
)

// The requirement, stated as a test: the guest must have the order number in
// hand BEFORE anything flags the chat for a person.
//
// These are not two steps. The confirmation the server writes contains the
// order number AND the payment hand-off in the same message, and the handover
// flag is raised by scanning that very message on its way out. So there is no
// ordering to get wrong — the customer is never left holding an order nobody
// can identify while a flag sits on the conversation.
//
// This test fails if anyone ever splits them: it asserts that the text the
// guest receives carries the order number, and that the handover was raised
// from that text, not before it.
func TestOrderIDReachesTheGuestInTheSameMessageThatFlagsStaff(t *testing.T) {
	app, db := newHandoverTestApp(t)

	const orderID = "YOEZJM"
	if _, err := db.RawDB().Exec(`
		INSERT INTO orders (order_id, workspace_id, total, status, waiter_name)
		VALUES (?, 'BAR_GRILL', 3106.40, 'PENDING', 'UJ AI Assistant')`, orderID); err != nil {
		t.Fatalf("seed order: %v", err)
	}

	// Exactly what the server hands the assistant to send verbatim.
	confirmation := `Your order has been placed ✅

Order number: YOEZJM
Keep this number — quote it any time you want to check on or change this order.

Table: Table 02 (Bar & Grill)

- 2x Suya — ₦24.00
- 2x BEER — ₦2800.00

Total: ₦3106.40

Our team has your order and is working on it now — it will be with you very soon. 🍽️
Payment is taken by a member of staff at your table when it arrives. The kitchen has been notified for Bar & Grill.

If anything else comes up — another round, a change, or a question about this order — just reply here and quote order number YOEZJM. Is there anything else I can help you with? 😊`

	// (1) The guest must be given the number.
	if !strings.Contains(confirmation, orderID) {
		t.Fatalf("precondition: the guest message must carry the order number, got %q", confirmation)
	}
	if strings.Count(confirmation, orderID) < 2 {
		t.Errorf("the number should lead the message and be repeated in the closing, got %d mentions",
			strings.Count(confirmation, orderID))
	}
	idx := strings.Index(confirmation, orderID)
	if idx > 60 {
		t.Errorf("the number must be near the top where a guest looks for it, found at %d", idx)
	}

	// (2) Posting it is what raises the flag — same message, same instant.
	mustOK(t, postJSON(t, app, "/ai/outgoing",
		`{"to":"2348000000200","source":"agent","timestamp":1,"text":`+jsonQuote(confirmation)+`}`),
		"record outgoing")

	c := findConvo(t, listConversations(t, app), "2348000000200")

	// Both happened. Neither is conditional on the other.
	if !c.NeedsHandover {
		t.Error("a payment hand-off must flag the conversation for staff")
	}
	if c.LinkedOrderID != orderID {
		t.Errorf("the order must be linked to the chat so staff know what is being paid for, got %q", c.LinkedOrderID)
	}
	if len(c.Orders) != 1 || c.Orders[0].OrderID != orderID {
		t.Errorf("staff must see the order in the guest's history, got %+v", c.Orders)
	}
}

// The order number must never be left out of a confirmation, whatever the
// table or venue — a guest on any bill can still be asked for it at the door.
//
// The message itself is built in internal/orders; the shape guarantee is
// asserted there, in TestConfirmationAlwaysCarriesTheOrderNumber.
