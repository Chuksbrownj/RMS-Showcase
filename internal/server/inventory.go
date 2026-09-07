package server

import (
	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type InventoryHandler struct {
	db  database.DB
	hub *wshub.Hub
}

func NewInventoryHandler(db database.DB, hub *wshub.Hub) *InventoryHandler {
	return &InventoryHandler{db: db, hub: hub}
}

func (h *InventoryHandler) List(c *fiber.Ctx) error {
	// Extract scope from context
	scope := middleware.GetScope(c)
	if scope == nil {
		return fiber.NewError(fiber.StatusUnauthorized, "no scope context")
	}

	// Use scope-aware query
	items, err := h.db.ListInventoryScoped(scope.WorkspaceScope, scope.IsKitchen)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "inventory could not be loaded")
	}
	return c.JSON(fiber.Map{"items": items})
}

func (h *InventoryHandler) Upsert(c *fiber.Ctx) error {
	var item models.InventoryRecord
	if err := c.BodyParser(&item); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid inventory payload")
	}
	paramID := c.Params("itemID")
	if item.ItemID == "" {
		item.ItemID = paramID
	}
	if item.ItemID != paramID {
		return fiber.NewError(fiber.StatusBadRequest, "item ID mismatch")
	}
	if err := h.db.UpsertInventory(item); err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, "inventory could not be saved: "+err.Error())
	}
	
	h.hub.BroadcastInventoryUpdated(item)

	return c.Status(fiber.StatusOK).JSON(item)
}

func (h *InventoryHandler) Delete(c *fiber.Ctx) error {
	if err := h.db.DeleteInventory(c.Params("itemID")); err != nil {
		return fiber.NewError(fiber.StatusNotFound, "inventory item could not be deleted")
	}

	h.hub.BroadcastInventoryUpdated(fiber.Map{"deleted_item_id": c.Params("itemID")})

	return c.SendStatus(fiber.StatusNoContent)
}
