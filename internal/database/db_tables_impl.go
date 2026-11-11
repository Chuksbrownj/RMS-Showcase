package database

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

// GetTables returns all table zones and tables scoped by workspace.
func (s *sqliteDB) GetTables(workspaceID string) ([]models.TableZone, []models.Table, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	zones := make([]models.TableZone, 0)
	tables := make([]models.Table, 0)

	var zRows *sql.Rows
	var err error

	if workspaceID == "" || workspaceID == "GLOBAL" {
		zRows, err = s.db.Query(`SELECT id, workspace_id, name, created_at, updated_at FROM table_zones`)
	} else {
		zRows, err = s.db.Query(`SELECT id, workspace_id, name, created_at, updated_at FROM table_zones WHERE workspace_id = ?`, workspaceID)
	}
	if err != nil {
		return nil, nil, err
	}
	defer zRows.Close()

	for zRows.Next() {
		var z models.TableZone
		if err := zRows.Scan(&z.ID, &z.WorkspaceID, &z.Name, &z.CreatedAt, &z.UpdatedAt); err != nil {
			return nil, nil, err
		}
		zones = append(zones, z)
	}

	var tRows *sql.Rows
	if workspaceID == "" || workspaceID == "GLOBAL" {
		tRows, err = s.db.Query(`SELECT id, workspace_id, zone_id, name, table_number, capacity, status, shape, x, y, width, height, rotation, enabled, created_at, updated_at FROM tables`)
	} else {
		tRows, err = s.db.Query(`SELECT id, workspace_id, zone_id, name, table_number, capacity, status, shape, x, y, width, height, rotation, enabled, created_at, updated_at FROM tables WHERE workspace_id = ?`, workspaceID)
	}
	if err != nil {
		return nil, nil, err
	}
	defer tRows.Close()

	for tRows.Next() {
		var t models.Table
		if err := tRows.Scan(&t.ID, &t.WorkspaceID, &t.ZoneID, &t.Name, &t.TableNumber, &t.Capacity, &t.Status, &t.Shape, &t.X, &t.Y, &t.Width, &t.Height, &t.Rotation, &t.Enabled, &t.CreatedAt, &t.UpdatedAt); err != nil {
			return nil, nil, err
		}
		tables = append(tables, t)
	}

	return zones, tables, nil
}

func (s *sqliteDB) GetTable(tableID string) (*models.Table, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var t models.Table
	err := s.db.QueryRow(`SELECT id, workspace_id, zone_id, name, table_number, capacity, status, shape, x, y, width, height, rotation, enabled, created_at, updated_at FROM tables WHERE id = ?`, tableID).
		Scan(&t.ID, &t.WorkspaceID, &t.ZoneID, &t.Name, &t.TableNumber, &t.Capacity, &t.Status, &t.Shape, &t.X, &t.Y, &t.Width, &t.Height, &t.Rotation, &t.Enabled, &t.CreatedAt, &t.UpdatedAt)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, fmt.Errorf("table not found")
		}
		return nil, err
	}
	return &t, nil
}

// UpdateTableStatus performs a direct, unconditional update to a table's status.
// Table status is now a manual staff-controlled state and is never auto-computed.
func (s *sqliteDB) UpdateTableStatus(tableID, status string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	res, err := s.db.Exec(`UPDATE tables SET status = ?, updated_at = ? WHERE id = ?`, status, time.Now().Unix(), tableID)
	if err != nil {
		return err
	}
	rowsAffected, _ := res.RowsAffected()
	if rowsAffected == 0 {
		return fmt.Errorf("table not found")
	}
	return nil
}

// UpdateTableLayout performs a batch update of table geometry and zones
func (s *sqliteDB) UpdateTableLayout(tables []models.Table, zones []models.TableZone, workspaceID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	now := time.Now().Unix()

	// 1. Delete tables not in payload
	keptTableIDs := ""
	for i, t := range tables {
		if i > 0 {
			keptTableIDs += ","
		}
		keptTableIDs += "'" + strings.ReplaceAll(t.ID, "'", "''") + "'"
	}

	if workspaceID != "" && workspaceID != "GLOBAL" {
		if keptTableIDs != "" {
			_, err = tx.Exec(fmt.Sprintf(`DELETE FROM tables WHERE workspace_id = ? AND id NOT IN (%s)`, keptTableIDs), workspaceID)
		} else {
			_, err = tx.Exec(`DELETE FROM tables WHERE workspace_id = ?`, workspaceID)
		}
	} else {
		// Global mode: delete from all workspaces
		if keptTableIDs != "" {
			_, err = tx.Exec(fmt.Sprintf(`DELETE FROM tables WHERE id NOT IN (%s)`, keptTableIDs))
		} else {
			_, err = tx.Exec(`DELETE FROM tables`)
		}
	}
	if err != nil {
		tx.Rollback()
		return err
	}

	// 2. Upsert zones
	zoneWorkspaces := make(map[string]string)
	for _, z := range zones {
		wid := z.WorkspaceID
		if wid == "" {
			if workspaceID != "" && workspaceID != "GLOBAL" {
				wid = workspaceID
			} else {
				wid = "RESTAURANT" // default fallback
			}
		}
		zoneWorkspaces[z.ID] = wid
		_, err := tx.Exec(`INSERT OR REPLACE INTO table_zones (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
			z.ID, wid, z.Name, now, now)
		if err != nil {
			tx.Rollback()
			return err
		}
	}

	// 3. Validation enforcement
	for i, t := range tables {
		if t.ZoneID == "" || t.ZoneID == "null" {
			tx.Rollback()
			return fmt.Errorf("table %s requires a valid zone_id", t.ID)
		}
		tWsID := workspaceID
		if t.WorkspaceID != "" {
			tWsID = t.WorkspaceID
		}
		// check if zone is in payload
		zWsID, ok := zoneWorkspaces[t.ZoneID]
		if !ok {
			// check db
			err := tx.QueryRow(`SELECT workspace_id FROM table_zones WHERE id = ?`, t.ZoneID).Scan(&zWsID)
			if err != nil {
				tx.Rollback()
				return fmt.Errorf("table %s references nonexistent zone %s", t.ID, t.ZoneID)
			}
		}
		if zWsID != tWsID {
			// Auto-correct table workspace to match its zone
			tables[i].WorkspaceID = zWsID
		}
	}

	// 4. Upsert tables
	for _, t := range tables {
		tWsID := workspaceID
		if t.WorkspaceID != "" {
			tWsID = t.WorkspaceID
		}
		enabledInt := 0
		if t.Enabled {
			enabledInt = 1
		}
		_, err := tx.Exec(`INSERT OR REPLACE INTO tables (id, workspace_id, zone_id, name, table_number, capacity, status, shape, x, y, width, height, rotation, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			t.ID, tWsID, t.ZoneID, t.Name, t.TableNumber, t.Capacity, t.Status, t.Shape, t.X, t.Y, t.Width, t.Height, t.Rotation, enabledInt, now, now)
		if err != nil {
			tx.Rollback()
			return err
		}
	}

	// 5. Delete zones not in payload
	keptZoneIDs := ""
	for i, z := range zones {
		if i > 0 {
			keptZoneIDs += ","
		}
		keptZoneIDs += "'" + strings.ReplaceAll(z.ID, "'", "''") + "'"
	}

	if workspaceID != "" && workspaceID != "GLOBAL" {
		if keptZoneIDs != "" {
			_, err = tx.Exec(fmt.Sprintf(`DELETE FROM table_zones WHERE workspace_id = ? AND id NOT IN (%s)`, keptZoneIDs), workspaceID)
		} else {
			_, err = tx.Exec(`DELETE FROM table_zones WHERE workspace_id = ?`, workspaceID)
		}
	} else {
		// Global mode: delete from all workspaces
		if keptZoneIDs != "" {
			_, err = tx.Exec(fmt.Sprintf(`DELETE FROM table_zones WHERE id NOT IN (%s)`, keptZoneIDs))
		} else {
			_, err = tx.Exec(`DELETE FROM table_zones`)
		}
	}
	if err != nil {
		tx.Rollback()
		return err
	}

	return tx.Commit()
}

// GetActiveOrders fetches pending orders.
func (s *sqliteDB) GetActiveOrders(tableID, orderType, workspaceID string) ([]models.MasterOrder, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	query := `SELECT o.order_id, o.order_number, o.order_type, o.workspace_id, o.source, o.table_id,
			  CASE WHEN o.table_label != '' THEN o.table_label
				   WHEN t.table_number > 0 THEN printf('Table %02d', t.table_number)
				   ELSE o.table_label END AS table_label,
			  o.guests, o.waiter_name, o.items_json, o.sub_tickets_json, IFNULL(o.extra_charges_json, '[]'), IFNULL(o.extra_charges_total, 0.0), o.subtotal, o.tax, o.total, o.status,
			  CASE WHEN EXISTS (SELECT 1 FROM transactions tx WHERE tx.order_id = o.order_id AND UPPER(COALESCE(tx.status, 'PAID')) != 'REFUNDED') THEN 1 ELSE 0 END AS is_paid,
			  o.server_notes, o.created_at
			  FROM orders o
			  LEFT JOIN tables t ON t.id = o.table_id
			  WHERE o.status IN ('PENDING', 'PROCESSING')`

	args := []interface{}{}

	if workspaceID != "" && workspaceID != "GLOBAL" && workspaceID != "ALL" {
		query += ` AND o.workspace_id = ?`
		args = append(args, workspaceID)
	} else {
		query += ` AND o.workspace_id IS NOT NULL AND UPPER(o.workspace_id) NOT IN ('', 'ALL', 'GLOBAL')`
	}

	if tableID != "" {
		query += ` AND o.table_id = ?`
		args = append(args, tableID)
	}
	if orderType != "" {
		query += ` AND o.order_type = ?`
		args = append(args, orderType)
	}

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var orders []models.MasterOrder
	for rows.Next() {
		var o models.MasterOrder
		var itemsJSON, subTicketsJSON, extraChargesJSON string
		var isPaidInt int
		err := rows.Scan(
			&o.OrderID,
			&o.OrderNumber,
			&o.OrderType,
			&o.WorkspaceID,
			&o.Source,
			&o.TableID,
			&o.TableLabel,
			&o.Guests,
			&o.WaiterName,
			&itemsJSON,
			&subTicketsJSON,
			&extraChargesJSON,
			&o.ExtraChargesTotal,
			&o.Subtotal,
			&o.Tax,
			&o.Total,
			&o.Status,
			&isPaidInt,
			&o.ServerNotes,
			&o.CreatedAt,
		)
		if err != nil {
			return nil, err
		}
		o.IsPaid = isPaidInt == 1
		_ = json.Unmarshal([]byte(itemsJSON), &o.Items)
		_ = json.Unmarshal([]byte(subTicketsJSON), &o.SubTickets)
		_ = json.Unmarshal([]byte(extraChargesJSON), &o.ExtraCharges)
		orders = append(orders, o)
	}

	return orders, nil
}
