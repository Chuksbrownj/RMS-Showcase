package server

import (
	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

type InventoryHandler struct {
	db database.DB
}

func NewInventoryHandler(db database.DB) *InventoryHandler {
	return &InventoryHandler{db: db}
}

func (h *InventoryHandler) List(c *fiber.Ctx) error {
	items, err := h.db.ListInventory()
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
	if item.ItemID != c.Params("itemID") {
		return fiber.NewError(fiber.StatusBadRequest, "item ID mismatch")
	}
	if err := h.db.UpsertInventory(item); err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, "inventory could not be saved")
	}
	return c.Status(fiber.StatusOK).JSON(item)
}

func (h *InventoryHandler) Delete(c *fiber.Ctx) error {
	if err := h.db.DeleteInventory(c.Params("itemID")); err != nil {
		return fiber.NewError(fiber.StatusNotFound, "inventory item could not be deleted")
	}
	return c.SendStatus(fiber.StatusNoContent)
}
