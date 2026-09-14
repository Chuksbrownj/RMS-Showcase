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
	
	rows, err := db.Query("SELECT id FROM staff WHERE fingerprint_template IS NOT NULL AND fingerprint_template != ''")
	if err != nil {
		log.Fatal(err)
	}
	defer rows.Close()
	
	fid := 101
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			log.Fatal(err)
		}
		_, err := db.Exec("UPDATE staff SET fingerprint_id = ? WHERE id = ?", fid, id)
		if err != nil {
			log.Fatal(err)
		}
		fid++
	}
	fmt.Printf("Reassigned FIDs uniquely\n")
}
