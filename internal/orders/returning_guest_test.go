package orders

import (
	"net/http/httptest"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/security"
)

// A guest who has ordered before still has linked_order_id pointing at that
// order. Refusing the next order because the OLD one is settled is not a
// correction — it is a returning customer who can never order again, told the
// restaurant's system is down. Only an open order means "add to this bill".
func TestSettledLinkedOrderDoesNotBlockANewOrder(t *testing.T) {
	db := newAppendTestDB(t)

	if err := db.PersistOrder(&models.MasterOrder{
		OrderID:     "SETTLED1",
		OrderType:   "DELIVERY",
		WorkspaceID: models.WorkspaceRestaurant,
		TableLabel:  "Delivery: No 2 Sabo Street, off Bolaji Bus Stop, Ipaja Ayobo, Lagos",
		Items: []models.OrderItem{{
			ItemID: "restaurant_water", Name: "Still Water (500ml)",
			Quantity: 2, UnitPrice: 3, EntityID: models.EntityRestaurant,
		}},
		Subtotal: 6,
		Tax:      0.6,
		Total:    6.6,
		Status:   models.OrderStatusFulfilled,
	}); err != nil {
		t.Fatalf("persist settled order: %v", err)
	}

	const phone = "2348000000001"
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations
			(phone, handling_state, staged_order_id, order_stage, linked_order_id, last_message_at)
		VALUES (?, 'AI_HANDLING', '', 'CONFIRMED', 'SETTLED1', unixepoch())`, phone); err != nil {
		t.Fatalf("seed conversation: %v", err)
	}

	h := NewHandler(NewOrderService(NewInMemoryCatalog()), security.NewSecurityService(noopSecurityBridge{}), nil, nil, db)
	app := fiber.New()
	var (
		openFound bool
		probeErr  error
	)
	app.Get("/probe", func(c *fiber.Ctx) error {
		var open *models.MasterOrder
		open, openFound, probeErr = h.openStagedOrderForAI(c, &models.CreateOrderRequest{})
		_ = open
		return c.SendStatus(fiber.StatusOK)
	})
	if _, err := app.Test(httptest.NewRequest("GET", "/probe", nil)); err != nil {
		t.Fatalf("probe request: %v", err)
	}

	if probeErr != nil {
		t.Fatalf("a settled order must not refuse the next order, got: %v", probeErr)
	}
	if openFound {
		t.Error("a FULFILLED order must not be extended as if it were still open")
	}

	var linked string
	if err := db.RawDB().QueryRow(`SELECT linked_order_id FROM ai_conversations WHERE phone = ?`, phone).Scan(&linked); err != nil {
		t.Fatalf("read conversation: %v", err)
	}
	if linked != "" {
		t.Errorf("linked_order_id = %q, want it cleared so the new order links to its own bill", linked)
	}
}

// The other half of the same rule: while the linked order is genuinely open,
// adding items belongs on it. Clearing the link for every order would turn
// "one more pint" into a second bill.
func TestOpenLinkedOrderIsStillExtended(t *testing.T) {
	db := newAppendTestDB(t)

	if err := db.PersistOrder(&models.MasterOrder{
		OrderID:     "OPEN001",
		OrderType:   "DELIVERY",
		WorkspaceID: models.WorkspaceRestaurant,
		TableLabel:  "Delivery: No 2 Sabo Street, off Bolaji Bus Stop, Ipaja Ayobo, Lagos",
		Items: []models.OrderItem{{
			ItemID: "restaurant_water", Name: "Still Water (500ml)",
			Quantity: 2, UnitPrice: 3, EntityID: models.EntityRestaurant,
		}},
		Subtotal: 6,
		Tax:      0.6,
		Total:    6.6,
		Status:   models.OrderStatusPending,
	}); err != nil {
		t.Fatalf("persist open order: %v", err)
	}

	const phone = "2348000000002"
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations
			(phone, handling_state, staged_order_id, order_stage, linked_order_id, last_message_at)
		VALUES (?, 'AI_HANDLING', '', 'CONFIRMED', 'OPEN001', unixepoch())`, phone); err != nil {
		t.Fatalf("seed conversation: %v", err)
	}

	h := NewHandler(NewOrderService(NewInMemoryCatalog()), security.NewSecurityService(noopSecurityBridge{}), nil, nil, db)
	app := fiber.New()
	var (
		openOrder *models.MasterOrder
		probeErr  error
	)
	app.Get("/probe", func(c *fiber.Ctx) error {
		openOrder, _, probeErr = h.openStagedOrderForAI(c, &models.CreateOrderRequest{})
		return c.SendStatus(fiber.StatusOK)
	})
	if _, err := app.Test(httptest.NewRequest("GET", "/probe", nil)); err != nil {
		t.Fatalf("probe request: %v", err)
	}

	if probeErr != nil {
		t.Fatalf("unexpected error: %v", probeErr)
	}
	if openOrder == nil || openOrder.OrderID != "OPEN001" {
		t.Fatalf("open order = %v, want OPEN001 to be extended", openOrder)
	}

	var linked string
	if err := db.RawDB().QueryRow(`SELECT linked_order_id FROM ai_conversations WHERE phone = ?`, phone).Scan(&linked); err != nil {
		t.Fatalf("read conversation: %v", err)
	}
	if linked != "OPEN001" {
		t.Errorf("linked_order_id = %q, want OPEN001 kept while it is still open", linked)
	}
}
