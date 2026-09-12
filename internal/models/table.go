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
	Enabled     bool   `json:"enabled"`
	CreatedAt   int64  `json:"created_at"`
	UpdatedAt   int64  `json:"updated_at"`
}
