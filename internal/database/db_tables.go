package database

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

// setupOrderCentricTables runs once at startup to migrate legacy JSON to SQLite
func setupOrderCentricTables(db *sql.DB) {
	log.Println("[DB] Starting Order-Centric migration from JSON blobs to SQLite...")

	var tableCount int
	db.QueryRow("SELECT COUNT(*) FROM tables").Scan(&tableCount)
	if tableCount > 0 {
		return // Already migrated tables
	}

	// 1. Migrate tables
	var tablesData string
	err := db.QueryRow("SELECT value FROM settings WHERE key = 'rms_tables_data'").Scan(&tablesData)
	if err == nil && tablesData != "" {
		var parsed struct {
			Zones []struct {
				ID          string `json:"id"`
				Name        string `json:"name"`
				WorkspaceID string `json:"workspace_id"`
			} `json:"zones"`
			Tables []struct {
				ID          string `json:"id"`
				TableNumber int    `json:"tableNumber"`
				ZoneID      string `json:"zoneId"`
				Seats       int    `json:"seats"`
				Shape       string `json:"shape"`
				Status      string `json:"status"`
				X           int    `json:"x"`
				Y           int    `json:"y"`
				Width       int    `json:"width"`
				Height      int    `json:"height"`
				WorkspaceID string `json:"workspace_id"`
			} `json:"tables"`
		}
		if err := json.Unmarshal([]byte(tablesData), &parsed); err == nil {
			tx, _ := db.Begin()
			now := time.Now().UnixNano()
			for _, z := range parsed.Zones {
				wsID := z.WorkspaceID
				if wsID == "" {
					wsID = "RESTAURANT" // default fallback
				}
				tx.Exec(`INSERT OR IGNORE INTO table_zones (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
					z.ID, wsID, z.Name, now, now)
			}
			for _, t := range parsed.Tables {
				wsID := t.WorkspaceID
				if wsID == "" {
					wsID = "RESTAURANT"
				}
				name := fmt.Sprintf("Table %d", t.TableNumber)
				tx.Exec(`INSERT OR IGNORE INTO tables (id, workspace_id, zone_id, name, capacity, status, shape, x, y, width, height, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					t.ID, wsID, t.ZoneID, name, t.Seats, t.Status, t.Shape, t.X, t.Y, t.Width, t.Height, 1, now, now)
			}
			tx.Commit()
			log.Printf("[DB] Migrated %d zones and %d tables", len(parsed.Zones), len(parsed.Tables))
		} else {
			log.Printf("[DB] Error parsing rms_tables_data: %v", err)
		}
	} else {
		log.Printf("[DB] Migration skipped: err=%v, tablesData_len=%d", err, len(tablesData))
	}

	// 2. Migrate pos data
	var posData string
	err = db.QueryRow("SELECT value FROM settings WHERE key = 'rms_pos_data'").Scan(&posData)
	if err == nil && posData != "" {
		var parsed struct {
			OpenTabs map[string]struct {
				Table       string      `json:"table"`
				TableName   string      `json:"tableName"`
				Guests      int         `json:"guests"`
				Waiter      string      `json:"waiter"`
				OrderNumber int         `json:"orderNumber"`
				OrderID     string      `json:"orderId"`
				Cart        []cartItem  `json:"cart"`
				WorkspaceID string      `json:"workspaceId"`
			} `json:"openTabs"`
			HeldOrders []struct {
				ID          string      `json:"id"`
				OrderNumber int         `json:"orderNumber"`
				Table       string      `json:"table"`
				Guests      int         `json:"guests"`
				Waiter      string      `json:"waiter"`
				Cart        []cartItem  `json:"cart"`
				WorkspaceID string      `json:"workspaceId"`
			} `json:"heldOrders"`
		}
		if err := json.Unmarshal([]byte(posData), &parsed); err == nil {
			tx, _ := db.Begin()
			now := time.Now()
			migratedTabs := 0
			migratedHeld := 0

			for _, tab := range parsed.OpenTabs {
				if tab.OrderID == "" {
					continue
				}
				itemsJSON, _ := json.Marshal(mapCart(tab.Cart))
				wsID := tab.WorkspaceID
				if wsID == "" {
					wsID = "RESTAURANT"
				}
				
				// check if order exists
				var existingID string
				tx.QueryRow("SELECT order_id FROM orders WHERE order_id = ?", tab.OrderID).Scan(&existingID)
				if existingID == "" {
					_, err := tx.Exec(`INSERT INTO orders (order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, items_json, sub_tickets_json, subtotal, tax, total, status, server_notes, created_at)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, 0, 0, ?, '', ?)`,
						tab.OrderID, tab.OrderNumber, "DINE_IN", wsID, "ON_SITE_POS", tab.Table, tab.TableName, tab.Guests, tab.Waiter, itemsJSON, "PROCESSING", now)
					if err != nil {
						log.Printf("err inserting order %s: %v", tab.OrderID, err)
					} else {
						migratedTabs++
					}
				}
			}

			for _, held := range parsed.HeldOrders {
				if held.ID == "" {
					continue
				}
				itemsJSON, _ := json.Marshal(mapCart(held.Cart))
				wsID := held.WorkspaceID
				if wsID == "" {
					wsID = "RESTAURANT"
				}
				var existingID string
				tx.QueryRow("SELECT order_id FROM orders WHERE order_id = ?", held.ID).Scan(&existingID)
				if existingID == "" {
					_, err := tx.Exec(`INSERT INTO orders (order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, items_json, sub_tickets_json, subtotal, tax, total, status, server_notes, created_at)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, 0, 0, ?, '', ?)`,
						held.ID, held.OrderNumber, "WALK_IN", wsID, "ON_SITE_POS", "", "", held.Guests, held.Waiter, itemsJSON, "PENDING", now)
					if err != nil {
						log.Printf("err inserting held order %s: %v", held.ID, err)
					} else {
						migratedHeld++
					}
				}
			}
			tx.Commit()
			log.Printf("[DB] Migrated %d active DINE_IN tabs and %d WALK_IN held orders", migratedTabs, migratedHeld)
		}
	}
}

type cartItem struct {
	Item     models.OrderItem `json:"item"`
	Qty      int              `json:"qty"`
	Quantity int              `json:"quantity"`
	Note     string           `json:"note"`
}

func mapCart(cart []cartItem) []models.OrderItem {
	items := make([]models.OrderItem, len(cart))
	for i, c := range cart {
		qty := c.Qty
		if c.Quantity > 0 {
			qty = c.Quantity
		}
		items[i] = c.Item
		items[i].Quantity = qty
		items[i].Notes = c.Note
	}
	return items
}
