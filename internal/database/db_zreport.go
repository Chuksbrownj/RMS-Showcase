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

func (db *sqliteDB) SaveZReport(z *models.ZReport) error {
	db.mu.Lock()
	defer db.mu.Unlock()

	paymentBreakdownJSON, _ := json.Marshal(z.PaymentBreakdown)
	denominationsJSON, _ := json.Marshal(z.Denominations)

	// Check if this specific report ID already exists in zreports
	var existingNum int
	err := db.db.QueryRow("SELECT report_number FROM zreports WHERE id = ?", z.ID).Scan(&existingNum)
	if err == nil && existingNum > 0 {
		// Existing report being updated or re-synced — preserve its assigned number
		z.ReportNumber = existingNum
	} else {
		// New report: ensure strictly unique, monotonically increasing report number
		var maxNum sql.NullInt64
		_ = db.db.QueryRow("SELECT MAX(report_number) FROM zreports").Scan(&maxNum)
		highest := 100
		if maxNum.Valid && maxNum.Int64 > 100 {
			highest = int(maxNum.Int64)
		}
		if z.ReportNumber <= highest {
			z.ReportNumber = highest + 1
		}
	}

	query := `INSERT OR REPLACE INTO zreports (
		id, report_number, type, title, opened_at, closed_at,
		cashier_id, cashier_name, manager_id, manager_name,
		opening_float, gross_sales, discount_total, net_sales,
		tax_total, grand_total, payment_breakdown_json, order_count,
		net_movements, total_tips, cash_tip_total, card_tip_total,
		expected_cash, actual_cash, variance, variance_status,
		denominations_json, note, workspace_id
	) VALUES (
		?, ?, ?, ?, ?, ?,
		?, ?, ?, ?,
		?, ?, ?, ?,
		?, ?, ?, ?,
		?, ?, ?, ?,
		?, ?, ?, ?,
		?, ?, ?
	)`

	_, err = db.db.Exec(query,
		z.ID, z.ReportNumber, z.Type, z.Title, z.OpenedAt, z.ClosedAt,
		z.CashierID, z.CashierName, z.ManagerID, z.ManagerName,
		z.OpeningFloat, z.GrossSales, z.DiscountTotal, z.NetSales,
		z.TaxTotal, z.GrandTotal, string(paymentBreakdownJSON), z.OrderCount,
		z.NetMovements, z.TotalTips, z.CashTipTotal, z.CardTipTotal,
		z.ExpectedCash, z.ActualCash, z.Variance, z.VarianceStatus,
		string(denominationsJSON), z.Note, z.WorkspaceID,
	)
	if err != nil {
		return err
	}

	// When Z-Report is successfully saved, mark register shift as CLOSED and clear opening float
	if z.WorkspaceID != "" {
		wsKey := strings.ToUpper(strings.TrimSpace(z.WorkspaceID))
		closedState := &models.RegisterShiftState{
			WorkspaceID:      wsKey,
			ShiftID:          "",
			OpenedAt:         "",
			OpeningFloat:     0,
			FloatSetManually: false,
			Status:           "CLOSED",
		}
		_ = db.SaveRegisterShiftState(closedState)
	}

	return nil
}

// ResequenceDuplicateZReports fixes historical duplicates by assigning clean sequential numbers ordered by closed_at ASC.
func (db *sqliteDB) ResequenceDuplicateZReports() error {
	db.mu.Lock()
	defer db.mu.Unlock()

	var dupCount int
	err := db.db.QueryRow(`SELECT COUNT(*) FROM (SELECT report_number FROM zreports GROUP BY report_number HAVING COUNT(*) > 1)`).Scan(&dupCount)
	if err != nil || dupCount == 0 {
		return nil
	}

	rows, err := db.db.Query("SELECT id FROM zreports ORDER BY closed_at ASC, id ASC")
	if err != nil {
		return err
	}
	defer rows.Close()

	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil {
			ids = append(ids, id)
		}
	}

	nextNum := 101
	for _, id := range ids {
		_, _ = db.db.Exec("UPDATE zreports SET report_number = ? WHERE id = ?", nextNum, id)
		nextNum++
	}
	return nil
}

func (db *sqliteDB) ListZReports(workspaceID string) ([]models.ZReport, error) {
	query := `SELECT 
		id, report_number, type, title, opened_at, closed_at,
		cashier_id, cashier_name, manager_id, manager_name,
		opening_float, gross_sales, discount_total, net_sales,
		tax_total, grand_total, payment_breakdown_json, order_count,
		net_movements, total_tips, cash_tip_total, card_tip_total,
		expected_cash, actual_cash, variance, variance_status,
		denominations_json, note, workspace_id
	FROM zreports`

	var args []interface{}
	if workspaceID != "ALL" && workspaceID != "" {
		query += ` WHERE workspace_id = ?`
		args = append(args, workspaceID)
	}
	
	query += ` ORDER BY report_number DESC`

	rows, err := db.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var reports []models.ZReport
	for rows.Next() {
		var z models.ZReport
		var paymentBreakdownJSON, denominationsJSON string

		err := rows.Scan(
			&z.ID, &z.ReportNumber, &z.Type, &z.Title, &z.OpenedAt, &z.ClosedAt,
			&z.CashierID, &z.CashierName, &z.ManagerID, &z.ManagerName,
			&z.OpeningFloat, &z.GrossSales, &z.DiscountTotal, &z.NetSales,
			&z.TaxTotal, &z.GrandTotal, &paymentBreakdownJSON, &z.OrderCount,
			&z.NetMovements, &z.TotalTips, &z.CashTipTotal, &z.CardTipTotal,
			&z.ExpectedCash, &z.ActualCash, &z.Variance, &z.VarianceStatus,
			&denominationsJSON, &z.Note, &z.WorkspaceID,
		)
		if err != nil {
			return nil, err
		}

		json.Unmarshal([]byte(paymentBreakdownJSON), &z.PaymentBreakdown)
		json.Unmarshal([]byte(denominationsJSON), &z.Denominations)

		reports = append(reports, z)
	}

	return reports, nil
}

// CanCashManagerClockOut checks if a cash manager is allowed to clock out.
// They are blocked if they are the *last* cash manager clocked in for their workspace
// AND there have been transactions since the last Z-Report.
func (db *sqliteDB) CanCashManagerClockOut(staffID string) error {
	var isCashManager int
	var workspaceID string
	err := db.db.QueryRow(`SELECT is_cash_manager, workspace_id FROM staff WHERE id = ?`, staffID).Scan(&isCashManager, &workspaceID)
	if err != nil {
		return err
	}
	if isCashManager == 0 {
		return nil // Not a cash manager, allowed
	}

	var otherManagers int
	err = db.db.QueryRow(`
		SELECT COUNT(*) 
		FROM shifts s 
		JOIN staff st ON s.staff_id = st.id 
		WHERE st.workspace_id = ? 
		  AND st.is_cash_manager = 1 
		  AND s.status = 'OPEN' 
		  AND s.staff_id != ?
	`, workspaceID, staffID).Scan(&otherManagers)
	if err != nil {
		return err
	}
	if otherManagers > 0 {
		return nil // Another manager is still here, they take the baton
	}

	// We are the LAST cash manager. Check if a Z-report is needed.
	var lastZReportTime string
	err = db.db.QueryRow(`SELECT COALESCE(MAX(closed_at), '') FROM zreports WHERE workspace_id = ?`, workspaceID).Scan(&lastZReportTime)
	if err != nil {
		return err
	}

	var txCount int
	if lastZReportTime == "" {
		err = db.db.QueryRow(`
			SELECT COUNT(*) FROM transactions
			WHERE workspace_id = ?
			  AND status != 'REFUNDED'
			  AND id NOT LIKE 'tx_ai_%'
			  AND COALESCE(payment_method, '') != 'WhatsApp Transfer'
			  AND UPPER(COALESCE(workspace_id, '')) != 'WHATSAPP'
		`, workspaceID).Scan(&txCount)
	} else {
		t, parseErr := time.Parse(time.RFC3339, lastZReportTime)
		if parseErr == nil {
			lastZReportMs := t.UnixMilli()
			err = db.db.QueryRow(`
				SELECT COUNT(*) FROM transactions
				WHERE workspace_id = ?
				  AND timestamp > ?
				  AND status != 'REFUNDED'
				  AND id NOT LIKE 'tx_ai_%'
				  AND COALESCE(payment_method, '') != 'WhatsApp Transfer'
				  AND UPPER(COALESCE(workspace_id, '')) != 'WHATSAPP'
			`, workspaceID, lastZReportMs).Scan(&txCount)
		} else {
			// fallback if time parsing fails
			txCount = 1
		}
	}
	if err != nil {
		return err
	}

	if txCount > 0 {
		return errors.New("Z_REPORT_REQUIRED")
	}

	return nil
}

// DeleteZReport deletes a specific Z-Report record from the database.
func (db *sqliteDB) DeleteZReport(id string) error {
	db.mu.Lock()
	defer db.mu.Unlock()

	_, err := db.db.Exec(`DELETE FROM zreports WHERE id = ?`, id)
	return err
}

// SaveRegisterShiftState persists the live financial register shift and opening float for a workspace.
func (db *sqliteDB) SaveRegisterShiftState(state *models.RegisterShiftState) error {
	if state == nil || state.WorkspaceID == "" {
		return errors.New("invalid register shift state: workspace_id required")
	}
	wsKey := strings.ToUpper(strings.TrimSpace(state.WorkspaceID))
	key := fmt.Sprintf("register_shift_state_%s", wsKey)
	bytes, err := json.Marshal(state)
	if err != nil {
		return err
	}
	_, err = db.db.Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`, key, string(bytes))
	return err
}

// GetRegisterShiftState retrieves the live financial register shift and opening float for a workspace.
func (db *sqliteDB) GetRegisterShiftState(workspaceID string) (*models.RegisterShiftState, error) {
	wsKey := strings.ToUpper(strings.TrimSpace(workspaceID))
	if wsKey == "" {
		wsKey = "RESTAURANT"
	}
	key := fmt.Sprintf("register_shift_state_%s", wsKey)
	var val string
	err := db.db.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&val)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return &models.RegisterShiftState{
				WorkspaceID:      wsKey,
				Status:           "CLOSED",
				FloatSetManually: false,
				OpeningFloat:     0,
			}, nil
		}
		return nil, err
	}

	var state models.RegisterShiftState
	if err := json.Unmarshal([]byte(val), &state); err != nil {
		return &models.RegisterShiftState{
			WorkspaceID:      wsKey,
			Status:           "CLOSED",
			FloatSetManually: false,
			OpeningFloat:     0,
		}, nil
	}
	return &state, nil
}
