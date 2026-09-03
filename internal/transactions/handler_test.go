package transactions

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type mockDB struct {
	txs []models.Transaction
}

func (m *mockDB) GetSettings() (map[string]interface{}, error) { return nil, nil }
func (m *mockDB) UpdateSettings(map[string]interface{}) error  { return nil }
func (m *mockDB) ListStaff() ([]models.StaffEmployee, error)   { return nil, nil }
func (m *mockDB) CreateStaff(p models.CreateStaffPayload) (string, error) {
	return "", nil
}
func (m *mockDB) UpdateStaff(string, models.UpdateStaffPayload) error { return nil }
func (m *mockDB) DeleteStaff(string) error                           { return nil }
func (m *mockDB) ListInventory() ([]models.InventoryRecord, error)   { return nil, nil }
func (m *mockDB) UpsertInventory(models.InventoryRecord) error      { return nil }
func (m *mockDB) DeleteInventory(string) error                      { return nil }
func (m *mockDB) DeductInventory(string, float64) error             { return nil }
func (m *mockDB) PersistOrder(*models.MasterOrder) error            { return nil }
func (m *mockDB) ListOrders() ([]models.MasterOrder, error)         { return nil, nil }
func (m *mockDB) UpdateSubTicketStatus(_, _, _ string) error        { return nil }
func (m *mockDB) CancelOrder(string) error                          { return nil }
func (m *mockDB) StartSyncWorker(_, _ string) error                 { return nil }
func (m *mockDB) AuthenticateByPin(string, string) (string, error) {
	return "", nil
}
func (m *mockDB) AuthenticateByFingerprint(int) (string, error) { return "", nil }
func (m *mockDB) RecordTransaction(tx *models.Transaction) error {
	m.txs = append(m.txs, *tx)
	return nil
}
func (m *mockDB) GetTransactions() ([]models.Transaction, error) {
	return m.txs, nil
}
func (m *mockDB) Close() {}

func newTestApp() *fiber.App {
	return fiber.New(fiber.Config{ErrorHandler: func(c *fiber.Ctx, err error) error {
		code := fiber.StatusInternalServerError
		if e, ok := err.(*fiber.Error); ok {
			code = e.Code
		}
		return c.Status(code).JSON(fiber.Map{"error": err.Error()})
	}})
}

func TestHandler_ListTransactions_Empty(t *testing.T) {
	db := &mockDB{}
	hub := wshub.NewHub()
	h := NewHandler(db, hub)

	app := newTestApp()
	app.Get("/transactions", h.ListTransactions)

	req := httptest.NewRequest("GET", "/transactions", nil)
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 200 {
		t.Errorf("expected 200, got %d", resp.StatusCode)
	}

	var body map[string][]models.Transaction
	json.NewDecoder(resp.Body).Decode(&body)
	if len(body["transactions"]) != 0 {
		t.Errorf("expected 0 transactions, got %d", len(body["transactions"]))
	}
}

func TestHandler_CreateTransaction(t *testing.T) {
	db := &mockDB{}
	hub := wshub.NewHub()
	h := NewHandler(db, hub)

	app := newTestApp()
	app.Post("/transactions", h.CreateTransaction)

	tx := models.Transaction{
		ID:            "tx_001",
		OrderID:       "ord_001",
		Timestamp:     1700000000000,
		Subtotal:      10.00,
		Tax:           1.00,
		Total:         11.00,
		PaymentMethod: "CASH",
		OrderType:     "DINE_IN",
		Table:         "T1",
		Waiter:        "Alice",
		ServerStaffID: "emp_001",
		ServerRole:    "WAITER",
	}
	body, _ := json.Marshal(tx)
	req := httptest.NewRequest("POST", "/transactions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 201 {
		t.Errorf("expected 201, got %d", resp.StatusCode)
	}
	if len(db.txs) != 1 {
		t.Errorf("expected 1 tx in db, got %d", len(db.txs))
	}
}

func TestHandler_ListTransactions_AfterCreate(t *testing.T) {
	db := &mockDB{}
	hub := wshub.NewHub()
	h := NewHandler(db, hub)

	app := newTestApp()
	app.Post("/transactions", h.CreateTransaction)
	app.Get("/transactions", h.ListTransactions)

	// Create a tx
	tx := models.Transaction{ID: "tx_002", Total: 25.00}
	body, _ := json.Marshal(tx)
	createReq := httptest.NewRequest("POST", "/transactions", bytes.NewReader(body))
	createReq.Header.Set("Content-Type", "application/json")
	app.Test(createReq, -1)

	// List
	listReq := httptest.NewRequest("GET", "/transactions", nil)
	resp, _ := app.Test(listReq, -1)

	var result map[string][]models.Transaction
	json.NewDecoder(resp.Body).Decode(&result)
	if len(result["transactions"]) != 1 {
		t.Errorf("expected 1 transaction, got %d", len(result["transactions"]))
	}
}
