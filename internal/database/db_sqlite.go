package database

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"github.com/google/uuid"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/officialmsc/rms/internal/models"
	"golang.org/x/crypto/bcrypt"
	_ "modernc.org/sqlite"
)

// ─────────────────────────────────────────────────────────────
//  sqliteDB — pure-Go SQLite implementation of database.DB
// ─────────────────────────────────────────────────────────────

// pinVerifiedCache remembers (hash,pin) pairs that already passed bcrypt so
// repeat logins skip the expensive compare. Memory-only; keyed by a SHA-256 of
// the pair, so a changed PIN (new hash) never matches a stale entry.
var pinVerifiedCache sync.Map

type sqliteDB struct {
	mu             sync.Mutex
	db             *sql.DB
	syncURL        string
	syncToken      string
	syncDone       chan struct{}
	syncWake       chan struct{}
	syncMu         sync.Mutex // serialises cloud pull/push cycles
	syncPaused     int32      // 1 = paused (atomic)
	syncEnabled    int32      // 1 = enabled, 0 = disabled (atomic)
	encryptCleanup func()     // re-encrypts the DB file on close
}

// Open opens (or creates) the SQLite database at path, runs schema
// migrations, and seeds default data on first boot.
// When passphrase is non-empty the database file is encrypted at rest
// using AES-256-GCM (replacing the former Rust SQLCipher path).
func Open(path, passphrase string) (DB, error) {
	openPath, cleanupFn, err := prepareDatabase(path, passphrase)
	if err != nil {
		return nil, fmt.Errorf("database: decrypt: %w", err)
	}

	db, err := sql.Open("sqlite", openPath)
	if err != nil {
		return nil, fmt.Errorf("database: open sqlite: %w", err)
	}

	// Single-writer mode; WAL for better concurrent reads.
	pragmas := []string{
		"PRAGMA journal_mode=WAL;",
		"PRAGMA journal_size_limit = 67108864;", // Cap WAL file at 64MB so disk never fills up
		"PRAGMA foreign_keys=ON;",
		"PRAGMA synchronous=NORMAL;",
		"PRAGMA busy_timeout=5000;",
		"PRAGMA cache_size = -64000;",   // 64MB RAM cache for instant queries (negative = KiB)
		"PRAGMA temp_store = MEMORY;",   // Temp tables & sorting in RAM, eliminating slow eMMC disk I/O
		"PRAGMA mmap_size = 268435456;", // 256MB memory-mapped I/O to accelerate reads
	}
	for _, p := range pragmas {
		if _, err := db.Exec(p); err != nil {
			return nil, fmt.Errorf("database: pragma %q: %w", p, err)
		}
	}

	s := &sqliteDB{db: db, encryptCleanup: cleanupFn}
	if err := s.migrate(); err != nil {
		return nil, fmt.Errorf("database: migrate: %w", err)
	}
	if err := s.seed(); err != nil {
		return nil, fmt.Errorf("database: seed: %w", err)
	}
	if enabled, _ := s.readSyncEnabledSetting(); enabled {
		atomic.StoreInt32(&s.syncEnabled, 1)
	} else {
		atomic.StoreInt32(&s.syncEnabled, 0)
	}

	// Repair superadmin PIN hash if it's empty or invalid but pin_plain is set.
	// This handles cases where the name was changed but the PIN hash was cleared.
	rows, _ := s.db.Query(`SELECT id, pin_hash, pin_plain FROM staff WHERE role='SUPERADMIN' AND status='active'`)
	if rows != nil {
		defer rows.Close()
		type repairRow struct{ id, pinHash, pinPlain string }
		var toRepair []repairRow
		for rows.Next() {
			var r repairRow
			if rows.Scan(&r.id, &r.pinHash, &r.pinPlain) == nil {
				if r.pinHash == "" && r.pinPlain != "" {
					toRepair = append(toRepair, r)
				}
			}
		}
		rows.Close()
		for _, r := range toRepair {
			if hash, err := bcrypt.GenerateFromPassword([]byte(r.pinPlain), bcrypt.DefaultCost); err == nil {
				s.db.Exec(`UPDATE staff SET pin_hash=? WHERE id=?`, string(hash), r.id)
				log.Printf("[DB] Repaired PIN hash for superadmin %s (from pin_plain)", r.id)
			}
		}
	}

	// Resequence historical duplicate Z-reports if any exist
	_ = s.ResequenceDuplicateZReports()

	if passphrase != "" {
		log.Printf("[DB] opened encrypted pure-Go SQLite database at %s", path)
	} else {
		log.Printf("[DB] opened pure-Go SQLite database at %s", path)
	}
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
		staff_type             TEXT DEFAULT 'HUMAN',
		pin_hash               TEXT NOT NULL,
	pin_plain              TEXT DEFAULT '',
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
		is_cash_manager        INTEGER DEFAULT 0,
		created_at             DATETIME DEFAULT CURRENT_TIMESTAMP
	);

	CREATE TABLE IF NOT EXISTS inventory (
		item_id             TEXT PRIMARY KEY,
		entity_id           TEXT NOT NULL DEFAULT 'RESTAURANT',
		name                TEXT NOT NULL,
		quantity            REAL DEFAULT 0 CHECK (quantity >= 0),
		unit                TEXT DEFAULT '',
		low_stock_threshold REAL DEFAULT 0,
		sku                 TEXT DEFAULT '',
		cost_price_cents    INTEGER DEFAULT 0,
		selling_price_cents INTEGER DEFAULT 0,
		image               TEXT DEFAULT '',
		is_raw_ingredient   INTEGER DEFAULT 0,
		recipe_json         TEXT DEFAULT '',
		last_restocked      TEXT DEFAULT ''
	);

	CREATE TABLE IF NOT EXISTS orders (
		order_id         TEXT PRIMARY KEY,
		source           TEXT DEFAULT 'ON_SITE_POS',
		table_id         TEXT DEFAULT '',
		subtotal         REAL DEFAULT 0,
		tax              REAL DEFAULT 0,
		total            REAL DEFAULT 0,
		status           TEXT DEFAULT 'PENDING',
		inventory_deducted INTEGER DEFAULT 0,
		items_json       TEXT DEFAULT '[]',
		sub_tickets_json TEXT DEFAULT '[]',
		extra_charges_json TEXT DEFAULT '[]',
		extra_charges_total REAL DEFAULT 0.0,
		created_at       DATETIME DEFAULT CURRENT_TIMESTAMP
	);

	CREATE TABLE IF NOT EXISTS settings (
		key   TEXT PRIMARY KEY,
		value TEXT NOT NULL DEFAULT ''
	);

	CREATE TABLE IF NOT EXISTS idempotency_keys (
		key         TEXT PRIMARY KEY,
		response    TEXT,
		created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
	);

	CREATE TABLE IF NOT EXISTS transactions (
		id TEXT PRIMARY KEY,
		order_id TEXT NOT NULL,
		timestamp INTEGER NOT NULL,
		items_json TEXT NOT NULL,
		subtotal REAL NOT NULL,
		tax REAL NOT NULL,
		total REAL NOT NULL,
		amount_paid REAL NOT NULL DEFAULT 0.0,
		calculated_tip REAL NOT NULL DEFAULT 0.0,
		payment_method TEXT NOT NULL,
		order_type TEXT NOT NULL,
		table_name TEXT NOT NULL,
		receipt_printed INTEGER NOT NULL DEFAULT 0,
		waiter TEXT NOT NULL,
		server_staff_id TEXT NOT NULL,
		server_role TEXT NOT NULL,
		status TEXT DEFAULT '',
		refunded_amount REAL DEFAULT 0.0,
		refund_logs TEXT DEFAULT '',
		extra_charges_json TEXT DEFAULT '[]',
		extra_charges_total REAL DEFAULT 0.0
	);

	CREATE TABLE IF NOT EXISTS sync_queue (
		id         TEXT PRIMARY KEY,
		table_name TEXT NOT NULL,
		operation  TEXT NOT NULL CHECK (operation IN ('INSERT','UPDATE','DELETE')),
		payload    TEXT NOT NULL,
		synced     INTEGER NOT NULL DEFAULT 0,
		retry_count INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL DEFAULT (unixepoch())
	);

	CREATE TABLE IF NOT EXISTS roster (
		id          TEXT PRIMARY KEY,
		staff_id    TEXT NOT NULL,
		shift_date  TEXT NOT NULL,
		shift_start TEXT NOT NULL,
		shift_end   TEXT NOT NULL,
		role        TEXT DEFAULT '',
		status      TEXT DEFAULT 'scheduled'
	);

	CREATE INDEX IF NOT EXISTS idx_roster_staff_date ON roster(staff_id, shift_date);
	CREATE INDEX IF NOT EXISTS idx_sync_queue_synced ON sync_queue(synced);
	CREATE INDEX IF NOT EXISTS idx_sync_queue_created_at ON sync_queue(created_at);

	CREATE TABLE IF NOT EXISTS manager_overrides (
		id TEXT PRIMARY KEY,
		timestamp INTEGER NOT NULL,
		manager_id TEXT NOT NULL,
		operator_id TEXT NOT NULL,
		workspace_id TEXT NOT NULL,
		action TEXT NOT NULL,
		context TEXT NOT NULL
	);

	CREATE TABLE IF NOT EXISTS audit_logs (
		id TEXT PRIMARY KEY,
		timestamp INTEGER NOT NULL,
		user_id TEXT NOT NULL,
		user_name TEXT NOT NULL,
		workspace_id TEXT NOT NULL,
		action TEXT NOT NULL,
		details TEXT NOT NULL,
		severity TEXT NOT NULL
	);

	CREATE INDEX IF NOT EXISTS idx_audit_logs_workspace_time ON audit_logs(workspace_id, timestamp);

	CREATE TABLE IF NOT EXISTS notifications (
		id TEXT PRIMARY KEY,
		type TEXT NOT NULL,
		message TEXT NOT NULL,
		target_id TEXT,
		action_context TEXT,
		workspace_id TEXT,
		severity TEXT,
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP
	);

	CREATE TABLE IF NOT EXISTS zreports (
		id TEXT PRIMARY KEY,
		report_number INTEGER NOT NULL,
		type TEXT NOT NULL,
		title TEXT NOT NULL,
		opened_at TEXT NOT NULL,
		closed_at TEXT NOT NULL,
		cashier_id TEXT NOT NULL,
		cashier_name TEXT NOT NULL,
		manager_id TEXT NOT NULL,
		manager_name TEXT NOT NULL,
		opening_float REAL NOT NULL,
		gross_sales REAL NOT NULL,
		discount_total REAL NOT NULL,
		net_sales REAL NOT NULL,
		tax_total REAL NOT NULL,
		grand_total REAL NOT NULL,
		payment_breakdown_json TEXT NOT NULL,
		order_count INTEGER NOT NULL,
		net_movements REAL NOT NULL,
		total_tips REAL NOT NULL,
		cash_tip_total REAL NOT NULL,
		card_tip_total REAL NOT NULL,
		expected_cash REAL NOT NULL,
		actual_cash REAL NOT NULL,
		variance REAL NOT NULL,
		variance_status TEXT NOT NULL,
		denominations_json TEXT NOT NULL,
		note TEXT NOT NULL,
		workspace_id TEXT DEFAULT ''
	);

	CREATE TABLE IF NOT EXISTS notification_reads (
		notification_id TEXT NOT NULL,
		user_id TEXT NOT NULL,
		read_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		PRIMARY KEY (notification_id, user_id)
	);
	`
	_, err := s.db.Exec(schema)
	if err != nil {
		return err
	}

	// For existing tables that don't have fingerprint_id or refund columns
	_, _ = s.db.Exec(`ALTER TABLE staff ADD COLUMN staff_type TEXT DEFAULT 'HUMAN'`)
	_, _ = s.db.Exec(`ALTER TABLE staff ADD COLUMN fingerprint_id INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE staff ADD COLUMN pin_plain TEXT DEFAULT ''`)
	// Backfill plain PINs for existing staff — set placeholder for those without one
	_, _ = s.db.Exec(`UPDATE staff SET pin_plain = '0000' WHERE pin_plain = '' OR pin_plain IS NULL`)
	// Repair any legacy rows that fell below zero before deductions were guarded —
	// stock is clamped to 0 and the conditional deduction below prevents new negatives.
	_, _ = s.db.Exec(`UPDATE inventory SET quantity = 0 WHERE quantity < 0`)
	_, _ = s.db.Exec(`ALTER TABLE orders ADD COLUMN inventory_deducted INTEGER DEFAULT 0`)
	// A conversation the assistant has handed to a person — payment, or bringing
	// the order — has to be visible on the dashboard, not buried in a transcript
	// nobody is watching.
	_, _ = s.db.Exec(`ALTER TABLE ai_conversations ADD COLUMN needs_handover INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE ai_conversations ADD COLUMN handover_reason TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_conversations ADD COLUMN handover_at INTEGER DEFAULT 0`)
	// The guest's real phone number. Chats from newer WhatsApp accounts are keyed
	// by an opaque "@lid" identifier, which is not a phone number.
	_, _ = s.db.Exec(`ALTER TABLE ai_conversations ADD COLUMN real_phone TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_conversations ADD COLUMN staged_order_id TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_conversations ADD COLUMN order_stage TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_conversations ADD COLUMN receipt_url TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_conversations ADD COLUMN unread_count INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN media_url TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN quoted_id TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN quoted_text TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN quoted_sender TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN msg_key_json TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN reactions_json TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN is_starred INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN is_pinned INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN is_edited INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN deleted_for_everyone INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN source_role TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN status TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN refunded_amount REAL DEFAULT 0.0`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN refund_logs TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE transactions RENAME COLUMN cash_tip_amount TO amount_paid`)
	_, _ = s.db.Exec(`ALTER TABLE transactions RENAME COLUMN card_tip_amount TO calculated_tip`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN amount_paid REAL DEFAULT 0.0`)    // fallback if it didn't exist
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN calculated_tip REAL DEFAULT 0.0`) // fallback if it didn't exist
	_, _ = s.db.Exec(`ALTER TABLE orders ADD COLUMN extra_charges_json TEXT DEFAULT '[]'`)
	_, _ = s.db.Exec(`ALTER TABLE orders ADD COLUMN extra_charges_total REAL DEFAULT 0.0`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN extra_charges_json TEXT DEFAULT '[]'`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN extra_charges_total REAL DEFAULT 0.0`)

	// --- Order-Centric Architecture Schema Updates ---
	_, _ = s.db.Exec(`
	CREATE TABLE IF NOT EXISTS table_zones (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL,
		name TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	);
	CREATE TABLE IF NOT EXISTS tables (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL,
		zone_id TEXT NOT NULL,
		name TEXT NOT NULL,
		capacity INTEGER NOT NULL,
		status TEXT NOT NULL,
		shape TEXT NOT NULL,
		x INTEGER NOT NULL,
		y INTEGER NOT NULL,
		width INTEGER NOT NULL,
		height INTEGER NOT NULL,
		rotation INTEGER NOT NULL DEFAULT 0,
		enabled INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	);
	`)
	_, _ = s.db.Exec(`ALTER TABLE tables ADD COLUMN table_number INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE tables ADD COLUMN rotation INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE orders ADD COLUMN server_notes TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE orders ADD COLUMN order_number INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE orders ADD COLUMN order_type TEXT DEFAULT 'DINE_IN'`)
	_, _ = s.db.Exec(`ALTER TABLE orders ADD COLUMN table_label TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE orders ADD COLUMN guests INTEGER DEFAULT 1`)
	_, _ = s.db.Exec(`ALTER TABLE orders ADD COLUMN waiter_name TEXT DEFAULT ''`)

	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN payer_label TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN payer_index INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN payment_batch_id TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN gross_allocation REAL DEFAULT 0.0`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN discount_amount REAL DEFAULT 0.0`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN discount_type TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN net_amount REAL DEFAULT 0.0`)
	_, _ = s.db.Exec(`UPDATE transactions SET gross_allocation = total, net_amount = total WHERE gross_allocation = 0.0`)

	// Fix existing items with 0 prices — set selling_price = cost_price * 1.5 minimum
	_, _ = s.db.Exec(`
		UPDATE inventory SET selling_price_cents = cost_price_cents + 50
		WHERE selling_price_cents <= 0 AND cost_price_cents > 0`)
	_, _ = s.db.Exec(`
		UPDATE inventory SET cost_price_cents = 100
		WHERE cost_price_cents <= 0`)
	_, _ = s.db.Exec(`
		UPDATE inventory SET selling_price_cents = cost_price_cents + 50
		WHERE selling_price_cents <= 0`)

	// ── Phase 2: Workspace Migration ──────────────────────────────
	// Add workspace table
	_, _ = s.db.Exec(`
		CREATE TABLE IF NOT EXISTS workspaces (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			display_name TEXT NOT NULL,
			is_active INTEGER DEFAULT 1
		)`)

	// Add workspace_id to orders (settlement/origin workspace)
	_, _ = s.db.Exec(`ALTER TABLE orders ADD COLUMN workspace_id TEXT DEFAULT ''`)

	// Add workspace_id to transactions (settlement workspace)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN workspace_id TEXT DEFAULT ''`)

	// Add workspace_id to staff (empty = global)
	_, _ = s.db.Exec(`ALTER TABLE staff ADD COLUMN workspace_id TEXT DEFAULT ''`)

	// ── Phase 3: Biometrics & Time/Attendance ───────────────────
	_, _ = s.db.Exec(`ALTER TABLE staff ADD COLUMN fingerprint_template TEXT DEFAULT ''`)

	// ── Phase 3: Unified Master Drawer ──────────────────────────
	_, _ = s.db.Exec(`ALTER TABLE staff ADD COLUMN is_cash_manager INTEGER DEFAULT 0`)

	_, _ = s.db.Exec(`
		CREATE TABLE IF NOT EXISTS shifts (
			id TEXT PRIMARY KEY,
			staff_id TEXT NOT NULL,
			clock_in_time INTEGER NOT NULL,
			clock_out_time INTEGER,
			status TEXT DEFAULT 'OPEN'
		)`)

	// Add product_group to inventory (RESTAURANT | BAR_GRILL | EXCLUSIVE)
	_, _ = s.db.Exec(`ALTER TABLE inventory ADD COLUMN product_group TEXT DEFAULT 'RESTAURANT'`)

	// Lateness recorded on the shift itself, so the Salary & Lateness figures are
	// identical on every device instead of living only in one browser profile.
	// ALTER errors are ignored so this is a no-op once the column exists.
	_, _ = s.db.Exec(`ALTER TABLE shifts ADD COLUMN lateness_mins INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE shifts ADD COLUMN is_late INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE shifts ADD COLUMN shift_label TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE shifts ADD COLUMN scheduled_start TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE shifts ADD COLUMN scheduled_end TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE shifts ADD COLUMN early_leave_mins INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE shifts ADD COLUMN is_early_leave INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE shifts ADD COLUMN manual_override INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE shifts ADD COLUMN override_reason TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE shifts ADD COLUMN override_by TEXT DEFAULT ''`)

	// Add workspace_id and optional menu_segment to inventory
	_, _ = s.db.Exec(`ALTER TABLE inventory ADD COLUMN workspace_id TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE inventory ADD COLUMN last_restocked TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE inventory ADD COLUMN menu_segment TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE zreports ADD COLUMN workspace_id TEXT DEFAULT ''`)

	// Backfill product_group from entity_id for existing inventory items
	// BAR/GRILL → BAR_GRILL, RESTAURANT → RESTAURANT (already default)
	_, _ = s.db.Exec(`UPDATE inventory SET product_group = 'BAR_GRILL' WHERE entity_id IN ('BAR', 'GRILL') AND (product_group = 'RESTAURANT' OR product_group = '')`)

	// Backfill workspace_id on orders using item entity composition:
	// If order has any RESTAURANT items → RESTAURANT, else → BAR_GRILL
	_, _ = s.db.Exec(`
		UPDATE orders SET workspace_id = 'RESTAURANT'
		WHERE workspace_id = '' AND items_json LIKE '%RESTAURANT%'`)
	_, _ = s.db.Exec(`
		UPDATE orders SET workspace_id = 'BAR_GRILL'
		WHERE workspace_id = '' AND (items_json LIKE '%BAR%' OR items_json LIKE '%GRILL%')`)

	// Backfill workspace_id on transactions using order's workspace
	_, _ = s.db.Exec(`
		UPDATE transactions SET workspace_id = (
			SELECT workspace_id FROM orders WHERE orders.order_id = transactions.order_id
		) WHERE workspace_id = '' AND EXISTS (
			SELECT 1 FROM orders WHERE orders.order_id = transactions.order_id AND orders.workspace_id != ''
		)`)

	// Add indexes for workspace-scoped queries
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_orders_workspace ON orders(workspace_id)`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_transactions_workspace ON transactions(workspace_id)`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_staff_workspace ON staff(workspace_id)`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_staff_pin_plain ON staff(pin_plain, status)`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_inventory_product_group ON inventory(product_group)`)

	// Composite high-performance indexes for low-end hardware
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_tx_ws_time ON transactions(workspace_id, timestamp)`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_tx_timestamp ON transactions(timestamp)`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_tx_order_id ON transactions(order_id)`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status, created_at)`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_orders_ws_status ON orders(workspace_id, status)`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_inventory_entity ON inventory(entity_id)`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_notifications_ws_created ON notifications(workspace_id, created_at)`)

	// ── Phase 2: Exclusive item backfill ───────────────────────────────────────
	// Any inventory item with entity_id=KITCHEN that was created without a
	// product_group must be classified as EXCLUSIVE. These items appear in both
	// workspace POS views and are fulfilled by Kitchen.
	_, _ = s.db.Exec(`UPDATE inventory SET product_group = 'STANDARD' WHERE entity_id = 'KITCHEN' AND (product_group = '' OR product_group = 'RESTAURANT')`)

	// ── Phase 3: Dynamic Product Group Migration ───────────────────────────────
	// Recreate inventory table to enforce strict CHECK constraint on product_group
	_, _ = s.db.Exec(`
		CREATE TABLE IF NOT EXISTS inventory_new (
			item_id             TEXT PRIMARY KEY,
			entity_id           TEXT NOT NULL DEFAULT 'RESTAURANT',
			product_group       TEXT DEFAULT 'STANDARD' CHECK (product_group IN ('FOOD', 'DRINKS', 'BAR', 'GRILL', 'STANDARD', 'RAW_INGREDIENTS')),
			name                TEXT NOT NULL,
			quantity            REAL DEFAULT 0 CHECK (quantity >= 0),
			unit                TEXT DEFAULT '',
			low_stock_threshold REAL DEFAULT 0,
			sku                 TEXT DEFAULT '',
			cost_price_cents    INTEGER DEFAULT 0,
			selling_price_cents INTEGER DEFAULT 0,
			image               TEXT DEFAULT '',
			is_raw_ingredient   INTEGER DEFAULT 0,
			recipe_json         TEXT DEFAULT '',
			workspace_id        TEXT DEFAULT '',
			last_restocked      TEXT DEFAULT '',
			menu_segment        TEXT DEFAULT ''
		);
	`)
	_, _ = s.db.Exec(`
		INSERT OR IGNORE INTO inventory_new (item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold, sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, workspace_id, last_restocked, menu_segment)
		SELECT item_id, entity_id, 
			CASE 
				WHEN is_raw_ingredient = 1 THEN 'RAW_INGREDIENTS'
				WHEN product_group IN ('FOOD', 'DRINKS', 'BAR', 'GRILL', 'STANDARD', 'RAW_INGREDIENTS') THEN product_group
				WHEN product_group = 'RESTAURANT' THEN 'FOOD'
				WHEN product_group = 'BAR_GRILL' THEN 'BAR'
				WHEN product_group = 'EXCLUSIVE' THEN 'STANDARD'
				ELSE 'STANDARD'
			END as product_group, 
			name, quantity, unit, low_stock_threshold, sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, workspace_id, last_restocked, IFNULL(menu_segment, '')
		FROM inventory;
	`)
	_, _ = s.db.Exec(`DROP TABLE IF EXISTS inventory`)
	_, _ = s.db.Exec(`ALTER TABLE inventory_new RENAME TO inventory`)
	_, _ = s.db.Exec(`ALTER TABLE inventory ADD COLUMN menu_segment TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_inventory_product_group ON inventory(product_group)`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_inventory_workspace_id ON inventory(workspace_id)`)

	// Backfill workspace_id on non-exclusive inventory rows so Bar & Grill and Restaurant stay strictly isolated
	_, _ = s.db.Exec(`UPDATE inventory SET workspace_id = 'BAR_GRILL' WHERE (workspace_id = '' OR workspace_id IS NULL) AND product_group NOT IN ('STANDARD', 'EXCLUSIVE') AND entity_id != 'KITCHEN' AND (entity_id IN ('BAR', 'GRILL', 'BAR_GRILL') OR product_group IN ('BAR', 'GRILL'))`)
	_, _ = s.db.Exec(`UPDATE inventory SET workspace_id = 'RESTAURANT' WHERE (workspace_id = '' OR workspace_id IS NULL) AND product_group NOT IN ('STANDARD', 'EXCLUSIVE') AND entity_id != 'KITCHEN' AND (entity_id = 'RESTAURANT' OR product_group IN ('FOOD', 'DRINKS'))`)

	// ── Phase 3: Printers Migration ──────────────────────────────
	_, _ = s.db.Exec(`
		CREATE TABLE IF NOT EXISTS printers (
			id TEXT PRIMARY KEY,
			workspace_id TEXT NOT NULL,
			name TEXT NOT NULL,
			transport TEXT NOT NULL,
			address TEXT NOT NULL,
			port INTEGER NOT NULL,
			is_default BOOLEAN NOT NULL DEFAULT 0,
			enabled BOOLEAN NOT NULL DEFAULT 1,
			role TEXT DEFAULT 'RECEIPT',
			proxy_client_id TEXT DEFAULT ''
		)`)

	// Add role to printers if missing
	_, _ = s.db.Exec(`ALTER TABLE printers ADD COLUMN role TEXT DEFAULT 'RECEIPT'`)

	// Add proxy_client_id to printers if missing
	_, _ = s.db.Exec(`ALTER TABLE printers ADD COLUMN proxy_client_id TEXT DEFAULT ''`)

	_, _ = s.db.Exec(`
		CREATE TABLE IF NOT EXISTS print_jobs (
			id TEXT PRIMARY KEY,
			order_id TEXT NOT NULL,
			workspace_id TEXT NOT NULL,
			printer_id TEXT NOT NULL,
			items_summary TEXT NOT NULL,
			payload BLOB NOT NULL,
			status TEXT NOT NULL,
			error_message TEXT,
			attempts INTEGER NOT NULL DEFAULT 0,
			next_retry_at INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`)
	// Upgrade databases created before the retry columns existed.
	_, _ = s.db.Exec(`ALTER TABLE print_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE print_jobs ADD COLUMN next_retry_at INTEGER NOT NULL DEFAULT 0`)

	// ── Phase 4: Two-Way Sync Timestamps ─────────────────────────
	syncTables := []string{"staff", "inventory", "orders", "settings", "transactions"}
	for _, t := range syncTables {
		// Drop any old broken trigger first (it may have been created before the column existed)
		_, _ = s.db.Exec(fmt.Sprintf(`DROP TRIGGER IF EXISTS trg_%s_updated_at`, t))

		// Add the column — SQLite ALTER TABLE requires a CONSTANT default, not a function.
		// We use DEFAULT 0 and immediately backfill with unixepoch().
		if _, err := s.db.Exec(fmt.Sprintf(`ALTER TABLE %s ADD COLUMN updated_at INTEGER DEFAULT 0`, t)); err == nil {
			_, _ = s.db.Exec(fmt.Sprintf(`UPDATE %s SET updated_at = unixepoch() WHERE updated_at = 0`, t))
		}

		pk := "id"
		if t == "orders" {
			pk = "order_id"
		}
		if t == "inventory" {
			pk = "item_id"
		}
		if t == "settings" {
			pk = "key"
		}

		// Recreate the trigger now that the column is guaranteed to exist
		trigger := fmt.Sprintf(`
		CREATE TRIGGER IF NOT EXISTS trg_%s_updated_at 
		AFTER UPDATE ON %s 
		FOR EACH ROW 
		WHEN NEW.updated_at <= OLD.updated_at
		BEGIN 
			UPDATE %s SET updated_at = unixepoch() WHERE %s = NEW.%s; 
		END;`, t, t, t, pk, pk)
		_, _ = s.db.Exec(trigger)
	}

	_, _ = s.db.Exec(`INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('last_cloud_pull', '0', unixepoch())`)

	// AI Conversations and Messages
	_, _ = s.db.Exec(`
		CREATE TABLE IF NOT EXISTS ai_conversations (
			phone TEXT PRIMARY KEY,
			customer_name TEXT DEFAULT '',
			handling_state TEXT DEFAULT 'AI_HANDLING',
			workspace_id TEXT DEFAULT '',
			linked_order_id TEXT DEFAULT '',
			last_message_text TEXT DEFAULT '',
			last_message_at INTEGER DEFAULT 0,
			jid TEXT DEFAULT '',
			needs_handover INTEGER DEFAULT 0,
			handover_reason TEXT DEFAULT '',
			handover_at INTEGER DEFAULT 0,
			real_phone TEXT DEFAULT '',
			staged_order_id TEXT DEFAULT '',
			order_stage TEXT DEFAULT '',
			receipt_url TEXT DEFAULT '',
			unread_count INTEGER DEFAULT 0,
			updated_at INTEGER DEFAULT (unixepoch())
		);
		CREATE TABLE IF NOT EXISTS ai_messages (
			id TEXT PRIMARY KEY,
			phone TEXT NOT NULL,
			is_from_me INTEGER DEFAULT 0,
			text TEXT DEFAULT '',
			timestamp INTEGER DEFAULT 0,
			media_url TEXT DEFAULT '',
			quoted_id TEXT DEFAULT '',
			quoted_text TEXT DEFAULT '',
			quoted_sender TEXT DEFAULT '',
			msg_key_json TEXT DEFAULT '',
			reactions_json TEXT DEFAULT '',
			is_starred INTEGER DEFAULT 0,
			is_pinned INTEGER DEFAULT 0,
			is_edited INTEGER DEFAULT 0,
			deleted_for_everyone INTEGER DEFAULT 0,
			source_role TEXT DEFAULT ''
		);
		-- What this guest has actually ordered.
		--
		-- A WhatsApp order carries no phone number, so the link is recovered from
		-- the order number the assistant quotes in its own confirmation. Staff
		-- opening a chat need to see what was bought and what it came to, not
		-- just that the word "order" appeared.
		CREATE TABLE IF NOT EXISTS ai_conversation_orders (
			phone TEXT NOT NULL,
			order_id TEXT NOT NULL,
			workspace_id TEXT DEFAULT '',
			total REAL DEFAULT 0,
			status TEXT DEFAULT '',
			linked_at INTEGER DEFAULT 0,
			PRIMARY KEY (phone, order_id)
		);

		CREATE TABLE IF NOT EXISTS customer_profiles (
			phone TEXT PRIMARY KEY,
			customer_name TEXT DEFAULT '',
			home_address TEXT DEFAULT '',
			office_address TEXT DEFAULT '',
			other_addresses_json TEXT DEFAULT '[]',
			preferences_json TEXT DEFAULT '{}',
			usual_order_json TEXT DEFAULT '{}',
			last_order_json TEXT DEFAULT '{}',
			order_count INTEGER DEFAULT 0,
			updated_at INTEGER DEFAULT 0
		);

		CREATE TABLE IF NOT EXISTS order_feedback (
			id TEXT PRIMARY KEY,
			order_id TEXT NOT NULL,
			phone TEXT NOT NULL,
			rating INTEGER DEFAULT 0,
			sentiment TEXT DEFAULT '',
			comment TEXT DEFAULT '',
			created_at INTEGER DEFAULT 0
		);
		CREATE INDEX IF NOT EXISTS idx_order_feedback_order ON order_feedback(order_id);
		CREATE INDEX IF NOT EXISTS idx_order_feedback_phone ON order_feedback(phone);

		CREATE TABLE IF NOT EXISTS ai_menu_availability (
			item_id TEXT PRIMARY KEY,
			available INTEGER NOT NULL DEFAULT 1,
			updated_at INTEGER NOT NULL DEFAULT 0,
			updated_by TEXT DEFAULT ''
		);
	`)
	// Ensure jid & ai_messages rich columns exist if tables were created in an earlier schema version
	_, _ = s.db.Exec(`ALTER TABLE ai_conversations ADD COLUMN jid TEXT DEFAULT ''`)
	for _, colStmt := range []string{
		`ALTER TABLE ai_messages ADD COLUMN media_url TEXT DEFAULT ''`,
		`ALTER TABLE ai_messages ADD COLUMN quoted_id TEXT DEFAULT ''`,
		`ALTER TABLE ai_messages ADD COLUMN quoted_text TEXT DEFAULT ''`,
		`ALTER TABLE ai_messages ADD COLUMN quoted_sender TEXT DEFAULT ''`,
		`ALTER TABLE ai_messages ADD COLUMN msg_key_json TEXT DEFAULT ''`,
		`ALTER TABLE ai_messages ADD COLUMN reactions_json TEXT DEFAULT ''`,
		`ALTER TABLE ai_messages ADD COLUMN is_starred INTEGER DEFAULT 0`,
		`ALTER TABLE ai_messages ADD COLUMN is_pinned INTEGER DEFAULT 0`,
		`ALTER TABLE ai_messages ADD COLUMN is_edited INTEGER DEFAULT 0`,
		`ALTER TABLE ai_messages ADD COLUMN deleted_for_everyone INTEGER DEFAULT 0`,
		`ALTER TABLE ai_messages ADD COLUMN source_role TEXT DEFAULT ''`,
	} {
		_, _ = s.db.Exec(colStmt)
	}
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN quoted_id TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN quoted_text TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN quoted_sender TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN msg_key_json TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN reactions_json TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN is_starred INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN is_pinned INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN is_edited INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN deleted_for_everyone INTEGER DEFAULT 0`)
	_, _ = s.db.Exec(`ALTER TABLE ai_messages ADD COLUMN source_role TEXT DEFAULT ''`)
	// Backfill any orphaned conversations from ai_messages
	_, _ = s.db.Exec(`
		INSERT OR IGNORE INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, updated_at)
		SELECT phone, '', 'AI_HANDLING', text, timestamp, timestamp
		FROM ai_messages
		WHERE LOWER(phone) != 'status'
		  AND phone NOT LIKE '%@broadcast'
		  AND phone NOT LIKE '%@g.us'
		GROUP BY phone
	`)

	// Purge any phantom status, broadcast or group chats
	_, _ = s.db.Exec(`DELETE FROM ai_conversations WHERE LOWER(phone) = 'status' OR LOWER(jid) LIKE '%@broadcast' OR LOWER(jid) LIKE '%@newsletter' OR LOWER(jid) LIKE '%@g.us' OR (length(phone) >= 15 AND phone GLOB '120363*' AND phone NOT GLOB '*[^0-9]*')`)
	_, _ = s.db.Exec("DELETE FROM ai_messages WHERE LOWER(phone) = 'status'")

	return nil
}

// ─────────────────────────────────────────────────────────────
//  Seed default data (runs only when tables are empty)
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) seed() error {

	// Seed workspaces if not already present
	seedWorkspaces := []struct {
		id          string
		name        string
		displayName string
	}{
		{"RESTAURANT", "Restaurant", "Restaurant"},
		{"BAR_GRILL", "Bar & Grill", "Bar & Grill"},
	}
	for _, ws := range seedWorkspaces {
		if _, err := s.db.Exec(`INSERT OR IGNORE INTO workspaces (id, name, display_name, is_active) VALUES (?, ?, ?, 1)`, ws.id, ws.name, ws.displayName); err != nil {
			log.Println("[DB] Workspace seed error for", ws.name, ":", err)
		}
	}

	seedStaff := []struct {
		id         string
		name       string
		role       string
		staffType  string
		pin        string
		payType    string
		hourlyWage float64
		email      string
		phone      string
		startDate  string
		status     string
	}{
		{"emp_004", "Superadmin Root", "SUPERADMIN", "HUMAN", "0000", "hourly", 25.00, "admin@ujkitchen.com", "+1 555-0000", "2024-01-01", "active"},
		{"emp_9775600", "James b", "WAITER", "HUMAN", "6381", "monthly", 60000.00, "james@ujkitchen.com", "+1 555-0108", "2025-01-10", "active"},
		{"emp_6786900", "Sarah bill", "WAITER", "HUMAN", "2847", "monthly", 90000.00, "sarah@ujkitchen.com", "+1 555-0109", "2025-02-01", "active"},
		{"emp_5855200", "sag gree", "WAITER", "HUMAN", "5192", "monthly", 70000.00, "sag@ujkitchen.com", "+1 555-0110", "2025-02-15", "active"},
		{"emp_3226300", "Test Waiter", "WAITER", "HUMAN", "1235", "hourly", 15.00, "testwaiter@ujkitchen.com", "+1 555-0111", "2025-03-01", "active"},
		{"emp_001", "Jenny Wilson", "WAITER", "HUMAN", "1234", "hourly", 14.50, "jenny@ujkitchen.com", "+1 555-0101", "2025-03-15", "active"},
		{"emp_002", "Marco Esposito", "CHEF_BARTENDER", "HUMAN", "5678", "hourly", 18.00, "marco@ujkitchen.com", "+1 555-0102", "2024-11-01", "active"},
		{"emp_003", "Sam Okafor", "MANAGER", "HUMAN", "9999", "hourly", 22.00, "sam@ujkitchen.com", "+1 555-0103", "2024-06-20", "active"},
		{"ai_assistant", "UJ AI Assistant", "AI_ASSISTANT", "AI", "0000", "salaried", 0.00, "ai@ujkitchen.com", "", "2026-09-28", "active"},
	}

	for _, emp := range seedStaff {
		hash, err := bcrypt.GenerateFromPassword([]byte(emp.pin), bcrypt.DefaultCost)
		if err != nil {
			return fmt.Errorf("seed: hash pin for %s: %w", emp.name, err)
		}
		_, err = s.db.Exec(`
			INSERT OR IGNORE INTO staff (id, name, role, staff_type, pin_hash, pin_plain, email, phone, pay_type, hourly_wage, start_date, status)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			emp.id, emp.name, emp.role, emp.staffType, string(hash), emp.pin, emp.email, emp.phone, emp.payType, emp.hourlyWage, emp.startDate, emp.status,
		)
		if err != nil {
			return fmt.Errorf("seed: insert staff %s: %w", emp.name, err)
		}
	}

	// Seed default inventory items if not already present
	seedItems := []struct {
		id           string
		entity       string
		productGroup string
		name         string
		quantity     float64
		unit         string
		min          float64
		sku          string
		costCents    int64
		sellCents    int64
		image        string
		isRaw        int
		recipeJSON   string
	}{
		// Raw ingredients
		{"raw_patty_01", "GRILL", "RAW_INGREDIENTS", "Prime Beef Patty (180g)", 45, "pcs", 15, "RAW-PATTY-01", 320, 480, "https://images.unsplash.com/photo-1550547660-d9450f859349?w=400&auto=format&fit=crop&q=60", 1, "[]"},
		{"raw_bun_01", "GRILL", "RAW_INGREDIENTS", "Artisan Brioche Buns", 60, "pcs", 20, "RAW-BUN-01", 55, 85, "https://images.unsplash.com/photo-1586190848861-99aa4a171e90?w=400&auto=format&fit=crop&q=60", 1, "[]"},
		{"raw_gin_01", "BAR", "RAW_INGREDIENTS", "Artisanal Dry Gin", 14, "L", 4, "RAW-GIN-01", 1650, 2475, "https://images.unsplash.com/photo-1527061011665-3652c757a4d4?w=400&auto=format&fit=crop&q=60", 1, "[]"},
		{"raw_tonic_01", "BAR", "RAW_INGREDIENTS", "Premium Tonic Water", 48, "pcs", 12, "RAW-TONIC-01", 120, 180, "https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=400&auto=format&fit=crop&q=60", 1, "[]"},
		// Menu items
		{"item_burger_01", "GRILL", "GRILL", "Signature UJ Burger", 30, "pcs", 10, "ITEM-BURGER-01", 450, 1450, "https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=400&auto=format&fit=crop&q=60", 0, `[{"ingredientId":"raw_patty_01","quantity":1,"uom":"pcs"},{"ingredientId":"raw_bun_01","quantity":1,"uom":"pcs"}]`},
		{"item_gintonic_01", "BAR", "BAR", "UJ G&T Cocktail", 25, "pcs", 8, "ITEM-GT-01", 250, 1200, "https://images.unsplash.com/photo-1551024506-0bccd828d307?w=400&auto=format&fit=crop&q=60", 0, `[{"ingredientId":"raw_gin_01","quantity":0.05,"uom":"L"},{"ingredientId":"raw_tonic_01","quantity":1,"uom":"pcs"}]`},
		{"beer_pint_01", "BAR", "BAR", "Craft IPA (Pint)", 48, "pcs", 12, "BAR-001-IPA", 210, 650, "https://images.unsplash.com/photo-1608270586620-248524c67de9?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"cocktail_01", "BAR", "BAR", "UJ Negroni", 32, "pcs", 8, "BAR-002-NEG", 420, 1400, "https://lh3.googleusercontent.com/aida-public/AB6AXuCw7lq7O044v7CwARgEATF9rmyPZJRQ2hYpqyAeFZ8T95HiKKa8goZ3G6r0PhqJhpbYc_031pskaRoz89ybt3LP1sgmwU4j5LWK5SjS73LPN0HovzcbpPdcb02ImdYUWak6C5U3_28KToNg81CCbu_rcGPHmnSd_OArB4V6jnWqzL9kPmOoy2Arud-r6b-lNcxj3Y7EIUKYrXnXAbNAVekRrVSKYJqh-wublWc1o0iO8vqOBBPbBQkxkA", 0, `[{"ingredientId":"raw_gin_01","quantity":0.05,"uom":"L"}]`},
		{"soft_drink_01", "BAR", "DRINKS", "San Pellegrino Sparkling", 6, "pcs", 10, "BAR-003-SP", 110, 400, "https://images.unsplash.com/photo-1551024709-8f23befc6f87?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"wine_01", "BAR", "DRINKS", "Reserve Pinot Noir", 18, "pcs", 5, "BAR-004-PIN", 850, 1600, "https://images.unsplash.com/photo-1510812431401-41d2bd2722f3?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"burger_classic", "GRILL", "GRILL", "Truffle Angus Burger", 24, "pcs", 8, "GRL-001-BGR", 580, 1850, "https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=400&auto=format&fit=crop&q=60", 0, `[{"ingredientId":"raw_patty_01","quantity":1,"uom":"pcs"},{"ingredientId":"raw_bun_01","quantity":1,"uom":"pcs"}]`},
		{"grilled_ribs", "GRILL", "GRILL", "Smoked Bourbon Ribs", 14, "pcs", 5, "GRL-002-RIB", 940, 2600, "https://images.unsplash.com/photo-1544025162-d76694265947?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"grill_salad", "GRILL", "GRILL", "Charred Caesar Salad", 15, "pcs", 6, "GRL-003-SAL", 290, 950, "https://images.unsplash.com/photo-1540420773420-3366772f4999?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"steak_250g", "RESTAURANT", "FOOD", "Dry-Aged Tomahawk (250g)", 16, "pcs", 6, "RES-001-STK", 1450, 3800, "https://lh3.googleusercontent.com/aida-public/AB6AXuCGOz9LP8hn595QIAZGmsBOv-Ot1EoH3UNtPofKGnP8uAY2WmtJ-WoHsJaJjbe0B6Te4PYvhmq7INvRJorWL8SbKMEYfoXTRIf_8zTa3iYZoROEDSoiHZzt2uv64bUP1KNIHDAGhA_VvL6XLhv2NVXQb1F9MA5zcHkPNkLowtLJWRZdRBwl8sVf0YUFZ_xKv9nL2CinDxZib7PJ4E79TTz_lNdgTaoqnWMZa7klNSU4sNiNcU3yStZggA", 0, "[]"},
		{"pasta_bolognese", "RESTAURANT", "FOOD", "Wild Mushroom Tagliatelle", 20, "pcs", 5, "RES-002-PST", 490, 2200, "https://images.unsplash.com/photo-1621996346565-e3d5d62817ee?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"dessert_01", "RESTAURANT", "FOOD", "Dark Chocolate Fondant", 25, "pcs", 8, "RES-003-DST", 310, 1100, "https://images.unsplash.com/photo-1606313564200-e75d5e30476c?w=400&auto=format&fit=crop&q=60", 0, "[]"},

		// ── Exclusive items (product_group=STANDARD, entity_id=KITCHEN) ──────────
		// These items appear on BOTH workspace POS screens and are fulfilled by Kitchen.
		// Settlement/ownership remains with whichever workspace placed the order.
		{"exclusive_nkwobi", "KITCHEN", "STANDARD", "Nkwobi", 40, "pcs", 10, "EXCL-001-NKW", 600, 2500, "https://images.unsplash.com/photo-1604329760661-e71dc83f8f26?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"exclusive_peppersoup", "KITCHEN", "STANDARD", "Peppersoup", 35, "pcs", 8, "EXCL-002-PSP", 500, 2200, "https://images.unsplash.com/photo-1547592166-23ac45744acd?w=400&auto=format&fit=crop&q=60", 0, "[]"},

		// ── Bar & Grill items from spec (additions to existing seed) ──────────────
		{"bargrill_fried_meat", "GRILL", "GRILL", "Fried Meat", 30, "pcs", 8, "GRL-004-FRM", 600, 1800, "https://images.unsplash.com/photo-1544025162-d76694265947?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"bargrill_ponmo", "GRILL", "GRILL", "Peppered Ponmo", 25, "pcs", 6, "GRL-005-PNM", 450, 1400, "https://images.unsplash.com/photo-1555939594-58d7cb561ad1?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"bargrill_bbq_fish", "GRILL", "GRILL", "BBQ Fish", 20, "pcs", 5, "GRL-006-BBF", 700, 2200, "https://images.unsplash.com/photo-1467003909585-2f8a72700288?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"bargrill_suya", "GRILL", "GRILL", "Suya", 50, "pcs", 10, "GRL-007-SUY", 350, 1200, "https://images.unsplash.com/photo-1529692236671-f1f6cf9683ba?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"bargrill_bbq_chicken", "GRILL", "GRILL", "BBQ Chicken", 15, "pcs", 5, "GRL-008-BBC", 900, 2800, "https://images.unsplash.com/photo-1598514982901-3d84668ef069?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"bargrill_shawarma", "GRILL", "GRILL", "Shawarma", 20, "pcs", 5, "GRL-009-SHW", 500, 1600, "https://images.unsplash.com/photo-1626700051175-6818013e1d4f?w=400&auto=format&fit=crop&q=60", 0, "[]"},

		// ── Restaurant water / soft drinks from spec ──────────────────────────────
		{"restaurant_water", "RESTAURANT", "DRINKS", "Still Water (500ml)", 100, "pcs", 20, "RES-004-WTR", 50, 300, "https://images.unsplash.com/photo-1548839140-29a749e1cf4d?w=400&auto=format&fit=crop&q=60", 0, "[]"},
		{"restaurant_softdrink", "RESTAURANT", "DRINKS", "Soft Drink (Can)", 60, "pcs", 12, "RES-005-SFT", 80, 400, "https://images.unsplash.com/photo-1624552184280-9e9a5a628bdc?w=400&auto=format&fit=crop&q=60", 0, "[]"},
	}

	var invSeeded string
	_ = s.db.QueryRow(`SELECT value FROM settings WHERE key = 'inventory_seeded'`).Scan(&invSeeded)
	if invSeeded == "" {
		var existingInvCount, invAuditCount int
		_ = s.db.QueryRow(`SELECT COUNT(*) FROM inventory`).Scan(&existingInvCount)
		_ = s.db.QueryRow(`SELECT COUNT(*) FROM audit_logs WHERE action IN ('INVENTORY_DELETED', 'INVENTORY_ADJUSTMENT')`).Scan(&invAuditCount)
		if existingInvCount > 0 || invAuditCount > 0 {
			_, _ = s.db.Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('inventory_seeded', '1')`)
			invSeeded = "1"
		}
	}

	if invSeeded == "" {
		for _, item := range seedItems {
			recipe := item.recipeJSON
			if recipe == "" {
				recipe = "[]"
			}
			wsID := ""
			if item.entity == "BAR" || item.entity == "GRILL" || item.entity == "BAR_GRILL" || item.productGroup == "BAR" || item.productGroup == "GRILL" {
				wsID = "BAR_GRILL"
			} else if item.entity == "RESTAURANT" || item.productGroup == "FOOD" || item.productGroup == "DRINKS" {
				wsID = "RESTAURANT"
			}
			if _, err := s.db.Exec(`
				INSERT OR IGNORE INTO inventory
				(item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold, sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, workspace_id)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				item.id, item.entity, item.productGroup, item.name, item.quantity, item.unit, item.min, item.sku, item.costCents, item.sellCents, item.image, item.isRaw, recipe, wsID,
			); err != nil {
				log.Println("[DB] Inventory seed error for", item.name, ":", err)
			}
		}
		_, _ = s.db.Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('inventory_seeded', '1')`)
	}

	// Seed default settings if not already present
	defaultSettings := map[string]string{
		"business_name":   "UJ Kitchen & Bar",
		"currency_code":   "NGN",
		"currency_symbol": "₦",
		"tax_rate":        "5.0",
		"rms_tables_data": `{"zones":[{"id":"zone_main","name":"Main Dining","color":"#4BDCA1"},{"id":"zone_bar","name":"Bar","color":"#FFB703"},{"id":"zone_patio","name":"Patio","color":"#B7C4FF"}],"tables":[{"id":"tbl_01","tableNumber":1,"zoneId":"zone_main","seats":4,"shape":"ROUND","status":"AVAILABLE","x":60,"y":80,"width":70,"height":70,"rotation":0,"currentOrderId":null,"waiter":null,"guestName":null,"guestCount":null,"reservedTime":null},{"id":"tbl_02","tableNumber":2,"zoneId":"zone_main","seats":4,"shape":"ROUND","status":"OCCUPIED","x":200,"y":80,"width":70,"height":70,"rotation":0,"currentOrderId":"ord_001","waiter":"Jenny Wilson","guestName":null,"guestCount":2,"reservedTime":null,"occupiedAt":"2026-09-04T07:00:00Z","orderTotal":42.5},{"id":"tbl_03","tableNumber":3,"zoneId":"zone_main","seats":6,"shape":"RECTANGLE","status":"OCCUPIED","x":340,"y":70,"width":120,"height":60,"rotation":0,"currentOrderId":"ord_010","waiter":"Marco Diaz","guestName":null,"guestCount":4,"reservedTime":null,"occupiedAt":"2026-09-04T07:10:00Z","orderTotal":67.8},{"id":"tbl_04","tableNumber":4,"zoneId":"zone_main","seats":2,"shape":"SQUARE","status":"RESERVED","x":60,"y":220,"width":60,"height":60,"rotation":0,"currentOrderId":null,"waiter":null,"guestName":"Johnson","guestCount":2,"reservedTime":"19:00"},{"id":"tbl_05","tableNumber":5,"zoneId":"zone_main","seats":4,"shape":"ROUND","status":"OCCUPIED","x":200,"y":220,"width":70,"height":70,"rotation":0,"currentOrderId":"ord_011","waiter":"Jenny Wilson","guestName":null,"guestCount":3,"reservedTime":null,"occupiedAt":"2026-09-04T06:50:00Z","orderTotal":89.25},{"id":"tbl_06","tableNumber":6,"zoneId":"zone_main","seats":8,"shape":"RECTANGLE","status":"OCCUPIED","x":340,"y":210,"width":140,"height":60,"rotation":0,"currentOrderId":"ord_002","waiter":"Luca Ferretti","guestCount":6,"occupiedAt":"2026-09-04T06:40:00Z","orderTotal":124.5},{"id":"tbl_07","tableNumber":7,"zoneId":"zone_bar","seats":2,"shape":"SQUARE","status":"AVAILABLE","x":60,"y":80,"width":50,"height":50,"rotation":0,"currentOrderId":null,"waiter":null,"guestName":null,"guestCount":null,"reservedTime":null},{"id":"tbl_08","tableNumber":8,"zoneId":"zone_bar","seats":2,"shape":"SQUARE","status":"OCCUPIED","x":160,"y":80,"width":50,"height":50,"rotation":0,"currentOrderId":"ord_003","waiter":"Aisha Patel","guestCount":1,"occupiedAt":"2026-09-04T07:20:00Z","orderTotal":18.75},{"id":"tbl_09","tableNumber":9,"zoneId":"zone_bar","seats":2,"shape":"SQUARE","status":"AVAILABLE","x":260,"y":80,"width":50,"height":50,"rotation":0,"currentOrderId":null,"waiter":null,"guestName":null,"guestCount":null,"reservedTime":null},{"id":"tbl_10","tableNumber":10,"zoneId":"zone_bar","seats":2,"shape":"SQUARE","status":"BILLED","x":360,"y":80,"width":50,"height":50,"rotation":0,"currentOrderId":"ord_004","waiter":"Aisha Patel","guestCount":2,"occupiedAt":null,"orderTotal":34}],"activeZone":null}`,
		"rms_pos_data":    `{"currentOrderNumber":104,"currentTable":"12","orderType":"DINE_IN","guests":2,"tableDrafts":{},"cartStatus":{},"openTabs":{},"heldOrders":[]}`,
	}
	for k, v := range defaultSettings {
		if _, err := s.db.Exec(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`, k, v); err != nil {
			log.Println("[DB] Settings seed error for", k, ":", err)
		}
	}

	// Migrate legacy "Midnight" settings and items to "UJ Kitchen & Bar"
	s.db.Exec(`UPDATE settings SET value = 'UJ Kitchen & Bar' WHERE key = 'business_name' AND (value LIKE '%Midnight%' OR value = 'Restaurant')`)
	s.db.Exec(`UPDATE settings SET value = REPLACE(value, 'midnightservice.com', 'ujkitchen.com') WHERE value LIKE '%midnightservice.com%'`)
	s.db.Exec(`UPDATE settings SET value = 'info@ujkitchen.com' WHERE key = 'email' AND (value LIKE '%midnight%' OR value = 'info@example.com')`)
	s.db.Exec(`UPDATE staff SET email = REPLACE(email, '@midnight.com', '@ujkitchen.com') WHERE email LIKE '%@midnight.com'`)
	s.db.Exec(`UPDATE inventory SET name = 'Signature UJ Burger' WHERE item_id = 'item_burger_01'`)
	s.db.Exec(`UPDATE inventory SET name = 'UJ G&T Cocktail' WHERE item_id = 'item_gintonic_01'`)
	s.db.Exec(`UPDATE inventory SET name = 'UJ Negroni' WHERE item_id = 'cocktail_01'`)

	// Clean up poisoned scoped settingsByWorkspace keys so they don't overwrite workspace settings
	s.db.Exec(`DELETE FROM settings WHERE key IN ('RESTAURANT.settingsByWorkspace', 'BAR_GRILL.settingsByWorkspace', 'RESTAURANT.workspaces', 'BAR_GRILL.workspaces')`)
	// Clean up legacy "Midnight" bank details from BAR_GRILL so user changes take clean effect
	s.db.Exec(`UPDATE settings SET value = REPLACE(value, 'Midnight Service Ltd', 'UJ Bar & Grill Ltd') WHERE value LIKE '%Midnight Service Ltd%'`)
	s.db.Exec(`UPDATE settings SET value = REPLACE(value, 'Midnight Bank', 'Zenith Bank PLC') WHERE value LIKE '%Midnight Bank%'`)

	// Enforce STANDARD product_group and KITCHEN entity only for unscoped Exclusive items
	s.db.Exec(`UPDATE inventory SET product_group = 'STANDARD', entity_id = 'KITCHEN' WHERE (workspace_id = '' OR workspace_id IS NULL) AND entity_id = 'KITCHEN'`)

	// Restore soft drinks / water items to DRINKS if they were erroneously reverted to FOOD
	s.db.Exec(`UPDATE inventory SET product_group = 'DRINKS' WHERE (name LIKE '%7UP%' OR name LIKE '%7up%' OR name = 'Soft Drink (Can)' OR name LIKE '%San Pellegrino%' OR name LIKE '%Still Water%') AND product_group = 'FOOD'`)

	setupOrderCentricTables(s.db)

	log.Println("[DB] Seeded default staff members, inventory, and settings successfully")
	return nil
}

// ─────────────────────────────────────────────────────────────
//  Close
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) RawDB() *sql.DB {
	return s.db
}

func (s *sqliteDB) Close() {
	// Stop sync worker if running
	if s.syncDone != nil {
		close(s.syncDone)
	}
	if s.db != nil {
		_ = s.db.Close()
		log.Println("[DB] database closed")
	}
	// Re-encrypt the database file after closing.
	if s.encryptCleanup != nil {
		s.encryptCleanup()
	}
}

// ─────────────────────────────────────────────────────────────
//  Orders
// ─────────────────────────────────────────────────────────────

// insertOrderExec writes the orders row for order. It accepts both *sql.DB and
// *sql.Tx so PersistOrder and PersistOrderWithDeductions share one SQL statement.
func insertOrderExec(q interface {
	Exec(query string, args ...interface{}) (sql.Result, error)
	QueryRow(query string, args ...interface{}) *sql.Row
}, order *models.MasterOrder) error {
	orderTypeUpper := strings.ToUpper(order.OrderType)
	if order.TableID != "" && orderTypeUpper != "WALK_IN" && orderTypeUpper != "DELIVERY" && !strings.HasPrefix(order.TableID, "Walk-in-") && order.TableID != "Takeout" && order.TableID != "Delivery" {
		var exists int
		err := q.QueryRow(`SELECT 1 FROM tables WHERE id = ?`, order.TableID).Scan(&exists)
		if err == sql.ErrNoRows {
			clean := strings.TrimPrefix(strings.ToLower(order.TableID), "tbl_")
			clean = strings.TrimPrefix(clean, "table ")
			clean = strings.TrimPrefix(clean, "t")
			clean = strings.TrimLeft(clean, "-_ ")
			clean = strings.TrimLeft(clean, "0")
			if clean == "" {
				clean = "0"
			}
			var resolvedID string
			resolveErr := q.QueryRow(`SELECT id FROM tables WHERE (table_number = ? OR id = ?) AND (workspace_id = ? OR ? = '') LIMIT 1`, clean, order.TableID, string(order.WorkspaceID), string(order.WorkspaceID)).Scan(&resolvedID)
			if resolveErr == nil && resolvedID != "" {
				order.TableID = resolvedID
			} else {
				// Resilient fallback: auto-register table so orders for custom or walk-in tables are never dropped
				tableLabel := order.TableLabel
				if tableLabel == "" {
					tableLabel = order.TableID
				}
				_, _ = q.Exec(`INSERT OR IGNORE INTO tables (id, table_number, label, seats, status, workspace_id) VALUES (?, ?, ?, 4, 'occupied', ?)`, order.TableID, clean, tableLabel, string(order.WorkspaceID))
			}
		} else if err != nil {
			return fmt.Errorf("database: verify table_id: %w", err)
		}
	}
	itemsJSON, err := json.Marshal(order.Items)
	if err != nil {
		return fmt.Errorf("database: marshal items: %w", err)
	}
	subJSON, err := json.Marshal(order.SubTickets)
	if err != nil {
		return fmt.Errorf("database: marshal subtickets: %w", err)
	}
	extraJSON, err := json.Marshal(order.ExtraCharges)
	if err != nil {
		extraJSON = []byte("[]")
	}

	var invDeducted int
	if order.InventoryDeducted {
		invDeducted = 1
	}
	_, err = q.Exec(`
		INSERT OR REPLACE INTO orders
			(order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, inventory_deducted, items_json, sub_tickets_json, extra_charges_json, extra_charges_total, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		order.OrderID, order.OrderNumber, order.OrderType, string(order.WorkspaceID), string(order.Source), order.TableID, order.TableLabel, order.Guests, order.WaiterName,
		order.Subtotal, order.Tax, order.Total, string(order.Status),
		order.ServerNotes, invDeducted,
		string(itemsJSON), string(subJSON),
		string(extraJSON), order.ExtraChargesTotal,
		order.CreatedAt.UTC().Format(time.RFC3339),
	)
	return err
}

func (s *sqliteDB) PersistOrder(order *models.MasterOrder) error {
	if err := s.persistOrderLocked(order); err != nil {
		return err
	}
	// Enqueue for D1 sync only after the mutex has been fully released — the manual
	// unlock/relock dance is gone so a panic inside the enqueue path can never leave
	// the lock held (enqueueSync recovers its own panics and must not run while locked).
	s.enqueueSync("orders", "INSERT", order)
	return nil
}

// persistOrderLocked writes the orders row while holding s.mu. The D1 sync enqueue
// is deliberately performed in the public wrapper above, after the lock is released.
func (s *sqliteDB) persistOrderLocked(order *models.MasterOrder) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return insertOrderExec(s.db, order)
}

// PersistOrderWithDeductions reserves inventory and persists an order inside one
// transaction. When any line cannot be fully covered (another terminal took the last
// unit) or the order write fails, the whole transaction rolls back so stock levels
// are unchanged and no order row is created.
func (s *sqliteDB) PersistOrderWithDeductions(order *models.MasterOrder, deductions []StockDeduction) error {
	updatedItems, err := s.persistOrderWithDeductionsLocked(order, deductions)
	if err != nil {
		return err
	}
	// Enqueue only after commit and after the mutex is released (enqueueSync takes
	// the lock itself and must never be called from a locked context).
	s.enqueueSync("orders", "INSERT", order)

	for _, item := range updatedItems {
		s.enqueueSync("inventory", "UPDATE", item)
	}
	return nil
}

func (s *sqliteDB) persistOrderWithDeductionsLocked(order *models.MasterOrder, deductions []StockDeduction) ([]models.InventoryRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback() //nolint:errcheck // rolled back on any error path

	var updatedItems []models.InventoryRecord

	for _, it := range deductions {
		if it.Quantity > 0 {
			res, err := tx.Exec(
				`UPDATE inventory SET quantity = quantity - ? WHERE item_id = ? AND quantity >= ?`,
				it.Quantity, it.ItemID, it.Quantity,
			)
			if err != nil {
				return nil, fmt.Errorf("deduct %s: %w", it.ItemID, err)
			}
			n, _ := res.RowsAffected()
			if n == 0 {
				var available float64
				qerr := tx.QueryRow(`SELECT quantity FROM inventory WHERE item_id = ?`, it.ItemID).Scan(&available)
				if qerr == sql.ErrNoRows {
					return nil, fmt.Errorf("%w: %s", ErrInventoryNotFound, it.ItemID)
				}
				return nil, &InsufficientStockError{ItemID: it.ItemID, Available: available, Requested: it.Quantity}
			}
		} else if it.Quantity < 0 {
			restockAmt := -it.Quantity
			res, err := tx.Exec(
				`UPDATE inventory SET quantity = quantity + ? WHERE item_id = ?`,
				restockAmt, it.ItemID,
			)
			if err != nil {
				return nil, fmt.Errorf("restock %s: %w", it.ItemID, err)
			}
			n, _ := res.RowsAffected()
			if n == 0 {
				return nil, fmt.Errorf("%w: %s", ErrInventoryNotFound, it.ItemID)
			}
		}

		// Fetch updated record for cloud sync
		var item models.InventoryRecord
		var isRaw int
		qerr := tx.QueryRow(`
			SELECT item_id, entity_id, product_group, IFNULL(menu_segment, ''), name, quantity, unit, low_stock_threshold,
				sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json,
				IFNULL(workspace_id, ''), IFNULL(last_restocked, '')
			FROM inventory WHERE item_id = ?`, it.ItemID).Scan(
			&item.ItemID, &item.EntityID, &item.ProductGroup, &item.MenuSegment, &item.Name, &item.Quantity, &item.Unit,
			&item.LowStockThreshold, &item.SKU, &item.CostPriceCents, &item.SellingPriceCents,
			&item.Image, &isRaw, &item.RecipeJSON, &item.WorkspaceID, &item.LastRestocked,
		)
		if qerr == nil {
			item.IsRawIngredient = isRaw == 1
			updatedItems = append(updatedItems, item)
		}
	}

	if err := insertOrderExec(tx, order); err != nil {
		return nil, err
	}
	return updatedItems, tx.Commit()
}

func (s *sqliteDB) ListOrders() ([]models.MasterOrder, error) {
	rows, err := s.db.Query(`
		SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, inventory_deducted, items_json, sub_tickets_json, IFNULL(extra_charges_json, '[]'), IFNULL(extra_charges_total, 0.0), created_at
		FROM orders ORDER BY created_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var orders []models.MasterOrder
	for rows.Next() {
		var o models.MasterOrder
		var wsID, src, tableID, tableLabel, status, serverNotes, itemsJSON, subJSON, extraJSON, createdAt, orderType, waiterName string
		var orderNumber, guests int
		var extraTotal float64
		var invDeducted bool
		if err := rows.Scan(&o.OrderID, &orderNumber, &orderType, &wsID, &src, &tableID, &tableLabel, &guests, &waiterName, &o.Subtotal, &o.Tax, &o.Total,
			&status, &serverNotes, &invDeducted, &itemsJSON, &subJSON, &extraJSON, &extraTotal, &createdAt); err != nil {
			return nil, err
		}
		o.InventoryDeducted = invDeducted
		o.WorkspaceID = models.WorkspaceID(wsID)
		o.OrderNumber = orderNumber
		o.OrderType = orderType
		o.TableLabel = tableLabel
		o.Guests = guests
		o.WaiterName = waiterName
		o.Source = models.OrderSource(src)
		o.TableID = tableID
		o.Status = models.OrderStatus(status)
		o.ServerNotes = serverNotes
		o.ExtraChargesTotal = extraTotal
		// Backfill table_label for old orders saved without it
		if o.TableLabel == "" && o.OrderType == "DINE_IN" && tableID != "" &&
			tableID != "Takeout" && !strings.HasPrefix(strings.ToLower(tableID), "walk-in") {
			var tblNum int
			if lookupErr := s.db.QueryRow(`SELECT table_number FROM tables WHERE id = ?`, tableID).Scan(&tblNum); lookupErr == nil && tblNum > 0 {
				o.TableLabel = fmt.Sprintf("Table %02d", tblNum)
			}
		}
		_ = json.Unmarshal([]byte(itemsJSON), &o.Items)
		_ = json.Unmarshal([]byte(subJSON), &o.SubTickets)
		_ = json.Unmarshal([]byte(extraJSON), &o.ExtraCharges)
		o.CreatedAt, _ = time.Parse(time.RFC3339, createdAt)
		orders = append(orders, o)
	}
	return orders, rows.Err()
}

func (s *sqliteDB) ListOrdersByWorkspace(workspaceID string) ([]models.MasterOrder, error) {
	rows, err := s.db.Query(`
		SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, inventory_deducted, items_json, sub_tickets_json, IFNULL(extra_charges_json, '[]'), IFNULL(extra_charges_total, 0.0), created_at
		FROM orders WHERE workspace_id = ? ORDER BY created_at DESC`, workspaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var orders []models.MasterOrder
	for rows.Next() {
		var o models.MasterOrder
		var wsID, src, tableID, tableLabel, status, serverNotes, itemsJSON, subJSON, extraJSON, createdAt, orderType, waiterName string
		var orderNumber, guests int
		var extraTotal float64
		var invDeducted bool
		if err := rows.Scan(&o.OrderID, &orderNumber, &orderType, &wsID, &src, &tableID, &tableLabel, &guests, &waiterName, &o.Subtotal, &o.Tax, &o.Total,
			&status, &serverNotes, &invDeducted, &itemsJSON, &subJSON, &extraJSON, &extraTotal, &createdAt); err != nil {
			return nil, err
		}
		o.InventoryDeducted = invDeducted
		o.WorkspaceID = models.WorkspaceID(wsID)
		o.OrderNumber = orderNumber
		o.OrderType = orderType
		o.TableLabel = tableLabel
		o.Guests = guests
		o.WaiterName = waiterName
		o.Source = models.OrderSource(src)
		o.TableID = tableID
		o.Status = models.OrderStatus(status)
		o.ServerNotes = serverNotes
		o.ExtraChargesTotal = extraTotal
		// Backfill table_label for old orders saved without it
		if o.TableLabel == "" && o.OrderType == "DINE_IN" && tableID != "" &&
			tableID != "Takeout" && !strings.HasPrefix(strings.ToLower(tableID), "walk-in") {
			var tblNum int
			if lookupErr := s.db.QueryRow(`SELECT table_number FROM tables WHERE id = ?`, tableID).Scan(&tblNum); lookupErr == nil && tblNum > 0 {
				o.TableLabel = fmt.Sprintf("Table %02d", tblNum)
			}
		}
		_ = json.Unmarshal([]byte(itemsJSON), &o.Items)
		_ = json.Unmarshal([]byte(subJSON), &o.SubTickets)
		_ = json.Unmarshal([]byte(extraJSON), &o.ExtraCharges)
		o.CreatedAt, _ = time.Parse(time.RFC3339, createdAt)
		orders = append(orders, o)
	}
	return orders, rows.Err()
}

func (s *sqliteDB) ListOrdersScoped(scopeWorkspace string, isKitchen bool) ([]models.MasterOrder, error) {
	var query string
	var args []interface{}

	if scopeWorkspace == "" && !isKitchen {
		// Global scope: return all orders
		query = `
			SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, items_json, sub_tickets_json, IFNULL(extra_charges_json, '[]'), IFNULL(extra_charges_total, 0.0), created_at
			FROM orders ORDER BY created_at DESC`
	} else if isKitchen {
		// Kitchen scope: return orders that have STANDARD (formerly EXCLUSIVE) product_group items
		// Match both 'STANDARD' (new) and 'EXCLUSIVE' (legacy) for backward compatibility
		query = `
			SELECT DISTINCT o.order_id, o.order_number, o.order_type, o.workspace_id, o.source, o.table_id, o.table_label, o.guests, o.waiter_name, o.subtotal, o.tax, o.total, o.status, o.server_notes, o.items_json, o.sub_tickets_json, IFNULL(o.extra_charges_json, '[]'), IFNULL(o.extra_charges_total, 0.0), o.created_at
			FROM orders o
			WHERE o.workspace_id IN (?, '')
			   OR o.items_json LIKE '%"product_group":"STANDARD"%'
			   OR o.items_json LIKE '%"product_group":"EXCLUSIVE"%'
			ORDER BY o.created_at DESC`
		args = append(args, scopeWorkspace)
	} else {
		// Workspace scope: return only orders from that workspace
		query = `
			SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, items_json, sub_tickets_json, IFNULL(extra_charges_json, '[]'), IFNULL(extra_charges_total, 0.0), created_at
			FROM orders WHERE workspace_id = ? ORDER BY created_at DESC`
		args = append(args, scopeWorkspace)
	}

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var orders []models.MasterOrder
	for rows.Next() {
		var o models.MasterOrder
		var wsID, src, tableID, tableLabel, status, serverNotes, itemsJSON, subJSON, extraJSON, createdAt, orderType, waiterName string
		var orderNumber, guests int
		var extraTotal float64
		if err := rows.Scan(&o.OrderID, &orderNumber, &orderType, &wsID, &src, &tableID, &tableLabel, &guests, &waiterName, &o.Subtotal, &o.Tax, &o.Total,
			&status, &serverNotes, &itemsJSON, &subJSON, &extraJSON, &extraTotal, &createdAt); err != nil {
			return nil, err
		}
		o.WorkspaceID = models.WorkspaceID(wsID)
		o.OrderNumber = orderNumber
		o.OrderType = orderType
		o.TableLabel = tableLabel
		o.Guests = guests
		o.WaiterName = waiterName
		o.Source = models.OrderSource(src)
		o.TableID = tableID
		o.Status = models.OrderStatus(status)
		o.ServerNotes = serverNotes
		o.ExtraChargesTotal = extraTotal
		_ = json.Unmarshal([]byte(itemsJSON), &o.Items)
		_ = json.Unmarshal([]byte(subJSON), &o.SubTickets)
		_ = json.Unmarshal([]byte(extraJSON), &o.ExtraCharges)
		o.CreatedAt, _ = time.Parse(time.RFC3339, createdAt)
		// Backfill table_label for old orders saved without it
		if o.TableLabel == "" && o.OrderType == "DINE_IN" && tableID != "" &&
			tableID != "Takeout" && !strings.HasPrefix(strings.ToLower(tableID), "walk-in") {
			var tblNum int
			if lookupErr := s.db.QueryRow(`SELECT table_number FROM tables WHERE id = ?`, tableID).Scan(&tblNum); lookupErr == nil && tblNum > 0 {
				o.TableLabel = fmt.Sprintf("Table %02d", tblNum)
			}
		}
		orders = append(orders, o)
	}
	return orders, rows.Err()
}

func (s *sqliteDB) GetOrderWorkspaceID(orderID string) (string, error) {
	var workspaceID string
	err := s.db.QueryRow(`SELECT workspace_id FROM orders WHERE order_id = ?`, orderID).Scan(&workspaceID)
	if err == sql.ErrNoRows {
		return "", ErrOrderNotFound
	}
	if err != nil {
		return "", err
	}
	return workspaceID, nil
}

func (s *sqliteDB) GetOrder(orderID string) (*models.MasterOrder, error) {
	var o models.MasterOrder
	var wsID, src, tableID, tableLabel, status, serverNotes, itemsJSON, subJSON, extraJSON, createdAt, orderType, waiterName string
	var orderNumber, guests int
	var extraTotal float64
	var invDeducted bool
	err := s.db.QueryRow(`
		SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, inventory_deducted, items_json, sub_tickets_json, IFNULL(extra_charges_json, '[]'), IFNULL(extra_charges_total, 0.0), created_at
		FROM orders WHERE order_id=?`, orderID).Scan(
		&o.OrderID, &orderNumber, &orderType, &wsID, &src, &tableID, &tableLabel, &guests, &waiterName, &o.Subtotal, &o.Tax, &o.Total,
		&status, &serverNotes, &invDeducted, &itemsJSON, &subJSON, &extraJSON, &extraTotal, &createdAt,
	)
	if err == sql.ErrNoRows {
		return nil, ErrOrderNotFound
	}
	if err != nil {
		return nil, err
	}
	o.InventoryDeducted = invDeducted
	o.WorkspaceID = models.WorkspaceID(wsID)
	o.OrderNumber = orderNumber
	o.OrderType = orderType
	o.TableLabel = tableLabel
	o.Guests = guests
	o.WaiterName = waiterName
	o.Source = models.OrderSource(src)
	o.TableID = tableID
	o.Status = models.OrderStatus(status)
	o.ServerNotes = serverNotes
	o.ExtraChargesTotal = extraTotal
	_ = json.Unmarshal([]byte(itemsJSON), &o.Items)
	_ = json.Unmarshal([]byte(subJSON), &o.SubTickets)
	_ = json.Unmarshal([]byte(extraJSON), &o.ExtraCharges)
	o.CreatedAt, _ = time.Parse(time.RFC3339, createdAt)
	return &o, nil
}

func (s *sqliteDB) UpdateOrderExtraCharges(orderID string, charges []models.ExtraCharge, extraTotal, newTotal float64) error {
	b, _ := json.Marshal(charges)
	s.mu.Lock()
	res, err := s.db.Exec(`UPDATE orders SET extra_charges_json=?, extra_charges_total=?, total=? WHERE order_id=?`, string(b), extraTotal, newTotal, orderID)
	s.mu.Unlock()

	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("%w: %s", ErrOrderNotFound, orderID)
	}

	o, err := s.GetOrder(orderID)
	if err == nil && o != nil {
		s.enqueueSync("orders", "UPDATE", o)
	}
	return nil
}

func (s *sqliteDB) UpdateOrderItemsAndCharges(orderID string, items []models.OrderItem, subtotal, tax float64, charges []models.ExtraCharge, extraTotal, newTotal float64) error {
	itemsJSON, _ := json.Marshal(items)
	chargesJSON, _ := json.Marshal(charges)
	s.mu.Lock()
	res, err := s.db.Exec(`UPDATE orders SET items_json=?, subtotal=?, tax=?, extra_charges_json=?, extra_charges_total=?, total=? WHERE order_id=?`,
		string(itemsJSON), subtotal, tax, string(chargesJSON), extraTotal, newTotal, orderID)
	s.mu.Unlock()

	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("%w: %s", ErrOrderNotFound, orderID)
	}

	o, err := s.GetOrder(orderID)
	if err == nil && o != nil {
		s.enqueueSync("orders", "UPDATE", o)
	}
	return nil
}

func (s *sqliteDB) UpdateOrderNotes(orderID, notes string) error {
	var o models.MasterOrder
	if err := s.updateOrderNotesLocked(orderID, notes, &o); err != nil {
		return err
	}
	// Enqueue for D1 sync (async, non-blocking) — the mutex is released by the time
	// the locked helper returns, so no manual unlock/relock is needed here.
	s.enqueueSync("orders", "UPDATE", &o)
	return nil
}

func (s *sqliteDB) updateOrderNotesLocked(orderID, notes string, o *models.MasterOrder) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	res, err := s.db.Exec(`UPDATE orders SET server_notes=? WHERE order_id=?`, notes, orderID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("%w: %s", ErrOrderNotFound, orderID)
	}

	// Re-read the full row so the sync payload keeps every D1 column in sync
	// (INSERT OR REPLACE would wipe columns omitted from the payload).
	var wsID, src, tableID, tableLabel, status, serverNotes, itemsJSON, subJSON, createdAt, orderType, waiterName string
	var orderNumber, guests int
	err = s.db.QueryRow(`
		SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, items_json, sub_tickets_json, created_at
		FROM orders WHERE order_id=?`, orderID).Scan(
		&o.OrderID, &orderNumber, &orderType, &wsID, &src, &tableID, &tableLabel, &guests, &waiterName, &o.Subtotal, &o.Tax, &o.Total,
		&status, &serverNotes, &itemsJSON, &subJSON, &createdAt,
	)
	if err != nil {
		return err
	}
	o.WorkspaceID = models.WorkspaceID(wsID)
	o.OrderNumber = orderNumber
	o.OrderType = orderType
	o.TableLabel = tableLabel
	o.Guests = guests
	o.WaiterName = waiterName
	o.Source = models.OrderSource(src)
	o.TableID = tableID
	o.Status = models.OrderStatus(status)
	o.ServerNotes = serverNotes
	_ = json.Unmarshal([]byte(itemsJSON), &o.Items)
	_ = json.Unmarshal([]byte(subJSON), &o.SubTickets)
	o.CreatedAt, _ = time.Parse(time.RFC3339, createdAt)
	return nil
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
	var o models.MasterOrder
	if err := s.cancelOrderLocked(orderID, &o); err != nil {
		return err
	}
	// Enqueue for D1 sync (async, non-blocking) — the mutex is released by the time
	// the locked helper returns, so no manual unlock/relock is needed here.
	s.enqueueSync("orders", "UPDATE", &o)
	return nil
}

func (s *sqliteDB) UpdateOrderStatus(orderID string, status models.OrderStatus) error {
	s.mu.Lock()
	res, err := s.db.Exec(`UPDATE orders SET status=? WHERE order_id=?`, string(status), orderID)
	s.mu.Unlock()

	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return fmt.Errorf("order %s not found", orderID)
	}

	o, err := s.GetOrder(orderID)
	if err == nil && o != nil {
		s.enqueueSync("orders", "UPDATE", o)
	}
	return nil
}

func (s *sqliteDB) cancelOrderLocked(orderID string, o *models.MasterOrder) error {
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

	// Re-read the full row so the sync payload keeps every D1 column in sync
	// (INSERT OR REPLACE would wipe columns omitted from the payload).
	var wsID, src, tableID, tableLabel, status, serverNotes, itemsJSON, subJSON2, extraJSON, createdAt, orderType, waiterName string
	var orderNumber, guests int
	var extraTotal float64
	err = s.db.QueryRow(`
		SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, items_json, sub_tickets_json, IFNULL(extra_charges_json, '[]'), IFNULL(extra_charges_total, 0.0), created_at
		FROM orders WHERE order_id=?`, orderID).Scan(
		&o.OrderID, &orderNumber, &orderType, &wsID, &src, &tableID, &tableLabel, &guests, &waiterName, &o.Subtotal, &o.Tax, &o.Total,
		&status, &serverNotes, &itemsJSON, &subJSON2, &extraJSON, &extraTotal, &createdAt,
	)
	if err != nil {
		return err
	}
	o.WorkspaceID = models.WorkspaceID(wsID)
	o.OrderNumber = orderNumber
	o.OrderType = orderType
	o.TableLabel = tableLabel
	o.Guests = guests
	o.WaiterName = waiterName
	o.Source = models.OrderSource(src)
	o.TableID = tableID
	o.Status = models.OrderStatus(status)
	o.ServerNotes = serverNotes
	o.ExtraChargesTotal = extraTotal
	_ = json.Unmarshal([]byte(itemsJSON), &o.Items)
	_ = json.Unmarshal([]byte(subJSON2), &o.SubTickets)
	_ = json.Unmarshal([]byte(extraJSON), &o.ExtraCharges)
	o.CreatedAt, _ = time.Parse(time.RFC3339, createdAt)
	return nil
}

// ─────────────────────────────────────────────────────────────
//  Inventory
// ─────────────────────────────────────────────────────────────

const inventorySelectCols = `item_id, entity_id, product_group, IFNULL(menu_segment, ''), name, quantity, unit, low_stock_threshold, sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, IFNULL(workspace_id, ''), IFNULL(last_restocked, '')`

type inventoryScanner interface {
	Scan(dest ...interface{}) error
}

func scanInventoryRecord(row inventoryScanner) (models.InventoryRecord, error) {
	var item models.InventoryRecord
	var isRaw int
	err := row.Scan(
		&item.ItemID, &item.EntityID, &item.ProductGroup, &item.MenuSegment, &item.Name, &item.Quantity, &item.Unit,
		&item.LowStockThreshold, &item.SKU, &item.CostPriceCents,
		&item.SellingPriceCents, &item.Image, &isRaw, &item.RecipeJSON, &item.WorkspaceID, &item.LastRestocked,
	)
	if err != nil {
		return models.InventoryRecord{}, err
	}
	item.IsRawIngredient = isRaw == 1
	return item, nil
}

func (s *sqliteDB) scanInventoryRows(rows *sql.Rows) ([]models.InventoryRecord, error) {
	defer rows.Close()
	var items []models.InventoryRecord
	for rows.Next() {
		item, err := scanInventoryRecord(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, rows.Err()
}

func (s *sqliteDB) ListInventory() ([]models.InventoryRecord, error) {
	rows, err := s.db.Query(`SELECT ` + inventorySelectCols + ` FROM inventory ORDER BY name`)
	if err != nil {
		return nil, err
	}
	return s.scanInventoryRows(rows)
}

func (s *sqliteDB) ListInventoryByProductGroup(productGroup string) ([]models.InventoryRecord, error) {
	rows, err := s.db.Query(`SELECT `+inventorySelectCols+` FROM inventory WHERE product_group = ? ORDER BY name`, productGroup)
	if err != nil {
		return nil, err
	}
	return s.scanInventoryRows(rows)
}

func (s *sqliteDB) ListInventoryScoped(scopeWorkspace string, isKitchen bool) ([]models.InventoryRecord, error) {
	log.Printf("[DB] ListInventoryScoped: scopeWorkspace=%s, isKitchen=%v", scopeWorkspace, isKitchen)
	var query string
	var args []interface{}

	if scopeWorkspace == "" && !isKitchen {
		// Global scope: return all inventory
		query = `SELECT ` + inventorySelectCols + ` FROM inventory ORDER BY name`
	} else if isKitchen {
		// Kitchen scope: return EXCLUSIVE / STANDARD items + items from both workspaces
		query = `
			SELECT ` + inventorySelectCols + `
			FROM inventory
			WHERE product_group = 'STANDARD' OR product_group = 'EXCLUSIVE' OR workspace_id = ? OR workspace_id = ''
			ORDER BY name`
		args = append(args, scopeWorkspace)
	} else if scopeWorkspace == string(models.WorkspaceRestaurant) {
		// Restaurant workspace scope: strictly Restaurant items + shared (unscoped) Exclusive/Standard items
		query = `
			SELECT ` + inventorySelectCols + `
			FROM inventory
			WHERE workspace_id = 'RESTAURANT'
			   OR (
			     (workspace_id = '' OR workspace_id IS NULL)
			     AND (
			       product_group IN ('STANDARD', 'EXCLUSIVE')
			       OR entity_id = 'KITCHEN'
			       OR (entity_id = 'RESTAURANT' AND product_group IN ('FOOD', 'DRINKS', 'RAW_INGREDIENTS'))
			       OR (entity_id NOT IN ('BAR', 'GRILL', 'BAR_GRILL') AND product_group IN ('FOOD', 'DRINKS'))
			     )
			   )
			ORDER BY name`
	} else if scopeWorkspace == string(models.WorkspaceBarGrill) {
		// Bar & Grill workspace scope: strictly Bar & Grill items + shared (unscoped) Exclusive/Standard items
		query = `
			SELECT ` + inventorySelectCols + `
			FROM inventory
			WHERE workspace_id = 'BAR_GRILL'
			   OR (
			     (workspace_id = '' OR workspace_id IS NULL)
			     AND (
			       product_group IN ('STANDARD', 'EXCLUSIVE')
			       OR entity_id = 'KITCHEN'
			       OR (entity_id IN ('BAR', 'GRILL', 'BAR_GRILL') AND product_group IN ('BAR', 'GRILL', 'DRINKS', 'RAW_INGREDIENTS'))
			       OR (entity_id != 'RESTAURANT' AND product_group IN ('BAR', 'GRILL'))
			     )
			   )
			ORDER BY name`
	} else {
		query = `
			SELECT ` + inventorySelectCols + `
			FROM inventory
			WHERE workspace_id = ? OR workspace_id = ''
			ORDER BY name`
		args = append(args, scopeWorkspace)
	}

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	return s.scanInventoryRows(rows)
}

func (s *sqliteDB) UpsertInventory(item models.InventoryRecord) error {
	// Never persist negative stock — it only surfaces UI bugs and corrupts stock reports.
	if item.Quantity < 0 {
		item.Quantity = 0
	}
	// Validate prices:
	if item.CostPriceCents < 0 {
		return fmt.Errorf("cost_price cannot be negative")
	}
	// For sellable menu items, ensure selling price > 0 or fallback gracefully
	if !item.IsRawIngredient && item.SellingPriceCents <= 0 {
		if item.CostPriceCents > 0 {
			item.SellingPriceCents = int64(float64(item.CostPriceCents) * 1.5)
		} else {
			item.SellingPriceCents = 100
		}
	}
	if item.CostPriceCents <= 0 && item.SellingPriceCents > 0 {
		item.CostPriceCents = int64(float64(item.SellingPriceCents) * 0.5)
	}

	// Normalize workspace_id so workspace-specific items never leak across workspaces
	if item.WorkspaceID != string(models.WorkspaceRestaurant) && item.WorkspaceID != string(models.WorkspaceBarGrill) {
		if item.ProductGroup == models.ProductGroupStandard || string(item.ProductGroup) == "EXCLUSIVE" || item.EntityID == "KITCHEN" || item.EntityID == "EXCLUSIVE" {
			item.WorkspaceID = ""
		} else if item.EntityID == "BAR" || item.EntityID == "GRILL" || item.EntityID == "BAR_GRILL" || item.ProductGroup == models.ProductGroupBar || item.ProductGroup == models.ProductGroupGrill {
			item.WorkspaceID = string(models.WorkspaceBarGrill)
		} else if item.EntityID == "RESTAURANT" || item.ProductGroup == models.ProductGroupFood || item.ProductGroup == models.ProductGroupDrinks {
			item.WorkspaceID = string(models.WorkspaceRestaurant)
		}
	}

	item.MenuSegment = models.NormalizeMenuSegment(item.MenuSegment)
	item.LastRestocked = time.Now().Format(time.RFC3339)

	existing, err := s.GetInventoryItem(item.ItemID)
	if err := s.upsertInventoryLocked(item); err != nil {
		return err
	}

	if err == nil && existing != nil {
		delta := make(map[string]interface{})
		delta["item_id"] = item.ItemID
		if existing.EntityID != item.EntityID {
			delta["entity_id"] = item.EntityID
		}
		if existing.ProductGroup != item.ProductGroup {
			delta["product_group"] = item.ProductGroup
		}
		if existing.MenuSegment != item.MenuSegment {
			delta["menu_segment"] = item.MenuSegment
		}
		if existing.Name != item.Name {
			delta["name"] = item.Name
		}
		if existing.Quantity != item.Quantity {
			delta["delta_quantity"] = item.Quantity - existing.Quantity
		}
		if existing.Unit != item.Unit {
			delta["unit"] = item.Unit
		}
		if existing.LowStockThreshold != item.LowStockThreshold {
			delta["low_stock_threshold"] = item.LowStockThreshold
		}
		if existing.SKU != item.SKU {
			delta["sku"] = item.SKU
		}
		if existing.CostPriceCents != item.CostPriceCents {
			delta["cost_price_cents"] = item.CostPriceCents
		}
		if existing.SellingPriceCents != item.SellingPriceCents {
			delta["selling_price_cents"] = item.SellingPriceCents
		}
		if existing.Image != item.Image {
			delta["image"] = item.Image
		}
		if existing.IsRawIngredient != item.IsRawIngredient {
			delta["is_raw_ingredient"] = item.IsRawIngredient
		}
		if existing.RecipeJSON != item.RecipeJSON {
			delta["recipe_json"] = item.RecipeJSON
		}
		if existing.WorkspaceID != item.WorkspaceID {
			delta["workspace_id"] = item.WorkspaceID
		}

		if len(delta) > 1 {
			// Send the complete record, not a delta. The worker's INSERT
			// validation runs before ON CONFLICT and rejects partial rows that
			// omit NOT NULL columns such as name.
			s.enqueueSync("inventory", "UPDATE", item)
		}
	} else {
		s.enqueueSync("inventory", "INSERT", item)
	}

	return nil
}

func (s *sqliteDB) upsertInventoryLocked(item models.InventoryRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	isRaw := 0
	if item.IsRawIngredient {
		isRaw = 1
	}
	_, err := s.db.Exec(`
		INSERT OR REPLACE INTO inventory
			(item_id, entity_id, product_group, menu_segment, name, quantity, unit, low_stock_threshold,
			 sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, workspace_id, last_restocked)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		item.ItemID, item.EntityID, item.ProductGroup, item.MenuSegment, item.Name, item.Quantity, item.Unit, item.LowStockThreshold,
		item.SKU, item.CostPriceCents, item.SellingPriceCents, item.Image, isRaw, item.RecipeJSON, item.WorkspaceID, item.LastRestocked,
	)
	return err
}

func (s *sqliteDB) DeleteInventory(itemID string) error {
	if err := s.deleteInventoryLocked(itemID); err != nil {
		return err
	}
	// Enqueue for D1 sync (async, non-blocking) — the mutex is released by the time
	// the locked helper returns, so no manual unlock/relock is needed here.
	s.enqueueSync("inventory", "DELETE", map[string]string{"item_id": itemID})
	return nil
}

func (s *sqliteDB) deleteInventoryLocked(itemID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`DELETE FROM inventory WHERE item_id=?`, itemID)
	return err
}

func (s *sqliteDB) DeductInventory(itemID string, quantity float64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.deductLocked(itemID, quantity)
}

// deductLocked performs a single conditional deduction. It must be called with s.mu held.
// The UPDATE only matches rows whose remaining quantity can cover the request, so stock
// can never be driven below zero by a single deduction.
func (s *sqliteDB) deductLocked(itemID string, quantity float64) error {
	if quantity < 0 {
		return fmt.Errorf("inventory deduction quantity must be non-negative")
	}
	res, err := s.db.Exec(
		`UPDATE inventory SET quantity = quantity - ? WHERE item_id = ? AND quantity >= ?`,
		quantity, itemID, quantity,
	)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		// Distinguish "item vanished" from "not enough left" so callers can react.
		var available float64
		qerr := s.db.QueryRow(`SELECT quantity FROM inventory WHERE item_id = ?`, itemID).Scan(&available)
		if qerr == sql.ErrNoRows {
			return fmt.Errorf("%w: %s", ErrInventoryNotFound, itemID)
		}
		return &InsufficientStockError{ItemID: itemID, Available: available, Requested: quantity}
	}
	return nil
}

// DeductInventoryBatch reserves stock for an entire order inside one transaction.
// If any line cannot be fully covered (e.g. another terminal sold the last unit a
// millisecond earlier), the whole batch is rolled back and no stock changes at all.
func (s *sqliteDB) DeductInventoryBatch(items []StockDeduction) error {
	if len(items) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint:errcheck // rolled back on any error path

	var updatedItems []models.InventoryRecord

	for _, it := range items {
		if it.Quantity < 0 {
			return fmt.Errorf("inventory deduction quantity for %s must be non-negative", it.ItemID)
		}
		res, err := tx.Exec(
			`UPDATE inventory SET quantity = quantity - ? WHERE item_id = ? AND quantity >= ?`,
			it.Quantity, it.ItemID, it.Quantity,
		)
		if err != nil {
			return fmt.Errorf("deduct %s: %w", it.ItemID, err)
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			var available float64
			qerr := tx.QueryRow(`SELECT quantity FROM inventory WHERE item_id = ?`, it.ItemID).Scan(&available)
			if qerr == sql.ErrNoRows {
				return fmt.Errorf("%w: %s", ErrInventoryNotFound, it.ItemID)
			}
			return &InsufficientStockError{ItemID: it.ItemID, Available: available, Requested: it.Quantity}
		}

		// Fetch updated record for cloud sync
		if item, qerr := scanInventoryRecord(tx.QueryRow(`SELECT `+inventorySelectCols+` FROM inventory WHERE item_id = ?`, it.ItemID)); qerr == nil {
			updatedItems = append(updatedItems, item)
		}
	}

	if err := tx.Commit(); err != nil {
		return err
	}

	// Enqueue in a goroutine so it runs AFTER s.mu.Unlock() runs via defer.
	// This prevents a mutex deadlock since enqueueSync acquires the same lock.
	go func(records []models.InventoryRecord) {
		for _, item := range records {
			s.enqueueSync("inventory", "UPDATE", item)
		}
	}(updatedItems)

	return nil
}

// RestockInventoryBatch returns stock for an entire order inside one transaction.
func (s *sqliteDB) RestockInventoryBatch(items []StockDeduction) error {
	if len(items) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint:errcheck

	var updatedItems []models.InventoryRecord

	for _, it := range items {
		if it.Quantity < 0 {
			return fmt.Errorf("inventory restock quantity for %s must be non-negative", it.ItemID)
		}
		res, err := tx.Exec(
			`UPDATE inventory SET quantity = quantity + ? WHERE item_id = ?`,
			it.Quantity, it.ItemID,
		)
		if err != nil {
			return fmt.Errorf("restock %s: %w", it.ItemID, err)
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			// Item not found, could just ignore or return error. Returning error to be safe.
			return fmt.Errorf("%w: %s", ErrInventoryNotFound, it.ItemID)
		}

		// Fetch updated record for cloud sync
		if item, qerr := scanInventoryRecord(tx.QueryRow(`SELECT `+inventorySelectCols+` FROM inventory WHERE item_id = ?`, it.ItemID)); qerr == nil {
			updatedItems = append(updatedItems, item)
		}
	}

	if err := tx.Commit(); err != nil {
		return err
	}

	// Enqueue in a goroutine so it runs AFTER s.mu.Unlock() runs via defer.
	go func(records []models.InventoryRecord) {
		for _, item := range records {
			s.enqueueSync("inventory", "UPDATE", item)
		}
	}(updatedItems)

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

// workspaceSpecificKeys defines which setting keys can differ per workspace.
// Hardware core engine settings remain global, while store profile, CFD, and banking are scoped per workspace.
var workspaceSpecificKeys = map[string]bool{
	"tax_rate":                true,
	"tax_inclusive":           true,
	"printer":                 true,
	"kds_printer":             true,
	"receipt_header_message":  true,
	"receipt_footer_message":  true,
	"receipt_show_wifi":       true,
	"receipt_wifi_password":   true,
	"tables_visible":          true,
	"menu_config":             true,
	"operational_preferences": true,
	// Workspace-scoped store details, bank transfer details & business logo
	"business_name":      true,
	"businessName":       true,
	"phone":              true,
	"phone_number":       true,
	"email":              true,
	"address":            true,
	"bank_name":          true,
	"account_name":       true,
	"account_number":     true,
	"bankDetails":        true,
	"bank_details":       true,
	"bankAccounts":       true,
	"bank_accounts":      true,
	"business_logo":      true,
	"businessLogo":       true,
	"cfd":                true,
	"extraChargesConfig": true,
	// Note: workspaces and settingsByWorkspace MUST NOT be in workspaceSpecificKeys
	// because they are the root container for ALL workspaces, not a single workspace.
}

// GetSettingsScoped returns settings merged for the given workspace scope.
//   - All global (unprefixed) keys are returned as the base.
//   - Workspace-specific keys stored as "WORKSPACE_ID.key" are overlaid on top.
//   - Empty scopeWorkspace returns global keys and all workspace-prefixed keys (consolidated view).
func (s *sqliteDB) GetSettingsScoped(scopeWorkspace string) (map[string]interface{}, error) {
	rows, err := s.db.Query(`SELECT key, value FROM settings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	result := make(map[string]interface{})
	wsOverrides := make(map[string]interface{})
	scopeWorkspace = strings.ToUpper(strings.TrimSpace(scopeWorkspace))
	wsPrefix := ""
	if scopeWorkspace != "" {
		wsPrefix = scopeWorkspace + "."
	}

	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		var parsed interface{}
		if jsonErr := json.Unmarshal([]byte(v), &parsed); jsonErr != nil {
			parsed = v
		}

		// Always keep all keys in result so workspace-prefixed keys (e.g. RESTAURANT.cfd, BAR_GRILL.cfd)
		// are accessible to downstream logic
		result[k] = parsed

		if wsPrefix != "" && strings.HasPrefix(k, wsPrefix) {
			// Workspace-specific override: strip prefix, collect for overlay
			baseKey := strings.TrimPrefix(k, wsPrefix)
			wsOverrides[baseKey] = parsed
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Overlay workspace-specific values on top of globals for the requested workspace
	for k, v := range wsOverrides {
		if k != "settingsByWorkspace" && k != "workspaces" {
			result[k] = v
		}
	}

	// Ensure settingsByWorkspace map in result reflects the latest workspace overrides for all workspaces
	var sw map[string]interface{}
	if existing, ok := result["settingsByWorkspace"].(map[string]interface{}); ok {
		sw = existing
	} else {
		sw = make(map[string]interface{})
	}
	for _, ws := range []string{"RESTAURANT", "BAR_GRILL", "WHATSAPP"} {
		var wsMap map[string]interface{}
		if existingWs, okExisting := sw[ws].(map[string]interface{}); okExisting {
			wsMap = existingWs
		} else {
			wsMap = make(map[string]interface{})
		}
		if wsBlobVal, okBlob := result[ws+".settingsByWorkspace"]; okBlob {
			if wsBlobMap, okM := wsBlobVal.(map[string]interface{}); okM {
				if inner, okInner := wsBlobMap[ws].(map[string]interface{}); okInner {
					for ik, iv := range inner {
						wsMap[ik] = iv
					}
				} else {
					for ik, iv := range wsBlobMap {
						wsMap[ik] = iv
					}
				}
			}
		}
		if cfdVal, okCfd := result[ws+".cfd"]; okCfd {
			wsMap["cfd"] = cfdVal
		}
		if bdVal, okBd := result[ws+".bankDetails"]; okBd {
			wsMap["bankDetails"] = bdVal
		}
		ensureBankDetails := func() map[string]interface{} {
			if bd, ok := wsMap["bankDetails"].(map[string]interface{}); ok {
				return bd
			}
			bd := make(map[string]interface{})
			wsMap["bankDetails"] = bd
			return bd
		}
		if accNum, okNum := result[ws+".account_number"]; okNum {
			wsMap["accountNumber"] = accNum
			ensureBankDetails()["accountNumber"] = accNum
		}
		if bName, okName := result[ws+".bank_name"]; okName {
			wsMap["bankName"] = bName
			ensureBankDetails()["bankName"] = bName
		}
		if accName, okAccName := result[ws+".account_name"]; okAccName {
			wsMap["accountName"] = accName
			ensureBankDetails()["accountName"] = accName
		}
		if bName, okBn := result[ws+".businessName"]; okBn {
			wsMap["businessName"] = bName
		}
		if bName, okBn := result[ws+".business_name"]; okBn {
			wsMap["businessName"] = bName
		}
		if ph, okPh := result[ws+".phone"]; okPh {
			wsMap["phone"] = ph
		}
		if em, okEm := result[ws+".email"]; okEm {
			wsMap["email"] = em
		}
		if ad, okAd := result[ws+".address"]; okAd {
			wsMap["address"] = ad
		}
		if logo, okLogo := result[ws+".businessLogo"]; okLogo {
			wsMap["businessLogo"] = logo
		}
		if logo, okLogo := result[ws+".business_logo"]; okLogo {
			if logoStr, okStr := logo.(string); !okStr || logoStr != "" {
				wsMap["businessLogo"] = logo
			} else if existingLogo, _ := wsMap["businessLogo"].(string); existingLogo == "" {
				wsMap["businessLogo"] = logo
			}
		}
		if ecVal, okEc := result[ws+".extraChargesConfig"]; okEc {
			wsMap["extraChargesConfig"] = ecVal
		}
		sw[ws] = wsMap
	}
	result["settingsByWorkspace"] = sw
	syncEnabled := s.IsSyncEnabled()
	result["cloud_sync_enabled"] = syncEnabled
	if gMap, ok := result["global"].(map[string]interface{}); ok {
		gMap["cloud_sync_enabled"] = syncEnabled
	}

	log.Printf("[DB] GetSettingsScoped: scope=%q, total=%d keys (%d workspace overrides)", scopeWorkspace, len(result), len(wsOverrides))
	return result, nil
}

// UpdateSettingsScoped writes settings with workspace-prefix for workspace-specific keys,
// and writes globally for shared keys (hardware, printers, business profile, CFD).
// scopeWorkspace: empty = write all keys globally (consolidated view).
func (s *sqliteDB) UpdateSettingsScoped(scopeWorkspace string, settings map[string]interface{}) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	dbTx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer dbTx.Rollback() //nolint

	saveKey := func(key string, val interface{}) error {
		encoded, err := json.Marshal(val)
		if err != nil {
			return fmt.Errorf("settings: marshal %q: %w", key, err)
		}
		if _, err := dbTx.Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`, key, string(encoded)); err != nil {
			return err
		}
		return nil
	}

	// 1. Save top-level settings keys first (excluding container keys)
	syncEnabled := s.IsSyncEnabled()
	explicitKeys := make(map[string]bool, len(settings))
	for k, v := range settings {
		if k == "settingsByWorkspace" || k == "workspaces" || k == "cloud_sync_enabled" {
			continue
		}
		if k == "global" {
			if gMap, ok := v.(map[string]interface{}); ok {
				gMap["cloud_sync_enabled"] = syncEnabled
			}
		}
		storageKey := k
		if scopeWorkspace != "" && workspaceSpecificKeys[k] {
			storageKey = scopeWorkspace + "." + k
		}
		explicitKeys[storageKey] = true
		if err := saveKey(storageKey, v); err != nil {
			return err
		}
		// Keep camelCase/snake_case workspace profile aliases synchronized so a stale
		// sibling key (such as WS.business_logo == "") never shadows an updated value.
		if dot := strings.IndexByte(storageKey, '.'); dot > 0 {
			wsPrefix := storageKey[:dot]
			baseKey := storageKey[dot+1:]
			switch baseKey {
			case "business_logo":
				if _, has := settings[wsPrefix+".businessLogo"]; !has {
					_ = saveKey(wsPrefix+".businessLogo", v)
				}
			case "businessLogo":
				if _, has := settings[wsPrefix+".business_logo"]; !has {
					_ = saveKey(wsPrefix+".business_logo", v)
				}
			case "business_name":
				if _, has := settings[wsPrefix+".businessName"]; !has {
					_ = saveKey(wsPrefix+".businessName", v)
				}
			case "businessName":
				if _, has := settings[wsPrefix+".business_name"]; !has {
					_ = saveKey(wsPrefix+".business_name", v)
				}
			}
		}
	}

	// 2. Explode settingsByWorkspace / workspaces so individual workspace keys are authoritative
	for _, containerKey := range []string{"settingsByWorkspace", "workspaces"} {
		if v, exists := settings[containerKey]; exists {
			if err := saveKey(containerKey, v); err != nil {
				return err
			}
			if sw, ok := v.(map[string]interface{}); ok {
				for wsKey, wsVal := range sw {
					wsMap, okMap := wsVal.(map[string]interface{})
					if !okMap {
						continue
					}
					for prop, propVal := range wsMap {
						if workspaceSpecificKeys[prop] {
							if err := saveKey(wsKey+"."+prop, propVal); err != nil {
								return err
							}
							switch prop {
							case "businessLogo":
								if !explicitKeys[wsKey+".business_logo"] {
									if err := saveKey(wsKey+".business_logo", propVal); err != nil {
										return err
									}
								}
							case "businessName":
								if !explicitKeys[wsKey+".business_name"] {
									if err := saveKey(wsKey+".business_name", propVal); err != nil {
										return err
									}
								}
							}
						}
					}
					if bd, okBd := wsMap["bankDetails"].(map[string]interface{}); okBd {
						if err := saveKey(wsKey+".bankDetails", bd); err != nil {
							return err
						}
						if bName, ok := bd["bankName"]; ok {
							_ = saveKey(wsKey+".bank_name", bName)
						}
						if accNum, ok := bd["accountNumber"]; ok {
							_ = saveKey(wsKey+".account_number", accNum)
						}
						if accName, ok := bd["accountName"]; ok {
							_ = saveKey(wsKey+".account_name", accName)
						}
					}
					if cfdVal, okCfd := wsMap["cfd"].(map[string]interface{}); okCfd {
						if err := saveKey(wsKey+".cfd", cfdVal); err != nil {
							return err
						}
						// Only backfill bankDetails from cfd.bankAccounts[0] if explicit bankDetails were not sent
						// (or have empty fields), so stale CFD defaults never overwrite freshly edited bank details.
						existingBd, _ := wsMap["bankDetails"].(map[string]interface{})
						bdHasNumber := strings.TrimSpace(fmt.Sprintf("%v", existingBd["accountNumber"])) != "" && existingBd["accountNumber"] != nil
						bdHasBank := strings.TrimSpace(fmt.Sprintf("%v", existingBd["bankName"])) != "" && existingBd["bankName"] != nil
						if !bdHasNumber && !bdHasBank {
							if bAccs, okAccs := cfdVal["bankAccounts"].([]interface{}); okAccs && len(bAccs) > 0 {
								if firstAcc, okFirst := bAccs[0].(map[string]interface{}); okFirst {
									primaryBd := map[string]interface{}{
										"bankName":      firstAcc["bankName"],
										"accountNumber": firstAcc["accountNumber"],
										"accountName":   firstAcc["accountName"],
									}
									_ = saveKey(wsKey+".bankDetails", primaryBd)
									_ = saveKey(wsKey+".bank_name", firstAcc["bankName"])
									_ = saveKey(wsKey+".account_number", firstAcc["accountNumber"])
									_ = saveKey(wsKey+".account_name", firstAcc["accountName"])
								}
							}
						}
					}
				}
			}
		}
	}
	return dbTx.Commit()
}

// ─────────────────────────────────────────────────────────────
//  Auth
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) AuthenticateByPin(username, pin string) (string, error) {
	username = strings.TrimSpace(username)
	pin = strings.TrimSpace(pin)
	if pin == "" {
		return "", fmt.Errorf("authentication failed: empty PIN")
	}

	// ── FAST PATH: Direct indexed match on staff.pin_plain ──
	// In SQLite, staff rows store pin_plain. Checking pin_plain directly is an instant (<1ms) operation
	// that bypasses the 300ms+ bcrypt calculation.
	if username != "" {
		var id, role, status string
		err := s.db.QueryRow(
			`SELECT id, role, status FROM staff WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND pin_plain=? LIMIT 1`,
			username, pin,
		).Scan(&id, &role, &status)
		if err == nil {
			if status != "active" {
				return "", fmt.Errorf("ACCOUNT_INACTIVE: Your account is inactive. Please contact the administrator.")
			}
			return id + ":" + role, nil
		}
	} else {
		var id, role, status string
		err := s.db.QueryRow(
			`SELECT id, role, status FROM staff WHERE pin_plain=? AND status='active' LIMIT 1`,
			pin,
		).Scan(&id, &role, &status)
		if err == nil {
			return id + ":" + role, nil
		}
	}

	// Check if this PIN matches an inactive staff member via pin_plain
	var inactID string
	errInact := s.db.QueryRow(
		`SELECT id FROM staff WHERE pin_plain=? AND status!='active' LIMIT 1`,
		pin,
	).Scan(&inactID)
	if errInact == nil {
		return "", fmt.Errorf("ACCOUNT_INACTIVE: Your account is inactive. Please contact the administrator.")
	}

	// ── SLOW FALLBACK: Only for legacy accounts with pin_hash where pin_plain is empty or didn't match ──
	tried := map[string]bool{}
	verifyPIN := func(pinHash, pinPlain, candidatePin string) bool {
		if pinPlain != "" && pinPlain == candidatePin {
			return true
		}
		if pinHash != "" {
			if tried[pinHash] {
				return false
			}
			tried[pinHash] = true
			sum := sha256.Sum256([]byte(pinHash + "\x00" + candidatePin))
			key := string(sum[:])
			if _, ok := pinVerifiedCache.Load(key); ok {
				return true
			}
			if bcrypt.CompareHashAndPassword([]byte(pinHash), []byte(candidatePin)) == nil {
				pinVerifiedCache.Store(key, struct{}{})
				return true
			}
		}
		return pinPlain == candidatePin
	}

	var id, pinHash, pinPlain, role string

	// Try 1: lookup by name if provided
	if username != "" {
		err := s.db.QueryRow(
			`SELECT id, pin_hash, pin_plain, role FROM staff WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND status='active'`, username,
		).Scan(&id, &pinHash, &pinPlain, &role)
		if err == nil && verifyPIN(pinHash, pinPlain, pin) {
			return id + ":" + role, nil
		}
	}

	// Try 2: scan active staff with pin_hash
	rows, qerr := s.db.Query(`SELECT id, pin_hash, pin_plain, role FROM staff WHERE status='active' AND pin_hash!=''`)
	if qerr == nil {
		defer rows.Close()
		for rows.Next() {
			var rID, rPinHash, rPinPlain, rRole string
			if rows.Scan(&rID, &rPinHash, &rPinPlain, &rRole) == nil {
				if verifyPIN(rPinHash, rPinPlain, pin) {
					return rID + ":" + rRole, nil
				}
			}
		}
	}

	// Try 3: Check inactive staff with pin_hash
	rowsIn, qerrIn := s.db.Query(`SELECT id, pin_hash, pin_plain FROM staff WHERE status!='active' AND pin_hash!=''`)
	if qerrIn == nil {
		defer rowsIn.Close()
		for rowsIn.Next() {
			var rID, rPinHash, rPinPlain string
			if rowsIn.Scan(&rID, &rPinHash, &rPinPlain) == nil {
				if verifyPIN(rPinHash, rPinPlain, pin) {
					return "", fmt.Errorf("ACCOUNT_INACTIVE: Your account is inactive. Please contact the administrator.")
				}
			}
		}
	}

	return "", fmt.Errorf("authentication failed: invalid PIN")
}

// AuthenticateByFingerprint handles hardware scanner matches
// AuthenticateManagerByPin checks if a PIN matches an active MANAGER, ADMIN, or SUPERADMIN.
func (s *sqliteDB) AuthenticateManagerByPin(pin string) (*models.StaffEmployee, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	pin = strings.TrimSpace(pin)
	if pin == "" {
		return nil, fmt.Errorf("manager auth failed: empty PIN")
	}

	// Fast Path: Direct query by pin_plain on active manager / superadmin
	var id, name, role, workspaceID string
	err := s.db.QueryRow(
		`SELECT id, name, role, workspace_id FROM staff 
		 WHERE pin_plain = ? AND status = 'active' AND role IN ('SUPERADMIN', 'ADMIN', 'MANAGER') 
		 LIMIT 1`, pin,
	).Scan(&id, &name, &role, &workspaceID)
	if err == nil {
		return &models.StaffEmployee{
			ID:          id,
			Name:        name,
			Role:        role,
			WorkspaceID: workspaceID,
		}, nil
	}

	// Fallback for bcrypt hashes
	rows, err := s.db.Query(`SELECT id, name, role, workspace_id, pin_hash, pin_plain FROM staff WHERE status='active' AND role IN ('SUPERADMIN', 'ADMIN', 'MANAGER') AND pin_hash != ''`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var rID, rName, rRole, rWorkspaceID, pinHash, pinPlain string
		if err := rows.Scan(&rID, &rName, &rRole, &rWorkspaceID, &pinHash, &pinPlain); err != nil {
			continue
		}
		if pinPlain == pin || (pinHash != "" && bcrypt.CompareHashAndPassword([]byte(pinHash), []byte(pin)) == nil) {
			return &models.StaffEmployee{
				ID:          rID,
				Name:        rName,
				Role:        rRole,
				WorkspaceID: rWorkspaceID,
			}, nil
		}
	}
	return nil, fmt.Errorf("manager auth failed")
}

func (s *sqliteDB) RecordManagerOverride(managerID, operatorID, workspaceID, action, context string) error {
	id := fmt.Sprintf("ovr_%d", time.Now().UnixNano())
	_, err := s.db.Exec(`
		INSERT INTO manager_overrides (id, timestamp, manager_id, operator_id, workspace_id, action, context)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
		id, time.Now().UnixMilli(), managerID, operatorID, workspaceID, action, context)
	return err
}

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

// scheduledShift is one roster entry, normalised out of whichever storage the
// schedule currently lives in (the `roster` table or the settings blob).
type scheduledShift struct {
	ID        string
	StaffID   string
	Date      string // YYYY-MM-DD
	StartTime string // HH:MM
	EndTime   string // HH:MM
	Label     string
}

// rosterShiftsFromSettings reads the schedule the roster editor writes to
// settings["rms_roster_data"]. This is the authoritative source when the SQL
// `roster` table has not been populated yet (it starts empty on a fresh install).
func (s *sqliteDB) rosterShiftsFromSettings() []scheduledShift {
	settings, err := s.GetSettings()
	if err != nil || settings == nil {
		return nil
	}

	rosterVal, exists := settings["rms_roster_data"]
	if !exists || rosterVal == nil {
		return nil
	}

	var rosterRaw []byte
	switch v := rosterVal.(type) {
	case string:
		rosterRaw = []byte(v)
	case []byte:
		rosterRaw = v
	default:
		if b, err := json.Marshal(v); err == nil {
			rosterRaw = b
		}
	}

	if len(rosterRaw) == 0 {
		return nil
	}

	type rosterShiftJSON struct {
		ID         string `json:"id"`
		EmployeeID string `json:"employeeId"`
		Date       string `json:"date"`
		StartTime  string `json:"startTime"`
		EndTime    string `json:"endTime"`
		ShiftLabel string `json:"shiftLabel"`
	}
	var rosterData struct {
		Schedule           []rosterShiftJSON            `json:"schedule"`
		RostersByWorkspace map[string][]rosterShiftJSON `json:"rostersByWorkspace"`
	}

	if err := json.Unmarshal(rosterRaw, &rosterData); err != nil {
		return nil
	}

	out := make([]scheduledShift, 0, len(rosterData.Schedule))
	seen := make(map[string]bool, len(rosterData.Schedule))
	appendShift := func(sh rosterShiftJSON) {
		if sh.Date == "" || sh.StartTime == "" || sh.EndTime == "" {
			return
		}
		id := sh.ID
		if id == "" {
			// Entries without an id still need a stable PK for the mirror table.
			id = fmt.Sprintf("roster_%s_%s_%s_%s", sh.EmployeeID, sh.Date, sh.StartTime, sh.EndTime)
		}
		dedupKey := id + "|" + sh.EmployeeID + "|" + sh.Date + "|" + sh.StartTime + "|" + sh.EndTime
		if seen[dedupKey] {
			return
		}
		seen[dedupKey] = true
		out = append(out, scheduledShift{
			ID:        id,
			StaffID:   sh.EmployeeID,
			Date:      sh.Date,
			StartTime: sh.StartTime,
			EndTime:   sh.EndTime,
			Label:     sh.ShiftLabel,
		})
	}
	for _, sh := range rosterData.Schedule {
		appendShift(sh)
	}
	for _, list := range rosterData.RostersByWorkspace {
		for _, sh := range list {
			appendShift(sh)
		}
	}
	return out
}

// rosterShiftsForStaff returns the staff member's scheduled shifts on the given
// dates.
//
// settings["rms_roster_data"] is the authority: it is the only thing the roster
// editor ever writes, and it can change at any moment. The SQL `roster` table is
// consulted ONLY as a fallback for databases where nothing has been published to
// settings yet. It is deliberately never written here — a derived cache with no
// invalidation would let a stale shift keep granting (or refusing) login after a
// manager edited the roster, which is worse than the extra read.
func (s *sqliteDB) rosterShiftsForStaff(staffID string, dates []string) []scheduledShift {
	if staffID == "" || len(dates) == 0 {
		return nil
	}

	want := make(map[string]bool, len(dates))
	for _, d := range dates {
		want[d] = true
	}

	// 1. The published schedule (authoritative, always current).
	var published []scheduledShift
	for _, sh := range s.rosterShiftsFromSettings() {
		if sh.StaffID == staffID && want[sh.Date] {
			published = append(published, sh)
		}
	}
	if len(published) > 0 {
		return published
	}

	// 2. Fall back to the SQL table for rows that were never published.
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(dates)), ",")
	args := make([]any, 0, len(dates)+1)
	args = append(args, staffID)
	for _, d := range dates {
		args = append(args, d)
	}

	rows, err := s.db.Query(
		`SELECT id, staff_id, shift_date, shift_start, shift_end FROM roster
		 WHERE staff_id = ? AND shift_date IN (`+placeholders+`)
		 ORDER BY shift_date, shift_start`, args...)
	if err != nil {
		return nil
	}
	defer rows.Close()

	var out []scheduledShift
	for rows.Next() {
		var sh scheduledShift
		if rows.Scan(&sh.ID, &sh.StaffID, &sh.Date, &sh.StartTime, &sh.EndTime) == nil {
			out = append(out, sh)
		}
	}
	return out
}

// shiftWindowFor computes the clock-in window for a single scheduled shift.
// The window opens ClockInGraceMinutes before the start and closes at the end
// of the shift, so a staff member may clock in early and may log in at any
// point during the shift (arriving after the start is simply recorded as late).
func shiftWindowFor(sh scheduledShift, now time.Time) models.ShiftWindow {
	day, err := time.ParseInLocation("2006-01-02", sh.Date, now.Location())
	if err != nil {
		return models.ShiftWindow{}
	}
	startH, startM, startErr := parseHHMM(sh.StartTime)
	endH, endM, endErr := parseHHMM(sh.EndTime)
	if startErr != nil || endErr != nil {
		return models.ShiftWindow{}
	}

	start := time.Date(day.Year(), day.Month(), day.Day(), startH, startM, 0, 0, now.Location())
	end := time.Date(day.Year(), day.Month(), day.Day(), endH, endM, 0, 0, now.Location())

	startMins := startH*60 + startM
	endMins := endH*60 + endM
	if endMins < startMins {
		// Overnight shift — it runs past midnight into the next calendar day.
		end = end.AddDate(0, 0, 1)
	}

	label := sh.Label

	return models.ShiftWindow{
		HasShift:     true,
		Date:         sh.Date,
		StartTime:    sh.StartTime,
		EndTime:      sh.EndTime,
		Label:        label,
		ShiftStart:   start,
		ShiftEnd:     end,
		WindowOpens:  start.Add(-models.ClockInGraceMinutes * time.Minute),
		WindowCloses: end,
	}
}

// describeWindow renders a window as "Morning Shift (08:00–16:00)", falling back
// to the raw times when the roster carries no label (the SQL roster table does
// not store one).
func describeWindow(label, startTime, endTime string) string {
	if label != "" {
		return fmt.Sprintf("%s (%s–%s)", label, startTime, endTime)
	}
	return fmt.Sprintf("shift %s–%s", startTime, endTime)
}

func parseHHMM(s string) (int, int, error) {
	var h, m int
	if _, err := fmt.Sscanf(strings.TrimSpace(s), "%d:%d", &h, &m); err != nil {
		return 0, 0, err
	}
	if h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, 0, fmt.Errorf("invalid time %q", s)
	}
	return h, m, nil
}

// GetStaffShiftWindow answers "may this person log in right now?" for staffID.
//
// Login is permitted from ClockInGraceMinutes before the scheduled start until
// the end of the shift. With no scheduled shift at all, Allowed is false and the
// caller must refuse the login — a staff member cannot open the app outside their
// roster. Arriving after the start is still permitted; it is reported through
// IsLate/LatenessMins so the lateness log and salary deductions keep working.
func (s *sqliteDB) GetStaffShiftWindow(staffID string, now time.Time) (*models.ShiftWindow, error) {
	if now.IsZero() {
		now = time.Now()
	}

	// Yesterday is included so a shift that started yesterday and runs past
	// midnight still counts as "during the shift".
	today := now.Format("2006-01-02")
	yesterday := now.AddDate(0, 0, -1).Format("2006-01-02")

	shifts := s.rosterShiftsForStaff(staffID, []string{yesterday, today})
	if len(shifts) == 0 {
		return &models.ShiftWindow{
			HasShift: false,
			Allowed:  false,
			Reason:   "Access Denied: You are not scheduled for a shift today.",
		}, nil
	}

	var (
		open      *models.ShiftWindow // a window that is open right now
		nextOpen  *models.ShiftWindow // the soonest window that has not opened yet
		todayRows []scheduledShift
	)

	for _, sh := range shifts {
		w := shiftWindowFor(sh, now)
		if !w.HasShift {
			continue
		}
		if sh.Date == today {
			todayRows = append(todayRows, sh)
		}

		if now.Before(w.WindowOpens) {
			// Too early — remember the soonest one so the denial message can tell
			// the staff member exactly when they can come in.
			if nextOpen == nil || w.WindowOpens.Before(nextOpen.WindowOpens) {
				wc := w
				nextOpen = &wc
			}
			continue
		}
		if now.After(w.WindowCloses) {
			continue
		}
		if open == nil || w.ShiftStart.After(open.ShiftStart) {
			// Prefer the most recently started shift when windows overlap.
			wc := w
			open = &wc
		}
	}

	if open != nil {
		open.Allowed = true
		if now.After(open.ShiftStart) {
			// Lateness is an integer number of whole minutes, floored, and only
			// recorded once it is BEYOND the grace period. Arriving up to
			// LatenessGraceMinutes late is on time for payroll purposes.
			late := int(now.Sub(open.ShiftStart) / time.Minute)
			if late > models.LatenessGraceMinutes {
				open.IsLate = true
				open.LatenessMins = late
			}
		}
		if open.IsLate {
			open.Reason = fmt.Sprintf(
				"Late Clock-In: You are %d minutes late for your %s. This has been logged.",
				open.LatenessMins, describeWindow(open.Label, open.StartTime, open.EndTime))
		} else {
			open.Reason = fmt.Sprintf("On time for your %s.", describeWindow(open.Label, open.StartTime, open.EndTime))
		}
		return open, nil
	}

	// Nothing open right now. Build a denial message that says why.
	deny := &models.ShiftWindow{HasShift: true, Allowed: false}
	if nextOpen != nil {
		deny.Date = nextOpen.Date
		deny.StartTime = nextOpen.StartTime
		deny.EndTime = nextOpen.EndTime
		deny.Label = nextOpen.Label
		deny.ShiftStart = nextOpen.ShiftStart
		deny.ShiftEnd = nextOpen.ShiftEnd
		deny.WindowOpens = nextOpen.WindowOpens
		deny.WindowCloses = nextOpen.WindowCloses
		opens := nextOpen.WindowOpens
		deny.NextWindowOpens = &opens
		deny.Reason = fmt.Sprintf(
			"Too Early: Your shift starts at %s. You can log in %d minutes before.",
			nextOpen.StartTime, models.ClockInGraceMinutes)
		return deny, nil
	}

	// Rostered, but every window has closed for today.
	if len(todayRows) > 0 {
		labels := make([]string, 0, len(todayRows))
		for _, sh := range todayRows {
			labels = append(labels, fmt.Sprintf("%s–%s", sh.StartTime, sh.EndTime))
		}
		deny.Reason = fmt.Sprintf(
			"Access Denied: Your shift (%s) has ended. Contact your manager if you need to be let in.",
			strings.Join(labels, ", "))
	} else {
		deny.Reason = "Access Denied: You are not scheduled for a shift today."
	}
	return deny, nil
}

// IsStaffOnShift queries the database to verify if a staff member has an active shift right now
func (s *sqliteDB) IsStaffOnShift(staffID string) (bool, error) {
	currentTime := time.Now()
	currentDate := currentTime.Format("2006-01-02") // YYYY-MM-DD
	nowMinutes := currentTime.Hour()*60 + currentTime.Minute()

	// 1. Query the SQL roster table first
	query := `
		SELECT shift_start, shift_end
		FROM roster
		WHERE staff_id = ? AND shift_date = ?
	`
	rows, err := s.db.Query(query, staffID, currentDate)
	if err == nil {
		defer rows.Close()
		foundShifts := false
		for rows.Next() {
			foundShifts = true
			var shiftStart, shiftEnd string
			if err := rows.Scan(&shiftStart, &shiftEnd); err == nil {
				if isShiftActive(shiftStart, shiftEnd, nowMinutes) {
					return true, nil
				}
			}
		}
		if foundShifts {
			return false, nil
		}
	}

	// 2. Query the settings table (rms_roster_data) fallback and sync to roster table
	var mine []scheduledShift
	for _, sh := range s.rosterShiftsFromSettings() {
		if sh.Date == currentDate {
			// Sync shift to SQL roster table
			_, _ = s.db.Exec(`
				INSERT OR REPLACE INTO roster (id, staff_id, shift_date, shift_start, shift_end)
				VALUES (?, ?, ?, ?, ?)
			`, sh.ID, sh.StaffID, sh.Date, sh.StartTime, sh.EndTime)
		}
		if sh.StaffID == staffID && sh.Date == currentDate {
			mine = append(mine, sh)
		}
	}

	for _, sh := range mine {
		if isShiftActive(sh.StartTime, sh.EndTime, nowMinutes) {
			return true, nil
		}
	}

	return false, nil
}

func isShiftActive(startStr, endStr string, nowMinutes int) bool {
	var startH, startM, endH, endM int
	fmt.Sscanf(startStr, "%d:%d", &startH, &startM)
	fmt.Sscanf(endStr, "%d:%d", &endH, &endM)

	startTotal := startH*60 + startM
	endTotal := endH*60 + endM

	// 30-minute grace period before and after
	graceStart := startTotal - 30
	graceEnd := endTotal + 30

	if endTotal >= startTotal {
		return nowMinutes >= graceStart && nowMinutes <= graceEnd
	}
	// Overnight shift spanning midnight
	return nowMinutes >= graceStart || nowMinutes <= graceEnd
}

// ─────────────────────────────────────────────────────────────
//  Staff CRUD
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) ListStaff() ([]models.StaffEmployee, error) {
	rows, err := s.db.Query(`
		SELECT id, name, role, pin_plain, email, phone, pay_type, hourly_wage,
		       start_date, date_of_birth, address,
		       emergency_contact_name, emergency_contact_phone, avatar, status, fingerprint_id,
		       fingerprint_template, workspace_id, is_cash_manager
		FROM staff ORDER BY name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var staff []models.StaffEmployee
	for rows.Next() {
		var e models.StaffEmployee
		if err := rows.Scan(
			&e.ID, &e.Name, &e.Role, &e.Pin, &e.Email, &e.Phone, &e.PayType, &e.HourlyWage,
			&e.StartDate, &e.DateOfBirth, &e.Address,
			&e.EmergencyContactName, &e.EmergencyContactPhone, &e.Avatar, &e.Status, &e.FingerprintID,
			&e.FingerprintTemplate, &e.WorkspaceID, &e.IsCashManager,
		); err != nil {
			return nil, err
		}
		staff = append(staff, e)
	}
	return staff, rows.Err()
}

func (s *sqliteDB) ListStaffByWorkspace(workspaceID string) ([]models.StaffEmployee, error) {
	rows, err := s.db.Query(`
		SELECT id, name, role, pin_plain, email, phone, pay_type, hourly_wage,
		       start_date, date_of_birth, address,
		       emergency_contact_name, emergency_contact_phone, avatar, status, fingerprint_id,
		       fingerprint_template, workspace_id, is_cash_manager
		FROM staff WHERE workspace_id = ? OR workspace_id = '' ORDER BY name`, workspaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var staffList []models.StaffEmployee
	for rows.Next() {
		var e models.StaffEmployee
		if err := rows.Scan(
			&e.ID, &e.Name, &e.Role, &e.Pin, &e.Email, &e.Phone, &e.PayType, &e.HourlyWage,
			&e.StartDate, &e.DateOfBirth, &e.Address,
			&e.EmergencyContactName, &e.EmergencyContactPhone, &e.Avatar, &e.Status, &e.FingerprintID,
			&e.FingerprintTemplate, &e.WorkspaceID, &e.IsCashManager,
		); err != nil {
			return nil, err
		}
		staffList = append(staffList, e)
	}
	return staffList, rows.Err()
}

func (s *sqliteDB) GetStaffWorkspaceID(staffID string) (string, error) {
	var workspaceID string
	err := s.db.QueryRow(`SELECT workspace_id FROM staff WHERE id = ?`, staffID).Scan(&workspaceID)
	if err == sql.ErrNoRows {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return workspaceID, nil
}

func (s *sqliteDB) CreateStaff(payload models.CreateStaffPayload) (string, error) {
	id, syncPayload, err := s.createStaffLocked(payload)
	if err != nil {
		return "", err
	}
	if syncPayload != nil {
		s.enqueueSync("staff", "INSERT", syncPayload)
	}
	return id, nil
}

func (s *sqliteDB) createStaffLocked(payload models.CreateStaffPayload) (string, map[string]interface{}, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	hash, err := bcrypt.GenerateFromPassword([]byte(payload.Pin), bcrypt.DefaultCost)
	if err != nil {
		return "", nil, fmt.Errorf("create staff: hash pin: %w", err)
	}

	id := fmt.Sprintf("emp_%d", time.Now().UnixNano()%10000000)
	nowEpoch := time.Now().Unix()
	_, err = s.db.Exec(`
		INSERT INTO staff
			(id, name, role, pin_hash, pin_plain, email, phone, pay_type, hourly_wage,
			 start_date, date_of_birth, address,
			 emergency_contact_name, emergency_contact_phone, status, fingerprint_id, fingerprint_template, workspace_id, updated_at, is_cash_manager)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
		id, payload.Name, payload.Role, string(hash), payload.Pin,
		payload.Email, payload.Phone, payload.PayType, payload.HourlyWage,
		payload.StartDate, payload.DateOfBirth, payload.Address,
		payload.EmergencyContactName, payload.EmergencyContactPhone, payload.FingerprintID, payload.FingerprintTemplate,
		payload.WorkspaceID, nowEpoch, payload.IsCashManager,
	)
	log.Printf("[DB] CreateStaff: id=%s, workspace_id=%s", id, payload.WorkspaceID)
	if err != nil {
		return "", nil, fmt.Errorf("create staff: insert: %w", err)
	}

	syncPayload := map[string]interface{}{
		"id":                      id,
		"name":                    payload.Name,
		"role":                    payload.Role,
		"pin_hash":                string(hash),
		"pin_plain":               payload.Pin,
		"email":                   payload.Email,
		"phone":                   payload.Phone,
		"pay_type":                payload.PayType,
		"hourly_wage":             payload.HourlyWage,
		"start_date":              payload.StartDate,
		"date_of_birth":           payload.DateOfBirth,
		"address":                 payload.Address,
		"emergency_contact_name":  payload.EmergencyContactName,
		"emergency_contact_phone": payload.EmergencyContactPhone,
		"status":                  "active",
		"fingerprint_id":          payload.FingerprintID,
		"workspace_id":            payload.WorkspaceID,
		"updated_at":              nowEpoch,
		"is_cash_manager":         payload.IsCashManager,
	}

	return id, syncPayload, nil
}

func (s *sqliteDB) UpdateStaff(userID string, payload models.UpdateStaffPayload) error {
	syncPayload, err := s.updateStaffLocked(userID, payload)
	if err != nil {
		return err
	}
	if syncPayload != nil {
		s.enqueueSync("staff", "UPDATE", syncPayload)
	}
	return nil
}

func (s *sqliteDB) updateStaffLocked(userID string, payload models.UpdateStaffPayload) (map[string]interface{}, error) {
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
	if payload.HourlyWage != nil {
		cols = append(cols, col{"hourly_wage", *payload.HourlyWage})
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
		if *payload.FingerprintID == 0 && payload.FingerprintTemplate == "" {
			cols = append(cols, col{"fingerprint_template", ""})
		}
	}
	if payload.FingerprintTemplate != "" {
		cols = append(cols, col{"fingerprint_template", payload.FingerprintTemplate})
	}
	if payload.Pin != "" {
		hash, err := bcrypt.GenerateFromPassword([]byte(payload.Pin), bcrypt.DefaultCost)
		if err != nil {
			return nil, fmt.Errorf("update staff: hash pin: %w", err)
		}
		cols = append(cols, col{"pin_hash", string(hash)})
		cols = append(cols, col{"pin_plain", payload.Pin})
	}
	if payload.IsCashManager != nil {
		cols = append(cols, col{"is_cash_manager", *payload.IsCashManager})
	}

	// Always include workspace_id in the update so the field can be set to empty (Global)
	// or changed to a specific workspace. The frontend always sends the current value.
	if payload.WorkspaceID != nil {
		cols = append(cols, col{"workspace_id", *payload.WorkspaceID})
		log.Printf("[DB] UpdateStaff: userID=%s, workspace_id=%s", userID, *payload.WorkspaceID)
	} else {
		log.Printf("[DB] UpdateStaff: userID=%s, workspace_id unchanged", userID)
	}

	if len(cols) == 0 {
		return nil, nil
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
		return nil, err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return nil, fmt.Errorf("staff member %s not found", userID)
	}

	var syncPayload map[string]interface{}
	var e models.StaffEmployee
	var pinHash string
	if scanErr := s.db.QueryRow(`
		SELECT id, name, role, pin_hash, pin_plain, email, phone, pay_type, hourly_wage,
		       start_date, date_of_birth, address, emergency_contact_name, emergency_contact_phone,
		       avatar, status, fingerprint_id, workspace_id, is_cash_manager
		FROM staff WHERE id = ?`, userID).Scan(
		&e.ID, &e.Name, &e.Role, &pinHash, &e.Pin, &e.Email, &e.Phone, &e.PayType, &e.HourlyWage,
		&e.StartDate, &e.DateOfBirth, &e.Address, &e.EmergencyContactName, &e.EmergencyContactPhone,
		&e.Avatar, &e.Status, &e.FingerprintID, &e.WorkspaceID, &e.IsCashManager,
	); scanErr == nil {
		syncPayload = map[string]interface{}{
			"id":                      e.ID,
			"name":                    e.Name,
			"role":                    e.Role,
			"pin_hash":                pinHash,
			"pin_plain":               e.Pin,
			"email":                   e.Email,
			"phone":                   e.Phone,
			"pay_type":                e.PayType,
			"hourly_wage":             e.HourlyWage,
			"start_date":              e.StartDate,
			"date_of_birth":           e.DateOfBirth,
			"address":                 e.Address,
			"emergency_contact_name":  e.EmergencyContactName,
			"emergency_contact_phone": e.EmergencyContactPhone,
			"avatar":                  e.Avatar,
			"status":                  e.Status,
			"fingerprint_id":          e.FingerprintID,
			"workspace_id":            e.WorkspaceID,
			"is_cash_manager":         e.IsCashManager,
			"updated_at":              time.Now().Unix(),
		}
	}

	return syncPayload, nil
}

func (s *sqliteDB) DeleteStaff(userID string) error {
	if err := s.deleteStaffLocked(userID); err != nil {
		return err
	}
	s.enqueueSync("staff", "DELETE", map[string]string{"id": userID})
	return nil
}

func (s *sqliteDB) deleteStaffLocked(userID string) error {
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
//  Sync Queue + Cloud Push (Industry-Standard Offline-First)
// ─────────────────────────────────────────────────────────────

const (
	// syncBatchLimit is the max number of records pushed to D1 per cycle.
	syncBatchLimit = 100
	// syncMaxRetries is the number of D1 push attempts before a record is
	// considered dead-letter and skipped. Transient network/5xx failures do not
	// consume retries, so this only applies to genuinely bad payloads.
	syncMaxRetries  = 5
	syncHTTPTimeout = 15 * time.Second
	// syncInterval is the cloud persistence cadence. WebSocket remains the
	// real-time bus; D1 is the durable backup and must not lag by an hour.
	syncInterval = 30 * time.Second
)

// enqueueSync inserts a row into sync_queue so the background worker pushes it to D1.
// It acquires the mutex itself, so callers must NOT hold s.mu when calling. Panics are
// recovered so an unexpected driver failure can never leave the mutex locked.
func (s *sqliteDB) enqueueSync(tableName, operation string, payload interface{}) {
	s.mu.Lock()
	defer s.mu.Unlock()
	defer func() {
		if r := recover(); r != nil {
			log.Printf("[SYNC] panic recovered in enqueueSync(%s/%s): %v", tableName, operation, r)
		}
	}()

	var jsonData []byte
	var err error

	// Prevent double-encoding if caller passes a string or []byte
	switch v := payload.(type) {
	case string:
		jsonData = []byte(v)
	case []byte:
		jsonData = v
	default:
		jsonData, err = json.Marshal(payload)
		if err != nil {
			log.Printf("[SYNC] marshal failed for %s: %v", tableName, err)
			return
		}
	}

	// Validate that the payload is a proper, flat JSON object
	var obj map[string]interface{}
	if err := json.Unmarshal(jsonData, &obj); err != nil {
		log.Printf("[SYNC] Rejected payload for %s: must be a JSON object. Error: %v", tableName, err)
		return
	}

	// Prevent invalid wrapper payloads (like GraphQL-style {"where":..., "data":...})
	if _, hasWhere := obj["where"]; hasWhere {
		log.Printf("[SYNC] Rejected malformed payload for %s: 'where' wrappers are not supported by the D1 worker", tableName)
		return
	}

	// Ensure updated_at is always present in payload for D1 sync tracking
	if _, hasUpdated := obj["updated_at"]; !hasUpdated {
		obj["updated_at"] = time.Now().Unix()
	}

	// For orders, ensure items_json and sub_tickets_json are explicitly formatted
	if tableName == "orders" {
		// Do not push active (unsettled) orders to the cloud.
		// This includes Pending bills, Held bills, and any order still active in a Table.
		status, _ := obj["status"].(string)
		if status == "PENDING" || status == "PROCESSING" || status == "HELD" {
			return
		}

		if _, hasItemsJSON := obj["items_json"]; !hasItemsJSON {
			if items, ok := obj["items"]; ok {
				b, _ := json.Marshal(items)
				obj["items_json"] = string(b)
			}
		}
		if _, hasSubJSON := obj["sub_tickets_json"]; !hasSubJSON {
			if subs, ok := obj["sub_tickets"]; ok {
				b, _ := json.Marshal(subs)
				obj["sub_tickets_json"] = string(b)
			}
		}
	}

	if reEncoded, err := json.Marshal(obj); err == nil {
		jsonData = reEncoded
	}

	id := fmt.Sprintf("sq_%s", uuid.New().String())
	_, err = s.db.Exec(
		`INSERT INTO sync_queue (id, table_name, operation, payload, synced, retry_count, created_at)
		 VALUES (?, ?, ?, ?, 0, 0, unixepoch())`,
		id, tableName, operation, string(jsonData),
	)
	if err != nil {
		log.Printf("[SYNC] enqueue failed for %s/%s: %v", tableName, operation, err)
	}
}

// pendingSyncCount returns the number of unsynced rows.
func (s *sqliteDB) pendingSyncCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	var count int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM sync_queue WHERE synced = 0`).Scan(&count)
	return count
}

// checkConnectivity probes the configured sync endpoint. A 401/403/404 still
// proves the internet path works, so those count as reachable; 5xx, 408 and 429
// are treated as transient outages so queued rows are not dead-lettered.
func (s *sqliteDB) checkConnectivity() bool {
	if strings.TrimSpace(s.syncURL) == "" {
		return false
	}
	baseURL := strings.TrimRight(s.syncURL, "/")
	req, err := http.NewRequest(http.MethodGet, baseURL+"/health", nil)
	if err != nil {
		return false
	}
	req.Header.Set("Authorization", fmt.Sprintf("Bearer %s", s.syncToken))
	client := &http.Client{Timeout: 6 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		log.Printf("[SYNC] connectivity probe failed: %v", err)
		return false
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode < 500 && resp.StatusCode != http.StatusTooManyRequests && resp.StatusCode != http.StatusRequestTimeout
}

// permanentSyncFailure reports whether a response is about this row's payload
// (and therefore should consume a retry) rather than the network/auth/config.
func permanentSyncFailure(status int) bool {
	switch status {
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusConflict, http.StatusUnprocessableEntity:
		return true
	}
	return false
}

// syncPending pushes all unsynced rows to the Cloudflare Worker and marks them synced.
// Implements: batching, retry limits, exponential backoff tracking, and connectivity gates.
func (s *sqliteDB) syncPending() {
	_, _ = s.syncPendingWithCount()
}

func (s *sqliteDB) syncPendingWithCount() (int, error) {
	// Gate: Do not push while a wipe operation is in progress
	if atomic.LoadInt32(&s.syncPaused) == 1 {
		log.Printf("[SYNC] paused — skipping push cycle")
		return 0, nil
	}
	if !s.IsSyncEnabled() {
		return 0, nil
	}
	// Gate 1: Check internet connectivity before attempting sync
	if !s.checkConnectivity() {
		log.Printf("[SYNC] cloud endpoint unreachable — skipping sync cycle")
		return 0, fmt.Errorf("no internet connectivity")
	}

	s.mu.Lock()
	rows, err := s.db.Query(
		`SELECT id, table_name, operation, payload, retry_count FROM sync_queue
		 WHERE synced = 0 AND retry_count < ?
		 ORDER BY created_at ASC LIMIT ?`, syncMaxRetries, syncBatchLimit)
	if err != nil {
		s.mu.Unlock()
		log.Printf("[SYNC] query pending failed: %v", err)
		return 0, err
	}

	type pendingRow struct {
		ID         string
		TableName  string
		Operation  string
		Payload    string
		RetryCount int
	}
	var pending []pendingRow
	for rows.Next() {
		var r pendingRow
		if err := rows.Scan(&r.ID, &r.TableName, &r.Operation, &r.Payload, &r.RetryCount); err != nil {
			continue
		}
		pending = append(pending, r)
	}
	rows.Close()
	s.mu.Unlock()

	if len(pending) == 0 {
		return 0, nil
	}

	log.Printf("[SYNC] pushing %d pending records to D1", len(pending))

	var succeeded, failed int
	client := &http.Client{Timeout: syncHTTPTimeout}
	for _, row := range pending {
		var method string
		switch row.Operation {
		case "INSERT":
			method = "POST"
		case "UPDATE":
			method = "PATCH"
		case "DELETE":
			method = "DELETE"
		default:
			continue
		}

		baseURL := strings.TrimRight(s.syncURL, "/")
		syncURL := fmt.Sprintf("%s/sync/%s", baseURL, row.TableName)
		req, err := http.NewRequest(method, syncURL, bytes.NewBufferString(row.Payload))
		if err != nil {
			log.Printf("[SYNC] request build failed for %s: %v", row.ID, err)
			s.incRetryCount(row.ID)
			failed++
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", fmt.Sprintf("Bearer %s", s.syncToken))

		resp, err := client.Do(req)
		if err != nil {
			// The network dropped mid-cycle. Stop here: incrementing every row
			// in the batch would dead-letter valid records just because the
			// tablet/server briefly lost its uplink.
			log.Printf("[SYNC] network error for %s: %v — stopping this cycle", row.ID, err)
			failed++
			break
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()

		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			s.markSynced(row.ID)
			succeeded++
			continue
		}

		log.Printf("[SYNC] D1 rejected %s (status %d): %s", row.ID, resp.StatusCode, string(body))
		failed++
		if permanentSyncFailure(resp.StatusCode) {
			s.incRetryCount(row.ID)
			continue
		}
		// Auth, routing, rate-limit, timeout and server errors are not the
		// row's fault. Keep it pending and retry after the next interval.
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden ||
			resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed {
			break
		}
		if resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusRequestTimeout {
			break
		}
	}

	log.Printf("[SYNC] cycle complete: %d succeeded, %d failed, %d pending", succeeded, failed, s.pendingSyncCount())
	return succeeded, nil
}

func (s *sqliteDB) markSynced(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, _ = s.db.Exec(`UPDATE sync_queue SET synced = 1 WHERE id = ?`, id)
}

func (s *sqliteDB) incRetryCount(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, _ = s.db.Exec(`UPDATE sync_queue SET retry_count = retry_count + 1 WHERE id = ?`, id)
}

func syncTablePrimaryKey(table string) string {
	switch table {
	case "orders":
		return "order_id"
	case "inventory":
		return "item_id"
	case "settings":
		return "key"
	default:
		return "id"
	}
}

// syncTimestampExpr normalises both timestamp storage formats found in older
// RMS databases. Legacy rows stored "YYYY-MM-DD HH:MM:SS" text while newer rows
// use unix seconds. A plain integer >= text comparison is always false in
// SQLite (integers sort before text), which silently blocked remote updates to
// every legacy row.
func syncTimestampExpr(col string) string {
	return fmt.Sprintf(
		`COALESCE(CASE WHEN typeof(%s) = 'text' THEN unixepoch(%s) ELSE CAST(%s AS INTEGER) END, 0)`,
		col, col, col,
	)
}

// jsonTimestamp converts the numeric/string timestamps returned by D1/JSON into
// unix seconds. Unknown or legacy (NULL/0) values return 0 and are always
// applied, because they cannot be ordered safely.
func jsonTimestamp(value interface{}) int64 {
	switch v := value.(type) {
	case float64:
		return int64(v)
	case int64:
		return v
	case int:
		return int64(v)
	case json.Number:
		n, _ := v.Int64()
		return n
	case string:
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			return n
		}
		// Legacy RMS rows stored SQLite CURRENT_TIMESTAMP text (UTC) and, in a
		// few places, Go's default time string.
		for _, layout := range []string{
			"2006-01-02 15:04:05",
			"2006-01-02 15:04:05.999999999",
			"2006-01-02 15:04:05 -0700 MST",
			time.RFC3339Nano,
		} {
			if parsed, err := time.ParseInLocation(layout, v, time.UTC); err == nil {
				return parsed.Unix()
			}
		}
		return 0
	default:
		return 0
	}
}

// sanitizePulledGlobalSetting keeps installation-local controls out of the
// cloud settings blob. In particular, the old toggle bug wrote
// global.cloud_sync_enabled=false into D1; pulling that back would silently
// disable a machine that the operator had just enabled.
func sanitizePulledGlobalSetting(row map[string]interface{}, enabled bool) {
	raw, ok := row["value"].(string)
	if !ok || raw == "" {
		return
	}
	var global map[string]interface{}
	if json.Unmarshal([]byte(raw), &global) != nil {
		return
	}
	global["cloud_sync_enabled"] = enabled
	delete(global, "remoteAccessUrl")
	if encoded, err := json.Marshal(global); err == nil {
		row["value"] = string(encoded)
	}
}

// ─────────────────────────────────────────────────────────────
//  pullFromCloud - background worker that pulls from D1
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) pullFromCloud() {
	_, _ = s.pullFromCloudWithCount()
}

func (s *sqliteDB) pullFromCloudWithCount() (int, error) {
	// Gate: Do not pull while a wipe operation is in progress
	if atomic.LoadInt32(&s.syncPaused) == 1 {
		log.Printf("[SYNC-PULL] paused — skipping pull cycle")
		return 0, nil
	}
	if !s.IsSyncEnabled() {
		return 0, nil
	}
	if !s.checkConnectivity() {
		log.Printf("[SYNC-PULL] cloud endpoint unreachable — skipping pull cycle")
		return 0, fmt.Errorf("no internet connectivity")
	}

	// 1. Get last_cloud_pull timestamp
	var lastPullStr string
	s.mu.Lock()
	err := s.db.QueryRow(`SELECT value FROM settings WHERE key = 'last_cloud_pull'`).Scan(&lastPullStr)
	s.mu.Unlock()

	if err != nil || lastPullStr == "" {
		lastPullStr = "0"
	}
	lastPull, _ := strconv.ParseInt(lastPullStr, 10, 64)

	// 2. HTTP GET /sync/pull?since={last_cloud_pull}
	baseURL := strings.TrimRight(s.syncURL, "/")
	pullURL := fmt.Sprintf("%s/sync/pull?since=%s", baseURL, lastPullStr)
	req, err := http.NewRequest("GET", pullURL, nil)
	if err != nil {
		log.Printf("[SYNC-PULL] failed to create pull request: %v", err)
		return 0, err
	}
	req.Header.Set("Authorization", fmt.Sprintf("Bearer %s", s.syncToken))

	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		log.Printf("[SYNC-PULL] network error: %v", err)
		return 0, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		log.Printf("[SYNC-PULL] failed with status %d: %s", resp.StatusCode, string(body))
		return 0, fmt.Errorf("remote pull error status %d", resp.StatusCode)
	}

	// 3. Parse JSON
	var payload struct {
		Success  bool                                `json:"success"`
		Data     map[string][]map[string]interface{} `json:"data"`
		LastSync int64                               `json:"last_sync"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		log.Printf("[SYNC-PULL] failed to decode json: %v", err)
		return 0, err
	}

	if !payload.Success {
		log.Printf("[SYNC-PULL] worker returned unsuccessful status")
		return 0, fmt.Errorf("worker returned unsuccessful status")
	}

	// The deployed worker may return every table row even when `since` is set.
	// Advance the cursor from the rows themselves so a redeployed worker gets a
	// proper incremental window, and so unchanged rows are filtered locally.
	maxPulled := payload.LastSync

	// Count how many records we are about to pull
	recordCount := 0
	for _, rows := range payload.Data {
		recordCount += len(rows)
	}

	if recordCount == 0 {
		return 0, nil // Nothing to pull
	}

	log.Printf("[SYNC-PULL] pulling %d records from cloud since %s...", recordCount, lastPullStr)

	// 4. Upsert records
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		log.Printf("[SYNC-PULL] failed to start tx: %v", err)
		return 0, err
	}
	defer tx.Rollback()

	// Snapshot which local rows still have queued writes. They are newer than
	// the cloud copy and must never be overwritten by a pull.
	pendingKeys := make(map[string]map[string]bool)
	if prows, qerr := tx.Query(`SELECT table_name, payload FROM sync_queue WHERE synced = 0`); qerr == nil {
		for prows.Next() {
			var pendingTable, pendingPayload string
			if prows.Scan(&pendingTable, &pendingPayload) != nil {
				continue
			}
			var obj map[string]interface{}
			if json.Unmarshal([]byte(pendingPayload), &obj) != nil {
				continue
			}
			pk := syncTablePrimaryKey(pendingTable)
			key := fmt.Sprint(obj[pk])
			if pendingKeys[pendingTable] == nil {
				pendingKeys[pendingTable] = make(map[string]bool)
			}
			pendingKeys[pendingTable][key] = true
		}
		prows.Close()
	}

	appliedCount := 0
	for tableName, rows := range payload.Data {
		for _, row := range rows {
			// Local-only control settings must not be restored from the cloud.
			if tableName == "settings" {
				key, _ := row["key"].(string)
				switch key {
				case "last_cloud_pull", "cloud_sync_enabled", "remoteAccessUrl":
					continue
				}
				if key == "global" {
					sanitizePulledGlobalSetting(row, s.IsSyncEnabled())
				}
			}

			updatedAt := jsonTimestamp(row["updated_at"])
			if updatedAt > 1_000_000_000_000 { // tolerate millisecond timestamps
				updatedAt /= 1000
			}
			if updatedAt > 0 {
				// Store one canonical format locally so future comparisons are
				// integer-to-integer rather than integer-to-text.
				row["updated_at"] = updatedAt
			}
			if updatedAt > maxPulled {
				maxPulled = updatedAt
			}
			// The deployed worker can return the entire table for every pull.
			// Filter unchanged rows locally. Equal timestamps are re-applied
			// intentionally so two edits in the same second are not missed.
			if tableName != "settings" && updatedAt > 0 && updatedAt < lastPull {
				continue
			}

			pkCol := syncTablePrimaryKey(tableName)
			if pendingKeys[tableName][fmt.Sprint(row[pkCol])] {
				continue
			}

			// Ingestion field backfills & sanitization
			if tableName == "orders" {
				// Do not pull active (unsettled) orders from the cloud.
				// This prevents overwriting local Pending/Processing/Held bills and active Table orders.
				status, _ := row["status"].(string)
				upperStatus := strings.ToUpper(status)
				// AI_STAGED belongs on this list. A WhatsApp order is staged while
				// staff prepare the bill and the customer has not paid yet; letting a
				// cloud copy overwrite it can settle or close a bill that still
				// holds no money, and it removes the order from the staging panel
				// the staff are working in.
				if upperStatus == "PENDING" || upperStatus == "PROCESSING" || upperStatus == "HELD" || upperStatus == "AI_STAGED" {
					continue
				}

				wsID, _ := row["workspace_id"].(string)
				if wsID == "" || strings.ToUpper(wsID) == "GLOBAL" || strings.ToUpper(wsID) == "ALL" {
					itemsStr, _ := row["items_json"].(string)
					if strings.Contains(itemsStr, "BAR") || strings.Contains(itemsStr, "GRILL") {
						row["workspace_id"] = "BAR_GRILL"
					} else {
						row["workspace_id"] = "RESTAURANT"
					}
				}
				// Never invent an order type for a row that does not carry one.
				//
				// The column default is DINE_IN, so writing it here silently turned
				// every pulled delivery into a dine-in order: the rider's address
				// stayed on the label while the row said DINE_IN, the delivery never
				// appeared in delivery reporting, and the same corruption came back
				// on every sync cycle. A missing value means the mirror does not
				// know the type, so the column is left out of the upsert and the
				// local row keeps the value it was created with.
				if ot, _ := row["order_type"].(string); strings.TrimSpace(ot) == "" {
					delete(row, "order_type")
				}
			} else if tableName == "inventory" {
				itemID, _ := row["item_id"].(string)
				pg, _ := row["product_group"].(string)
				entity, _ := row["entity_id"].(string)

				if pg == "EXCLUSIVE" {
					row["product_group"] = "STANDARD"
				} else if pg == "" {
					// Cloud record has no product group — check if we have a valid local product group first
					var localPg string
					if itemID != "" {
						_ = s.db.QueryRow(`SELECT product_group FROM inventory WHERE item_id = ?`, itemID).Scan(&localPg)
					}
					if localPg != "" {
						row["product_group"] = localPg
					} else {
						// Infer from entity
						switch entity {
						case "KITCHEN":
							row["product_group"] = "STANDARD"
						case "BAR":
							row["product_group"] = "BAR"
						case "GRILL":
							row["product_group"] = "GRILL"
						case "RESTAURANT":
							row["product_group"] = "FOOD"
						default:
							row["product_group"] = "FOOD"
						}
					}
				} else if entity == "KITCHEN" && pg != "STANDARD" && pg != "RAW_INGREDIENTS" {
					// Kitchen entity items are exclusive items
					row["product_group"] = "STANDARD"
				}
			} else if tableName == "transactions" {
				wsID, _ := row["workspace_id"].(string)
				if wsID == "" {
					row["workspace_id"] = "RESTAURANT"
				}
			}

			// The local settings table has no updated_at column, while D1
			// returns one for conflict ordering. Drop it before building SQL.
			if tableName == "settings" {
				delete(row, "updated_at")
			}

			// Construct dynamic UPSERT query
			columns := make([]string, 0, len(row))
			placeholders := make([]string, 0, len(row))
			args := make([]interface{}, 0, len(row))

			for col, val := range row {
				columns = append(columns, col)
				placeholders = append(placeholders, "?")
				args = append(args, val)
			}

			if len(columns) == 0 {
				continue
			}

			setClauses := make([]string, 0, len(columns))
			for _, col := range columns {
				if col != pkCol {
					setClauses = append(setClauses, fmt.Sprintf("%s=EXCLUDED.%s", col, col))
				}
			}

			var query string
			if len(setClauses) > 0 {
				hasUpdatedAt := false
				for _, col := range columns {
					if col == "updated_at" {
						hasUpdatedAt = true
						break
					}
				}

				if hasUpdatedAt {
					query = fmt.Sprintf(`INSERT INTO %s (%s) VALUES (%s) ON CONFLICT(%s) DO UPDATE SET %s WHERE %s >= %s`,
						tableName, strings.Join(columns, ", "), strings.Join(placeholders, ", "), pkCol, strings.Join(setClauses, ", "),
						syncTimestampExpr("EXCLUDED.updated_at"), syncTimestampExpr(tableName+".updated_at"))
				} else {
					query = fmt.Sprintf(`INSERT INTO %s (%s) VALUES (%s) ON CONFLICT(%s) DO UPDATE SET %s`,
						tableName, strings.Join(columns, ", "), strings.Join(placeholders, ", "), pkCol, strings.Join(setClauses, ", "))
				}
			} else {
				query = fmt.Sprintf(`INSERT OR IGNORE INTO %s (%s) VALUES (%s)`,
					tableName, strings.Join(columns, ", "), strings.Join(placeholders, ", "))
			}

			if _, err := tx.Exec(query, args...); err != nil {
				log.Printf("[SYNC-PULL] failed to upsert into %s: %v", tableName, err)
			} else {
				appliedCount++
			}
		}
	}

	// 5. Update last_cloud_pull, never decreasing the cursor
	newCursor := maxPulled
	if lastPull > newCursor {
		newCursor = lastPull
	}
	if newCursor > 0 {
		_, err = tx.Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('last_cloud_pull', ?)`, fmt.Sprintf("%d", newCursor))
		if err != nil {
			log.Printf("[SYNC-PULL] failed to update last_cloud_pull: %v", err)
		}
	}

	if err := tx.Commit(); err != nil {
		log.Printf("[SYNC-PULL] commit failed: %v", err)
		return 0, err
	}

	log.Printf("[SYNC-PULL] received %d records, applied %d. New last_sync=%d", recordCount, appliedCount, newCursor)
	return appliedCount, nil
}

func (s *sqliteDB) ExecuteSyncCycle() (int, int, error) {
	if atomic.LoadInt32(&s.syncPaused) == 1 {
		return 0, 0, fmt.Errorf("sync is paused for maintenance")
	}
	if !s.IsSyncEnabled() {
		return 0, 0, fmt.Errorf("cloud synchronization is disabled")
	}
	if !s.checkConnectivity() {
		return 0, 0, fmt.Errorf("no internet connectivity to Cloudflare")
	}

	s.syncMu.Lock()
	defer s.syncMu.Unlock()

	// Push local writes FIRST. The deployed worker currently returns the whole
	// table on every pull; pulling before pushing would let a stale cloud copy
	// race a newer local row. If the push cannot complete, skip the pull so
	// local edits are never replaced by older remote values.
	pushed, sErr := s.syncPendingWithCount()
	if sErr != nil {
		return 0, pushed, fmt.Errorf("push error: %w", sErr)
	}

	pulled, pErr := s.pullFromCloudWithCount()
	if pErr != nil {
		return pulled, pushed, fmt.Errorf("pull error: %w", pErr)
	}

	return pulled, pushed, nil
}

// ─────────────────────────────────────────────────────────────
//  StartSyncWorker — background goroutine that pushes to D1
// ─────────────────────────────────────────────────────────────

// readSyncEnabledSetting reads the flat key first and only falls back to the
// legacy nested global blob. A legacy false value is treated as the old
// SetSyncEnabled bug (it wrote the whole settings map into global) rather than
// an explicit choice, so upgraded installations resume syncing immediately.
func (s *sqliteDB) readSyncEnabledSetting() (enabled bool, explicit bool) {
	var raw string
	if err := s.db.QueryRow(`SELECT value FROM settings WHERE key = 'cloud_sync_enabled'`).Scan(&raw); err == nil {
		var b bool
		if json.Unmarshal([]byte(raw), &b) == nil {
			return b, true
		}
		switch strings.ToLower(strings.Trim(strings.TrimSpace(raw), `"`)) {
		case "1", "true":
			return true, true
		case "0", "false":
			return false, true
		}
	}

	var globalRaw string
	if err := s.db.QueryRow(`SELECT value FROM settings WHERE key = 'global'`).Scan(&globalRaw); err == nil && globalRaw != "" {
		var st map[string]interface{}
		if json.Unmarshal([]byte(globalRaw), &st) == nil {
			if b, ok := st["cloud_sync_enabled"].(bool); ok && b {
				return true, true
			}
		}
	}
	return true, false
}

// writeSyncEnabledSetting persists the authoritative flat key and mirrors the
// flag inside the legacy global object without flattening the whole settings map.
func (s *sqliteDB) writeSyncEnabledSetting(enabled bool) error {
	encoded, _ := json.Marshal(enabled)

	s.mu.Lock()
	defer s.mu.Unlock()

	if _, err := s.db.Exec(
		`INSERT INTO settings (key, value) VALUES ('cloud_sync_enabled', ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		string(encoded),
	); err != nil {
		return err
	}

	var globalRaw string
	if err := s.db.QueryRow(`SELECT value FROM settings WHERE key = 'global'`).Scan(&globalRaw); err != nil || globalRaw == "" {
		return nil
	}
	var st map[string]interface{}
	if err := json.Unmarshal([]byte(globalRaw), &st); err != nil {
		return nil
	}
	st["cloud_sync_enabled"] = enabled
	mirrored, err := json.Marshal(st)
	if err != nil {
		return nil
	}
	_, err = s.db.Exec(`UPDATE settings SET value = ? WHERE key = 'global'`, string(mirrored))
	return err
}

func (s *sqliteDB) wakeSyncWorker() bool {
	if s.syncWake == nil {
		return false
	}
	select {
	case s.syncWake <- struct{}{}:
	default:
	}
	return true
}

// runSyncCycle serialises pull+push so the ticker, the startup cycle and a
// manual "Sync Now" can never overlap and duplicate writes.
func (s *sqliteDB) runSyncCycle(reason string) {
	s.syncMu.Lock()
	defer s.syncMu.Unlock()

	if atomic.LoadInt32(&s.syncPaused) == 1 {
		log.Printf("[SYNC] %s cycle skipped (sync paused)", reason)
		return
	}
	if !s.IsSyncEnabled() {
		log.Printf("[SYNC] %s cycle skipped (cloud sync disabled)", reason)
		return
	}

	// Push before pull. If local writes could not be sent, do not pull: the
	// cloud copy is older than the local row, and applying it would undo work.
	pushed, sErr := s.syncPendingWithCount()
	if sErr != nil {
		log.Printf("[SYNC] %s push failed: %v (pull skipped to preserve local data)", reason, sErr)
		log.Printf("[SYNC] %s cycle complete: pulled=0 pushed=%d pending=%d", reason, pushed, s.pendingSyncCount())
		return
	}

	pulled, pErr := s.pullFromCloudWithCount()
	if pErr != nil {
		log.Printf("[SYNC] %s pull failed: %v", reason, pErr)
	}
	log.Printf("[SYNC] %s cycle complete: pulled=%d pushed=%d pending=%d", reason, pulled, pushed, s.pendingSyncCount())
}

// resetPullCursorOnce forces one full reconciliation after the fix for legacy
// text timestamps. Older pulls could not update rows whose updated_at was
// stored as "YYYY-MM-DD HH:MM:SS", so their local copies may still be stale.
// Pending local writes are skipped by the pull, and push runs first, so this
// one-time replay is safe.
func (s *sqliteDB) resetPullCursorOnce() {
	s.mu.Lock()
	defer s.mu.Unlock()

	var marker string
	if err := s.db.QueryRow(`SELECT value FROM settings WHERE key = 'sync_pull_cursor_v2'`).Scan(&marker); err == nil {
		return
	}
	if _, err := s.db.Exec(`UPDATE settings SET value = '0' WHERE key = 'last_cloud_pull'`); err != nil {
		log.Printf("[SYNC] could not reset pull cursor: %v", err)
		return
	}
	if _, err := s.db.Exec(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('sync_pull_cursor_v2', '1', unixepoch())`); err != nil {
		log.Printf("[SYNC] could not store pull cursor marker: %v", err)
		return
	}
	log.Println("[SYNC] pull cursor reset once for legacy timestamp reconciliation")
}

func (s *sqliteDB) StartSyncWorker(syncURL, syncToken string) error {
	if syncURL == "" {
		log.Println("[DB] SYNC_URL not set — sync worker not started")
		return nil
	}
	s.syncURL = syncURL
	s.syncToken = syncToken
	s.syncDone = make(chan struct{})
	s.syncWake = make(chan struct{}, 1)

	enabled, explicit := s.readSyncEnabledSetting()
	if !explicit {
		// Migrate fresh/legacy installs to an explicit flat key. Without this,
		// a legacy global.cloud_sync_enabled=false keeps disabling every restart.
		enabled = true
	}
	if enabled {
		atomic.StoreInt32(&s.syncEnabled, 1)
	} else {
		atomic.StoreInt32(&s.syncEnabled, 0)
	}
	if !explicit {
		if err := s.writeSyncEnabledSetting(true); err != nil {
			log.Printf("[SYNC] could not persist default enabled state: %v", err)
		}
	}

	// Reconcile rows written by old code with text timestamps once, then repair
	// legacy queue rows before the first push: old delta_quantity inventory
	// rows and {"where":...} order rows cannot be understood by the deployed
	// worker, and retrying them forever blocks the queue.
	s.resetPullCursorOnce()
	s.repairSyncQueue()

	go func() {
		log.Printf("[SYNC] D1 sync worker started → %s (every %s, batch: %d, max retries: %d)",
			syncURL, syncInterval, syncBatchLimit, syncMaxRetries)

		// Startup sync after a short warm-up so the HTTP listener is ready.
		timer := time.NewTimer(3 * time.Second)
		select {
		case <-timer.C:
		case <-s.syncWake:
			timer.Stop()
		case <-s.syncDone:
			timer.Stop()
			log.Println("[SYNC] D1 sync worker stopped")
			return
		}
		s.runSyncCycle("startup")

		ticker := time.NewTicker(syncInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				s.runSyncCycle("scheduled")
			case <-s.syncWake:
				s.runSyncCycle("immediate")
			case <-s.syncDone:
				log.Println("[SYNC] D1 sync worker stopped")
				return
			}
		}
	}()
	return nil
}

func (s *sqliteDB) SetSyncEnabled(enabled bool) error {
	if enabled {
		atomic.StoreInt32(&s.syncEnabled, 1)
	} else {
		atomic.StoreInt32(&s.syncEnabled, 0)
	}

	if err := s.writeSyncEnabledSetting(enabled); err != nil {
		return err
	}
	if enabled {
		// A user who just turned sync on expects the backlog to move now, not
		// after the next tick. Reset dead-letter counters and wake the worker.
		s.repairSyncQueue()
		s.wakeSyncWorker()
	}
	return nil
}

func (s *sqliteDB) IsSyncEnabled() bool {
	return atomic.LoadInt32(&s.syncEnabled) == 1
}

// SyncEnabledState is deliberately named differently from IsSyncEnabled so the
// settings handler can detect the real SQLite engine with a narrow type
// assertion. Test doubles that embed a nil database.DB do not implement it.
func (s *sqliteDB) SyncEnabledState() bool {
	return s.IsSyncEnabled()
}

func (s *sqliteDB) TriggerImmediateSync() error {
	if !s.IsSyncEnabled() {
		return fmt.Errorf("sync is disabled")
	}
	log.Printf("[SYNC] manual immediate sync triggered")
	if !s.wakeSyncWorker() {
		go s.runSyncCycle("manual")
	}
	return nil
}

// repairSyncQueue converts legacy/malformed queued rows into payloads the
// deployed worker understands and resets transient retry counters.
func (s *sqliteDB) repairSyncQueue() {
	type queuedRow struct {
		ID, Table, Operation, Payload string
	}

	s.mu.Lock()
	rows, err := s.db.Query(`SELECT id, table_name, operation, payload FROM sync_queue WHERE synced = 0`)
	if err != nil {
		s.mu.Unlock()
		log.Printf("[SYNC-REPAIR] queue query failed: %v", err)
		return
	}
	var queued []queuedRow
	for rows.Next() {
		var q queuedRow
		if scanErr := rows.Scan(&q.ID, &q.Table, &q.Operation, &q.Payload); scanErr == nil {
			queued = append(queued, q)
		}
	}
	rows.Close()
	s.mu.Unlock()

	if len(queued) == 0 {
		return
	}

	repaired, skipped := 0, 0
	for _, q := range queued {
		table := strings.ToLower(strings.TrimSpace(q.Table))
		payload := q.Payload

		switch table {
		case "wipe_operational_data":
			// The worker deliberately refuses a global wipe. Keeping the row
			// pending would block the queue forever.
			s.markSynced(q.ID)
			skipped++
			continue

		case "inventory":
			var obj map[string]interface{}
			if json.Unmarshal([]byte(payload), &obj) != nil {
				s.markSynced(q.ID)
				skipped++
				continue
			}
			itemID, _ := obj["item_id"].(string)
			_, hasDelta := obj["delta_quantity"]
			name, _ := obj["name"].(string)
			if itemID != "" && (hasDelta || name == "") {
				item, getErr := s.GetInventoryItem(itemID)
				if getErr != nil || item == nil {
					s.markSynced(q.ID)
					skipped++
					continue
				}
				full, marshalErr := json.Marshal(item)
				if marshalErr == nil {
					var fullObj map[string]interface{}
					if json.Unmarshal(full, &fullObj) == nil {
						fullObj["updated_at"] = time.Now().Unix()
						if encoded, encodeErr := json.Marshal(fullObj); encodeErr == nil {
							payload = string(encoded)
							repaired++
						}
					}
				}
			}

		case "orders":
			var obj map[string]interface{}
			if json.Unmarshal([]byte(payload), &obj) != nil {
				s.markSynced(q.ID)
				skipped++
				continue
			}
			_, hasWhere := obj["where"]
			_, hasItems := obj["items"]
			_, hasItemsJSON := obj["items_json"]
			orderID, _ := obj["order_id"].(string)
			if hasWhere || orderID == "" || (!hasItems && !hasItemsJSON) {
				if orderID == "" {
					orderID = orderIDFromSyncPayload(obj)
				}
				if orderID == "" {
					s.markSynced(q.ID)
					skipped++
					continue
				}
				order, getErr := s.GetOrder(orderID)
				if getErr != nil || order == nil {
					// The order no longer exists locally (deleted/compacted).
					s.markSynced(q.ID)
					skipped++
					continue
				}
				full, marshalErr := json.Marshal(order)
				if marshalErr == nil {
					var fullObj map[string]interface{}
					if json.Unmarshal(full, &fullObj) == nil {
						if items, ok := fullObj["items"]; ok {
							if encoded, e := json.Marshal(items); e == nil {
								fullObj["items_json"] = string(encoded)
							}
						}
						if subs, ok := fullObj["sub_tickets"]; ok {
							if encoded, e := json.Marshal(subs); e == nil {
								fullObj["sub_tickets_json"] = string(encoded)
							}
						}
						fullObj["updated_at"] = time.Now().Unix()
						if encoded, e := json.Marshal(fullObj); e == nil {
							payload = string(encoded)
							repaired++
						}
					}
				}
			}
		}

		s.mu.Lock()
		if payload != q.Payload {
			_, err = s.db.Exec(`UPDATE sync_queue SET payload = ?, retry_count = 0 WHERE id = ?`, payload, q.ID)
		} else {
			_, err = s.db.Exec(`UPDATE sync_queue SET retry_count = 0 WHERE id = ?`, q.ID)
		}
		s.mu.Unlock()
		if err != nil {
			log.Printf("[SYNC-REPAIR] could not update %s: %v", q.ID, err)
		}
	}

	log.Printf("[SYNC-REPAIR] checked %d pending rows: repaired=%d skipped=%d; retries reset", len(queued), repaired, skipped)
}

// orderIDFromSyncPayload extracts an order id from either the documented
// {"where":{"order_id":"..."}} shape or a loose SQL-ish where string.
func orderIDFromSyncPayload(obj map[string]interface{}) string {
	if where, ok := obj["where"].(map[string]interface{}); ok {
		if id, ok := where["order_id"].(string); ok {
			return strings.TrimSpace(id)
		}
	}
	if where, ok := obj["where"].(string); ok {
		where = strings.TrimSpace(where)
		if idx := strings.Index(strings.ToLower(where), "order_id"); idx >= 0 {
			rest := where[idx+len("order_id"):]
			rest = strings.TrimLeft(rest, " \t\r\n=:'\"")
			end := strings.IndexAny(rest, " '\"\t\r\n)")
			if end >= 0 {
				rest = rest[:end]
			}
			return strings.TrimSpace(rest)
		}
	}
	if data, ok := obj["data"].(map[string]interface{}); ok {
		if id, ok := data["order_id"].(string); ok {
			return strings.TrimSpace(id)
		}
	}
	return ""
}

// ─────────────────────────────────────────────────────────────
//  Diagnostics & Danger Zone
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) EnqueueSyncOperation(tableName, operation, payload string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := fmt.Sprintf("sync_%s", uuid.New().String())
	_, err := s.db.Exec(
		`INSERT INTO sync_queue (id, table_name, operation, payload) VALUES (?, ?, ?, ?)`,
		id, tableName, operation, payload,
	)
	return err
}

func writeRawSettingWithSyncTx(tx *sql.Tx, key, rawValue string) error {
	nowUnix := time.Now().Unix()
	if _, err := tx.Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`, key, rawValue); err != nil {
		return err
	}
	_, _ = tx.Exec(`UPDATE settings SET updated_at = ? WHERE key = ?`, nowUnix, key)

	syncPayload, err := json.Marshal(map[string]interface{}{
		"key":        key,
		"value":      rawValue,
		"updated_at": nowUnix,
	})
	if err == nil {
		sqID := fmt.Sprintf("sq_%s", uuid.New().String())
		_, _ = tx.Exec(
			`INSERT INTO sync_queue (id, table_name, operation, payload, synced, retry_count, created_at)
			 VALUES (?, 'settings', 'INSERT', ?, 0, 0, ?)`,
			sqID, string(syncPayload), nowUnix,
		)
	}
	return nil
}

func writeMarshaledSettingWithSyncTx(tx *sql.Tx, key string, val interface{}) error {
	encoded, err := json.Marshal(val)
	if err != nil {
		return err
	}
	return writeRawSettingWithSyncTx(tx, key, string(encoded))
}

func decodeSettingMapTx(tx *sql.Tx, key string) map[string]interface{} {
	var raw string
	if err := tx.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&raw); err != nil || strings.TrimSpace(raw) == "" {
		return nil
	}
	var first interface{}
	if err := json.Unmarshal([]byte(raw), &first); err != nil {
		return nil
	}
	switch v := first.(type) {
	case map[string]interface{}:
		return v
	case string:
		var second map[string]interface{}
		if err := json.Unmarshal([]byte(v), &second); err == nil {
			return second
		}
	}
	return nil
}

func decodeSettingSliceTx(tx *sql.Tx, key string) []interface{} {
	var raw string
	if err := tx.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&raw); err != nil || strings.TrimSpace(raw) == "" {
		return nil
	}
	var first interface{}
	if err := json.Unmarshal([]byte(raw), &first); err != nil {
		return nil
	}
	switch v := first.(type) {
	case []interface{}:
		return v
	case string:
		var second []interface{}
		if err := json.Unmarshal([]byte(v), &second); err == nil {
			return second
		}
	}
	return nil
}

func recordWorkspaceUpper(m map[string]interface{}) string {
	for _, k := range []string{"workspace_id", "workspaceId", "workspace", "originWorkspace", "origin_workspace"} {
		if raw, ok := m[k]; ok && raw != nil {
			if s, okStr := raw.(string); okStr {
				u := strings.ToUpper(strings.TrimSpace(s))
				if u != "" {
					return u
				}
			}
		}
	}
	return ""
}

func isBlankOrGlobalWorkspace(ws string) bool {
	u := strings.ToUpper(strings.TrimSpace(ws))
	return u == "" || u == "ALL" || u == "GLOBAL"
}

func cleanPosSettingForWorkspaceTx(tx *sql.Tx, wsUpper string) {
	posData := decodeSettingMapTx(tx, "rms_pos_data")
	if posData == nil {
		clean := `{"currentOrderNumber":100,"tableDrafts":{},"cartStatus":{},"heldOrders":[]}`
		_ = writeMarshaledSettingWithSyncTx(tx, "rms_pos_data", clean)
		return
	}

	// Collect table IDs/numbers belonging to wsUpper or unscoped so we only clear those drafts
	scopedTables := make(map[string]bool)
	rows, err := tx.Query(`SELECT id, name, CAST(table_number AS TEXT) FROM tables WHERE UPPER(workspace_id) = ? OR workspace_id IS NULL OR TRIM(workspace_id) = ''`, wsUpper)
	if err == nil {
		for rows.Next() {
			var id, name, num string
			if err := rows.Scan(&id, &name, &num); err == nil {
				if id != "" {
					scopedTables[strings.ToUpper(strings.TrimSpace(id))] = true
				}
				if name != "" {
					scopedTables[strings.ToUpper(strings.TrimSpace(name))] = true
				}
				if num != "" {
					scopedTables[strings.ToUpper(strings.TrimSpace(num))] = true
					scopedTables["T-"+strings.ToUpper(strings.TrimSpace(num))] = true
				}
			}
		}
		rows.Close()
	}

	shouldRemoveTableKey := func(tableKey string) bool {
		tk := strings.ToUpper(strings.TrimSpace(tableKey))
		if tk == "" || tk == "WALK_IN" || tk == "WALK-IN" || tk == "TAKEOUT" || tk == "DELIVERY" || strings.HasPrefix(tk, wsUpper+":") {
			return true
		}
		return scopedTables[tk]
	}

	if drafts, ok := posData["tableDrafts"].(map[string]interface{}); ok {
		for k, v := range drafts {
			if m, okM := v.(map[string]interface{}); okM {
				entryWs := recordWorkspaceUpper(m)
				if entryWs != "" && !isBlankOrGlobalWorkspace(entryWs) {
					if entryWs == wsUpper {
						delete(drafts, k)
					}
					continue
				}
			}
			if shouldRemoveTableKey(k) {
				delete(drafts, k)
			}
		}
		posData["tableDrafts"] = drafts
	} else {
		posData["tableDrafts"] = map[string]interface{}{}
	}

	if statuses, ok := posData["cartStatus"].(map[string]interface{}); ok {
		for k := range statuses {
			if shouldRemoveTableKey(k) {
				delete(statuses, k)
			}
		}
		posData["cartStatus"] = statuses
	} else {
		posData["cartStatus"] = map[string]interface{}{}
	}

	if held, ok := posData["heldOrders"].([]interface{}); ok {
		kept := make([]interface{}, 0, len(held))
		for _, item := range held {
			if m, okM := item.(map[string]interface{}); okM {
				entryWs := recordWorkspaceUpper(m)
				if entryWs == wsUpper || isBlankOrGlobalWorkspace(entryWs) {
					continue
				}
			}
			kept = append(kept, item)
		}
		posData["heldOrders"] = kept
	} else {
		posData["heldOrders"] = []interface{}{}
	}

	var remainingOrders int
	_ = tx.QueryRow(`SELECT COUNT(*) FROM orders`).Scan(&remainingOrders)
	if remainingOrders == 0 {
		posData["currentOrderNumber"] = 100
	}

	if b, err := json.Marshal(posData); err == nil {
		_ = writeMarshaledSettingWithSyncTx(tx, "rms_pos_data", string(b))
	}
}

func cleanRosterSettingForWorkspaceTx(tx *sql.Tx, wsUpper string) {
	rosterData := decodeSettingMapTx(tx, "rms_roster_data")
	if rosterData == nil {
		clean := `{"schedule":[],"rosterPublishStatus":{},"rostersByWorkspace":{},"publishMetaByWorkspace":{},"clockedInStaff":{},"completedShifts":[],"salaryAdjustments":{}}`
		_ = writeMarshaledSettingWithSyncTx(tx, "rms_roster_data", clean)
		return
	}

	staffWorkspace := make(map[string]string)
	rows, err := tx.Query(`SELECT id, COALESCE(workspace_id, '') FROM staff`)
	if err == nil {
		for rows.Next() {
			var id, ws string
			if err := rows.Scan(&id, &ws); err == nil {
				staffWorkspace[id] = strings.ToUpper(strings.TrimSpace(ws))
			}
		}
		rows.Close()
	}

	belongsToWipedWorkspace := func(m map[string]interface{}, empID string) bool {
		if m != nil {
			entryWs := recordWorkspaceUpper(m)
			if entryWs != "" && !isBlankOrGlobalWorkspace(entryWs) {
				return entryWs == wsUpper
			}
		}
		empWs := staffWorkspace[empID]
		if empWs != "" && !isBlankOrGlobalWorkspace(empWs) {
			return empWs == wsUpper
		}
		// Unscoped/shared staff operational shifts in active local terminal are cleared on wipe
		return true
	}

	extractEmpID := func(m map[string]interface{}) string {
		for _, k := range []string{"employeeId", "employee_id", "staffId", "staff_id", "id"} {
			if raw, ok := m[k]; ok {
				if s, okStr := raw.(string); okStr && s != "" {
					return s
				}
			}
		}
		return ""
	}

	if sched, ok := rosterData["schedule"].([]interface{}); ok {
		kept := make([]interface{}, 0, len(sched))
		for _, item := range sched {
			if m, okM := item.(map[string]interface{}); okM {
				if belongsToWipedWorkspace(m, extractEmpID(m)) {
					continue
				}
			}
			kept = append(kept, item)
		}
		rosterData["schedule"] = kept
	} else {
		rosterData["schedule"] = []interface{}{}
	}

	if completed, ok := rosterData["completedShifts"].([]interface{}); ok {
		kept := make([]interface{}, 0, len(completed))
		for _, item := range completed {
			if m, okM := item.(map[string]interface{}); okM {
				if belongsToWipedWorkspace(m, extractEmpID(m)) {
					continue
				}
			}
			kept = append(kept, item)
		}
		rosterData["completedShifts"] = kept
	} else {
		rosterData["completedShifts"] = []interface{}{}
	}

	if clocked, ok := rosterData["clockedInStaff"].(map[string]interface{}); ok {
		for empID, val := range clocked {
			var m map[string]interface{}
			if cast, okM := val.(map[string]interface{}); okM {
				m = cast
			}
			if belongsToWipedWorkspace(m, empID) {
				delete(clocked, empID)
			} else if m != nil {
				m["shiftSales"] = 0
				m["orderCount"] = 0
			}
		}
		rosterData["clockedInStaff"] = clocked
	} else {
		rosterData["clockedInStaff"] = map[string]interface{}{}
	}

	if adjs, ok := rosterData["salaryAdjustments"].(map[string]interface{}); ok {
		for empID, val := range adjs {
			var m map[string]interface{}
			if cast, okM := val.(map[string]interface{}); okM {
				m = cast
			}
			if belongsToWipedWorkspace(m, empID) {
				delete(adjs, empID)
			}
		}
		rosterData["salaryAdjustments"] = adjs
	}

	if byWs, ok := rosterData["rostersByWorkspace"].(map[string]interface{}); ok {
		for k := range byWs {
			ku := strings.ToUpper(strings.TrimSpace(k))
			if ku == wsUpper || isBlankOrGlobalWorkspace(ku) {
				delete(byWs, k)
			}
		}
		rosterData["rostersByWorkspace"] = byWs
	}

	if metaByWs, ok := rosterData["publishMetaByWorkspace"].(map[string]interface{}); ok {
		for k := range metaByWs {
			ku := strings.ToUpper(strings.TrimSpace(k))
			if ku == wsUpper || isBlankOrGlobalWorkspace(ku) {
				delete(metaByWs, k)
			}
		}
		rosterData["publishMetaByWorkspace"] = metaByWs
	}

	if schedSlice, _ := rosterData["schedule"].([]interface{}); len(schedSlice) == 0 {
		rosterData["rosterPublishStatus"] = map[string]interface{}{}
	}

	if b, err := json.Marshal(rosterData); err == nil {
		_ = writeMarshaledSettingWithSyncTx(tx, "rms_roster_data", string(b))
	}
}

func cleanAuditLogsSettingForWorkspaceTx(tx *sql.Tx, wsUpper string) {
	logs := decodeSettingSliceTx(tx, "rms_audit_logs")
	if logs == nil {
		_ = writeMarshaledSettingWithSyncTx(tx, "rms_audit_logs", "[]")
		return
	}
	kept := make([]interface{}, 0, len(logs))
	for _, entry := range logs {
		if m, okM := entry.(map[string]interface{}); okM {
			entryWs := recordWorkspaceUpper(m)
			if entryWs == wsUpper || isBlankOrGlobalWorkspace(entryWs) {
				continue
			}
		}
		kept = append(kept, entry)
	}
	if b, err := json.Marshal(kept); err == nil {
		_ = writeMarshaledSettingWithSyncTx(tx, "rms_audit_logs", string(b))
	}
}

func (s *sqliteDB) WipeLocalOperationalData() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	tables := []string{
		"orders",
		"transactions",
		"print_jobs",
		"notifications",
		"shifts",
		"roster",
		"manager_overrides",
		"audit_logs",
		"zreports",
		"idempotency_keys",
	}

	for _, table := range tables {
		_, _ = tx.Exec(fmt.Sprintf("DELETE FROM %s;", table))
		if _, err := tx.Exec("DELETE FROM sqlite_sequence WHERE name=?;", table); err != nil {
			log.Printf("[WIPE] Note: Could not reset sequence for %s: %v", table, err)
		}
	}

	_, _ = tx.Exec("DELETE FROM notification_reads;")
	_, _ = tx.Exec("UPDATE tables SET status = 'AVAILABLE';")
	_, _ = tx.Exec("DELETE FROM ai_conversation_orders;")
	_, _ = tx.Exec("UPDATE ai_conversations SET linked_order_id = '', staged_order_id = '', order_stage = '', receipt_url = '', needs_handover = 0, handover_reason = '', handover_at = 0;")
	_, _ = tx.Exec("DELETE FROM sync_queue;")
	_, _ = tx.Exec("DELETE FROM settings WHERE key LIKE 'register_shift_state_%';")

	for _, ws := range []string{"RESTAURANT", "BAR_GRILL", "WHATSAPP"} {
		closedRegisterState := fmt.Sprintf(`{"workspace_id":"%s","status":"CLOSED","opening_float":0,"float_set_manually":false,"opened_at":0}`, ws)
		_ = writeRawSettingWithSyncTx(tx, fmt.Sprintf("register_shift_state_%s", ws), closedRegisterState)
	}
	_ = writeMarshaledSettingWithSyncTx(tx, "rms_pos_data", `{"currentOrderNumber":100,"tableDrafts":{},"cartStatus":{},"heldOrders":[]}`)
	_ = writeMarshaledSettingWithSyncTx(tx, "rms_roster_data", `{"schedule":[],"rosterPublishStatus":{},"rostersByWorkspace":{},"publishMetaByWorkspace":{},"clockedInStaff":{},"completedShifts":[],"salaryAdjustments":{}}`)
	_ = writeMarshaledSettingWithSyncTx(tx, "rms_audit_logs", `[]`)

	return tx.Commit()
}

// WipeWorkspaceData deletes all operational records belonging to a specific workspace
// (plus any orphaned/unscoped ghost records) from the local SQLite database,
// leaving all other named workspaces completely untouched.
func (s *sqliteDB) WipeWorkspaceData(workspaceID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	wsUpper := strings.ToUpper(strings.TrimSpace(workspaceID))
	if wsUpper == "" || wsUpper == "ALL" {
		tx.Rollback()
		s.mu.Unlock()
		err := s.WipeLocalOperationalData()
		s.mu.Lock()
		return err
	}

	const scopedOrGhost = "UPPER(workspace_id) = ? OR workspace_id IS NULL OR TRIM(workspace_id) = '' OR UPPER(workspace_id) IN ('ALL', 'GLOBAL')"

	// 1. Delete orders and transactions (including any unscoped/ghost records)
	if _, err := tx.Exec("DELETE FROM orders WHERE "+scopedOrGhost, wsUpper); err != nil {
		log.Printf("[WIPE] failed to delete from orders for workspace %s: %v", wsUpper, err)
	}
	if _, err := tx.Exec("DELETE FROM transactions WHERE "+scopedOrGhost, wsUpper); err != nil {
		log.Printf("[WIPE] failed to delete from transactions for workspace %s: %v", wsUpper, err)
	}

	// 2. Delete print jobs
	if _, err := tx.Exec("DELETE FROM print_jobs WHERE "+scopedOrGhost, wsUpper); err != nil {
		log.Printf("[WIPE] failed to delete from print_jobs for workspace %s: %v", wsUpper, err)
	}

	// 3. Delete notifications for this workspace
	if _, err := tx.Exec("DELETE FROM notifications WHERE "+scopedOrGhost, wsUpper); err != nil {
		log.Printf("[WIPE] failed to delete from notifications for workspace %s: %v", wsUpper, err)
	}
	_, _ = tx.Exec("DELETE FROM notification_reads WHERE notification_id NOT IN (SELECT id FROM notifications)")

	// 4. Reset table status to AVAILABLE for this workspace
	if _, err := tx.Exec("UPDATE tables SET status = 'AVAILABLE' WHERE UPPER(workspace_id) = ? OR workspace_id IS NULL OR TRIM(workspace_id) = ''", wsUpper); err != nil {
		log.Printf("[WIPE] failed to reset tables for workspace %s: %v", wsUpper, err)
	}

	// 5. Clear shifts and clock-outs for staff in this workspace (and shared/unscoped staff)
	if _, err := tx.Exec(`DELETE FROM shifts WHERE staff_id IN (SELECT id FROM staff WHERE UPPER(workspace_id) = ? OR workspace_id IS NULL OR TRIM(workspace_id) = '' OR UPPER(workspace_id) IN ('ALL', 'GLOBAL'))`, wsUpper); err != nil {
		log.Printf("[WIPE] failed to delete shifts for workspace %s: %v", wsUpper, err)
	}

	// 6. Clear roster schedule for staff in this workspace (and shared/unscoped staff)
	if _, err := tx.Exec(`DELETE FROM roster WHERE staff_id IN (SELECT id FROM staff WHERE UPPER(workspace_id) = ? OR workspace_id IS NULL OR TRIM(workspace_id) = '' OR UPPER(workspace_id) IN ('ALL', 'GLOBAL'))`, wsUpper); err != nil {
		log.Printf("[WIPE] failed to delete roster for workspace %s: %v", wsUpper, err)
	}

	// 7. Clear manager overrides for this workspace
	if _, err := tx.Exec("DELETE FROM manager_overrides WHERE "+scopedOrGhost, wsUpper); err != nil {
		log.Printf("[WIPE] failed to delete manager_overrides for workspace %s: %v", wsUpper, err)
	}

	// 8. Clear audit logs for this workspace
	if _, err := tx.Exec("DELETE FROM audit_logs WHERE "+scopedOrGhost, wsUpper); err != nil {
		log.Printf("[WIPE] failed to delete audit_logs for workspace %s: %v", wsUpper, err)
	}

	// 9. Clear zreports for this workspace
	if _, err := tx.Exec("DELETE FROM zreports WHERE "+scopedOrGhost, wsUpper); err != nil {
		log.Printf("[WIPE] failed to delete zreports for workspace %s: %v", wsUpper, err)
	}

	// 10. Clear idempotency keys so fresh orders after wipe never hit stale dedup responses
	_, _ = tx.Exec("DELETE FROM idempotency_keys")

	// 11. Clean up AI conversation order linkages & handovers for deleted orders
	_, _ = tx.Exec("DELETE FROM ai_conversation_orders WHERE UPPER(workspace_id) = ? OR workspace_id IS NULL OR TRIM(workspace_id) = '' OR order_id NOT IN (SELECT order_id FROM orders)", wsUpper)
	_, _ = tx.Exec("UPDATE ai_conversations SET linked_order_id = '', staged_order_id = '', order_stage = '', receipt_url = '', needs_handover = 0, handover_reason = '', handover_at = 0 WHERE UPPER(workspace_id) = ? OR (linked_order_id != '' AND linked_order_id NOT IN (SELECT order_id FROM orders)) OR (staged_order_id != '' AND staged_order_id NOT IN (SELECT order_id FROM orders))", wsUpper)

	// 12. Clear stale sync_queue entries for this workspace (and orphaned operational rows) BEFORE queuing clean settings
	_, _ = tx.Exec(`DELETE FROM sync_queue WHERE payload LIKE ?`, "%"+wsUpper+"%")
	_, _ = tx.Exec(`DELETE FROM sync_queue WHERE table_name IN ('orders', 'transactions') AND (payload LIKE '%"workspace_id":""%' OR payload LIKE '%"workspace_id":"ALL"%' OR payload LIKE '%"workspace_id":"GLOBAL"%')`)

	// 13. Reset live cash register shift state and clean operational settings blobs + enqueue settings sync to D1
	closedRegisterState := fmt.Sprintf(`{"workspace_id":"%s","status":"CLOSED","opening_float":0,"float_set_manually":false,"opened_at":0}`, wsUpper)
	_ = writeRawSettingWithSyncTx(tx, fmt.Sprintf("register_shift_state_%s", wsUpper), closedRegisterState)
	cleanPosSettingForWorkspaceTx(tx, wsUpper)
	cleanRosterSettingForWorkspaceTx(tx, wsUpper)
	cleanAuditLogsSettingForWorkspaceTx(tx, wsUpper)

	return tx.Commit()
}

// PurgeGhostData strictly deletes orders and transactions that lack a valid workspace identifier.
func (s *sqliteDB) PurgeGhostData() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	ghostCondition := "workspace_id IS NULL OR UPPER(workspace_id) IN ('', 'ALL', 'GLOBAL')"
	scopedTables := []string{"orders", "transactions", "print_jobs"}
	for _, table := range scopedTables {
		_, err := tx.Exec(fmt.Sprintf("DELETE FROM %s WHERE %s", table, ghostCondition))
		if err != nil {
			log.Printf("[WIPE] failed to purge ghost data from %s: %v", table, err)
		}
	}

	return tx.Commit()
}

// PauseSyncWorker temporarily halts background push and pull cycles.
// Must be followed by ResumeSyncWorker once the wipe is complete.
func (s *sqliteDB) PauseSyncWorker() {
	atomic.StoreInt32(&s.syncPaused, 1)
	log.Printf("[SYNC] sync worker paused for wipe operation")
}

// ResumeSyncWorker re-enables background sync after a wipe.
func (s *sqliteDB) ResumeSyncWorker() {
	atomic.StoreInt32(&s.syncPaused, 0)
	log.Printf("[SYNC] sync worker resumed")
}

// Transactions// newTransactionID returns a unique identifier for payment rows. Transaction IDs
// are decoupled from order IDs so a single order can own multiple payments (splits).
func newTransactionID() string {
	return fmt.Sprintf("tx_%d", time.Now().UnixNano())
}

// insertTxSQL lists the columns written for a transaction row (single or batch).
func insertTxSQL() string {
	return `
		INSERT INTO transactions (
			id, order_id, workspace_id, timestamp, items_json, subtotal, tax, total,
			amount_paid, calculated_tip,
			payment_method, order_type, table_name, receipt_printed,
			waiter, server_staff_id, server_role,
			payer_label, payer_index, payment_batch_id,
			gross_allocation, discount_amount, discount_type, net_amount,
			extra_charges_json, extra_charges_total
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
}

type sqlExecer interface {
	Exec(query string, args ...interface{}) (sql.Result, error)
}

func insertTransactionRow(ex sqlExecer, tx *models.Transaction) error {
	itemsJSON, err := json.Marshal(tx.Items)
	if err != nil {
		return err
	}
	extraChargesJSON, err := json.Marshal(tx.ExtraCharges)
	if err != nil {
		extraChargesJSON = []byte("[]")
	}

	tx.ReceiptPrinted = true // Auto-flag as printed on checkout confirmation
	_, err = ex.Exec(insertTxSQL(),
		tx.ID, tx.OrderID, tx.WorkspaceID, tx.Timestamp, string(itemsJSON),
		tx.Subtotal, tx.Tax, tx.Total, tx.AmountPaid, tx.CalculatedTip, tx.PaymentMethod,
		tx.OrderType, tx.Table, 1,
		tx.Waiter, tx.ServerStaffID, tx.ServerRole,
		tx.PayerLabel, tx.PayerIndex, tx.PaymentBatchID,
		tx.GrossAllocation, tx.DiscountAmount, tx.DiscountType, tx.NetAmount,
		string(extraChargesJSON), tx.ExtraChargesTotal,
	)
	return err
}

func (s *sqliteDB) RecordTransaction(tx *models.Transaction) error {
	if tx.OrderID == "" {
		return fmt.Errorf("transaction: order_id is required")
	}
	if tx.ID == "" {
		tx.ID = newTransactionID()
	}

	s.mu.Lock()
	err := insertTransactionRow(s.db, tx)
	s.mu.Unlock()
	if err != nil {
		return err
	}

	s.enqueueTxSync(tx)
	return nil
}

// RecordTransactionIdempotent commits the payment row and its replay response
// in one SQLite transaction. When the key already exists it returns false and
// changes nothing, so a retry can never create a second payment.
func (s *sqliteDB) RecordTransactionIdempotent(key string, tx *models.Transaction, response []byte) (bool, error) {
	if tx.OrderID == "" {
		return false, fmt.Errorf("transaction: order_id is required")
	}
	if tx.ID == "" {
		tx.ID = newTransactionID()
	}

	s.mu.Lock()
	dbTx, err := s.db.Begin()
	if err != nil {
		s.mu.Unlock()
		return false, err
	}

	var existing string
	lookupErr := dbTx.QueryRow("SELECT response FROM idempotency_keys WHERE key = ?", key).Scan(&existing)
	if lookupErr == nil {
		_ = dbTx.Rollback()
		s.mu.Unlock()
		return false, nil
	}
	if lookupErr != sql.ErrNoRows {
		_ = dbTx.Rollback()
		s.mu.Unlock()
		return false, lookupErr
	}

	if err = insertTransactionRow(dbTx, tx); err != nil {
		_ = dbTx.Rollback()
		s.mu.Unlock()
		return false, err
	}
	if _, err = dbTx.Exec("INSERT INTO idempotency_keys (key, response) VALUES (?, ?)", key, string(response)); err != nil {
		_ = dbTx.Rollback()
		s.mu.Unlock()
		return false, err
	}
	if err = dbTx.Commit(); err != nil {
		_ = dbTx.Rollback()
		s.mu.Unlock()
		return false, err
	}
	s.mu.Unlock()

	s.enqueueTxSync(tx)
	return true, nil
}

// RecordTransactionsIdempotent is the split-bill equivalent of
// RecordTransactionIdempotent: every row and the replay response commit
// together, or nothing does.
func (s *sqliteDB) RecordTransactionsIdempotent(key string, txs []models.Transaction, response []byte) (bool, error) {
	if len(txs) == 0 {
		return false, fmt.Errorf("transaction: empty batch")
	}
	seen := make(map[string]bool, len(txs))
	for i := range txs {
		if txs[i].OrderID == "" {
			return false, fmt.Errorf("transaction: order_id is required (row %d)", i+1)
		}
		if txs[i].ID == "" {
			return false, fmt.Errorf("transaction: id is required (row %d)", i+1)
		}
		if seen[txs[i].ID] {
			return false, fmt.Errorf("transaction: duplicate id %q in batch (row %d)", txs[i].ID, i+1)
		}
		seen[txs[i].ID] = true
	}

	s.mu.Lock()
	dbTx, err := s.db.Begin()
	if err != nil {
		s.mu.Unlock()
		return false, err
	}

	var existing string
	lookupErr := dbTx.QueryRow("SELECT response FROM idempotency_keys WHERE key = ?", key).Scan(&existing)
	if lookupErr == nil {
		_ = dbTx.Rollback()
		s.mu.Unlock()
		return false, nil
	}
	if lookupErr != sql.ErrNoRows {
		_ = dbTx.Rollback()
		s.mu.Unlock()
		return false, lookupErr
	}

	for i := range txs {
		if err = insertTransactionRow(dbTx, &txs[i]); err != nil {
			_ = dbTx.Rollback()
			s.mu.Unlock()
			return false, err
		}
	}
	if _, err = dbTx.Exec("INSERT INTO idempotency_keys (key, response) VALUES (?, ?)", key, string(response)); err != nil {
		_ = dbTx.Rollback()
		s.mu.Unlock()
		return false, err
	}
	if err = dbTx.Commit(); err != nil {
		_ = dbTx.Rollback()
		s.mu.Unlock()
		return false, err
	}
	s.mu.Unlock()

	for i := range txs {
		s.enqueueTxSync(&txs[i])
	}
	return true, nil
}

// RecordTransactions atomically persists multiple payment records (e.g. the payer
// rows of a split bill), all linked back to the same parent order_id. Any row
// without an id gets a generated one; the whole batch is committed or rolled back
// together so a split can never be half-recorded.
func (s *sqliteDB) RecordTransactions(txs []models.Transaction) error {
	if len(txs) == 0 {
		return fmt.Errorf("transaction: empty batch")
	}

	now := time.Now().UnixNano()
	seen := make(map[string]bool, len(txs))
	for i := range txs {
		if txs[i].OrderID == "" {
			return fmt.Errorf("transaction: order_id is required (row %d)", i+1)
		}
		if txs[i].ID == "" {
			txs[i].ID = fmt.Sprintf("tx_%d_%d", now, i)
		}
		if seen[txs[i].ID] {
			return fmt.Errorf("transaction: duplicate id %q in batch (row %d)", txs[i].ID, i+1)
		}
		seen[txs[i].ID] = true
	}

	s.mu.Lock()
	dbTx, err := s.db.Begin()
	if err != nil {
		s.mu.Unlock()
		return err
	}

	for i := range txs {
		itemsJSON, err := json.Marshal(txs[i].Items)
		if err != nil {
			_ = dbTx.Rollback()
			s.mu.Unlock()
			return err
		}
		extraChargesJSON, err := json.Marshal(txs[i].ExtraCharges)
		if err != nil {
			extraChargesJSON = []byte("[]")
		}
		txs[i].ReceiptPrinted = true // Auto-flag as printed on checkout confirmation
		receiptPrinted := 1
		_, err = dbTx.Exec(insertTxSQL(),
			txs[i].ID, txs[i].OrderID, txs[i].WorkspaceID, txs[i].Timestamp, string(itemsJSON),
			txs[i].Subtotal, txs[i].Tax, txs[i].Total, txs[i].AmountPaid, txs[i].CalculatedTip, txs[i].PaymentMethod,
			txs[i].OrderType, txs[i].Table, receiptPrinted,
			txs[i].Waiter, txs[i].ServerStaffID, txs[i].ServerRole,
			txs[i].PayerLabel, txs[i].PayerIndex, txs[i].PaymentBatchID,
			txs[i].GrossAllocation, txs[i].DiscountAmount, txs[i].DiscountType, txs[i].NetAmount,
			string(extraChargesJSON), txs[i].ExtraChargesTotal,
		)
		if err != nil {
			_ = dbTx.Rollback()
			s.mu.Unlock()
			return err
		}
	}

	if err := dbTx.Commit(); err != nil {
		_ = dbTx.Rollback()
		s.mu.Unlock()
		return err
	}

	// Queue each row for D1 sync after commit — s.mu is no longer held.
	s.mu.Unlock()
	for i := range txs {
		s.enqueueTxSync(&txs[i])
	}
	return nil
}

// enqueueTxSync queues a transaction row for D1 sync using snake_case keys that
// match the Cloudflare worker's TABLE_CONFIG.transactions columns. Callers must
// NOT hold s.mu when calling (enqueueSync takes the lock itself).
func (s *sqliteDB) enqueueTxSync(tx *models.Transaction) {
	receiptPrinted := 0
	if tx.ReceiptPrinted {
		receiptPrinted = 1
	}
	itemsJSON, err := json.Marshal(tx.Items)
	if err != nil {
		log.Printf("[SYNC] marshal items failed for tx %s: %v", tx.ID, err)
		itemsJSON = []byte("[]")
	}
	extraChargesJSON, err := json.Marshal(tx.ExtraCharges)
	if err != nil {
		extraChargesJSON = []byte("[]")
	}
	payload := map[string]interface{}{
		"id":                  tx.ID,
		"order_id":            tx.OrderID,
		"workspace_id":        string(tx.WorkspaceID),
		"timestamp":           tx.Timestamp,
		"items_json":          string(itemsJSON),
		"updated_at":          time.Now().Unix(),
		"subtotal":            tx.Subtotal,
		"tax":                 tx.Tax,
		"total":               tx.Total,
		"amount_paid":         tx.AmountPaid,
		"calculated_tip":      tx.CalculatedTip,
		"payment_method":      tx.PaymentMethod,
		"order_type":          tx.OrderType,
		"table_name":          tx.Table,
		"receipt_printed":     receiptPrinted,
		"waiter":              tx.Waiter,
		"server_staff_id":     tx.ServerStaffID,
		"server_role":         tx.ServerRole,
		"status":              tx.Status,
		"refunded_amount":     tx.RefundedAmount,
		"refund_logs":         tx.RefundLogs,
		"payer_label":         tx.PayerLabel,
		"payer_index":         tx.PayerIndex,
		"gross_allocation":    tx.GrossAllocation,
		"discount_amount":     tx.DiscountAmount,
		"discount_type":       tx.DiscountType,
		"net_amount":          tx.NetAmount,
		"extra_charges_json":  string(extraChargesJSON),
		"extra_charges_total": tx.ExtraChargesTotal,
	}
	s.enqueueSync("transactions", "INSERT", payload)
}

func (s *sqliteDB) GetTransactions() ([]models.Transaction, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	query := `SELECT 
		t.id, t.order_id, t.workspace_id, t.timestamp, t.items_json, t.subtotal, t.tax, t.total,
		t.amount_paid, t.calculated_tip,
		t.payment_method, t.order_type, t.table_name, t.receipt_printed,
		t.waiter, t.server_staff_id, t.server_role,
		t.payer_label, t.payer_index, t.payment_batch_id,
		t.status, t.refunded_amount, t.refund_logs,
		t.gross_allocation, t.discount_amount, t.discount_type, t.net_amount,
		IFNULL(o.server_notes, '') as server_notes,
		CASE
			WHEN IFNULL(t.extra_charges_total, 0.0) > 0 OR LENGTH(TRIM(IFNULL(t.extra_charges_json, '[]'))) > 2
				THEN IFNULL(t.extra_charges_json, '[]')
			WHEN IFNULL(t.payer_label, '') = '' AND IFNULL(o.extra_charges_total, 0.0) > 0 AND ABS((t.total + IFNULL(t.discount_amount, 0.0)) - IFNULL(o.total, 0.0)) < 0.05
				THEN IFNULL(o.extra_charges_json, '[]')
			ELSE '[]'
		END as extra_charges_json,
		CASE
			WHEN IFNULL(t.extra_charges_total, 0.0) > 0
				THEN t.extra_charges_total
			WHEN IFNULL(t.payer_label, '') = '' AND IFNULL(o.extra_charges_total, 0.0) > 0 AND ABS((t.total + IFNULL(t.discount_amount, 0.0)) - IFNULL(o.total, 0.0)) < 0.05
				THEN IFNULL(o.extra_charges_total, 0.0)
			ELSE 0.0
		END as extra_charges_total
	FROM transactions t
	LEFT JOIN orders o ON t.order_id = o.order_id
	WHERE t.workspace_id IS NOT NULL AND UPPER(t.workspace_id) NOT IN ('', 'ALL', 'GLOBAL')
	ORDER BY t.timestamp DESC`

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
		var status, refundLogs *string
		var refundedAmount *float64
		var extraChargesJSON string
		var extraChargesTotal float64
		err := rows.Scan(
			&tx.ID, &tx.OrderID, &tx.WorkspaceID, &tx.Timestamp, &itemsJSON, &tx.Subtotal, &tx.Tax, &tx.Total,
			&tx.AmountPaid, &tx.CalculatedTip,
			&tx.PaymentMethod, &tx.OrderType, &tx.Table, &receiptPrinted,
			&tx.Waiter, &tx.ServerStaffID, &tx.ServerRole,
			&tx.PayerLabel, &tx.PayerIndex, &tx.PaymentBatchID,
			&status, &refundedAmount, &refundLogs,
			&tx.GrossAllocation, &tx.DiscountAmount, &tx.DiscountType, &tx.NetAmount,
			&tx.ServerNotes,
			&extraChargesJSON, &extraChargesTotal,
		)
		if err != nil {
			return nil, err
		}
		if status != nil {
			tx.Status = *status
		}
		if refundedAmount != nil {
			tx.RefundedAmount = *refundedAmount
		}
		if refundLogs != nil {
			tx.RefundLogs = *refundLogs
		}

		if receiptPrinted == 1 {
			tx.ReceiptPrinted = true
		}

		tx.ExtraChargesTotal = extraChargesTotal
		_ = json.Unmarshal([]byte(extraChargesJSON), &tx.ExtraCharges)

		if err := json.Unmarshal([]byte(itemsJSON), &tx.Items); err != nil {
			// Skip or log
		}

		txs = append(txs, tx)
	}
	return txs, nil
}

func (s *sqliteDB) GetTransactionsByWorkspace(workspaceID string) ([]models.Transaction, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	query := `SELECT 
		t.id, t.order_id, t.workspace_id, t.timestamp, t.items_json, t.subtotal, t.tax, t.total,
		t.amount_paid, t.calculated_tip,
		t.payment_method, t.order_type, t.table_name, t.receipt_printed,
		t.waiter, t.server_staff_id, t.server_role,
		t.payer_label, t.payer_index, t.payment_batch_id,
		t.status, t.refunded_amount, t.refund_logs,
		t.gross_allocation, t.discount_amount, t.discount_type, t.net_amount,
		IFNULL(o.server_notes, '') as server_notes,
		CASE
			WHEN IFNULL(t.extra_charges_total, 0.0) > 0 OR LENGTH(TRIM(IFNULL(t.extra_charges_json, '[]'))) > 2
				THEN IFNULL(t.extra_charges_json, '[]')
			WHEN IFNULL(t.payer_label, '') = '' AND IFNULL(o.extra_charges_total, 0.0) > 0 AND ABS((t.total + IFNULL(t.discount_amount, 0.0)) - IFNULL(o.total, 0.0)) < 0.05
				THEN IFNULL(o.extra_charges_json, '[]')
			ELSE '[]'
		END as extra_charges_json,
		CASE
			WHEN IFNULL(t.extra_charges_total, 0.0) > 0
				THEN t.extra_charges_total
			WHEN IFNULL(t.payer_label, '') = '' AND IFNULL(o.extra_charges_total, 0.0) > 0 AND ABS((t.total + IFNULL(t.discount_amount, 0.0)) - IFNULL(o.total, 0.0)) < 0.05
				THEN IFNULL(o.extra_charges_total, 0.0)
			ELSE 0.0
		END as extra_charges_total
	FROM transactions t
	LEFT JOIN orders o ON t.order_id = o.order_id
	WHERE t.workspace_id = ? ORDER BY t.timestamp DESC`

	rows, err := s.db.Query(query, workspaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var txs []models.Transaction
	for rows.Next() {
		var tx models.Transaction
		var itemsJSON string
		var receiptPrinted int
		var status, refundLogs *string
		var refundedAmount *float64
		var extraChargesJSON string
		var extraChargesTotal float64
		err := rows.Scan(
			&tx.ID, &tx.OrderID, &tx.WorkspaceID, &tx.Timestamp, &itemsJSON, &tx.Subtotal, &tx.Tax, &tx.Total,
			&tx.AmountPaid, &tx.CalculatedTip,
			&tx.PaymentMethod, &tx.OrderType, &tx.Table, &receiptPrinted,
			&tx.Waiter, &tx.ServerStaffID, &tx.ServerRole,
			&tx.PayerLabel, &tx.PayerIndex, &tx.PaymentBatchID,
			&status, &refundedAmount, &refundLogs,
			&tx.GrossAllocation, &tx.DiscountAmount, &tx.DiscountType, &tx.NetAmount,
			&tx.ServerNotes,
			&extraChargesJSON, &extraChargesTotal,
		)
		if err != nil {
			return nil, err
		}
		if status != nil {
			tx.Status = *status
		}
		if refundedAmount != nil {
			tx.RefundedAmount = *refundedAmount
		}
		if refundLogs != nil {
			tx.RefundLogs = *refundLogs
		}
		if receiptPrinted == 1 {
			tx.ReceiptPrinted = true
		}
		tx.ExtraChargesTotal = extraChargesTotal
		_ = json.Unmarshal([]byte(extraChargesJSON), &tx.ExtraCharges)
		if err := json.Unmarshal([]byte(itemsJSON), &tx.Items); err != nil {
			// Skip or log
		}
		txs = append(txs, tx)
	}
	return txs, nil
}

func (s *sqliteDB) GetTransactionsScoped(scopeWorkspace string) ([]models.Transaction, error) {
	log.Printf("[DB] GetTransactionsScoped: scopeWorkspace=%s", scopeWorkspace)
	if scopeWorkspace == "" {
		// Global scope: return all transactions
		log.Printf("[DB] GetTransactionsScoped: returning ALL transactions (global scope)")
		return s.GetTransactions()
	}

	// Workspace scope: return only transactions from that workspace
	return s.GetTransactionsByWorkspace(scopeWorkspace)
}

func (s *sqliteDB) ListStaffScoped(scopeWorkspace string) ([]models.StaffEmployee, error) {
	log.Printf("[DB] ListStaffScoped: scopeWorkspace=%s", scopeWorkspace)
	if scopeWorkspace == "" {
		// Global scope: return all staff
		log.Printf("[DB] ListStaffScoped: returning ALL staff (global scope)")
		return s.ListStaff()
	}

	// Workspace scope: return staff assigned to this workspace or global (empty workspace_id)
	return s.ListStaffByWorkspace(scopeWorkspace)
}

func (s *sqliteDB) RefundTransaction(txID string, req models.RefundRequest) error {
	updated, neg, restockItems, err := s.refundTransactionLocked(txID, req)
	if err != nil {
		return err
	}
	if updated == nil {
		return nil // Nothing to refund
	}

	// Enqueue after the mutex is released — enqueueSync takes the lock itself.
	// The original row changes (items/status/refund logs) and the new negative
	// refund row must both reach cloud sync, otherwise D1 diverges on refunds.
	s.enqueueTxSync(updated)
	if neg != nil {
		s.enqueueTxSync(neg)
	}

	// Process restock if requested
	if len(restockItems) > 0 {
		if err := s.RestockInventoryBatch(restockItems); err != nil {
			// Log error but don't fail the refund (as financial transaction succeeded)
			log.Printf("[DB] Warning: failed to restock items for refund %s: %v", txID, err)
		} else {
			log.Printf("[DB] Successfully restocked %d items for refund %s", len(restockItems), txID)
		}
	}

	return nil
}

// refundTransactionLocked performs the refund inside the DB mutex and returns
// the updated original transaction plus the negative refund row so the caller
// can enqueue both for cloud sync once the mutex has been released.
func (s *sqliteDB) refundTransactionLocked(txID string, req models.RefundRequest) (*models.Transaction, *models.Transaction, []StockDeduction, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	// 1. Fetch original transaction (workspace_id is needed for the refund row)
	query := `SELECT id, order_id, workspace_id, timestamp, items_json, subtotal, tax, total, amount_paid, calculated_tip, payment_method, order_type, table_name, receipt_printed, waiter, server_staff_id, server_role, status, refunded_amount, refund_logs, payer_label, payer_index, payment_batch_id, gross_allocation, discount_amount, discount_type, net_amount, IFNULL(extra_charges_json, '[]'), IFNULL(extra_charges_total, 0.0) FROM transactions WHERE id = ?`
	row := s.db.QueryRow(query, txID)

	var tx models.Transaction
	var itemsJSON string
	var receiptPrinted int
	var status, refundLogs *string
	var refundedAmount *float64
	var extraChargesJSON string
	var extraChargesTotal float64

	err := row.Scan(
		&tx.ID, &tx.OrderID, &tx.WorkspaceID, &tx.Timestamp, &itemsJSON, &tx.Subtotal, &tx.Tax, &tx.Total,
		&tx.AmountPaid, &tx.CalculatedTip,
		&tx.PaymentMethod, &tx.OrderType, &tx.Table, &receiptPrinted,
		&tx.Waiter, &tx.ServerStaffID, &tx.ServerRole,
		&status, &refundedAmount, &refundLogs,
		&tx.PayerLabel, &tx.PayerIndex, &tx.PaymentBatchID,
		&tx.GrossAllocation, &tx.DiscountAmount, &tx.DiscountType, &tx.NetAmount,
		&extraChargesJSON, &extraChargesTotal,
	)
	if err != nil {
		return nil, nil, nil, err
	}

	tx.ExtraChargesTotal = extraChargesTotal
	_ = json.Unmarshal([]byte(extraChargesJSON), &tx.ExtraCharges)

	if status != nil {
		tx.Status = *status
	}
	if refundedAmount != nil {
		tx.RefundedAmount = *refundedAmount
	}
	if refundLogs != nil {
		tx.RefundLogs = *refundLogs
	}
	tx.ReceiptPrinted = (receiptPrinted == 1)

	if err := json.Unmarshal([]byte(itemsJSON), &tx.Items); err != nil {
		return nil, nil, nil, err
	}

	// 2. Mark items as refunded and calculate refund totals
	var refundSubtotal float64
	var restockItems []StockDeduction
	refundedNames := []string{}

	// Create a quick lookup map for specific restock items
	restockMap := make(map[int]bool)
	for _, ridx := range req.RestockItems {
		restockMap[ridx] = true
	}

	for _, idx := range req.RefundedItems {
		if idx >= 0 && idx < len(tx.Items) {
			item := &tx.Items[idx]
			if !item.Refunded {
				item.Refunded = true
				refundSubtotal += item.Price * float64(item.Quantity)
				refundedNames = append(refundedNames, fmt.Sprintf("%dx %s", item.Quantity, item.Name))

				shouldRestock := req.Restock || restockMap[idx]
				if shouldRestock && item.ID != "" {
					restockItems = append(restockItems, StockDeduction{
						ItemID:   item.ID,
						Quantity: float64(item.Quantity),
					})
				}
			}
		}
	}

	if refundSubtotal == 0 {
		return nil, nil, nil, nil // Nothing to refund
	}

	// 2b. Derive the tax rate from the original transaction instead of a
	// hard-coded percentage, so the refund tax mirrors the invoice that was
	// actually paid (handles 10%, 7.5%, or any settings-driven rate).
	refundTaxRate := 0.0
	if tx.Subtotal > 0 {
		refundTaxRate = tx.Tax / tx.Subtotal
	}
	refundTax := refundSubtotal * refundTaxRate
	refundTotal := refundSubtotal + refundTax

	// 3. Update original transaction
	tx.RefundedAmount += refundTotal
	if tx.RefundedAmount >= tx.Total {
		tx.Status = "REFUNDED"
	} else {
		tx.Status = "PARTIAL_REFUND"
	}

	logEntry := fmt.Sprintf("[%d] Partial Refund by %s: %s", time.Now().UnixMilli(), req.ManagerName, strings.Join(refundedNames, ", "))
	if tx.RefundLogs == "" {
		tx.RefundLogs = logEntry
	} else {
		tx.RefundLogs = tx.RefundLogs + "\n" + logEntry
	}

	updatedItemsJSON, err := json.Marshal(tx.Items)
	if err != nil {
		return nil, nil, nil, err
	}

	dbTx, err := s.db.Begin()
	if err != nil {
		return nil, nil, nil, err
	}

	updateQuery := `UPDATE transactions SET items_json = ?, status = ?, refunded_amount = ?, refund_logs = ? WHERE id = ?`
	if _, err := dbTx.Exec(updateQuery, string(updatedItemsJSON), tx.Status, tx.RefundedAmount, tx.RefundLogs, tx.ID); err != nil {
		dbTx.Rollback()
		return nil, nil, nil, err
	}

	// 4. Create negative transaction for Z-Report balance (all 24 insertTxSQL
	// columns — a short argument list was the original runtime arity bug).
	negID := fmt.Sprintf("ref_%d", time.Now().UnixNano())
	negItemsJSON := "[]" // Or we could put the refunded items here
	now := time.Now().UnixMilli()

	_, err = dbTx.Exec(insertTxSQL(),
		negID, tx.OrderID, tx.WorkspaceID, now, negItemsJSON,
		-refundSubtotal, -refundTax, -refundTotal, -refundTotal, 0, tx.PaymentMethod,
		tx.OrderType, tx.Table, receiptPrinted,
		tx.Waiter, tx.ServerStaffID, tx.ServerRole,
		tx.PayerLabel, tx.PayerIndex, tx.PaymentBatchID,
		-refundTotal, 0, "", -refundTotal,
		"[]", 0.0,
	)
	if err != nil {
		dbTx.Rollback()
		return nil, nil, nil, err
	}

	if err := dbTx.Commit(); err != nil {
		return nil, nil, nil, err
	}

	neg := &models.Transaction{
		ID:              negID,
		OrderID:         tx.OrderID,
		WorkspaceID:     tx.WorkspaceID,
		Timestamp:       now,
		Items:           []models.TransactionItem{},
		Subtotal:        -refundSubtotal,
		Tax:             -refundTax,
		Total:           -refundTotal,
		AmountPaid:      -refundTotal,
		PaymentMethod:   tx.PaymentMethod,
		OrderType:       tx.OrderType,
		Table:           tx.Table,
		ReceiptPrinted:  tx.ReceiptPrinted,
		Waiter:          tx.Waiter,
		ServerStaffID:   tx.ServerStaffID,
		ServerRole:      tx.ServerRole,
		PayerLabel:      tx.PayerLabel,
		PayerIndex:      tx.PayerIndex,
		PaymentBatchID:  tx.PaymentBatchID,
		GrossAllocation: -refundTotal,
		DiscountAmount:  0,
		DiscountType:    "",
		NetAmount:       -refundTotal,
		Status:          tx.Status,
	}
	return &tx, neg, restockItems, nil
}

// ─────────────────────────────────────────────────────────────
//  Time & Attendance (Shifts)
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) GetActiveShift(staffID string) (*models.Shift, error) {
	var shift models.Shift
	var clockInTime int64
	var clockOutTime sql.NullInt64
	var isLate int
	var isEarlyLeave int

	var isManualOverride int
	var overrideReason, overrideBy sql.NullString

	err := s.db.QueryRow(`
		SELECT id, staff_id, clock_in_time, clock_out_time, status, lateness_mins, is_late,
		       shift_label, scheduled_start, scheduled_end, early_leave_mins, is_early_leave,
		       COALESCE(manual_override, 0), COALESCE(override_reason, ''), COALESCE(override_by, '')
		FROM shifts WHERE staff_id = ? AND status = 'OPEN'
		ORDER BY clock_in_time DESC LIMIT 1`, staffID).Scan(
		&shift.ID, &shift.StaffID, &clockInTime, &clockOutTime, &shift.Status,
		&shift.LatenessMins, &isLate, &shift.ShiftLabel, &shift.ScheduledStart, &shift.ScheduledEnd,
		&shift.EarlyLeaveMins, &isEarlyLeave,
		&isManualOverride, &overrideReason, &overrideBy,
	)
	if err == sql.ErrNoRows {
		return nil, nil // No active shift
	}
	if err != nil {
		return nil, err
	}

	shift.IsLate = isLate == 1
	shift.IsEarlyLeave = isEarlyLeave == 1
	shift.ManualOverride = isManualOverride == 1
	if overrideReason.Valid {
		shift.OverrideReason = overrideReason.String
	}
	if overrideBy.Valid {
		shift.OverrideBy = overrideBy.String
	}
	shift.ClockInTime = time.Unix(clockInTime, 0)
	if clockOutTime.Valid {
		t := time.Unix(clockOutTime.Int64, 0)
		shift.ClockOutTime = &t
	}

	return &shift, nil
}

func (s *sqliteDB) GetOpenShifts() ([]models.Shift, error) {
	rows, err := s.db.Query(`
		SELECT id, staff_id, clock_in_time, clock_out_time, status, lateness_mins, is_late,
		       shift_label, scheduled_start, scheduled_end, early_leave_mins, is_early_leave,
		       COALESCE(manual_override, 0), COALESCE(override_reason, ''), COALESCE(override_by, '')
		FROM shifts WHERE status = 'OPEN'
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var list []models.Shift
	for rows.Next() {
		var sh models.Shift
		var clockInTime int64
		var clockOutTime sql.NullInt64
		var isLate, isEarlyLeave, isManualOverride int
		var overrideReason, overrideBy sql.NullString

		if err := rows.Scan(
			&sh.ID, &sh.StaffID, &clockInTime, &clockOutTime, &sh.Status,
			&sh.LatenessMins, &isLate, &sh.ShiftLabel, &sh.ScheduledStart, &sh.ScheduledEnd,
			&sh.EarlyLeaveMins, &isEarlyLeave,
			&isManualOverride, &overrideReason, &overrideBy,
		); err != nil {
			continue
		}
		sh.IsLate = isLate == 1
		sh.IsEarlyLeave = isEarlyLeave == 1
		sh.ManualOverride = isManualOverride == 1
		if overrideReason.Valid {
			sh.OverrideReason = overrideReason.String
		}
		if overrideBy.Valid {
			sh.OverrideBy = overrideBy.String
		}
		sh.ClockInTime = time.Unix(clockInTime, 0)
		if clockOutTime.Valid {
			t := time.Unix(clockOutTime.Int64, 0)
			sh.ClockOutTime = &t
		}
		list = append(list, sh)
	}
	return list, nil
}

func (s *sqliteDB) HasCompletedShiftToday(staffID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).Unix()
	todayEnd := time.Date(now.Year(), now.Month(), now.Day(), 23, 59, 59, 0, now.Location()).Unix()
	var count int
	err := s.db.QueryRow("SELECT COUNT(*) FROM shifts WHERE staff_id = ? AND status = 'CLOSED' AND clock_in_time >= ? AND clock_in_time <= ?", staffID, todayStart, todayEnd).Scan(&count)
	if err != nil {
		return false, err
	}
	return count > 0, nil
}

func (s *sqliteDB) HasCompletedSpecificShiftToday(staffID, schedStart, schedEnd string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).Unix()
	todayEnd := time.Date(now.Year(), now.Month(), now.Day(), 23, 59, 59, 0, now.Location()).Unix()
	var count int
	err := s.db.QueryRow(`
		SELECT COUNT(*) FROM shifts 
		WHERE staff_id = ? AND status = 'CLOSED' 
		AND clock_in_time >= ? AND clock_in_time <= ?
		AND scheduled_start = ? AND scheduled_end = ?`,
		staffID, todayStart, todayEnd, schedStart, schedEnd).Scan(&count)
	if err != nil {
		return false, err
	}
	log.Printf("[DB] HasCompletedSpecificShiftToday for %s (sched: %s-%s): count=%d", staffID, schedStart, schedEnd, count)
	return count > 0, nil
}

func (s *sqliteDB) CreateShift(shift *models.Shift) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	var clockOutTime *int64
	if shift.ClockOutTime != nil {
		t := shift.ClockOutTime.Unix()
		clockOutTime = &t
	}

	// Lateness is fixed here, on the genuine first clock-in, and never touched
	// again on a resume.
	isLate := 0
	if shift.IsLate {
		isLate = 1
	}

	manualOverrideInt := 0
	if shift.ManualOverride {
		manualOverrideInt = 1
	}

	_, err := s.db.Exec(`
		INSERT INTO shifts (id, staff_id, clock_in_time, clock_out_time, status,
		                    lateness_mins, is_late, shift_label, scheduled_start, scheduled_end,
		                    manual_override, override_reason, override_by)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		shift.ID, shift.StaffID, shift.ClockInTime.Unix(), clockOutTime, shift.Status,
		shift.LatenessMins, isLate, shift.ShiftLabel, shift.ScheduledStart, shift.ScheduledEnd,
		manualOverrideInt, shift.OverrideReason, shift.OverrideBy,
	)
	if err != nil {
		return fmt.Errorf("create shift: %w", err)
	}
	return nil
}

// ListShiftsWithLateness returns every shift recorded in [fromUnix, toUnix] that
// carries lateness, scoped to a workspace exactly like ListStaffScoped: a scoped
// caller sees shifts for staff assigned to that workspace plus global staff.
//
// This is what makes a late clock-in visible to a superadmin on another device:
// the figure lives in the database, not in one browser's localStorage.
func (s *sqliteDB) ListShiftsWithLateness(scopeWorkspace string, fromUnix, toUnix int64) ([]models.Shift, error) {
	query := `
		SELECT sh.id, sh.staff_id, sh.clock_in_time, sh.clock_out_time, sh.status,
		       sh.lateness_mins, sh.is_late, sh.shift_label, sh.scheduled_start, sh.scheduled_end, sh.early_leave_mins, sh.is_early_leave,
		       COALESCE(sh.manual_override, 0), COALESCE(sh.override_reason, ''), COALESCE(sh.override_by, '')
		FROM shifts sh
		LEFT JOIN staff st ON st.id = sh.staff_id
		WHERE sh.clock_in_time >= ? AND sh.clock_in_time <= ?`
	args := []any{fromUnix, toUnix}

	if scopeWorkspace != "" {
		query += ` AND (st.workspace_id = ? OR st.workspace_id = '' OR st.workspace_id IS NULL)`
		args = append(args, scopeWorkspace)
	}
	query += ` ORDER BY sh.clock_in_time DESC`

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []models.Shift{}
	for rows.Next() {
		var sh models.Shift
		var clockInTime int64
		var clockOutTime sql.NullInt64
		var isLate int
		var isEarlyLeave int
		var isManualOverride int
		var overrideReason, overrideBy sql.NullString
		if err := rows.Scan(&sh.ID, &sh.StaffID, &clockInTime, &clockOutTime, &sh.Status,
			&sh.LatenessMins, &isLate, &sh.ShiftLabel, &sh.ScheduledStart, &sh.ScheduledEnd, &sh.EarlyLeaveMins, &isEarlyLeave,
			&isManualOverride, &overrideReason, &overrideBy); err != nil {
			return nil, err
		}
		sh.IsLate = isLate == 1
		sh.IsEarlyLeave = isEarlyLeave == 1
		sh.ManualOverride = isManualOverride == 1
		if overrideReason.Valid {
			sh.OverrideReason = overrideReason.String
		}
		if overrideBy.Valid {
			sh.OverrideBy = overrideBy.String
		}
		sh.ClockInTime = time.Unix(clockInTime, 0)
		if clockOutTime.Valid {
			t := time.Unix(clockOutTime.Int64, 0)
			sh.ClockOutTime = &t
		}
		out = append(out, sh)
	}
	return out, rows.Err()
}

func (s *sqliteDB) ListAvailableShiftMonths(scopeWorkspace string) ([]string, error) {
	query := `
		SELECT DISTINCT strftime('%Y-%m', datetime(sh.clock_in_time, 'unixepoch', 'localtime')) AS ym
		FROM shifts sh
		LEFT JOIN staff st ON st.id = sh.staff_id
		WHERE sh.clock_in_time > 0`
	args := []any{}
	if scopeWorkspace != "" {
		query += ` AND (st.workspace_id = ? OR st.workspace_id = '' OR st.workspace_id IS NULL)`
		args = append(args, scopeWorkspace)
	}
	query += ` ORDER BY ym DESC`

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var months []string
	for rows.Next() {
		var ym sql.NullString
		if err := rows.Scan(&ym); err == nil && ym.Valid && ym.String != "" {
			months = append(months, ym.String)
		}
	}
	return months, rows.Err()
}

func (s *sqliteDB) DeleteShiftRecord(shiftID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	_, err := s.db.Exec(`DELETE FROM shifts WHERE id = ?`, shiftID)
	return err
}

func (s *sqliteDB) DeleteShiftsInPeriod(scopeWorkspace string, fromUnix, toUnix int64, staffID string, closedOnly bool) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	query := `DELETE FROM shifts WHERE clock_in_time >= ? AND clock_in_time <= ?`
	args := []any{fromUnix, toUnix}

	if staffID != "" {
		query += ` AND staff_id = ?`
		args = append(args, staffID)
	}
	if closedOnly {
		query += ` AND (status = 'CLOSED' OR clock_out_time IS NOT NULL)`
	}
	if scopeWorkspace != "" {
		query += ` AND staff_id IN (SELECT id FROM staff WHERE workspace_id = ? OR workspace_id = '' OR workspace_id IS NULL)`
		args = append(args, scopeWorkspace)
	}

	res, err := s.db.Exec(query, args...)
	if err != nil {
		return 0, err
	}
	affected, _ := res.RowsAffected()
	return affected, nil
}

func (s *sqliteDB) CloseShift(shiftID string, clockOutTime time.Time, earlyLeaveMins int, isEarlyLeave bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	var earlyLeaveInt int
	if isEarlyLeave {
		earlyLeaveInt = 1
	}

	status := "CLOSED"

	_, err := s.db.Exec(`
		UPDATE shifts SET status = ?, clock_out_time = ?, early_leave_mins = ?, is_early_leave = ?
		WHERE id = ?`,
		status, clockOutTime.Unix(), earlyLeaveMins, earlyLeaveInt, shiftID,
	)
	if err != nil {
		return fmt.Errorf("close shift: %w", err)
	}
	return nil
}

func (s *sqliteDB) ResumeShiftToday(staffID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now()
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).Unix()
	todayEnd := time.Date(now.Year(), now.Month(), now.Day(), 23, 59, 59, 0, now.Location()).Unix()

	res, err := s.db.Exec(`
		UPDATE shifts 
		SET status = 'RESUME_PENDING'
		WHERE id = (
			SELECT id FROM shifts 
			WHERE staff_id = ? AND status = 'CLOSED' AND clock_in_time >= ? AND clock_in_time <= ?
			ORDER BY clock_in_time DESC 
			LIMIT 1
		)`,
		staffID, todayStart, todayEnd,
	)
	if err != nil {
		return fmt.Errorf("resume shift: %w", err)
	}
	rowsAffected, _ := res.RowsAffected()
	log.Printf("[DB] ResumeShiftToday for %s: updated %d rows", staffID, rowsAffected)
	return nil
}

func (s *sqliteDB) ListManagerOverrides(workspaceID string, limit int, offset int) ([]models.ManagerOverride, error) {
	query := `SELECT 
		o.id, o.timestamp, o.manager_id, sm.name as manager_name, 
		o.operator_id, so.name as operator_name, 
		o.workspace_id, o.action, o.context 
	FROM manager_overrides o
	LEFT JOIN staff sm ON o.manager_id = sm.id
	LEFT JOIN staff so ON o.operator_id = so.id
	WHERE (? = '' OR o.workspace_id = ?)
	ORDER BY o.timestamp DESC LIMIT ? OFFSET ?`

	rows, err := s.db.Query(query, workspaceID, workspaceID, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var overrides []models.ManagerOverride
	for rows.Next() {
		var o models.ManagerOverride
		if err := rows.Scan(&o.ID, &o.Timestamp, &o.ManagerID, &o.ManagerName, &o.OperatorID, &o.OperatorName, &o.WorkspaceID, &o.Action, &o.Context); err != nil {
			return nil, err
		}
		overrides = append(overrides, o)
	}
	return overrides, nil
}

func (s *sqliteDB) GetInventoryItem(itemID string) (*models.InventoryRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	item, err := scanInventoryRecord(s.db.QueryRow(`SELECT `+inventorySelectCols+` FROM inventory WHERE item_id = ?`, itemID))
	if err != nil {
		return nil, err
	}
	return &item, nil
}

func (s *sqliteDB) GetIdempotencyResponse(key string) ([]byte, error) {
	var response string
	err := s.db.QueryRow("SELECT response FROM idempotency_keys WHERE key = ?", key).Scan(&response)
	if err != nil {
		return nil, err
	}
	return []byte(response), nil
}

func (s *sqliteDB) SaveIdempotencyResponse(key string, response []byte) error {
	_, err := s.db.Exec("INSERT OR REPLACE INTO idempotency_keys (key, response) VALUES (?, ?)", key, string(response))
	return err
}

// ─────────────────────────────────────────────────────────────
// Print Queue Methods
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) CreatePrintJob(job models.PrintJob) error {
	_, err := s.db.Exec(`
		INSERT OR IGNORE INTO print_jobs (id, order_id, workspace_id, printer_id, items_summary, payload, status, error_message, attempts, next_retry_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, job.ID, job.OrderID, job.WorkspaceID, job.PrinterID, job.ItemsSummary, job.Payload, job.Status, job.ErrorMessage, job.Attempts, job.NextRetryAt, job.CreatedAt, job.UpdatedAt)
	return err
}

func (s *sqliteDB) ListPrintJobs(limit int) ([]models.PrintJob, error) {
	rows, err := s.db.Query(`
		SELECT id, order_id, workspace_id, printer_id, items_summary, status, error_message, attempts, next_retry_at, created_at, updated_at
		FROM print_jobs
		ORDER BY created_at DESC
		LIMIT ?
	`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var jobs []models.PrintJob
	for rows.Next() {
		var j models.PrintJob
		var errStr sql.NullString
		if err := rows.Scan(&j.ID, &j.OrderID, &j.WorkspaceID, &j.PrinterID, &j.ItemsSummary, &j.Status, &errStr, &j.Attempts, &j.NextRetryAt, &j.CreatedAt, &j.UpdatedAt); err != nil {
			continue
		}
		if errStr.Valid {
			j.ErrorMessage = errStr.String
		}
		jobs = append(jobs, j)
	}
	return jobs, nil
}

func (s *sqliteDB) GetPrintJob(id string) (models.PrintJob, error) {
	var j models.PrintJob
	var errStr sql.NullString
	err := s.db.QueryRow(`
		SELECT id, order_id, workspace_id, printer_id, items_summary, payload, status, error_message, attempts, next_retry_at, created_at, updated_at
		FROM print_jobs WHERE id = ?
	`, id).Scan(&j.ID, &j.OrderID, &j.WorkspaceID, &j.PrinterID, &j.ItemsSummary, &j.Payload, &j.Status, &errStr, &j.Attempts, &j.NextRetryAt, &j.CreatedAt, &j.UpdatedAt)
	if err != nil {
		return j, err
	}
	if errStr.Valid {
		j.ErrorMessage = errStr.String
	}
	return j, nil
}

func (s *sqliteDB) UpdatePrintJobStatus(id string, status models.PrintJobStatus, errorMsg string) error {
	nextRetry := int64(0)
	if status == models.PrintJobStatusFailed {
		// Retry worker backs off; this is only a floor to avoid a hot loop.
		nextRetry = time.Now().Add(30 * time.Second).Unix()
	}
	_, err := s.db.Exec(`
		UPDATE print_jobs
		SET status = ?, error_message = ?,
			attempts = CASE WHEN ? = 'FAILED_QUEUED' THEN attempts + 1 ELSE attempts END,
			next_retry_at = ?, updated_at = ?
		WHERE id = ?
	`, status, errorMsg, status, nextRetry, time.Now().Unix(), id)
	return err
}

func (s *sqliteDB) DeletePrintJob(id string) error {
	_, err := s.db.Exec(`DELETE FROM print_jobs WHERE id = ?`, id)
	return err
}

func (s *sqliteDB) TransferOrder(orderID, newTableID, newTableName string) error {
	err := func() error {
		s.mu.Lock()
		defer s.mu.Unlock()
		query := `UPDATE orders SET table_id = ? WHERE order_id = ?`
		_, err := s.db.Exec(query, newTableID, orderID)
		return err
	}()

	if err != nil {
		return fmt.Errorf("failed to transfer order: %w", err)
	}

	// Fetch the full updated order to queue for sync.
	// The cloud D1 worker expects a flat row object for UPSERT operations.
	o, err := s.GetOrder(orderID)
	if err == nil && o != nil {
		s.enqueueSync("orders", "UPDATE", o)
	}

	return nil
}

func (s *sqliteDB) ActivatePendingResumeShift(staffID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now()
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).Unix()
	todayEnd := time.Date(now.Year(), now.Month(), now.Day(), 23, 59, 59, 0, now.Location()).Unix()

	_, err := s.db.Exec(`
		UPDATE shifts 
		SET status = 'OPEN', clock_out_time = NULL, early_leave_mins = 0, is_early_leave = 0
		WHERE staff_id = ? AND clock_in_time >= ? AND clock_in_time <= ? AND status = 'RESUME_PENDING'`,
		staffID, todayStart, todayEnd,
	)
	if err != nil {
		return fmt.Errorf("activate pending resume shift: %w", err)
	}
	return nil
}

func (s *sqliteDB) GetResumePendingShiftToday(staffID string) (*models.Shift, error) {
	var shift models.Shift
	var clockInTime int64
	var clockOutTime sql.NullInt64
	var isLate int
	var isEarlyLeave int

	now := time.Now()
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).Unix()
	todayEnd := time.Date(now.Year(), now.Month(), now.Day(), 23, 59, 59, 0, now.Location()).Unix()

	var isManualOverride int
	var overrideReason, overrideBy sql.NullString

	err := s.db.QueryRow(`
		SELECT id, staff_id, clock_in_time, clock_out_time, status, lateness_mins, is_late,
		       shift_label, scheduled_start, scheduled_end, early_leave_mins, is_early_leave,
		       COALESCE(manual_override, 0), COALESCE(override_reason, ''), COALESCE(override_by, '')
		FROM shifts WHERE staff_id = ? AND status = 'RESUME_PENDING' AND clock_in_time >= ? AND clock_in_time <= ?
		ORDER BY clock_in_time DESC LIMIT 1`, staffID, todayStart, todayEnd).Scan(
		&shift.ID, &shift.StaffID, &clockInTime, &clockOutTime, &shift.Status,
		&shift.LatenessMins, &isLate, &shift.ShiftLabel, &shift.ScheduledStart, &shift.ScheduledEnd,
		&shift.EarlyLeaveMins, &isEarlyLeave,
		&isManualOverride, &overrideReason, &overrideBy,
	)
	if err == sql.ErrNoRows {
		return nil, nil // No pending shift
	}
	if err != nil {
		return nil, err
	}

	shift.IsLate = isLate == 1
	shift.IsEarlyLeave = isEarlyLeave == 1
	shift.ManualOverride = isManualOverride == 1
	if overrideReason.Valid {
		shift.OverrideReason = overrideReason.String
	}
	if overrideBy.Valid {
		shift.OverrideBy = overrideBy.String
	}
	shift.ClockInTime = time.Unix(clockInTime, 0)
	if clockOutTime.Valid {
		t := time.Unix(clockOutTime.Int64, 0)
		shift.ClockOutTime = &t
	}

	return &shift, nil
}
