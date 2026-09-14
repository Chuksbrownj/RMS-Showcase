package main

import (
	"bytes"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"

	_ "modernc.org/sqlite"
)

var token string

func login() {
	reqBody := `{"username":"Superadmin Root","pin":"0000"}` // Using seed data employee
	resp, err := http.Post("http://127.0.0.1:8080/api/v1/auth/login", "application/json", strings.NewReader(reqBody))
	if err != nil {
		panic(err)
	}
	defer resp.Body.Close()
	
	var data map[string]interface{}
	json.NewDecoder(resp.Body).Decode(&data)
	token = data["token"].(string)
	fmt.Println("[✔] Logged in successfully")
}

func query(method, path string, body interface{}) (string, error) {
	var bodyReader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		bodyReader = bytes.NewReader(b)
	}

	req, _ := http.NewRequest(method, "http://127.0.0.1:8080"+path, bodyReader)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	respBody, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return "", fmt.Errorf("HTTP %d: %s", resp.StatusCode, string(respBody))
	}

	return string(respBody), nil
}

func genID() string {
	b := make([]byte, 4)
	rand.Read(b)
	return fmt.Sprintf("%X", b)
}

func testMigration(db *sql.DB) {
	var tableCount, zoneCount, orderCount int
	db.QueryRow("SELECT COUNT(*) FROM tables").Scan(&tableCount)
	db.QueryRow("SELECT COUNT(*) FROM table_zones").Scan(&zoneCount)
	db.QueryRow("SELECT COUNT(*) FROM orders").Scan(&orderCount)
	fmt.Printf("Tables: %d, Zones: %d, Orders: %d\n\n", tableCount, zoneCount, orderCount)
}

func testDineInE2E(db *sql.DB) string {
	orderID := "TEST-1000"
	// 1. Mark table as AVAILABLE
	query("PATCH", "/api/v1/tables/tbl_09", map[string]interface{}{"status": "AVAILABLE"})

	fmt.Println("Creating DINE_IN Order TEST-1000...")
	respBody, err := query("POST", "/api/v1/orders", map[string]interface{}{
		"order_id":     orderID,
		"order_type":   "DINE_IN",
		"source":       "ON_SITE_POS",
		"workspace_id": "RESTAURANT",
		"table_id":     "tbl_09",
		"table_label":  "Table 9",
		"waiter_name":  "Test Waiter",
		"guests":       2,
		"items": []map[string]interface{}{
			{"item_id": "item_burger_01", "quantity": 1, "name": "Burger"},
		},
	})
	
	if err != nil {
		fmt.Printf("Error: %v\n", err)
		return ""
	}

	var data map[string]interface{}
	json.Unmarshal([]byte(respBody), &data)
	if data["order_id"] != nil {
		orderID = data["order_id"].(string)
	}
	fmt.Println("Order created:", orderID)

	// Verify table status is OCCUPIED
	var status string
	db.QueryRow("SELECT status FROM tables WHERE id = 'tbl_09'").Scan(&status)
	fmt.Printf("Table Status (should be OCCUPIED): %s\n", status)

	// Test Append
	fmt.Println("Appending to Order...")
	_, err = query("POST", "/api/v1/orders/"+orderID+"/append", map[string]interface{}{
		"items": []map[string]interface{}{
			{"item_id": "soft_drink_01", "quantity": 2, "name": "Coke"},
		},
	})
	if err != nil {
		fmt.Printf("Error: %v\n", err)
	}

	// Verify DB state
	var itemsJSON string
	db.QueryRow("SELECT items_json FROM orders WHERE order_id = ?", orderID).Scan(&itemsJSON)
	fmt.Printf("Order items_json length: %d\n", len(itemsJSON))

	var normalizedCount int
	db.QueryRow("SELECT COUNT(*) FROM order_items WHERE order_id = ?", orderID).Scan(&normalizedCount)
	fmt.Printf("Order items count in normalized table: %d\n", normalizedCount)

	// Test Cancel
	fmt.Println("Cancelling order to free table...")
	_, err = query("PUT", "/api/v1/orders/"+orderID+"/cancel", nil)
	if err != nil {
		fmt.Printf("Cancel Error: %v\n", err)
	}

	db.QueryRow("SELECT status FROM tables WHERE id = 'tbl_09'").Scan(&status)
	fmt.Printf("Table Status post-cancel (should be AVAILABLE): %s\n\n", status)
	
	return orderID
}

func testConcurrency(db *sql.DB) {
	var wg sync.WaitGroup
	wg.Add(2)

	// Free table first
	query("PATCH", "/api/v1/tables/tbl_01", map[string]interface{}{"status": "AVAILABLE"})

	var err1, err2 error
	go func() {
		defer wg.Done()
		_, err1 = query("POST", "/api/v1/orders", map[string]interface{}{
			"order_id":     genID(),
			"order_type":   "DINE_IN",
			"table_id":     "tbl_01",
			"workspace_id": "RESTAURANT",
			"source":       "ON_SITE_POS",
			"items": []map[string]interface{}{
				{"item_id": "item_burger_01", "quantity": 1, "name": "Burger"},
			},
		})
	}()
	go func() {
		defer wg.Done()
		_, err2 = query("POST", "/api/v1/orders", map[string]interface{}{
			"order_id":     genID(),
			"order_type":   "DINE_IN",
			"table_id":     "tbl_01",
			"workspace_id": "RESTAURANT",
			"source":       "ON_SITE_POS",
			"items": []map[string]interface{}{
				{"item_id": "item_burger_01", "quantity": 1, "name": "Burger"},
			},
		})
	}()
	wg.Wait()

	fmt.Printf("Req 1 Result: %v\n", err1)
	fmt.Printf("Req 2 Result: %v\n\n", err2)
}

func testWalkIn() {
	fmt.Println("Creating WALK_IN Order...")
	_, err := query("POST", "/api/v1/orders", map[string]interface{}{
		"order_id":     "TEST-WALK-100",
		"order_type":   "WALK_IN",
		"table_id":     "tbl_01", // Should be rejected
		"workspace_id": "RESTAURANT",
		"source":       "ON_SITE_POS",
	})
	
	if err != nil {
		fmt.Printf("Error: %v\n\n", err)
	}
}

func main() {
	fmt.Println("--- STARTING E2E VERIFICATION ---")
	db, err := sql.Open("sqlite", "./rms_local.db")
	if err != nil {
		panic(err)
	}
	defer db.Close()

	login()

	fmt.Println("--- POINT 1: MIGRATION & ROW COUNTS ---")
	testMigration(db)

	fmt.Println("--- POINT 12: DINE-IN E2E TEST ---")
	testDineInE2E(db)

	fmt.Println("--- POINT 4: CONCURRENCY ---")
	testConcurrency(db)

	fmt.Println("--- POINT 7: WALK-IN REGRESSION ---")
	testWalkIn()

	fmt.Println("--- ALL TESTS COMPLETED ---")
}
