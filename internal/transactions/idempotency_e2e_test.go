package transactions

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

func TestCreateTransactionIdempotencyEndToEnd(t *testing.T) {
	db, err := database.Open("file:tx_handler_idempotency?mode=memory&cache=shared", "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	hub := wshub.NewHub()
	h := NewHandler(db, hub)
	app := newTestAppWithScope()
	app.Post("/transactions", h.CreateTransaction)

	tx := models.Transaction{
		ID:            "tx_idem_e2e_1",
		OrderID:       "ord_idem_e2e_1",
		WorkspaceID:   "RESTAURANT",
		Timestamp:     1700000000000,
		Subtotal:      10,
		Tax:           1,
		Total:         11,
		AmountPaid:    11,
		PaymentMethod: "CASH",
		OrderType:     "DINE_IN",
		Items:         []models.TransactionItem{{ID: "i1", Name: "Item", Price: 10, Quantity: 1}},
	}
	body, _ := json.Marshal(tx)

	send := func(payload []byte, key string) *http.Response {
		req := httptest.NewRequest("POST", "/transactions", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", key)
		resp, err := app.Test(req, -1)
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		return resp
	}

	first := send(body, "e2e-key-1")
	if first.StatusCode != 201 {
		t.Fatalf("first status = %d", first.StatusCode)
	}
	replay := send(body, "e2e-key-1")
	if replay.StatusCode != 201 {
		t.Fatalf("replay status = %d", replay.StatusCode)
	}

	rows, err := db.GetTransactionsByWorkspace("RESTAURANT")
	if err != nil {
		t.Fatalf("list transactions: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("expected exactly one committed payment, got %d", len(rows))
	}

	// Same key with a different body must be rejected, never silently treated
	// as a replay of the first payment.
	conflictTx := tx
	conflictTx.Total = 99
	conflictBody, _ := json.Marshal(conflictTx)
	conflict := send(conflictBody, "e2e-key-1")
	if conflict.StatusCode != 409 {
		t.Fatalf("conflicting replay status = %d, want 409", conflict.StatusCode)
	}
}
