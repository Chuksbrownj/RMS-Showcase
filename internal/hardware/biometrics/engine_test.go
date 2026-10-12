package biometrics

import (
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

// stubDB is a minimal database.DB for engine construction tests.
type stubDB struct {
	database.DB
}

func (s *stubDB) GetSettings() (map[string]interface{}, error)                             { return nil, nil }
func (s *stubDB) UpdateSettings(map[string]interface{}) error                             { return nil }
func (s *stubDB) GetSettingsScoped(string) (map[string]interface{}, error)                { return nil, nil }
func (s *stubDB) UpdateSettingsScoped(string, map[string]interface{}) error               { return nil }
func (s *stubDB) ListStaff() ([]models.StaffEmployee, error)               { return nil, nil }
func (s *stubDB) CreateStaff(models.CreateStaffPayload) (string, error)   { return "", nil }
func (s *stubDB) UpdateStaff(string, models.UpdateStaffPayload) error     { return nil }
func (s *stubDB) DeleteStaff(string) error                                { return nil }
func (s *stubDB) ListInventory() ([]models.InventoryRecord, error)         { return nil, nil }
func (s *stubDB) UpsertInventory(models.InventoryRecord) error            { return nil }
func (s *stubDB) DeleteInventory(string) error                            { return nil }
func (s *stubDB) GetInventoryItem(id string) (*models.InventoryRecord, error) { return nil, nil }
func (s *stubDB) DeductInventory(string, float64) error                   { return nil }
func (s *stubDB) DeductInventoryBatch([]database.StockDeduction) error    { return nil }
func (s *stubDB) GetOrder(string) (*models.MasterOrder, error)            { return nil, nil }
func (s *stubDB) RefundTransaction(string, models.RefundRequest) error    { return nil }
func (s *stubDB) PersistOrder(*models.MasterOrder) error                  { return nil }
func (s *stubDB) PersistOrderWithDeductions(*models.MasterOrder, []database.StockDeduction) error {
	return nil
}
func (s *stubDB) ListOrders() ([]models.MasterOrder, error)               { return nil, nil }
func (s *stubDB) UpdateSubTicketStatus(_, _, _ string) error              { return nil }
func (s *stubDB) CancelOrder(string) error                                { return nil }
func (s *stubDB) StartSyncWorker(_, _ string) error                       { return nil }
func (s *stubDB) AuthenticateByPin(string, string) (string, error)        { return "", nil }
func (s *stubDB) AuthenticateByFingerprint(int) (string, error)           { return "", nil }
func (s *stubDB) IsStaffOnShift(string) (bool, error)                     { return true, nil }
func (s *stubDB) GetActiveShift(_ string) (*models.Shift, error)          { return nil, nil }
func (s *stubDB) CreateShift(_ *models.Shift) error                       { return nil }
func (s *stubDB) CloseShift(_ string, _ time.Time, _ int, _ bool) error                  { return nil }
func (s *stubDB) GetOpenShifts() ([]models.Shift, error)                                  { return nil, nil }
func (s *stubDB) RecordTransaction(*models.Transaction) error             { return nil }
func (s *stubDB) RecordTransactions([]models.Transaction) error           { return nil }
func (s *stubDB) GetTransactions() ([]models.Transaction, error)          { return nil, nil }
func (s *stubDB) UpdateOrderNotes(_, _ string) error                      { return nil }
func (s *stubDB) ListOrdersByWorkspace(string) ([]models.MasterOrder, error) { return nil, nil }
func (s *stubDB) ListInventoryByProductGroup(string) ([]models.InventoryRecord, error) { return nil, nil }
func (s *stubDB) GetTransactionsByWorkspace(string) ([]models.Transaction, error) { return nil, nil }
func (s *stubDB) ListStaffByWorkspace(string) ([]models.StaffEmployee, error) { return nil, nil }
func (s *stubDB) GetStaffWorkspaceID(string) (string, error)                 { return "", nil }
func (s *stubDB) ListOrdersScoped(string, bool) ([]models.MasterOrder, error) { return nil, nil }
func (s *stubDB) ListInventoryScoped(string, bool) ([]models.InventoryRecord, error) { return nil, nil }
func (s *stubDB) GetTransactionsScoped(string) ([]models.Transaction, error) { return nil, nil }
func (s *stubDB) ListStaffScoped(string) ([]models.StaffEmployee, error) { return nil, nil }
func (s *stubDB) GetOrderWorkspaceID(string) (string, error)               { return "", nil }
func (s *stubDB) SavePrinter(models.PrinterConfig) error                       { return nil }
func (s *stubDB) GetPrinter(string) (models.PrinterConfig, error)              { return models.PrinterConfig{}, nil }
func (s *stubDB) GetPrintersByWorkspace(string) ([]models.PrinterConfig, error) { return nil, nil }
func (s *stubDB) ListPrintersConfig() ([]models.PrinterConfig, error)           { return nil, nil }
func (s *stubDB) UpdatePrinter(models.PrinterConfig) error                      { return nil }
func (s *stubDB) DeletePrinter(string) error                                    { return nil }
func (s *stubDB) Close()                                                  {}

func TestNewEngine(t *testing.T) {
	hub := wshub.NewHub()
	var db stubDB

	engine := NewEngine("COM3", 57600, &db, hub)
	if engine == nil {
		t.Fatal("NewEngine returned nil")
	}
	if engine.portName != "COM3" {
		t.Errorf("portName: got %q", engine.portName)
	}
	if engine.baudRate != 57600 {
		t.Errorf("baudRate: got %d", engine.baudRate)
	}
	if engine.state != StateBooting {
		t.Errorf("initial state: got %q, want Booting", engine.state)
	}
}

func TestSystemStateConstants(t *testing.T) {
	states := []SystemState{
		StateBooting, StateAwaitingFingerPlacement,
		StateProcessingTemplate, StateAccessGranted, StateAccessDenied,
	}
	expected := []string{
		"Booting", "AwaitingFingerPlacement",
		"ProcessingTemplate", "AccessGranted", "AccessDenied",
	}
	for i, s := range states {
		if string(s) != expected[i] {
			t.Errorf("state %d: got %q, want %q", i, s, expected[i])
		}
	}
}

func (m *stubDB) AuthenticateManagerByPin(pin string) (*models.StaffEmployee, error) { return nil, nil }
func (m *stubDB) RecordManagerOverride(managerID, operatorID, workspaceID, action, context string) error { return nil }


func (s *stubDB) AddNotification(n *models.Notification) error { return nil }
func (s *stubDB) GetUnreadNotifications(workspaceID, userID, role string) ([]models.Notification, error) { return nil, nil }
func (s *stubDB) MarkNotificationRead(notificationID, userID string) error { return nil }
