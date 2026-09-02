//go:build !rust_bridge

package database

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/officialmsc/rms/internal/models"
	"golang.org/x/crypto/bcrypt"
	_ "modernc.org/sqlite"
)

// ─────────────────────────────────────────────────────────────
//  sqliteDB — pure-Go SQLite implementation of database.DB
// ─────────────────────────────────────────────────────────────

type sqliteDB struct {
	mu sync.Mutex
	db *sql.DB
}

// Open opens (or creates) the SQLite database at path, runs schema
// migrations, and seeds default data on first boot.
// The passphrase argument is accepted for API compatibility with the
// CGO path but is ignored — this driver uses plaintext SQLite.
func Open(path, _ string) (DB, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, fmt.Errorf("database: open sqlite: %w", err)
	}

	// Single-writer mode; WAL for better concurrent reads.
	pragmas := []string{
		"PRAGMA journal_mode=WAL;",
		"PRAGMA foreign_keys=ON;",
		"PRAGMA synchronous=NORMAL;",
	}
	for _, p := range pragmas {
		if _, err := db.Exec(p); err != nil {
			return nil, fmt.Errorf("database: pragma %q: %w", p, err)
		}
	}

	s := &sqliteDB{db: db}
	if err := s.migrate(); err != nil {
		return nil, fmt.Errorf("database: migrate: %w", err)
	}
	if err := s.seed(); err != nil {
		return nil, fmt.Errorf("database: seed: %w", err)
	}

	log.Printf("[DB] opened pure-Go SQLite database at %s", path)
	return s, nil
}

// ─────────────────────────────────────────────────────────────
//  Schema migrations
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) migrate() error {
	schema := `
	CREATE TABLE IF NOT EXISTS staff (
		id                     TEXT PRIMARY KEY,
		name                   TEXT NOT NULL,
		role                   TEXT NOT NULL DEFAULT 'WAITER',
		pin_hash               TEXT NOT NULL,
		email                  TEXT DEFAULT '',
		phone                  TEXT DEFAULT '',
		pay_type               TEXT DEFAULT 'hourly',
		hourly_wage            REAL DEFAULT 0,
		start_date             TEXT DEFAULT '',
		date_of_birth          TEXT DEFAULT '',
		address                TEXT DEFAULT '',
		emergency_contact_name TEXT DEFAULT '',
		emergency_contact_phone TEXT DEFAULT '',
		avatar                 TEXT DEFAULT '',
		status                 TEXT DEFAULT 'active',
		fingerprint_id         INTEGER DEFAULT 0,
		created_at             DATETIME DEFAULT CURRENT_TIMESTAMP
	);

	CREATE TABLE IF NOT EXISTS inventory (
		item_id             TEXT PRIMARY KEY,
		entity_id           TEXT NOT NULL DEFAULT 'RESTAURANT',
		name                TEXT NOT NULL,
		quantity            REAL DEFAULT 0,
		unit                TEXT DEFAULT '',
		low_stock_threshold REAL DEFAULT 0,
		sku                 TEXT DEFAULT '',
		cost_price_cents    INTEGER DEFAULT 0,
		selling_price_cents INTEGER DEFAULT 0,
		image               TEXT DEFAULT '',
		is_raw_ingredient   INTEGER DEFAULT 0,
		recipe_json         TEXT DEFAULT ''
	);

	CREATE TABLE IF NOT EXISTS orders (
		order_id         TEXT PRIMARY KEY,
		source           TEXT DEFAULT 'ON_SITE_POS',
		table_id         TEXT DEFAULT '',
		subtotal         REAL DEFAULT 0,
		tax              REAL DEFAULT 0,
		total            REAL DEFAULT 0,
		status           TEXT DEFAULT 'PENDING',
		items_json       TEXT DEFAULT '[]',
		sub_tickets_json TEXT DEFAULT '[]',
		created_at       DATETIME DEFAULT CURRENT_TIMESTAMP
	);

	CREATE TABLE IF NOT EXISTS settings (
		key   TEXT PRIMARY KEY,
		value TEXT NOT NULL DEFAULT ''
	);

	CREATE TABLE IF NOT EXISTS transactions (
		id TEXT PRIMARY KEY,
		order_id TEXT NOT NULL,
		timestamp INTEGER NOT NULL,
		items_json TEXT NOT NULL,
		subtotal REAL NOT NULL,
		tax REAL NOT NULL,
		total REAL NOT NULL,
		payment_method TEXT NOT NULL,
		order_type TEXT NOT NULL,
		table_name TEXT NOT NULL,
		receipt_printed INTEGER NOT NULL DEFAULT 0,
		waiter TEXT NOT NULL,
		server_staff_id TEXT NOT NULL,
		server_role TEXT NOT NULL,
		status TEXT DEFAULT '',
		refunded_amount REAL DEFAULT 0.0,
		refund_logs TEXT DEFAULT ''
	);
	`
	_, err := s.db.Exec(schema)
	if err != nil {
		return err
	}

	// For existing tables that don't have fingerprint_id or refund columns
	_, _ = s.db.Exec(`ALTER TABLE staff ADD COLUMN fingerprint_id INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN status TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN refunded_amount REAL DEFAULT 0.0`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN refund_logs TEXT DEFAULT ''`)
	return nil
}

// ─────────────────────────────────────────────────────────────
//  Seed default data (runs only when tables are empty)
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) seed() error {
	var count int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM staff`).Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return nil // already seeded
	}

	// Default superadmin — PIN: 0000
	hash, err := bcrypt.GenerateFromPassword([]byte("0000"), bcrypt.DefaultCost)
	if err != nil {
		return fmt.Errorf("seed: hash pin: %w", err)
	}

	_, err = s.db.Exec(`
		INSERT INTO staff (id, name, role, pin_hash, status)
		VALUES (?, ?, ?, ?, ?)`,
		"emp_004", "Superadmin Root", "SUPERADMIN", string(hash), "active",
	)
	if err != nil {
		return fmt.Errorf("seed: insert superadmin: %w", err)
	}

	// Default settings
	defaultSettings := map[string]interface{}{
		"currency_code":   "NGN",
		"currency_symbol": "₦",
		"business_name":   "Midnight Service",
		"tax_rate":        "5",
	}
	for k, v := range defaultSettings {
		val, _ := json.Marshal(v)
		_, err = s.db.Exec(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`, k, string(val))
		if err != nil {
			return fmt.Errorf("seed: settings %q: %w", k, err)
		}
	}

	log.Println("[DB] Seeded default superadmin (emp_004) and settings")
	return nil
}

// ─────────────────────────────────────────────────────────────
//  Close
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) Close() {
	if s.db != nil {
		_ = s.db.Close()
		log.Println("[DB] database closed")
	}
}

// ─────────────────────────────────────────────────────────────
//  Orders
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) PersistOrder(order *models.MasterOrder) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	itemsJSON, err := json.Marshal(order.Items)
	if err != nil {
		return fmt.Errorf("database: marshal items: %w", err)
	}
	subJSON, err := json.Marshal(order.SubTickets)
	if err != nil {
		return fmt.Errorf("database: marshal subtickets: %w", err)
	}

	_, err = s.db.Exec(`
		INSERT OR REPLACE INTO orders
			(order_id, source, table_id, subtotal, tax, total, status, items_json, sub_tickets_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		order.OrderID, string(order.Source), order.TableID,
		order.Subtotal, order.Tax, order.Total, string(order.Status),
		string(itemsJSON), string(subJSON),
		order.CreatedAt.UTC().Format(time.RFC3339),
	)
	return err
}

func (s *sqliteDB) ListOrders() ([]models.MasterOrder, error) {
	rows, err := s.db.Query(`
		SELECT order_id, source, table_id, subtotal, tax, total, status, items_json, sub_tickets_json, created_at
		FROM orders ORDER BY created_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var orders []models.MasterOrder
	for rows.Next() {
		var o models.MasterOrder
		var src, tableID, status, itemsJSON, subJSON, createdAt string
		if err := rows.Scan(&o.OrderID, &src, &tableID, &o.Subtotal, &o.Tax, &o.Total,
			&status, &itemsJSON, &subJSON, &createdAt); err != nil {
			return nil, err
		}
		o.Source = models.OrderSource(src)
		o.TableID = tableID
		o.Status = models.OrderStatus(status)
		_ = json.Unmarshal([]byte(itemsJSON), &o.Items)
		_ = json.Unmarshal([]byte(subJSON), &o.SubTickets)
		o.CreatedAt, _ = time.Parse(time.RFC3339, createdAt)
		orders = append(orders, o)
	}
	return orders, rows.Err()
}

func (s *sqliteDB) UpdateSubTicketStatus(orderID, subTicketID, status string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	var subJSON string
	err := s.db.QueryRow(`SELECT sub_tickets_json FROM orders WHERE order_id=?`, orderID).Scan(&subJSON)
	if err == sql.ErrNoRows {
		return fmt.Errorf("order %s not found", orderID)
	}
	if err != nil {
		return err
	}

	var tickets []models.SubTicket
	if err := json.Unmarshal([]byte(subJSON), &tickets); err != nil {
		return err
	}
	for i, t := range tickets {
		if t.SubTicketID == subTicketID {
			tickets[i].Status = models.SubTicketStatus(status)
		}
	}
	updated, err := json.Marshal(tickets)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`UPDATE orders SET sub_tickets_json=? WHERE order_id=?`, string(updated), orderID)
	return err
}

func (s *sqliteDB) CancelOrder(orderID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	res, err := s.db.Exec(`UPDATE orders SET status=? WHERE order_id=?`, string(models.OrderStatusCancelled), orderID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("order %s not found", orderID)
	}

	// Also mark all sub-tickets as CANCELLED
	var subJSON string
	err = s.db.QueryRow(`SELECT sub_tickets_json FROM orders WHERE order_id=?`, orderID).Scan(&subJSON)
	if err == nil {
		var tickets []models.SubTicket
		if json.Unmarshal([]byte(subJSON), &tickets) == nil {
			for i := range tickets {
				tickets[i].Status = models.SubTicketCancelled
			}
			updated, _ := json.Marshal(tickets)
			_, _ = s.db.Exec(`UPDATE orders SET sub_tickets_json=? WHERE order_id=?`, string(updated), orderID)
		}
	}
	return nil
}

// ─────────────────────────────────────────────────────────────
//  Inventory
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) ListInventory() ([]models.InventoryRecord, error) {
	rows, err := s.db.Query(`
		SELECT item_id, entity_id, name, quantity, unit, low_stock_threshold,
		       sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json
		FROM inventory ORDER BY name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var items []models.InventoryRecord
	for rows.Next() {
		var item models.InventoryRecord
		var isRaw int
		if err := rows.Scan(
			&item.ItemID, &item.EntityID, &item.Name, &item.Quantity, &item.Unit,
			&item.LowStockThreshold, &item.SKU, &item.CostPriceCents,
			&item.SellingPriceCents, &item.Image, &isRaw, &item.RecipeJSON,
		); err != nil {
			return nil, err
		}
		item.IsRawIngredient = isRaw == 1
		items = append(items, item)
	}
	return items, rows.Err()
}

func (s *sqliteDB) UpsertInventory(item models.InventoryRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	isRaw := 0
	if item.IsRawIngredient {
		isRaw = 1
	}
	_, err := s.db.Exec(`
		INSERT OR REPLACE INTO inventory
			(item_id, entity_id, name, quantity, unit, low_stock_threshold,
			 sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		item.ItemID, item.EntityID, item.Name, item.Quantity, item.Unit, item.LowStockThreshold,
		item.SKU, item.CostPriceCents, item.SellingPriceCents, item.Image, isRaw, item.RecipeJSON,
	)
	return err
}

func (s *sqliteDB) DeleteInventory(itemID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`DELETE FROM inventory WHERE item_id=?`, itemID)
	return err
}

func (s *sqliteDB) DeductInventory(itemID string, quantity float64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.Exec(`UPDATE inventory SET quantity = quantity - ? WHERE item_id=?`, quantity, itemID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("inventory item %s not found", itemID)
	}
	return nil
}

// ─────────────────────────────────────────────────────────────
//  Settings
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) GetSettings() (map[string]interface{}, error) {
	rows, err := s.db.Query(`SELECT key, value FROM settings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	result := make(map[string]interface{})
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		var parsed interface{}
		if err := json.Unmarshal([]byte(v), &parsed); err != nil {
			// fallback: store as raw string
			result[k] = v
		} else {
			result[k] = parsed
		}
	}
	return result, rows.Err()
}

func (s *sqliteDB) UpdateSettings(settings map[string]interface{}) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint

	for k, v := range settings {
		encoded, err := json.Marshal(v)
		if err != nil {
			return fmt.Errorf("settings: marshal %q: %w", k, err)
		}
		if _, err := tx.Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`, k, string(encoded)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ─────────────────────────────────────────────────────────────
//  Auth
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) AuthenticateByPin(username, pin string) (string, error) {
	var id, pinHash, role string
	err := s.db.QueryRow(
		`SELECT id, pin_hash, role FROM staff WHERE name=? AND status='active'`, username,
	).Scan(&id, &pinHash, &role)
	if err == sql.ErrNoRows {
		return "", fmt.Errorf("authentication failed: user not found")
	}
	if err != nil {
		return "", err
	}

	if err := bcrypt.CompareHashAndPassword([]byte(pinHash), []byte(pin)); err != nil {
		return "", fmt.Errorf("authentication failed: invalid PIN")
	}

	// Return a simple token identifier — the actual JWT is issued by the auth middleware.
	// We return "id:role" so the auth layer can build a proper JWT.
	return id + ":" + role, nil
}

// AuthenticateByFingerprint handles hardware scanner matches
func (s *sqliteDB) AuthenticateByFingerprint(fingerprintID int) (string, error) {
	var id, role string
	err := s.db.QueryRow(
		`SELECT id, role FROM staff WHERE fingerprint_id=? AND status='active'`, fingerprintID,
	).Scan(&id, &role)
	if err == sql.ErrNoRows {
		return "", fmt.Errorf("fingerprint authentication failed: user not found")
	}
	if err != nil {
		return "", err
	}
	return id + ":" + role, nil
}

// ─────────────────────────────────────────────────────────────
//  Staff CRUD
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) ListStaff() ([]models.StaffEmployee, error) {
	rows, err := s.db.Query(`
		SELECT id, name, role, email, phone, pay_type, hourly_wage,
		       start_date, date_of_birth, address,
		       emergency_contact_name, emergency_contact_phone, avatar, status, fingerprint_id
		FROM staff ORDER BY name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var staff []models.StaffEmployee
	for rows.Next() {
		var e models.StaffEmployee
		if err := rows.Scan(
			&e.ID, &e.Name, &e.Role, &e.Email, &e.Phone, &e.PayType, &e.HourlyWage,
			&e.StartDate, &e.DateOfBirth, &e.Address,
			&e.EmergencyContactName, &e.EmergencyContactPhone, &e.Avatar, &e.Status, &e.FingerprintID,
		); err != nil {
			return nil, err
		}
		staff = append(staff, e)
	}
	return staff, rows.Err()
}

func (s *sqliteDB) CreateStaff(payload models.CreateStaffPayload) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	hash, err := bcrypt.GenerateFromPassword([]byte(payload.Pin), bcrypt.DefaultCost)
	if err != nil {
		return "", fmt.Errorf("create staff: hash pin: %w", err)
	}

	id := "emp_" + uuid.New().String()[:8]
	_, err = s.db.Exec(`
		INSERT INTO staff
			(id, name, role, pin_hash, email, phone, pay_type, hourly_wage,
			 start_date, date_of_birth, address,
			 emergency_contact_name, emergency_contact_phone, status, fingerprint_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
		id, payload.Name, payload.Role, string(hash),
		payload.Email, payload.Phone, payload.PayType, payload.HourlyWage,
		payload.StartDate, payload.DateOfBirth, payload.Address,
		payload.EmergencyContactName, payload.EmergencyContactPhone, payload.FingerprintID,
	)
	if err != nil {
		return "", fmt.Errorf("create staff: insert: %w", err)
	}
	return id, nil
}

func (s *sqliteDB) UpdateStaff(userID string, payload models.UpdateStaffPayload) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	// Build dynamic UPDATE only for non-empty fields
	type col struct {
		name string
		val  interface{}
	}
	cols := []col{}
	if payload.Name != "" {
		cols = append(cols, col{"name", payload.Name})
	}
	if payload.Role != "" {
		cols = append(cols, col{"role", payload.Role})
	}
	if payload.Email != "" {
		cols = append(cols, col{"email", payload.Email})
	}
	if payload.Phone != "" {
		cols = append(cols, col{"phone", payload.Phone})
	}
	if payload.PayType != "" {
		cols = append(cols, col{"pay_type", payload.PayType})
	}
	if payload.HourlyWage != 0 {
		cols = append(cols, col{"hourly_wage", payload.HourlyWage})
	}
	if payload.StartDate != "" {
		cols = append(cols, col{"start_date", payload.StartDate})
	}
	if payload.DateOfBirth != "" {
		cols = append(cols, col{"date_of_birth", payload.DateOfBirth})
	}
	if payload.Address != "" {
		cols = append(cols, col{"address", payload.Address})
	}
	if payload.EmergencyContactName != "" {
		cols = append(cols, col{"emergency_contact_name", payload.EmergencyContactName})
	}
	if payload.EmergencyContactPhone != "" {
		cols = append(cols, col{"emergency_contact_phone", payload.EmergencyContactPhone})
	}
	if payload.Status != "" {
		cols = append(cols, col{"status", payload.Status})
	}
	if payload.FingerprintID != nil {
		cols = append(cols, col{"fingerprint_id", *payload.FingerprintID})
	}
	if payload.Pin != "" {
		hash, err := bcrypt.GenerateFromPassword([]byte(payload.Pin), bcrypt.DefaultCost)
		if err != nil {
			return fmt.Errorf("update staff: hash pin: %w", err)
		}
		cols = append(cols, col{"pin_hash", string(hash)})
	}

	if len(cols) == 0 {
		return nil
	}

	query := "UPDATE staff SET "
	args := make([]interface{}, 0, len(cols)+1)
	for i, c := range cols {
		if i > 0 {
			query += ", "
		}
		query += c.name + "=?"
		args = append(args, c.val)
	}
	query += " WHERE id=?"
	args = append(args, userID)

	res, err := s.db.Exec(query, args...)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("staff member %s not found", userID)
	}
	return nil
}

func (s *sqliteDB) DeleteStaff(userID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.Exec(`DELETE FROM staff WHERE id=?`, userID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("staff member %s not found", userID)
	}
	return nil
}

// ─────────────────────────────────────────────────────────────
//  Sync (no-op for pure-Go path — cloud sync not yet implemented)
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) StartSyncWorker(syncURL, syncToken string) error {
	if syncURL == "" {
		log.Println("[DB] SYNC_URL not set — sync worker not started")
		return nil
	}
	log.Println("[DB] Cloud sync not yet implemented in pure-Go path — skipping")
	return nil
}

// Transactions
func (s *sqliteDB) RecordTransaction(tx *models.Transaction) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	itemsJSON, err := json.Marshal(tx.Items)
	if err != nil {
		return err
	}

	receiptPrinted := 0
	if tx.ReceiptPrinted {
		receiptPrinted = 1
	}

	query := `
		INSERT INTO transactions (
			id, order_id, timestamp, items_json, subtotal, tax, total,
			payment_method, order_type, table_name, receipt_printed,
			waiter, server_staff_id, server_role
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`
	_, err = s.db.Exec(query,
		tx.ID, tx.OrderID, tx.Timestamp, string(itemsJSON),
		tx.Subtotal, tx.Tax, tx.Total, tx.PaymentMethod,
		tx.OrderType, tx.Table, receiptPrinted,
		tx.Waiter, tx.ServerStaffID, tx.ServerRole,
	)
	return err
}

func (s *sqliteDB) GetTransactions() ([]models.Transaction, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	query := `SELECT 
		id, order_id, timestamp, items_json, subtotal, tax, total,
		payment_method, order_type, table_name, receipt_printed,
		waiter, server_staff_id, server_role 
	FROM transactions ORDER BY timestamp DESC`
	
	rows, err := s.db.Query(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var txs []models.Transaction
	for rows.Next() {
		var tx models.Transaction
		var itemsJSON string
		var receiptPrinted int

		err := rows.Scan(
			&tx.ID, &tx.OrderID, &tx.Timestamp, &itemsJSON,
			&tx.Subtotal, &tx.Tax, &tx.Total, &tx.PaymentMethod,
			&tx.OrderType, &tx.Table, &receiptPrinted,
			&tx.Waiter, &tx.ServerStaffID, &tx.ServerRole,
		)
		if err != nil {
			return nil, err
		}

		if receiptPrinted == 1 {
			tx.ReceiptPrinted = true
		}

		if err := json.Unmarshal([]byte(itemsJSON), &tx.Items); err != nil {
			// Skip or log
		}

		txs = append(txs, tx)
	}
	return txs, nil
}
