package main

import (
	"database/sql"
	"fmt"
	"log"

	_ "modernc.org/sqlite"
)

func main() {
	db, err := sql.Open("sqlite", "./rms_local.db")
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()

	tablesToDrop := []string{
		"entities", "users", "items", "order_items", "sync_queue", 
		"master_orders", "master_order_items", "subtickets", 
		"subticket_items", "inventory_stock", "staff_metadata",
	}

	for _, table := range tablesToDrop {
		_, err = db.Exec(fmt.Sprintf("DROP TABLE IF EXISTS %s;", table))
		if err != nil {
			log.Printf("Failed to drop %s: %v", table, err)
		} else {
			fmt.Printf("Dropped %s\n", table)
		}
	}
}
