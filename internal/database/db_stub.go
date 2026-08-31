//go:build !rust_bridge

package database

import (
	"fmt"
	"log"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

type stubDB struct{}

func Open(path, passphrase string) (DB, error) {
	log.Println("[DB] WARNING: Running with stub database. Orders are not persisted.")
	return &stubDB{}, nil
}

func (s *stubDB) PersistOrder(order *models.MasterOrder) error {
	log.Printf("[DB] stub: would persist order %s", order.OrderID)
	return nil
}

func (s *stubDB) ListOrders() ([]models.MasterOrder, error) {
	return []models.MasterOrder{}, nil
}

func (s *stubDB) ListInventory() ([]models.InventoryRecord, error) {
	return []models.InventoryRecord{}, nil
}

func (s *stubDB) UpsertInventory(item models.InventoryRecord) error {
	log.Printf("[DB] stub: would save inventory item %s", item.ItemID)
	return nil
}

func (s *stubDB) DeleteInventory(itemID string) error {
	log.Printf("[DB] stub: would delete inventory item %s", itemID)
	return nil
}

func (s *stubDB) DeductInventory(itemID string, quantity float64) error {
	log.Printf("[DB] stub: would deduct %.3f inventory units from %s", quantity, itemID)
	return nil
}

func (s *stubDB) UpdateSubTicketStatus(orderID, subTicketID, status string) error {
	log.Printf("[DB] stub: would update sub-ticket %s for order %s to status %s", subTicketID, orderID, status)
	return nil
}

func (s *stubDB) StartSyncWorker(syncURL, syncToken string) error {
	log.Println("[DB] stub: sync worker not started (no Rust bridge)")
	return nil
}

func (s *stubDB) Close() {}

func (s *stubDB) AuthenticateByPin(username, pin string) (string, error) {
	log.Printf("[DB] stub: would authenticate user %s", username)
	return "dummy_token_123", nil
}

func (s *stubDB) ListStaff() ([]models.StaffEmployee, error) {
	log.Println("[DB] stub: would list staff")
	return []models.StaffEmployee{}, nil
}

func (s *stubDB) CreateStaff(payload models.CreateStaffPayload) (string, error) {
	id := fmt.Sprintf("u-stub-%d", time.Now().UnixMilli())
	log.Printf("[DB] stub: would create staff %s with id %s", payload.Name, id)
	return id, nil
}

func (s *stubDB) UpdateStaff(userID string, payload models.UpdateStaffPayload) error {
	log.Printf("[DB] stub: would update staff %s", userID)
	return nil
}

func (s *stubDB) DeleteStaff(userID string) error {
	log.Printf("[DB] stub: would delete staff %s", userID)
	return nil
}

func (s *stubDB) GetSettings() (map[string]string, error) {
	log.Println("[DB] stub: would get settings")
	return map[string]string{"currency_code": "USD", "currency_symbol": "$"}, nil
}

func (s *stubDB) UpdateSettings(settings map[string]string) error {
	log.Println("[DB] stub: would update settings")
	return nil
}
