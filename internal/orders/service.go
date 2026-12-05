package orders

import (
	"crypto/rand"
	"fmt"
	"math"
	"math/big"
	"strings"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

// generateOrderID returns a 6-character uppercase alphanumeric ID (e.g. "A3F2B1").
func generateOrderID() string {
	const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
	const length = 6
	var sb strings.Builder
	for i := 0; i < length; i++ {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(chars))))
		if err != nil {
			// Fallback to timestamp-based ID if crypto/rand fails
			return fmt.Sprintf("ORD%d", time.Now().UnixNano())
		}
		sb.WriteByte(chars[n.Int64()])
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

func (s *OrderService) CreateOrder(req models.CreateOrderRequest, taxRate float64) (*models.MasterOrder, error) {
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

	tax := round2(subtotal * taxRate)
	extraTotal := round2(req.ExtraChargesTotal)
	total := round2(subtotal + tax + extraTotal)

	var status models.OrderStatus = models.OrderStatusPending
	var subTickets []models.SubTicket

	orderNumber := req.OrderNumber
	if orderNumber == 0 {
		orderNumber = 101 // Fallback
	}

	if req.OrderType == "WALK_IN" || req.OrderType == "DELIVERY" {
		status = models.OrderStatusFulfilled
	} else {
		subTickets = s.splitIntoSubTickets(orderID, req.WorkspaceID, req.TableID, req.TableLabel, orderNumber, resolvedItems, now)
	}

	order := &models.MasterOrder{
		OrderID:           orderID,
		OrderNumber:       orderNumber,
		OrderType:         req.OrderType,
		WorkspaceID:       req.WorkspaceID,
		Source:            req.Source,
		TableID:           req.TableID,
		TableLabel:        req.TableLabel,
		Guests:            req.Guests,
		WaiterName:        req.WaiterName,
		Items:             resolvedItems,
		SubTickets:        subTickets,
		Subtotal:          subtotal,
		Tax:               tax,
		ExtraCharges:      req.ExtraCharges,
		ExtraChargesTotal: extraTotal,
		Total:             total,
		Status:            status,
		ServerNotes:       req.ServerNotes,
		CreatedAt:         now,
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
			ItemID:       r.ItemID,
			EntityID:     r.EntityID,
			ProductGroup: r.ProductGroup,
			Name:         name,
			UnitPrice:    price,
			Quantity:     r.Quantity,
			Notes:        r.Notes,
			Printed:      r.Printed,
		})
		subtotal += price * float64(r.Quantity)
	}

	return items, round2(subtotal), nil
}

func (s *OrderService) splitIntoSubTickets(orderID string, workspaceID models.WorkspaceID, tableID, tableLabel string, orderNumber int, items []models.OrderItem, now time.Time) []models.SubTicket {
	return nil
}

func (s *OrderService) AppendItemsToOrder(order *models.MasterOrder, reqItems []models.OrderItemRequest, taxRate float64) (*models.MasterOrder, []models.SubTicket, error) {
	if len(reqItems) == 0 {
		return nil, nil, fmt.Errorf("must provide items to append")
	}

	now := time.Now().UTC()

	resolvedItems, addedSubtotal, err := s.resolveItems(reqItems)
	if err != nil {
		return nil, nil, err
	}

	newSubTickets := s.splitIntoSubTickets(order.OrderID, order.WorkspaceID, order.TableID, order.TableLabel, order.OrderNumber, resolvedItems, now)

	order.Items = append(order.Items, resolvedItems...)
	order.SubTickets = append(order.SubTickets, newSubTickets...)

	order.Subtotal = round2(order.Subtotal + addedSubtotal)
	order.Tax = round2(order.Subtotal * taxRate)
	order.Total = round2(order.Subtotal + order.Tax + order.ExtraChargesTotal)

	return order, newSubTickets, nil
}

func (s *OrderService) UpdateOrderItems(order *models.MasterOrder, newItems []models.OrderItemRequest, taxRate float64) (*models.MasterOrder, []models.SubTicket, []models.OrderItem, error) {
	if len(newItems) == 0 {
		return nil, nil, nil, fmt.Errorf("must provide items to update")
	}

	now := time.Now().UTC()

	type ItemKey struct {
		ID    string
		Notes string
	}

	oldTotals := make(map[ItemKey]int)
	for _, item := range order.Items {
		k := ItemKey{ID: item.ItemID, Notes: item.Notes}
		oldTotals[k] += item.Quantity
	}

	resolvedNewItems, newSubtotal, err := s.resolveItems(newItems)
	if err != nil {
		return nil, nil, nil, err
	}

	newTotals := make(map[ItemKey]int)
	for _, item := range resolvedNewItems {
		k := ItemKey{ID: item.ItemID, Notes: item.Notes}
		newTotals[k] += item.Quantity
	}

	var diffItems []models.OrderItem

	for k, newQty := range newTotals {
		oldQty := oldTotals[k]
		diff := newQty - oldQty
		if diff != 0 {
			var details models.OrderItem
			for _, ri := range resolvedNewItems {
				if ri.ItemID == k.ID && ri.Notes == k.Notes {
					details = ri
					break
				}
			}
			details.Quantity = diff
			diffItems = append(diffItems, details)
		}
	}

	for k, oldQty := range oldTotals {
		if _, exists := newTotals[k]; !exists {
			diff := -oldQty
			var details models.OrderItem
			for _, oi := range order.Items {
				if oi.ItemID == k.ID && oi.Notes == k.Notes {
					details = oi
					break
				}
			}
			details.Quantity = diff
			diffItems = append(diffItems, details)
		}
	}

	var newSubTickets []models.SubTicket
	if len(diffItems) > 0 {
		newSubTickets = s.splitIntoSubTickets(order.OrderID, order.WorkspaceID, order.TableID, order.TableLabel, order.OrderNumber, diffItems, now)
	}

	order.Items = resolvedNewItems
	if len(newSubTickets) > 0 {
		order.SubTickets = append(order.SubTickets, newSubTickets...)
	}

	order.Subtotal = round2(newSubtotal)
	order.Tax = round2(order.Subtotal * taxRate)
	order.Total = round2(order.Subtotal + order.Tax + order.ExtraChargesTotal)

	return order, newSubTickets, diffItems, nil
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}
