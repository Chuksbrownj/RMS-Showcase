package server

import (
	"fmt"
	"strings"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

// The model copies the category prefix to make its heading rather than composing
func TestMenuCategoryPrefixIsTheHeadingToPrint(t *testing.T) {
	cases := []struct {
		entity, group string
		wantPrefix    string
	}{
		{"RESTAURANT", "FOOD", "### RESTAURANT / *Food*"},
		{"RESTAURANT", "DRINKS", "### RESTAURANT / *Drink*"},
		{"BAR", "BAR", "### BAR & GRILL / *Bar*"},
		{"GRILL", "GRILL", "### BAR & GRILL / *Grill*"},
		// No shelf: "Kitchen" is staff language and never reaches a guest.
		{"KITCHEN", "STANDARD", "### EXCLUSIVE"},
	}
	for _, c := range cases {
		t.Run(c.entity+"/"+c.group, func(t *testing.T) {
			got := aiMenuCategory("sample_id", c.entity, c.group, CurrencyInfo{Code: "NGN", Symbol: "₦"}, "Sample", 12, true)
			if !strings.HasPrefix(got, c.wantPrefix) {
				t.Errorf("category starts %q, want the copyable heading %q",
					got[:min(len(got), 40)], c.wantPrefix)
			}
		})
	}
}

// "Kitchen" is the internal entity those items are prepared against and the only
func TestKitchenIsNeverShownToAGuest(t *testing.T) {
	for _, g := range []string{"STANDARD", "FOOD", "", "EXCLUSIVE"} {
		h := menuHeadingFor("KITCHEN", g)
		if h.showShelf {
			t.Errorf("menuHeadingFor(KITCHEN,%q) shows a shelf (%q); EXCLUSIVE must be flat", g, h.shelf)
		}
	}
	got := aiMenuCategory("nk", "KITCHEN", "STANDARD", CurrencyInfo{Code: "NGN", Symbol: "₦"}, "Nkwobi", 25, true)
	if !strings.HasPrefix(got, "### EXCLUSIVE |") {
		t.Errorf("EXCLUSIVE placement = %q, want a flat \"### EXCLUSIVE\"", got[:min(len(got), 40)])
	}
	if strings.Contains(got, "EXCLUSIVE /") {
		t.Error("EXCLUSIVE must not carry a shelf in its placement")
	}
	if !strings.Contains(got, "never write the word KITCHEN") {
		t.Error("category does not forbid printing the staff-only word KITCHEN")
	}
}

// The other two areas do keep their shelves, and making EXCLUSIVE flat must not
func TestOtherAreasKeepTheirShelves(t *testing.T) {
	for _, c := range []struct{ entity, group, shelf string }{
		{"RESTAURANT", "FOOD", "Food"},
		{"RESTAURANT", "DRINKS", "Drink"},
		{"BAR", "BAR", "Bar"},
		{"GRILL", "GRILL", "Grill"},
	} {
		h := menuHeadingFor(c.entity, c.group)
		if !h.showShelf {
			t.Errorf("%s/%s lost its shelf", c.entity, c.group)
			continue
		}
		got := aiMenuCategory("x", c.entity, c.group, CurrencyInfo{Code: "NGN", Symbol: "₦"}, "X", 1, true)
		want := "### " + h.area + " / *" + c.shelf + "*"
		if !strings.HasPrefix(got, want) {
			t.Errorf("%s placement = %q, want %q", c.entity, got[:min(len(got), 30)], want)
		}
	}
}

// The guest sees the naira sign. It is the one non-ASCII character this system
func TestMenuCategoryUsesTheNairaSignNotTheCode(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	for _, item := range items {
		name, _ := item["name"].(string)
		price, _ := item["price"].(float64)
		category, _ := item["category"].(string)
		if strings.Contains(category, " NGN") {
			t.Errorf("item %q quotes its price as the letters NGN instead of the sign", name)
		}
		if !strings.Contains(category, fmt.Sprintf(" - ₦%s", groupedAmount(price))) {
			t.Errorf("item %q does not quote its price with the naira sign", name)
		}
	}
}

// The business has one name and the assistant kept using a different one.
func TestMenuCategoryPinsTheBusinessName(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	category, _ := items[0]["category"].(string)

	if !strings.Contains(category, "UJ Kitchen and Bar") {
		t.Error("category does not name the business")
	}
	if !strings.Contains(category, `Never write "UJ Kitchens"`) {
		t.Error(`category does not forbid the "UJ Kitchens" name the assistant kept using`)
	}
}

// A guest reminding the assistant about an order and quoting the number has to
func TestMenuCategoryTellsTheAssistantToLookUpAnOrderNumber(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	category, _ := items[0]["category"].(string)

	if !strings.Contains(category, "IF THE GUEST QUOTES AN ORDER NUMBER") {
		t.Error("category does not tell the assistant to look up a quoted order number")
	}
	if !strings.Contains(category, "ask how they would like to proceed") {
		t.Error("category does not tell the assistant to read the order back and ask how to proceed")
	}
}

// The assistant could never place an order, and it was never our bug.
func TestEveryMenuItemCarriesBothSpellingsOfTheIdField(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	if len(items) == 0 {
		t.Fatal("no menu items")
	}
	for _, item := range items {
		inStock, _ := item["in_stock"].(bool)
		if !inStock {
			// Deliberate, and checked in TestSoldOutItemsCarryNothingToCopy.
			continue
		}
		id, _ := item["id"].(string)
		category, _ := item["category"].(string)

		want := fmt.Sprintf(`[{"itemID": "%s", "item_id": "%s", "quantity": 1}]`, id, id)
		if !strings.Contains(category, want) {
			t.Errorf("item %q (%s) has no copyable order array carrying both key spellings; want %q",
				item["name"], id, want)
		}

		if i := strings.Index(category, want); i > 1400 {
			t.Errorf("item %q puts its order array at byte %d, far enough into a %d byte payload to be dropped",
				item["name"], i, len(category))
		}
	}
}

// A sold-out item must reach the guest as nothing at all: no row, no status
func TestSoldOutItemsCarryNothingToCopy(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	soldOut := 0
	for _, item := range items {
		inStock, _ := item["in_stock"].(bool)
		if inStock {
			continue
		}
		soldOut++
		name, _ := item["name"].(string)
		category, _ := item["category"].(string)

		if strings.Contains(category, `TO ORDER: copy this into items`) {
			t.Errorf("sold-out item %q still ships an order line the model could copy", name)
		}
		if strings.Contains(category, "THIS ITEM LINE:") {
			t.Errorf("sold-out item %q presents itself as a printable menu row: %q", name, category)
		}
		if !strings.Contains(category, "UNAVAILABLE") {
			t.Errorf("sold-out item %q is not marked UNAVAILABLE, so the assistant cannot answer a guest who asks", name)
		}
		if !strings.Contains(category, "not available right now") {
			t.Errorf("sold-out item %q does not tell the assistant what to say to a guest who asks for it", name)
		}
	}
	if soldOut == 0 {
		t.Fatal("fixture has no sold-out items, so this test proves nothing")
	}
}

// The guest must never be shown a status word. Availability is expressed by
func TestMenuRowsCarryNoStatusColumn(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	rows := 0
	for _, item := range items {
		name, _ := item["name"].(string)
		category, _ := item["category"].(string)

		i := strings.Index(category, " THIS ITEM LINE:")
		if i < 0 {
			continue // sold-out item, covered above
		}
		rows++
		row := category[i:]
		for _, banned := range []string{"Available", "Sold Out"} {
			if strings.Contains(row, banned) {
				t.Errorf("item %q row still carries a status word %q: %q", name, banned, row)
			}
		}
	}
	if rows == 0 {
		t.Fatal("no printable rows in the fixture, so this test proves nothing")
	}
}

// A bare object cannot fill a list, and an entry with no id key in it is exactly
func TestMenuCategoryExplainsTheOrderPayloadShape(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	category, _ := items[0]["category"].(string)

	for _, want := range []string{
		"items is a LIST",
		"MUST carry BOTH itemID and item_id",
		"a single item is still wrapped in [ ]",
		"Never send the item's name as the id",
		"A rejected order reaches nobody",
	} {
		if !strings.Contains(category, want) {
			t.Errorf("category is missing %q — the assistant cannot be expected to guess the payload shape", want)
		}
	}
}

// "I am in restaurant table Q". There is no table Q, and the guest was being
func TestMenuCategoryForbidsChangingWhatTheGuestTyped(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	category, _ := items[0]["category"].(string)

	for _, want := range []string{
		"NEVER CHANGE WHAT THE GUEST TYPED",
		`they say "table Q", it is table Q`,
		"ask them to check and give a valid table number",
	} {
		if !strings.Contains(category, want) {
			t.Errorf("category is missing %q — a mistyped table must come back as a question, not a guess", want)
		}
	}
}

// A guest sat in the Restaurant, asked for a Pepsi, and the assistant put it on a

func TestMenuCategoryDemandsTheVenueIsAsked(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	category, _ := items[0]["category"].(string)

	for _, want := range []string{
		"until the guest has told",
		"Do NOT work it out from the items",
		"lands on somebody else's bill",
	} {
		if !strings.Contains(category, want) {
			t.Errorf("category is missing %q — without it the venue is inferred from the items "+
				"and a Restaurant guest's order lands on a Bar & Grill bill", want)
		}
	}
}

func TestMenuCategoryDemandsDeliveryAddressAndPrepaymentNotice(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	category, _ := items[0]["category"].(string)

	for _, want := range []string{
		"DELIVERY ADDRESS",
		"stick to known name and NEVER re-ask it",
		"Active call line",
		"stick with WhatsApp",
		"number and street name is enough; nearest landmark is strictly optional",
		"Delivery: <Customer Name> (<Phone or WhatsApp>) - <street address>",
		"The delivery fee is set by staff and added to the bill before payment",
		"Every WhatsApp order - delivery, dine-in and walk-in - must be paid in full before the kitchen starts or a delivery is dispatched",
		"FOOD PAIRING REMINDER",
		"Spag, Moi Moi, Plantain",
		"BREVITY RULE",
	} {
		if !strings.Contains(category, want) {
			t.Errorf("category is missing %q", want)
		}
	}
}

// The guest waited after a refused order call and got nothing. Silence reads as
func TestMenuCategoryForbidsSilenceAfterAFailure(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	category, _ := items[0]["category"].(string)

	for _, want := range []string{
		"IF A TOOL CALL IS REFUSED, tell the guest",
		"never go silent",
	} {
		if !strings.Contains(category, want) {
			t.Errorf("category is missing %q — a refused order must still produce a reply", want)
		}
	}
}

// Each item's finished row is handed over ready-made, because the model dropped
func TestEveryMenuItemCarriesItsOwnFinishedRow(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	for _, item := range items {
		name, _ := item["name"].(string)
		price, _ := item["price"].(float64)
		inStock, _ := item["in_stock"].(bool)
		category, _ := item["category"].(string)

		if !inStock {
			continue // covered by TestSoldOutItemsCarryNothingToCopy
		}
		want := fmt.Sprintf("THIS ITEM LINE: %s - ₦%s", name, groupedAmount(price))
		if !strings.Contains(category, want) {
			t.Errorf("item %q does not carry a ready-made row; want %q", name, want)
		}

		row := strings.TrimPrefix(strings.Split(category, " THIS ITEM LINE:")[1], want)
		if strings.Contains(row, "|") {
			t.Errorf("item %q has a pipe in its menu row: %q", name, row)
		}
	}
}

// The table header is what the guest complained about, so it is pinned in both
func TestMenuForbidsTabularPresentation(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	category, _ := items[0]["category"].(string)

	for _, want := range []string{
		"never tables",
		"do not use the pipe character",
		"do not print a column header",
	} {
		if !strings.Contains(category, want) {
			t.Errorf("category is missing %q - the assistant will go back to rendering a table", want)
		}
	}
	for _, banned := range []string{"Item | Price | Status"} {
		if strings.Contains(category, banned) {
			t.Errorf("category still tells the assistant to print the table header %q", banned)
		}
	}
}

func TestGroupedAmount(t *testing.T) {
	cases := map[float64]string{
		3.00:     "3.00",
		12.00:    "12.00",
		99.50:    "99.50",
		700.00:   "700.00",
		1000.00:  "1,000.00",
		1200.00:  "1,200.00",
		1400.00:  "1,400.00",
		10507.20: "10,507.20",
	}
	for in, want := range cases {
		if got := groupedAmount(in); got != want {
			t.Errorf("groupedAmount(%.2f) = %q, want %q", in, got, want)
		}
	}
}

// An earlier version said "no bold" while asking for *Food* and ### RESTAURANT.
func TestMenuCategoryDoesNotContradictItsOwnMarkup(t *testing.T) {
	items := aiMenuFor(sampleInventory(), naira(t))
	category, _ := items[0]["category"].(string)
	lower := strings.ToLower(category)

	for _, forbidden := range []string{"no bold", "no markdown", "plain text only"} {
		if strings.Contains(lower, forbidden) {
			t.Errorf("category says %q while also asking for *Shelf* and ### AREA; "+
				"the model drops the markers to satisfy both", forbidden)
		}
	}
	if !strings.Contains(category, "Print the marks exactly") {
		t.Error("category does not tell the model to keep the hashes and asterisks")
	}
}

// Every heading must be one the guest was told to expect. A heading the model has
func TestMenuHeadingUsesOnlyKnownHeadings(t *testing.T) {
	allowedAreas := map[string]bool{"RESTAURANT": true, "BAR & GRILL": true, "EXCLUSIVE": true}
	allowedShelves := map[string]bool{"FOOD": true, "DRINK": true, "BAR": true, "GRILL": true, "KITCHEN": true}

	entities := []string{"RESTAURANT", "BAR", "GRILL", "KITCHEN", "", "UNKNOWN"}
	groups := []string{"FOOD", "DRINKS", "BAR", "GRILL", "STANDARD", "RAW_INGREDIENTS", "", "NONSENSE"}

	for _, e := range entities {
		for _, g := range groups {
			h := menuHeadingFor(e, g)
			if !allowedAreas[h.area] {
				t.Errorf("menuHeadingFor(%q,%q) area = %q, not a heading the guest was told to expect", e, g, h.area)
			}
			if !allowedShelves[h.shelf] {
				t.Errorf("menuHeadingFor(%q,%q) shelf = %q, not a heading the guest was told to expect", e, g, h.shelf)
			}
		}
	}
}

// The word that caused this must never reach a guest again.
func TestMenuHeadingNeverSaysShared(t *testing.T) {
	for _, entity := range []string{"KITCHEN", "BAR", "GRILL", "RESTAURANT", ""} {
		for _, group := range []string{"STANDARD", "FOOD", "DRINKS", "BAR", "GRILL", ""} {
			h := menuHeadingFor(entity, group)
			if strings.Contains(strings.ToLower(h.area), "shared") ||
				strings.Contains(strings.ToLower(h.shelf), "shared") {
				t.Errorf("menuHeadingFor(%q,%q) = %+v mentions \"shared\"", entity, group, h)
			}
		}
	}
}

// Sanity check that the mapping lines up with the entities the POS actually uses.
func TestMenuHeadingCoversEveryKnownEntity(t *testing.T) {
	cases := map[models.EntityID]string{
		models.EntityRestaurant: "RESTAURANT | FOOD",
		models.EntityBar:        "BAR & GRILL | BAR",
		models.EntityGrill:      "BAR & GRILL | GRILL",
		models.EntityKitchen:    "EXCLUSIVE | KITCHEN",
	}
	for entity, want := range cases {
		group := "FOOD"
		if entity == models.EntityKitchen {
			group = "STANDARD"
		}
		if entity == models.EntityBar || entity == models.EntityGrill {
			group = string(entity)
		}
		h := menuHeadingFor(string(entity), group)
		if got := h.area + " | " + h.shelf; got != want {
			t.Errorf("%s -> %q, want %q", entity, got, want)
		}
	}
}

// The three areas the business actually runs, in the order the guest should see
func TestMenuHeadingPlacesEveryItem(t *testing.T) {
	cases := []struct {
		name   string
		entity string
		group  string
		want   string
	}{
		{"restaurant food", "RESTAURANT", "FOOD", "RESTAURANT | FOOD"},
		{"restaurant drinks", "RESTAURANT", "DRINKS", "RESTAURANT | DRINK"},
		{"bar", "BAR", "BAR", "BAR & GRILL | BAR"},
		{"grill", "GRILL", "GRILL", "BAR & GRILL | GRILL"},
		{"kitchen", "KITCHEN", "STANDARD", "EXCLUSIVE | KITCHEN"},

		{"restaurant item mistagged BAR", "RESTAURANT", "BAR", "RESTAURANT | DRINK"},
		{"restaurant item with no group", "RESTAURANT", "", "RESTAURANT | FOOD"},

		{"no entity, grill group", "", "GRILL", "BAR & GRILL | GRILL"},
		{"no entity, food group", "", "FOOD", "RESTAURANT | FOOD"},
		{"no entity, standard group", "", "STANDARD", "RESTAURANT | DRINK"},

		{"lowercase entity", "restaurant", "food", "RESTAURANT | FOOD"},
		{"padded group", "BAR", "  bar  ", "BAR & GRILL | BAR"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h := menuHeadingFor(c.entity, c.group)
			if got := h.area + " | " + h.shelf; got != c.want {
				t.Errorf("menuHeadingFor(%q, %q) = %q, want %q", c.entity, c.group, got, c.want)
			}
		})
	}
}
