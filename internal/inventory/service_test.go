package inventory

import (
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

func TestNewInMemoryStore_List(t *testing.T) {
	store := NewInMemoryStore()
	items, err := store.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(items) != 6 {
		t.Fatalf("expected 6 items, got %d", len(items))
	}
}

func TestInMemoryStore_Get(t *testing.T) {
	store := NewInMemoryStore()
	item, err := store.Get("beer_pint_01")
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if item.Name != "Pint Beer" {
		t.Errorf("expected 'Pint Beer', got %q", item.Name)
	}
	if item.Quantity != 100 {
		t.Errorf("expected quantity 100, got %f", item.Quantity)
	}
}

func TestInMemoryStore_GetNotFound(t *testing.T) {
	store := NewInMemoryStore()
	_, err := store.Get("nonexistent")
	if err == nil {
		t.Fatal("expected error for nonexistent item")
	}
}

func TestInMemoryStore_Update(t *testing.T) {
	store := NewInMemoryStore()
	item, _ := store.Get("beer_pint_01")
	item.Quantity = 50
	if err := store.Update(item); err != nil {
		t.Fatalf("Update: %v", err)
	}
	got, _ := store.Get("beer_pint_01")
	if got.Quantity != 50 {
		t.Errorf("expected quantity 50 after update, got %f", got.Quantity)
	}
}

func TestInMemoryStore_UpdateNotFound(t *testing.T) {
	store := NewInMemoryStore()
	err := store.Update(&StockItem{ItemID: "nope", Quantity: 10})
	if err == nil {
		t.Fatal("expected error for nonexistent item")
	}
}

func TestInventoryService_DeductForOrder(t *testing.T) {
	store := NewInMemoryStore()
	svc := NewInventoryService(store)

	items := []models.OrderItem{
		{ItemID: "beer_pint_01", Quantity: 5},
		{ItemID: "cocktail_01", Quantity: 2},
	}

	reqs, err := svc.DeductForOrder(items)
	if err != nil {
		t.Fatalf("DeductForOrder: %v", err)
	}
	// Neither should trigger low-stock (beer 95 > 20, cocktail 48 > 10)
	if len(reqs) != 0 {
		t.Errorf("expected 0 purchase requests, got %d", len(reqs))
	}

	beer, _ := store.Get("beer_pint_01")
	if beer.Quantity != 95 {
		t.Errorf("beer quantity: expected 95, got %f", beer.Quantity)
	}
	cocktail, _ := store.Get("cocktail_01")
	if cocktail.Quantity != 48 {
		t.Errorf("cocktail quantity: expected 48, got %f", cocktail.Quantity)
	}
}

func TestInventoryService_DeductForOrder_LowStockTrigger(t *testing.T) {
	store := NewInMemoryStore()
	svc := NewInventoryService(store)

	// Deduct 90 beers (100 - 90 = 10, which is <= threshold of 20)
	items := []models.OrderItem{
		{ItemID: "beer_pint_01", Quantity: 90},
	}

	reqs, err := svc.DeductForOrder(items)
	if err != nil {
		t.Fatalf("DeductForOrder: %v", err)
	}
	if len(reqs) != 1 {
		t.Fatalf("expected 1 purchase request, got %d", len(reqs))
	}
	if reqs[0].Status != PRStatusDraft {
		t.Errorf("expected DRAFT status, got %q", reqs[0].Status)
	}
	if reqs[0].Quantity != 40 { // LowStockThreshold * 2 = 20 * 2
		t.Errorf("expected reorder quantity 40, got %f", reqs[0].Quantity)
	}
}

func TestInventoryService_DeductForOrder_MissingItem(t *testing.T) {
	store := NewInMemoryStore()
	svc := NewInventoryService(store)

	// Missing item should be silently skipped
	items := []models.OrderItem{
		{ItemID: "nonexistent_item", Quantity: 1},
		{ItemID: "beer_pint_01", Quantity: 1},
	}

	reqs, err := svc.DeductForOrder(items)
	if err != nil {
		t.Fatalf("DeductForOrder: %v", err)
	}
	_ = reqs // missing item skipped, beer deducted normally

	beer, _ := store.Get("beer_pint_01")
	if beer.Quantity != 99 {
		t.Errorf("beer quantity: expected 99, got %f", beer.Quantity)
	}
}
