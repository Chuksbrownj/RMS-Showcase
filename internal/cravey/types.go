package cravey

import "github.com/officialmsc/rms/internal/models"

const (
	DefaultAPIURL       = "https://cravey-api.example.com"
	DefaultAPIKey       = "replace-with-cravey-api-key"
	DefaultRestaurantID = "uj"
)

type Config struct {
	Enabled        bool   `json:"enabled"`
	APIURL         string `json:"api_url"`
	APIKey         string `json:"api_key"`
	RestaurantID   string `json:"restaurant_id"`
	OrderingPaused bool   `json:"ordering_paused"`
	PauseReason    string `json:"pause_reason"`
	LastMenuSyncAt string `json:"last_menu_sync_at,omitempty"`
	LastOrderSync  string `json:"last_order_sync_at,omitempty"`
	LastError      string `json:"last_error,omitempty"`
}

type OrderDispatcher interface {
	DispatchAIOrderToKitchen(order *models.MasterOrder)
	AnnounceOrderChanged(order *models.MasterOrder, reason string)
}

type RemoteCustomer struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Handle        string `json:"handle"`
	Email         string `json:"email"`
	EmailVerified bool   `json:"emailVerified"`
}

type RemoteOrderLine struct {
	ItemID    string  `json:"itemId"`
	Name      string  `json:"name"`
	Quantity  int64   `json:"quantity"`
	UnitPrice float64 `json:"unitPrice"`
}

type RemoteOrderEvent struct {
	Status    string `json:"status"`
	Note      string `json:"note"`
	CreatedAt string `json:"createdAt"`
}

type RemoteOrder struct {
	ID                string             `json:"id"`
	UserID            string             `json:"userId"`
	VenueID           string             `json:"venueId"`
	WorkspaceID       string             `json:"workspaceId"`
	Customer          RemoteCustomer     `json:"customer"`
	Lines             []RemoteOrderLine  `json:"lines"`
	Total             float64            `json:"total"`
	ExtraChargesTotal float64            `json:"extraChargesTotal"`
	Fulfillment       string             `json:"fulfillment"`
	TableLabel        string             `json:"tableLabel"`
	CustomerPhone     string             `json:"customerPhone"`
	Note              string             `json:"note"`
	PaymentMethod     string             `json:"paymentMethod"`
	PaymentStatus     string             `json:"paymentStatus"`
	PaymentReference  string             `json:"paymentReference"`
	ReceiptData       string             `json:"receiptData"`
	RMSOrderID        string             `json:"rmsOrderId"`
	ClaimCode         string             `json:"claimCode"`
	DriverName        string             `json:"driverName"`
	DriverPhone       string             `json:"driverPhone"`
	Address           string             `json:"address"`
	Status            string             `json:"status"`
	PlacedAt          string             `json:"placedAt"`
	PlacedLabel       string             `json:"placedLabel"`
	UpdatedAt         string             `json:"updatedAt"`
	Events            []RemoteOrderEvent `json:"events"`
}

type OnlineOrdersResponse struct {
	Restaurant struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"restaurant"`
	Count  int           `json:"count"`
	Orders []RemoteOrder `json:"orders"`
}

type MenuSyncItem struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	PriceNaira  int64  `json:"priceNaira"`
	WorkspaceID string `json:"workspaceId"`
	Category    string `json:"category"`
	Emoji       string `json:"emoji"`
	Description string `json:"description"`
	InStock     bool   `json:"inStock"`
	SortOrder   int    `json:"sortOrder"`
}

type BankSyncDetails struct {
	BankName      string `json:"bankName"`
	AccountName   string `json:"accountName"`
	AccountNumber string `json:"accountNumber"`
	Instructions  string `json:"instructions,omitempty"`
}

type MenuSyncRequest struct {
	Name                string                     `json:"name,omitempty"`
	Items               []MenuSyncItem             `json:"items"`
	Replace             bool                       `json:"replace"`
	BankName            string                     `json:"bankName,omitempty"`
	AccountName         string                     `json:"accountName,omitempty"`
	AccountNumber       string                     `json:"accountNumber,omitempty"`
	PaymentInstructions string                     `json:"paymentInstructions,omitempty"`
	WorkspaceBanks      map[string]BankSyncDetails `json:"workspaceBanks,omitempty"`
	OrderingPaused      bool                       `json:"orderingPaused"`
	OrderingPauseReason string                     `json:"orderingPauseReason"`
	TaxRate             float64                    `json:"taxRate"`
}

type StatusPatchRequest struct {
	Status            string   `json:"status"`
	Note              string   `json:"note,omitempty"`
	PaymentStatus     string   `json:"paymentStatus,omitempty"`
	DriverName        string   `json:"driverName,omitempty"`
	DriverPhone       string   `json:"driverPhone,omitempty"`
	Total             *float64 `json:"total,omitempty"`
	ExtraChargesTotal *float64 `json:"extraChargesTotal,omitempty"`
	RMSOrderID        string   `json:"rmsOrderId,omitempty"`
	ClaimCode         string   `json:"claimCode,omitempty"`
}

type StagedOrderView struct {
	CraveyOrderID     string               `json:"cravey_order_id"`
	RMSOrderID        string               `json:"rms_order_id"`
	OrderNumber       int                  `json:"order_number"`
	WorkspaceID       string               `json:"workspace_id"`
	OrderType         string               `json:"order_type"`
	Fulfillment       string               `json:"fulfillment"`
	TableLabel        string               `json:"table_label"`
	Address           string               `json:"address"`
	CustomerName      string               `json:"customer_name"`
	CustomerHandle    string               `json:"customer_handle"`
	CustomerEmail     string               `json:"customer_email"`
	CustomerPhone     string               `json:"customer_phone"`
	Note              string               `json:"note"`
	PaymentMethod     string               `json:"payment_method"`
	PaymentStatus     string               `json:"payment_status"`
	PaymentReference  string               `json:"payment_reference"`
	ReceiptData       string               `json:"receipt_data,omitempty"`
	ClaimCode         string               `json:"claim_code"`
	DriverName        string               `json:"driver_name"`
	DriverPhone       string               `json:"driver_phone"`
	RemoteStatus      string               `json:"remote_status"`
	RMSStatus         string               `json:"rms_status"`
	Paid              bool                 `json:"paid"`
	Items             []models.OrderItem   `json:"items"`
	ExtraCharges      []models.ExtraCharge `json:"extra_charges"`
	Subtotal          float64              `json:"subtotal"`
	Tax               float64              `json:"tax"`
	ExtraChargesTotal float64              `json:"extra_charges_total"`
	Total             float64              `json:"total"`
	Events            []RemoteOrderEvent   `json:"events"`
	PlacedAt          string               `json:"placed_at"`
	UpdatedAt         string               `json:"updated_at"`
	LastSyncError     string               `json:"last_sync_error,omitempty"`
}
