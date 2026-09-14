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

	items := map[string]struct{ name, entity string }{
		"raw_patty_01":    {"Prime Beef Patty (180g)", "GRILL"},
		"raw_bun_01":      {"Artisan Brioche Buns", "GRILL"},
		"raw_gin_01":      {"Artisanal Dry Gin", "BAR"},
		"beer_pint_01":    {"Craft IPA (Pint)", "BAR"},
		"cocktail_01":     {"Midnight Negroni", "BAR"},
		"soft_drink_01":   {"San Pellegrino Sparkling", "BAR"},
		"wine_01":         {"Reserve Pinot Noir", "BAR"},
		"burger_classic":  {"Truffle Angus Burger", "GRILL"},
		"grilled_ribs":    {"Smoked Bourbon Ribs", "GRILL"},
		"grill_salad":     {"Charred Caesar Salad", "GRILL"},
		"steak_250g":      {"Dry-Aged Tomahawk (250g)", "RESTAURANT"},
		"pasta_bolognese": {"Wild Mushroom Tagliatelle", "RESTAURANT"},
		"dessert_01":      {"Dark Chocolate Fondant", "RESTAURANT"},
	}

	for id, data := range items {
		_, err = db.Exec("INSERT OR IGNORE INTO inventory (item_id, entity_id, name, quantity, unit) VALUES (?, ?, ?, 50.0, 'pcs')", id, data.entity, data.name)
		if err != nil {
			log.Printf("Failed to insert %s: %v", id, err)
		} else {
			fmt.Printf("Seeded %s (%s)\n", id, data.name)
		}
	}
}
