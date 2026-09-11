package biometrics

import (
	"log"
	"strings"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

type Handler struct {
	svc *Service
	db  database.DB
}

func NewHandler(svc *Service, db database.DB) *Handler {
	return &Handler{svc: svc, db: db}
}

func (h *Handler) Enroll(c *fiber.Ctx) error {
	// Authorization check is handled by middleware, but verify we're MANAGER or SUPERADMIN
	// (usually handled by authGroup.Use(middleware.RequireRole("MANAGER", "SUPERADMIN")))
	
	userID := c.Params("id")
	if userID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "User ID required"})
	}
	
	// Fetch user to get their name
	staffList, err := h.db.ListStaff()
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to fetch staff"})
	}
	
	var user *models.StaffEmployee
	for _, s := range staffList {
		if s.ID == userID {
			user = &s
			break
		}
	}
	if user == nil {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{"error": "User not found"})
	}
	
	// Delegate to EXE
	templateBase64, err := h.svc.Enroll(user.Name)
	if err != nil {
		log.Printf("[BIOMETRICS] Enrollment error for %s: %v", user.Name, err)
		errStr := err.Error()
		// SCANNER_NO_FINGER / SCANNER_TIMEOUT → clearly a hardware/user issue, not a server crash
		if strings.Contains(errStr, "SCANNER_NO_FINGER") {
			return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{
				"error": "Finger not detected. Please place your finger firmly on the ZKTeco scanner and hold still for 2–3 seconds.",
				"code":  "SCANNER_NO_FINGER",
			})
		}
		if strings.Contains(errStr, "SCANNER_TIMEOUT") {
			return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{
				"error": "Scanner timed out waiting for a fingerprint. Ensure the ZKTeco device is connected and try again.",
				"code":  "SCANNER_TIMEOUT",
			})
		}
		// Anything else (device not found, DLL error, etc.)
		return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{
			"error":   "ZKTeco hardware bridge unreachable. Ensure the scanner is connected and the device driver is running.",
			"details": errStr,
		})
	}
	
	// Update database
	updatePayload := models.UpdateStaffPayload{
		FingerprintTemplate: templateBase64,
	}
	
	if user.FingerprintID == 0 {
		// Generate a simple positive integer for ZKTeco SDK (max 9999)
		// For simplicity, we can use the sum of characters in their userID
		var newID int
		for _, char := range userID {
			newID += int(char)
		}
		if newID == 0 {
			newID = 1
		}
		updatePayload.FingerprintID = &newID
	}
	
	if err := h.db.UpdateStaff(userID, updatePayload); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to save template"})
	}
	
	// Audit log
	// RecordManagerOverride isn't perfect for this, but it logs actions.
	// Alternatively, a dedicated audit log. For now, we use RecordManagerOverride or skip if not strictly enforced.
	
	return c.JSON(fiber.Map{"message": "Enrolled successfully"})
}

func (h *Handler) Identify(c *fiber.Ctx) error {
	staff, err := h.svc.Identify()
	if err != nil {
		if strings.Contains(err.Error(), "NO_MATCH") {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Fingerprint not recognized"})
		}
		log.Printf("[BIOMETRICS] Identify error: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Hardware identification failed"})
	}
	
	return c.JSON(fiber.Map{
		"message": "Identified successfully",
		"staff": fiber.Map{
			"id":   staff.ID,
			"name": staff.Name,
			"role": staff.Role,
		},
	})
}
