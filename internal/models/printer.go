package models

const (
	TransportProxy = "PROXY"
)

type PrinterConfig struct {
	ID            string `json:"id"`
	WorkspaceID   string `json:"workspace_id"`
	Name          string `json:"name"`
	Transport     string `json:"transport"`  // "BLUETOOTH", "WIFI", "USB", "PROXY"
	Address       string `json:"address"`    // Bluetooth COM port/Name, or IP address, or USB printer name
	Port          int    `json:"port"`       // Only for WIFI
	IsDefault     bool   `json:"is_default"` // For fallback routing
	Enabled       bool   `json:"enabled"`
	Role          string `json:"role"`                      // "RECEIPT", "KITCHEN", "GRILL"
	ProxyClientID string `json:"proxy_client_id,omitempty"` // ID of the client proxy tunnel for this printer
}

type PrintJobStatus string

const (
	PrintJobStatusPending   PrintJobStatus = "PENDING"
	PrintJobStatusPrinting  PrintJobStatus = "PRINTING"
	PrintJobStatusCompleted PrintJobStatus = "COMPLETED"
	PrintJobStatusFailed    PrintJobStatus = "FAILED_QUEUED"
)

type PrintJob struct {
	ID           string         `json:"id"`
	OrderID      string         `json:"order_id"`
	WorkspaceID  string         `json:"workspace_id"`
	PrinterID    string         `json:"printer_id"`
	ItemsSummary string         `json:"items_summary"`
	Payload      []byte         `json:"-"` // Not sent to frontend
	Status       PrintJobStatus `json:"status"`
	ErrorMessage string         `json:"error_message,omitempty"`
	Attempts     int            `json:"attempts,omitempty"`
	NextRetryAt  int64          `json:"next_retry_at,omitempty"`
	CreatedAt    int64          `json:"created_at"`
	UpdatedAt    int64          `json:"updated_at"`
}
