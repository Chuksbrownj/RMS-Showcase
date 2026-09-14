package main
import (
	"database/sql"
	"fmt"
	_ "modernc.org/sqlite"
)
func main() {
	db, err := sql.Open("sqlite", "./rms_local.db")
	if err != nil { panic(err) }
	
	query := "SELECT id, server_staff_id, server_role FROM transactions ORDER BY timestamp DESC LIMIT 1"
	rows, err := db.Query(query)
	if err != nil { panic(err) }
	
	for rows.Next() {
		var id string
		var staffId string
		var role string
		err := rows.Scan(&id, &staffId, &role)
		if err != nil {
			fmt.Println("Scan error:", err)
			return
		}
		fmt.Println("Staff ID:", staffId)
	}
}
