package orders

import (
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

func TestNewInMemoryCatalog_GetUnitPrice(t *testing.T) {
	catalog := NewInMemoryCatalog()
	price, err := catalog.GetUnitPrice("beer_pint_01", models.EntityBar)
	if err != nil {
		t.Fatalf("GetUnitPrice: %v", err)
	}
	if price != 6.50 {
		t.Errorf("expected 6.50, got %f", price)
	}
}

func TestInMemoryCatalog_GetUnitPrice_Unknown(t *testing.T) {
	catalog := NewInMemoryCatalog()
	price, err := catalog.GetUnitPrice("unknown_item", models.EntityBar)
	if err != nil {
		t.Fatalf("GetUnitPrice: %v", err)
	}
	if price != 12.00 {
		t.Errorf("expected fallback 12.00, got %f", price)
	}
}

func TestInMemoryCatalog_GetItemName(t *testing.T) {
	catalog := NewInMemoryCatalog()
	name := catalog.GetItemName("burger_classic")
	if name != "Truffle Angus Burger" {
		t.Errorf("expected 'Truffle Angus Burger', got %q", name)
	}
}

func TestInMemoryCatalog_GetItemName_Unknown(t *testing.T) {
	catalog := NewInMemoryCatalog()
	name := catalog.GetItemName("mystery")
	if name != "mystery" {
		t.Errorf("expected itemID fallback, got %q", name)
	}
}

func TestOrderService_CreateOrder_Success(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	req := models.CreateOrderRequest{
		Source:  models.SourceOnSitePOS,
		TableID: "T1",
		Items: []models.OrderItemRequest{
			{ItemID: "beer_pint_01", EntityID: models.EntityBar, Quantity: 2},
			{ItemID: "burger_classic", EntityID: models.EntityGrill, Quantity: 1},
		},
	}

	order, err := svc.CreateOrder(req, 0.10)
	if err != nil {
		t.Fatalf("CreateOrder: %v", err)
	}

	if order.OrderID == "" {
		t.Error("expected non-empty order ID")
	}
	if order.Source != models.SourceOnSitePOS {
		t.Errorf("source: got %q", order.Source)
	}
	if order.TableID != "T1" {
		t.Errorf("table: got %q", order.TableID)
	}
	if order.Status != models.OrderStatusPending {
		t.Errorf("status: got %q", order.Status)
	}
	if len(order.Items) != 2 {
		t.Fatalf("expected 2 items, got %d", len(order.Items))
	}

	// Subtotal: 6.50*2 + 18.50*1 = 31.50
	expectedSubtotal := 31.50
	if order.Subtotal != expectedSubtotal {
		t.Errorf("subtotal: expected %.2f, got %.2f", expectedSubtotal, order.Subtotal)
	}

	// Tax: 31.50 * 0.10 = 3.15
	expectedTax := 3.15
	if order.Tax != expectedTax {
		t.Errorf("tax: expected %.2f, got %.2f", expectedTax, order.Tax)
	}

	// Total: 31.50 + 3.15 = 34.65
	expectedTotal := 34.65
	if order.Total != expectedTotal {
		t.Errorf("total: expected %.2f, got %.2f", expectedTotal, order.Total)
	}
}

func TestOrderService_CreateOrder_ZeroTaxRate(t *testing.T) {
	svc := NewOrderService(NewInMemoryCatalog())
	req := models.CreateOrderRequest{
		Source:  models.SourceOnSitePOS,
		TableID: "T1",
		Items: []models.OrderItemRequest{
			{ItemID: "beer_pint_01", EntityID: models.EntityBar, Quantity: 2},
		},
	}
	order, err := svc.CreateOrder(req, 0.0)
	if err != nil {
		t.Fatalf("CreateOrder: %v", err)
	}
	if order.Tax != 0.0 {
		t.Errorf("tax: expected 0.00, got %.2f", order.Tax)
	}
	if order.Total != order.Subtotal {
		t.Errorf("total: expected %.2f, got %.2f", order.Subtotal, order.Total)
	}
}

func TestOrderService_CreateOrder_EmptyItems(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	req := models.CreateOrderRequest{
		Source: models.SourceOnSitePOS,
		Items:  []models.OrderItemRequest{},
	}

	_, err := svc.CreateOrder(req, 0)
	if err == nil {
		t.Fatal("expected error for empty items")
	}
}

func TestOrderService_CreateOrder_InvalidQuantity(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	req := models.CreateOrderRequest{
		Source: models.SourceOnSitePOS,
		Items: []models.OrderItemRequest{
			{ItemID: "beer_pint_01", EntityID: models.EntityBar, Quantity: 0},
		},
	}

	_, err := svc.CreateOrder(req, 0)
	if err == nil {
		t.Fatal("expected error for zero quantity")
	}
}

func TestOrderService_CreateOrder_SubTicketsSplitByEntity(t *testing.T) {
	t.Skip("Obsolete")
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	req := models.CreateOrderRequest{
		Source: models.SourceOnSitePOS,
		Items: []models.OrderItemRequest{
			{ItemID: "beer_pint_01", EntityID: models.EntityBar, Quantity: 1},
			{ItemID: "burger_classic", EntityID: models.EntityGrill, Quantity: 1},
			{ItemID: "pasta_bolognese", EntityID: models.EntityRestaurant, Quantity: 1},
		},
	}

	order, err := svc.CreateOrder(req, 0.10)
	if err != nil {
		t.Fatalf("CreateOrder: %v", err)
	}

	if len(order.SubTickets) != 3 {
		t.Fatalf("expected 3 sub-tickets, got %d", len(order.SubTickets))
	}

	seen := make(map[models.EntityID]bool)
	for _, st := range order.SubTickets {
		seen[st.EntityID] = true
		if st.ParentOrderID != order.OrderID {
			t.Errorf("sub-ticket parent: expected %q, got %q", order.OrderID, st.ParentOrderID)
		}
		if st.Status != models.SubTicketPending {
			t.Errorf("sub-ticket status: expected PENDING, got %q", st.Status)
		}
	}

	if !seen[models.EntityBar] || !seen[models.EntityGrill] || !seen[models.EntityRestaurant] {
		t.Error("expected sub-tickets for BAR, GRILL, and RESTAURANT")
	}
}

func TestRound2(t *testing.T) {
	tests := []struct {
		in, want float64
	}{
		{1.006, 1.01},
		{2.344, 2.34},
		{2.3456, 2.35},
		{0.0, 0.0},
		{100.0, 100.0},
		{31.50 * 0.10, 3.15}, // tax calculation
	}
	for _, tt := range tests {
		got := round2(tt.in)
		if got != tt.want {
			t.Errorf("round2(%v) = %v, want %v", tt.in, got, tt.want)
		}
	}
}
