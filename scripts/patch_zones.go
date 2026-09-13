package main

import (
	"database/sql"
	"fmt"
	"time"

	_ "modernc.org/sqlite"
)

func main() {
	db, err := sql.Open("sqlite", "rms_local.db")
	if err != nil {
		panic(err)
	}
	defer db.Close()

	now := time.Now().Unix()

	// Insert zone_main
	_, err = db.Exec(`INSERT OR REPLACE INTO table_zones (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
		"zone_main", "RESTAURANT", "Restaurant", now, now)
	if err != nil {
		panic(err)
	}

	// Insert zone_bar
	_, err = db.Exec(`INSERT OR REPLACE INTO table_zones (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
		"zone_bar", "BAR_GRILL", "Bar", now, now)
	if err != nil {
		panic(err)
	}

	fmt.Println("Zones inserted successfully!")
}
