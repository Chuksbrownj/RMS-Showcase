package attendance

import (
	"fmt"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
)

// LatenessEntry is one recorded late clock-in, enriched with the staff member's
// name so the Salary & Lateness tab can render without a second lookup.
type LatenessEntry struct {
	ShiftID       string    `json:"shift_id"`
	StaffID       string    `json:"staff_id"`
	StaffName     string    `json:"staff_name"`
	ClockInTime   time.Time `json:"clock_in_time"`
	ClockOutTime  *time.Time `json:"clock_out_time,omitempty"`
	Status        string    `json:"status"`
	LatenessMins  int       `json:"lateness_mins"`
	IsLate        bool      `json:"is_late"`
	ShiftLabel    string    `json:"shift_label,omitempty"`
	ScheduledStart string   `json:"scheduled_start,omitempty"`
	ScheduledEnd   string   `json:"scheduled_end,omitempty"`
	EarlyLeaveMins int      `json:"early_leave_mins"`
	IsEarlyLeave   bool     `json:"is_early_leave"`
	ManualOverride bool     `json:"manual_override"`
	OverrideReason string   `json:"override_reason,omitempty"`
	OverrideBy     string   `json:"override_by,omitempty"`
}

// Lateness lists recorded late clock-ins for a month, scoped to the caller's
// workspace so the Restaurant and Bar & Grill tabs each see only their own staff.
//
// Query: ?month=YYYY-MM (defaults to the current month).
//
// The Salary & Lateness tab reads this so a late clock-in shows up for a
// superadmin on any device immediately, instead of only in the browser profile
// where the staff member happened to clock in.
func (h *Handler) Lateness(c *fiber.Ctx) error {
	scope := middleware.GetScope(c)
	if scope == nil {
		return fiber.NewError(fiber.StatusUnauthorized, "no scope context")
	}
	if scope.IsKitchen {
		return fiber.NewError(fiber.StatusForbidden, "kitchen staff cannot access staff management")
	}

	now := time.Now()
	year, month := now.Year(), int(now.Month())
	if q := strings.TrimSpace(c.Query("month")); q != "" {
		var y, mo int
		if _, err := fmt.Sscanf(q, "%d-%d", &y, &mo); err != nil || y < 1970 || mo < 1 || mo > 12 {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "month must be YYYY-MM"})
		}
		year, month = y, mo
	}

	from := time.Date(year, time.Month(month), 1, 0, 0, 0, 0, now.Location())
	to := from.AddDate(0, 1, 0).Add(-time.Second)

	shifts, err := h.svc.db.ListShiftsWithLateness(scope.WorkspaceScope, from.Unix(), to.Unix())
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to load lateness")
	}

	// One staff lookup, then decorate.
	names := map[string]string{}
	if staff, lerr := h.svc.db.ListStaffScoped(scope.WorkspaceScope); lerr == nil {
		for _, s := range staff {
			names[s.ID] = s.Name
		}
	}

	entries := make([]LatenessEntry, 0, len(shifts))
	for _, sh := range shifts {
		name := names[sh.StaffID]
		if name == "" {
			name = sh.StaffID
		}
		entries = append(entries, LatenessEntry{
			ShiftID:        sh.ID,
			StaffID:        sh.StaffID,
			StaffName:      name,
			ClockInTime:    sh.ClockInTime,
			ClockOutTime:   sh.ClockOutTime,
			Status:         string(sh.Status),
			LatenessMins:   sh.LatenessMins,
			IsLate:         sh.IsLate,
			ShiftLabel:     sh.ShiftLabel,
			ScheduledStart: sh.ScheduledStart,
			ScheduledEnd:   sh.ScheduledEnd,
			EarlyLeaveMins: sh.EarlyLeaveMins,
			IsEarlyLeave:   sh.IsEarlyLeave,
			ManualOverride: sh.ManualOverride,
			OverrideReason: sh.OverrideReason,
			OverrideBy:     sh.OverrideBy,
		})
	}

	_ = models.WorkspaceRestaurant
	return c.JSON(fiber.Map{
		"month":    fmt.Sprintf("%04d-%02d", year, month),
		"from":     from,
		"to":       to,
		"scope":    scope.WorkspaceScope,
		"entries":  entries,
	})
}