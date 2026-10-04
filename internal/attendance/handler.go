package attendance

import (
	"fmt"
	"strings"

	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
	"github.com/officialmsc/rms/internal/biometrics"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type Handler struct {
	svc          *Service
	biometricSvc *biometrics.Service
	hub          *wshub.Hub
}

func NewHandler(svc *Service, biometricSvc *biometrics.Service, hub *wshub.Hub) *Handler {
	return &Handler{svc: svc, biometricSvc: biometricSvc, hub: hub}
}

// ClockIn performs just the clock in for a given user.
// This is typically called after someone authenticates via PIN or biometric.
func (h *Handler) ClockIn(c *fiber.Ctx) error {
	var req struct {
		UserID string `json:"user_id"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid payload"})
	}

	shift, err := h.svc.ClockIn(req.UserID)
	if err != nil {
		if strings.Contains(err.Error(), "ALREADY_CLOCKED_IN") {
			return c.Status(fiber.StatusConflict).JSON(fiber.Map{"error": "ALREADY_CLOCKED_IN"})
		}
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Clock-in failed"})
	}

	// Broadcast staff clock-in notification to management
	if h.hub != nil {
		clockNotif := models.Notification{
			ID:            uuid.NewString(),
			Type:          "staff",
			Message:       fmt.Sprintf("Staff member %s clocked in", req.UserID),
			TargetID:      req.UserID,
			ActionContext: "view_staff",
			WorkspaceID:   "",
			Severity:      "INFO",
		}
		h.hub.BroadcastNotification(clockNotif, "MANAGEMENT")
	}

	return c.JSON(fiber.Map{"message": "Clocked in successfully", "shift_id": shift.ID})
}

// ClockOut performs a clock out for a given user.
func (h *Handler) ClockOut(c *fiber.Ctx) error {
	var req struct {
		UserID string `json:"user_id"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid payload"})
	}

	err := h.svc.ClockOut(req.UserID)
	if err != nil {
		if strings.Contains(err.Error(), "NOT_CLOCKED_IN") {
			return c.Status(fiber.StatusConflict).JSON(fiber.Map{"error": "NOT_CLOCKED_IN"})
		}
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Clock-out failed"})
	}

	return c.JSON(fiber.Map{"message": "Clocked out successfully"})
}

// ClockInBiometric combines the biometric identification and clock-in in one convenient endpoint.
func (h *Handler) ClockInBiometric(c *fiber.Ctx) error {
	// 1. Identify user via fingerprint
	staff, err := h.biometricSvc.Identify()
	if err != nil {
		if strings.Contains(err.Error(), "NO_MATCH") {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Fingerprint not recognized"})
		}
		
		errMsg := err.Error()
		if strings.Contains(errMsg, "hardware error:") {
			parts := strings.SplitN(errMsg, "hardware error:", 2)
			if len(parts) > 1 {
				errMsg = strings.TrimSpace(parts[1])
			}
		} else {
			errMsg = "Hardware identification failed: " + errMsg
		}
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": errMsg})
	}

	// 2. Clock them in
	shift, err := h.svc.ClockIn(staff.ID)
	if err != nil {
		if strings.Contains(err.Error(), "ALREADY_CLOCKED_IN") {
			return c.Status(fiber.StatusConflict).JSON(fiber.Map{
				"error": "ALREADY_CLOCKED_IN",
				"message": "You are already clocked in.",
				"staff": fiber.Map{
					"id": staff.ID,
					"name": staff.Name,
				},
			})
		}
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Clock-in failed after identification"})
	}

	return c.JSON(fiber.Map{
		"message": "Clocked in successfully",
		"shift_id": shift.ID,
		"staff": fiber.Map{
			"id": staff.ID,
			"name": staff.Name,
			"role": staff.Role,
		},
	})
}
