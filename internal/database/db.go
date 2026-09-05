package database

import (
	"errors"

	"github.com/officialmsc/rms/internal/models"
)

// ErrOrderNotFound is returned when an orders row does not exist for the given id.
var ErrOrderNotFound = errors.New("order not found")

type DB interface {
	PersistOrder(order *models.MasterOrder) error
	GetOrder(orderID string) (*models.MasterOrder, error)
	ListOrders() ([]models.MasterOrder, error)
	UpdateOrderNotes(orderID, notes string) error
	ListInventory() ([]models.InventoryRecord, error)
	UpsertInventory(item models.InventoryRecord) error
	DeleteInventory(itemID string) error
	DeductInventory(itemID string, quantity float64) error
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

	ListStaff() ([]models.StaffEmployee, error)
	CreateStaff(payload models.CreateStaffPayload) (string, error)
	UpdateStaff(userID string, payload models.UpdateStaffPayload) error
	DeleteStaff(userID string) error
	Close()
}
