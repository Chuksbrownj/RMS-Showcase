package database

import (
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

// ErrOrderNotFound is returned when an orders row does not exist for the given id.
var ErrOrderNotFound = errors.New("order not found")

// ErrInventoryNotFound is returned when a deduction references an unknown inventory row.
var ErrInventoryNotFound = errors.New("inventory item not found")

// ErrInsufficientStock is returned when a deduction would drive stock below zero.
var ErrInsufficientStock = errors.New("insufficient stock")

// StockDeduction requests the removal of quantity units from an inventory item.
type StockDeduction struct {
	ItemID   string
	Quantity float64
}

// InsufficientStockError carries the details of a failed deduction so callers can
// report which item ran out (e.g. another terminal sold the last unit first).
type InsufficientStockError struct {
	ItemID    string
	Available float64
	Requested float64
}

func (e *InsufficientStockError) Error() string {
	return fmt.Sprintf("insufficient stock for %s (available %.3f, requested %.3f)", e.ItemID, e.Available, e.Requested)
}

type DB interface {
	// Tables
	GetTables(workspaceID string) ([]models.TableZone, []models.Table, error)
	GetTable(tableID string) (*models.Table, error)
	UpdateTableStatus(tableID, status string) error
	UpdateTableLayout(tables []models.Table, zones []models.TableZone, workspaceID string) error

	// Orders
	GetActiveOrders(tableID, orderType, workspaceID string) ([]models.MasterOrder, error)
	PersistOrder(order *models.MasterOrder) error
	// PersistOrderWithDeductions atomically persists an order and deducts inventory
	// for the given items inside a single SQLite transaction. If the persistence step
	// fails — or any line cannot be fully covered — the entire transaction rolls back
	// so stock levels are unchanged and no order row is created.
	PersistOrderWithDeductions(order *models.MasterOrder, deductions []StockDeduction) error
	GetOrder(orderID string) (*models.MasterOrder, error)
	ListOrders() ([]models.MasterOrder, error)
	ListOrdersByWorkspace(workspaceID string) ([]models.MasterOrder, error)
	// ListOrdersScoped returns orders filtered by scope.
	// scopeWorkspace: empty = global (all workspaces), non-empty = filtered
	// isKitchen: if true, includes orders with EXCLUSIVE product_group items
	ListOrdersScoped(scopeWorkspace string, isKitchen bool) ([]models.MasterOrder, error)
	UpdateOrderNotes(orderID, notes string) error
	UpdateOrderExtraCharges(orderID string, charges []models.ExtraCharge, extraTotal, newTotal float64) error
	UpdateOrderItemsAndCharges(orderID string, items []models.OrderItem, subtotal, tax float64, charges []models.ExtraCharge, extraTotal, newTotal float64) error
	TransferOrder(orderID, newTableID, newTableName string) error

	// Inventory
	ListInventory() ([]models.InventoryRecord, error)
	GetInventoryItem(itemID string) (*models.InventoryRecord, error)
	ListInventoryByProductGroup(productGroup string) ([]models.InventoryRecord, error)
	// ListInventoryScoped returns inventory filtered by scope.
	// For Kitchen staff: returns EXCLUSIVE items + items from both workspaces
	// For workspace roles: returns items from assigned workspace + EXCLUSIVE
	ListInventoryScoped(scopeWorkspace string, isKitchen bool) ([]models.InventoryRecord, error)
	UpsertInventory(item models.InventoryRecord) error
	DeleteInventory(itemID string) error
	DeductInventory(itemID string, quantity float64) error
	DeductInventoryBatch(items []StockDeduction) error
	RestockInventoryBatch(items []StockDeduction) error

	// SubTickets
	UpdateSubTicketStatus(orderID, subTicketID, status string) error
	CancelOrder(orderID string) error
	UpdateOrderStatus(orderID string, status models.OrderStatus) error

	// Settings
	GetSettings() (map[string]interface{}, error)
	UpdateSettings(settings map[string]interface{}) error
	// GetSettingsScoped returns settings merged for the given workspace scope:
	// - global (unprefixed) keys are always included
	// - workspace-specific keys (prefix "WORKSPACE_ID.") are overlaid on top
	// - empty scopeWorkspace = return only global keys (no overlay)
	GetSettingsScoped(scopeWorkspace string) (map[string]interface{}, error)
	// UpdateSettingsScoped writes workspace-specific keys with the given prefix.
	// Keys in the "global" section (hardware, printer, etc.) are written unprefixed.
	// The caller must provide the workspace key list to prefix; others are written global.
	UpdateSettingsScoped(scopeWorkspace string, settings map[string]interface{}) error

	// Sync
	StartSyncWorker(syncURL, syncToken string) error
	StartBackupScheduler(interval time.Duration, backupDir string) error
	EnqueueSyncOperation(tableName, operation, payload string) error
	SetSyncEnabled(enabled bool) error
	IsSyncEnabled() bool
	TriggerImmediateSync() error
	ExecuteSyncCycle() (pulled int, pushed int, err error)

	// Diagnostics & Danger Zone
	WipeLocalOperationalData() error
	WipeWorkspaceData(workspaceID string) error
	PurgeGhostData() error
	PauseSyncWorker()
	ResumeSyncWorker()

	// Auth
	AuthenticateByPin(username, pin string) (string, error)
	AuthenticateByFingerprint(fingerprintID int) (string, error)
	AuthenticateManagerByPin(pin string) (*models.StaffEmployee, error)
	RecordManagerOverride(managerID, operatorID, workspaceID, action, context string) error
	ListManagerOverrides(workspaceID string, limit int, offset int) ([]models.ManagerOverride, error)
	IsStaffOnShift(staffID string) (bool, error)

	// Transactions
	RecordTransaction(tx *models.Transaction) error
	RecordTransactions(txs []models.Transaction) error
	GetTransactions() ([]models.Transaction, error)
	GetTransactionsByWorkspace(workspaceID string) ([]models.Transaction, error)
	// GetTransactionsScoped returns transactions filtered by scope.
	// Kitchen staff cannot access financial data.
	GetTransactionsScoped(scopeWorkspace string) ([]models.Transaction, error)

	// Notifications
	AddNotification(n *models.Notification) error
	GetUnreadNotifications(workspaceID, userID, role string) ([]models.Notification, error)
	MarkNotificationRead(notificationID, userID string) error

	RefundTransaction(txID string, req models.RefundRequest) error

	// Staff
	ListStaff() ([]models.StaffEmployee, error)
	ListStaffByWorkspace(workspaceID string) ([]models.StaffEmployee, error)
	// ListStaffScoped returns staff filtered by scope.
	// Kitchen staff cannot access staff management data.
	ListStaffScoped(scopeWorkspace string) ([]models.StaffEmployee, error)
	CreateStaff(payload models.CreateStaffPayload) (string, error)
	UpdateStaff(userID string, payload models.UpdateStaffPayload) error
	DeleteStaff(userID string) error

	// Time & Attendance
	GetActiveShift(staffID string) (*models.Shift, error)
	GetResumePendingShiftToday(staffID string) (*models.Shift, error)
	HasCompletedShiftToday(staffID string) (bool, error)
	HasCompletedSpecificShiftToday(staffID, schedStart, schedEnd string) (bool, error)
	CreateShift(shift *models.Shift) error
	CloseShift(shiftID string, clockOutTime time.Time, earlyLeaveMins int, isEarlyLeave bool) error
	GetOpenShifts() ([]models.Shift, error)
	ResumeShiftToday(staffID string) error
	ActivatePendingResumeShift(staffID string) error
	// ListShiftsWithLateness returns lateness-recorded shifts in a time window,
	// scoped by workspace (empty scope = all workspaces). Backs the
	// Salary & Lateness tab so late clock-ins are visible on every device.
	ListShiftsWithLateness(scopeWorkspace string, fromUnix, toUnix int64) ([]models.Shift, error)
	ListAvailableShiftMonths(scopeWorkspace string) ([]string, error)
	DeleteShiftRecord(shiftID string) error
	DeleteShiftsInPeriod(scopeWorkspace string, fromUnix, toUnix int64, staffID string, closedOnly bool) (int64, error)
	// GetStaffShiftWindow resolves whether staffID may clock in / log in at `now`.
	// The window opens ClockInGraceMinutes before the scheduled start and stays
	// open for the remainder of the shift. A staff member with no scheduled shift
	// gets Allowed=false, HasShift=false.
	GetStaffShiftWindow(staffID string, now time.Time) (*models.ShiftWindow, error)

	// Workspaces
	GetStaffWorkspaceID(staffID string) (string, error)

	// Order existence check for authorization
	GetOrderWorkspaceID(orderID string) (string, error)

	// Printers
	SavePrinter(p models.PrinterConfig) error
	GetPrinter(id string) (models.PrinterConfig, error)
	GetPrintersByWorkspace(workspaceID string) ([]models.PrinterConfig, error)
	ListPrintersConfig() ([]models.PrinterConfig, error)
	UpdatePrinter(p models.PrinterConfig) error
	DeletePrinter(id string) error
	ClearPrinterProxy(proxyClientID string) error

	// Audit Logs & Z-Reports
	ListAuditLogs(workspaceID string, limit, offset int) ([]models.AuditLog, error)
	CountAuditLogs(workspaceID string) (int, error)
	RecordAuditLog(userID, userName, workspaceID, action, details, severity string) error
	ClearAuditLogs() error

	SaveZReport(z *models.ZReport) error
	ListZReports(workspaceID string) ([]models.ZReport, error)
	DeleteZReport(id string) error
	CanCashManagerClockOut(staffID string) error
	SaveRegisterShiftState(state *models.RegisterShiftState) error
	GetRegisterShiftState(workspaceID string) (*models.RegisterShiftState, error)


	// Idempotency
	GetIdempotencyResponse(key string) ([]byte, error)
	SaveIdempotencyResponse(key string, response []byte) error

	// Print Queue
	CreatePrintJob(job models.PrintJob) error
	ListPrintJobs(limit int) ([]models.PrintJob, error)
	GetPrintJob(id string) (models.PrintJob, error)
	UpdatePrintJobStatus(id string, status models.PrintJobStatus, errorMsg string) error
	DeletePrintJob(id string) error

	// Raw DB access for internal extensions
	RawDB() *sql.DB

	Close()
}
