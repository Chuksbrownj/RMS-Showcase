package ai

import (
	"fmt"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

// The confirmation the assistant sends is the only place the order number ever
// appears with a phone number attached — the order request carries no phone.
// If this link breaks, staff open a chat and see that an order was mentioned
// but not what it was or what it cost.
func TestConfirmationLinksTheOrderToTheConversation(t *testing.T) {
	app, db := newHandoverTestApp(t)

	const orderID = "YOEZJM"
	if _, err := db.RawDB().Exec(`
		INSERT INTO orders (order_id, workspace_id, total, status, waiter_name, created_at)
		VALUES (?, 'BAR_GRILL', 3106.40, 'PENDING', 'UJ AI Assistant', '2026-10-15 09:07:15')`,
		orderID); err != nil {
		t.Fatalf("seed order: %v", err)
	}

	confirmation := fmt.Sprintf(`Your order has been placed ✅

Order number: %s
Keep this number — quote it any time you want to check on or change this order.

Table: Table 02 (Bar & Grill)

- 2x Suya — ₦24.00
- 2x BEER — ₦2800.00

Total: ₦3106.40`, orderID)

	mustOK(t, postJSON(t, app, "/ai/outgoing",
		`{"to":"2348000000100","source":"agent","timestamp":1,"text":`+jsonQuote(confirmation)+`}`),
		"record outgoing")

	c := findConvo(t, listConversations(t, app), "2348000000100")
	if c.LinkedOrderID != orderID {
		t.Errorf("the conversation must point at the order, got %q", c.LinkedOrderID)
	}
	if len(c.Orders) != 1 {
		t.Fatalf("staff should see 1 order in the history, got %d", len(c.Orders))
	}
	o := c.Orders[0]
	if o.OrderID != orderID || o.WorkspaceID != "BAR_GRILL" || o.Status != "PENDING" {
		t.Errorf("the order history must carry the real details, got %+v", o)
	}
	if o.Total != 3106.40 {
		t.Errorf("the total must survive so staff know what was rung up, got %.2f", o.Total)
	}
}

// The assistant quotes the same number repeatedly — the confirmation, then "any
// questions about YOEZJM?". A guest's history must not fill with copies.
func TestOrderLinkingIsIdempotent(t *testing.T) {
	app, db := newHandoverTestApp(t)

	const orderID = "AB12CD"
	db.RawDB().Exec(`INSERT INTO orders (order_id, workspace_id, total, status)
		VALUES (?, 'BAR_GRILL', 100, 'PENDING')`, orderID)

	msg := `{"to":"2348000000101","source":"agent","timestamp":1,"text":"Your order number is ` + orderID + ` is placed."}`
	mustOK(t, postJSON(t, app, "/ai/outgoing", msg), "first")

	msg2 := `{"to":"2348000000101","source":"agent","timestamp":2,"text":"Any questions about ` + orderID + `? Our team has it."}`
	mustOK(t, postJSON(t, app, "/ai/outgoing", msg2), "second")

	msg3 := `{"to":"2348000000101","source":"agent","timestamp":3,"text":"Here is your order ` + orderID + ` again for reference."}`
	mustOK(t, postJSON(t, app, "/ai/outgoing", msg3), "third")

	c := findConvo(t, listConversations(t, app), "2348000000101")
	if len(c.Orders) != 1 {
		t.Errorf("repeating the order number must not duplicate the history, got %d entries", len(c.Orders))
	}
}

// Six capitals are not an order number. "NGN120" and "TABLE02" must not be
// mistaken for orders, or a guest's history fills with junk.
func TestOnlyRealOrderNumbersAreLinked(t *testing.T) {
	app, db := newHandoverTestApp(t)

	db.RawDB().Exec(`INSERT INTO orders (order_id, workspace_id, total, status)
		VALUES ('REAL01', 'BAR_GRILL', 100, 'PENDING')`)

	mustOK(t, postJSON(t, app, "/ai/outgoing",
		`{"to":"2348000000102","source":"agent","timestamp":1,"text":"Your order REAL01 is placed. Table 02, total NGN120."}`),
		"record outgoing")

	c := findConvo(t, listConversations(t, app), "2348000000102")
	if len(c.Orders) != 1 {
		t.Fatalf("only the genuine order number should link, got %d: %+v", len(c.Orders), c.Orders)
	}
	if c.Orders[0].OrderID != "REAL01" {
		t.Errorf("linked the wrong order: %q", c.Orders[0].OrderID)
	}
}

// A guest who orders again gets a second entry — the history has to grow.
func TestRepeatedOrdersAccumulate(t *testing.T) {
	app, db := newHandoverTestApp(t)

	db.RawDB().Exec(`INSERT INTO orders (order_id, workspace_id, total, status)
		VALUES ('AAA111', 'BAR_GRILL', 100, 'FULFILLED')`)
	db.RawDB().Exec(`INSERT INTO orders (order_id, workspace_id, total, status)
		VALUES ('BBB222', 'BAR_GRILL', 250, 'PENDING')`)

	mustOK(t, postJSON(t, app, "/ai/outgoing",
		`{"to":"2348000000103","source":"agent","timestamp":1,"text":"Order AAA111 placed."}`), "first")
	mustOK(t, postJSON(t, app, "/ai/outgoing",
		`{"to":"2348000000103","source":"agent","timestamp":2,"text":"Order BBB222 placed."}`), "second")

	c := findConvo(t, listConversations(t, app), "2348000000103")
	if len(c.Orders) != 2 {
		t.Fatalf("a second, different order must appear too, got %d", len(c.Orders))
	}
	if c.LinkedOrderID != "BBB222" {
		t.Errorf("the pointer must follow the newest order, got %q", c.LinkedOrderID)
	}
}

// Orders belong to one guest. Two chats must not merge their histories.
func TestOrderHistoryIsPerConversation(t *testing.T) {
	app, db := newHandoverTestApp(t)

	db.RawDB().Exec(`INSERT INTO orders (order_id, workspace_id, total, status)
		VALUES ('AAA111', 'BAR_GRILL', 100, 'PENDING')`)

	mustOK(t, postJSON(t, app, "/ai/outgoing",
		`{"to":"2348000000104","source":"agent","timestamp":1,"text":"Order AAA111 placed."}`), "guest a")
	mustOK(t, postJSON(t, app, "/ai/outgoing",
		`{"to":"2348000000105","source":"agent","timestamp":2,"text":"What can I get you?"}`), "guest b")

	convos := listConversations(t, app)
	a := findConvo(t, convos, "2348000000104")
	b := findConvo(t, convos, "2348000000105")

	if len(a.Orders) != 1 {
		t.Errorf("the ordering guest should have one order, got %d", len(a.Orders))
	}
	if len(b.Orders) != 0 {
		t.Errorf("a different guest must not inherit the order, got %d", len(b.Orders))
	}
}

// jsonQuote makes a multi-line confirmation safe to embed in the test payload.
func jsonQuote(s string) string {
	out := []rune{'"'}
	for _, r := range s {
		switch r {
		case '"':
			out = append(out, '\\', '"')
		case '\n':
			out = append(out, '\\', 'n')
		case '\\':
			out = append(out, '\\', '\\')
		default:
			out = append(out, r)
		}
	}
	return string(append(out, '"'))
}

var _ = models.AIConversationOrder{}
