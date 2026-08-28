package database

import "github.com/officialmsc/rms/internal/models"

type DB interface {
	PersistOrder(order *models.MasterOrder) error
	UpdateOrderStatus(orderID, status string) error
	StartSyncWorker(supabaseURL, apiKey string) error
	AuthenticateByPin(username, pin string) (string, error)
	Close()
}
