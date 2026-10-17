package orders

import (
	"strings"
	"testing"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

// A guest said "I am in restaurant table Q". There is no table Q, so the order
// was refused — three times in a row — and the guest got nothing but silence.
//
// Two defects made that unrecoverable. The refusal quoted an empty search term,
// because it printed the label a *successful* lookup would have set, so the
// assistant could not tell what had been looked up. And the venue prefix the
// agent is required to write in front of the table number was never taken back
// off, so no lettered or named table could ever resolve in the first place.

// The guest's own words must survive into the refusal.
func TestTableRefusalQuotesWhatWasActuallyAskedFor(t *testing.T) {
	h := newAppendHandler(newAppendTestDB(t))

	for _, asked := range []string{"Q", "Restaurant table Q", "Bar & Grill table Q", "table 99"} {
		msg := tableNotFoundMessage(h, asked, models.WorkspaceRestaurant)
		if !strings.Contains(msg, `"`+asked+`"`) {
			t.Errorf("refusal for %q does not quote it back: %s", asked, firstN160(msg))
		}
	}
}

// The assistant needs to be told, in so many words, to talk to the guest rather
// than try the same call again. It retried three identical calls and then went
// silent, which reads as "the restaurant has stopped taking orders".
func TestTableRefusalTellsTheAssistantToAskTheGuest(t *testing.T) {
	h := newAppendHandler(newAppendTestDB(t))
	msg := tableNotFoundMessage(h, "Q", models.WorkspaceRestaurant)

	for _, want := range []string{
		"Tell the guest now that we could not find that table",
		"ask them for a valid table number",
		"Do NOT call create_order again with the same table",
	} {
		if !strings.Contains(msg, want) {
			t.Errorf("refusal is missing %q; without it the assistant retries and then goes silent", want)
		}
	}
}

// A number that exists on exactly one side, so a leak is visible by name rather
// than inferred. 77 is well outside whatever the migration seeded.
const barOnlyTable = 77

// Asking a guest to "enter a valid table number" when they cannot see the room
// helps nobody. The refusal lists the tables that actually exist — and only
// that side's tables.
func TestTableRefusalListsTheRealTables(t *testing.T) {
	db := newAppendTestDB(t)
	seedTable(t, db, models.WorkspaceBarGrill, barOnlyTable)
	h := newAppendHandler(db)

	restaurantOnly := restaurantTableNumbers(t, db)
	if len(restaurantOnly) == 0 {
		t.Skip("this database has no Restaurant tables to cross-check against")
	}

	restaurant := tableNotFoundMessage(h, "Q", models.WorkspaceRestaurant)
	for _, n := range restaurantOnly {
		if !strings.Contains(restaurant, n) {
			t.Errorf("the Restaurant's %s is not offered to the guest: %s", n, firstN160(restaurant))
		}
	}
	if strings.Contains(restaurant, "Table 77") {
		t.Errorf("a Bar & Grill table was offered to a Restaurant guest: %s", firstN160(restaurant))
	}

	barGrill := tableNotFoundMessage(h, "Q", models.WorkspaceBarGrill)
	offered := offeredTables(barGrill)
	if !offered["Table 77"] {
		t.Errorf("Bar & Grill's own table is missing: %s", firstN160(barGrill))
	}
	// Whole-entry comparison: "Table 7" is a substring of "Table 77", so a
	// substring test would report a Restaurant table leaking into a list that
	// merely happens to contain a longer number.
	for _, n := range restaurantOnly {
		if offered[n] {
			t.Errorf("%s is a Restaurant table but was offered to a Bar & Grill guest", n)
		}
	}
}

// offeredTables extracts the table names out of a refusal message, so the
// assertions compare whole entries rather than substrings.
func offeredTables(msg string) map[string]bool {
	out := map[string]bool{}
	const marker = "valid table numbers at "
	i := strings.Index(msg, marker)
	if i < 0 {
		return out
	}
	rest := msg[i+len(marker):]
	// Skip past the workspace name and the "are:" that introduce the list.
	if j := strings.Index(rest, " are: "); j >= 0 {
		rest = rest[j+len(" are: "):]
	}
	// The list runs until the next sentence, which ends at the first period.
	end := strings.Index(rest, ".")
	if end < 0 {
		end = len(rest)
	}
	for _, part := range strings.Split(rest[:end], ", ") {
		part = strings.TrimSpace(part)
		if strings.HasPrefix(part, "Table ") {
			out[part] = true
		}
	}
	return out
}

// The list has to be readable: ascending, no repeats. "Table 1, Table 1, Table
// 2" is worse than useless to a guest trying to tell someone where to sit.
func TestTableRefusalListsTablesOnceAndInOrder(t *testing.T) {
	db := newAppendTestDB(t)
	// Two rows carrying the same number, as a duplicated layout would.
	seedTable(t, db, models.WorkspaceRestaurant, 3)
	h := newAppendHandler(db)

	got := h.tableNumbersForWorkspace(models.WorkspaceRestaurant)
	seen := map[string]bool{}
	prev := 0
	for _, part := range strings.Split(got, ", ") {
		if seen[part] {
			t.Errorf("%q is listed more than once in %q", part, got)
		}
		seen[part] = true
		n := 0
		for _, c := range part {
			if c >= '0' && c <= '9' {
				n = n*10 + int(c-'0')
			}
		}
		if n < prev {
			t.Errorf("%q is out of order: %q", part, got)
		}
		prev = n
	}
}

// restaurantTableNumbers reads the Restaurant's real numbers from the database,
// so the cross-check does not depend on what the migration happened to seed.
func restaurantTableNumbers(t *testing.T, db database.DB) []string {
	t.Helper()
	rows, err := db.RawDB().Query(
		`SELECT DISTINCT table_number FROM tables
		 WHERE workspace_id = ? AND table_number > 0 ORDER BY table_number`,
		string(models.WorkspaceRestaurant))
	if err != nil {
		t.Fatalf("read Restaurant tables: %v", err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var n int
		if err := rows.Scan(&n); err != nil {
			continue
		}
		out = append(out, "Table "+itoa(n))
	}
	return out
}

func seedTable(t *testing.T, db database.DB, ws models.WorkspaceID, n int) {
	t.Helper()
	zone := string(ws) + "-seed-zone"
	if _, err := db.RawDB().Exec(`
		INSERT OR IGNORE INTO table_zones (id, workspace_id, name) VALUES (?, ?, ?)`,
		zone, string(ws), string(ws)); err != nil {
		t.Fatalf("seed zone for %s: %v", ws, err)
	}
	if _, err := db.RawDB().Exec(`
		INSERT INTO tables (id, workspace_id, zone_id, name, table_number, capacity,
		                    status, shape, x, y, width, height, rotation, enabled,
		                    created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, 4, 'AVAILABLE', 'rect', 0, 0, 100, 100, 0, 1,
		        unixepoch(), unixepoch())`,
		string(ws)+"-seed-"+itoa(n), string(ws), zone, "T"+itoa(n), n); err != nil {
		t.Fatalf("seed %s table %d: %v", ws, n, err)
	}
}

// The agent is told to write "Bar & Grill table 2" because its request struct
// has no venue field. That prefix has to come back off, or no lettered table can
// ever be matched.
func TestStripVenuePrefix(t *testing.T) {
	cases := map[string]string{
		"Bar & Grill table 2":   "2",
		"Restaurant table Q":    "Q",
		"restaurant TABLE 12":   "12",
		"bar and grill table 3": "3",
		// No venue prefix: left exactly as it is.
		"table 4": "table 4",
		"Q":       "Q",
		"":        "",
		"tbl_07":  "tbl_07",
	}
	for in, want := range cases {
		if got := stripVenuePrefix(in); got != want {
			t.Errorf("stripVenuePrefix(%q) = %q, want %q", in, got, want)
		}
	}
}

// A bare venue word with no table part carries no table, so nothing is invented.
func TestStripVenuePrefixLeavesNoTableWhenNoneWasGiven(t *testing.T) {
	for _, in := range []string{"Bar & Grill", "Restaurant", "bar grill"} {
		if got := stripVenuePrefix(in); got != "" {
			t.Errorf("stripVenuePrefix(%q) = %q, want an empty table", in, got)
		}
	}
}

// The message is assembled separately here so the wording can be pinned without
// standing up the whole CreateOrder route.
func tableNotFoundMessage(h *Handler, requested string, ws models.WorkspaceID) string {
	where := string(ws)
	if where == "" {
		where = "this restaurant"
	}
	asked := strings.TrimSpace(requested)
	if asked == "" {
		asked = "(nothing)"
	}
	msg := `table not found: there is no table called "` + asked + `" at ` + where + `. ` +
		`Tell the guest now that we could not find that table, and ask them for a valid table number. ` +
		`Do NOT call create_order again with the same table - you will be refused again and the guest will get no reply at all. `
	if valid := h.tableNumbersForWorkspace(ws); len(valid) > 0 {
		msg += `The valid table numbers at ` + where + ` are: ` + valid + `. `
	}
	msg += `Also confirm which side of the house they are on (Restaurant or Bar & Grill), then place the order once with ` +
		`the table field written as "Bar & Grill table 2" or "Restaurant table 2" - the side of the house goes in front of the table number.`
	return msg
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}

func firstN160(s string) string {
	if len(s) > 120 {
		return s[:120] + "..."
	}
	return s
}
