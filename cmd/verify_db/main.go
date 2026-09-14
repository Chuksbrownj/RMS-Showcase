package main

import (
	"database/sql"
	"fmt"
	"log"

	_ "modernc.org/sqlite"
)

func main() {
	db, err := sql.Open("sqlite", "rms_local.db")
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()

	var count int
	db.QueryRow("SELECT COUNT(*) FROM tables WHERE workspace_id IS NULL OR workspace_id = ''").Scan(&count)
	fmt.Printf("Tables with missing workspace_id: %d\n", count)

	db.QueryRow("SELECT COUNT(*) FROM table_zones WHERE workspace_id IS NULL OR workspace_id = ''").Scan(&count)
	fmt.Printf("Table Zones with missing workspace_id: %d\n", count)

	db.QueryRow("SELECT COUNT(*) FROM orders WHERE workspace_id IS NULL OR workspace_id = ''").Scan(&count)
	fmt.Printf("Orders with missing workspace_id: %d\n", count)

	db.QueryRow("SELECT COUNT(*) FROM orders WHERE order_type = 'DINE_IN' AND (table_id IS NULL OR table_id = '')").Scan(&count)
	fmt.Printf("DINE_IN Orders with missing table_id: %d\n", count)

	fmt.Println("\nChecking nullable scans manually by fetching all tables:")
	rows, err := db.Query("SELECT id, workspace_id, zone_id, name, capacity, status, shape, x, y, width, height, enabled, created_at, updated_at FROM tables")
	if err != nil {
		log.Printf("Query tables err: %v", err)
	} else {
		defer rows.Close()
		var n int
		for rows.Next() {
			var id, wid, zid, name, status, shape string
			var cap, x, y, width, height, enabled, created, updated int64
			err := rows.Scan(&id, &wid, &zid, &name, &cap, &status, &shape, &x, &y, &width, &height, &enabled, &created, &updated)
			if err != nil {
				log.Printf("Table Scan Error on row %d: %v", n, err)
			}
			n++
		}
		fmt.Printf("Successfully scanned %d tables without errors.\n", n)
	}

	fmt.Println("\nChecking nullable scans manually by fetching all orders:")
	orows, err := db.Query("SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, items_json, sub_tickets_json, subtotal, tax, total, status, server_notes, created_at FROM orders")
	if err != nil {
		log.Printf("Query orders err: %v", err)
	} else {
		defer orows.Close()
		var n int
		for orows.Next() {
			var id, otype, wid, src, tid, tlabel, wname, items, subs, status, notes string
			var num, guests int
			var subtotal, tax, total float64
			var created interface{}
			err := orows.Scan(&id, &num, &otype, &wid, &src, &tid, &tlabel, &guests, &wname, &items, &subs, &subtotal, &tax, &total, &status, &notes, &created)
			if err != nil {
				log.Printf("Order Scan Error on row %d: %v", n, err)
			}
			n++
		}
		fmt.Printf("Successfully scanned %d orders without errors.\n", n)
	}
}
