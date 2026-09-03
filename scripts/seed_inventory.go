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

	items := map[string]string{
		"beer_pint_01": "Craft IPA (Pint)",
		"cocktail_01": "Midnight Negroni",
		"soft_drink_01": "San Pellegrino Sparkling",
		"steak_01": "Ribeye Steak 12oz",
		"burger_01": "Wagyu Burger",
		"salad_01": "Caesar Salad",
	}

	for id, name := range items {
		_, err = db.Exec("INSERT OR IGNORE INTO inventory (item_id, entity_id, name, quantity, unit) VALUES (?, 'RESTAURANT', ?, 50.0, 'pcs')", id, name)
		if err != nil {
			log.Printf("Failed to insert %s: %v", id, err)
		} else {
			fmt.Printf("Seeded %s (%s)\n", id, name)
		}
	}
}
