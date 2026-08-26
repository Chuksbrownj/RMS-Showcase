package inventory

import (
	"fmt"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/officialmsc/rms/internal/models"
)

type StockItem struct {
	ItemID            string          `json:"item_id"`
	EntityID          models.EntityID `json:"entity_id"`
	Name              string          `json:"name"`
	Quantity          float64         `json:"quantity"`
	Unit              string          `json:"unit"`
	LowStockThreshold float64         `json:"low_stock_threshold"`
}

type PRStatus string

const (
	PRStatusDraft    PRStatus = "DRAFT"
	PRStatusApproved PRStatus = "APPROVED"
	PRStatusRejected PRStatus = "REJECTED"
)

type PurchaseRequest struct {
	RequestID string          `json:"request_id"`
	ItemID    string          `json:"item_id"`
	EntityID  models.EntityID `json:"entity_id"`
	Quantity  float64         `json:"quantity"`
	Status    PRStatus        `json:"status"`
	CreatedAt time.Time       `json:"created_at"`
}

type Store interface {
	Get(itemID string) (*StockItem, error)
	Update(item *StockItem) error
	List() ([]*StockItem, error)
}

type InventoryService struct {
	store Store
}

func NewInventoryService(store Store) *InventoryService {
	return &InventoryService{store: store}
}

func (s *InventoryService) DeductForOrder(items []models.OrderItem) ([]PurchaseRequest, error) {
	var requests []PurchaseRequest
	for _, item := range items {
		stock, err := s.store.Get(item.ItemID)
		if err != nil {
			continue
		}
		stock.Quantity -= float64(item.Quantity)
		if err := s.store.Update(stock); err != nil {
			return nil, fmt.Errorf("inventory update failed for %s: %w", item.ItemID, err)
		}
		if stock.Quantity <= stock.LowStockThreshold {
			requests = append(requests, PurchaseRequest{
				RequestID: uuid.New().String(),
				ItemID:    stock.ItemID,
				EntityID:  stock.EntityID,
				Quantity:  stock.LowStockThreshold * 2,
				Status:    PRStatusDraft,
				CreatedAt: time.Now().UTC(),
			})
		}
	}
	return requests, nil
}

type inMemoryStore struct {
	mu    sync.RWMutex
	items map[string]*StockItem
}

func NewInMemoryStore() Store {
	return &inMemoryStore{
		items: map[string]*StockItem{
			"beer_pint_01":    {ItemID: "beer_pint_01", EntityID: models.EntityBar, Name: "Pint Beer", Quantity: 100, Unit: "pint", LowStockThreshold: 20},
			"cocktail_01":     {ItemID: "cocktail_01", EntityID: models.EntityBar, Name: "Cocktail", Quantity: 50, Unit: "serving", LowStockThreshold: 10},
			"burger_classic":  {ItemID: "burger_classic", EntityID: models.EntityGrill, Name: "Classic Burger", Quantity: 40, Unit: "portion", LowStockThreshold: 8},
			"grilled_ribs":    {ItemID: "grilled_ribs", EntityID: models.EntityGrill, Name: "Grilled Ribs", Quantity: 20, Unit: "rack", LowStockThreshold: 5},
			"pasta_bolognese": {ItemID: "pasta_bolognese", EntityID: models.EntityRestaurant, Name: "Pasta Bolognese", Quantity: 30, Unit: "portion", LowStockThreshold: 8},
			"steak_250g":      {ItemID: "steak_250g", EntityID: models.EntityRestaurant, Name: "Steak 250g", Quantity: 15, Unit: "piece", LowStockThreshold: 4},
		},
	}
}

func (s *inMemoryStore) Get(itemID string) (*StockItem, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	item, ok := s.items[itemID]
	if !ok {
		return nil, fmt.Errorf("inventory item %q not found", itemID)
	}
	copy := *item
	return &copy, nil
}

func (s *inMemoryStore) Update(item *StockItem) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.items[item.ItemID]; !ok {
		return fmt.Errorf("inventory item %q not found", item.ItemID)
	}
	s.items[item.ItemID] = item
	return nil
}

func (s *inMemoryStore) List() ([]*StockItem, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*StockItem, 0, len(s.items))
	for _, v := range s.items {
		copy := *v
		out = append(out, &copy)
	}
	return out, nil
}
