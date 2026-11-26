package cravey

import (
	"database/sql"
	"encoding/json"
	"os"
	"strconv"
	"strings"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

type linkRow struct {
	CraveyOrderID    string
	RMSOrderID       string
	UserID           string
	WorkspaceID      string
	Fulfillment      string
	TableLabel       string
	Address          string
	CustomerName     string
	CustomerHandle   string
	CustomerEmail    string
	CustomerPhone    string
	Note             string
	PaymentMethod    string
	PaymentStatus    string
	PaymentReference string
	ReceiptData      string
	ClaimCode        string
	DriverName       string
	DriverPhone      string
	RemoteStatus     string
	EventsJSON       string
	PlacedAt         string
	UpdatedAt        string
	LastSyncError    string
}

func ensureSchema(db database.DB) error {
	if db == nil || db.RawDB() == nil {
		return nil
	}
	_, err := db.RawDB().Exec(`
		CREATE TABLE IF NOT EXISTS cravey_orders (
			cravey_order_id   TEXT PRIMARY KEY,
			rms_order_id      TEXT DEFAULT '',
			user_id           TEXT DEFAULT '',
			workspace_id      TEXT DEFAULT 'RESTAURANT',
			fulfillment       TEXT DEFAULT 'pickup',
			table_label       TEXT DEFAULT '',
			address           TEXT DEFAULT '',
			customer_name     TEXT DEFAULT '',
			customer_handle   TEXT DEFAULT '',
			customer_email    TEXT DEFAULT '',
			customer_phone    TEXT DEFAULT '',
			note              TEXT DEFAULT '',
			payment_method    TEXT DEFAULT 'bank_transfer',
			payment_status    TEXT DEFAULT 'pending_verification',
			payment_reference TEXT DEFAULT '',
			receipt_data      TEXT DEFAULT '',
			claim_code        TEXT DEFAULT '',
			driver_name       TEXT DEFAULT '',
			driver_phone      TEXT DEFAULT '',
			remote_status     TEXT DEFAULT 'placed',
			events_json       TEXT DEFAULT '[]',
			placed_at         TEXT DEFAULT '',
			updated_at        TEXT DEFAULT '',
			synced_at         INTEGER NOT NULL DEFAULT 0,
			last_sync_error   TEXT DEFAULT ''
		);
		CREATE INDEX IF NOT EXISTS idx_cravey_orders_rms ON cravey_orders(rms_order_id);
		CREATE INDEX IF NOT EXISTS idx_cravey_orders_status ON cravey_orders(remote_status);
	`)
	return err
}

func settingString(settings map[string]interface{}, key string) string {
	if settings == nil {
		return ""
	}
	v, ok := settings[key]
	if !ok || v == nil {
		return ""
	}
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case int:
		return strconv.Itoa(x)
	default:
		return ""
	}
}

func loadConfigFromDB(db database.DB) Config {
	cfg := Config{
		Enabled:      true,
		APIURL:       DefaultAPIURL,
		APIKey:       DefaultAPIKey,
		RestaurantID: DefaultRestaurantID,
	}
	if v := strings.TrimSpace(os.Getenv("CRAVEY_ENABLED")); v != "" {
		cfg.Enabled = strings.EqualFold(v, "true") || v == "1" || strings.EqualFold(v, "yes")
	}
	if v := strings.TrimSpace(os.Getenv("CRAVEY_API_URL")); v != "" {
		cfg.APIURL = strings.TrimRight(v, "/")
	}
	if v := strings.TrimSpace(os.Getenv("CRAVEY_UJ_API_KEY")); v != "" {
		cfg.APIKey = v
	}
	if v := strings.TrimSpace(os.Getenv("CRAVEY_RESTAURANT_ID")); v != "" {
		cfg.RestaurantID = strings.ToLower(v)
	}

	if db == nil {
		return cfg
	}
	settings, err := db.GetSettings()
	if err != nil {
		return cfg
	}
	if v := settingString(settings, "cravey.enabled"); v != "" {
		cfg.Enabled = strings.EqualFold(v, "true") || v == "1"
	}
	if v := settingString(settings, "cravey.api_url"); v != "" {
		cfg.APIURL = strings.TrimRight(v, "/")
	}
	if v := settingString(settings, "cravey.api_key"); v != "" {
		cfg.APIKey = v
	}
	if v := settingString(settings, "cravey.restaurant_id"); v != "" {
		cfg.RestaurantID = strings.ToLower(v)
	}
	if v := settingString(settings, "cravey.ordering_paused"); v != "" {
		cfg.OrderingPaused = strings.EqualFold(v, "true") || v == "1"
	}
	if v := settingString(settings, "cravey.pause_reason"); v != "" {
		cfg.PauseReason = v
	}
	return cfg
}

func saveConfigToDB(db database.DB, cfg Config) error {
	if db == nil {
		return nil
	}
	payload := map[string]interface{}{
		"cravey.enabled":         strconv.FormatBool(cfg.Enabled),
		"cravey.api_url":         strings.TrimRight(strings.TrimSpace(cfg.APIURL), "/"),
		"cravey.api_key":         strings.TrimSpace(cfg.APIKey),
		"cravey.restaurant_id":   strings.ToLower(strings.TrimSpace(cfg.RestaurantID)),
		"cravey.ordering_paused": strconv.FormatBool(cfg.OrderingPaused),
		"cravey.pause_reason":    strings.TrimSpace(cfg.PauseReason),
	}
	return db.UpdateSettings(payload)
}

func getLink(db database.DB, idOrRMSID string) (*linkRow, error) {
	if db == nil || db.RawDB() == nil {
		return nil, sql.ErrNoRows
	}
	row := db.RawDB().QueryRow(`
		SELECT cravey_order_id, rms_order_id, user_id, workspace_id, fulfillment, table_label,
		       address, customer_name, customer_handle, customer_email, customer_phone, note,
		       payment_method, payment_status, payment_reference, receipt_data, claim_code,
		       driver_name, driver_phone, remote_status, events_json, placed_at, updated_at, last_sync_error
		FROM cravey_orders
		WHERE cravey_order_id = ? OR rms_order_id = ?
		LIMIT 1`, idOrRMSID, idOrRMSID)
	var out linkRow
	err := row.Scan(
		&out.CraveyOrderID, &out.RMSOrderID, &out.UserID, &out.WorkspaceID,
		&out.Fulfillment, &out.TableLabel, &out.Address,
		&out.CustomerName, &out.CustomerHandle, &out.CustomerEmail, &out.CustomerPhone,
		&out.Note, &out.PaymentMethod, &out.PaymentStatus, &out.PaymentReference,
		&out.ReceiptData, &out.ClaimCode, &out.DriverName, &out.DriverPhone,
		&out.RemoteStatus, &out.EventsJSON, &out.PlacedAt, &out.UpdatedAt, &out.LastSyncError,
	)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func upsertLink(db database.DB, r *linkRow) error {
	_, err := db.RawDB().Exec(`
		INSERT INTO cravey_orders (
			cravey_order_id, rms_order_id, user_id, workspace_id, fulfillment, table_label,
			address, customer_name, customer_handle, customer_email, customer_phone, note,
			payment_method, payment_status, payment_reference, receipt_data, claim_code,
			driver_name, driver_phone, remote_status, events_json, placed_at, updated_at,
			synced_at, last_sync_error
		) VALUES (
			?, ?, ?, ?, ?, ?,
			?, ?, ?, ?, ?, ?,
			?, ?, ?, ?, ?,
			?, ?, ?, ?, ?, ?,
			unixepoch(), ?
		)
		ON CONFLICT (cravey_order_id) DO UPDATE SET
			rms_order_id      = CASE WHEN excluded.rms_order_id != '' THEN excluded.rms_order_id ELSE cravey_orders.rms_order_id END,
			user_id           = excluded.user_id,
			workspace_id      = excluded.workspace_id,
			fulfillment       = excluded.fulfillment,
			table_label       = excluded.table_label,
			address           = excluded.address,
			customer_name     = excluded.customer_name,
			customer_handle   = excluded.customer_handle,
			customer_email    = excluded.customer_email,
			customer_phone    = CASE WHEN excluded.customer_phone != '' THEN excluded.customer_phone ELSE cravey_orders.customer_phone END,
			note              = CASE WHEN excluded.note != '' THEN excluded.note ELSE cravey_orders.note END,
			payment_method    = excluded.payment_method,
			payment_status    = excluded.payment_status,
			payment_reference = CASE WHEN excluded.payment_reference != '' THEN excluded.payment_reference ELSE cravey_orders.payment_reference END,
			receipt_data      = CASE WHEN excluded.receipt_data != '' THEN excluded.receipt_data ELSE cravey_orders.receipt_data END,
			claim_code        = CASE WHEN excluded.claim_code != '' THEN excluded.claim_code ELSE cravey_orders.claim_code END,
			driver_name       = CASE WHEN excluded.driver_name != '' THEN excluded.driver_name ELSE cravey_orders.driver_name END,
			driver_phone      = CASE WHEN excluded.driver_phone != '' THEN excluded.driver_phone ELSE cravey_orders.driver_phone END,
			remote_status     = excluded.remote_status,
			events_json       = excluded.events_json,
			placed_at         = excluded.placed_at,
			updated_at        = excluded.updated_at,
			synced_at         = unixepoch(),
			last_sync_error   = excluded.last_sync_error
	`,
		r.CraveyOrderID, r.RMSOrderID, r.UserID, r.WorkspaceID, r.Fulfillment, r.TableLabel,
		r.Address, r.CustomerName, r.CustomerHandle, r.CustomerEmail, r.CustomerPhone, r.Note,
		r.PaymentMethod, r.PaymentStatus, r.PaymentReference, r.ReceiptData, r.ClaimCode,
		r.DriverName, r.DriverPhone, r.RemoteStatus, r.EventsJSON, r.PlacedAt, r.UpdatedAt,
		r.LastSyncError,
	)
	return err
}

func buildView(db database.DB, l linkRow) StagedOrderView {
	view := StagedOrderView{
		CraveyOrderID:    l.CraveyOrderID,
		RMSOrderID:       l.RMSOrderID,
		WorkspaceID:      l.WorkspaceID,
		Fulfillment:      l.Fulfillment,
		TableLabel:       l.TableLabel,
		Address:          l.Address,
		CustomerName:     l.CustomerName,
		CustomerHandle:   l.CustomerHandle,
		CustomerEmail:    l.CustomerEmail,
		CustomerPhone:    l.CustomerPhone,
		Note:             l.Note,
		PaymentMethod:    l.PaymentMethod,
		PaymentStatus:    l.PaymentStatus,
		PaymentReference: l.PaymentReference,
		ReceiptData:      l.ReceiptData,
		ClaimCode:        l.ClaimCode,
		DriverName:       l.DriverName,
		DriverPhone:      l.DriverPhone,
		RemoteStatus:     l.RemoteStatus,
		PlacedAt:         l.PlacedAt,
		UpdatedAt:        l.UpdatedAt,
		LastSyncError:    l.LastSyncError,
	}
	_ = json.Unmarshal([]byte(l.EventsJSON), &view.Events)

	if db != nil && l.RMSOrderID != "" {
		if ord, err := db.GetOrder(l.RMSOrderID); err == nil && ord != nil {
			view.OrderNumber = ord.OrderNumber
			view.OrderType = ord.OrderType
			view.RMSStatus = string(ord.Status)
			view.Items = ord.Items
			view.ExtraCharges = ord.ExtraCharges
			view.Subtotal = ord.Subtotal
			view.Tax = ord.Tax
			view.ExtraChargesTotal = ord.ExtraChargesTotal
			view.Total = ord.Total
			if strings.TrimSpace(string(ord.WorkspaceID)) != "" {
				view.WorkspaceID = string(ord.WorkspaceID)
			}
			var paidCnt int
			_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = ? AND UPPER(COALESCE(status, 'PAID')) != 'REFUNDED'`, ord.OrderID).Scan(&paidCnt)
			view.Paid = paidCnt > 0
		}
	}
	if view.Items == nil {
		view.Items = []models.OrderItem{}
	}
	if view.ExtraCharges == nil {
		view.ExtraCharges = []models.ExtraCharge{}
	}
	if view.Events == nil {
		view.Events = []RemoteOrderEvent{}
	}
	return view
}

func listViews(db database.DB, workspaceScope, filter string) ([]StagedOrderView, error) {
	if db == nil || db.RawDB() == nil {
		return []StagedOrderView{}, nil
	}
	rows, err := db.RawDB().Query(`
		SELECT cravey_order_id, rms_order_id, user_id, workspace_id, fulfillment, table_label,
		       address, customer_name, customer_handle, customer_email, customer_phone, note,
		       payment_method, payment_status, payment_reference, receipt_data, claim_code,
		       driver_name, driver_phone, remote_status, events_json, placed_at, updated_at, last_sync_error
		FROM cravey_orders
		WHERE rms_order_id != ''
		ORDER BY synced_at DESC, placed_at DESC
		LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	wsFilter := strings.ToUpper(strings.TrimSpace(workspaceScope))
	if wsFilter == "ALL" {
		wsFilter = ""
	}
	mode := strings.ToLower(strings.TrimSpace(filter))

	out := make([]StagedOrderView, 0, 16)
	for rows.Next() {
		var l linkRow
		if err := rows.Scan(
			&l.CraveyOrderID, &l.RMSOrderID, &l.UserID, &l.WorkspaceID,
			&l.Fulfillment, &l.TableLabel, &l.Address,
			&l.CustomerName, &l.CustomerHandle, &l.CustomerEmail, &l.CustomerPhone,
			&l.Note, &l.PaymentMethod, &l.PaymentStatus, &l.PaymentReference,
			&l.ReceiptData, &l.ClaimCode, &l.DriverName, &l.DriverPhone,
			&l.RemoteStatus, &l.EventsJSON, &l.PlacedAt, &l.UpdatedAt, &l.LastSyncError,
		); err != nil {
			continue
		}
		view := buildView(db, l)
		if wsFilter != "" && !strings.EqualFold(view.WorkspaceID, wsFilter) {
			continue
		}
		if mode == "staged" && view.RMSStatus != string(models.OrderStatusStaged) {
			continue
		}
		if mode == "active" && (view.RMSStatus == string(models.OrderStatusFulfilled) || view.RMSStatus == string(models.OrderStatusCancelled)) {
			continue
		}
		out = append(out, view)
	}
	return out, rows.Err()
}

