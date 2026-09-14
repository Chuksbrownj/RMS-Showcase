package main

import (
	"database/sql"
	"log"

	_ "modernc.org/sqlite"
)

func main() {
	db, err := sql.Open("sqlite", "rms_local.db")
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()

	_, err = db.Exec("UPDATE table_zones SET workspace_id = 'BAR_GRILL' WHERE id = 'zone_bar'")
	if err != nil {
		log.Fatal(err)
	}
	_, err = db.Exec("UPDATE tables SET workspace_id = 'BAR_GRILL' WHERE zone_id = 'zone_bar'")
	if err != nil {
		log.Fatal(err)
	}

	log.Println("Fixed zone_bar workspace_id to BAR_GRILL")
}
