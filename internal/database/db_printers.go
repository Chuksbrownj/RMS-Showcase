package database

import (
	"database/sql"
	"fmt"
	"github.com/officialmsc/rms/internal/models"
)

func (s *sqliteDB) SavePrinter(p models.PrinterConfig) error {
	query := `
		INSERT INTO printers (id, workspace_id, name, transport, address, port, is_default, enabled, role)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			workspace_id=excluded.workspace_id,
			name=excluded.name,
			transport=excluded.transport,
			address=excluded.address,
			port=excluded.port,
			is_default=excluded.is_default,
			enabled=excluded.enabled,
			role=excluded.role
	`
	_, err := s.db.Exec(query, p.ID, p.WorkspaceID, p.Name, p.Transport, p.Address, p.Port, p.IsDefault, p.Enabled, p.Role)
	return err
}

func (s *sqliteDB) GetPrinter(id string) (models.PrinterConfig, error) {
	var p models.PrinterConfig
	query := `SELECT id, workspace_id, name, transport, address, port, is_default, enabled, role FROM printers WHERE id = ?`
	row := s.db.QueryRow(query, id)
	err := row.Scan(&p.ID, &p.WorkspaceID, &p.Name, &p.Transport, &p.Address, &p.Port, &p.IsDefault, &p.Enabled, &p.Role)
	if err == sql.ErrNoRows {
		return p, fmt.Errorf("printer not found")
	}
	return p, err
}

func (s *sqliteDB) GetPrintersByWorkspace(workspaceID string) ([]models.PrinterConfig, error) {
	query := `SELECT id, workspace_id, name, transport, address, port, is_default, enabled, role FROM printers WHERE workspace_id = ?`
	rows, err := s.db.Query(query, workspaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var printers []models.PrinterConfig
	for rows.Next() {
		var p models.PrinterConfig
		if err := rows.Scan(&p.ID, &p.WorkspaceID, &p.Name, &p.Transport, &p.Address, &p.Port, &p.IsDefault, &p.Enabled, &p.Role); err != nil {
			return nil, err
		}
		printers = append(printers, p)
	}
	return printers, rows.Err()
}

func (s *sqliteDB) ListPrintersConfig() ([]models.PrinterConfig, error) {
	query := `SELECT id, workspace_id, name, transport, address, port, is_default, enabled, role FROM printers`
	rows, err := s.db.Query(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var printers []models.PrinterConfig
	for rows.Next() {
		var p models.PrinterConfig
		if err := rows.Scan(&p.ID, &p.WorkspaceID, &p.Name, &p.Transport, &p.Address, &p.Port, &p.IsDefault, &p.Enabled, &p.Role); err != nil {
			return nil, err
		}
		printers = append(printers, p)
	}
	if printers == nil {
		printers = make([]models.PrinterConfig, 0)
	}
	return printers, rows.Err()
}

func (s *sqliteDB) UpdatePrinter(p models.PrinterConfig) error {
	query := `
		UPDATE printers SET
			workspace_id = ?,
			name = ?,
			transport = ?,
			address = ?,
			port = ?,
			is_default = ?,
			enabled = ?,
			role = ?
		WHERE id = ?
	`
	_, err := s.db.Exec(query, p.WorkspaceID, p.Name, p.Transport, p.Address, p.Port, p.IsDefault, p.Enabled, p.Role, p.ID)
	return err
}

func (s *sqliteDB) DeletePrinter(id string) error {
	query := `DELETE FROM printers WHERE id = ?`
	_, err := s.db.Exec(query, id)
	return err
}
