package license

import (
	"strings"

	"github.com/gofiber/fiber/v2"
)

type Handler struct {
	svc *Service
}

func NewHandler(svc *Service) *Handler {
	return &Handler{svc: svc}
}

func (h *Handler) GetStatus(c *fiber.Ctx) error {
	return c.JSON(fiber.Map{
		"active":         true,
		"status":         "ACTIVE",
		"type":           "LIFETIME",
		"days_remaining": 9999,
		"message":        "License feature disabled",
	})
}

type ActivateRequest struct {
	LicenseKey string `json:"license_key"`
}

func (h *Handler) Activate(c *fiber.Ctx) error {
	var req ActivateRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
			"error": "Invalid request body",
		})
	}

	key := strings.TrimSpace(req.LicenseKey)
	if key == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
			"error": "License key cannot be empty",
		})
	}

	status, err := h.svc.ActivateKey(key)
	if err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
			"error": err.Error(),
		})
	}

	return c.JSON(fiber.Map{
		"success": true,
		"message": "License activated successfully!",
		"license": status,
	})
}
