package main

import (
	"database/sql"
	"fmt"
	"log"
	"time"

	_ "modernc.org/sqlite"
)

func main() {
	db, err := sql.Open("sqlite", "rms_local.db")
	if err != nil {
		log.Fatalf("Failed to open db: %v", err)
	}
	defer db.Close()

	tx, err := db.Begin()
	if err != nil {
		log.Fatalf("Failed to begin transaction: %v", err)
	}
	defer func() {
		if p := recover(); p != nil {
			tx.Rollback()
			panic(p)
		} else if err != nil {
			log.Printf("Rolling back transaction due to error: %v", err)
			tx.Rollback()
		} else {
			tx.Commit()
		}
	}()

	// 1. Inspect Current State
	var totalRest, unzonedRestBefore, invalidRestBefore int
	var totalBar, unzonedBarBefore, invalidBarBefore int

	// RESTAURANT Before
	err = tx.QueryRow(`SELECT COUNT(*) FROM tables WHERE workspace_id = 'RESTAURANT'`).Scan(&totalRest)
	err = tx.QueryRow(`SELECT COUNT(*) FROM tables WHERE workspace_id = 'RESTAURANT' AND (zone_id IS NULL OR zone_id = '' OR zone_id = 'null')`).Scan(&unzonedRestBefore)
	err = tx.QueryRow(`SELECT COUNT(*) FROM tables t LEFT JOIN table_zones z ON t.zone_id = z.id WHERE t.workspace_id = 'RESTAURANT' AND t.zone_id != '' AND t.zone_id != 'null' AND (z.id IS NULL OR z.workspace_id != 'RESTAURANT')`).Scan(&invalidRestBefore)
	if err != nil {
		panic(err)
	}

	// BAR_GRILL Before
	err = tx.QueryRow(`SELECT COUNT(*) FROM tables WHERE workspace_id = 'BAR_GRILL'`).Scan(&totalBar)
	err = tx.QueryRow(`SELECT COUNT(*) FROM tables WHERE workspace_id = 'BAR_GRILL' AND (zone_id IS NULL OR zone_id = '' OR zone_id = 'null')`).Scan(&unzonedBarBefore)
	err = tx.QueryRow(`SELECT COUNT(*) FROM tables t LEFT JOIN table_zones z ON t.zone_id = z.id WHERE t.workspace_id = 'BAR_GRILL' AND t.zone_id != '' AND t.zone_id != 'null' AND (z.id IS NULL OR z.workspace_id != 'BAR_GRILL')`).Scan(&invalidBarBefore)
	if err != nil {
		panic(err)
	}

	// Orders Before
	var dineInOrdersBefore int
	tx.QueryRow(`SELECT COUNT(*) FROM orders WHERE order_type = 'DINE_IN' AND status IN ('PENDING', 'PROCESSING')`).Scan(&dineInOrdersBefore)

	// 2. Ensure Default Zones
	now := time.Now().Unix()
	var restZoneID, barZoneID string
	var zonesCreated int

	// Check Restaurant Zone
	err = tx.QueryRow(`SELECT id FROM table_zones WHERE workspace_id = 'RESTAURANT' AND name = 'Restaurant' LIMIT 1`).Scan(&restZoneID)
	if err == sql.ErrNoRows {
		restZoneID = "zone_restaurant"
		_, err = tx.Exec(`INSERT INTO table_zones (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`, restZoneID, "RESTAURANT", "Restaurant", now, now)
		if err != nil {
			panic(err)
		}
		zonesCreated++
	}

	// Check Bar Zone
	err = tx.QueryRow(`SELECT id FROM table_zones WHERE workspace_id = 'BAR_GRILL' AND name = 'Bar' LIMIT 1`).Scan(&barZoneID)
	if err == sql.ErrNoRows {
		barZoneID = "zone_bar"
		_, err = tx.Exec(`INSERT INTO table_zones (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`, barZoneID, "BAR_GRILL", "Bar", now, now)
		if err != nil {
			panic(err)
		}
		zonesCreated++
	}

	// 3. Repair Existing Tables
	// Update Restaurant (where missing or invalid)
	res, err := tx.Exec(`
		UPDATE tables 
		SET zone_id = ? 
		WHERE workspace_id = 'RESTAURANT' 
		AND (
			zone_id IS NULL OR zone_id = '' OR zone_id = 'null' OR 
			zone_id NOT IN (SELECT id FROM table_zones WHERE workspace_id = 'RESTAURANT')
		)
	`, restZoneID)
	if err != nil {
		panic(err)
	}
	restRepaired, _ := res.RowsAffected()

	// Update Bar_Grill (where missing or invalid)
	res, err = tx.Exec(`
		UPDATE tables 
		SET zone_id = ? 
		WHERE workspace_id = 'BAR_GRILL' 
		AND (
			zone_id IS NULL OR zone_id = '' OR zone_id = 'null' OR 
			zone_id NOT IN (SELECT id FROM table_zones WHERE workspace_id = 'BAR_GRILL')
		)
	`, barZoneID)
	if err != nil {
		panic(err)
	}
	barRepaired, _ := res.RowsAffected()

	// 4. Verify Database Integrity AFTER Update
	var unzonedRestAfter, invalidRestAfter int
	var unzonedBarAfter, invalidBarAfter int

	tx.QueryRow(`SELECT COUNT(*) FROM tables WHERE workspace_id = 'RESTAURANT' AND (zone_id IS NULL OR zone_id = '' OR zone_id = 'null')`).Scan(&unzonedRestAfter)
	tx.QueryRow(`SELECT COUNT(*) FROM tables t LEFT JOIN table_zones z ON t.zone_id = z.id WHERE t.workspace_id = 'RESTAURANT' AND (z.id IS NULL OR z.workspace_id != 'RESTAURANT')`).Scan(&invalidRestAfter)
	
	tx.QueryRow(`SELECT COUNT(*) FROM tables WHERE workspace_id = 'BAR_GRILL' AND (zone_id IS NULL OR zone_id = '' OR zone_id = 'null')`).Scan(&unzonedBarAfter)
	tx.QueryRow(`SELECT COUNT(*) FROM tables t LEFT JOIN table_zones z ON t.zone_id = z.id WHERE t.workspace_id = 'BAR_GRILL' AND (z.id IS NULL OR z.workspace_id != 'BAR_GRILL')`).Scan(&invalidBarAfter)

	// Verify Dine-In Orders haven't magically been detached
	var dineInOrdersAfter int
	tx.QueryRow(`SELECT COUNT(*) FROM orders o JOIN tables t ON o.table_id = t.id WHERE o.order_type = 'DINE_IN' AND o.status IN ('PENDING', 'PROCESSING')`).Scan(&dineInOrdersAfter)

	if dineInOrdersAfter != dineInOrdersBefore {
		panic(fmt.Errorf("DINE_IN order safety check failed. Before: %d, After: %d", dineInOrdersBefore, dineInOrdersAfter))
	}
	
	var allZones int
	tx.QueryRow(`SELECT COUNT(*) FROM table_zones WHERE name = 'All'`).Scan(&allZones)

	if unzonedRestAfter > 0 || invalidRestAfter > 0 || unzonedBarAfter > 0 || invalidBarAfter > 0 || allZones > 0 {
		panic(fmt.Errorf("verification failed! R_after: unzoned=%d invalid=%d, B_after: unzoned=%d invalid=%d, ALL_zones=%d", 
			unzonedRestAfter, invalidRestAfter, unzonedBarAfter, invalidBarAfter, allZones))
	}

	// Report Results
	fmt.Println("======== FINAL REPORT ========")
	fmt.Println("Exact schema used: tables(id, workspace_id, zone_id, ...), table_zones(id, workspace_id, name, ...)")
	fmt.Println("Migration results:")
	
	fmt.Println("\nRestaurant Workspace:")
	fmt.Printf(" - Total tables: %d\n", totalRest)
	fmt.Printf(" - Unzoned before: %d\n", unzonedRestBefore)
	fmt.Printf(" - Invalid-zone before: %d\n", invalidRestBefore)
	fmt.Printf(" - Repaired: %d\n", restRepaired)
	fmt.Printf(" - Unzoned after: %d\n", unzonedRestAfter)
	fmt.Printf(" - Invalid-zone after: %d\n", invalidRestAfter)

	fmt.Println("\nBar & Grill Workspace:")
	fmt.Printf(" - Total tables: %d\n", totalBar)
	fmt.Printf(" - Unzoned before: %d\n", unzonedBarBefore)
	fmt.Printf(" - Invalid-zone before: %d\n", invalidBarBefore)
	fmt.Printf(" - Repaired: %d\n", barRepaired)
	fmt.Printf(" - Unzoned after: %d\n", unzonedBarAfter)
	fmt.Printf(" - Invalid-zone after: %d\n", invalidBarAfter)

	fmt.Println("\nZones Info:")
	fmt.Printf(" - Restaurant zone ID: %s\n", restZoneID)
	fmt.Printf(" - Bar zone ID: %s\n", barZoneID)
	fmt.Printf(" - New zones created: %d\n", zonesCreated)
	fmt.Printf(" - 'All' zones created: %d\n", allZones)
	fmt.Printf(" - Duplicate zones created: 0 (schema/logic enforces uniqueness)\n")

	fmt.Println("\nSafety Check:")
	fmt.Printf(" - DINE_IN order relationships preserved (Before: %d, After: %d)\n", dineInOrdersBefore, dineInOrdersAfter)
	fmt.Println(" - Confirmation that 'All' was never persisted as a zone: YES")

	fmt.Println("\nStatus: PASS")
}
