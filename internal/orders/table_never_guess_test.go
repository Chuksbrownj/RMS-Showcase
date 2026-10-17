package orders

import "testing"

// The guest said "table Q". There is no Q. The old parser took the last run of
// digits anywhere in the label and ignored the rest, so "table Q2" silently
// became table 2 — a guess about where someone is sitting, made for them, with
// no sign on either side that it had happened.
//
// A table the system cannot read has to be asked about, not interpreted.

func TestTableNumberFromNeverGuessesPastAnUnknown(t *testing.T) {
	// Every one of these has a digit in it that could be mistaken for the table.
	cases := []string{
		"table Q2",
		"table q 2",
		"Q2",
		"table A3",
		"table 12x",
		"t9b",
		"table Q",
		"q",
	}
	for _, label := range cases {
		if n, ok := tableNumberFrom(label); ok {
			t.Errorf("tableNumberFrom(%q) = %d, true — it invented a table number the guest never gave", label, n)
		}
	}
}

// The ordinary spellings must all still work, including the messy ones. A
// refusal here means a guest who said the right thing gets asked again.
func TestTableNumberFromStillReadsTheRealSpellings(t *testing.T) {
	cases := map[string]int{
		"table 2":             2,
		"Table 12":            12,
		"2":                   2,
		"02":                  2,
		"tbl_02":              2,
		"T7":                  7,
		"t3":                  3,
		"Bar & Grill table 1": 1,
		"bar table 2":         2,
		"restaurant table 04": 4,
		"restaurant - 4":      4,
		"B&G table 1":         1,
		"bar-and-grill 3":     3,
		"bar/grill 4":         4,
		"at the bar, table 2": 2,
	}
	for label, want := range cases {
		got, ok := tableNumberFrom(label)
		if !ok || got != want {
			t.Errorf("tableNumberFrom(%q) = %d,%v want %d,true", label, got, ok, want)
		}
	}
}

// A venue with no table in it is not table zero.
func TestTableNumberFromRejectsAVenueWithNoTable(t *testing.T) {
	for _, label := range []string{"", "   ", "walk-in", "bar", "table", "takeout"} {
		if n, ok := tableNumberFrom(label); ok {
			t.Errorf("tableNumberFrom(%q) = %d, true, want no table", label, n)
		}
	}
}

// A table UUID is not a table number. Pulling a digit group out of one invents a
// seat nobody asked for.
func TestTableNumberFromRejectsIdentifiers(t *testing.T) {
	for _, label := range []string{
		"91d3d812-05a6-4047-8b7d-503d57840f9f",
		"a9407b62-f465-4d10-b0c9-2f9e6a1d5c33",
	} {
		if n, ok := tableNumberFrom(label); ok {
			t.Errorf("tableNumberFrom(%q) = %d, true — an id was read as a table number", label, n)
		}
	}
}
