package main
import (
	"database/sql"
	"fmt"
	_ "modernc.org/sqlite"
)
func main() {
	db, err := sql.Open("sqlite", "./rms_local.db")
	if err != nil { panic(err) }
	var count int
	err = db.QueryRow("SELECT count(*) FROM transactions").Scan(&count)
	if err != nil { panic(err) }
	fmt.Println("Count:", count)
}
