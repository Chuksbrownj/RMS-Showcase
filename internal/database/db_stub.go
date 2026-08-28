//go:build !rust_bridge

package database

import (
	"log"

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

func (s *stubDB) UpdateOrderStatus(orderID, status string) error {
	log.Printf("[DB] stub: would update order %s to status %s", orderID, status)
	return nil
}

func (s *stubDB) StartSyncWorker(supabaseURL, apiKey string) error {
	log.Println("[DB] stub: sync worker not started (no Rust bridge)")
	return nil
}

func (s *stubDB) Close() {}

func (s *stubDB) AuthenticateByPin(username, pin string) (string, error) {
	log.Printf("[DB] stub: would authenticate user %s", username)
	return "dummy_token_123", nil
}
