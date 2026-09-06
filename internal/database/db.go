package database

import (
	"errors"
	"fmt"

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
	PersistOrder(order *models.MasterOrder) error
	GetOrder(orderID string) (*models.MasterOrder, error)
	ListOrders() ([]models.MasterOrder, error)
	UpdateOrderNotes(orderID, notes string) error
	ListInventory() ([]models.InventoryRecord, error)
	UpsertInventory(item models.InventoryRecord) error
	DeleteInventory(itemID string) error
	DeductInventory(itemID string, quantity float64) error
	// DeductInventoryBatch atomically reserves stock for an entire order. If any line
	// cannot be fully covered, no stock is changed and ErrInsufficientStock is returned.
	DeductInventoryBatch(items []StockDeduction) error
	UpdateSubTicketStatus(orderID, subTicketID, status string) error
	CancelOrder(orderID string) error

	// Settings
	GetSettings() (map[string]interface{}, error)
	UpdateSettings(settings map[string]interface{}) error

	StartSyncWorker(syncURL, syncToken string) error
	AuthenticateByPin(username, pin string) (string, error)
	AuthenticateByFingerprint(fingerprintID int) (string, error)
	IsStaffOnShift(staffID string) (bool, error)

	// Transactions
	RecordTransaction(tx *models.Transaction) error
	RecordTransactions(txs []models.Transaction) error
	GetTransactions() ([]models.Transaction, error)
	RefundTransaction(txID string, req models.RefundRequest) error

	ListStaff() ([]models.StaffEmployee, error)
	CreateStaff(payload models.CreateStaffPayload) (string, error)
	UpdateStaff(userID string, payload models.UpdateStaffPayload) error
	DeleteStaff(userID string) error
	Close()
}
