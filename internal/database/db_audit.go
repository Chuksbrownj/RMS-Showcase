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

	logs := []models.AuditLog{}
	for rows.Next() {
		var l models.AuditLog
		var tsStr string
		err := rows.Scan(
			&l.ID,
			&tsStr,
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
		
		formats := []string{
			"2006-01-02 15:04:05.999999999 -0700 MST",
			time.RFC3339Nano,
			time.RFC3339,
			"2006-01-02T15:04:05.999999999Z",
			"2006-01-02 15:04:05.999999999+00:00",
			"2006-01-02 15:04:05",
		}
		var t time.Time
		for _, f := range formats {
			if parsed, err2 := time.Parse(f, tsStr); err2 == nil {
				t = parsed
				break
			}
		}
		if t.IsZero() {
			log.Printf("[DB] ListAuditLogs: unparseable timestamp %q", tsStr)
		}
		l.Timestamp = t
		
		logs = append(logs, l)
	}
	
	if err = rows.Err(); err != nil {
		return nil, err
	}

	return logs, nil
}

// CountAuditLogs retrieves the total number of audit logs for a workspace.
func (s *sqliteDB) CountAuditLogs(workspaceID string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var count int
	var err error

	if workspaceID == "" {
		err = s.db.QueryRow(`SELECT COUNT(*) FROM audit_logs`).Scan(&count)
	} else {
		err = s.db.QueryRow(`SELECT COUNT(*) FROM audit_logs WHERE workspace_id = ?`, workspaceID).Scan(&count)
	}

	if err != nil {
		log.Printf("[DB] CountAuditLogs error: %v", err)
		return 0, err
	}

	return count, nil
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

// ClearAuditLogs deletes all audit log entries.
func (s *sqliteDB) ClearAuditLogs() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	_, err := s.db.Exec(`DELETE FROM audit_logs`)
	if err != nil {
		log.Printf("[DB] ClearAuditLogs error: %v", err)
		return err
	}
	return nil
}
