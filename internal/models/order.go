package models

import "time"

type OrderSource string

const (
	SourceOnSitePOS       OrderSource = "ON_SITE_POS"
	SourceWaitstaffTablet OrderSource = "WAITSTAFF_TABLET"
	SourceQRCode          OrderSource = "QR_CODE"
	SourceWhatsAppMiniApp OrderSource = "WHATSAPP_MINI_APP"
	SourceCraveyApp       OrderSource = "CRAVEY_APP"
)

type EntityID string

const (
	EntityBar        EntityID = "BAR"
	EntityGrill      EntityID = "GRILL"
	EntityRestaurant EntityID = "RESTAURANT"
	EntityKitchen    EntityID = "KITCHEN" // Exclusive item fulfillment station
)

type OrderStatus string

const (
	OrderStatusStaged     OrderStatus = "AI_STAGED"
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
	SubTicketCancelled SubTicketStatus = "CANCELLED"
	SubTicketRejected  SubTicketStatus = "REJECTED"
)

type ExtraCharge struct {
	ID     string  `json:"id,omitempty"`
	Name   string  `json:"name"`
	Type   string  `json:"type,omitempty"` // "fixed" | "percent"
	Amount float64 `json:"amount"`
}

type OrderItem struct {
	ItemID       string       `json:"item_id"`
	EntityID     EntityID     `json:"entity_id"`
	ProductGroup ProductGroup `json:"product_group,omitempty"`
	Name         string       `json:"name"`
	UnitPrice    float64      `json:"unit_price"`
	Quantity     int          `json:"quantity"`
	Discount     float64      `json:"discount,omitempty"`
	Notes        string       `json:"notes,omitempty"`
	Printed      bool         `json:"printed"`
}

type SubTicket struct {
	SubTicketID      string          `json:"sub_ticket_id"`
	ParentOrderID    string          `json:"parent_order_id"`
	TableID          string          `json:"table_id,omitempty"`
	TableLabel       string          `json:"table_label,omitempty"`
	OrderNumber      int             `json:"order_number,omitempty"`
	EntityID         EntityID        `json:"entity_id"`
	OriginWorkspace  WorkspaceID     `json:"origin_workspace,omitempty"`
	TargetPrinterIDs []string        `json:"target_printer_ids,omitempty"`
	Items            []OrderItem     `json:"items"`
	Status           SubTicketStatus `json:"status"`
	CreatedAt        time.Time       `json:"created_at"`
}

type MasterOrder struct {
	OrderID           string        `json:"order_id"`
	OrderNumber       int           `json:"order_number"`
	OrderType         string        `json:"order_type"` // DINE_IN, WALK_IN
	WorkspaceID       WorkspaceID   `json:"workspace_id"`
	Source            OrderSource   `json:"source"`
	TableID           string        `json:"table_id,omitempty"`
	TableLabel        string        `json:"table_label,omitempty"`
	Guests            int           `json:"guests,omitempty"`
	WaiterName        string        `json:"waiter_name,omitempty"`
	Items             []OrderItem   `json:"items"`
	SubTickets        []SubTicket   `json:"sub_tickets"`
	Subtotal          float64       `json:"subtotal"`
	Tax               float64       `json:"tax"`
	ExtraCharges      []ExtraCharge `json:"extra_charges,omitempty"`
	ExtraChargesTotal float64       `json:"extra_charges_total,omitempty"`
	Total             float64       `json:"total"`
	Status            OrderStatus   `json:"status"`
	IsPaid            bool          `json:"is_paid,omitempty"`
	ServerNotes       string        `json:"server_notes,omitempty"`
	InventoryDeducted bool          `json:"inventory_deducted,omitempty"`
	CreatedAt         time.Time     `json:"created_at"`
}

type CreateOrderRequest struct {
	OrderID        string      `json:"order_id"`
	OrderNumber    int         `json:"order_number,omitempty"`
	IdempotencyKey string      `json:"idempotency_key"`
	WorkspaceID    WorkspaceID `json:"workspace_id"`
	// Venue / Workspace let the AI assistant state which side of the house the
	// guest is on. The prebuilt agent's struct is `{items, table}` and sends
	// neither today; both are accepted so an updated build works without needing
	// a server change. See aiWorkspaceForItems.
	Venue             string             `json:"venue,omitempty"`
	Workspace         string             `json:"workspace,omitempty"`
	Source            OrderSource        `json:"source"`
	OrderType         string             `json:"order_type"`
	TableID           string             `json:"table_id,omitempty"`
	Table             string             `json:"table,omitempty"` // AI Agent sends this
	TableLabel        string             `json:"table_label,omitempty"`
	Guests            int                `json:"guests,omitempty"`
	WaiterName        string             `json:"waiter_name,omitempty"`
	DeferInventory    bool               `json:"defer_inventory,omitempty"`
	ExtraCharges      []ExtraCharge      `json:"extra_charges,omitempty"`
	ExtraChargesTotal float64            `json:"extra_charges_total,omitempty"`
	ServerNotes       string             `json:"server_notes,omitempty"`
	Items             []OrderItemRequest `json:"items"`
}

type OrderItemRequest struct {
	ItemID    string `json:"item_id"`
	ItemIDAlt string `json:"itemID,omitempty"` // AI Agent sends this
	// ID and Name are further aliases, accepted because the menu hands the
	// assistant an item's identifier as "id" and its label as "name", and the
	// order request wants "itemID". The model has to bridge that gap itself, and
	// when it mis-picks the field the guest is told the order could not be
	// placed at all. Refusing on a field name is not worth losing the sale.
	ID   string `json:"id,omitempty"`
	Name string `json:"name,omitempty"`

	EntityID     EntityID     `json:"entity_id"`
	ProductGroup ProductGroup `json:"product_group,omitempty"`
	Quantity     int          `json:"quantity"`
	Discount     float64      `json:"discount,omitempty"`
	Notes        string       `json:"notes,omitempty"`
	Printed      bool         `json:"printed"`
}

type InventoryRecord struct {
	ItemID            string       `json:"item_id"`
	EntityID          string       `json:"entity_id"`
	ProductGroup      ProductGroup `json:"product_group"`
	MenuSegment       string       `json:"menu_segment,omitempty"`
	Name              string       `json:"name"`
	Quantity          float64      `json:"quantity"`
	Unit              string       `json:"unit"`
	LowStockThreshold float64      `json:"low_stock_threshold"`
	SKU               string       `json:"sku"`
	CostPriceCents    int64        `json:"cost_price_cents"`
	SellingPriceCents int64        `json:"selling_price_cents"`
	Image             string       `json:"image"`
	IsRawIngredient   bool         `json:"is_raw_ingredient"`
	RecipeJSON        string       `json:"recipe_json"`
	WorkspaceID       string       `json:"workspace_id"`
	LastRestocked     string       `json:"last_restocked"`
}

// Staff / Employee models

type StaffEmployee struct {
	ID                    string  `json:"id"`
	Name                  string  `json:"name"`
	Role                  string  `json:"role"`
	Pin                   string  `json:"pin,omitempty"`
	Email                 string  `json:"email"`
	Phone                 string  `json:"phone"`
	PayType               string  `json:"payType"`
	HourlyWage            float64 `json:"hourlyWage"`
	StartDate             string  `json:"startDate"`
	DateOfBirth           string  `json:"dateOfBirth"`
	Address               string  `json:"address"`
	EmergencyContactName  string  `json:"emergencyContactName"`
	EmergencyContactPhone string  `json:"emergencyContactPhone"`
	Avatar                string  `json:"avatar"`
	Status                string  `json:"status"`
	FingerprintID         int     `json:"fingerprintId"`
	FingerprintTemplate   string  `json:"fingerprint_template,omitempty"`
	WorkspaceID           string  `json:"workspace_id"` // Empty = global (all workspaces)
	IsCashManager         bool    `json:"is_cash_manager"`
}

type CreateStaffPayload struct {
	Name                  string  `json:"name"`
	Role                  string  `json:"role"`
	Pin                   string  `json:"pin"`
	Email                 string  `json:"email"`
	Phone                 string  `json:"phone"`
	PayType               string  `json:"payType"`
	HourlyWage            float64 `json:"hourlyWage"`
	StartDate             string  `json:"startDate"`
	DateOfBirth           string  `json:"dateOfBirth"`
	Address               string  `json:"address"`
	EmergencyContactName  string  `json:"emergencyContactName"`
	EmergencyContactPhone string  `json:"emergencyContactPhone"`
	FingerprintID         int     `json:"fingerprintId"`
	FingerprintTemplate   string  `json:"fingerprint_template,omitempty"`
	WorkspaceID           string  `json:"workspace_id"`
	IsCashManager         bool    `json:"is_cash_manager"`
}

type UpdateStaffPayload struct {
	Name                  string   `json:"name,omitempty"`
	Role                  string   `json:"role,omitempty"`
	Pin                   string   `json:"pin,omitempty"`
	Email                 string   `json:"email,omitempty"`
	Phone                 string   `json:"phone,omitempty"`
	PayType               string   `json:"payType,omitempty"`
	HourlyWage            *float64 `json:"hourlyWage,omitempty"`
	StartDate             string   `json:"startDate,omitempty"`
	DateOfBirth           string   `json:"dateOfBirth,omitempty"`
	Address               string   `json:"address,omitempty"`
	EmergencyContactName  string   `json:"emergencyContactName,omitempty"`
	EmergencyContactPhone string   `json:"emergencyContactPhone,omitempty"`
	Status                string   `json:"status,omitempty"`
	FingerprintID         *int     `json:"fingerprintId,omitempty"` // pointer to allow 0
	FingerprintTemplate   string   `json:"fingerprint_template,omitempty"`
	WorkspaceID           *string  `json:"workspace_id"`
	IsCashManager         *bool    `json:"is_cash_manager,omitempty"`
}
