package models

type PrinterConfig struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspace_id"`
	Name        string `json:"name"`
	Transport   string `json:"transport"` // "BLUETOOTH" or "WIFI"
	Address     string `json:"address"`   // Bluetooth COM port/Name, or IP address
	Port        int    `json:"port"`      // Only for WIFI
	IsDefault   bool   `json:"is_default"` // For fallback routing
	Enabled     bool   `json:"enabled"`
}
