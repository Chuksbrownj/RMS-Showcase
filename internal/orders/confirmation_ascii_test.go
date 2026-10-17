package orders

import (
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/officialmsc/rms/internal/models"
)

// This message is read by guests on a phone. A character that arrives mangled —
// an em dash as "â€", a smiley as "ðŸ¥î" — does not read as a broken font, it
// reads as a broken restaurant, and customers ask what it means.
//
// It happened: the confirmation was written with em dashes and emoji, an editing
// step re-encoded the source, and guests received them as mojibake. So the rule
// is now mechanical rather than a matter of care: anything outside printable
// ASCII, plus the naira sign, fails the build.
func TestConfirmationIsPlainASCII(t *testing.T) {
	shapes := map[string]*models.MasterOrder{
		"dine-in at the bar": {
			OrderID: "YOEZJM", WorkspaceID: models.WorkspaceBarGrill,
			TableLabel: "Table 02", Subtotal: 24, Tax: 2.40, Total: 26.40,
			Items: []models.OrderItem{{ItemID: "bargrill_suya", Name: "Suya", UnitPrice: 12, Quantity: 2}},
		},
		"dine-in at the restaurant": {
			OrderID: "YOEZJM", WorkspaceID: models.WorkspaceRestaurant,
			TableLabel: "Table 01", Subtotal: 20, Tax: 2, Total: 22,
			Items: []models.OrderItem{{ItemID: "steak_250g", Name: "Dry-Aged Tomahawk", UnitPrice: 20, Quantity: 1}},
		},
		"takeaway": {
			OrderID: "YOEZJM", WorkspaceID: models.WorkspaceBarGrill,
			Total: 6.50,
		},
	}

	// The naira sign is the one non-ASCII character allowed through: it is the
	// currency, not decoration, and guests read it correctly.
	const allowed = "₦"

	for name, order := range shapes {
		msg := buildAIOrderConfirmation(order, testMoney(), venuesForOrder(order), PaymentDetails{})

		if !utf8.ValidString(msg) {
			t.Errorf("%s: the confirmation is not valid UTF-8", name)
			continue
		}

		for i, r := range msg {
			if r <= 0x7F || strings.ContainsRune(allowed, r) {
				continue
			}
			t.Errorf("%s: found %q (U+%04X) at offset %d — customers see this as %q\n  full message:\n%s",
				name, r, r, i, mojibakeOf(r), msg)
			break
		}
	}
}

// mojibakeOf reproduces what the guest actually receives, so the failure message
// shows the damage rather than just the code point.
func mojibakeOf(r rune) string {
	return strings.ToValidUTF8(string(r), "")
}

// Item names come from inventory, which a staff member typed. One stray curly
// quote in a dish name would smuggle non-ASCII straight back into the guest's
// message, so the lines are sanitised at the point they are rendered.
func TestConfirmationSanitisesItemNames(t *testing.T) {
	order := &models.MasterOrder{
		OrderID: "YOEZJM", WorkspaceID: models.WorkspaceBarGrill,
		TableLabel: "Table 02", Total: 24,
		Items: []models.OrderItem{
			{ItemID: "x1", Name: "Chef's “Special” Platter — with rice 😀", UnitPrice: 24, Quantity: 1},
		},
	}

	msg := buildAIOrderConfirmation(order, testMoney(), venuesForOrder(order), PaymentDetails{})
	if strings.ContainsAny(msg, "“”—😀") {
		t.Errorf("a dish name with smart punctuation must not reach the guest verbatim, got %q", msg)
	}
}
