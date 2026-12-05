package biometrics

import (
	"fmt"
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

// Templates returns all non-deleted staff records with their biometric slot IDs
func (h *Handler) Templates(c *fiber.Ctx) error {
	staffList, err := h.db.ListStaff()
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to fetch staff templates"})
	}
	type staffTemplateEntry struct {
		ID                  string `json:"id"`
		Name                string `json:"name"`
		Role                string `json:"role"`
		Status              string `json:"status"`
		FingerprintID       int    `json:"fingerprintId"`
		FingerprintTemplate string `json:"fingerprint_template,omitempty"`
	}
	out := make([]staffTemplateEntry, 0, len(staffList))
	for _, s := range staffList {
		if strings.EqualFold(s.Status, "deleted") {
			continue
		}
		out = append(out, staffTemplateEntry{
			ID:                  s.ID,
			Name:                s.Name,
			Role:                s.Role,
			Status:              s.Status,
			FingerprintID:       s.FingerprintID,
			FingerprintTemplate: s.FingerprintTemplate,
		})
	}
	return c.JSON(fiber.Map{"staff": out})
}

func (h *Handler) Enroll(c *fiber.Ctx) error {
	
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

	var req struct {
		TemplateBase64    string `json:"template_base64"`
		ClientVerifiedDup bool   `json:"client_verified_dup"`
	}
	_ = c.BodyParser(&req)
	templateBase64 := strings.TrimSpace(req.TemplateBase64)

	if templateBase64 == "" {
		// Delegate to EXE on this host
		captured, err := h.svc.Enroll(user.Name)
		if err != nil {
			log.Printf("[BIOMETRICS] Enrollment error for %s: %v", user.Name, err)
			errStr := err.Error()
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
		templateBase64 = captured
	}

	if err := h.claimFingerprintWithOptions(userID, templateBase64, req.ClientVerifiedDup); err != nil {
		log.Printf("[BIOMETRICS] Enrollment refused for %s: %v", user.Name, err)
		return err
	}
	
	// Update database
	updatePayload := models.UpdateStaffPayload{
		FingerprintTemplate: templateBase64,
	}

	slotID := user.FingerprintID
	if slotID == 0 {
		slotID = nextFingerprintID(staffList, userID)
		updatePayload.FingerprintID = &slotID
	}

	if err := h.db.UpdateStaff(userID, updatePayload); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to save template"})
	}
	
	
	return c.JSON(fiber.Map{
		"message":        "Enrolled successfully",
		"fingerprint_id": slotID,
	})
}

func (h *Handler) Unenroll(c *fiber.Ctx) error {
	userID := strings.TrimSpace(c.Params("id"))
	if userID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "User ID required"})
	}
	zero := 0
	if err := h.db.UpdateStaff(userID, models.UpdateStaffPayload{
		FingerprintID:       &zero,
		FingerprintTemplate: "",
	}); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to remove fingerprint"})
	}
	return c.JSON(fiber.Map{"message": "Fingerprint removed"})
}

// nextFingerprintID returns the lowest ZK9500 slot id (1..9999) that no other
func nextFingerprintID(staffList []models.StaffEmployee, excludeStaffID string) int {
	used := make(map[int]bool, len(staffList))
	for _, st := range staffList {
		if st.ID == excludeStaffID || st.FingerprintID <= 0 {
			continue
		}
		used[st.FingerprintID] = true
	}
	for id := 1; id <= maxFingerprintID; id++ {
		if !used[id] {
			return id
		}
	}
	return maxFingerprintID
}

// maxFingerprintID is the highest slot id the ZKTeco SDK accepts.
const maxFingerprintID = 9999

// sameFingerprintTemplate reports whether two stored templates are the same
func sameFingerprintTemplate(a, b string) bool {
	a, b = strings.TrimSpace(a), strings.TrimSpace(b)
	return a != "" && a == b
}

// fingerprintOwner returns the staff member who already holds this exact
func fingerprintOwner(staffList []models.StaffEmployee, excludeStaffID string, template string) (models.StaffEmployee, bool) {
	for _, other := range staffList {
		if other.ID == excludeStaffID || strings.EqualFold(other.Status, "deleted") {
			continue
		}
		if sameFingerprintTemplate(other.FingerprintTemplate, template) {
			return other, true
		}
	}
	return models.StaffEmployee{}, false
}

// fingerprintClaimedError renders the 409 shown when a finger is already
func fingerprintClaimedError(owner models.StaffEmployee) error {
	return fiber.NewError(fiber.StatusConflict, fmt.Sprintf(
		"This fingerprint is already registered to %s. Every staff member must use a different finger — a shared fingerprint lets anyone clock in as that person.",
		strings.TrimSpace(owner.Name),
	))
}

// claimFingerprint verifies the freshly captured template is not already owned
func (h *Handler) claimFingerprint(staffID string, templateBase64 string) error {
	return h.claimFingerprintWithOptions(staffID, templateBase64, false)
}

func (h *Handler) claimFingerprintWithOptions(staffID string, templateBase64 string, skipHardwarePass bool) error {
	staffList, err := h.db.ListStaff()
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "Failed to verify the fingerprint")
	}

	if owner, taken := fingerprintOwner(staffList, staffID, templateBase64); taken {
		return fingerprintClaimedError(owner)
	}

	if skipHardwarePass {
		return nil
	}

	match, err := h.svc.IdentifyExcluding(staffID)
	if err != nil {
		if strings.Contains(err.Error(), "NO_MATCH") || strings.Contains(err.Error(), "no fingerprint templates") {
			return nil
		}
		log.Printf("[BIOMETRICS] Could not run duplicate-fingerprint check for %s: %v (enrolling anyway)", staffID, err)
		return nil
	}
	if match != nil {
		return fingerprintClaimedError(*match)
	}
	return nil
}

func (h *Handler) Identify(c *fiber.Ctx) error {
	var req struct {
		StaffID       string `json:"staff_id"`
		FingerprintID int    `json:"fingerprint_id"`
	}
	_ = c.BodyParser(&req)

	var staff *models.StaffEmployee
	if strings.TrimSpace(req.StaffID) != "" || req.FingerprintID > 0 {
		staffList, err := h.db.ListStaff()
		if err != nil {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to fetch staff"})
		}
		targetID := strings.TrimSpace(req.StaffID)
		for i := range staffList {
			st := &staffList[i]
			if strings.EqualFold(st.Status, "deleted") || strings.TrimSpace(st.FingerprintTemplate) == "" {
				continue
			}
			if (targetID != "" && st.ID == targetID) || (targetID == "" && req.FingerprintID > 0 && st.FingerprintID == req.FingerprintID) {
				staff = st
				break
			}
		}
		if staff == nil {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Fingerprint not recognized"})
		}
	} else {
		var err error
		staff, err = h.svc.Identify()
		if err != nil {
			if strings.Contains(err.Error(), "NO_MATCH") {
				return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Fingerprint not recognized"})
			}
			log.Printf("[BIOMETRICS] Identify error: %v", err)
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Hardware identification failed"})
		}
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
