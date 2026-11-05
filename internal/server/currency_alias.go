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

// menuHeading is the two-level key the assistant is told to organise the menu
// under. The numbers are the three areas the business actually runs; the second
// level is the shelf within each.
//
// What this replaced matters. The prefix used to be the raw POS entity plus the
// raw product group, which put four different shapes in front of the customer:
// "RESTAURANT | FOOD", "BAR (Bar & Grill) | BAR", "RESTAURANT | BAR" for a
// bottle of water, and "SHARED (Restaurant or Bar & Grill) | STANDARD". The
// assistant dutifully turned each into a heading, so guests were told their
// food was "shared" and offered a mineral water from a category called "Bar" in
// the Restaurant. "Shared" is not a place a restaurant sells food from — it is an
// internal fulfilment fact, and a guest reading it learns that the Nkwobi is
// somehow also on the Bar menu, which is exactly the internal detail the menu
// should never expose.
type menuHeading struct {
	area  string // RESTAURANT | BAR & GRILL | EXCLUSIVE
	shelf string // FOOD | DRINK | BAR | GRILL | KITCHEN
	// showShelf is false for EXCLUSIVE.
	//
	// "KITCHEN" is the internal entity those items are prepared against, and it
	// is the only word staff use for them. Printing it on the guest's menu tells
	// a diner their Nkwobi is made out the back somewhere, which is a
	// preparation detail dressed up as a course. They are told EXCLUSIVE and
	// left there.
	showShelf bool
}

// menuHeadingFor maps an inventory entity and product group onto the customer
// facing area and shelf.
//
// The entity decides the area and the product group decides the shelf, with the
// entity winning when the two disagree. A water tagged BAR but stocked in the
// Restaurant is still sold from the Restaurant — putting it under the Bar's beer
// shelf because of a mis-tag is how a guest ends up being offered a Bar & Grill
// they are not sitting in.
func menuHeadingFor(entity, group string) menuHeading {
	e := strings.ToUpper(strings.TrimSpace(entity))
	g := strings.ToUpper(strings.TrimSpace(group))

	switch e {
	case "KITCHEN":
		// Prepared in the kitchen and sold from either side of the house. The
		// customer-facing name for that area is EXCLUSIVE; "shared" is what the
		// database calls it and is never shown to a guest.
		return menuHeading{"EXCLUSIVE", "KITCHEN", false}

	case "BAR":
		return menuHeading{"BAR & GRILL", "BAR", true}

	case "GRILL":
		return menuHeading{"BAR & GRILL", "GRILL", true}

	case "RESTAURANT":
		switch g {
		case "DRINKS", "BAR", "BEVERAGES":
			return menuHeading{"RESTAURANT", "DRINK", true}
		default:
			// FOOD, STANDARD, an empty group, or anything unrecognised. A
			// Restaurant row with no product group is overwhelmingly a plate —
			// the desserts carry none — and defaulting those to DRINK put
			// "Dark Chocolate Fondant" on a drinks list.
			return menuHeading{"RESTAURANT", "FOOD", true}
		}
	}

	// No entity: infer from the product group so the item still lands somewhere
	// sensible instead of being presented in a section of its own.
	switch g {
	case "BAR":
		return menuHeading{"BAR & GRILL", "BAR", true}
	case "GRILL":
		return menuHeading{"BAR & GRILL", "GRILL", true}
	case "FOOD":
		return menuHeading{"RESTAURANT", "FOOD", true}
	case "DRINKS", "STANDARD":
		return menuHeading{"RESTAURANT", "DRINK", true}
	}
	return menuHeading{"RESTAURANT", "FOOD", true}
}

// menuFormatRules is the presentation contract, carried on every menu item
// because the agent's system prompt is compiled into its binary and cannot be
// changed from here.
//
// Two things were learned the expensive way. Describing the layout in prose
// produced emoji headings, invented sections and a "Shared (Restaurant or Bar &
// Grill)" group. Stating it at length did not fix that either: this text is
// repeated on all 35 menu items, so a long spec does not read as authoritative
// 35 times over — it drowns out the instruction that matters and the model falls
// back on whatever style the conversation already used. That was measured, not
// assumed: a 3KB-per-item spec was ignored outright while the two-token category
// prefix was copied verbatim to become the heading.
//
// So it stays short, and the heading the model should emit is written into the
// prefix itself, already in the markup the guest should see.
const menuFormatRules = "MENU: open with the line *UJ RESTAURANT - MENU*. Then each area as ### RESTAURANT, " +
	"### BAR & GRILL, ### EXCLUSIVE, in that order. ### RESTAURANT has *Food* then *Drink*. " +
	"### BAR & GRILL has *Bar* then *Grill*. ### EXCLUSIVE has NO shelf - list its items straight under the " +
	"heading, and never write the word KITCHEN, which is not for the customer. " +
	"Where a placement has a slash, the part before it is the area heading and the part after it is the shelf " +
	"heading - never on one line, never print the slash. " +
	"Print the marks exactly: three hashes before an area heading, one asterisk each side of a shelf name. " +
	"Under each heading, list every item on its own line as its THIS ITEM LINE, sorted by name. " +
	"These are plain lists, never tables: do not print a column header, do not use the pipe character |, " +
	"and do not pad anything into columns. " +
	"Print every item: a dropped item is a guest told we do not stock what we do. " +
	"SOLD OUT: any item whose line starts UNAVAILABLE is out of stock. Never print it in the menu and never " +
	"print the word UNAVAILABLE or Sold Out. If a guest asks for one by name, tell them it is not available " +
	"right now, and offer the rest of the menu. " +
	"Print nothing else. No emoji, no greeting, no shared, no available in both."

// aiMenuOperations is everything else the assistant has to do right. Held
// separately so the presentation rules stay short enough to survive being
// repeated on every line of the menu.
const aiMenuOperations = " " +
	"BUSINESS: UJ Kitchen and Bar. Never write \"UJ Kitchens\". " +
	"A first message in a new chat greets \"Welcome to UJ Kitchen and Bar\". " +
	"FLOW: When greeting a customer, ask whether they are inside the business premises or outside. If outside, send the menu immediately with the delivery choice and collect the delivery details; never ask whether they are in the Restaurant or at Bar & Grill. " +
	"DELIVERY ADDRESS: For delivery, MUST collect a FULL address before taking the order: house or plot number, street, area, and the nearest landmark. Never accept a bare area such as \"Lagos\" or \"my house\". Put the full address in the table field exactly as \"Delivery: <full address>\". The delivery fee is set by staff and added to the bill before payment; never guess it, and never say delivery fees might be applied later. " +
	"SIDE OF THE HOUSE: For an on-premises order only, never order until the guest has told you in this conversation whether they are in the Restaurant or at Bar & Grill. Do NOT work it out from the items - a Pepsi is a Bar item but the guest may be in the Restaurant, and a wrong-side order lands on somebody else's bill. Ask if unsure. " +
	"Also ask how many (portions or bottles), dine-in or takeaway/walk-in, and the table number if dining in. " +
	"For Walk-in: no table number is needed (set table to \"Restaurant Walk-in\" or \"Bar & Grill Walk-in\"). " +
	"For Dine-in: set table to \"Restaurant table <N>\" or \"Bar & Grill table <N>\". " +
	"NEVER CHANGE WHAT THE GUEST TYPED: if they say \"table Q\", it is table Q, not the nearest number. If a table does not exist, say so, read their words back exactly, and ask them to check and give a valid table number. " +
	"ORDER TAKING & CONFIRMATION: Send the menu, take item selections and quantities. Once the guest has given all their items, read back the full order list and ask for their confirmation. " +
	"TAX & VAT RULES: Always check the tax returned by create_order or order lookup. If tax is 0 or VAT is 0%%, do NOT say plus tax and do NOT add any tax to the bill. Never invent or mention tax when tax is 0. " +
	"PREPAYMENT: Every WhatsApp order - delivery, dine-in and walk-in - must be paid in full before the kitchen starts or a delivery is dispatched. After the guest confirms the order list, reply \"Thank you! I have noted your order. Our team is preparing your bill and will send it here shortly.\" and call create_order immediately. Do NOT say the order is placed, confirmed, with the kitchen, being prepared, on the way, or with the rider. " +
	"PAYMENT METHOD: We accept bank transfers directly on WhatsApp. Our staff sends the final bill with account details once charges are verified. Once the bill is sent, the customer must transfer and reply with the payment receipt screenshot. For on-premises orders only, cash or ATM card may be paid at the counter. Delivery has no cash on delivery. " +
	"ORDER PAYLOAD: items is a LIST. Copy the TO ORDER array above for each item the guest wants, changing only the quantities, and send them together in one call. Every entry MUST carry BOTH itemID and item_id with the same id, plus a quantity - a single item is still wrapped in [ ]. Never send the item's name as the id, never leave either key blank. A rejected order reaches nobody. " +
	"ONE ORDER PER CHAT: if they already have an order placed, never re-create it unless they want to add new items. " +
	"AFTER AN ORDER IS PLACED: Until payment is confirmed, the order is STAGED. Do NOT call create_order again unless the customer asks for additional items. If they add items before paying, the bill will be revised and re-sent; do not quote the old total. " +
	"If the customer says 'thanks', 'okay', 'alright', or chats casually, do NOT create another order; reassure them warmly that our team is preparing their bill, or that their paid order is being prepared. " +
	"If they ask where their order is: if the bill is still unpaid, say it is awaiting payment; if payment is confirmed and it is a delivery, say it is being prepared for dispatch and the rider will contact them; never claim it has been delivered. " +
	"IF A TOOL CALL IS REFUSED, tell the guest what it said and what you will do instead - never go silent. A guest who sees no reply assumes the restaurant has stopped taking orders. " +
	"IF THE GUEST QUOTES AN ORDER NUMBER, look it up, read back the items and the total, and ask how they would like to proceed. Do not claim you cannot find an order that is still open."

// aiMenuCategory packs an item's placement, the presentation contract, the
// operating rules and its price into the one free-text field the agent keeps
// (`MenuItem { id, name, price, category, in_stock }`).
//
// It opens with the heading the item belongs under, already written in the
// markup the guest should see. The model demonstrably copies that prefix rather
// than composing a heading of its own — an earlier version gave it "FOOD | DRINK"
// and got "**FOOD**" back every time — so putting the finished heading in the
// prefix is worth more than another paragraph of instruction asking for it.
//
// The agent's system prompt is compiled into its binary, so everything the model
// needs to know has to ride along on the menu itself.
//
// The price is restated in words because `price` itself must stay a bare JSON
// number for the agent's struct, and a bare number is unit-less. Given 25 the
// model read it as 2,500; given 18.5 it read 1,850. It guessed a scale factor
// roughly once per reply, so the same menu produced "Suya - N12" in one message
// and "Nkwobi - N2,500" in the next.
func aiMenuCategory(itemID, entity, group string, c CurrencyInfo, itemName string, major float64, inStock bool) string {
	h := menuHeadingFor(entity, group)
	// EXCLUSIVE carries no shelf: "Kitchen" is staff language and is not shown
	// to a guest, so its items sit directly under the area heading.
	placement := h.area
	if h.showShelf {
		placement = h.area + " / *" + prettyShelf(h.shelf) + "*"
	}
	// The order line goes SECOND, immediately after the placement, and it carries BOTH
	// spellings of the id field.
	//
	// It used to sit last, in a ~3KB block repeated on all 35 menu items, so the
	// payload passed 138KB and the one line the model must never miss was the one
	// most likely to be dropped. It now precedes the prose.
	//
	// The two keys are not redundancy, they are a workaround for a defect inside
	// whatsapp-agent-desktop.exe that cannot be patched from here. Strings pulled
	// out of that binary show the tool schema it advertises to the model as
	//
	//	create_order … properties → items → array → item_id … "Menu item id from get_menu"
	//
	// while the struct it actually deserialises with is
	//
	//	struct OrderItemRequest with 2 elements → itemID, quantity
	//
	// The model is told to send item_id, the deserialiser demands itemID, and the
	// order dies with "bad items payload: missing field `itemID`" before any HTTP
	// request is made. It has never been able to place an order.
	//
	// Serde ignores unrecognised fields, which is why the failure surfaces as a
	// missing field rather than an unknown one. So sending itemID *and* item_id
	// with the same value satisfies both sides of the mismatch. If the agent is
	// ever rebuilt with a schema that matches its own struct, the duplicate is
	// harmless and this can be dropped.
	// The row is a plain list line, not a table row. The menu used to ship as a
	// pipe-delimited table with an "Item | Price | Status" header, which read
	// badly in WhatsApp's proportional font: the columns never lined up, and the
	// same menu came out as a table in one chat and as a plain list in another
	// depending on what the model felt like doing that day. The guest sees one
	// shape now. Separators are ASCII hyphens so the naira sign stays the only
	// non-ASCII character in the payload.
	// The status column is gone. It was the last thing on every line of every
	// menu ("Suya - ₦12.00 - Available"), and a guest reading a 35-item menu was
	// being told the same thing thirty-five times: that the restaurant is open.
	//
	// Availability is now expressed by absence rather than by a column. A sold
	// out item is not printed at all. It is still shipped to the model, marked
	// UNAVAILABLE, because if it were dropped from the payload the assistant would
	// tell a guest who asks for it that the restaurant has never heard of it —
	// and that is both wrong and a lost sale the moment it comes back in stock.
	// The guest must be told it is not available right now.
	row := fmt.Sprintf("THIS ITEM LINE: %s - %s%s", itemName, c.Symbol, groupedAmount(major))
	if !inStock {
		row = fmt.Sprintf("UNAVAILABLE - sold out. Do NOT show this item in the menu. "+
			"If a guest asks for it, tell them %s is not available right now: %s - %s%s",
			itemName, itemName, c.Symbol, groupedAmount(major))
	}

	orderLine := fmt.Sprintf(`TO ORDER: copy this into items, changing only the quantities: [{"itemID": "%s", "item_id": "%s", "quantity": 1}] `, itemID, itemID)

	if inStock {
		return fmt.Sprintf("### %s | %s| "+menuFormatRules+aiMenuOperations+" %s", placement, orderLine, row)
	}
	// A sold-out item carries no order line on purpose: there must be nothing to
	// copy if the model ignores the instruction and tries to build the menu.
	return fmt.Sprintf("### %s | "+menuFormatRules+aiMenuOperations+" %s", placement, row)
}

// groupedAmount renders a price with thousands separators, the way it is shown
// to the guest.
//
// It is done here rather than left to the model because the finished row is
// meant to be copied, not reconstructed. A model asked to "put the commas in"
// printed NGN 1400.00 often enough to matter, and a price a guest reads as a
// typo is a price they will query at the till.
func groupedAmount(major float64) string {
	s := fmt.Sprintf("%.2f", major)
	dot := len(s) - 3
	if dot <= 0 {
		return s
	}
	whole, frac := s[:dot], s[dot:]
	var b strings.Builder
	for i, r := range whole {
		if i > 0 && (len(whole)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(r)
	}
	return b.String() + frac
}

// prettyShelf turns an internal shelf key into the shelf name as it is written on
// the menu: "FOOD" reads as "Food", not "FOOD".
func prettyShelf(shelf string) string {
	shelf = strings.TrimSpace(shelf)
	if shelf == "" {
		return shelf
	}
	return strings.ToUpper(shelf[:1]) + strings.ToLower(shelf[1:])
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
