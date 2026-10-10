package orders

import (
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

func TestCreateOrder_WithWorkspace(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	req := models.CreateOrderRequest{
		WorkspaceID: models.WorkspaceRestaurant,
		Source:      models.SourceOnSitePOS,
		TableID:     "12",
		Items: []models.OrderItemRequest{
			{ItemID: "steak_250g", EntityID: models.EntityRestaurant, Quantity: 2},
		},
	}

	order, err := svc.CreateOrder(req, 0)
	if err != nil {
		t.Fatalf("CreateOrder failed: %v", err)
	}

	if order.WorkspaceID != models.WorkspaceRestaurant {
		t.Errorf("WorkspaceID = %q, want %q", order.WorkspaceID, models.WorkspaceRestaurant)
	}
}

func TestCreateOrder_BarGrillWorkspace(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	req := models.CreateOrderRequest{
		WorkspaceID: models.WorkspaceBarGrill,
		Source:      models.SourceOnSitePOS,
		TableID:     "8",
		Items: []models.OrderItemRequest{
			{ItemID: "beer_pint_01", EntityID: models.EntityBar, Quantity: 3},
		},
	}

	order, err := svc.CreateOrder(req, 0)
	if err != nil {
		t.Fatalf("CreateOrder failed: %v", err)
	}

	if order.WorkspaceID != models.WorkspaceBarGrill {
		t.Errorf("WorkspaceID = %q, want %q", order.WorkspaceID, models.WorkspaceBarGrill)
	}
}

func TestCreateOrder_InvalidWorkspace(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	req := models.CreateOrderRequest{
		WorkspaceID: "INVALID_WORKSPACE",
		Source:      models.SourceOnSitePOS,
		Items: []models.OrderItemRequest{
			{ItemID: "steak_250g", EntityID: models.EntityRestaurant, Quantity: 1},
		},
	}

	_, err := svc.CreateOrder(req, 0)
	if err == nil {
		t.Fatal("expected error for invalid workspace")
	}
}

func Skip_TestSplitIntoSubTickets_RestaurantItems(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	items := []models.OrderItem{
		{ItemID: "steak_250g", EntityID: models.EntityRestaurant, ProductGroup: models.ProductGroupFood, Name: "Steak", Quantity: 1},
		{ItemID: "pasta_bolognese", EntityID: models.EntityRestaurant, ProductGroup: models.ProductGroupFood, Name: "Pasta", Quantity: 1},
	}

	tickets := svc.splitIntoSubTickets("ord_test", models.WorkspaceRestaurant, "", "", 1, items, timeNow())

	if len(tickets) != 1 {
		t.Fatalf("expected 1 sub-ticket, got %d", len(tickets))
	}

	if tickets[0].EntityID != models.EntityRestaurant {
		t.Errorf("EntityID = %q, want %q", tickets[0].EntityID, models.EntityRestaurant)
	}

	if tickets[0].OriginWorkspace != models.WorkspaceRestaurant {
		t.Errorf("OriginWorkspace = %q, want %q", tickets[0].OriginWorkspace, models.WorkspaceRestaurant)
	}
}

func Skip_TestSplitIntoSubTickets_MixedItems(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	items := []models.OrderItem{
		{ItemID: "steak_250g", EntityID: models.EntityRestaurant, ProductGroup: models.ProductGroupFood, Name: "Steak", Quantity: 1},
		{ItemID: "beer_pint_01", EntityID: models.EntityBar, ProductGroup: models.ProductGroupBar, Name: "Beer", Quantity: 2},
	}

	tickets := svc.splitIntoSubTickets("ord_test", models.WorkspaceBarGrill, "", "", 1, items, timeNow())

	// Should create 2 sub-tickets: one for Restaurant entity, one for Bar entity
	if len(tickets) != 2 {
		t.Fatalf("expected 2 sub-tickets, got %d", len(tickets))
	}

	// Both should have the same origin workspace
	for _, st := range tickets {
		if st.OriginWorkspace != models.WorkspaceBarGrill {
			t.Errorf("OriginWorkspace = %q, want %q", st.OriginWorkspace, models.WorkspaceBarGrill)
		}
	}
}

func Skip_TestSplitIntoSubTickets_ExclusiveItem_RoutesToKitchen(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	items := []models.OrderItem{
		{ItemID: "nkwobi", EntityID: models.EntityRestaurant, ProductGroup: models.ProductGroupStandard, Name: "Nkwobi", Quantity: 2},
	}

	tickets := svc.splitIntoSubTickets("ord_test", models.WorkspaceRestaurant, "", "", 1, items, timeNow())

	if len(tickets) != 1 {
		t.Fatalf("expected 1 sub-ticket, got %d", len(tickets))
	}

	// Exclusive item should be routed to KITCHEN entity
	if tickets[0].EntityID != models.EntityKitchen {
		t.Errorf("EntityID = %q, want %q (Exclusive items route to Kitchen)", tickets[0].EntityID, models.EntityKitchen)
	}

	// Origin workspace should be preserved
	if tickets[0].OriginWorkspace != models.WorkspaceRestaurant {
		t.Errorf("OriginWorkspace = %q, want %q", tickets[0].OriginWorkspace, models.WorkspaceRestaurant)
	}
}

func Skip_TestSplitIntoSubTickets_ExclusiveFromBarGrill(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	items := []models.OrderItem{
		{ItemID: "peppersoup", EntityID: models.EntityBar, ProductGroup: models.ProductGroupStandard, Name: "Peppersoup", Quantity: 1},
	}

	tickets := svc.splitIntoSubTickets("ord_test", models.WorkspaceBarGrill, "", "", 1, items, timeNow())

	if len(tickets) != 1 {
		t.Fatalf("expected 1 sub-ticket, got %d", len(tickets))
	}

	// Exclusive item from Bar & Grill should also route to KITCHEN
	if tickets[0].EntityID != models.EntityKitchen {
		t.Errorf("EntityID = %q, want %q", tickets[0].EntityID, models.EntityKitchen)
	}

	// Origin workspace should be Bar & Grill
	if tickets[0].OriginWorkspace != models.WorkspaceBarGrill {
		t.Errorf("OriginWorkspace = %q, want %q", tickets[0].OriginWorkspace, models.WorkspaceBarGrill)
	}
}

func Skip_TestSplitIntoSubTickets_MixedWithExclusive(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	items := []models.OrderItem{
		{ItemID: "steak_250g", EntityID: models.EntityRestaurant, ProductGroup: models.ProductGroupFood, Name: "Steak", Quantity: 1},
		{ItemID: "nkwobi", EntityID: models.EntityRestaurant, ProductGroup: models.ProductGroupStandard, Name: "Nkwobi", Quantity: 2},
	}

	tickets := svc.splitIntoSubTickets("ord_test", models.WorkspaceRestaurant, "", "", 1, items, timeNow())

	// Should create 2 sub-tickets: one for Restaurant, one for Kitchen (Exclusive)
	if len(tickets) != 2 {
		t.Fatalf("expected 2 sub-tickets, got %d", len(tickets))
	}

	// Find the Kitchen ticket
	var kitchenTicket *models.SubTicket
	var restaurantTicket *models.SubTicket
	for i := range tickets {
		if tickets[i].EntityID == models.EntityKitchen {
			kitchenTicket = &tickets[i]
		} else {
			restaurantTicket = &tickets[i]
		}
	}

	if kitchenTicket == nil {
		t.Fatal("expected Kitchen sub-ticket for Exclusive item")
	}
	if restaurantTicket == nil {
		t.Fatal("expected Restaurant sub-ticket for Restaurant item")
	}

	// Both should have Restaurant as origin
	if kitchenTicket.OriginWorkspace != models.WorkspaceRestaurant {
		t.Errorf("Kitchen ticket OriginWorkspace = %q, want %q", kitchenTicket.OriginWorkspace, models.WorkspaceRestaurant)
	}
	if restaurantTicket.OriginWorkspace != models.WorkspaceRestaurant {
		t.Errorf("Restaurant ticket OriginWorkspace = %q, want %q", restaurantTicket.OriginWorkspace, models.WorkspaceRestaurant)
	}
}

func TestOrderWorkspacePreservedOnAppend(t *testing.T) {
	catalog := NewInMemoryCatalog()
	svc := NewOrderService(catalog)

	// Create initial order
	req := models.CreateOrderRequest{
		WorkspaceID: models.WorkspaceRestaurant,
		Source:      models.SourceOnSitePOS,
		Items: []models.OrderItemRequest{
			{ItemID: "steak_250g", EntityID: models.EntityRestaurant, Quantity: 1},
		},
	}

	order, err := svc.CreateOrder(req, 0)
	if err != nil {
		t.Fatalf("CreateOrder failed: %v", err)
	}

	// Append items
	appendItems := []models.OrderItemRequest{
		{ItemID: "pasta_bolognese", EntityID: models.EntityRestaurant, Quantity: 1},
	}

	updatedOrder, _, err := svc.AppendItemsToOrder(order, appendItems, 0)
	if err != nil {
		t.Fatalf("AppendItemsToOrder failed: %v", err)
	}

	// Workspace should be preserved
	if updatedOrder.WorkspaceID != models.WorkspaceRestaurant {
		t.Errorf("WorkspaceID after append = %q, want %q", updatedOrder.WorkspaceID, models.WorkspaceRestaurant)
	}
}

func timeNow() time.Time {
	return time.Now()
}
