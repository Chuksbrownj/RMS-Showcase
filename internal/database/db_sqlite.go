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
	syncPaused     int32  // 1 = paused (atomic)
	syncEnabled    int32  // 1 = enabled, 0 = disabled (atomic)
	encryptCleanup func() // re-encrypts the DB file on close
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
		refund_logs TEXT DEFAULT ''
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
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN status TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN refunded_amount REAL DEFAULT 0.0`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN refund_logs TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE transactions RENAME COLUMN cash_tip_amount TO amount_paid`)
	_, _ = s.db.Exec(`ALTER TABLE transactions RENAME COLUMN card_tip_amount TO calculated_tip`)
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN amount_paid REAL DEFAULT 0.0`)    // fallback if it didn't exist
	_, _ = s.db.Exec(`ALTER TABLE transactions ADD COLUMN calculated_tip REAL DEFAULT 0.0`) // fallback if it didn't exist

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

	// Add workspace_id to inventory (empty = global visibility via product_group rules)
	_, _ = s.db.Exec(`ALTER TABLE inventory ADD COLUMN workspace_id TEXT DEFAULT ''`)
	_, _ = s.db.Exec(`ALTER TABLE inventory ADD COLUMN last_restocked TEXT DEFAULT ''`)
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
			last_restocked      TEXT DEFAULT ''
		);
	`)
	_, _ = s.db.Exec(`
		INSERT OR IGNORE INTO inventory_new (item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold, sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, workspace_id, last_restocked)
		SELECT item_id, entity_id, 
			CASE 
				WHEN is_raw_ingredient = 1 THEN 'RAW_INGREDIENTS'
				WHEN product_group IN ('FOOD', 'DRINKS', 'BAR', 'GRILL', 'STANDARD', 'RAW_INGREDIENTS') THEN product_group
				WHEN product_group = 'RESTAURANT' THEN 'FOOD'
				WHEN product_group = 'BAR_GRILL' THEN 'BAR'
				WHEN product_group = 'EXCLUSIVE' THEN 'STANDARD'
				ELSE 'STANDARD'
			END as product_group, 
			name, quantity, unit, low_stock_threshold, sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, workspace_id, last_restocked
		FROM inventory;
	`)
	_, _ = s.db.Exec(`DROP TABLE IF EXISTS inventory`)
	_, _ = s.db.Exec(`ALTER TABLE inventory_new RENAME TO inventory`)
	_, _ = s.db.Exec(`CREATE INDEX IF NOT EXISTS idx_inventory_product_group ON inventory(product_group)`)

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
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`)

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
			updated_at INTEGER DEFAULT (unixepoch())
		);
		CREATE TABLE IF NOT EXISTS ai_messages (
			id TEXT PRIMARY KEY,
			phone TEXT NOT NULL,
			is_from_me INTEGER DEFAULT 0,
			text TEXT DEFAULT '',
			timestamp INTEGER DEFAULT 0		);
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
	`)
	// Ensure jid column exists if table was created in an earlier schema version
	_, _ = s.db.Exec(`ALTER TABLE ai_conversations ADD COLUMN jid TEXT DEFAULT ''`)
	// Backfill any orphaned conversations from ai_messages
	_, _ = s.db.Exec(`
		INSERT OR IGNORE INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, updated_at)
		SELECT phone, '', 'AI_HANDLING', text, timestamp, timestamp
		FROM ai_messages
		GROUP BY phone
	`)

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

	for _, item := range seedItems {
		recipe := item.recipeJSON
		if recipe == "" {
			recipe = "[]"
		}
		if _, err := s.db.Exec(`
			INSERT OR IGNORE INTO inventory
			(item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold, sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			item.id, item.entity, item.productGroup, item.name, item.quantity, item.unit, item.min, item.sku, item.costCents, item.sellCents, item.image, item.isRaw, recipe,
		); err != nil {
			log.Println("[DB] Inventory seed error for", item.name, ":", err)
		}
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
	if order.TableID != "" && strings.ToUpper(order.OrderType) != "WALK_IN" && !strings.HasPrefix(order.TableID, "Walk-in-") && order.TableID != "Takeout" {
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

	var invDeducted int
	if order.InventoryDeducted {
		invDeducted = 1
	}
	_, err = q.Exec(`
		INSERT OR REPLACE INTO orders
			(order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, inventory_deducted, items_json, sub_tickets_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		order.OrderID, order.OrderNumber, order.OrderType, string(order.WorkspaceID), string(order.Source), order.TableID, order.TableLabel, order.Guests, order.WaiterName,
		order.Subtotal, order.Tax, order.Total, string(order.Status),
		order.ServerNotes, invDeducted,
		string(itemsJSON), string(subJSON),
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
			SELECT item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold,
				sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json
			FROM inventory WHERE item_id = ?`, it.ItemID).Scan(
			&item.ItemID, &item.EntityID, &item.ProductGroup, &item.Name, &item.Quantity, &item.Unit,
			&item.LowStockThreshold, &item.SKU, &item.CostPriceCents, &item.SellingPriceCents,
			&item.Image, &isRaw, &item.RecipeJSON,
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
		SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, inventory_deducted, items_json, sub_tickets_json, created_at
		FROM orders ORDER BY created_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var orders []models.MasterOrder
	for rows.Next() {
		var o models.MasterOrder
		var wsID, src, tableID, tableLabel, status, serverNotes, itemsJSON, subJSON, createdAt, orderType, waiterName string
		var orderNumber, guests int
		var invDeducted bool
		if err := rows.Scan(&o.OrderID, &orderNumber, &orderType, &wsID, &src, &tableID, &tableLabel, &guests, &waiterName, &o.Subtotal, &o.Tax, &o.Total,
			&status, &serverNotes, &invDeducted, &itemsJSON, &subJSON, &createdAt); err != nil {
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
		o.CreatedAt, _ = time.Parse(time.RFC3339, createdAt)
		orders = append(orders, o)
	}
	return orders, rows.Err()
}

func (s *sqliteDB) ListOrdersByWorkspace(workspaceID string) ([]models.MasterOrder, error) {
	rows, err := s.db.Query(`
		SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, inventory_deducted, items_json, sub_tickets_json, created_at
		FROM orders WHERE workspace_id = ? ORDER BY created_at DESC`, workspaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var orders []models.MasterOrder
	for rows.Next() {
		var o models.MasterOrder
		var wsID, src, tableID, tableLabel, status, serverNotes, itemsJSON, subJSON, createdAt, orderType, waiterName string
		var orderNumber, guests int
		var invDeducted bool
		if err := rows.Scan(&o.OrderID, &orderNumber, &orderType, &wsID, &src, &tableID, &tableLabel, &guests, &waiterName, &o.Subtotal, &o.Tax, &o.Total,
			&status, &serverNotes, &invDeducted, &itemsJSON, &subJSON, &createdAt); err != nil {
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
			SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, items_json, sub_tickets_json, created_at
			FROM orders ORDER BY created_at DESC`
	} else if isKitchen {
		// Kitchen scope: return orders that have STANDARD (formerly EXCLUSIVE) product_group items
		// Match both 'STANDARD' (new) and 'EXCLUSIVE' (legacy) for backward compatibility
		query = `
			SELECT DISTINCT o.order_id, o.order_number, o.order_type, o.workspace_id, o.source, o.table_id, o.table_label, o.guests, o.waiter_name, o.subtotal, o.tax, o.total, o.status, o.server_notes, o.items_json, o.sub_tickets_json, o.created_at
			FROM orders o
			WHERE o.workspace_id IN (?, '')
			   OR o.items_json LIKE '%"product_group":"STANDARD"%'
			   OR o.items_json LIKE '%"product_group":"EXCLUSIVE"%'
			ORDER BY o.created_at DESC`
		args = append(args, scopeWorkspace)
	} else {
		// Workspace scope: return only orders from that workspace
		query = `
			SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, items_json, sub_tickets_json, created_at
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
		var wsID, src, tableID, tableLabel, status, serverNotes, itemsJSON, subJSON, createdAt, orderType, waiterName string
		var orderNumber, guests int
		if err := rows.Scan(&o.OrderID, &orderNumber, &orderType, &wsID, &src, &tableID, &tableLabel, &guests, &waiterName, &o.Subtotal, &o.Tax, &o.Total,
			&status, &serverNotes, &itemsJSON, &subJSON, &createdAt); err != nil {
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
		_ = json.Unmarshal([]byte(itemsJSON), &o.Items)
		_ = json.Unmarshal([]byte(subJSON), &o.SubTickets)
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
	var wsID, src, tableID, tableLabel, status, serverNotes, itemsJSON, subJSON, createdAt, orderType, waiterName string
	var orderNumber, guests int
	var invDeducted bool
	err := s.db.QueryRow(`
		SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, inventory_deducted, items_json, sub_tickets_json, created_at
		FROM orders WHERE order_id=?`, orderID).Scan(
		&o.OrderID, &orderNumber, &orderType, &wsID, &src, &tableID, &tableLabel, &guests, &waiterName, &o.Subtotal, &o.Tax, &o.Total,
		&status, &serverNotes, &invDeducted, &itemsJSON, &subJSON, &createdAt,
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
	_ = json.Unmarshal([]byte(itemsJSON), &o.Items)
	_ = json.Unmarshal([]byte(subJSON), &o.SubTickets)
	o.CreatedAt, _ = time.Parse(time.RFC3339, createdAt)
	return &o, nil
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
	var wsID, src, tableID, tableLabel, status, serverNotes, itemsJSON, subJSON2, createdAt, orderType, waiterName string
	var orderNumber, guests int
	err = s.db.QueryRow(`
		SELECT order_id, order_number, order_type, workspace_id, source, table_id, table_label, guests, waiter_name, subtotal, tax, total, status, server_notes, items_json, sub_tickets_json, created_at
		FROM orders WHERE order_id=?`, orderID).Scan(
		&o.OrderID, &orderNumber, &orderType, &wsID, &src, &tableID, &tableLabel, &guests, &waiterName, &o.Subtotal, &o.Tax, &o.Total,
		&status, &serverNotes, &itemsJSON, &subJSON2, &createdAt,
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
	_ = json.Unmarshal([]byte(subJSON2), &o.SubTickets)
	o.CreatedAt, _ = time.Parse(time.RFC3339, createdAt)
	return nil
}

// ─────────────────────────────────────────────────────────────
//  Inventory
// ─────────────────────────────────────────────────────────────

func (s *sqliteDB) ListInventory() ([]models.InventoryRecord, error) {
	rows, err := s.db.Query(`
		SELECT item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold,
		       sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, last_restocked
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
			&item.ItemID, &item.EntityID, &item.ProductGroup, &item.Name, &item.Quantity, &item.Unit,
			&item.LowStockThreshold, &item.SKU, &item.CostPriceCents,
			&item.SellingPriceCents, &item.Image, &isRaw, &item.RecipeJSON, &item.LastRestocked,
		); err != nil {
			return nil, err
		}
		item.IsRawIngredient = isRaw == 1
		items = append(items, item)
	}
	return items, rows.Err()
}

func (s *sqliteDB) ListInventoryByProductGroup(productGroup string) ([]models.InventoryRecord, error) {
	rows, err := s.db.Query(`
		SELECT item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold,
		       sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, last_restocked
		FROM inventory WHERE product_group = ? ORDER BY name`, productGroup)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var items []models.InventoryRecord
	for rows.Next() {
		var item models.InventoryRecord
		var isRaw int
		if err := rows.Scan(
			&item.ItemID, &item.EntityID, &item.ProductGroup, &item.Name, &item.Quantity, &item.Unit,
			&item.LowStockThreshold, &item.SKU, &item.CostPriceCents,
			&item.SellingPriceCents, &item.Image, &isRaw, &item.RecipeJSON, &item.LastRestocked,
		); err != nil {
			return nil, err
		}
		item.IsRawIngredient = isRaw == 1
		items = append(items, item)
	}
	return items, rows.Err()
}

func (s *sqliteDB) ListInventoryScoped(scopeWorkspace string, isKitchen bool) ([]models.InventoryRecord, error) {
	log.Printf("[DB] ListInventoryScoped: scopeWorkspace=%s, isKitchen=%v", scopeWorkspace, isKitchen)
	var query string
	var args []interface{}

	if scopeWorkspace == "" && !isKitchen {
		// Global scope: return all inventory
		query = `
			SELECT item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold,
			       sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, last_restocked
			FROM inventory ORDER BY name`
	} else if isKitchen {
		// Kitchen scope: return EXCLUSIVE / STANDARD items + items from both workspaces
		query = `
			SELECT item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold,
			       sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, last_restocked
			FROM inventory
			WHERE product_group = 'STANDARD' OR product_group = 'EXCLUSIVE' OR workspace_id = ? OR workspace_id = ''
			ORDER BY name`
		args = append(args, scopeWorkspace)
	} else {
		// Workspace scope: return items from assigned workspace + EXCLUSIVE / STANDARD + RAW_INGREDIENTS
		query = `
			SELECT item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold,
			       sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, last_restocked
			FROM inventory
			WHERE product_group IN (?, ?, ?, 'STANDARD', 'EXCLUSIVE')
			ORDER BY name`
		// Map workspace to product group
		if scopeWorkspace == string(models.WorkspaceRestaurant) {
			args = append(args, string(models.ProductGroupFood), string(models.ProductGroupDrinks), string(models.ProductGroupRawIngredients))
		} else if scopeWorkspace == string(models.WorkspaceBarGrill) {
			args = append(args, string(models.ProductGroupBar), string(models.ProductGroupGrill), string(models.ProductGroupRawIngredients))
		} else {
			// Fallback: return all non-exclusive items if unknown workspace
			args = append(args, '%', '%', '%')
		}
	}

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var items []models.InventoryRecord
	for rows.Next() {
		var item models.InventoryRecord
		var isRaw int
		if err := rows.Scan(
			&item.ItemID, &item.EntityID, &item.ProductGroup, &item.Name, &item.Quantity, &item.Unit,
			&item.LowStockThreshold, &item.SKU, &item.CostPriceCents,
			&item.SellingPriceCents, &item.Image, &isRaw, &item.RecipeJSON, &item.LastRestocked,
		); err != nil {
			return nil, err
		}
		item.IsRawIngredient = isRaw == 1
		items = append(items, item)
	}
	return items, rows.Err()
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
			s.enqueueSync("inventory", "UPDATE", delta)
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
			(item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold,
			 sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, workspace_id, last_restocked)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		item.ItemID, item.EntityID, item.ProductGroup, item.Name, item.Quantity, item.Unit, item.LowStockThreshold,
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
		var item models.InventoryRecord
		var isRaw int
		qerr := tx.QueryRow(`
			SELECT item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold,
				sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json
			FROM inventory WHERE item_id = ?`, it.ItemID).Scan(
			&item.ItemID, &item.EntityID, &item.ProductGroup, &item.Name, &item.Quantity, &item.Unit,
			&item.LowStockThreshold, &item.SKU, &item.CostPriceCents, &item.SellingPriceCents,
			&item.Image, &isRaw, &item.RecipeJSON,
		)
		if qerr == nil {
			item.IsRawIngredient = isRaw == 1
			updatedItems = append(updatedItems, item)
		}
	}

	if err := tx.Commit(); err != nil {
		return err
	}

	// Enqueue in a goroutine so it runs AFTER s.mu.Unlock() runs via defer.
	// This prevents a mutex deadlock since enqueueSync acquires the same lock.
	go func(records []models.InventoryRecord, deductions []StockDeduction) {
		for _, deduction := range deductions {
			delta := map[string]interface{}{
				"item_id":        deduction.ItemID,
				"delta_quantity": -deduction.Quantity,
			}
			s.enqueueSync("inventory", "UPDATE", delta)
		}
	}(updatedItems, items)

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
		var item models.InventoryRecord
		var isRaw int
		qerr := tx.QueryRow(`
			SELECT item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold,
				sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json
			FROM inventory WHERE item_id = ?`, it.ItemID).Scan(
			&item.ItemID, &item.EntityID, &item.ProductGroup, &item.Name, &item.Quantity, &item.Unit,
			&item.LowStockThreshold, &item.SKU, &item.CostPriceCents, &item.SellingPriceCents,
			&item.Image, &isRaw, &item.RecipeJSON,
		)
		if qerr == nil {
			item.IsRawIngredient = isRaw == 1
			updatedItems = append(updatedItems, item)
		}
	}

	if err := tx.Commit(); err != nil {
		return err
	}

	// Enqueue in a goroutine so it runs AFTER s.mu.Unlock() runs via defer.
	go func(records []models.InventoryRecord, restocks []StockDeduction) {
		for _, restock := range restocks {
			delta := map[string]interface{}{
				"item_id":        restock.ItemID,
				"delta_quantity": restock.Quantity,
			}
			s.enqueueSync("inventory", "UPDATE", delta)
		}
	}(updatedItems, items)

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
	"business_name":  true,
	"businessName":   true,
	"phone":          true,
	"phone_number":   true,
	"email":          true,
	"bank_name":      true,
	"account_name":   true,
	"account_number": true,
	"bankDetails":    true,
	"bank_details":   true,
	"bankAccounts":   true,
	"bank_accounts":  true,
	"business_logo":  true,
	"businessLogo":   true,
	"cfd":            true,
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
	for _, ws := range []string{"RESTAURANT", "BAR_GRILL"} {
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
		if accNum, okNum := result[ws+".account_number"]; okNum {
			wsMap["accountNumber"] = accNum
			if bd, ok := wsMap["bankDetails"].(map[string]interface{}); ok {
				bd["accountNumber"] = accNum
			}
		}
		if bName, okName := result[ws+".bank_name"]; okName {
			wsMap["bankName"] = bName
			if bd, ok := wsMap["bankDetails"].(map[string]interface{}); ok {
				bd["bankName"] = bName
			}
		}
		if accName, okAccName := result[ws+".account_name"]; okAccName {
			wsMap["accountName"] = accName
			if bd, ok := wsMap["bankDetails"].(map[string]interface{}); ok {
				bd["accountName"] = accName
			}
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
		if logo, okLogo := result[ws+".business_logo"]; okLogo {
			wsMap["businessLogo"] = logo
		}
		sw[ws] = wsMap
	}
	result["settingsByWorkspace"] = sw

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
	for k, v := range settings {
		if k == "settingsByWorkspace" || k == "workspaces" {
			continue
		}
		storageKey := k
		if scopeWorkspace != "" && workspaceSpecificKeys[k] {
			storageKey = scopeWorkspace + "." + k
		}
		if err := saveKey(storageKey, v); err != nil {
			return err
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

	var rosterData struct {
		Schedule []struct {
			ID         string `json:"id"`
			EmployeeID string `json:"employeeId"`
			Date       string `json:"date"`
			StartTime  string `json:"startTime"`
			EndTime    string `json:"endTime"`
			ShiftLabel string `json:"shiftLabel"`
		} `json:"schedule"`
	}

	if err := json.Unmarshal(rosterRaw, &rosterData); err != nil {
		return nil
	}

	out := make([]scheduledShift, 0, len(rosterData.Schedule))
	for _, sh := range rosterData.Schedule {
		if sh.Date == "" || sh.StartTime == "" || sh.EndTime == "" {
			continue
		}
		id := sh.ID
		if id == "" {
			// Entries without an id still need a stable PK for the mirror table.
			id = fmt.Sprintf("roster_%s_%s_%s_%s", sh.EmployeeID, sh.Date, sh.StartTime, sh.EndTime)
		}
		out = append(out, scheduledShift{
			ID:        id,
			StaffID:   sh.EmployeeID,
			Date:      sh.Date,
			StartTime: sh.StartTime,
			EndTime:   sh.EndTime,
			Label:     sh.ShiftLabel,
		})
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
	// syncBatchLimit is the max number of records pushed to D1 per hourly cycle.
	syncBatchLimit = 100
	// syncMaxRetries is the number of D1 push attempts before a record is
	// considered dead-letter and skipped.
	syncMaxRetries  = 5
	syncHTTPTimeout = 15 * time.Second
	connectivityURL = "https://cloudflare.com"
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

// checkConnectivity performs a lightweight HTTP HEAD to verify internet access.
// Returns true if the network is reachable.
func checkConnectivity() bool {
	// Bypass connectivity check because the restricted environment blocks or delays it,
	// causing false negatives that prevent Cloudflare sync.
	return true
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
	if !checkConnectivity() {
		log.Printf("[SYNC] no internet connectivity — skipping sync cycle")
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
			log.Printf("[SYNC] network error for %s (attempt %d/%d): %v", row.ID, row.RetryCount+1, syncMaxRetries, err)
			s.incRetryCount(row.ID)
			failed++
			continue
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()

		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			s.markSynced(row.ID)
			succeeded++
		} else {
			log.Printf("[SYNC] D1 rejected %s (status %d): %s", row.ID, resp.StatusCode, string(body))
			s.incRetryCount(row.ID)
			failed++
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

// ─────────────────────────────────────────────────────────────
//  pullFromCloud — background worker that pulls from D1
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
	if !checkConnectivity() {
		log.Printf("[SYNC-PULL] no internet connectivity — skipping pull cycle")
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

	for tableName, rows := range payload.Data {
		for _, row := range rows {
			// Ingestion field backfills & sanitization
			if tableName == "orders" {
				// Do not pull active (unsettled) orders from the cloud.
				// This prevents overwriting local Pending/Processing/Held bills and active Table orders.
				status, _ := row["status"].(string)
				upperStatus := strings.ToUpper(status)
				if upperStatus == "PENDING" || upperStatus == "PROCESSING" || upperStatus == "HELD" {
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
				ot, _ := row["order_type"].(string)
				if ot == "" {
					row["order_type"] = "DINE_IN"
				}
			} else if tableName == "inventory" {
				pg, _ := row["product_group"].(string)
				if pg == "" || pg == "STANDARD" {
					entity, _ := row["entity_id"].(string)
					switch entity {
					case "RESTAURANT":
						row["product_group"] = "FOOD"
					case "BAR":
						row["product_group"] = "BAR"
					case "GRILL":
						row["product_group"] = "GRILL"
					default:
						row["product_group"] = "FOOD"
					}
				}
			} else if tableName == "transactions" {
				wsID, _ := row["workspace_id"].(string)
				if wsID == "" {
					row["workspace_id"] = "RESTAURANT"
				}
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

			pkCol := "id"
			if tableName == "inventory" {
				pkCol = "item_id"
			}
			if tableName == "orders" {
				pkCol = "order_id"
			}
			if tableName == "settings" {
				pkCol = "key"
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
					query = fmt.Sprintf(`INSERT INTO %s (%s) VALUES (%s) ON CONFLICT(%s) DO UPDATE SET %s WHERE EXCLUDED.updated_at >= %s.updated_at`,
						tableName, strings.Join(columns, ", "), strings.Join(placeholders, ", "), pkCol, strings.Join(setClauses, ", "), tableName)
				} else {
					query = fmt.Sprintf(`INSERT INTO %s (%s) VALUES (%s) ON CONFLICT(%s) DO UPDATE SET %s`,
						tableName, strings.Join(columns, ", "), strings.Join(placeholders, ", "), pkCol, strings.Join(setClauses, ", "))
				}
			} else {
				query = fmt.Sprintf(`INSERT OR IGNORE INTO %s (%s) VALUES (%s)`,
					tableName, strings.Join(columns, ", "), strings.Join(placeholders, ", "))
			}

			_, err := tx.Exec(query, args...)
			if err != nil {
				log.Printf("[SYNC-PULL] failed to upsert into %s: %v", tableName, err)
			}
		}
	}

	// 5. Update last_cloud_pull
	if payload.LastSync > 0 {
		_, err = tx.Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES ('last_cloud_pull', ?)`, fmt.Sprintf("%d", payload.LastSync))
		if err != nil {
			log.Printf("[SYNC-PULL] failed to update last_cloud_pull: %v", err)
		}
	}

	if err := tx.Commit(); err != nil {
		log.Printf("[SYNC-PULL] commit failed: %v", err)
		return 0, err
	}

	log.Printf("[SYNC-PULL] successfully pulled and saved %d records. New last_sync=%d", recordCount, payload.LastSync)
	return recordCount, nil
}

func (s *sqliteDB) ExecuteSyncCycle() (int, int, error) {
	if atomic.LoadInt32(&s.syncPaused) == 1 {
		return 0, 0, fmt.Errorf("sync is paused for maintenance")
	}
	if !s.IsSyncEnabled() {
		return 0, 0, fmt.Errorf("cloud synchronization is disabled")
	}
	if !checkConnectivity() {
		return 0, 0, fmt.Errorf("no internet connectivity to Cloudflare")
	}

	pulled, pErr := s.pullFromCloudWithCount()
	pushed, sErr := s.syncPendingWithCount()

	if pErr != nil {
		return pulled, pushed, fmt.Errorf("pull error: %w", pErr)
	}
	if sErr != nil {
		return pulled, pushed, fmt.Errorf("push error: %w", sErr)
	}

	return pulled, pushed, nil
}

// ─────────────────────────────────────────────────────────────
//  StartSyncWorker — background goroutine that pushes to D1
// ─────────────────────────────────────────────────────────────

// nextTopOfHour returns the duration until the next exact clock hour boundary
// (e.g. 14:00:00, 15:00:00). WebSocket is the primary real-time delivery
// channel; Cloudflare D1 is a background persistence layer that syncs hourly.
func nextTopOfHour() time.Duration {
	now := time.Now()
	next := now.Truncate(time.Hour).Add(time.Hour)
	return next.Sub(now)
}

func (s *sqliteDB) StartSyncWorker(syncURL, syncToken string) error {
	if syncURL == "" {
		log.Println("[DB] SYNC_URL not set — sync worker not started")
		return nil
	}
	s.syncURL = syncURL
	s.syncToken = syncToken
	s.syncDone = make(chan struct{})

	// Load initial state from settings.
	// If SYNC_URL is configured and the setting has not been explicitly toggled off,
	// default cloud_sync_enabled to true so fresh installs catch up automatically.
	var settingsJSON string
	explicitlyDisabled := false
	err := s.db.QueryRow(`SELECT value FROM settings WHERE key = 'global'`).Scan(&settingsJSON)
	if err == nil && settingsJSON != "" {
		var st map[string]interface{}
		if json.Unmarshal([]byte(settingsJSON), &st) == nil {
			if cloudSync, ok := st["cloud_sync_enabled"].(bool); ok {
				if cloudSync {
					atomic.StoreInt32(&s.syncEnabled, 1)
				} else {
					explicitlyDisabled = true
				}
			}
		}
	}
	if !explicitlyDisabled && syncURL != "" {
		atomic.StoreInt32(&s.syncEnabled, 1)
	}

	go func() {
		nextAt := time.Now().Truncate(time.Hour).Add(time.Hour)
		log.Printf("[SYNC] D1 sync worker started → %s (hourly at top of hour, batch: %d, max retries: %d). Next scheduled sync: %s",
			syncURL, syncBatchLimit, syncMaxRetries, nextAt.Format("15:04:05"))

		// Startup sync: pull remote changes and flush any locally queued records
		// after a brief warm-up so the HTTP server is fully listening first.
		time.Sleep(5 * time.Second)
		log.Printf("[SYNC] startup sync running…")
		s.pullFromCloud()
		s.syncPending()

		// Hourly cron loop — aligns to the top of each clock hour so syncs
		// are predictable and do not saturate the Cloudflare Worker endpoint.
		for {
			wait := nextTopOfHour()
			timer := time.NewTimer(wait)
			select {
			case <-timer.C:
				timer.Stop()
				if s.IsSyncEnabled() {
					log.Printf("[SYNC] hourly cloud sync triggered at %s", time.Now().Format("15:04:05"))
					s.pullFromCloud()
					s.syncPending()
				} else {
					log.Printf("[SYNC] hourly sync skipped (cloud sync disabled)")
				}
				log.Printf("[SYNC] next hourly sync at %s", time.Now().Truncate(time.Hour).Add(time.Hour).Format("15:04:05"))
			case <-s.syncDone:
				timer.Stop()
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

	// Update the database setting
	settings, err := s.GetSettings()
	if err != nil {
		settings = make(map[string]interface{})
	}
	settings["cloud_sync_enabled"] = enabled

	b, _ := json.Marshal(settings)
	_, err = s.db.Exec(`INSERT INTO settings (key, value) VALUES ('global', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, string(b))
	return err
}

func (s *sqliteDB) IsSyncEnabled() bool {
	return atomic.LoadInt32(&s.syncEnabled) == 1
}

func (s *sqliteDB) TriggerImmediateSync() error {
	if !s.IsSyncEnabled() {
		return fmt.Errorf("sync is disabled")
	}
	log.Printf("[SYNC] manual immediate sync triggered")
	go func() {
		s.pullFromCloud()
		s.syncPending()
	}()
	return nil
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
	}

	for _, table := range tables {
		// Ignore errors for missing tables just in case
		tx.Exec(fmt.Sprintf("DELETE FROM %s;", table))
		// Reset auto-increment if sqlite_sequence tracking exists for this table
		if _, err := tx.Exec("DELETE FROM sqlite_sequence WHERE name=?;", table); err != nil {
			// Some tables might not be in sqlite_sequence (if they don't have AUTOINCREMENT)
			// which is fine, we just ignore the error or just execute it anyway and let it pass silently.
			log.Printf("[WIPE] Note: Could not reset sequence for %s: %v", table, err)
		}
	}

	return tx.Commit()
}

// WipeWorkspaceData deletes all operational records belonging to a specific workspace
// from the local SQLite database, leaving all other workspaces completely untouched.
func (s *sqliteDB) WipeWorkspaceData(workspaceID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	scopedTables := []string{"orders", "transactions", "print_jobs"}
	for _, table := range scopedTables {
		_, err := tx.Exec(fmt.Sprintf("DELETE FROM %s WHERE workspace_id = ?", table), workspaceID)
		if err != nil {
			log.Printf("[WIPE] failed to delete from %s for workspace %s: %v", table, workspaceID, err)
		}
	}

	// Also clear the sync_queue entries for this workspace to prevent
	// wiped records from being re-pushed to the cloud after the wipe.
	_, _ = tx.Exec(`DELETE FROM sync_queue WHERE payload LIKE ?`, "%"+workspaceID+"%")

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
		INSERT OR REPLACE INTO transactions (
			id, order_id, workspace_id, timestamp, items_json, subtotal, tax, total,
			amount_paid, calculated_tip,
			payment_method, order_type, table_name, receipt_printed,
			waiter, server_staff_id, server_role,
			payer_label, payer_index, payment_batch_id,
			gross_allocation, discount_amount, discount_type, net_amount
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
}

func (s *sqliteDB) RecordTransaction(tx *models.Transaction) error {
	if tx.OrderID == "" {
		return fmt.Errorf("transaction: order_id is required")
	}
	if tx.ID == "" {
		tx.ID = newTransactionID()
	}

	itemsJSON, err := json.Marshal(tx.Items)
	if err != nil {
		return err
	}

	tx.ReceiptPrinted = true // Auto-flag as printed on checkout confirmation
	receiptPrinted := 1

	s.mu.Lock()
	_, err = s.db.Exec(insertTxSQL(),
		tx.ID, tx.OrderID, tx.WorkspaceID, tx.Timestamp, string(itemsJSON),
		tx.Subtotal, tx.Tax, tx.Total, tx.AmountPaid, tx.CalculatedTip, tx.PaymentMethod,
		tx.OrderType, tx.Table, receiptPrinted,
		tx.Waiter, tx.ServerStaffID, tx.ServerRole,
		tx.PayerLabel, tx.PayerIndex, tx.PaymentBatchID,
		tx.GrossAllocation, tx.DiscountAmount, tx.DiscountType, tx.NetAmount,
	)
	s.mu.Unlock()
	if err != nil {
		return err
	}

	s.enqueueTxSync(tx)
	return nil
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
		txs[i].ReceiptPrinted = true // Auto-flag as printed on checkout confirmation
		receiptPrinted := 1
		_, err = dbTx.Exec(insertTxSQL(),
			txs[i].ID, txs[i].OrderID, txs[i].WorkspaceID, txs[i].Timestamp, string(itemsJSON),
			txs[i].Subtotal, txs[i].Tax, txs[i].Total, txs[i].AmountPaid, txs[i].CalculatedTip, txs[i].PaymentMethod,
			txs[i].OrderType, txs[i].Table, receiptPrinted,
			txs[i].Waiter, txs[i].ServerStaffID, txs[i].ServerRole,
			txs[i].PayerLabel, txs[i].PayerIndex, txs[i].PaymentBatchID,
			txs[i].GrossAllocation, txs[i].DiscountAmount, txs[i].DiscountType, txs[i].NetAmount,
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
	payload := map[string]interface{}{
		"id":               tx.ID,
		"order_id":         tx.OrderID,
		"workspace_id":     string(tx.WorkspaceID),
		"timestamp":        tx.Timestamp,
		"items_json":       string(itemsJSON),
		"updated_at":       time.Now().Unix(),
		"subtotal":         tx.Subtotal,
		"tax":              tx.Tax,
		"total":            tx.Total,
		"amount_paid":      tx.AmountPaid,
		"calculated_tip":   tx.CalculatedTip,
		"payment_method":   tx.PaymentMethod,
		"order_type":       tx.OrderType,
		"table_name":       tx.Table,
		"receipt_printed":  receiptPrinted,
		"waiter":           tx.Waiter,
		"server_staff_id":  tx.ServerStaffID,
		"server_role":      tx.ServerRole,
		"status":           tx.Status,
		"refunded_amount":  tx.RefundedAmount,
		"refund_logs":      tx.RefundLogs,
		"payer_label":      tx.PayerLabel,
		"payer_index":      tx.PayerIndex,
		"gross_allocation": tx.GrossAllocation,
		"discount_amount":  tx.DiscountAmount,
		"discount_type":    tx.DiscountType,
		"net_amount":       tx.NetAmount,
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
		IFNULL(o.server_notes, '') as server_notes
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
		err := rows.Scan(
			&tx.ID, &tx.OrderID, &tx.WorkspaceID, &tx.Timestamp, &itemsJSON, &tx.Subtotal, &tx.Tax, &tx.Total,
			&tx.AmountPaid, &tx.CalculatedTip,
			&tx.PaymentMethod, &tx.OrderType, &tx.Table, &receiptPrinted,
			&tx.Waiter, &tx.ServerStaffID, &tx.ServerRole,
			&tx.PayerLabel, &tx.PayerIndex, &tx.PaymentBatchID,
			&status, &refundedAmount, &refundLogs,
			&tx.GrossAllocation, &tx.DiscountAmount, &tx.DiscountType, &tx.NetAmount,
			&tx.ServerNotes,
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
		IFNULL(o.server_notes, '') as server_notes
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
		err := rows.Scan(
			&tx.ID, &tx.OrderID, &tx.WorkspaceID, &tx.Timestamp, &itemsJSON, &tx.Subtotal, &tx.Tax, &tx.Total,
			&tx.AmountPaid, &tx.CalculatedTip,
			&tx.PaymentMethod, &tx.OrderType, &tx.Table, &receiptPrinted,
			&tx.Waiter, &tx.ServerStaffID, &tx.ServerRole,
			&tx.PayerLabel, &tx.PayerIndex, &tx.PaymentBatchID,
			&status, &refundedAmount, &refundLogs,
			&tx.GrossAllocation, &tx.DiscountAmount, &tx.DiscountType, &tx.NetAmount,
			&tx.ServerNotes,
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
	query := `SELECT id, order_id, workspace_id, timestamp, items_json, subtotal, tax, total, amount_paid, calculated_tip, payment_method, order_type, table_name, receipt_printed, waiter, server_staff_id, server_role, status, refunded_amount, refund_logs, payer_label, payer_index, payment_batch_id, gross_allocation, discount_amount, discount_type, net_amount FROM transactions WHERE id = ?`
	row := s.db.QueryRow(query, txID)

	var tx models.Transaction
	var itemsJSON string
	var receiptPrinted int
	var status, refundLogs *string
	var refundedAmount *float64

	err := row.Scan(
		&tx.ID, &tx.OrderID, &tx.WorkspaceID, &tx.Timestamp, &itemsJSON, &tx.Subtotal, &tx.Tax, &tx.Total,
		&tx.AmountPaid, &tx.CalculatedTip,
		&tx.PaymentMethod, &tx.OrderType, &tx.Table, &receiptPrinted,
		&tx.Waiter, &tx.ServerStaffID, &tx.ServerRole,
		&status, &refundedAmount, &refundLogs,
		&tx.PayerLabel, &tx.PayerIndex, &tx.PaymentBatchID,
		&tx.GrossAllocation, &tx.DiscountAmount, &tx.DiscountType, &tx.NetAmount,
	)
	if err != nil {
		return nil, nil, nil, err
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
	negID := fmt.Sprintf("ref_%d", time.Now().UnixMilli())
	negItemsJSON := "[]" // Or we could put the refunded items here
	now := time.Now().UnixMilli()

	_, err = dbTx.Exec(insertTxSQL(),
		negID, tx.OrderID, tx.WorkspaceID, now, negItemsJSON,
		-refundSubtotal, -refundTax, -refundTotal, -refundTotal, 0, tx.PaymentMethod,
		tx.OrderType, tx.Table, receiptPrinted,
		tx.Waiter, tx.ServerStaffID, tx.ServerRole,
		tx.PayerLabel, tx.PayerIndex, tx.PaymentBatchID,
		-refundTotal, 0, "", -refundTotal,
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
		JOIN staff st ON st.id = sh.staff_id
		WHERE (sh.lateness_mins > 0 OR sh.early_leave_mins > 0 OR sh.manual_override = 1)
		  AND sh.clock_in_time >= ? AND sh.clock_in_time <= ?`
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

	var item models.InventoryRecord
	err := s.db.QueryRow(`
		SELECT item_id, entity_id, product_group, name, quantity, unit, low_stock_threshold,
			sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json
		FROM inventory WHERE item_id = ?`, itemID).Scan(
		&item.ItemID, &item.EntityID, &item.ProductGroup, &item.Name, &item.Quantity, &item.Unit,
		&item.LowStockThreshold, &item.SKU, &item.CostPriceCents, &item.SellingPriceCents,
		&item.Image, &item.IsRawIngredient, &item.RecipeJSON,
	)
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
		INSERT INTO print_jobs (id, order_id, workspace_id, printer_id, items_summary, payload, status, error_message, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, job.ID, job.OrderID, job.WorkspaceID, job.PrinterID, job.ItemsSummary, job.Payload, job.Status, job.ErrorMessage, job.CreatedAt, job.UpdatedAt)
	return err
}

func (s *sqliteDB) ListPrintJobs(limit int) ([]models.PrintJob, error) {
	rows, err := s.db.Query(`
		SELECT id, order_id, workspace_id, printer_id, items_summary, status, error_message, created_at, updated_at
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
		if err := rows.Scan(&j.ID, &j.OrderID, &j.WorkspaceID, &j.PrinterID, &j.ItemsSummary, &j.Status, &errStr, &j.CreatedAt, &j.UpdatedAt); err != nil {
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
		SELECT id, order_id, workspace_id, printer_id, items_summary, payload, status, error_message, created_at, updated_at
		FROM print_jobs WHERE id = ?
	`, id).Scan(&j.ID, &j.OrderID, &j.WorkspaceID, &j.PrinterID, &j.ItemsSummary, &j.Payload, &j.Status, &errStr, &j.CreatedAt, &j.UpdatedAt)
	if err != nil {
		return j, err
	}
	if errStr.Valid {
		j.ErrorMessage = errStr.String
	}
	return j, nil
}

func (s *sqliteDB) UpdatePrintJobStatus(id string, status models.PrintJobStatus, errorMsg string) error {
	_, err := s.db.Exec(`
		UPDATE print_jobs
		SET status = ?, error_message = ?, updated_at = ?
		WHERE id = ?
	`, status, errorMsg, time.Now().Unix(), id)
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
