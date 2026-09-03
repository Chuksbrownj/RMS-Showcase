package main
import (
	"database/sql"
	"fmt"
	"encoding/json"
	_ "modernc.org/sqlite"
)
func main() {
	db, err := sql.Open("sqlite", "./rms_local.db")
	if err != nil { panic(err) }
	
	query := "SELECT id, total FROM transactions ORDER BY timestamp DESC LIMIT 5"
	rows, err := db.Query(query)
	if err != nil { panic(err) }
	
	type Tx struct {
		ID string
		Total float64
	}
	var txs []Tx
	for rows.Next() {
		var t Tx
		if err := rows.Scan(&t.ID, &t.Total); err != nil {
			fmt.Println("Scan error:", err)
			return
		}
		txs = append(txs, t)
	}
	
	b, _ := json.Marshal(txs)
	fmt.Println(string(b))
}
