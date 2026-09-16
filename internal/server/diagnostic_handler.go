package server

import (
	"log"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
)

type DiagnosticHandler struct {
	db database.DB
}

func NewDiagnosticHandler(db database.DB) *DiagnosticHandler {
	return &DiagnosticHandler{db: db}
}

type factoryResetRequest struct {
	Pin string `json:"pin"`
}

func (h *DiagnosticHandler) FactoryReset(c *fiber.Ctx) error {
	scope := middleware.GetScope(c)
	if scope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Unauthorized"})
	}

	// Must be SUPERADMIN
	if models.Role(scope.Role) != models.RoleSuperadmin {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "Only Superadmin can perform a factory reset"})
	}

	var req factoryResetRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request payload"})
	}

	// Verify PIN
	manager, err := h.db.AuthenticateManagerByPin(req.Pin)
	if err != nil || models.Role(manager.Role) != models.RoleSuperadmin {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Invalid Superadmin PIN"})
	}

	// 1. Push WIPE_OPERATIONAL_DATA command to the sync queue for Cloudflare Worker to intercept
	syncPayload := `{"command": "WIPE_OPERATIONAL_DATA"}`
	err = h.db.EnqueueSyncOperation("wipe_operational_data", "POST", syncPayload)
	if err != nil {
		log.Printf("[DANGER] Failed to enqueue cloud wipe: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to queue cloud wipe"})
	}

	// 2. Wipe Local Operational Tables
	// The sync worker will handle the cloud wipe, we just need to clear local SQLite.
	err = h.db.WipeLocalOperationalData()
	if err != nil {
		log.Printf("[DANGER] Failed to wipe local operational data: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to wipe local database"})
	}

	log.Printf("[DANGER] SUPERADMIN %s performed a factory reset of operational data", manager.Name)
	return c.JSON(fiber.Map{"status": "ok", "message": "System data successfully wiped."})
}
