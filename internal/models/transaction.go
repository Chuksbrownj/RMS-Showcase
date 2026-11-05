package models

type TransactionItem struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	Price    float64 `json:"price"`
	Quantity int     `json:"qty"`
	Subtotal float64 `json:"subtotal"`
	Entity   string  `json:"entity,omitempty"`
	Refunded bool    `json:"refunded,omitempty"`
}

type RefundRequest struct {
	RefundedItems []int  `json:"refundedItems"`
	RestockItems  []int  `json:"restockItems,omitempty"`
	ManagerName   string `json:"managerName"`
	ManagerPin    string `json:"managerPin"`
	Restock       bool   `json:"restock"`
	// IdempotencyKey is optional; the API also accepts the Idempotency-Key header.
	IdempotencyKey string `json:"idempotency_key,omitempty"`
}

type Transaction struct {
	ID             string `json:"id"`
	OrderID        string `json:"orderId"`
	PaymentBatchID string `json:"paymentBatchId,omitempty"`
	// IdempotencyKey is optional; the API also accepts the Idempotency-Key header.
	IdempotencyKey  string            `json:"idempotency_key,omitempty"`
	WorkspaceID     string            `json:"workspace_id"` // Settlement workspace
	PayerLabel      string            `json:"payerLabel,omitempty"`
	PayerIndex      int               `json:"payerIndex,omitempty"`
	Timestamp       int64             `json:"timestamp"` // Unix milliseconds
	Items           []TransactionItem `json:"items"`
	Subtotal        float64           `json:"subtotal"`
	Tax               float64           `json:"tax"`
	Total             float64           `json:"total"` // Legacy: strictly equals NetAmount for backward-compatible reporting
	GrossAllocation   float64           `json:"grossAllocation,omitempty"`
	DiscountAmount    float64           `json:"discountAmount,omitempty"`
	DiscountType      string            `json:"discountType,omitempty"`
	ExtraCharges      []ExtraCharge     `json:"extraCharges,omitempty"`
	ExtraChargesTotal float64           `json:"extraChargesTotal,omitempty"`
	NetAmount         float64           `json:"netAmount,omitempty"`
	AmountPaid      float64           `json:"amountPaid,omitempty"`
	CalculatedTip   float64           `json:"calculatedTip,omitempty"`
	PaymentMethod   string            `json:"paymentMethod"`
	OrderType       string            `json:"orderType"`
	Table           string            `json:"table"`
	ReceiptPrinted  bool              `json:"receiptPrinted"`
	Waiter          string            `json:"waiter"`
	ServerStaffID   string            `json:"serverStaffId"`
	ServerRole      string            `json:"serverRole"`
	Status          string            `json:"status,omitempty"`
	RefundedAmount  float64           `json:"refundedAmount,omitempty"`
	RefundLogs      string            `json:"refundLogs,omitempty"`
	ServerNotes     string            `json:"serverNotes,omitempty"`
}
