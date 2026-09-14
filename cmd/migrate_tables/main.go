package main

import (
	"database/sql"
	"fmt"
	"log"
	"regexp"
	"strconv"

	_ "modernc.org/sqlite"
)

func main() {
	db, err := sql.Open("sqlite", "rms_local.db")
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()

	// Ignore error if column already exists
	db.Exec("ALTER TABLE tables ADD COLUMN table_number INTEGER DEFAULT 0")

	rows, err := db.Query("SELECT id, name FROM tables")
	if err != nil {
		log.Fatal(err)
	}
	defer rows.Close()

	re := regexp.MustCompile(`\d+`)
	for rows.Next() {
		var id, name string
		rows.Scan(&id, &name)
		
		match := re.FindString(name)
		if match != "" {
			num, _ := strconv.Atoi(match)
			db.Exec("UPDATE tables SET table_number = ? WHERE id = ?", num, id)
			fmt.Printf("Updated %s -> %d\n", id, num)
		}
	}
	fmt.Println("Table numbers migrated.")
}
