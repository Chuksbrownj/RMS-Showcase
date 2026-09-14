package database

import (
	"log"
	"time"

	"github.com/google/uuid"
	"github.com/officialmsc/rms/internal/models"
)

// ListAuditLogs retrieves audit logs for a workspace with pagination.
func (s *sqliteDB) ListAuditLogs(workspaceID string, limit, offset int) ([]models.AuditLog, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var query string
	var args []interface{}

	if workspaceID == "" {
		// Global query
		query = `SELECT id, timestamp, user_id, user_name, workspace_id, action, details, severity 
		         FROM audit_logs 
		         ORDER BY timestamp DESC LIMIT ? OFFSET ?`
		args = []interface{}{limit, offset}
	} else {
		// Scoped query
		query = `SELECT id, timestamp, user_id, user_name, workspace_id, action, details, severity 
		         FROM audit_logs 
		         WHERE workspace_id = ? 
		         ORDER BY timestamp DESC LIMIT ? OFFSET ?`
		args = []interface{}{workspaceID, limit, offset}
	}

	rows, err := s.db.Query(query, args...)
	if err != nil {
		log.Printf("[DB] ListAuditLogs error: %v", err)
		return nil, err
	}
	defer rows.Close()

	var logs []models.AuditLog
	for rows.Next() {
		var l models.AuditLog
		// Note: The timestamp in SQLite might need parsing depending on how it's stored.
		// Assuming it's stored as a datetime string or similar compatible with driver.
		err := rows.Scan(
			&l.ID,
			&l.Timestamp,
			&l.UserID,
			&l.UserName,
			&l.WorkspaceID,
			&l.Action,
			&l.Details,
			&l.Severity,
		)
		if err != nil {
			log.Printf("[DB] ListAuditLogs scan error: %v", err)
			continue
		}
		logs = append(logs, l)
	}
	
	if err = rows.Err(); err != nil {
		return nil, err
	}

	return logs, nil
}

// RecordAuditLog inserts a new audit log entry.
func (s *sqliteDB) RecordAuditLog(userID, userName, workspaceID, action, details, severity string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	id := uuid.New().String()
	now := time.Now().UTC()

	_, err := s.db.Exec(`
		INSERT INTO audit_logs (id, timestamp, user_id, user_name, workspace_id, action, details, severity)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`, id, now, userID, userName, workspaceID, action, details, severity)

	if err != nil {
		log.Printf("[DB] RecordAuditLog error: %v", err)
		return err
	}

	return nil
}
