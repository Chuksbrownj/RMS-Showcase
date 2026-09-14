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

	rows, err := db.Query("SELECT id, name, workspace_id FROM table_zones")
	if err != nil {
		log.Fatal(err)
	}
	defer rows.Close()

	fmt.Println("Zones:")
	for rows.Next() {
		var id, name, wid string
		rows.Scan(&id, &name, &wid)
		fmt.Printf("ID: %s, Name: %s, Workspace: %s\n", id, name, wid)
	}

	fmt.Println("\nTables:")
	trows, err := db.Query("SELECT id, name, workspace_id, zone_id, capacity FROM tables")
	if err == nil {
		defer trows.Close()
		for trows.Next() {
			var id, name, wid, zid string
			var cap int
			trows.Scan(&id, &name, &wid, &zid, &cap)
			fmt.Printf("ID: %s, Name: %s, Workspace: %s, Zone: %s, Cap: %d\n", id, name, wid, zid, cap)
		}
	} else {
		fmt.Printf("Error: %v\n", err)
	}

	fmt.Println("\nOrders:")
	orows, _ := db.Query("SELECT order_id, order_type, table_id, status FROM orders")
	defer orows.Close()
	for orows.Next() {
		var id, otype, tid, status string
		orows.Scan(&id, &otype, &tid, &status)
		fmt.Printf("ID: %s, Type: %s, Table: %s, Status: %s\n", id, otype, tid, status)
	}
}
