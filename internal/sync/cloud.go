package dbsync

import (
	"log"

	"github.com/officialmsc/rms/internal/models"
)

type CloudStore interface {
	UpsertOrder(order *models.MasterOrder) error
	IsOnline() bool
}

type noopCloud struct {
	online bool
}

func NewNoopCloudStore(online bool) CloudStore {
	return &noopCloud{online: online}
}

func (c *noopCloud) IsOnline() bool {
	return c.online
}

func (c *noopCloud) UpsertOrder(order *models.MasterOrder) error {
	if !c.online {
		return nil
	}
	log.Printf("[CLOUD] stub: would upsert order %s to Supabase", order.OrderID)
	return nil
}
