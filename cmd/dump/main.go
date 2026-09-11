package main

import (
	"database/sql"
	"fmt"
	"log"
	"os"

	_ "github.com/mattn/go-sqlite3"
)

func main() {
	db, err := sql.Open("sqlite3", "rms.db")
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()

	var value string
	err = db.QueryRow("SELECT value FROM settings WHERE key = 'rms_pos_data'").Scan(&value)
	if err != nil {
		if err == sql.ErrNoRows {
			fmt.Println("No rms_pos_data found in settings")
			return
		}
		log.Fatal(err)
	}

	err = os.WriteFile("pos_data.json", []byte(value), 0644)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println("Dumped rms_pos_data to pos_data.json")
}
