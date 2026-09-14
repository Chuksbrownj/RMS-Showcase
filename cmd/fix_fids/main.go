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
	
	res, err := db.Exec("UPDATE staff SET fingerprint_id = 100 WHERE fingerprint_id = 0 AND fingerprint_template IS NOT NULL AND fingerprint_template != ''")
	if err != nil {
		log.Fatal(err)
	}
	affected, _ := res.RowsAffected()
	fmt.Printf("Updated %d templates with fid=0 to 100\n", affected)
}
