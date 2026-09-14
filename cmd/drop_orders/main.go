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

	_, err = db.Exec("DROP TABLE orders;")
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println("Dropped orders table successfully")
}
