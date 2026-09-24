package models

type TableZone struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspace_id"`
	Name        string `json:"name"`
	CreatedAt   int64  `json:"created_at"`
	UpdatedAt   int64  `json:"updated_at"`
}

type Table struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspace_id"`
	ZoneID      string `json:"zone_id"`
	Name        string `json:"name"`      // label
	TableNumber int    `json:"tableNumber"`
	Capacity    int    `json:"capacity"`
	Status      string `json:"status"`    // AVAILABLE, OCCUPIED, etc.
	Shape       string `json:"shape"`
	X           int    `json:"x"`
	Y           int    `json:"y"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	Rotation    int    `json:"rotation"`
	Enabled     bool   `json:"enabled"`
	CreatedAt   int64  `json:"created_at"`
	UpdatedAt   int64  `json:"updated_at"`
}

type ActiveOrderSummary struct {
	OrderID  string      `json:"order_id"`
	Subtotal float64     `json:"subtotal"`
	Tax      float64     `json:"tax"`
	Total    float64     `json:"total"`
	Items    []OrderItem `json:"items"`
}

type ActiveTable struct {
	Table
	TotalBalance float64              `json:"total_balance"`
	ActiveOrders []ActiveOrderSummary `json:"active_orders"`
}
