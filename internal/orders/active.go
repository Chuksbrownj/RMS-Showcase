package orders

import (
	"log"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/middleware"
)

// GetActiveOrders fetches pending walk-in and dine-in orders based on workspace and table
func (h *Handler) GetActiveOrders(c *fiber.Ctx) error {
	workspaceID := middleware.GetScopeWorkspaceID(c)
	if workspaceID == "" {
		if val, ok := c.Locals("workspace_id").(string); ok {
			workspaceID = val
		}
	}
	tableID := c.Query("table_id")
	orderType := c.Query("order_type")

	orders, err := h.db.GetActiveOrders(tableID, orderType, workspaceID)
	if err != nil {
		log.Printf("GetActiveOrders err: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to fetch active orders"})
	}

	return c.JSON(fiber.Map{
		"orders": orders,
	})
}
