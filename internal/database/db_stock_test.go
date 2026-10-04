package database

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

// openStockTestDB opens a throwaway plaintext SQLite database in a temp dir.
func openStockTestDB(t *testing.T) DB {
	t.Helper()
	db, err := Open(filepath.Join(t.TempDir(), "test.db"), "")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(db.Close)
	return db
}

func insertStockItem(t *testing.T, db DB, itemID string, quantity float64) {
	t.Helper()
	if err := db.UpsertInventory(models.InventoryRecord{
		ItemID:          itemID,
		EntityID:        "RESTAURANT",
		ProductGroup:    models.ProductGroupFood,
		Name:            itemID,
		Quantity:        quantity,
		Unit:            "pcs",
		LowStockThreshold: 1,
		IsRawIngredient: true,
	}); err != nil {
		t.Fatalf("UpsertInventory(%s): %v", itemID, err)
	}
}

func getStockQty(t *testing.T, db DB, itemID string) float64 {
	t.Helper()
	items, err := db.ListInventory()
	if err != nil {
		t.Fatalf("ListInventory: %v", err)
	}
	for _, it := range items {
		if it.ItemID == itemID {
			return it.Quantity
		}
	}
	t.Fatalf("item %s not found after upsert", itemID)
	return 0
}

func TestDeductInventoryBatch_AtomicRollback(t *testing.T) {
	db := openStockTestDB(t)
	insertStockItem(t, db, "t_stock_a", 5)
	insertStockItem(t, db, "t_stock_b", 1)

	// Second line cannot be covered — the whole batch must roll back so item A is untouched.
	err := db.DeductInventoryBatch([]StockDeduction{
		{ItemID: "t_stock_a", Quantity: 2},
		{ItemID: "t_stock_b", Quantity: 2},
	})
	var shortage *InsufficientStockError
	if !errors.As(err, &shortage) {
		t.Fatalf("expected InsufficientStockError, got: %v", err)
	}
	if shortage.ItemID != "t_stock_b" {
		t.Errorf("shortage item: got %s, want t_stock_b", shortage.ItemID)
	}
	if got := getStockQty(t, db, "t_stock_a"); got != 5 {
		t.Errorf("item A changed after rolled-back batch: got %.0f, want 5", got)
	}
	if got := getStockQty(t, db, "t_stock_b"); got != 1 {
		t.Errorf("item B changed after rolled-back batch: got %.0f, want 1", got)
	}

	// A fully-covered batch succeeds and deducts exactly the requested amounts.
	if err := db.DeductInventoryBatch([]StockDeduction{
		{ItemID: "t_stock_a", Quantity: 3},
		{ItemID: "t_stock_b", Quantity: 1},
	}); err != nil {
		t.Fatalf("valid batch deduction failed: %v", err)
	}
	if got := getStockQty(t, db, "t_stock_a"); got != 2 {
		t.Errorf("item A: got %.0f, want 2", got)
	}
	if got := getStockQty(t, db, "t_stock_b"); got != 0 {
		t.Errorf("item B: got %.0f, want 0 (exactly sold out, never negative)", got)
	}
}

func TestDeductInventory_RejectsNegative(t *testing.T) {
	db := openStockTestDB(t)
	insertStockItem(t, db, "t_stock_c", 3)

	// Selling more than available must fail and leave stock at exactly zero.
	err := db.DeductInventory("t_stock_c", 4)
	var shortage *InsufficientStockError
	if !errors.As(err, &shortage) {
		t.Fatalf("expected InsufficientStockError, got: %v", err)
	}
	if got := getStockQty(t, db, "t_stock_c"); got != 3 {
		t.Errorf("item C: got %.0f, want 3", got)
	}

	if err := db.DeductInventory("t_stock_c", 3); err != nil {
		t.Fatalf("deduct exact stock failed: %v", err)
	}
	if got := getStockQty(t, db, "t_stock_c"); got != 0 {
		t.Errorf("item C: got %.0f, want 0", got)
	}

	// Missing item reports a not-found error, not a shortage.
	err = db.DeductInventory("does_not_exist", 1)
	if !errors.Is(err, ErrInventoryNotFound) {
		t.Errorf("expected ErrInventoryNotFound, got: %v", err)
	}
}

func TestUpsertInventory_ClampsNegativeQuantity(t *testing.T) {
	db := openStockTestDB(t)
	insertStockItem(t, db, "t_stock_d", -7)
	if got := getStockQty(t, db, "t_stock_d"); got != 0 {
		t.Errorf("negative quantity should be clamped to 0, got %.0f", got)
	}
}

func TestPersistOrderWithDeductions_Success(t *testing.T) {
	db := openStockTestDB(t)
	insertStockItem(t, db, "t_atomic_s_a", 5)
	insertStockItem(t, db, "t_atomic_s_b", 2)

	order := &models.MasterOrder{
		OrderID:    "ord_atomic_ok",
		Source:     models.SourceOnSitePOS,
		TableID:    "tbl_01",
		Status:     models.OrderStatusPending,
		Items:      []models.OrderItem{{ItemID: "t_atomic_s_a", Quantity: 2}, {ItemID: "t_atomic_s_b", Quantity: 1}},
		SubTickets: []models.SubTicket{},
		CreatedAt:  time.Now(),
	}

	if err := db.PersistOrderWithDeductions(order, []StockDeduction{
		{ItemID: "t_atomic_s_a", Quantity: 2},
		{ItemID: "t_atomic_s_b", Quantity: 1},
	}); err != nil {
		t.Fatalf("PersistOrderWithDeductions: %v", err)
	}

	if got := getStockQty(t, db, "t_atomic_s_a"); got != 3 {
		t.Errorf("item A: got %.0f, want 3", got)
	}
	if got := getStockQty(t, db, "t_atomic_s_b"); got != 1 {
		t.Errorf("item B: got %.0f, want 1", got)
	}
	if got, err := db.GetOrder("ord_atomic_ok"); err != nil || got == nil {
		t.Fatalf("order should exist after successful persist (err=%v)", err)
	}
}

func TestPersistOrderWithDeductions_RollbackOnPersistFailure(t *testing.T) {
	db := openStockTestDB(t)
	insertStockItem(t, db, "t_atomic_a", 5)
	insertStockItem(t, db, "t_atomic_b", 2)

	order := &models.MasterOrder{
		OrderID:    "ord_persist_fail",
		Source:     models.SourceOnSitePOS,
		TableID:    "T2",
		Status:     models.OrderStatusPending,
		Items:      []models.OrderItem{{ItemID: "t_atomic_a", Quantity: 2}},
		SubTickets: []models.SubTicket{},
		CreatedAt:  time.Now(),
	}

	sqlite, ok := db.(*sqliteDB)
	if !ok {
		t.Fatalf("expected *sqliteDB, got %T", db)
	}
	// Force the orders INSERT to abort so we can prove the stock deduction that
	// happened earlier in the same transaction is rolled back with it.
	if _, err := sqlite.db.Exec(`
		CREATE TRIGGER force_persist_failure BEFORE INSERT ON orders
		BEGIN SELECT RAISE(ABORT, 'simulated persist failure'); END`); err != nil {
		t.Fatalf("create failing trigger: %v", err)
	}
	t.Cleanup(func() {
		_, _ = sqlite.db.Exec(`DROP TRIGGER IF EXISTS force_persist_failure`)
	})

	// This call must fail at the order INSERT step — after the deduction — and the
	// whole transaction must roll back so neither the stock nor the order row changes.
	err := db.PersistOrderWithDeductions(order, []StockDeduction{{ItemID: "t_atomic_a", Quantity: 2}})
	if err == nil {
		t.Fatal("expected persist failure, got nil")
	}

	if _, err := db.GetOrder("ord_persist_fail"); err == nil {
		t.Fatal("order should not exist after a rolled-back persistence failure")
	}
	if got := getStockQty(t, db, "t_atomic_a"); got != 5 {
		t.Errorf("item A stock changed after failed persist: got %.0f, want 5", got)
	}
	if got := getStockQty(t, db, "t_atomic_b"); got != 2 {
		t.Errorf("item B stock changed after failed persist: got %.0f, want 2", got)
	}
}

func TestPersistOrderWithDeductions_InsufficientStockRollsBackOrder(t *testing.T) {
	db := openStockTestDB(t)
	insertStockItem(t, db, "t_atomic_a", 1)

	order := &models.MasterOrder{
		OrderID:    "ord_atomic_short",
		Source:     models.SourceOnSitePOS,
		TableID:    "T3",
		Status:     models.OrderStatusPending,
		Items:      []models.OrderItem{{ItemID: "t_atomic_a", Quantity: 2}},
		SubTickets: []models.SubTicket{},
		CreatedAt:  time.Now(),
	}

	err := db.PersistOrderWithDeductions(order, []StockDeduction{{ItemID: "t_atomic_a", Quantity: 2}})
	var shortage *InsufficientStockError
	if !errors.As(err, &shortage) {
		t.Fatalf("expected InsufficientStockError, got: %v", err)
	}
	if got := getStockQty(t, db, "t_atomic_a"); got != 1 {
		t.Errorf("item A stock changed after shortage: got %.0f, want 1", got)
	}
	if _, err := db.GetOrder("ord_atomic_short"); err == nil {
		t.Fatal("order should not exist when stock is insufficient and the batch rolls back")
	}
}
