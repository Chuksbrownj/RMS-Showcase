package database

import (
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

func idempotencyTestTx(id, orderID string) models.Transaction {
	return models.Transaction{
		ID:          id,
		OrderID:     orderID,
		WorkspaceID: "RESTAURANT",
		Timestamp:   time.Now().UnixMilli(),
		Items:       []models.TransactionItem{{ID: "i1", Name: "Test item", Price: 10, Quantity: 1}},
		Subtotal:    10,
		Total:       10,
		AmountPaid:  10,
	}
}

func TestRecordTransactionIdempotentCommitsReplayAndRejectsReuse(t *testing.T) {
	db, err := Open("file:idempotency_single?mode=memory&cache=shared", "")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer db.Close()

	store := db.(*sqliteDB)
	tx := idempotencyTestTx("tx_idem_single_1", "ord_idem_single_1")
	key := "tx:v1:create:RESTAURANT:key-single"
	body := []byte(`{"id":"tx_idem_single_1"}`)

	inserted, err := store.RecordTransactionIdempotent(key, &tx, body)
	if err != nil || !inserted {
		t.Fatalf("first insert: inserted=%v err=%v", inserted, err)
	}

	replay, err := store.GetIdempotencyResponse(key)
	if err != nil {
		t.Fatalf("read replay: %v", err)
	}
	if string(replay) != string(body) {
		t.Fatalf("replay mismatch: %s", replay)
	}

	// Retrying the same key must not insert another row, even with a different
	// transaction ID.
	second := idempotencyTestTx("tx_idem_single_2", "ord_idem_single_1")
	inserted, err = store.RecordTransactionIdempotent(key, &second, body)
	if err != nil {
		t.Fatalf("duplicate key: %v", err)
	}
	if inserted {
		t.Fatal("duplicate key unexpectedly inserted a transaction")
	}

	// A different key cannot overwrite the already-committed transaction ID.
	third := idempotencyTestTx("tx_idem_single_1", "ord_idem_single_1")
	if _, err := store.RecordTransactionIdempotent("tx:v1:create:RESTAURANT:key-other", &third, []byte(`{}`)); err == nil {
		t.Fatal("expected duplicate transaction ID to fail instead of overwrite")
	}
}

func TestRecordTransactionsIdempotentIsAtomic(t *testing.T) {
	db, err := Open("file:idempotency_batch?mode=memory&cache=shared", "")
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer db.Close()

	store := db.(*sqliteDB)
	key := "tx:v1:create:BAR_GRILL:key-batch"
	txs := []models.Transaction{
		idempotencyTestTx("tx_idem_batch_1", "ord_idem_batch_1"),
		idempotencyTestTx("tx_idem_batch_2", "ord_idem_batch_1"),
	}
	txs[0].WorkspaceID = "BAR_GRILL"
	txs[1].WorkspaceID = "BAR_GRILL"
	body := []byte(`{"transactions":[]}`)

	inserted, err := store.RecordTransactionsIdempotent(key, txs, body)
	if err != nil || !inserted {
		t.Fatalf("first batch insert: inserted=%v err=%v", inserted, err)
	}
	if replay, err := store.GetIdempotencyResponse(key); err != nil || string(replay) != string(body) {
		t.Fatalf("batch replay mismatch: %s err=%v", replay, err)
	}

	// A failed batch must roll back both the rows and the idempotency record.
	failing := []models.Transaction{
		idempotencyTestTx("tx_idem_batch_3", "ord_idem_batch_2"),
		idempotencyTestTx("tx_idem_batch_1", "ord_idem_batch_2"), // already exists
	}
	failingKey := "tx:v1:create:BAR_GRILL:key-batch-failing"
	if _, err := store.RecordTransactionsIdempotent(failingKey, failing, []byte(`{}`)); err == nil {
		t.Fatal("expected the failing batch to return an error")
	}
	if _, err := store.GetIdempotencyResponse(failingKey); err == nil {
		t.Fatal("failed batch left an idempotency record behind")
	}
}
