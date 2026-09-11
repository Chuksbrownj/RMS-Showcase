package models

// Notification represents a generic system alert to be shown to the user.
type Notification struct {
	ID            string `json:"id"`
	Type          string `json:"type"`          // "inventory", "order", "staff", "system", "hardware"
	Message       string `json:"message"`
	TargetID      string `json:"targetId"`
	ActionContext string `json:"actionContext"`
	WorkspaceID   string `json:"workspaceId"`   // Empty string indicates global scope
	Severity      string `json:"severity"`      // "INFO", "WARNING", "CRITICAL"
	CreatedAt     string `json:"createdAt"`
}

// NotificationRead tracks whether a user has read a specific notification.
type NotificationRead struct {
	NotificationID string `json:"notificationId"`
	UserID         string `json:"userId"`
	ReadAt         string `json:"readAt"`
}
