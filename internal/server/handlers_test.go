package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"testing"
	"time"
	"os"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/biometrics"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

// mockDB implements database.DB for handler testing.
type mockDB struct {
	database.DB
	settings map[string]interface{}
	staff    []models.StaffEmployee
	inventory []models.InventoryRecord
}

func newMockDB() *mockDB {
	return &mockDB{
		settings: map[string]interface{}{
			"currency_code":   "NGN",
			"currency_symbol": "₦",
			"business_name":   "Test Business",
		},
		staff: []models.StaffEmployee{
			{ID: "emp_001", Name: "Alice", Role: "WAITER", Status: "active"},
			{ID: "emp_002", Name: "Bob", Role: "CHEF", Status: "active"},
		},
		inventory: []models.InventoryRecord{
			{ItemID: "item_001", Name: "Beer", Quantity: 100, SellingPriceCents: 650},
			{ItemID: "item_002", Name: "Burger", Quantity: 50, SellingPriceCents: 1850},
		},
	}
}

func (m *mockDB) GetSettings() (map[string]interface{}, error) {
	return m.settings, nil
}
func (m *mockDB) UpdateSettings(s map[string]interface{}) error {
	for k, v := range s {
		m.settings[k] = v
	}
	return nil
}
func (m *mockDB) GetSettingsScoped(scopeWorkspace string) (map[string]interface{}, error) {
	// For tests: return the same settings regardless of workspace scope
	return m.settings, nil
}
func (m *mockDB) UpdateSettingsScoped(scopeWorkspace string, s map[string]interface{}) error {
	for k, v := range s {
		m.settings[k] = v
	}
	return nil
}
func (m *mockDB) ListStaff() ([]models.StaffEmployee, error) {
	return m.staff, nil
}
func (m *mockDB) CreateStaff(p models.CreateStaffPayload) (string, error) {
	id := "emp_new"
	m.staff = append(m.staff, models.StaffEmployee{ID: id, Name: p.Name, Role: p.Role, Status: "active"})
	return id, nil
}
func (m *mockDB) UpdateStaff(uid string, p models.UpdateStaffPayload) error {
	for i := range m.staff {
		if m.staff[i].ID == uid {
			if p.Name != "" {
				m.staff[i].Name = p.Name
			}
			return nil
		}
	}
	return nil
}
func (m *mockDB) DeleteStaff(uid string) error {
	for i := range m.staff {
		if m.staff[i].ID == uid {
			m.staff = append(m.staff[:i], m.staff[i+1:]...)
			return nil
		}
	}
	return nil
}
func (m *mockDB) ListInventory() ([]models.InventoryRecord, error) {
	return m.inventory, nil
}
func (m *mockDB) UpsertInventory(item models.InventoryRecord) error {
	for i := range m.inventory {
		if m.inventory[i].ItemID == item.ItemID {
			m.inventory[i] = item
			return nil
		}
	}
	m.inventory = append(m.inventory, item)
	return nil
}
func (m *mockDB) DeleteInventory(id string) error {
	for i := range m.inventory {
		if m.inventory[i].ItemID == id {
			m.inventory = append(m.inventory[:i], m.inventory[i+1:]...)
			return nil
		}
	}
	return nil
}
func (m *mockDB) DeductInventory(id string, qty float64) error { return nil }
func (m *mockDB) DeductInventoryBatch([]database.StockDeduction) error { return nil }
func (m *mockDB) GetOrder(orderID string) (*models.MasterOrder, error) { return nil, nil }
func (m *mockDB) RefundTransaction(string, models.RefundRequest) error   { return nil }
func (m *mockDB) PersistOrder(o *models.MasterOrder) error    { return nil }
func (m *mockDB) PersistOrderWithDeductions(*models.MasterOrder, []database.StockDeduction) error {
	return nil
}
func (m *mockDB) ListOrders() ([]models.MasterOrder, error)    { return nil, nil }
func (m *mockDB) UpdateSubTicketStatus(_, _, _ string) error   { return nil }
func (m *mockDB) CancelOrder(_ string) error                   { return nil }
func (m *mockDB) StartSyncWorker(_, _ string) error            { return nil }
func (m *mockDB) AuthenticateByPin(user, pin string) (string, error) {
	return "emp_001:WAITER", nil
}
func (m *mockDB) AuthenticateByFingerprint(id int) (string, error) {
	return "emp_001:WAITER", nil
}
func (m *mockDB) AuthenticateManagerByPin(pin string) (*models.StaffEmployee, error) {
	if pin == "1234" {
		return &models.StaffEmployee{ID: "mgr_rest", Name: "Rest Mgr", Role: "MANAGER", WorkspaceID: "RESTAURANT"}, nil
	}
	if pin == "4321" {
		return &models.StaffEmployee{ID: "mgr_bar", Name: "Bar Mgr", Role: "MANAGER", WorkspaceID: "BAR_GRILL"}, nil
	}
	if pin == "0000" {
		return &models.StaffEmployee{ID: "mgr_super", Name: "Super Mgr", Role: "SUPERADMIN", WorkspaceID: ""}, nil
	}
	return nil, errors.New("manager auth failed")
}
func (m *mockDB) RecordManagerOverride(managerID, operatorID, workspaceID, action, context string) error { return nil }
func (m *mockDB) IsStaffOnShift(staffID string) (bool, error) {
	return true, nil
}
func (m *mockDB) GetActiveShift(_ string) (*models.Shift, error)   { return nil, nil }
func (m *mockDB) CreateShift(_ *models.Shift) error                { return nil }
func (m *mockDB) CloseShift(_ string, _ time.Time, _ int, _ bool) error            { return nil }
func (m *mockDB) GetOpenShifts() ([]models.Shift, error)                         { return nil, nil }
func (m *mockDB) RecordTransaction(tx *models.Transaction) error { return nil }
func (m *mockDB) RecordTransactions(txs []models.Transaction) error {
	return nil
}
func (m *mockDB) GetTransactions() ([]models.Transaction, error) { return nil, nil }
func (m *mockDB) UpdateOrderNotes(_, _ string) error             { return nil }
func (m *mockDB) ListOrdersByWorkspace(_ string) ([]models.MasterOrder, error) { return nil, nil }
func (m *mockDB) ListInventoryByProductGroup(_ string) ([]models.InventoryRecord, error) { return nil, nil }
func (m *mockDB) GetTransactionsByWorkspace(_ string) ([]models.Transaction, error) { return nil, nil }
func (m *mockDB) ListStaffByWorkspace(_ string) ([]models.StaffEmployee, error) { return nil, nil }
func (m *mockDB) GetStaffWorkspaceID(_ string) (string, error)                  { return "", nil }
func (m *mockDB) ListOrdersScoped(_ string, _ bool) ([]models.MasterOrder, error) { return nil, nil }
func (m *mockDB) ListInventoryScoped(_ string, _ bool) ([]models.InventoryRecord, error) { return m.inventory, nil }
func (m *mockDB) GetInventoryItem(id string) (*models.InventoryRecord, error) { return nil, nil }
func (m *mockDB) GetTransactionsScoped(_ string) ([]models.Transaction, error) { return nil, nil }
func (m *mockDB) ListStaffScoped(_ string) ([]models.StaffEmployee, error) { return m.staff, nil }
func (m *mockDB) GetOrderWorkspaceID(_ string) (string, error)               { return "", nil }
func (m *mockDB) SavePrinter(_ models.PrinterConfig) error                   { return nil }
func (m *mockDB) GetPrinter(_ string) (models.PrinterConfig, error)          { return models.PrinterConfig{}, nil }
func (m *mockDB) GetPrintersByWorkspace(_ string) ([]models.PrinterConfig, error) { return nil, nil }
func (m *mockDB) ListPrintersConfig() ([]models.PrinterConfig, error)        { return nil, nil }
func (m *mockDB) UpdatePrinter(_ models.PrinterConfig) error                 { return nil }
func (m *mockDB) DeletePrinter(_ string) error                               { return nil }
func (m *mockDB) ListManagerOverrides(_ string, _ int, _ int) ([]models.ManagerOverride, error) { return nil, nil }
func (m *mockDB) Close()                                         {}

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

// --- Settings Tests ---

func TestSettingsHandler_GetSettings(t *testing.T) {
	db := newMockDB()
	hub := wshub.NewHub()
	h := NewSettingsHandler(db, hub)

	app := newTestApp()
	app.Get("/settings", h.GetSettings)

	req := httptest.NewRequest("GET", "/settings", nil)
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 200 {
		t.Errorf("expected 200, got %d", resp.StatusCode)
	}

	var body map[string]interface{}
	json.NewDecoder(resp.Body).Decode(&body)
	if body["business_name"] != "Test Business" {
		t.Errorf("expected 'Test Business', got %v", body["business_name"])
	}
}

func TestSettingsHandler_UpdateSettings(t *testing.T) {
	db := newMockDB()
	hub := wshub.NewHub()
	h := NewSettingsHandler(db, hub)

	app := newTestApp()
	app.Put("/settings", h.UpdateSettings)

	body, _ := json.Marshal(map[string]interface{}{"tax_rate": "10"})
	req := httptest.NewRequest("PUT", "/settings", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 200 {
		t.Errorf("expected 200, got %d", resp.StatusCode)
	}
	if db.settings["tax_rate"] != "10" {
		t.Errorf("tax_rate not updated")
	}
}

// --- Inventory Tests ---

func TestInventoryHandler_List(t *testing.T) {
	db := newMockDB()
	hub := wshub.NewHub()
	h := NewInventoryHandler(db, hub)

	app := newTestAppWithScope()
	app.Get("/inventory", h.List)

	req := httptest.NewRequest("GET", "/inventory", nil)
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 200 {
		t.Errorf("expected 200, got %d", resp.StatusCode)
	}

	var body map[string][]models.InventoryRecord
	json.NewDecoder(resp.Body).Decode(&body)
	if len(body["items"]) != 2 {
		t.Errorf("expected 2 items, got %d", len(body["items"]))
	}
}

func TestInventoryHandler_Upsert(t *testing.T) {
	db := newMockDB()
	hub := wshub.NewHub()
	h := NewInventoryHandler(db, hub)

	app := newTestApp()
	app.Put("/inventory/:itemID", h.Upsert)

	item := models.InventoryRecord{ItemID: "item_001", Name: "Updated Beer", Quantity: 200}
	body, _ := json.Marshal(item)
	req := httptest.NewRequest("PUT", "/inventory/item_001", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 200 {
		t.Errorf("expected 200, got %d", resp.StatusCode)
	}
}

func TestInventoryHandler_Delete(t *testing.T) {
	db := newMockDB()
	hub := wshub.NewHub()
	h := NewInventoryHandler(db, hub)

	app := newTestApp()
	app.Delete("/inventory/:itemID", h.Delete)

	req := httptest.NewRequest("DELETE", "/inventory/item_001", nil)
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 204 {
		t.Errorf("expected 204, got %d", resp.StatusCode)
	}
	if len(db.inventory) != 1 {
		t.Errorf("expected 1 item remaining, got %d", len(db.inventory))
	}
}

// --- Staff Tests ---

func TestStaffHandler_List(t *testing.T) {
	db := newMockDB()
	hub := wshub.NewHub()
	h := NewStaffHandler(db, hub)

	app := newTestAppWithScope()
	app.Get("/staff", h.List)

	req := httptest.NewRequest("GET", "/staff", nil)
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 200 {
		t.Errorf("expected 200, got %d", resp.StatusCode)
	}
}

// TestStaffHandler_List_RedactsPinsForLineStaff verifies the plaintext-PIN leak
// is closed: a non-management caller (WAITER) must not receive any co-worker's
// PIN, but keeps their own PIN so the client-side clock-in flow still works.
func TestStaffHandler_List_RedactsPinsForLineStaff(t *testing.T) {
	db := newMockDB()
	db.staff = []models.StaffEmployee{
		{ID: "emp_001", Name: "Alice", Role: "WAITER", Status: "active", Pin: "1111"},
		{ID: "emp_002", Name: "Bob", Role: "CHEF", Status: "active", Pin: "2222"},
		{ID: "emp_003", Name: "Mgr", Role: "MANAGER", Status: "active", Pin: "3333"},
	}
	hub := wshub.NewHub()
	h := NewStaffHandler(db, hub)

	app := fiber.New(fiber.Config{ErrorHandler: func(c *fiber.Ctx, err error) error {
		code := fiber.StatusInternalServerError
		if e, ok := err.(*fiber.Error); ok {
			code = e.Code
		}
		return c.Status(code).JSON(fiber.Map{"error": err.Error()})
	}})
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("user_role", string(models.RoleWaiter))
		c.Locals("user_id", "emp_001")
		c.Locals("workspace_id", "restaurant")
		return c.Next()
	})
	app.Use(middleware.ScopeGuard())
	app.Get("/staff", h.List)

	req := httptest.NewRequest("GET", "/staff", nil)
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("execute request: %v", err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}

	var body map[string][]models.StaffEmployee
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	staff := body["staff"]
	if len(staff) != 1 {
		t.Fatalf("expected 1 staff row (only caller), got %d", len(staff))
	}

	if staff[0].ID != "emp_001" {
		t.Errorf("expected emp_001, got %q", staff[0].ID)
	}
	if staff[0].Pin != "1111" {
		t.Errorf("caller should keep their own PIN, got %q", staff[0].Pin)
	}
}

// TestStaffHandler_List_KeepsPinsForManagement verifies Admin/Manager callers
// still receive every PIN (staff administration UI depends on it).
func TestStaffHandler_List_KeepsPinsForManagement(t *testing.T) {
	db := newMockDB()
	db.staff = []models.StaffEmployee{
		{ID: "emp_001", Name: "Alice", Role: "WAITER", Status: "active", Pin: "1111"},
		{ID: "emp_002", Name: "Bob", Role: "CHEF", Status: "active", Pin: "2222"},
	}
	hub := wshub.NewHub()
	h := NewStaffHandler(db, hub)

	app := newTestAppWithScope() // RoleAdmin, no user_id local
	app.Get("/staff", h.List)

	req := httptest.NewRequest("GET", "/staff", nil)
	resp, _ := app.Test(req, -1)
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}

	var body map[string][]models.StaffEmployee
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	pinsByID := map[string]string{}
	for _, s := range body["staff"] {
		pinsByID[s.ID] = s.Pin
	}
	if pinsByID["emp_001"] != "1111" || pinsByID["emp_002"] != "2222" {
		t.Errorf("management should see all PINs, got %v", pinsByID)
	}
}

func TestStaffHandler_Create(t *testing.T) {
	db := newMockDB()
	hub := wshub.NewHub()
	h := NewStaffHandler(db, hub)

	app := newTestApp()
	app.Post("/staff", h.Create)

	payload := models.CreateStaffPayload{Name: "Charlie", Pin: "1234", Role: "WAITER"}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest("POST", "/staff", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 201 {
		t.Errorf("expected 201, got %d", resp.StatusCode)
	}
}

func TestStaffHandler_Create_MissingFields(t *testing.T) {
	db := newMockDB()
	hub := wshub.NewHub()
	h := NewStaffHandler(db, hub)

	app := newTestApp()
	app.Post("/staff", h.Create)

	// Missing name and pin
	payload := models.CreateStaffPayload{Role: "WAITER"}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest("POST", "/staff", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 400 {
		t.Errorf("expected 400, got %d", resp.StatusCode)
	}
}

func TestStaffHandler_Delete(t *testing.T) {
	db := newMockDB()
	hub := wshub.NewHub()
	h := NewStaffHandler(db, hub)

	app := newTestApp()
	app.Delete("/staff/:userID", h.Delete)

	req := httptest.NewRequest("DELETE", "/staff/emp_001", nil)
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 204 {
		t.Errorf("expected 204, got %d", resp.StatusCode)
	}
}

func TestVerifyPinHandler(t *testing.T) {
	db := newMockDB()
	app := fiber.New()
	cwd, _ := os.Getwd()
	bioSvc := biometrics.NewService(db, cwd)
	authHandler := NewAuthHandler(db, bioSvc, nil)
	
	// Create a dummy scope middleware for tests
	app.Post("/api/v1/auth/override", func(c *fiber.Ctx) error {
		ws := c.Get("X-Mock-Workspace")
		c.Locals("user_scope", &middleware.UserScope{
			UserID:         "op_123",
			Role:           models.RoleWaiter,
			WorkspaceScope: ws,
		})
		return c.Next()
	}, authHandler.VerifyPin)

	tests := []struct {
		name           string
		workspace      string
		pin            string
		expectedStatus int
	}{
		{
			name:           "Valid Restaurant Manager in Restaurant",
			workspace:      "RESTAURANT",
			pin:            "1234",
			expectedStatus: fiber.StatusOK,
		},
		{
			name:           "Invalid PIN",
			workspace:      "RESTAURANT",
			pin:            "9999",
			expectedStatus: fiber.StatusUnauthorized,
		},
		{
			name:           "Restaurant Manager in Bar Grill (Cross-workspace Denied)",
			workspace:      "BAR_GRILL",
			pin:            "1234",
			expectedStatus: fiber.StatusForbidden,
		},
		{
			name:           "Superadmin anywhere",
			workspace:      "BAR_GRILL",
			pin:            "0000",
			expectedStatus: fiber.StatusOK,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			payload := map[string]string{
				"pin":     tc.pin,
				"action":  "VOID",
				"context": "Testing",
			}
			body, _ := json.Marshal(payload)
			req := httptest.NewRequest("POST", "/api/v1/auth/override", bytes.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("X-Mock-Workspace", tc.workspace)

			resp, _ := app.Test(req, -1)
			if resp.StatusCode != tc.expectedStatus {
				t.Errorf("expected %d, got %d", tc.expectedStatus, resp.StatusCode)
			}
		})
	}
}


func (m *mockDB) AddNotification(n *models.Notification) error { return nil }
func (m *mockDB) GetUnreadNotifications(workspaceID, userID, role string) ([]models.Notification, error) { return nil, nil }
func (m *mockDB) MarkNotificationRead(notificationID, userID string) error { return nil }
func (m *mockDB) RecordAuditLog(userID, userName, workspaceID, action, details, severity string) error { return nil }
