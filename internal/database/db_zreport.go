package database

import (
	"encoding/json"
	"errors"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

func (db *sqliteDB) SaveZReport(z *models.ZReport) error {
	paymentBreakdownJSON, _ := json.Marshal(z.PaymentBreakdown)
	denominationsJSON, _ := json.Marshal(z.Denominations)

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

	_, err := db.db.Exec(query,
		z.ID, z.ReportNumber, z.Type, z.Title, z.OpenedAt, z.ClosedAt,
		z.CashierID, z.CashierName, z.ManagerID, z.ManagerName,
		z.OpeningFloat, z.GrossSales, z.DiscountTotal, z.NetSales,
		z.TaxTotal, z.GrandTotal, string(paymentBreakdownJSON), z.OrderCount,
		z.NetMovements, z.TotalTips, z.CashTipTotal, z.CardTipTotal,
		z.ExpectedCash, z.ActualCash, z.Variance, z.VarianceStatus,
		string(denominationsJSON), z.Note, z.WorkspaceID,
	)
	return err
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
		err = db.db.QueryRow(`SELECT COUNT(*) FROM transactions WHERE workspace_id = ? AND status != 'REFUNDED'`, workspaceID).Scan(&txCount)
	} else {
		t, err := time.Parse(time.RFC3339, lastZReportTime)
		if err == nil {
			lastZReportMs := t.UnixMilli()
			err = db.db.QueryRow(`SELECT COUNT(*) FROM transactions WHERE workspace_id = ? AND timestamp > ? AND status != 'REFUNDED'`, workspaceID, lastZReportMs).Scan(&txCount)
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
	_, err := db.db.Exec(`DELETE FROM zreports WHERE id = ?`, id)
	return err
}
