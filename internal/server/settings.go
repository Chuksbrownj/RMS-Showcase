package server

import (
	"encoding/json"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type SettingsHandler struct {
	db  database.DB
	hub *wshub.Hub
}

func NewSettingsHandler(db database.DB, hub *wshub.Hub) *SettingsHandler {
	return &SettingsHandler{db: db, hub: hub}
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

	h.hub.BroadcastSettingsUpdated(payload)

	return c.JSON(fiber.Map{"status": "success"})
}
