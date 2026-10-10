package database

import (
	"encoding/json"
	"github.com/officialmsc/rms/internal/models"
)

func (db *sqliteDB) SaveZReport(z *models.ZReport) error {
	paymentBreakdownJSON, _ := json.Marshal(z.PaymentBreakdown)
	denominationsJSON, _ := json.Marshal(z.Denominations)

	query := `INSERT INTO zreports (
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
