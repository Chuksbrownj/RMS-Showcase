package server

import (
	"fmt"
	"strings"

	"github.com/officialmsc/rms/internal/currency"
)

// The currency resolver lives in internal/currency so both the server package
// and the orders package can use it without an import cycle.
//
// Re-exported here to keep every existing call site in this package working.
type CurrencyInfo = currency.CurrencyInfo

var (
	ResolveCurrency = currency.ResolveCurrency
)

// currencyPhrase is the sentence the AI reads alongside every menu item.
//
// The prebuilt agent deserialises the menu into a fixed struct
// `MenuItem { id, name, price, category, in_stock }` and drops every other key,
// so `category` is the only free-text field that survives. That makes it the
// single place the model learns what currency the APP is configured for — which
// is why the menu must always be read before quoting a price.
func currencyPhrase(c CurrencyInfo) string {
	return "all prices in " + c.Code + " " + c.Symbol
}

// venueLabel maps an inventory entity onto the customer-facing area.
//
// This is what lets the assistant ask "Bar or Restaurant?" before taking an
// order, and what tells staff which POS the order belongs to. The POS menu is
// organised by entity, not by workspace — every inventory row here has an empty
// workspace_id — so entity is the only reliable signal.
func venueLabel(entity string) string {
	switch strings.ToUpper(strings.TrimSpace(entity)) {
	case "BAR":
		return "BAR (Bar & Grill)"
	case "GRILL":
		return "BAR & GRILL"
	case "RESTAURANT":
		return "RESTAURANT"
	case "KITCHEN":
		// The shared "exclusive" menu is prepared in the kitchen and sold from
		// either side of the house.
		return "SHARED (Restaurant or Bar & Grill)"
	case "":
		return "UNASSIGNED"
	default:
		return strings.ToUpper(entity)
	}
}

// aiMenuCategory packs venue + section + currency + the two questions the
// assistant must settle before ordering, into the one free-text field the agent
// keeps (`MenuItem { id, name, price, category, in_stock }`).
//
// The agent's system prompt is compiled into its binary, so these instructions
// cannot be changed from here — they have to ride along on the menu itself. That
// is what makes the assistant ask which side of the house the guest is on and
// which table they are sitting at BEFORE it places a dine-in order, so the bill
// lands on the right workspace and the right table for staff to process.
// aiMenuCategory packs everything the model needs about one item into the one
// free-text field the agent's struct preserves.
//
// The per-item price is restated in words here because `price` itself must stay
// a bare JSON number for the agent's MenuItem to deserialise — and a bare number
// is unit-less. Given 25, the model read it as 2,500; given 18.5, it read 1,850.
// It guessed a scale factor roughly once per reply, so the same menu produced
// "Suya - N12" in one message and "Nkwobi - N2,500" in the next. Spelling it out
// per item removes the guesswork.
//
// It also carries the venue, the currency, and the questions the assistant must
// settle before ordering.
func aiMenuCategory(entity, group string, c CurrencyInfo, itemName string, major float64) string {
	group = strings.TrimSpace(group)
	if group == "" {
		group = "MENU"
	}
	return fmt.Sprintf(
		"%s | %s | THIS ITEM \"%s\" COSTS %s %.2f — quote it exactly like that. %s is naira, NOT kobo: "+
			"the figure before the dot is the whole amount and anything after the dot is kobo. %s. "+
			"BEFORE YOU TAKE AN ORDER YOU MUST ASK THE GUEST: "+
			"(1) \"Are you in the Restaurant or at Bar & Grill?\" "+
			"(2) \"How many do you want?\" — always ask, never assume one. Quantities are counted in PORTIONS or BOTTLES "+
			"(for example \"2 portions\", \"a bottle of stout\", \"3 cans\"), so confirm what the number means. "+
			"(3) \"Are you dining in or taking away?\" "+
			"(4) \"Which table number?\" if dining in. "+
			"Place the order only once all of these are answered. "+
			"THEN WRITE THE GUEST'S ANSWER INTO THE ORDER: send the \"table\" field as "+
			"\"Bar & Grill table 2\" or \"Restaurant table 4\", writing the side of the house you were told in front of the table number. "+
			"That wording is how the order is routed to the correct business, so do not leave it out.",
		venueLabel(entity), group, itemName,
		strings.ToUpper(c.Code), major, strings.ToUpper(c.Code),
		currencyPhrase(c))
}

// stockNote tells the assistant what it may say about availability.
func stockNote(quantity float64) string {
	if quantity <= 0 {
		return "OUT OF STOCK - do not offer this item"
	}
	if quantity <= 5 {
		return fmt.Sprintf("LOW STOCK: %0.f left", quantity)
	}
	return fmt.Sprintf("in stock (%0.f)", quantity)
}
