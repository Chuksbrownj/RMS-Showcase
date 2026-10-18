package main

import (
	"database/sql"
	"fmt"
	"log"

	_ "modernc.org/sqlite"
)

func main() {
	db, err := sql.Open("sqlite", "./bin/rms_local.db")
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()

	rows, err := db.Query("SELECT key, value FROM settings WHERE key LIKE '%cfd%' OR key LIKE '%bank%' OR key LIKE '%settingsByWorkspace%'")
	if err != nil {
		log.Fatal(err)
	}
	defer rows.Close()

	for rows.Next() {
		var k, v string
		rows.Scan(&k, &v)
		if len(v) > 120 {
			v = v[:120] + "..."
		}
		fmt.Printf("%-35s: %s\n", k, v)
	}
}
