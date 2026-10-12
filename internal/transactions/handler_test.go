package transactions

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type mockDB struct {
	database.DB
	txs        []models.Transaction
	refundReq  models.RefundRequest
	overrideCalls []string
	manager    *models.StaffEmployee
	managerErr error
}
func (m *mockDB) RecordAuditLog(userID, userName, workspace, action, details, severity string) error { return nil }
func (m *mockDB) UpdateOrderStatus(id string, status models.OrderStatus) error { return nil }
func (m *mockDB) GetSettings() (map[string]interface{}, error)                              { return nil, nil }
func (m *mockDB) UpdateSettings(map[string]interface{}) error                              { return nil }
func (m *mockDB) GetSettingsScoped(scopeWorkspace string) (map[string]interface{}, error)  { return nil, nil }
func (m *mockDB) UpdateSettingsScoped(string, map[string]interface{}) error                { return nil }
func (m *mockDB) ListStaff() ([]models.StaffEmployee, error)   { return nil, nil }
func (m *mockDB) CreateStaff(p models.CreateStaffPayload) (string, error) {
	return "", nil
}
func (m *mockDB) UpdateStaff(string, models.UpdateStaffPayload) error { return nil }
func (m *mockDB) DeleteStaff(string) error                           { return nil }
func (m *mockDB) ListInventory() ([]models.InventoryRecord, error)   { return nil, nil }
func (m *mockDB) UpsertInventory(models.InventoryRecord) error      { return nil }
func (m *mockDB) DeleteInventory(id string) error                       { return nil }
func (m *mockDB) GetInventoryItem(id string) (*models.InventoryRecord, error) { return nil, nil }
func (m *mockDB) DeductInventory(id string, qty float64) error          { return nil }
func (m *mockDB) DeductInventoryBatch([]database.StockDeduction) error { return nil }
func (m *mockDB) GetOrder(string) (*models.MasterOrder, error)      { return nil, nil }
func (m *mockDB) RefundTransaction(txID string, req models.RefundRequest) error {
	m.refundReq = req
	return nil
}
func (m *mockDB) PersistOrder(*models.MasterOrder) error            { return nil }
func (m *mockDB) PersistOrderWithDeductions(*models.MasterOrder, []database.StockDeduction) error {
	return nil
}
func (m *mockDB) ListOrders() ([]models.MasterOrder, error)         { return nil, nil }
func (m *mockDB) UpdateSubTicketStatus(_, _, _ string) error        { return nil }
func (m *mockDB) CancelOrder(string) error                          { return nil }
func (m *mockDB) StartSyncWorker(_, _ string) error                 { return nil }
func (m *mockDB) AuthenticateByPin(string, string) (string, error) {
	return "", nil
}
func (m *mockDB) AuthenticateByFingerprint(int) (string, error) { return "", nil }
func (m *mockDB) IsStaffOnShift(string) (bool, error)           { return true, nil }
func (m *mockDB) GetActiveShift(_ string) (*models.Shift, error) { return nil, nil }
func (m *mockDB) CreateShift(_ *models.Shift) error              { return nil }
func (m *mockDB) CloseShift(_ string, _ time.Time, _ int, _ bool) error         { return nil }
func (m *mockDB) GetOpenShifts() ([]models.Shift, error)                         { return nil, nil }
func (m *mockDB) RecordTransaction(tx *models.Transaction) error {
	m.txs = append(m.txs, *tx)
	return nil
}
func (m *mockDB) RecordTransactions(txs []models.Transaction) error {
	m.txs = append(m.txs, txs...)
	return nil
}
func (m *mockDB) GetTransactions() ([]models.Transaction, error) {
	return m.txs, nil
}
func (m *mockDB) UpdateOrderNotes(_, _ string) error { return nil }
func (m *mockDB) ListOrdersByWorkspace(string) ([]models.MasterOrder, error) { return nil, nil }
func (m *mockDB) ListInventoryByProductGroup(string) ([]models.InventoryRecord, error) { return nil, nil }
func (m *mockDB) GetTransactionsByWorkspace(string) ([]models.Transaction, error) { return nil, nil }
func (m *mockDB) ListStaffByWorkspace(string) ([]models.StaffEmployee, error) { return nil, nil }
func (m *mockDB) GetStaffWorkspaceID(string) (string, error) { return "", nil }
func (m *mockDB) ListOrdersScoped(string, bool) ([]models.MasterOrder, error) { return nil, nil }
func (m *mockDB) ListInventoryScoped(string, bool) ([]models.InventoryRecord, error) { return nil, nil }
func (m *mockDB) GetTransactionsScoped(_ string) ([]models.Transaction, error) { return m.txs, nil }
func (m *mockDB) ListStaffScoped(string) ([]models.StaffEmployee, error) { return nil, nil }
func (m *mockDB) GetOrderWorkspaceID(string) (string, error) { return "", nil }
func (m *mockDB) SavePrinter(models.PrinterConfig) error                          { return nil }
func (m *mockDB) GetPrinter(string) (models.PrinterConfig, error)                 { return models.PrinterConfig{}, nil }
func (m *mockDB) GetPrintersByWorkspace(string) ([]models.PrinterConfig, error)   { return nil, nil }
func (m *mockDB) ListPrintersConfig() ([]models.PrinterConfig, error)             { return nil, nil }
func (m *mockDB) UpdatePrinter(models.PrinterConfig) error                        { return nil }
func (m *mockDB) DeletePrinter(string) error                                      { return nil }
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

// newTestAppWithScope creates a test app with scope middleware pre-configured
func newTestAppWithScope() *fiber.App {
	app := fiber.New(fiber.Config{ErrorHandler: func(c *fiber.Ctx, err error) error {
		code := fiber.StatusInternalServerError
		if e, ok := err.(*fiber.Error); ok {
			code = e.Code
		}
		return c.Status(code).JSON(fiber.Map{"error": err.Error()})
	}})
	// Add scope middleware with global admin scope
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("user_role", string(models.RoleAdmin))
		c.Locals("workspace_id", "")
		return c.Next()
	})
	app.Use(middleware.ScopeGuard())
	return app
}

func TestHandler_ListTransactions_Empty(t *testing.T) {
	db := &mockDB{}
	hub := wshub.NewHub()
	h := NewHandler(db, hub)

	app := newTestAppWithScope()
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

	app := newTestAppWithScope()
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

	app := newTestAppWithScope()
	app.Post("/transactions", h.CreateTransaction)
	app.Get("/transactions", h.ListTransactions)

	// Create a tx
	tx := models.Transaction{ID: "tx_002", OrderID: "A3F9X2", Total: 25.00}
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

func payerTx(id, orderID, label string, amount float64) models.Transaction {
	return models.Transaction{
		ID:              id,
		OrderID:         orderID,
		Timestamp:       1700000000000,
		Subtotal:        amount / 1.085,
		Tax:             amount - amount/1.085,
		GrossAllocation: amount,
		NetAmount:       amount,
		Total:           amount,
		PaymentMethod:   "CASH",
		OrderType:       "DINE_IN",
		Table:           "T1",
		Waiter:          "Alice",
		ServerStaffID:   "emp_001",
		ServerRole:      "WAITER",
		PayerLabel:      label,
	}
}

func TestHandler_CreateBatchTransaction_Split(t *testing.T) {
	db := &mockDB{}
	hub := wshub.NewHub()
	h := NewHandler(db, hub)

	app := newTestAppWithScope()
	app.Post("/transactions", h.CreateTransaction)

	payload := map[string]interface{}{
		"expected_total": 108.50,
		"transactions": []models.Transaction{
			payerTx("pay_1", "ord_split", "Payer 1", 50.00),
			payerTx("pay_2", "ord_split", "Payer 2", 50.00),
			payerTx("pay_3", "ord_split", "Payer 3", 8.50),
		},
	}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest("POST", "/transactions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 201 {
		t.Errorf("expected 201, got %d", resp.StatusCode)
	}
	if len(db.txs) != 3 {
		t.Fatalf("expected 3 tx rows stored, got %d", len(db.txs))
	}
	for i, tx := range db.txs {
		if tx.OrderID != "ord_split" {
			t.Errorf("row %d: expected order_id ord_split, got %s", i, tx.OrderID)
		}
		// IDs must stay decoupled from the order id (unique per payer).
		if tx.ID == tx.OrderID {
			t.Errorf("row %d: transaction id must not equal order id", i)
		}
	}
	var bodyOut struct {
		Transactions []models.Transaction `json:"transactions"`
	}
	json.NewDecoder(resp.Body).Decode(&bodyOut)
	if len(bodyOut.Transactions) != 3 {
		t.Errorf("expected 3 transactions in response, got %d", len(bodyOut.Transactions))
	}
}

func TestHandler_CreateBatchTransaction_TotalMismatch(t *testing.T) {
	db := &mockDB{}
	hub := wshub.NewHub()
	h := NewHandler(db, hub)

	app := newTestAppWithScope()
	app.Post("/transactions", h.CreateTransaction)

	payload := map[string]interface{}{
		"expected_total": 100.00, // rows below sum to 108.50
		"transactions": []models.Transaction{
			payerTx("pay_1", "ord_x", "Payer 1", 50.00),
			payerTx("pay_2", "ord_x", "Payer 2", 58.50),
		},
	}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest("POST", "/transactions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 400 {
		t.Errorf("expected 400 on total mismatch, got %d", resp.StatusCode)
	}
	if len(db.txs) != 0 {
		t.Errorf("expected nothing stored on mismatch, got %d rows", len(db.txs))
	}
}

func TestHandler_CreateBatchTransaction_Validation(t *testing.T) {
	cases := []struct {
		name string
		txs  []models.Transaction
	}{
		{
			name: "missing order id",
			txs:  []models.Transaction{payerTx("p1", "", "Payer 1", 10.00)},
		},
		{
			name: "non-positive gross allocation",
			txs:  []models.Transaction{payerTx("p1", "ord_v", "Payer 1", 0.00)},
		},
		{
			name: "missing payer label on split",
			txs: []models.Transaction{
				payerTx("p1", "ord_v", "Payer 1", 10.00),
				payerTx("p2", "ord_v", "", 10.00),
			},
		},
		{
			name: "negative discount",
			txs: func() []models.Transaction {
				t := payerTx("p1", "ord_v", "Payer 1", 10.00)
				t.DiscountAmount = -5.00
				return []models.Transaction{t}
			}(),
		},
		{
			name: "discount exceeds gross",
			txs: func() []models.Transaction {
				t := payerTx("p1", "ord_v", "Payer 1", 10.00)
				t.DiscountAmount = 15.00
				return []models.Transaction{t}
			}(),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := &mockDB{}
			hub := wshub.NewHub()
			h := NewHandler(db, hub)

		app := newTestAppWithScope()
		app.Post("/transactions", h.CreateTransaction)

		payload := map[string]interface{}{"transactions": tc.txs}
			body, _ := json.Marshal(payload)
			req := httptest.NewRequest("POST", "/transactions", bytes.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			resp, _ := app.Test(req, -1)

			if resp.StatusCode != 400 {
				t.Errorf("expected 400 for %q, got %d", tc.name, resp.StatusCode)
			}
			if len(db.txs) != 0 {
				t.Errorf("expected no rows stored for %q, got %d", tc.name, len(db.txs))
			}
		})
	}
}

func TestHandler_CreateTransaction_KeepsClientID(t *testing.T) {
	db := &mockDB{}
	hub := wshub.NewHub()
	h := NewHandler(db, hub)

	app := newTestAppWithScope()
	app.Post("/transactions", h.CreateTransaction)

	// A client-supplied id must be preserved, not overwritten with the order id.
	tx := payerTx("client_pay_id", "ord_legacy", "Payer 1", 25.00)
	body, _ := json.Marshal(tx)
	req := httptest.NewRequest("POST", "/transactions", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 201 {
		t.Errorf("expected 201, got %d", resp.StatusCode)
	}
	if len(db.txs) != 1 || db.txs[0].ID != "client_pay_id" {
		t.Errorf("expected stored id client_pay_id, got %+v", db.txs)
	}

	var created models.Transaction
	json.NewDecoder(resp.Body).Decode(&created)
	if created.ID != "client_pay_id" || created.OrderID != "ord_legacy" {
		t.Errorf("response should echo decoupled id/order, got id=%q order=%q", created.ID, created.OrderID)
	}
}

func (m *mockDB) AuthenticateManagerByPin(pin string) (*models.StaffEmployee, error) {
	if m.managerErr != nil {
		return nil, m.managerErr
	}
	if m.manager != nil {
		return m.manager, nil
	}
	return nil, errors.New("manager auth failed")
}
func (m *mockDB) RecordManagerOverride(managerID, operatorID, workspaceID, action, context string) error {
	m.overrideCalls = append(m.overrideCalls, strings.Join([]string{managerID, operatorID, workspaceID, action}, "|"))
	return nil
}

// refundApp builds a scope-guarded app that routes the refund endpoint with a
// given operator role/user/workspace so authorization can be exercised in isolation.
func refundApp(db database.DB, role models.Role, userID, wsID string) *fiber.App {
	app := fiber.New(fiber.Config{ErrorHandler: func(c *fiber.Ctx, err error) error {
		code := fiber.StatusInternalServerError
		if e, ok := err.(*fiber.Error); ok {
			code = e.Code
		}
		return c.Status(code).JSON(fiber.Map{"error": err.Error()})
	}})
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("user_role", string(role))
		c.Locals("user_id", userID)
		c.Locals("workspace_id", wsID)
		return c.Next()
	})
	app.Use(middleware.ScopeGuard())
	h := NewHandler(db, wshub.NewHub())
	app.Post("/transactions/:id/refund", h.RefundTransaction)
	return app
}

func TestHandler_RefundAuthorization(t *testing.T) {
	postRefund := func(app *fiber.App, body []byte) *http.Response {
		req := httptest.NewRequest("POST", "/transactions/tx_1/refund", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		resp, _ := app.Test(req, -1)
		return resp
	}

	t.Run("admin self-authorizes without a pin", func(t *testing.T) {
		db := &mockDB{}
		app := refundApp(db, models.RoleAdmin, "emp_adm", "")
		body, _ := json.Marshal(models.RefundRequest{RefundedItems: []int{0}})
		resp := postRefund(app, body)
		if resp.StatusCode != 200 {
			t.Fatalf("expected 200, got %d", resp.StatusCode)
		}
		if len(db.overrideCalls) != 0 {
			t.Errorf("admin session should need no override, recorded %v", db.overrideCalls)
		}
	})

	t.Run("manager self-authorizes without a pin", func(t *testing.T) {
		db := &mockDB{}
		app := refundApp(db, models.RoleManager, "emp_mgr", "")
		body, _ := json.Marshal(models.RefundRequest{RefundedItems: []int{0}})
		resp := postRefund(app, body)
		if resp.StatusCode != 200 {
			t.Fatalf("expected 200, got %d", resp.StatusCode)
		}
	})

	t.Run("waiter refund without a manager pin is rejected", func(t *testing.T) {
		db := &mockDB{}
		app := refundApp(db, models.RoleWaiter, "emp_wait", "")
		body, _ := json.Marshal(models.RefundRequest{RefundedItems: []int{0}})
		resp := postRefund(app, body)
		if resp.StatusCode != 403 {
			t.Fatalf("expected 403, got %d", resp.StatusCode)
		}
		if len(db.overrideCalls) != 0 {
			t.Errorf("rejected refund must not record an override, got %v", db.overrideCalls)
		}
	})

	t.Run("waiter refund with an invalid manager pin is rejected", func(t *testing.T) {
		db := &mockDB{managerErr: errors.New("manager auth failed")}
		app := refundApp(db, models.RoleWaiter, "emp_wait", "")
		body, _ := json.Marshal(models.RefundRequest{RefundedItems: []int{0}, ManagerPin: "0000"})
		resp := postRefund(app, body)
		if resp.StatusCode != 403 {
			t.Fatalf("expected 403, got %d", resp.StatusCode)
		}
		if len(db.overrideCalls) != 0 {
			t.Errorf("rejected refund must not record an override, got %v", db.overrideCalls)
		}
	})

	t.Run("waiter refund with a valid manager pin records override and uses verified name", func(t *testing.T) {
		db := &mockDB{manager: &models.StaffEmployee{ID: "emp_003", Name: "Sam Okafor", Role: string(models.RoleManager)}}
		app := refundApp(db, models.RoleWaiter, "emp_wait", "")
		body, _ := json.Marshal(models.RefundRequest{RefundedItems: []int{0}, ManagerName: "spoofed", ManagerPin: "9999"})
		resp := postRefund(app, body)
		if resp.StatusCode != 200 {
			t.Fatalf("expected 200, got %d", resp.StatusCode)
		}
		if len(db.overrideCalls) != 1 || db.overrideCalls[0] != "emp_003|emp_wait||REFUND" {
			t.Errorf("expected override emp_003|emp_wait||REFUND, got %v", db.overrideCalls)
		}
		if db.refundReq.ManagerName != "Sam Okafor" {
			t.Errorf("expected verified manager name Sam Okafor in refund, got %q", db.refundReq.ManagerName)
		}
	})
}


func (m *mockDB) AddNotification(n *models.Notification) error { return nil }
func (m *mockDB) GetUnreadNotifications(workspaceID, userID, role string) ([]models.Notification, error) { return nil, nil }
func (m *mockDB) MarkNotificationRead(notificationID, userID string) error { return nil }


