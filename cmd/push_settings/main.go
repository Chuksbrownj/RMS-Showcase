package main

import (
	"database/sql"
	"encoding/json"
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

	settings := map[string]interface{}{
		"business_name":   "UJ Kitchen & Bar",
		"currency_symbol": "₦",
		"currency_code":   "NGN",
		"tax_rate":        "5",
		"phone":           "+1 555-0100",
		"email":           "info@UJKitchenAndBar.com",
		"address":         "123 Main St, New York, NY 10001",
	}

	for k, v := range settings {
		val, _ := json.Marshal(v)
		_, err = db.Exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", k, string(val))
		if err != nil {
			log.Printf("Failed to update %s: %v", k, err)
		} else {
			fmt.Printf("Set %s = %v\n", k, v)
		}
	}
	fmt.Println("Done. All tablets will now load UJ Kitchen & Bar with ₦ Naira on next login.")
}
