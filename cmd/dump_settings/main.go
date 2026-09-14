package main

import (
	"database/sql"
	"fmt"
	"log"

	_ "modernc.org/sqlite"
)

func main() {
	db, err := sql.Open("sqlite", "./rms_local.db")
	if err != nil { log.Fatal(err) }
	defer db.Close()

	rows, _ := db.Query("SELECT key, value FROM settings ORDER BY key")
	defer rows.Close()
	for rows.Next() {
		var k, v string
		rows.Scan(&k, &v)
		fmt.Printf("%-25s = %s\n", k, v)
	}
}
