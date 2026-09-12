package server

import (
	"log"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

type TableHandler struct {
	db database.DB
}

func NewTableHandler(db database.DB) *TableHandler {
	return &TableHandler{db: db}
}

// GetTables returns the tables and zones scoped to the user's workspace
func (h *TableHandler) GetTables(c *fiber.Ctx) error {
	workspaceID := ""
	if val, ok := c.Locals("workspace_id").(string); ok {
		workspaceID = val
	}

	zones, tables, err := h.db.GetTables(workspaceID)
	if err != nil {
		log.Printf("GetTables err: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to load tables"})
	}

	return c.JSON(fiber.Map{
		"zones":  zones,
		"tables": tables,
	})
}

// UpdateTableStatus atomic update
func (h *TableHandler) UpdateTableStatus(c *fiber.Ctx) error {
	id := c.Params("id")
	// Verify workspace scope in real production, for now just update
	var payload struct {
		Status string `json:"status"`
	}
	if err := c.BodyParser(&payload); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid payload"})
	}

	if err := h.db.UpdateTableStatus(id, payload.Status); err != nil {
		log.Printf("UpdateTableStatus err: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to update table"})
	}

	return c.JSON(fiber.Map{"status": "ok"})
}

// UpdateTableLayout batch update
func (h *TableHandler) UpdateTableLayout(c *fiber.Ctx) error {
	var payload struct {
		Tables []models.Table     `json:"tables"`
		Zones  []models.TableZone `json:"zones"`
	}
	if err := c.BodyParser(&payload); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid payload"})
	}

	workspaceID := ""
	if val, ok := c.Locals("workspace_id").(string); ok {
		workspaceID = val
	}

	if err := h.db.UpdateTableLayout(payload.Tables, payload.Zones, workspaceID); err != nil {
		log.Printf("UpdateTableLayout err: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to update layout"})
	}
	return c.JSON(fiber.Map{"status": "ok"})
}
