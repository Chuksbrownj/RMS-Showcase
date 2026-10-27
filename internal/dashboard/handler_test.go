package dashboard

import (
	"encoding/json"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/stretchr/testify/assert"
)

// mockDB implements database.DB for testing
type mockDashboardDB struct {
	database.DB
	orders       []models.MasterOrder
	transactions []models.Transaction
	shiftState   map[string]*models.RegisterShiftState
}

func (m *mockDashboardDB) SaveRegisterShiftState(state *models.RegisterShiftState) error {
	if m.shiftState == nil {
		m.shiftState = make(map[string]*models.RegisterShiftState)
	}
	m.shiftState[state.WorkspaceID] = state
	return nil
}

func (m *mockDashboardDB) GetRegisterShiftState(ws string) (*models.RegisterShiftState, error) {
	if m.shiftState != nil {
		if s, ok := m.shiftState[ws]; ok {
			return s, nil
		}
	}
	return &models.RegisterShiftState{
		WorkspaceID:      ws,
		Status:           "CLOSED",
		FloatSetManually: false,
		OpeningFloat:     0,
	}, nil
}

func (m *mockDashboardDB) PersistOrder(order *models.MasterOrder) error { return nil }
func (m *mockDashboardDB) PersistOrderWithDeductions(order *models.MasterOrder, deductions []database.StockDeduction) error {
	return nil
}
func (m *mockDashboardDB) GetOrder(orderID string) (*models.MasterOrder, error) {
	for _, o := range m.orders {
		if o.OrderID == orderID {
			return &o, nil
		}
	}
	return nil, database.ErrOrderNotFound
}
func (m *mockDashboardDB) ListOrders() ([]models.MasterOrder, error) { return m.orders, nil }
func (m *mockDashboardDB) ListOrdersByWorkspace(workspaceID string) ([]models.MasterOrder, error) {
	var result []models.MasterOrder
	for _, o := range m.orders {
		if string(o.WorkspaceID) == workspaceID {
			result = append(result, o)
		}
	}
	return result, nil
}
func (m *mockDashboardDB) ListOrdersScoped(scopeWorkspace string, isKitchen bool) ([]models.MasterOrder, error) {
	if scopeWorkspace == "" && !isKitchen {
		return m.orders, nil
	}
	var result []models.MasterOrder
	for _, o := range m.orders {
		if string(o.WorkspaceID) == scopeWorkspace {
			result = append(result, o)
		}
	}
	return result, nil
}
func (m *mockDashboardDB) UpdateOrderNotes(orderID, notes string) error { return nil }
func (m *mockDashboardDB) ListAuditLogs(workspaceID string, limit, offset int) ([]models.AuditLog, error) {
	var result []models.AuditLog
	logs := []models.AuditLog{
		{ID: "1", WorkspaceID: "RESTAURANT", Action: "DISCOUNT"},
		{ID: "2", WorkspaceID: "RESTAURANT", Action: "VOID"},
		{ID: "3", WorkspaceID: "BAR_GRILL", Action: "PRICE_OVERRIDE"},
	}

	for _, l := range logs {
		if workspaceID == "" || workspaceID == l.WorkspaceID {
			result = append(result, l)
		}
	}
	return result, nil
}
func (m *mockDashboardDB) CountAuditLogs(workspaceID string) (int, error) {
	return 3, nil // dummy implementation for test
}
func (m *mockDashboardDB) ListInventory() ([]models.InventoryRecord, error) { return nil, nil }
func (m *mockDashboardDB) ListInventoryByProductGroup(productGroup string) ([]models.InventoryRecord, error) {
	return nil, nil
}
func (m *mockDashboardDB) ListInventoryScoped(scopeWorkspace string, isKitchen bool) ([]models.InventoryRecord, error) {
	return nil, nil
}
func (m *mockDashboardDB) UpsertInventory(item models.InventoryRecord) error { return nil }
func (m *mockDashboardDB) DeleteInventory(id string) error                   { return nil }
func (m *mockDashboardDB) GetInventoryItem(id string) (*models.InventoryRecord, error) {
	return nil, nil
}
func (m *mockDashboardDB) DeductInventory(id string, qty float64) error               { return nil }
func (m *mockDashboardDB) DeductInventoryBatch(items []database.StockDeduction) error { return nil }
func (m *mockDashboardDB) UpdateSubTicketStatus(orderID, subTicketID, status string) error {
	return nil
}
func (m *mockDashboardDB) CancelOrder(orderID string) error                     { return nil }
func (m *mockDashboardDB) GetSettings() (map[string]interface{}, error)         { return nil, nil }
func (m *mockDashboardDB) UpdateSettings(settings map[string]interface{}) error { return nil }
func (m *mockDashboardDB) GetSettingsScoped(scopeWorkspace string) (map[string]interface{}, error) {
	return nil, nil
}
func (m *mockDashboardDB) UpdateSettingsScoped(scopeWorkspace string, settings map[string]interface{}) error {
	return nil
}
func (m *mockDashboardDB) StartSyncWorker(syncURL, syncToken string) error        { return nil }
func (m *mockDashboardDB) AuthenticateByPin(username, pin string) (string, error) { return "", nil }
func (m *mockDashboardDB) AuthenticateByFingerprint(fingerprintID int) (string, error) {
	return "", nil
}
func (m *mockDashboardDB) IsStaffOnShift(staffID string) (bool, error)           { return false, nil }
func (m *mockDashboardDB) GetActiveShift(_ string) (*models.Shift, error)        { return nil, nil }
func (m *mockDashboardDB) CreateShift(_ *models.Shift) error                     { return nil }
func (m *mockDashboardDB) CloseShift(_ string, _ time.Time, _ int, _ bool) error { return nil }
func (m *mockDashboardDB) GetOpenShifts() ([]models.Shift, error)                       { return nil, nil }
func (m *mockDashboardDB) RecordTransaction(tx *models.Transaction) error        { return nil }
func (m *mockDashboardDB) RecordTransactions(txs []models.Transaction) error     { return nil }
func (m *mockDashboardDB) GetTransactions() ([]models.Transaction, error)        { return m.transactions, nil }
func (m *mockDashboardDB) GetTransactionsByWorkspace(workspaceID string) ([]models.Transaction, error) {
	var result []models.Transaction
	for _, t := range m.transactions {
		if t.WorkspaceID == workspaceID {
			result = append(result, t)
		}
	}
	return result, nil
}
func (m *mockDashboardDB) GetTransactionsScoped(scopeWorkspace string) ([]models.Transaction, error) {
	if scopeWorkspace == "" {
		return m.transactions, nil
	}
	var result []models.Transaction
	for _, t := range m.transactions {
		if t.WorkspaceID == scopeWorkspace {
			result = append(result, t)
		}
	}
	return result, nil
}
func (m *mockDashboardDB) RefundTransaction(txID string, req models.RefundRequest) error { return nil }
func (m *mockDashboardDB) ListStaff() ([]models.StaffEmployee, error)                    { return nil, nil }
func (m *mockDashboardDB) ListStaffByWorkspace(workspaceID string) ([]models.StaffEmployee, error) {
	return nil, nil
}
func (m *mockDashboardDB) ListStaffScoped(scopeWorkspace string) ([]models.StaffEmployee, error) {
	return nil, nil
}
func (m *mockDashboardDB) CreateStaff(payload models.CreateStaffPayload) (string, error) {
	return "", nil
}
func (m *mockDashboardDB) UpdateStaff(userID string, payload models.UpdateStaffPayload) error {
	return nil
}
func (m *mockDashboardDB) DeleteStaff(userID string) error                    { return nil }
func (m *mockDashboardDB) GetStaffWorkspaceID(staffID string) (string, error) { return "", nil }
func (m *mockDashboardDB) GetOrderWorkspaceID(orderID string) (string, error) { return "", nil }
func (m *mockDashboardDB) SavePrinter(models.PrinterConfig) error             { return nil }
func (m *mockDashboardDB) GetPrinter(string) (models.PrinterConfig, error) {
	return models.PrinterConfig{}, nil
}
func (m *mockDashboardDB) GetPrintersByWorkspace(string) ([]models.PrinterConfig, error) {
	return nil, nil
}
func (m *mockDashboardDB) ListPrintersConfig() ([]models.PrinterConfig, error) { return nil, nil }
func (m *mockDashboardDB) UpdatePrinter(models.PrinterConfig) error            { return nil }
func (m *mockDashboardDB) DeletePrinter(string) error                          { return nil }
func (m *mockDashboardDB) Close()                                              {}

// newTestApp creates a test Fiber app with scope middleware
func newTestAppWithGlobalScope() *fiber.App {
	app := fiber.New(fiber.Config{
		ErrorHandler: func(c *fiber.Ctx, err error) error {
			code := fiber.StatusInternalServerError
			if e, ok := err.(*fiber.Error); ok {
				code = e.Code
			}
			return c.Status(code).JSON(fiber.Map{"error": err.Error()})
		},
	})
	// Add scope middleware with global admin scope
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("user_role", string(models.RoleAdmin))
		c.Locals("workspace_id", "")
		return c.Next()
	})
	app.Use(middleware.ScopeGuard())
	return app
}

func newTestAppWithNonAdminScope() *fiber.App {
	app := fiber.New(fiber.Config{
		ErrorHandler: func(c *fiber.Ctx, err error) error {
			code := fiber.StatusInternalServerError
			if e, ok := err.(*fiber.Error); ok {
				code = e.Code
			}
			return c.Status(code).JSON(fiber.Map{"error": err.Error()})
		},
	})
	// Add scope middleware with MANAGER role (not ADMIN)
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("user_role", string(models.RoleManager))
		c.Locals("workspace_id", "")
		return c.Next()
	})
	app.Use(middleware.ScopeGuard())
	return app
}

// Helper to create test orders
func createTestOrder(orderID, workspaceID string, total float64) models.MasterOrder {
	return models.MasterOrder{
		OrderID:     orderID,
		WorkspaceID: models.WorkspaceID(workspaceID),
		Total:       total,
		Status:      models.OrderStatusFulfilled,
	}
}

// Helper to create test transactions
func createTestTransaction(id, orderID, workspaceID string, total float64, status string) models.Transaction {
	return models.Transaction{
		ID:          id,
		OrderID:     orderID,
		WorkspaceID: workspaceID,
		Total:       total,
		Status:      status,
	}
}

func TestDashboardHandler_GetConsolidatedDashboard_Success(t *testing.T) {
	db := &mockDashboardDB{
		orders: []models.MasterOrder{
			createTestOrder("ord_res_001", "RESTAURANT", 100.00),
			createTestOrder("ord_res_002", "RESTAURANT", 150.00),
			createTestOrder("ord_bar_001", "BAR_GRILL", 75.00),
			createTestOrder("ord_bar_002", "BAR_GRILL", 125.00),
			createTestOrder("ord_bar_003", "BAR_GRILL", 50.00),
		},
		transactions: []models.Transaction{
			createTestTransaction("tx_res_001", "ord_res_001", "RESTAURANT", 100.00, ""),
			createTestTransaction("tx_res_002", "ord_res_002", "RESTAURANT", 150.00, ""),
			createTestTransaction("tx_bar_001", "ord_bar_001", "BAR_GRILL", 75.00, ""),
			createTestTransaction("tx_bar_002", "ord_bar_002", "BAR_GRILL", 125.00, ""),
			createTestTransaction("tx_bar_003", "ord_bar_003", "BAR_GRILL", 50.00, ""),
		},
	}

	handler := NewHandler(db)
	app := newTestAppWithGlobalScope()
	app.Get("/dashboard/consolidated", handler.GetConsolidatedDashboard)

	req := httptest.NewRequest("GET", "/dashboard/consolidated", nil)
	resp, _ := app.Test(req, -1)

	assert.Equal(t, fiber.StatusOK, resp.StatusCode)

	bodyBytes, _ := io.ReadAll(resp.Body)
	var result ConsolidatedDashboard
	err := json.Unmarshal(bodyBytes, &result)
	assert.NoError(t, err)

	// Verify combined totals
	assert.Equal(t, 500.00, result.Combined.TotalRevenue) // 100+150+75+125+50
	assert.Equal(t, 5, result.Combined.TotalOrders)
	assert.Equal(t, 500.00, result.Combined.TotalPayments)
	assert.Equal(t, 100.00, result.Combined.AvgOrderValue) // 500/5

	// Verify Restaurant breakdown
	assert.Equal(t, 250.00, result.Restaurant.Revenue) // 100+150
	assert.Equal(t, 2, result.Restaurant.Orders)
	assert.Equal(t, 250.00, result.Restaurant.Payments)
	assert.Equal(t, 125.00, result.Restaurant.AvgOrder) // 250/2

	// Verify Bar & Grill breakdown
	assert.Equal(t, 250.00, result.BarGrill.Revenue) // 75+125+50
	assert.Equal(t, 3, result.BarGrill.Orders)
	assert.Equal(t, 250.00, result.BarGrill.Payments)
	assert.InDelta(t, 83.33, result.BarGrill.AvgOrder, 0.1) // 250/3 ≈ 83.33
}

func TestDashboardHandler_GetConsolidatedDashboard_NoData(t *testing.T) {
	db := &mockDashboardDB{
		orders:       []models.MasterOrder{},
		transactions: []models.Transaction{},
	}

	handler := NewHandler(db)
	app := newTestAppWithGlobalScope()
	app.Get("/dashboard/consolidated", handler.GetConsolidatedDashboard)

	req := httptest.NewRequest("GET", "/dashboard/consolidated", nil)
	resp, _ := app.Test(req, -1)

	assert.Equal(t, fiber.StatusOK, resp.StatusCode)

	bodyBytes, _ := io.ReadAll(resp.Body)
	var result ConsolidatedDashboard
	err := json.Unmarshal(bodyBytes, &result)
	assert.NoError(t, err)

	// All values should be zero
	assert.Equal(t, 0.0, result.Combined.TotalRevenue)
	assert.Equal(t, 0, result.Combined.TotalOrders)
	assert.Equal(t, 0.0, result.Combined.TotalPayments)
	assert.Equal(t, 0.0, result.Combined.AvgOrderValue)
}

func TestDashboardHandler_GetConsolidatedDashboard_AccessDenied(t *testing.T) {
	db := &mockDashboardDB{
		orders:       []models.MasterOrder{},
		transactions: []models.Transaction{},
	}

	handler := NewHandler(db)
	app := newTestAppWithNonAdminScope() // MANAGER role, not ADMIN
	app.Get("/dashboard/consolidated", handler.GetConsolidatedDashboard)

	req := httptest.NewRequest("GET", "/dashboard/consolidated", nil)
	resp, _ := app.Test(req, -1)

	assert.Equal(t, fiber.StatusForbidden, resp.StatusCode)
}

func TestDashboardHandler_Aggregation_ExcludesRefundedTransactions(t *testing.T) {
	db := &mockDashboardDB{
		orders: []models.MasterOrder{
			createTestOrder("ord_res_001", "RESTAURANT", 100.00),
		},
		transactions: []models.Transaction{
			createTestTransaction("tx_res_001", "ord_res_001", "RESTAURANT", 100.00, ""),        // Not refunded
			createTestTransaction("tx_res_002", "ord_res_001", "RESTAURANT", 50.00, "REFUNDED"), // Refunded (should be excluded)
		},
	}

	handler := NewHandler(db)
	app := newTestAppWithGlobalScope()
	app.Get("/dashboard/consolidated", handler.GetConsolidatedDashboard)

	req := httptest.NewRequest("GET", "/dashboard/consolidated", nil)
	resp, _ := app.Test(req, -1)

	assert.Equal(t, fiber.StatusOK, resp.StatusCode)

	bodyBytes, _ := io.ReadAll(resp.Body)
	var result ConsolidatedDashboard
	err := json.Unmarshal(bodyBytes, &result)
	assert.NoError(t, err)

	// Only the non-refunded transaction should be counted
	assert.Equal(t, 100.00, result.Combined.TotalPayments)
	assert.Equal(t, 100.00, result.Restaurant.Payments)
}

func TestDashboardHandler_Aggregation_ExcludesUnassignedWorkspace(t *testing.T) {
	db := &mockDashboardDB{
		orders: []models.MasterOrder{
			createTestOrder("ord_res_001", "RESTAURANT", 100.00),
			createTestOrder("ord_unassigned", "", 50.00), // No workspace assigned
		},
		transactions: []models.Transaction{
			createTestTransaction("tx_res_001", "ord_res_001", "RESTAURANT", 100.00, ""),
			createTestTransaction("tx_unassigned", "ord_unassigned", "", 50.00, ""), // No workspace
		},
	}

	handler := NewHandler(db)
	app := newTestAppWithGlobalScope()
	app.Get("/dashboard/consolidated", handler.GetConsolidatedDashboard)

	req := httptest.NewRequest("GET", "/dashboard/consolidated", nil)
	resp, _ := app.Test(req, -1)

	assert.Equal(t, fiber.StatusOK, resp.StatusCode)

	bodyBytes, _ := io.ReadAll(resp.Body)
	var result ConsolidatedDashboard
	err := json.Unmarshal(bodyBytes, &result)
	assert.NoError(t, err)

	// Only assigned workspace data should be counted
	assert.Equal(t, 100.00, result.Combined.TotalRevenue)
	assert.Equal(t, 100.00, result.Combined.TotalPayments)
	assert.Equal(t, 100.00, result.Restaurant.Revenue)
	assert.Equal(t, 100.00, result.Restaurant.Payments)
}

func TestDashboardHandler_Aggregation_CombinedEqualsSumOfWorkspaces(t *testing.T) {
	db := &mockDashboardDB{
		orders: []models.MasterOrder{
			createTestOrder("ord_res_001", "RESTAURANT", 100.00),
			createTestOrder("ord_res_002", "RESTAURANT", 200.00),
			createTestOrder("ord_bar_001", "BAR_GRILL", 50.00),
		},
		transactions: []models.Transaction{
			createTestTransaction("tx_res_001", "ord_res_001", "RESTAURANT", 100.00, ""),
			createTestTransaction("tx_res_002", "ord_res_002", "RESTAURANT", 200.00, ""),
			createTestTransaction("tx_bar_001", "ord_bar_001", "BAR_GRILL", 50.00, ""),
		},
	}

	handler := NewHandler(db)
	app := newTestAppWithGlobalScope()
	app.Get("/dashboard/consolidated", handler.GetConsolidatedDashboard)

	req := httptest.NewRequest("GET", "/dashboard/consolidated", nil)
	resp, _ := app.Test(req, -1)

	assert.Equal(t, fiber.StatusOK, resp.StatusCode)

	bodyBytes, _ := io.ReadAll(resp.Body)
	var result ConsolidatedDashboard
	err := json.Unmarshal(bodyBytes, &result)
	assert.NoError(t, err)

	// Combined revenue should equal sum of workspace revenues
	assert.Equal(t, result.Restaurant.Revenue+result.BarGrill.Revenue, result.Combined.TotalRevenue)

	// Combined payments should equal sum of workspace payments
	assert.Equal(t, result.Restaurant.Payments+result.BarGrill.Payments, result.Combined.TotalPayments)
	// Combined orders should equal sum of workspace orders
	assert.Equal(t, result.Restaurant.Orders+result.BarGrill.Orders, result.Combined.TotalOrders)
}

func (m *mockDashboardDB) AuthenticateManagerByPin(pin string) (*models.StaffEmployee, error) {
	return nil, nil
}
func (m *mockDashboardDB) RecordManagerOverride(managerID, operatorID, workspaceID, action, context string) error {
	return nil
}

func (m *mockDashboardDB) AddNotification(n *models.Notification) error { return nil }
func (m *mockDashboardDB) GetUnreadNotifications(workspaceID, userID, role string) ([]models.Notification, error) {
	return nil, nil
}
func (m *mockDashboardDB) MarkNotificationRead(notificationID, userID string) error { return nil }

func (m *mockDashboardDB) ListManagerOverrides(workspaceID string, limit int, offset int) ([]models.ManagerOverride, error) {
	// Mock implementation
	var result []models.ManagerOverride

	// Create some dummy records
	overrides := []models.ManagerOverride{
		{ID: "1", WorkspaceID: "RESTAURANT", ManagerID: "m1", Action: "DISCOUNT"},
		{ID: "2", WorkspaceID: "RESTAURANT", ManagerID: "m2", Action: "VOID"},
		{ID: "3", WorkspaceID: "BAR_GRILL", ManagerID: "m1", Action: "PRICE_OVERRIDE"},
	}

	for _, o := range overrides {
		if workspaceID == "" || workspaceID == o.WorkspaceID {
			result = append(result, o)
		}
	}

	return result, nil
}

func TestDashboardHandler_GetOverrides_GlobalAdmin(t *testing.T) {
	db := &mockDashboardDB{}
	handler := NewHandler(db)
	app := newTestAppWithGlobalScope() // RoleAdmin, Workspace=""
	app.Get("/overrides", handler.GetOverrides)

	req := httptest.NewRequest("GET", "/overrides", nil)
	resp, _ := app.Test(req, -1)

	assert.Equal(t, fiber.StatusOK, resp.StatusCode)

	bodyBytes, _ := io.ReadAll(resp.Body)
	var res struct {
		Logs  []models.AuditLog `json:"logs"`
		Total int               `json:"total"`
	}
	err := json.Unmarshal(bodyBytes, &res)
	assert.NoError(t, err)

	// Admin (SuperAdmin) sees all 3 overrides
	assert.Equal(t, 3, len(res.Logs))
}

func TestDashboardHandler_GetOverrides_WorkspaceManager(t *testing.T) {
	db := &mockDashboardDB{}
	handler := NewHandler(db)

	app := fiber.New()
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("user_role", string(models.RoleManager))
		c.Locals("workspace_id", "RESTAURANT") // Only restaurant
		return c.Next()
	})
	app.Use(middleware.ScopeGuard())
	app.Get("/overrides", handler.GetOverrides)

	req := httptest.NewRequest("GET", "/overrides", nil)
	resp, _ := app.Test(req, -1)

	assert.Equal(t, fiber.StatusOK, resp.StatusCode)

	bodyBytes, _ := io.ReadAll(resp.Body)
	var res struct {
		Logs  []models.AuditLog `json:"logs"`
		Total int               `json:"total"`
	}
	err := json.Unmarshal(bodyBytes, &res)
	assert.NoError(t, err)

	// Manager of RESTAURANT sees only 2 overrides
	assert.Equal(t, 2, len(res.Logs))
	assert.Equal(t, "RESTAURANT", res.Logs[0].WorkspaceID)
}

func TestDashboardHandler_GetOverrides_Forbidden(t *testing.T) {
	db := &mockDashboardDB{}
	handler := NewHandler(db)

	app := fiber.New()
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("user_role", string(models.RoleWaiter))
		c.Locals("workspace_id", "RESTAURANT")
		return c.Next()
	})
	app.Use(middleware.ScopeGuard())
	app.Get("/overrides", handler.GetOverrides)

	req := httptest.NewRequest("GET", "/overrides", nil)
	resp, _ := app.Test(req, -1)

	assert.Equal(t, fiber.StatusForbidden, resp.StatusCode)
}

func TestDashboardHandler_ShiftFloatLifecycle(t *testing.T) {
	db := &mockDashboardDB{}
	handler := NewHandler(db)

	app := fiber.New()
	app.Get("/audit/shift/current", handler.GetCurrentShiftState)
	app.Post("/audit/shift/float", handler.SetOpeningFloat)

	// 1. Initial state should be CLOSED
	req1 := httptest.NewRequest("GET", "/audit/shift/current?workspace=RESTAURANT", nil)
	resp1, err := app.Test(req1, -1)
	assert.NoError(t, err)
	assert.Equal(t, fiber.StatusOK, resp1.StatusCode)

	var state1 models.RegisterShiftState
	b1, _ := io.ReadAll(resp1.Body)
	_ = json.Unmarshal(b1, &state1)
	assert.Equal(t, "RESTAURANT", state1.WorkspaceID)
	assert.False(t, state1.FloatSetManually)
	assert.Equal(t, 0.0, state1.OpeningFloat)

	// 2. Set Opening Float
	payload := `{"workspace_id":"RESTAURANT","opening_float":250.0,"staff_id":"emp_6786900","staff_name":"Sarah bill"}`
	req2 := httptest.NewRequest("POST", "/audit/shift/float", strings.NewReader(payload))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := app.Test(req2, -1)
	assert.NoError(t, err)
	assert.Equal(t, fiber.StatusOK, resp2.StatusCode)

	// 3. Current shift should now reflect Sarah bill's float
	req3 := httptest.NewRequest("GET", "/audit/shift/current?workspace=RESTAURANT", nil)
	resp3, err := app.Test(req3, -1)
	assert.NoError(t, err)
	assert.Equal(t, fiber.StatusOK, resp3.StatusCode)

	var state3 models.RegisterShiftState
	b3, _ := io.ReadAll(resp3.Body)
	_ = json.Unmarshal(b3, &state3)
	assert.Equal(t, "RESTAURANT", state3.WorkspaceID)
	assert.True(t, state3.FloatSetManually)
	assert.Equal(t, 250.0, state3.OpeningFloat)
	assert.Equal(t, "Sarah bill", state3.SetByName)
}
