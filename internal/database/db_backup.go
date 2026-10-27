package database

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"
)

// StartBackupScheduler starts a goroutine that periodically backs up the SQLite database
// using the VACUUM INTO command, which safely creates a consistent copy without locking.
func (s *sqliteDB) StartBackupScheduler(interval time.Duration, backupDir string) error {
	if err := os.MkdirAll(backupDir, 0755); err != nil {
		return fmt.Errorf("failed to create backup directory: %w", err)
	}

	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		
		log.Printf("[DB-BACKUP] Scheduler started. Next backup in %v", interval)

		for {
			select {
			case <-s.syncDone:
				log.Println("[DB-BACKUP] Scheduler stopped.")
				return
			case <-ticker.C:
				timestamp := time.Now().Format("2006-01-02_15-04-05")
				backupFile := filepath.Join(backupDir, fmt.Sprintf("rms_backup_%s.db", timestamp))
				
				// Housekeeping: purge already-synced cloud records older than 7 days and stale idempotency keys
				_, _ = s.db.Exec(`DELETE FROM sync_queue WHERE synced = 1 AND created_at < unixepoch() - 604800`)
				_, _ = s.db.Exec(`DELETE FROM idempotency_keys WHERE created_at < datetime('now', '-7 days')`)

				// VACUUM INTO is a safe way to backup a live SQLite database
				query := fmt.Sprintf("VACUUM INTO '%s'", backupFile)
				
				// Perform without locking the struct mu so we don't block concurrent queries,
				// VACUUM INTO handles its own internal safety.
				_, err := s.db.Exec(query)
				if err != nil {
					log.Printf("[DB-BACKUP] Error during backup to %s: %v", backupFile, err)
				} else {
					log.Printf("[DB-BACKUP] Successfully created backup: %s", backupFile)
					s.cleanupOldBackups(backupDir)
				}
			}
		}
	}()

	return nil
}

// cleanupOldBackups keeps only the 10 most recent backups
func (s *sqliteDB) cleanupOldBackups(backupDir string) {
	files, err := filepath.Glob(filepath.Join(backupDir, "rms_backup_*.db"))
	if err != nil {
		log.Printf("[DB-BACKUP] Error globbing backups: %v", err)
		return
	}
	
	if len(files) <= 10 {
		return
	}
	
	for i := 0; i < len(files)-10; i++ {
		if err := os.Remove(files[i]); err != nil {
			log.Printf("[DB-BACKUP] Failed to delete old backup %s: %v", files[i], err)
		} else {
			log.Printf("[DB-BACKUP] Deleted old backup: %s", files[i])
		}
	}
}
