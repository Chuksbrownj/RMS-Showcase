package database

import (
	"database/sql"
	"strings"
)

// EnsureMenuAvailabilitySchema creates the AI daily menu availability table if needed.
func EnsureMenuAvailabilitySchema(raw *sql.DB) {
	if raw == nil {
		return
	}
	_, _ = raw.Exec(`
		CREATE TABLE IF NOT EXISTS ai_menu_availability (
			item_id TEXT PRIMARY KEY,
			available INTEGER NOT NULL DEFAULT 1,
			updated_at INTEGER NOT NULL DEFAULT 0,
			updated_by TEXT DEFAULT ''
		);
	`)
}

// GetAIMenuAvailabilityMap returns explicit availability overrides keyed by item_id.
// Items absent from the returned map are considered available by default.
func GetAIMenuAvailabilityMap(db DB) map[string]bool {
	out := make(map[string]bool)
	if db == nil {
		return out
	}
	raw := db.RawDB()
	if raw == nil {
		return out
	}
	EnsureMenuAvailabilitySchema(raw)
	rows, err := raw.Query(`SELECT item_id, available FROM ai_menu_availability`)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var avail int
		if err := rows.Scan(&id, &avail); err == nil && strings.TrimSpace(id) != "" {
			out[strings.TrimSpace(id)] = avail != 0
		}
	}
	return out
}

// IsItemAvailableForAI returns true unless the item has been explicitly toggled off for AI service.
func IsItemAvailableForAI(db DB, itemID string) bool {
	id := strings.TrimSpace(itemID)
	if id == "" || db == nil {
		return true
	}
	raw := db.RawDB()
	if raw == nil {
		return true
	}
	EnsureMenuAvailabilitySchema(raw)
	var avail int
	err := raw.QueryRow(`SELECT available FROM ai_menu_availability WHERE item_id = ?`, id).Scan(&avail)
	if err != nil {
		return true
	}
	return avail != 0
}

// SetAIMenuItemAvailability persists the SuperAdmin's daily AI availability toggle for one item.
func SetAIMenuItemAvailability(db DB, itemID string, available bool, updatedBy string) error {
	if db == nil || db.RawDB() == nil {
		return nil
	}
	raw := db.RawDB()
	EnsureMenuAvailabilitySchema(raw)
	val := 0
	if available {
		val = 1
	}
	_, err := raw.Exec(`
		INSERT INTO ai_menu_availability (item_id, available, updated_at, updated_by)
		VALUES (?, ?, unixepoch(), ?)
		ON CONFLICT(item_id) DO UPDATE SET
			available = excluded.available,
			updated_at = unixepoch(),
			updated_by = excluded.updated_by
	`, strings.TrimSpace(itemID), val, strings.TrimSpace(updatedBy))
	return err
}

// SetAIMenuBulkAvailability updates the daily AI availability toggle for multiple items in a transaction.
func SetAIMenuBulkAvailability(db DB, itemIDs []string, available bool, updatedBy string) error {
	if db == nil || db.RawDB() == nil || len(itemIDs) == 0 {
		return nil
	}
	raw := db.RawDB()
	EnsureMenuAvailabilitySchema(raw)
	tx, err := raw.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint:errcheck

	val := 0
	if available {
		val = 1
	}
	stmt, err := tx.Prepare(`
		INSERT INTO ai_menu_availability (item_id, available, updated_at, updated_by)
		VALUES (?, ?, unixepoch(), ?)
		ON CONFLICT(item_id) DO UPDATE SET
			available = excluded.available,
			updated_at = unixepoch(),
			updated_by = excluded.updated_by
	`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	actor := strings.TrimSpace(updatedBy)
	for _, id := range itemIDs {
		clean := strings.TrimSpace(id)
		if clean == "" {
			continue
		}
		if _, err := stmt.Exec(clean, val, actor); err != nil {
			return err
		}
	}
	return tx.Commit()
}

