package database

import "github.com/officialmsc/rms/internal/models"

type DB interface {
	PersistOrder(order *models.MasterOrder) error
	ListOrders() ([]models.MasterOrder, error)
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

	// Transactions
	RecordTransaction(tx *models.Transaction) error
	GetTransactions() ([]models.Transaction, error)

	ListStaff() ([]models.StaffEmployee, error)
	CreateStaff(payload models.CreateStaffPayload) (string, error)
	UpdateStaff(userID string, payload models.UpdateStaffPayload) error
	DeleteStaff(userID string) error
	Close()
}
