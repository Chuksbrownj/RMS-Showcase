package attendance

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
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
	if svc != nil && hub != nil {
		svc.StartAutoClockoutWorker(hub)
	}
	return &Handler{svc: svc, biometricSvc: biometricSvc, hub: hub}
}

// shiftGate is the roster rule shared with the PIN/biometric login handlers: a
// staff member may only clock in from ClockInGraceMinutes before their scheduled
// start until the end of the shift, and never on a day they are not rostered.
//
// A staff member who already has an OPEN shift passes straight through — that is
// a session resume (lock timeout, screen wake), not a new clock-in, so the gate
// must not apply and lateness must not be recomputed.
//
// ErrOutsideShiftWindow wraps the resolved window so the caller can surface the
// backend's own explanation instead of a generic message.
func (s *Service) shiftGate(userID string) error {
	active, err := s.db.GetActiveShift(userID)
	if err != nil {
		return fmt.Errorf("failed to check active shift: %w", err)
	}
	if active != nil {
		return nil // session resume — always allowed
	}

	pendingResume, err := s.db.GetResumePendingShiftToday(userID)
	if err != nil {
		return fmt.Errorf("failed to check pending resume shift: %w", err)
	}
	if pendingResume != nil {
		return nil // pending resume — always allowed to bypass shift gate
	}

	win, err := s.db.GetStaffShiftWindow(userID, time.Now())
	if err != nil {
		return fmt.Errorf("failed to resolve shift window: %w", err)
	}
	if win != nil && !win.Allowed {
		return ErrOutsideShiftWindow{Window: win}
	}
	return nil
}

// shiftDenialMessage pulls the human-readable reason out of an
// ErrOutsideShiftWindow, falling back to a generic line if it is absent.
func shiftDenialMessage(err error) string {
	var denied ErrOutsideShiftWindow
	if errors.As(err, &denied) && denied.Window != nil && denied.Window.Reason != "" {
		return denied.Window.Reason
	}
	return "Access Denied: You are not scheduled for a shift today."
}

// ClockIn starts a shift for a user, or reports an existing open shift.
//
// Distinguishing the two matters: a PIN entry after a lock timeout must be a
// SESSION RESUME, not a second clock-in. On resume we return 200 with
// resumed=true plus the ORIGINAL clock_in_time, and deliberately do not broadcast a
// clock-in notification or touch lateness — so "Minutes Late" stays at whatever was
// recorded on the genuine first clock-in of the day.
func (h *Handler) ClockIn(c *fiber.Ctx) error {
	var req struct {
		UserID         string `json:"user_id"`
		LatenessMins   int    `json:"lateness_mins"`
		IsLate         bool   `json:"is_late"`
		ShiftLabel     string `json:"shift_label"`
		ScheduledStart string `json:"scheduled_start"`
		ScheduledEnd   string `json:"scheduled_end"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid payload"})
	}

	// Inactive check
	if staffList, lerr := h.svc.db.ListStaff(); lerr == nil {
		for _, s := range staffList {
			if s.ID == req.UserID && s.Status != "active" {
				return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
					"error":   "ACCOUNT_INACTIVE",
					"message": "Access Denied: Your account is inactive. Please contact the administrator.",
				})
			}
		}
	}

	// Roster gate — a PIN must not be a way around the shift window.
	if err := h.svc.shiftGate(req.UserID); err != nil {
		var denied ErrOutsideShiftWindow
		if errors.As(err, &denied) {
			return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
				"error":        "OUTSIDE_SHIFT_WINDOW",
				"message":      shiftDenialMessage(err),
				"shift_window": denied.Window,
			})
		}
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Clock-in failed"})
	}

	shift, err := h.svc.ClockIn(req.UserID, models.ClockInMeta{
		LatenessMins:   req.LatenessMins,
		IsLate:         req.IsLate,
		ShiftLabel:     req.ShiftLabel,
		ScheduledStart: req.ScheduledStart,
		ScheduledEnd:   req.ScheduledEnd,
	})
	if errors.Is(err, ErrAlreadyClockedIn) && shift != nil {
		// Session resume — the existing open shift is returned unchanged.
		return c.JSON(fiber.Map{
			"message":        "Session resumed — shift already active.",
			"resumed":        true,
			"shift_id":       shift.ID,
			"clock_in_time":  shift.ClockInTime,
		})
	}
	if err != nil {
		if err.Error() == "ALREADY_COMPLETED_SHIFT" {
			return c.Status(fiber.StatusConflict).JSON(fiber.Map{"error": "ALREADY_COMPLETED_SHIFT"})
		}
		if strings.Contains(err.Error(), "ALREADY_CLOCKED_IN") {
			return c.Status(fiber.StatusConflict).JSON(fiber.Map{"error": "ALREADY_CLOCKED_IN"})
		}
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Clock-in failed"})
	}

	// Genuine first clock-in of the shift — tell any open
	// Staff Management / Salary & Lateness view to redraw immediately.
	// Task 3: Bell notifications are reserved exclusively for orders. Staff activities
	// are recorded in audit logs and omitted from the bell.
	if h.hub != nil {
		staffName := h.svc.staffName(req.UserID)
		if shift.IsLate {
			h.hub.BroadcastStaffUpdated(fiber.Map{
				"reason":        "LATE_CLOCK_IN",
				"staff_id":      req.UserID,
				"staff_name":    staffName,
				"lateness_mins": shift.LatenessMins,
				"shift_id":      shift.ID,
			})
		}
	}

	return c.JSON(fiber.Map{
		"message":       "Clocked in successfully",
		"shift_id":      shift.ID,
		"lateness_mins": shift.LatenessMins,
		"is_late":       shift.IsLate,
	})
}

// ClockOut performs a clock out for a given user.
func (h *Handler) ClockOut(c *fiber.Ctx) error {
	var req struct {
		UserID string `json:"user_id"`
		Force  bool   `json:"force"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid payload"})
	}

	userRole, _ := c.Locals("user_role").(string)
	isSuperadmin := userRole == string(models.RoleAdmin) || userRole == string(models.RoleSuperadmin)

	var shift *models.Shift
	var err error
	if req.Force && isSuperadmin {
		shift, err = h.svc.ForceClockOut(req.UserID)
	} else {
		shift, err = h.svc.ClockOut(req.UserID)
	}
	if err != nil {
		if errors.Is(err, ErrNotClockedIn) || strings.Contains(err.Error(), "NOT_CLOCKED_IN") {
			return c.Status(fiber.StatusConflict).JSON(fiber.Map{"error": "NOT_CLOCKED_IN"})
		}
		if strings.Contains(err.Error(), "Z_REPORT_REQUIRED") {
			return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
				"error": "Z_REPORT_REQUIRED",
				"message": "You are the last Cash Handler on shift. You must submit a Z-Report before clocking out.",
			})
		}
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Clock-out failed"})
	}

	if h.hub != nil {
		h.hub.BroadcastUserClockedOut(req.UserID)
	}

	if shift != nil && shift.IsEarlyLeave {
		if h.hub != nil {
			h.hub.BroadcastStaffUpdated(fiber.Map{
				"reason":        "EARLY_CLOCK_OUT",
				"staff_id":      req.UserID,
				"early_leave_mins": shift.EarlyLeaveMins,
				"shift_id":      shift.ID,
			})
		}
	}

	return c.JSON(fiber.Map{"message": "Clocked out successfully"})
}

// ClockInBiometric combines biometric identification and clock in/out in one endpoint.
// It acts as a toggle: if the user is already clocked in, it clocks them out.
func (h *Handler) ClockInBiometric(c *fiber.Ctx) error {
	var req struct {
		StaffID       string `json:"staff_id"`
		FingerprintID int    `json:"fingerprint_id"`
	}
	_ = c.BodyParser(&req)

	var staff *models.StaffEmployee
	if strings.TrimSpace(req.StaffID) != "" || req.FingerprintID > 0 {
		staffList, err := h.svc.db.ListStaff()
		if err != nil {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to verify staff"})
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
		// 1. Identify user via fingerprint on local server hardware
		var err error
		staff, err = h.biometricSvc.Identify()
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
	}

	// Inactive check
	if staff.Status != "active" {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
			"error":   "ACCOUNT_INACTIVE",
			"message": "Access Denied: Your account is inactive. Please contact the administrator.",
		})
	}

	// 2. Toggle behavior: Are they already clocked in?
	active, err := h.svc.db.GetActiveShift(staff.ID)
	if err == nil && active != nil {
		// Clock out!
		shiftOut, errOut := h.svc.ClockOut(staff.ID)
		if errOut != nil {
			if strings.Contains(errOut.Error(), "Z_REPORT_REQUIRED") {
				return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
					"error": "Z_REPORT_REQUIRED",
					"message": "You are the last Cash Handler on shift. You must submit a Z-Report before clocking out.",
				})
			}
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to clock out: " + errOut.Error()})
		}

		// Broadcast WebSocket event so frontend instantly logs them out of the POS interface
		if h.hub != nil {
			h.hub.BroadcastUserClockedOut(staff.ID)
			
			if shiftOut != nil && shiftOut.IsEarlyLeave {
				h.hub.BroadcastStaffUpdated(fiber.Map{
					"reason":           "EARLY_CLOCK_OUT",
					"staff_id":         staff.ID,
					"early_leave_mins": shiftOut.EarlyLeaveMins,
					"shift_id":         shiftOut.ID,
				})
			}
		}

		return c.JSON(fiber.Map{
			"message": "Clocked out successfully",
			"clocked_out": true,
			"staff": fiber.Map{
				"id":   staff.ID,
				"name": staff.Name,
				"role": staff.Role,
			},
		})
	}

	// 3. Roster gate for Clock In — a fingerprint must not be a way around the shift window.
	if staff.Role != string(models.RoleSuperadmin) {
		if err := h.svc.shiftGate(staff.ID); err != nil {
			var denied ErrOutsideShiftWindow
			if errors.As(err, &denied) {
				return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
					"error":        "OUTSIDE_SHIFT_WINDOW",
					"message":      shiftDenialMessage(err),
					"shift_window": denied.Window,
				})
			}
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Clock-in failed after identification"})
		}
	}

	// 4. Clock them in
	shift, err := h.svc.ClockIn(staff.ID, models.ClockInMeta{})
	if err != nil {
		if err.Error() == "ALREADY_COMPLETED_SHIFT" {
			return c.Status(fiber.StatusConflict).JSON(fiber.Map{"error": "You have already completed this shift. A superadmin must resume your shift to re-enter."})
		}
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Clock-in failed after identification"})
	}

	return c.JSON(fiber.Map{
		"message": "Clocked in successfully",
		"shift_id": shift.ID,
		"lateness_mins": shift.LatenessMins,
		"is_late": shift.IsLate,
		"is_resume": shift.IsResume,
		"staff": fiber.Map{
			"id": staff.ID,
			"name": staff.Name,
			"role": staff.Role,
		},
	})
}

func (h *Handler) ResumeShiftOverride(c *fiber.Ctx) error {
	var req struct {
		StaffID string `json:"staff_id"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid payload"})
	}

	err := h.svc.ResumeShiftToday(req.StaffID)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to resume shift: " + err.Error()})
	}

	if h.hub != nil {
		h.hub.BroadcastStaffUpdated(fiber.Map{
			"reason":   "RESUME_SHIFT_OVERRIDE",
			"staff_id": req.StaffID,
		})
	}

	return c.JSON(fiber.Map{"message": "Shift resumed successfully"})
}

func (h *Handler) ClockInOverride(c *fiber.Ctx) error {
	var req struct {
		StaffID       string `json:"staff_id"`
		Reason        string `json:"reason"`
		SuperadminPIN string `json:"superadmin_pin"`
	}
	if err := c.BodyParser(&req); err != nil || strings.TrimSpace(req.StaffID) == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid payload: staff_id is required"})
	}

	req.StaffID = strings.TrimSpace(req.StaffID)
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = "Superadmin Manual Override"
	}

	authorName := ""
	userRole, _ := c.Locals("user_role").(string)
	isAuthorizedSession := userRole == string(models.RoleSuperadmin) || userRole == string(models.RoleAdmin)

	if isAuthorizedSession {
		if name, ok := c.Locals("user_name").(string); ok && name != "" {
			authorName = name
		} else {
			authorName = "Superadmin"
		}
	} else {
		// Fallback for kiosk terminal without active Superadmin session
		pin := strings.TrimSpace(req.SuperadminPIN)
		if pin == "" {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
				"error":   "UNAUTHORIZED",
				"message": "Superadmin authentication or 4-digit PIN required",
			})
		}
		manager, err := h.svc.db.AuthenticateManagerByPin(pin)
		if err != nil || manager == nil {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
				"error":   "INVALID_PIN",
				"message": "Invalid Superadmin PIN",
			})
		}
		if manager.Role != string(models.RoleSuperadmin) && manager.Role != string(models.RoleAdmin) {
			return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
				"error":   "FORBIDDEN",
				"message": "Only Superadmin or Admin can authorize a manual clock-in override",
			})
		}
		authorName = manager.Name
		if authorName == "" {
			authorName = "Superadmin (" + manager.Role + ")"
		}
	}

	// 2. Validate target staff member exists and is active
	staffList, err := h.svc.db.ListStaff()
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to verify staff"})
	}
	var targetStaff *models.StaffEmployee
	for _, s := range staffList {
		if s.ID == req.StaffID {
			targetStaff = &s
			break
		}
	}
	if targetStaff == nil {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{"error": "Staff member not found"})
	}
	if strings.EqualFold(targetStaff.Role, string(models.RoleSuperadmin)) {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
			"error":   "CANNOT_OVERRIDE_SUPERADMIN",
			"message": "Superadmin profile cannot be overridden for clock-in",
		})
	}
	if targetStaff.Status != "active" {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
			"error":   "ACCOUNT_INACTIVE",
			"message": "Cannot clock in inactive staff member",
		})
	}

	// 3. Check if already clocked in
	active, _ := h.svc.db.GetActiveShift(targetStaff.ID)
	if active != nil {
		return c.Status(fiber.StatusConflict).JSON(fiber.Map{
			"error":    "ALREADY_CLOCKED_IN",
			"message":  "Staff member is already clocked in",
			"shift_id": active.ID,
		})
	}

	// 4. Clock them in with override metadata
	shift, err := h.svc.ClockIn(targetStaff.ID, models.ClockInMeta{
		ManualOverride: true,
		OverrideReason: reason,
		OverrideBy:     authorName,
	})
	if err != nil {
		if err.Error() == "ALREADY_COMPLETED_SHIFT" {
			return c.Status(fiber.StatusConflict).JSON(fiber.Map{
				"error":   "ALREADY_COMPLETED_SHIFT",
				"message": "Staff member has already completed their shift today.",
			})
		}
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error": "Failed to clock in: " + err.Error(),
		})
	}

	// 5. Broadcast real-time events across WebSocket
	// Task 3: Bell notifications are reserved exclusively for orders.
	// Staff activities are recorded in audit logs and omitted from the bell.
	if h.hub != nil {
		h.hub.BroadcastStaffUpdated(fiber.Map{
			"reason":          "MANUAL_CLOCK_IN_OVERRIDE",
			"staff_id":        targetStaff.ID,
			"staff_name":      targetStaff.Name,
			"override_by":     authorName,
			"override_reason": reason,
			"shift_id":        shift.ID,
		})
	}

	return c.JSON(fiber.Map{
		"success":     true,
		"message":     fmt.Sprintf("Clocked in %s via Superadmin override", targetStaff.Name),
		"shift_id":    shift.ID,
		"staff": fiber.Map{
			"id":   targetStaff.ID,
			"name": targetStaff.Name,
			"role": targetStaff.Role,
		},
		"override_by": authorName,
		"reason":      reason,
	})
}

// ClockOutOverride allows Superadmin/Admin to administratively clock out a staff member
// even without their physical presence or biometric hardware.
func (h *Handler) ClockOutOverride(c *fiber.Ctx) error {
	var req struct {
		StaffID       string `json:"staff_id"`
		Reason        string `json:"reason"`
		SuperadminPIN string `json:"superadmin_pin"`
	}
	if err := c.BodyParser(&req); err != nil || strings.TrimSpace(req.StaffID) == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid payload: staff_id is required"})
	}

	req.StaffID = strings.TrimSpace(req.StaffID)
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = "Superadmin Manual Clock-Out Override"
	}

	authorName := ""
	userRole, _ := c.Locals("user_role").(string)
	isAuthorizedSession := userRole == string(models.RoleSuperadmin) || userRole == string(models.RoleAdmin)

	if isAuthorizedSession {
		if name, ok := c.Locals("user_name").(string); ok && name != "" {
			authorName = name
		} else {
			authorName = "Superadmin"
		}
	} else {
		// Fallback for kiosk terminal without active Superadmin session
		pin := strings.TrimSpace(req.SuperadminPIN)
		if pin == "" {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
				"error":   "UNAUTHORIZED",
				"message": "Superadmin authentication or 4-digit PIN required",
			})
		}
		manager, err := h.svc.db.AuthenticateManagerByPin(pin)
		if err != nil || manager == nil {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
				"error":   "INVALID_PIN",
				"message": "Invalid Superadmin PIN",
			})
		}
		if manager.Role != string(models.RoleSuperadmin) && manager.Role != string(models.RoleAdmin) {
			return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
				"error":   "FORBIDDEN",
				"message": "Only Superadmin or Admin can authorize a manual clock-out override",
			})
		}
		authorName = manager.Name
		if authorName == "" {
			authorName = "Superadmin (" + manager.Role + ")"
		}
	}

	// 2. Validate target staff member exists
	staffList, err := h.svc.db.ListStaff()
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to verify staff"})
	}
	var targetStaff *models.StaffEmployee
	for _, s := range staffList {
		if s.ID == req.StaffID {
			targetStaff = &s
			break
		}
	}
	if targetStaff == nil {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{"error": "Staff member not found"})
	}

	// 3. Check if currently clocked in
	active, _ := h.svc.db.GetActiveShift(targetStaff.ID)
	if active == nil {
		return c.Status(fiber.StatusConflict).JSON(fiber.Map{
			"error":   "NOT_CLOCKED_IN",
			"message": "Staff member is not currently clocked in",
		})
	}

	// 4. Administratively close the active shift
	shift, err := h.svc.ForceClockOut(targetStaff.ID)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error": "Failed to clock out: " + err.Error(),
		})
	}

	// 5. Broadcast real-time events across WebSocket
	// Task 3: Bell notifications are reserved exclusively for orders.
	// Staff activities are recorded in audit logs and omitted from the bell.
	if h.hub != nil {
		h.hub.BroadcastUserClockedOut(targetStaff.ID)

		h.hub.BroadcastStaffUpdated(fiber.Map{
			"reason":          "MANUAL_CLOCK_OUT_OVERRIDE",
			"staff_id":        targetStaff.ID,
			"staff_name":      targetStaff.Name,
			"override_by":     authorName,
			"override_reason": reason,
			"shift_id":        shift.ID,
		})
	}

	authorID, _ := c.Locals("user_id").(string)
	go h.svc.db.RecordAuditLog(
		authorID,
		authorName,
		strings.ToUpper(strings.TrimSpace(targetStaff.WorkspaceID)),
		"MANUAL_CLOCK_OUT_OVERRIDE",
		fmt.Sprintf(`{"module":"Staff [Attendance]","target_entity":"Staff: %s","reason":"%s","override_by":"%s"}`, targetStaff.Name, reason, authorName),
		"MEDIUM",
	)

	return c.JSON(fiber.Map{
		"success":     true,
		"message":     fmt.Sprintf("Clocked out %s via Superadmin override", targetStaff.Name),
		"shift_id":    shift.ID,
		"staff": fiber.Map{
			"id":   targetStaff.ID,
			"name": targetStaff.Name,
			"role": targetStaff.Role,
		},
		"override_by": authorName,
		"reason":      reason,
	})
}



