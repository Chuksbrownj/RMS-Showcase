package dbsync

import (
	"fmt"
	"sync"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

type SyncRecord struct {
	Order    *models.MasterOrder
	Synced   bool
	QueuedAt time.Time
}

type LocalStore interface {
	SaveOrder(order *models.MasterOrder) error
	GetOrder(orderID string) (*models.MasterOrder, error)
	ListPendingSync() ([]*models.MasterOrder, error)
	MarkSynced(orderID string) error
}

type inMemoryLocal struct {
	mu      sync.RWMutex
	records map[string]*SyncRecord
}

func NewInMemoryLocalStore() LocalStore {
	return &inMemoryLocal{records: make(map[string]*SyncRecord)}
}

func (s *inMemoryLocal) SaveOrder(order *models.MasterOrder) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.records[order.OrderID] = &SyncRecord{
		Order:    order,
		Synced:   false,
		QueuedAt: time.Now().UTC(),
	}
	return nil
}

func (s *inMemoryLocal) GetOrder(orderID string) (*models.MasterOrder, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	r, ok := s.records[orderID]
	if !ok {
		return nil, fmt.Errorf("order %s not found in local store", orderID)
	}
	return r.Order, nil
}

func (s *inMemoryLocal) ListPendingSync() ([]*models.MasterOrder, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []*models.MasterOrder
	for _, r := range s.records {
		if !r.Synced {
			out = append(out, r.Order)
		}
	}
	return out, nil
}

func (s *inMemoryLocal) MarkSynced(orderID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, ok := s.records[orderID]; ok {
		r.Synced = true
	}
	return nil
}
