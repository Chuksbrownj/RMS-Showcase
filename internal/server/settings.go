package server

import (
	"encoding/json"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
)

type SettingsHandler struct {
	db database.DB
}

func NewSettingsHandler(db database.DB) *SettingsHandler {
	return &SettingsHandler{db: db}
}

func (h *SettingsHandler) GetSettings(c *fiber.Ctx) error {
	settings, err := h.db.GetSettings()
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to get settings")
	}
	return c.JSON(settings)
}

func (h *SettingsHandler) UpdateSettings(c *fiber.Ctx) error {
	var payload map[string]string
	if err := c.BodyParser(&payload); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}

	if err := h.db.UpdateSettings(payload); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to update settings")
	}
	return c.JSON(fiber.Map{"status": "success"})
}
