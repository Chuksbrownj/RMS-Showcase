package models

import "time"

type AuditLog struct {
	ID          string    `json:"id"`
	Timestamp   time.Time `json:"timestamp"`
	UserID      string    `json:"user_id"`
	UserName    string    `json:"user_name"`
	WorkspaceID string    `json:"workspace_id"`
	Action      string    `json:"action"`
	Details     string    `json:"details"`
	Severity    string    `json:"severity"` // HIGH, MEDIUM, LOW
}

type CreateAuditLogRequest struct {
	Action       string `json:"action"`
	Details      string `json:"details"`
	Severity     string `json:"severity"`
	Module       string `json:"module"`
	TargetEntity string `json:"target_entity"`
	Actor        string `json:"actor"`
}
