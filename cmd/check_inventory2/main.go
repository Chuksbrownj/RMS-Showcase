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

	rows, err := db.Query("SELECT item_id, name, quantity FROM inventory;")
	if err != nil {
		log.Fatal(err)
	}
	defer rows.Close()

	fmt.Println("INVENTORY:")
	for rows.Next() {
		var id, name string
		var qty float64
		rows.Scan(&id, &name, &qty)
		fmt.Printf("%s - %s (%f)\n", id, name, qty)
	}
}
