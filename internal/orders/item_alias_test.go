package orders

import (
	"testing"

	"github.com/officialmsc/rms/internal/database"
)

// The assistant tried to order a Chapman and could not, because the menu hands
// it an item's identifier as "id" while the order request wants "itemID". It
// built the object itself, left itemID empty, rejected its own payload, and the
// guest was told the order could not be placed.
//
// Two defences: every menu item now carries a ready-made JSON line to copy, and
// the server accepts the field names the assistant actually has to hand. This
// covers the second.

func newAliasHandler(t *testing.T) (*Handler, database.DB) {
	t.Helper()
	db := newAppendTestDB(t)
	seedItem(t, db, "inv_chapman", "chapman", "BAR", "BAR")
	seedItem(t, db, "bargrill_suya", "Suya", "GRILL", "GRILL")
	return newAppendHandler(db), db
}

func seedItem(t *testing.T, db database.DB, id, name, entity, group string) {
	t.Helper()
	// The migration seeds real menu rows, so a seed id has to be one it did not
	// already use or the insert fails on the primary key.
	if _, err := db.RawDB().Exec(`
		INSERT OR REPLACE INTO inventory (item_id, name, entity_id, product_group, selling_price_cents, quantity)
		VALUES (?, ?, ?, ?, 120000, 50)`, id, name, entity, group); err != nil {
		t.Fatalf("seed item %s: %v", id, err)
	}
}

func TestResolveItemIDByName(t *testing.T) {
	_, db := newAliasHandler(t)
	h := newAppendHandler(db)

	for _, spelling := range []string{"chapman", "Chapman", "  CHAPMAN  "} {
		got, err := h.resolveItemIDByName(spelling)
		if err != nil {
			t.Errorf("resolveItemIDByName(%q) failed: %v", spelling, err)
			continue
		}
		if got != "inv_chapman" {
			t.Errorf("resolveItemIDByName(%q) = %q, want inv_chapman", spelling, got)
		}
	}
}

// A near miss must not resolve. Guessing that "chicken" means "Chicken and
// Chips" bills a guest for something they did not ask for.
func TestResolveItemIDByNameRefusesNearMisses(t *testing.T) {
	_, db := newAliasHandler(t)
	h := newAppendHandler(db)

	// Near misses only. A name that really is on the menu — "Suya" among them —
	// must still resolve, or a guest who spells it correctly gets asked to
	// repeat themselves.
	for _, name := range []string{"chick", "chapp", "chapman extra", "", "  "} {
		if got, err := h.resolveItemIDByName(name); err == nil {
			t.Errorf("resolveItemIDByName(%q) = %q, want no match", name, got)
		}
	}
}

// A raw ingredient is stock, not menu: quoting "Prime Beef Patty" to a guest
// is nonsense, so it must not be a resolvable name.
func TestResolveItemIDByNameSkipsRawIngredients(t *testing.T) {
	db := newAppendTestDB(t)
	if _, err := db.RawDB().Exec(`
		INSERT INTO inventory (item_id, name, entity_id, product_group, selling_price_cents,
		                       quantity, is_raw_ingredient)
		VALUES ('raw_beef', 'Prime Beef Patty', 'BAR', 'RAW_INGREDIENTS', 5000, 10, 1)`); err != nil {
		t.Fatalf("seed raw ingredient: %v", err)
	}
	h := newAppendHandler(db)

	if got, err := h.resolveItemIDByName("Prime Beef Patty"); err == nil {
		t.Errorf("a raw ingredient resolved to %q; it is stock, not menu", got)
	}
}
