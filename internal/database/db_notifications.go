package database

import (
	"time"
	"fmt"

	"github.com/officialmsc/rms/internal/models"
)

// AddNotification inserts a new notification into the database.
func (s *sqliteDB) AddNotification(n *models.Notification) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	n.CreatedAt = time.Now().UTC().Format(time.RFC3339)
	query := `INSERT INTO notifications (id, type, message, target_id, action_context, workspace_id, severity, created_at)
			  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
	_, err := s.db.Exec(query, n.ID, n.Type, n.Message, n.TargetID, n.ActionContext, n.WorkspaceID, n.Severity, n.CreatedAt)
	if err != nil {
		return fmt.Errorf("failed to insert notification: %w", err)
	}

	return nil
}

// GetUnreadNotifications fetches notifications that have not been read by the user.
// It filters by workspaceID and role (e.g. only SUPERADMIN and MANAGER see "staff" manager overrides).
func (s *sqliteDB) GetUnreadNotifications(workspaceID, userID, role string) ([]models.Notification, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	// Logic:
	// A user sees a notification IF:
	// 1. It hasn't been read by them (not in notification_reads).
	// 2. AND it belongs to their workspace. A workspace-scoped user sees ONLY
	//    notifications stamped with that workspace — an unscoped row is venue-wide
	//    information reserved for global users, not something both Restaurant and
	//    Bar & Grill should see in their bell.
	// 3. AND (if type == "staff", user.role IN ('SUPERADMIN', 'MANAGER', 'ADMIN'))

	query := `
		SELECT n.id, n.type, n.message, n.target_id, n.action_context, n.workspace_id, n.severity, n.created_at
		FROM notifications n
		LEFT JOIN notification_reads nr ON n.id = nr.notification_id AND nr.user_id = ?
		WHERE nr.read_at IS NULL
	`

	var args []interface{}
	args = append(args, userID)

	// Filter by workspace. An empty workspaceID means the caller is global
	// (superadmin) and legitimately sees every workspace's notifications.
	if workspaceID != "" {
		query += ` AND n.workspace_id = ?`
		args = append(args, workspaceID)
	}

	// Filter by role for sensitive alerts
	if role != "SUPERADMIN" && role != "MANAGER" && role != "ADMIN" {
		query += ` AND n.type != 'staff'` // Regular staff don't see manager overrides
	}

	query += ` ORDER BY n.created_at DESC LIMIT 100`

	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, fmt.Errorf("query unread notifications: %w", err)
	}
	defer rows.Close()

	var result []models.Notification
	for rows.Next() {
		var n models.Notification
		if err := rows.Scan(&n.ID, &n.Type, &n.Message, &n.TargetID, &n.ActionContext, &n.WorkspaceID, &n.Severity, &n.CreatedAt); err != nil {
			return nil, err
		}
		result = append(result, n)
	}
	return result, nil
}

// MarkNotificationRead marks a specific notification as read for a specific user.
func (s *sqliteDB) MarkNotificationRead(notificationID, userID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	query := `INSERT OR IGNORE INTO notification_reads (notification_id, user_id, read_at) VALUES (?, ?, CURRENT_TIMESTAMP)`
	_, err := s.db.Exec(query, notificationID, userID)
	if err != nil {
		return fmt.Errorf("failed to mark notification as read: %w", err)
	}
	return nil
}
