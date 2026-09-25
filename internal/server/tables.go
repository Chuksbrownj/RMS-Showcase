package server

import (
	"fmt"
	"log"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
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
	workspaceID := middleware.GetScopeWorkspaceID(c)

	zones, tables, err := h.db.GetTables(workspaceID)
	if err != nil {
		log.Printf("GetTables err: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to load tables"})
	}

	activeOrders, err := h.db.GetActiveOrders("", "", workspaceID)
	if err != nil {
		log.Printf("GetTables: get active orders err: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to load active orders"})
	}

	// Map active orders to tables
	tableOrders := make(map[string][]models.ActiveOrderSummary)
	for _, order := range activeOrders {
		if order.TableID == "" {
			continue
		}
		summary := models.ActiveOrderSummary{
			OrderID:  order.OrderID,
			Subtotal: order.Subtotal,
			Tax:      order.Tax,
			Total:    order.Total,
			Items:    order.Items,
		}
		tableOrders[order.TableID] = append(tableOrders[order.TableID], summary)
	}

	activeTables := make([]models.ActiveTable, 0, len(tables))
	for _, table := range tables {
		orders, hasOrders := tableOrders[table.ID]
		if !hasOrders {
			orders = []models.ActiveOrderSummary{}
		}

		var totalBalance float64
		for _, o := range orders {
			totalBalance += o.Total
		}

		activeTables = append(activeTables, models.ActiveTable{
			Table:        table,
			TotalBalance: totalBalance,
			ActiveOrders: orders,
		})
	}

	return c.JSON(fiber.Map{
		"zones":  zones,
		"tables": activeTables,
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

	scope := middleware.GetScope(c)
	if scope != nil && (payload.Status == "OCCUPIED" || payload.Status == "AVAILABLE") {
		action := "TABLE_LOCKED"
		if payload.Status == "AVAILABLE" {
			action = "TABLE_UNLOCKED"
		}
		actor := scope.UserName
		if actor == "" {
			actor = "System"
		}
		go h.db.RecordAuditLog(scope.UserID, actor, scope.WorkspaceScope, action, fmt.Sprintf(`{"module":"System [Tables]","target_entity":"Table %s","table_id":"%s","context":"Table status set to %s"}`, id, id, payload.Status), "LOW")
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

	workspaceID := middleware.GetScopeWorkspaceID(c)

	if err := h.db.UpdateTableLayout(payload.Tables, payload.Zones, workspaceID); err != nil {
		log.Printf("UpdateTableLayout err: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to update layout"})
	}
	return c.JSON(fiber.Map{"status": "ok"})
}
