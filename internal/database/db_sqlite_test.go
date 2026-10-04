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
		TableID:  "tbl_05",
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

// TestCancelOrder_SyncsToD1 verifies cancelling an order marks it and its
// sub-tickets CANCELLED and enqueues a pending cloud-sync row for the order.
func TestCancelOrder_SyncsToD1(t *testing.T) {
	db := openTestDB(t)
	sqlDB, ok := db.(*sqliteDB)
	if !ok {
		t.Fatalf("expected *sqliteDB, got %T", db)
	}

	order := sampleOrder("ord_cancel_sync")
	order.SubTickets = []models.SubTicket{
		{
			SubTicketID:     "st_cancel_sync",
			ParentOrderID:   "ord_cancel_sync",
			EntityID:        models.EntityBar,
			Items:           order.Items,
			Status:          models.SubTicketPending,
			CreatedAt:       order.CreatedAt,
		},
	}
	if err := db.PersistOrder(order); err != nil {
		t.Fatalf("persist order: %v", err)
	}

	if err := db.CancelOrder("ord_cancel_sync"); err != nil {
		t.Fatalf("cancel order: %v", err)
	}

	o, err := db.GetOrder("ord_cancel_sync")
	if err != nil {
		t.Fatalf("get order: %v", err)
	}
	if o.Status != models.OrderStatusCancelled {
		t.Errorf("expected status CANCELLED, got %v", o.Status)
	}
	for _, st := range o.SubTickets {
		if st.Status != models.SubTicketCancelled {
			t.Errorf("expected subticket %s CANCELLED, got %v", st.SubTicketID, st.Status)
		}
	}

	// The cancel must be queued for cloud sync (workers are not started in tests,
	// so the row stays pending with synced=0).
	var queued int
	if err := sqlDB.db.QueryRow(
		`SELECT COUNT(*) FROM sync_queue WHERE table_name='orders' AND operation='UPDATE' AND synced=0`,
	).Scan(&queued); err != nil {
		t.Fatalf("query sync_queue: %v", err)
	}
	if queued == 0 {
		t.Error("expected a pending orders/UPDATE row in sync_queue after cancel")
	}

	// Unknown order id surfaces an error.
	if err := db.CancelOrder("ord_does_not_exist"); err == nil {
		t.Error("expected error for unknown order")
	}
}

// TestRecordTransaction_DecoupledIDs verifies transaction.id no longer mirrors
// order.id and that empty ids are generated.
func TestRecordTransaction_DecoupledIDs(t *testing.T) {
	db := openTestDB(t)

	tx := &models.Transaction{
		WorkspaceID:   "ws1",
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
		WorkspaceID:   "ws1",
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
		{WorkspaceID: "ws1", OrderID: "ord_split_a", Timestamp: 1700000000000, Total: 50.00, PaymentMethod: "CASH", OrderType: "DINE_IN", Table: "T2", Waiter: "Alice", ServerStaffID: "emp_001", ServerRole: "WAITER", PayerLabel: "Payer 1", PayerIndex: 0},
		{WorkspaceID: "ws1", OrderID: "ord_split_a", Timestamp: 1700000000000, Total: 50.00, PaymentMethod: "CARD", OrderType: "DINE_IN", Table: "T2", Waiter: "Alice", ServerStaffID: "emp_001", ServerRole: "WAITER", PayerLabel: "Payer 2", PayerIndex: 1},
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

// TestRefundTransaction_WritesNegativeRow exercises the real refund INSERT path:
// it must satisfy the full 24-placeholder insertTxSQL (regression for the old
// 19-arg runtime arity bug), derive the refund tax from the original
// transaction instead of a hard-coded rate, and update the original row.
func TestRefundTransaction_WritesNegativeRow(t *testing.T) {
	db := openTestDB(t)

	tx := &models.Transaction{
		OrderID:        "ord_refund_1",
		WorkspaceID:    "restaurant",
		Timestamp:      1700000000000,
		Items: []models.TransactionItem{
			{ID: "it1", Name: "Pasta", Price: 40, Quantity: 1, Subtotal: 40},
			{ID: "it2", Name: "Wine", Price: 60, Quantity: 1, Subtotal: 60},
		},
		Subtotal:       100,
		Tax:            10, // 10% effective rate on the invoice
		Total:          110,
		AmountPaid:     110,
		PaymentMethod:  "CARD",
		OrderType:      "DINE_IN",
		Table:          "T1",
		Waiter:         "Alice",
		ServerStaffID:  "emp_001",
		ServerRole:     "WAITER",
		GrossAllocation: 110,
		NetAmount:       110,
	}
	if err := db.RecordTransaction(tx); err != nil {
		t.Fatalf("record transaction: %v", err)
	}

	// Refund the first item (Pasta = 40.00).
	if err := db.RefundTransaction(tx.ID, models.RefundRequest{
		RefundedItems: []int{0},
		ManagerName:   "Manager One",
	}); err != nil {
		t.Fatalf("refund transaction: %v", err)
	}

	all, err := db.GetTransactions()
	if err != nil {
		t.Fatalf("list transactions: %v", err)
	}
	if len(all) != 2 {
		t.Fatalf("expected 2 rows (original + negative refund), got %d", len(all))
	}

	var refund *models.Transaction
	for i := range all {
		if strings.HasPrefix(all[i].ID, "ref_") {
			refund = &all[i]
		}
	}
	if refund == nil {
		t.Fatal("expected a negative refund row (id prefixed ref_)")
	}
	if refund.Subtotal != -40 {
		t.Errorf("expected refund subtotal -40, got %v", refund.Subtotal)
	}
	if refund.Tax != -4 {
		t.Errorf("expected refund tax -4 (10%% derived from original tx), got %v", refund.Tax)
	}
	if refund.Total != -44 {
		t.Errorf("expected refund total -44, got %v", refund.Total)
	}
	if refund.AmountPaid != -44 || refund.NetAmount != -44 {
		t.Errorf("expected amount_paid and net_amount -44, got paid=%v net=%v", refund.AmountPaid, refund.NetAmount)
	}
	if refund.WorkspaceID != "restaurant" {
		t.Errorf("expected workspace_id on refund row, got %q", refund.WorkspaceID)
	}
	if refund.OrderID != "ord_refund_1" || refund.PaymentMethod != "CARD" {
		t.Errorf("refund row should carry original order/payment context, got %s/%s", refund.OrderID, refund.PaymentMethod)
	}

	// The original transaction must reflect the partial refund.
	for i := range all {
		if all[i].ID != tx.ID {
			continue
		}
		if all[i].RefundedAmount != 44 {
			t.Errorf("expected refunded_amount 44 on original, got %v", all[i].RefundedAmount)
		}
		if all[i].Status != "PARTIAL_REFUND" {
			t.Errorf("expected PARTIAL_REFUND status, got %q", all[i].Status)
		}
		if len(all[i].Items) != 2 || !all[i].Items[0].Refunded {
			t.Errorf("expected item 0 to be marked refunded, got %+v", all[i].Items)
		}
		if !strings.Contains(all[i].RefundLogs, "Manager One") {
			t.Errorf("expected refund log mentioning manager, got %q", all[i].RefundLogs)
		}
	}
}

// TestRefundTransaction_AlreadyRefundedIsNoop verifies that re-requesting a
// refund for an already-refunded item changes nothing and writes no rows.
func TestRefundTransaction_AlreadyRefundedIsNoop(t *testing.T) {
	db := openTestDB(t)

	tx := &models.Transaction{
		OrderID:        "ord_refund_2",
		WorkspaceID:    "restaurant",
		Timestamp:      1700000000000,
		Items:          []models.TransactionItem{{ID: "it1", Name: "Pasta", Price: 40, Quantity: 1, Subtotal: 40}},
		Subtotal:       40,
		Tax:            4,
		Total:          44,
		AmountPaid:     44,
		PaymentMethod:  "CASH",
		OrderType:      "DINE_IN",
		Table:          "T2",
		Waiter:         "Bob",
		ServerStaffID:  "emp_002",
		ServerRole:     "WAITER",
		GrossAllocation: 44,
		NetAmount:       44,
	}
	if err := db.RecordTransaction(tx); err != nil {
		t.Fatalf("record transaction: %v", err)
	}
	if err := db.RefundTransaction(tx.ID, models.RefundRequest{RefundedItems: []int{0}, ManagerName: "M"}); err != nil {
		t.Fatalf("first refund: %v", err)
	}
	if err := db.RefundTransaction(tx.ID, models.RefundRequest{RefundedItems: []int{0}, ManagerName: "M"}); err != nil {
		t.Fatalf("second refund should be a no-op, got error: %v", err)
	}
	if n := countTxByOrder(t, db, "ord_refund_2"); n != 2 {
		t.Errorf("expected exactly 2 rows (original + one refund), got %d", n)
	}
}
