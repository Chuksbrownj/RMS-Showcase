package server

import (
	"encoding/json"
	"log"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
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



	var req factoryResetRequest
	if err := json.Unmarshal(c.Body(), &req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request payload: " + err.Error() + " | Body: " + string(c.Body())})
	}

	// Verify PIN (allow any active admin/manager to perform the wipe for recovery purposes)
	manager, err := h.db.AuthenticateManagerByPin(req.Pin)
	if err != nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Invalid PIN provided"})
	}

	// 1. Push WIPE_OPERATIONAL_DATA command to the sync queue for Cloudflare Worker to intercept
	syncPayload := `{"command": "WIPE_OPERATIONAL_DATA"}`
	err = h.db.EnqueueSyncOperation("wipe_operational_data", "DELETE", syncPayload)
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
