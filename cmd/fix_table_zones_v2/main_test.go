package main

import (
	"database/sql"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

func runMigration(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	now := time.Now().Unix()
	var restZoneID, barZoneID string

	err = tx.QueryRow(`SELECT id FROM table_zones WHERE workspace_id = 'RESTAURANT' AND name = 'Restaurant' LIMIT 1`).Scan(&restZoneID)
	if err == sql.ErrNoRows {
		restZoneID = "zone_restaurant"
		tx.Exec(`INSERT INTO table_zones (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`, restZoneID, "RESTAURANT", "Restaurant", now, now)
	}

	err = tx.QueryRow(`SELECT id FROM table_zones WHERE workspace_id = 'BAR_GRILL' AND name = 'Bar' LIMIT 1`).Scan(&barZoneID)
	if err == sql.ErrNoRows {
		barZoneID = "zone_bar"
		tx.Exec(`INSERT INTO table_zones (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`, barZoneID, "BAR_GRILL", "Bar", now, now)
	}

	tx.Exec(`
		UPDATE tables 
		SET zone_id = ? 
		WHERE workspace_id = 'RESTAURANT' 
		AND (zone_id IS NULL OR zone_id = '' OR zone_id = 'null' OR zone_id NOT IN (SELECT id FROM table_zones WHERE workspace_id = 'RESTAURANT'))
	`, restZoneID)

	tx.Exec(`
		UPDATE tables 
		SET zone_id = ? 
		WHERE workspace_id = 'BAR_GRILL' 
		AND (zone_id IS NULL OR zone_id = '' OR zone_id = 'null' OR zone_id NOT IN (SELECT id FROM table_zones WHERE workspace_id = 'BAR_GRILL'))
	`, barZoneID)

	return tx.Commit()
}

func setupTestDB(t *testing.T) *sql.DB {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	
	db.Exec(`CREATE TABLE table_zones (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER, updated_at INTEGER)`)
	db.Exec(`CREATE TABLE tables (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, zone_id TEXT, name TEXT, capacity INTEGER, status TEXT, shape TEXT, x INTEGER, y INTEGER, width INTEGER, height INTEGER, enabled INTEGER, created_at INTEGER, updated_at INTEGER)`)
	
	return db
}

func TestMigrationScenarios(t *testing.T) {
	db := setupTestDB(t)
	defer db.Close()

	// A. Unzoned Restaurant table
	db.Exec(`INSERT INTO tables (id, workspace_id, zone_id) VALUES ('t1', 'RESTAURANT', '')`)
	
	// B. Unzoned Bar & Grill table
	db.Exec(`INSERT INTO tables (id, workspace_id, zone_id) VALUES ('t2', 'BAR_GRILL', NULL)`)
	
	// C. Already-zoned table (needs a valid zone first)
	db.Exec(`INSERT INTO table_zones (id, workspace_id, name) VALUES ('z_valid', 'RESTAURANT', 'Main')`)
	db.Exec(`INSERT INTO tables (id, workspace_id, zone_id) VALUES ('t3', 'RESTAURANT', 'z_valid')`)
	
	// D. Restaurant table + Bar zone
	db.Exec(`INSERT INTO table_zones (id, workspace_id, name) VALUES ('z_bar_test', 'BAR_GRILL', 'Bar Valid')`)
	db.Exec(`INSERT INTO tables (id, workspace_id, zone_id) VALUES ('t4', 'RESTAURANT', 'z_bar_test')`) // invalid

	// E. Bar table + Restaurant zone
	db.Exec(`INSERT INTO tables (id, workspace_id, zone_id) VALUES ('t5', 'BAR_GRILL', 'z_valid')`) // invalid

	// Run migration
	if err := runMigration(db); err != nil {
		t.Fatal(err)
	}

	// Verify A: Unzoned Restaurant -> Restaurant zone
	var z1 string
	db.QueryRow(`SELECT zone_id FROM tables WHERE id = 't1'`).Scan(&z1)
	if z1 != "zone_restaurant" { t.Errorf("t1 expected zone_restaurant, got %s", z1) }

	// Verify B: Unzoned Bar -> Bar zone
	var z2 string
	db.QueryRow(`SELECT zone_id FROM tables WHERE id = 't2'`).Scan(&z2)
	if z2 != "zone_bar" { t.Errorf("t2 expected zone_bar, got %s", z2) }

	// Verify C: Already-zoned remains unchanged
	var z3 string
	db.QueryRow(`SELECT zone_id FROM tables WHERE id = 't3'`).Scan(&z3)
	if z3 != "z_valid" { t.Errorf("t3 expected z_valid, got %s", z3) }

	// Verify D: Restaurant + Bar zone -> rejected/repaired to Restaurant
	var z4 string
	db.QueryRow(`SELECT zone_id FROM tables WHERE id = 't4'`).Scan(&z4)
	if z4 != "zone_restaurant" { t.Errorf("t4 expected repaired to zone_restaurant, got %s", z4) }

	// Verify E: Bar + Restaurant zone -> repaired to Bar
	var z5 string
	db.QueryRow(`SELECT zone_id FROM tables WHERE id = 't5'`).Scan(&z5)
	if z5 != "zone_bar" { t.Errorf("t5 expected repaired to zone_bar, got %s", z5) }

	// I. Run migration twice -> no duplicate zones
	runMigration(db)
	var countRestZones, countBarZones int
	db.QueryRow(`SELECT COUNT(*) FROM table_zones WHERE name = 'Restaurant'`).Scan(&countRestZones)
	db.QueryRow(`SELECT COUNT(*) FROM table_zones WHERE name = 'Bar'`).Scan(&countBarZones)
	
	if countRestZones != 1 { t.Errorf("Duplicate Restaurant zones: %d", countRestZones) }
	if countBarZones != 1 { t.Errorf("Duplicate Bar zones: %d", countBarZones) }

	// J. "All" view -> no "All" database zone created
	var countAll int
	db.QueryRow(`SELECT COUNT(*) FROM table_zones WHERE name = 'All'`).Scan(&countAll)
	if countAll != 0 { t.Errorf("All zone was persisted in DB!") }
}
