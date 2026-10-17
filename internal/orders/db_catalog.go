package orders

import (
	"fmt"
	"sync"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

// DBCatalog implements PriceCatalog and ItemNameCatalog backed by the
// encrypted SQLite database through the Rust FFI bridge. It caches the
// inventory list in memory and refreshes on demand.
type DBCatalog struct {
	db    database.DB
	mu    sync.RWMutex
	items map[string]struct {
		name              string
		sellingPriceCents int64
		entityID          string
	}
}

func NewDBCatalog(db database.DB) *DBCatalog {
	return &DBCatalog{db: db}
}

// Refresh reloads the inventory from the database into the in-memory cache.
func (c *DBCatalog) Refresh() error {
	records, err := c.db.ListInventory()
	if err != nil {
		return fmt.Errorf("catalog: failed to list inventory: %w", err)
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	c.items = make(map[string]struct {
		name              string
		sellingPriceCents int64
		entityID          string
	}, len(records))

	for _, r := range records {
		c.items[r.ItemID] = struct {
			name              string
			sellingPriceCents int64
			entityID          string
		}{
			name:              r.Name,
			sellingPriceCents: r.SellingPriceCents,
			entityID:          r.EntityID,
		}
	}
	return nil
}

func (c *DBCatalog) GetUnitPrice(itemID string, _ models.EntityID) (float64, error) {
	c.mu.RLock()
	item, ok := c.items[itemID]
	c.mu.RUnlock()

	if !ok {
		// Attempt a refresh in case cache is stale
		_ = c.Refresh()
		c.mu.RLock()
		item, ok = c.items[itemID]
		c.mu.RUnlock()
	}

	if !ok {
		// Fallback default price for items not in inventory
		return 12.00, nil
	}
	return float64(item.sellingPriceCents) / 100.0, nil
}

func (c *DBCatalog) GetItemName(itemID string) string {
	c.mu.RLock()
	item, ok := c.items[itemID]
	c.mu.RUnlock()

	if !ok {
		return itemID
	}
	return item.name
}
