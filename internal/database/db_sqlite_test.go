package database

import (
	"errors"
	"strings"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

func openTestDB(t *testing.T) DB {
	t.Helper()
	db, err := Open(t.TempDir()+"/rms_test.db", "")
	if err != nil {
		t.Fatalf("open test db: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func sampleOrder(id string) *models.MasterOrder {
	return &models.MasterOrder{
		OrderID:  id,
		Source:   models.SourceWaitstaffTablet,
		TableID:  "5",
		Items:    []models.OrderItem{{ItemID: "i1", Name: "Test", UnitPrice: 10, Quantity: 1}},
		Subtotal: 10,
		Tax:      0.85,
		Total:    10.85,
		Status:   models.OrderStatusPending,
	}
}

func countTxByOrder(t *testing.T, db DB, orderID string) int {
	t.Helper()
	all, err := db.GetTransactions()
	if err != nil {
		t.Fatalf("list transactions: %v", err)
	}
	n := 0
	for _, tx := range all {
		if tx.OrderID == orderID {
			n++
		}
	}
	return n
}

// TestOrders_ServerNotesRoundtrip exercises the migration, persistence, read-back,
// and not-found semantics of the waitress notepad column on the orders table.
func TestOrders_ServerNotesRoundtrip(t *testing.T) {
	db := openTestDB(t)

	if err := db.PersistOrder(sampleOrder("ord_notes_1")); err != nil {
		t.Fatalf("persist order: %v", err)
	}

	if err := db.UpdateOrderNotes("ord_notes_1", "prefers the booth"); err != nil {
		t.Fatalf("update notes: %v", err)
	}

	orders, err := db.ListOrders()
	if err != nil {
		t.Fatalf("list orders: %v", err)
	}
	var found *models.MasterOrder
	for i := range orders {
		if orders[i].OrderID == "ord_notes_1" {
			found = &orders[i]
			break
		}
	}
	if found == nil {
		t.Fatal("order ord_notes_1 not listed")
	}
	if found.ServerNotes != "prefers the booth" {
		t.Errorf("expected server_notes to persist, got %q", found.ServerNotes)
	}

	// Empty string is a valid "clear".
	if err := db.UpdateOrderNotes("ord_notes_1", ""); err != nil {
		t.Fatalf("clear notes: %v", err)
	}
	orders, _ = db.ListOrders()
	for i := range orders {
		if orders[i].OrderID == "ord_notes_1" && orders[i].ServerNotes != "" {
			t.Errorf("expected cleared server_notes, got %q", orders[i].ServerNotes)
		}
	}

	// Unknown order id surfaces ErrOrderNotFound.
	err = db.UpdateOrderNotes("ord_does_not_exist", "x")
	if !errors.Is(err, ErrOrderNotFound) {
		t.Errorf("expected ErrOrderNotFound, got %v", err)
	}
}

// TestRecordTransaction_DecoupledIDs verifies transaction.id no longer mirrors
// order.id and that empty ids are generated.
func TestRecordTransaction_DecoupledIDs(t *testing.T) {
	db := openTestDB(t)

	tx := &models.Transaction{
		OrderID:       "ord_decouple",
		Timestamp:     1700000000000,
		Total:         42.50,
		PaymentMethod: "CARD",
		OrderType:     "DINE_IN",
		Table:         "T1",
		Waiter:        "Alice",
		ServerStaffID: "emp_001",
		ServerRole:    "WAITER",
	}
	if err := db.RecordTransaction(tx); err != nil {
		t.Fatalf("record transaction: %v", err)
	}
	if tx.ID == "" {
		t.Fatal("expected a generated transaction id")
	}
	if tx.ID == tx.OrderID {
		t.Errorf("transaction id %q must not equal order id %q", tx.ID, tx.OrderID)
	}
	if countTxByOrder(t, db, "ord_decouple") != 1 {
		t.Error("expected exactly one stored row for ord_decouple")
	}

	// Client-supplied ids are preserved verbatim.
	kept := &models.Transaction{
		ID:            "keep_this_id",
		OrderID:       "ord_keep",
		Timestamp:     1700000000000,
		Total:         9.99,
		PaymentMethod: "CASH",
		OrderType:     "WALK_IN",
		Table:         "Walk-in",
		Waiter:        "Bob",
		ServerStaffID: "emp_002",
		ServerRole:    "WAITER",
	}
	if err := db.RecordTransaction(kept); err != nil {
		t.Fatalf("record transaction with id: %v", err)
	}
	all, _ := db.GetTransactions()
	for _, row := range all {
		if row.OrderID == "ord_keep" && row.ID != "keep_this_id" {
			t.Errorf("expected preserved id keep_this_id, got %q", row.ID)
		}
	}
}

// TestRecordTransactions_Batch verifies generated unique ids per payer row,
// atomic persistence, and idempotent replays of the same batch.
func TestRecordTransactions_Batch(t *testing.T) {
	db := openTestDB(t)

	batch := []models.Transaction{
		{OrderID: "ord_split_a", Timestamp: 1700000000000, Total: 50.00, PaymentMethod: "CASH", OrderType: "DINE_IN", Table: "T2", Waiter: "Alice", ServerStaffID: "emp_001", ServerRole: "WAITER", PayerLabel: "Payer 1", PayerIndex: 0},
		{OrderID: "ord_split_a", Timestamp: 1700000000000, Total: 50.00, PaymentMethod: "CARD", OrderType: "DINE_IN", Table: "T2", Waiter: "Alice", ServerStaffID: "emp_001", ServerRole: "WAITER", PayerLabel: "Payer 2", PayerIndex: 1},
	}
	if err := db.RecordTransactions(batch); err != nil {
		t.Fatalf("record batch: %v", err)
	}

	if batch[0].ID == "" || batch[1].ID == "" {
		t.Fatal("expected generated ids for batch rows")
	}
	if batch[0].ID == batch[1].ID {
		t.Errorf("generated ids must be unique, got %q twice", batch[0].ID)
	}
	if countTxByOrder(t, db, "ord_split_a") != 2 {
		t.Error("expected 2 payer rows for ord_split_a")
	}

	// Idempotent replay of the same ids must not create duplicates.
	if err := db.RecordTransactions(batch); err != nil {
		t.Fatalf("replay batch: %v", err)
	}
	if countTxByOrder(t, db, "ord_split_a") != 2 {
		t.Error("expected replay to be idempotent (still 2 rows)")
	}

	// Payer metadata round-trips.
	all, _ := db.GetTransactions()
	for _, row := range all {
		if row.OrderID == "ord_split_a" {
			if row.PayerLabel == "" {
				t.Error("payer_label should round-trip")
			}
		}
	}
}

// TestRecordTransactions_NoPartialWrite verifies a mid-batch failure rolls the
// whole batch back (a split can never be half-recorded). INSERT OR REPLACE never
// fails on primary-key conflicts, so a BEFORE INSERT trigger raises ABORT for the
// second row to simulate a genuine statement failure mid-batch.
func TestRecordTransactions_NoPartialWrite(t *testing.T) {
	db := openTestDB(t)

	raw := db.(*sqliteDB)
	_, err := raw.db.Exec(`
		CREATE TRIGGER IF NOT EXISTS rms_test_fail_blocked
		BEFORE INSERT ON transactions
		WHEN NEW.id = 'blocked_id'
		BEGIN
			SELECT RAISE(ABORT, 'blocked_id');
		END`)
	if err != nil {
		t.Fatalf("create abort trigger: %v", err)
	}

	batch := []models.Transaction{
		{ID: "fresh_1", OrderID: "ord_rollback", Timestamp: 1700000000000, Total: 20.00, PaymentMethod: "CASH", OrderType: "DINE_IN", Table: "T4", Waiter: "W", ServerStaffID: "emp_001", ServerRole: "WAITER", PayerLabel: "Payer 1", PayerIndex: 0},
		{ID: "blocked_id", OrderID: "ord_rollback", Timestamp: 1700000000000, Total: 20.00, PaymentMethod: "CARD", OrderType: "DINE_IN", Table: "T4", Waiter: "W", ServerStaffID: "emp_001", ServerRole: "WAITER", PayerLabel: "Payer 2", PayerIndex: 1},
	}
	err = db.RecordTransactions(batch)
	if err == nil {
		t.Fatal("expected batch to fail on the abort trigger")
	}
	if !strings.Contains(err.Error(), "blocked_id") {
		t.Errorf("expected error to mention the failing id, got: %v", err)
	}
	// Row 1 succeeded before row 2 failed — the transaction must have rolled back.
	if countTxByOrder(t, db, "ord_rollback") != 0 {
		t.Error("expected zero rows for ord_rollback after rollback (no partial split)")
	}
}
