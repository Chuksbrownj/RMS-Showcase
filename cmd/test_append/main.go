package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
)

var token string
var baseURL = "http://localhost:8080/api/v1"

func doReq(method, path string, body interface{}) (*http.Response, error) {
	var bodyReader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		bodyReader = bytes.NewBuffer(b)
	}
	req, _ := http.NewRequest(method, baseURL+path, bodyReader)
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	client := &http.Client{}
	return client.Do(req)
}

func main() {
	// 1. Login
	loginReq := map[string]string{"username": "Test Waiter", "pin": "1234"}
	resp, err := doReq("POST", "/auth/login", loginReq)
	if err != nil || resp.StatusCode != http.StatusOK {
		fmt.Println("Login failed")
		return
	}
	var loginRes struct{ Token string `json:"token"` }
	json.NewDecoder(resp.Body).Decode(&loginRes)
	resp.Body.Close()
	token = loginRes.Token

	// 2. Create DINE_IN order at Table 13
	createReq := map[string]interface{}{
		"idempotency_key": "idemp_test_dine_in_13",
		"order_type":      "DINE_IN",
		"table_id":        "Table 13",
		"source":          "ON_SITE_POS",
		"items": []map[string]interface{}{
			{"item_id": "raw_patty_01", "name": "Prime Beef Patty", "quantity": 1, "price": 10},
		},
	}
	resp, _ = doReq("POST", "/orders", createReq)
	if resp.StatusCode != 200 && resp.StatusCode != 201 {
		fmt.Printf("Create failed: %d\n", resp.StatusCode)
		return
	}
	var created struct{ OrderID string `json:"order_id"` }
	json.NewDecoder(resp.Body).Decode(&created)
	resp.Body.Close()
	orderID := created.OrderID
	fmt.Println("Created Order:", orderID)

	// 3. Append to Order
	appendReq := map[string]interface{}{
		"idempotency_key": "idemp_test_dine_in_13_append",
		"order_type":      "DINE_IN",
		"table_id":        "Table 13",
		"source":          "ON_SITE_POS",
		"items": []map[string]interface{}{
			{"item_id": "raw_bun_01", "name": "Artisan Brioche Buns", "quantity": 1, "price": 5},
		},
	}
	resp, _ = doReq("PUT", "/orders/"+orderID, appendReq)
	if resp.StatusCode != 200 && resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		fmt.Printf("Append failed: %d %s\n", resp.StatusCode, string(b))
		return
	}
	resp.Body.Close()
	fmt.Println("Appended to Order:", orderID)

	// 4. Verify ONE backend order exists for Table 13
	resp, _ = doReq("GET", "/orders", nil)
	var ordersRes struct {
		Orders []struct {
			OrderID string `json:"order_id"`
			TableID string `json:"table_id"`
			Status  string `json:"status"`
			Items   []struct {
				ItemID string `json:"item_id"`
			} `json:"items"`
		} `json:"orders"`
	}
	json.NewDecoder(resp.Body).Decode(&ordersRes)
	resp.Body.Close()

	table12Orders := 0
	var foundItems []string
	for _, o := range ordersRes.Orders {
		if o.TableID == "Table 13" && o.Status != "PAID" && o.Status != "CANCELLED" {
			table12Orders++
			for _, i := range o.Items {
				foundItems = append(foundItems, i.ItemID)
			}
		}
	}
	fmt.Printf("Table 12 Active Orders: %d\n", table12Orders)
	fmt.Printf("Items in order: %v\n", foundItems)
}
