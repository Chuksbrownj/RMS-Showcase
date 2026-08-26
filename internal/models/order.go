package models

import "time"

type OrderSource string

const (
	SourceOnSitePOS       OrderSource = "ON_SITE_POS"
	SourceWaitstaffTablet OrderSource = "WAITSTAFF_TABLET"
	SourceQRCode          OrderSource = "QR_CODE"
	SourceWhatsAppMiniApp OrderSource = "WHATSAPP_MINI_APP"
)

type EntityID string

const (
	EntityBar        EntityID = "BAR"
	EntityGrill      EntityID = "GRILL"
	EntityRestaurant EntityID = "RESTAURANT"
)

type OrderStatus string

const (
	OrderStatusPending    OrderStatus = "PENDING"
	OrderStatusProcessing OrderStatus = "PROCESSING"
	OrderStatusFulfilled  OrderStatus = "FULFILLED"
	OrderStatusCancelled  OrderStatus = "CANCELLED"
)

type SubTicketStatus string

const (
	SubTicketPending   SubTicketStatus = "PENDING"
	SubTicketPreparing SubTicketStatus = "PREPARING"
	SubTicketReady     SubTicketStatus = "READY"
	SubTicketFulfilled SubTicketStatus = "FULFILLED"
)

type OrderItem struct {
	ItemID    string   `json:"item_id"`
	EntityID  EntityID `json:"entity_id"`
	Name      string   `json:"name"`
	UnitPrice float64  `json:"unit_price"`
	Quantity  int      `json:"quantity"`
	Notes     string   `json:"notes,omitempty"`
}

type SubTicket struct {
	SubTicketID   string          `json:"sub_ticket_id"`
	ParentOrderID string          `json:"parent_order_id"`
	EntityID      EntityID        `json:"entity_id"`
	Items         []OrderItem     `json:"items"`
	Status        SubTicketStatus `json:"status"`
	CreatedAt     time.Time       `json:"created_at"`
}

type MasterOrder struct {
	OrderID    string      `json:"order_id"`
	Source     OrderSource `json:"source"`
	TableID    string      `json:"table_id,omitempty"`
	Items      []OrderItem `json:"items"`
	SubTickets []SubTicket `json:"sub_tickets"`
	Subtotal   float64     `json:"subtotal"`
	Tax        float64     `json:"tax"`
	Total      float64     `json:"total"`
	Status     OrderStatus `json:"status"`
	CreatedAt  time.Time   `json:"created_at"`
}

type CreateOrderRequest struct {
	Source  OrderSource        `json:"source"`
	TableID string             `json:"table_id,omitempty"`
	Items   []OrderItemRequest `json:"items"`
}

type OrderItemRequest struct {
	ItemID   string   `json:"item_id"`
	EntityID EntityID `json:"entity_id"`
	Quantity int      `json:"quantity"`
	Notes    string   `json:"notes,omitempty"`
}
