package orders

import (
	"fmt"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

// A guest who orders two pints and then asks for two more is describing one
// running tab.
//
// What happened instead: a second order was created, so the same table carried
// two bills and two different order numbers. "What's my order id?" then had two
// correct-looking answers, and staff had to guess which bill to settle.
//
// The rule these tests pin down: extend the unpaid order already open on that
// table; otherwise start a new one.

func newAppendTestDB(t *testing.T) database.DB {
	t.Helper()
	appendDBCounter++
	dsn := fmt.Sprintf("file:aiappend_%d_%s?mode=memory&cache=shared", appendDBCounter, t.Name())
	opened, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	return opened
}

var appendDBCounter int

// seedOrder writes an order directly, which is all openOrderForTable reads.
func seedOrder(t *testing.T, db database.DB, id, tableID, workspace string) {
	t.Helper()
	if _, err := db.RawDB().Exec(`
		INSERT INTO orders (order_id, workspace_id, table_id, table_label, order_type,
		                    status, subtotal, tax, total, waiter_name, items_json, created_at)
		VALUES (?, ?, ?, ?, 'DINE_IN', 'PENDING', 12, 0.72, 12.72, 'UJ AI Assistant',
		        '[{"item_id":"bargrill_suya","quantity":1}]', ?)`,
		id, workspace, tableID, "Table "+tableID, time.Now().UTC().Format("2006-01-02T15:04:05.000Z")); err != nil {
		t.Fatalf("seed order %s: %v", id, err)
	}
}

func newAppendHandler(db database.DB) *Handler {
	return &Handler{db: db}
}

// The core case: a second order on the same table, unpaid, must be found so the
// new items land on it instead of starting a fresh bill.
func TestOpenOrderIsFoundForAnUnpaidTable(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "AAAAAA", "tbl_02", string(models.WorkspaceBarGrill))

	order, found := newAppendHandler(db).openOrderForTable("tbl_02", string(models.WorkspaceBarGrill))
	if !found {
		t.Fatal("an unpaid order on the table must be found")
	}
	if order.OrderID != "AAAAAA" {
		t.Errorf("found the wrong order: %s", order.OrderID)
	}
}

// seedSettlement marks an order as paid, the way the POS does when staff settle
// the bill. Every column the transactions table insists on is supplied, because
// a partial insert fails the NOT NULL constraints and the test would then pass
// for the wrong reason — no payment row, so nothing looked settled.
func seedSettlement(t *testing.T, db database.DB, txID, orderID string) {
	t.Helper()
	if _, err := db.RawDB().Exec(`
		INSERT INTO transactions (id, order_id, timestamp, items_json, subtotal, tax, total,
		                          amount_paid, payment_method, order_type, table_name,
		                          waiter, workspace_id, server_staff_id, server_role)
		VALUES (?, ?, ?, '[]', 12, 0.72, 12.72, 12.72, 'Cash', 'DINE_IN', 'Table 02',
		        'Chidera', 'BAR_GRILL', 'emp_004', 'SUPERADMIN')`,
		txID, orderID, time.Now().UnixMilli()); err != nil {
		t.Fatalf("seed settlement for %s: %v", orderID, err)
	}
}

// A settled bill is a finished visit. Extending it would change a bill the
// customer has already handed money for, so the next drink is a new round.
func TestSettledOrderIsNotExtended(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "AAAAAA", "tbl_02", string(models.WorkspaceBarGrill))
	seedSettlement(t, db, "tx_1", "AAAAAA")

	if _, found := newAppendHandler(db).openOrderForTable("tbl_02", string(models.WorkspaceBarGrill)); found {
		t.Error("a paid order must never absorb a new order")
	}
}

// Nobody paid for a cancelled order, but it is still dead — extending it would
// resurrect a voided bill onto the floor.
func TestCancelledOrderIsNotExtended(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "AAAAAA", "tbl_02", string(models.WorkspaceBarGrill))
	db.RawDB().Exec(`UPDATE orders SET status = 'CANCELLED' WHERE order_id = 'AAAAAA'`)

	if _, found := newAppendHandler(db).openOrderForTable("tbl_02", string(models.WorkspaceBarGrill)); found {
		t.Error("a cancelled order must not be extended")
	}
}

// A settled order is skipped over, and an older unpaid one underneath it is used.
// Two orders on a table happen; the bill still belongs to the one nobody paid.
func TestUnpaidOrderIsUsedWhenANewerOneIsSettled(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "OLDPRE", "tbl_02", string(models.WorkspaceBarGrill))
	seedOrder(t, db, "NEWPAY", "tbl_02", string(models.WorkspaceBarGrill))

	db.RawDB().Exec(`UPDATE orders SET created_at = '2026-10-15T10:00:00.000Z' WHERE order_id = 'OLDPRE'`)
	db.RawDB().Exec(`UPDATE orders SET created_at = '2026-10-15T11:00:00.000Z' WHERE order_id = 'NEWPAY'`)
	seedSettlement(t, db, "tx_2", "NEWPAY")

	order, found := newAppendHandler(db).openOrderForTable("tbl_02", string(models.WorkspaceBarGrill))
	if !found || order.OrderID != "OLDPRE" {
		t.Errorf("the unpaid order should be used, got %v (found=%v)", order, found)
	}
}

// Different tables are different bills. Merging them would give one guest
// another's food.
func TestOtherTablesAreNeverMerged(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "AAAAAA", "tbl_02", string(models.WorkspaceBarGrill))

	if _, found := newAppendHandler(db).openOrderForTable("tbl_03", string(models.WorkspaceBarGrill)); found {
		t.Error("a different table must never absorb the first table's bill")
	}
}

// The two sides of the house bill separately, even where table numbering happens
// to overlap.
func TestWorkspacesAreNeverMerged(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "AAAAAA", "tbl_02", string(models.WorkspaceBarGrill))

	if _, found := newAppendHandler(db).openOrderForTable("tbl_02", string(models.WorkspaceRestaurant)); found {
		t.Error("a Restaurant order must not extend a Bar & Grill bill")
	}
}

// A takeaway has no table, so it can never be merged with anything.
func TestTableLessOrderNeverMerges(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "AAAAAA", "tbl_02", string(models.WorkspaceBarGrill))

	if _, found := newAppendHandler(db).openOrderForTable("", string(models.WorkspaceBarGrill)); found {
		t.Error("an order with no table must not merge with a table's bill")
	}
}

// A table with nothing open on it must return nothing, so a genuinely new visit
// starts a new bill.
func TestEmptyTableStartsANewBill(t *testing.T) {
	db := newAppendTestDB(t)

	if _, found := newAppendHandler(db).openOrderForTable("tbl_09", string(models.WorkspaceBarGrill)); found {
		t.Error("a table with no orders must not report an open bill")
	}
}
