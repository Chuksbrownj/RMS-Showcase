package orders

import (
	"fmt"
	"math"
	"math/rand"
	"strings"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

// generateOrderID returns a 6-character uppercase alphanumeric ID (e.g. "A3F2B1").
func generateOrderID() string {
	const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
	var sb strings.Builder
	for i := 0; i < 6; i++ {
		sb.WriteByte(chars[rand.Intn(len(chars))])
	}
	return sb.String()
}

const defaultTaxRate = 0.10

type PriceCatalog interface {
	GetUnitPrice(itemID string, entityID models.EntityID) (float64, error)
}

type ItemNameCatalog interface {
	GetItemName(itemID string) string
}

type OrderService struct {
	catalog PriceCatalog
	taxRate float64
}

func NewOrderService(catalog PriceCatalog) *OrderService {
	return &OrderService{catalog: catalog, taxRate: defaultTaxRate}
}

func (s *OrderService) CreateOrder(req models.CreateOrderRequest) (*models.MasterOrder, error) {
	if len(req.Items) == 0 {
		return nil, fmt.Errorf("order must contain at least one item")
	}

	// Validate workspace_id
	if req.WorkspaceID != "" && !models.IsValidWorkspace(req.WorkspaceID) {
		return nil, fmt.Errorf("invalid workspace_id: %s", req.WorkspaceID)
	}

	orderID := generateOrderID()
	now := time.Now().UTC()

	resolvedItems, subtotal, err := s.resolveItems(req.Items)
	if err != nil {
		return nil, err
	}

	tax := round2(subtotal * s.taxRate)
	total := round2(subtotal + tax)

	var status models.OrderStatus = models.OrderStatusPending
	var subTickets []models.SubTicket

	if req.OrderType == "WALK_IN" {
		status = models.OrderStatusFulfilled
	} else {
		subTickets = s.splitIntoSubTickets(orderID, req.WorkspaceID, resolvedItems, now)
	}

	order := &models.MasterOrder{
		OrderID:     orderID,
		WorkspaceID: req.WorkspaceID,
		Source:      req.Source,
		TableID:     req.TableID,
		Items:       resolvedItems,
		SubTickets:  subTickets,
		Subtotal:    subtotal,
		Tax:         tax,
		Total:       total,
		Status:      status,
		CreatedAt:   now,
	}

	return order, nil
}

func (s *OrderService) resolveItems(reqItems []models.OrderItemRequest) ([]models.OrderItem, float64, error) {
	items := make([]models.OrderItem, 0, len(reqItems))
	var subtotal float64

	for _, r := range reqItems {
		if r.Quantity <= 0 {
			return nil, 0, fmt.Errorf("item %q has invalid quantity", r.ItemID)
		}

		price, err := s.catalog.GetUnitPrice(r.ItemID, r.EntityID)
		if err != nil {
			return nil, 0, err
		}

		name := r.ItemID
		if named, ok := s.catalog.(ItemNameCatalog); ok {
			name = named.GetItemName(r.ItemID)
		}
		items = append(items, models.OrderItem{
			ItemID:    r.ItemID,
			EntityID:  r.EntityID,
			Name:      name,
			UnitPrice: price,
			Quantity:  r.Quantity,
			Notes:     r.Notes,
		})
		subtotal += price * float64(r.Quantity)
	}

	return items, round2(subtotal), nil
}

func (s *OrderService) splitIntoSubTickets(orderID string, workspaceID models.WorkspaceID, items []models.OrderItem, now time.Time) []models.SubTicket {
	// Group items by entity_id (fulfillment station).
	// Exclusive items (product_group == EXCLUSIVE) are routed to KITCHEN entity.
	grouped := make(map[models.EntityID][]models.OrderItem)
	for _, item := range items {
		eid := item.EntityID
		// Route exclusive items to Kitchen fulfillment
		if item.ProductGroup == models.ProductGroupExclusive {
			eid = models.EntityKitchen
		}
		grouped[eid] = append(grouped[eid], item)
	}

	tickets := make([]models.SubTicket, 0, len(grouped))
	for entityID, entityItems := range grouped {
		tickets = append(tickets, models.SubTicket{
			SubTicketID:     fmt.Sprintf("sub_%s", generateOrderID()),
			ParentOrderID:   orderID,
			EntityID:        entityID,
			OriginWorkspace: workspaceID,
			Items:           entityItems,
			Status:          models.SubTicketPending,
			CreatedAt:       now,
		})
	}
	return tickets
}

func (s *OrderService) AppendItemsToOrder(order *models.MasterOrder, reqItems []models.OrderItemRequest) (*models.MasterOrder, []models.SubTicket, error) {
	if len(reqItems) == 0 {
		return nil, nil, fmt.Errorf("must provide items to append")
	}

	now := time.Now().UTC()

	resolvedItems, addedSubtotal, err := s.resolveItems(reqItems)
	if err != nil {
		return nil, nil, err
	}

	newSubTickets := s.splitIntoSubTickets(order.OrderID, order.WorkspaceID, resolvedItems, now)

	order.Items = append(order.Items, resolvedItems...)
	order.SubTickets = append(order.SubTickets, newSubTickets...)
	
	order.Subtotal = round2(order.Subtotal + addedSubtotal)
	order.Tax = round2(order.Subtotal * s.taxRate)
	order.Total = round2(order.Subtotal + order.Tax)

	return order, newSubTickets, nil
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}
