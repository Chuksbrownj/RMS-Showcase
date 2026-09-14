package main

import (
	"log"
	"os"
	"strings"
)

func main() {
	path := `c:\Users\HP Zbook Studio\Desktop\RMS\RMS\internal\database\db_sqlite.go`
	b, err := os.ReadFile(path)
	if err != nil {
		log.Fatal(err)
	}

	content := string(b)

	// Replace SELECT fields
	selectOld := `SELECT order_id, workspace_id, source, table_id, subtotal, tax, total, status, server_notes, items_json, sub_tickets_json, created_at`
	selectNew := `SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, items_json, sub_tickets_json, created_at`
	content = strings.ReplaceAll(content, selectOld, selectNew)

	// Kitchen distinct select
	kSelectOld := `SELECT DISTINCT o.order_id, o.workspace_id, o.source, o.table_id, o.subtotal, o.tax, o.total, o.status, o.server_notes, o.items_json, o.sub_tickets_json, o.created_at`
	kSelectNew := `SELECT DISTINCT o.order_id, o.order_number, o.order_type, o.workspace_id, o.source, o.table_id, o.table_label, o.guests, o.waiter_name, o.subtotal, o.tax, o.total, o.status, o.server_notes, o.items_json, o.sub_tickets_json, o.created_at`
	content = strings.ReplaceAll(content, kSelectOld, kSelectNew)

	// Replace rows.Scan in ListOrders, ListOrdersByWorkspace, ListOrdersScoped
	scanOldRows := `if err := rows.Scan(&o.OrderID, &wsID, &src, &tableID, &o.Subtotal, &o.Tax, &o.Total,
			&status, &serverNotes, &itemsJSON, &subJSON, &createdAt); err != nil {`
	scanNewRows := `if err := rows.Scan(&o.OrderID, &o.OrderNumber, &o.OrderType, &wsID, &src, &tableID, &o.TableLabel, &o.Guests, &o.WaiterName, &o.Subtotal, &o.Tax, &o.Total,
			&status, &serverNotes, &itemsJSON, &subJSON, &createdAt); err != nil {`
	content = strings.ReplaceAll(content, scanOldRows, scanNewRows)

	// Update GetOrder scan
	scanOldRow := `&o.OrderID, &wsID, &src, &tableID, &o.Subtotal, &o.Tax, &o.Total,
		&status, &serverNotes, &itemsJSON, &subJSON, &createdAt,`
	scanNewRow := `&o.OrderID, &o.OrderNumber, &o.OrderType, &wsID, &src, &tableID, &o.TableLabel, &o.Guests, &o.WaiterName, &o.Subtotal, &o.Tax, &o.Total,
		&status, &serverNotes, &itemsJSON, &subJSON, &createdAt,`
	content = strings.ReplaceAll(content, scanOldRow, scanNewRow)

	err = os.WriteFile(path, []byte(content), 0644)
	if err != nil {
		log.Fatal(err)
	}
	log.Println("Patched successfully")
}
