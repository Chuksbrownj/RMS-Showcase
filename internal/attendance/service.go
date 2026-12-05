package attendance

import (
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type Service struct {
	db database.DB
}

func NewService(db database.DB) *Service {
	return &Service{db: db}
}

// ErrAlreadyClockedIn signals the staff member already has an open shift.
var ErrAlreadyClockedIn = errors.New("ALREADY_CLOCKED_IN")

// ErrNotClockedIn signals there is no open shift to close.
var ErrNotClockedIn = errors.New("NOT_CLOCKED_IN")

// ErrOutsideShiftWindow signals the staff member has no shift scheduled right now,
type ErrOutsideShiftWindow struct {
	Window *models.ShiftWindow
}

func (e ErrOutsideShiftWindow) Error() string {
	if e.Window != nil && e.Window.Reason != "" {
		return "OUTSIDE_SHIFT_WINDOW: " + e.Window.Reason
	}
	return "OUTSIDE_SHIFT_WINDOW"
}

// ClockIn records a shift for a user, or reports the existing open one.
func (s *Service) ClockIn(userID string, meta models.ClockInMeta) (*models.Shift, error) {
	activeShift, err := s.db.GetActiveShift(userID)
	if err != nil {
		return nil, fmt.Errorf("failed to check active shift: %w", err)
	}
	if activeShift != nil {
		return activeShift, ErrAlreadyClockedIn
	}

	// Check if they have a pending resume from Superadmin
	pendingResume, err := s.db.GetResumePendingShiftToday(userID)
	if err != nil {
		return nil, fmt.Errorf("failed to check pending resume: %w", err)
	}
	if pendingResume != nil {
		// Update it to OPEN and clear the clock-out fields
		err = s.db.ActivatePendingResumeShift(userID)
		if err != nil {
			return nil, fmt.Errorf("failed to apply resume shift: %w", err)
		}
		pendingResume.Status = models.ShiftStatusOpen
		pendingResume.ClockOutTime = nil
		pendingResume.IsEarlyLeave = false
		pendingResume.EarlyLeaveMins = 0
		pendingResume.IsResume = true
		return pendingResume, nil
	}

	now := time.Now()
	latenessMins := 0
	schedStart, schedEnd, label := "", "", ""

	if win, werr := s.db.GetStaffShiftWindow(userID, now); werr == nil && win != nil && win.Allowed {
		latenessMins = win.LatenessMins
		schedStart, schedEnd, label = win.StartTime, win.EndTime, win.Label
	} else {
		// No resolvable roster
		latenessMins = int(meta.LatenessMins)
		if latenessMins < 0 {
			latenessMins = 0
		}
		if latenessMins <= models.LatenessGraceMinutes {
			latenessMins = 0
		}
		schedStart, schedEnd, label = meta.ScheduledStart, meta.ScheduledEnd, meta.ShiftLabel
	}

	// Check if they already completed THIS SPECIFIC shift today
	completed, err := s.db.HasCompletedSpecificShiftToday(userID, schedStart, schedEnd)
	if err != nil {
		return nil, fmt.Errorf("failed to check completed shifts: %w", err)
	}
	if completed {
		return nil, errors.New("ALREADY_COMPLETED_SHIFT")
	}

	shift := &models.Shift{
		ID:             fmt.Sprintf("shift_%d", now.UnixNano()%10000000),
		StaffID:        userID,
		ClockInTime:    now,
		Status:         models.ShiftStatusOpen,
		LatenessMins:   latenessMins,
		IsLate:         latenessMins > 0,
		ShiftLabel:     label,
		ScheduledStart: schedStart,
		ScheduledEnd:   schedEnd,
		ManualOverride: meta.ManualOverride,
		OverrideReason: meta.OverrideReason,
		OverrideBy:     meta.OverrideBy,
	}

	if err := s.db.CreateShift(shift); err != nil {
		return nil, fmt.Errorf("failed to create shift: %w", err)
	}

	if meta.ManualOverride {
		author := meta.OverrideBy
		if author == "" {
			author = "Superadmin"
		}
		go s.db.RecordAuditLog(userID, author, s.staffWorkspace(userID), "MANUAL_CLOCK_IN_OVERRIDE", fmt.Sprintf(`{"module":"Staff [Attendance]","target_entity":"Staff: %s","reason":"%s","override_by":"%s"}`, s.staffName(userID), meta.OverrideReason, author), "MEDIUM")
	} else {
		act := "CLOCK_IN"
		sev := "LOW"
		ctx := fmt.Sprintf("Staff member clocked in (%s)", s.staffName(userID))
		if shift.IsLate {
			act = "LATE_CLOCK_IN"
			sev = "MEDIUM"
			ctx = fmt.Sprintf("Staff member clocked in %d minutes late (%s)", shift.LatenessMins, s.staffName(userID))
		}
		go s.db.RecordAuditLog(userID, s.staffName(userID), s.staffWorkspace(userID), act, fmt.Sprintf(`{"module":"Staff [Attendance]","target_entity":"Staff: %s","context":"%s","lateness_mins":%d}`, s.staffName(userID), ctx, shift.LatenessMins), sev)
	}

	return shift, nil
}

// ForceClockOut closes an active shift without blocking on Z-Report enforcement,
func (s *Service) ForceClockOut(userID string) (*models.Shift, error) {
	activeShift, err := s.db.GetActiveShift(userID)
	if err != nil {
		return nil, fmt.Errorf("failed to check active shift: %w", err)
	}
	if activeShift == nil {
		return nil, ErrNotClockedIn
	}

	now := time.Now()
	if err := s.db.CloseShift(activeShift.ID, now, 0, false); err != nil {
		return nil, fmt.Errorf("failed to close shift: %w", err)
	}
	activeShift.Status = "CLOSED"
	activeShift.ClockOutTime = &now
	return activeShift, nil
}

// ClockOut closes the staff member's open shift.
func (s *Service) ClockOut(userID string) (*models.Shift, error) {
	activeShift, err := s.db.GetActiveShift(userID)
	if err != nil {
		return nil, fmt.Errorf("failed to check active shift: %w", err)
	}
	if activeShift == nil {
		return nil, ErrNotClockedIn
	}

	// Z-Report Enforcement for Cash Handlers
	if err := s.db.CanCashManagerClockOut(userID); err != nil {
		return nil, err
	}

	now := time.Now()
	earlyLeaveMins := 0
	isEarlyLeave := false

	if activeShift.ScheduledEnd != "" {
		// Parse scheduled end time for today
		timeFormat := "15:04"
		scheduledEndTime, err := time.Parse(timeFormat, activeShift.ScheduledEnd)
		if err == nil {
			// Construct full time for today
			year, month, day := now.Date()
			scheduledEndFull := time.Date(year, month, day, scheduledEndTime.Hour(), scheduledEndTime.Minute(), 0, 0, now.Location())
			
			// If now is before the scheduled end, calculate early leave minutes
			if now.Before(scheduledEndFull) {
				diff := scheduledEndFull.Sub(now)
				earlyLeaveMins = int(diff.Minutes())
				if earlyLeaveMins > 0 {
					isEarlyLeave = true
				}
			}
		}
	}

	if err := s.db.CloseShift(activeShift.ID, now, earlyLeaveMins, isEarlyLeave); err != nil {
		return nil, fmt.Errorf("failed to close shift: %w", err)
	}

	activeShift.EarlyLeaveMins = earlyLeaveMins
	activeShift.IsEarlyLeave = isEarlyLeave

	go s.db.RecordAuditLog(userID, "System", s.staffWorkspace(userID), "CLOCK_OUT", fmt.Sprintf(`{"module":"Staff [Attendance]","target_entity":"Staff: %s","context":"Staff member clocked out"}`, s.staffName(userID)), "LOW")

	return activeShift, nil
}


func (s *Service) ResumeShiftToday(userID string) error {
	return s.db.ResumeShiftToday(userID)
}

// StartAutoClockoutWorker starts a background worker that checks open shifts periodically.
func (s *Service) StartAutoClockoutWorker(hub *wshub.Hub) {
	ticker := time.NewTicker(20 * time.Second)
	go func() {
		for range ticker.C {
			s.CheckAndAutoClockOut(hub)
		}
	}()
}

// staffDirectory builds a staff ID → record lookup once per pass so alerts and
func (s *Service) staffDirectory() map[string]models.StaffEmployee {
	dir := map[string]models.StaffEmployee{}
	staff, err := s.db.ListStaff()
	if err != nil {
		return dir
	}
	for _, st := range staff {
		dir[st.ID] = st
	}
	return dir
}

// staffNames builds a staff ID → display name lookup.
func (s *Service) staffNames() map[string]string {
	names := map[string]string{}
	for id, st := range s.staffDirectory() {
		if n := strings.TrimSpace(st.Name); n != "" {
			names[id] = n
		}
	}
	return names
}

// staffWorkspace resolves the workspace a staff member belongs to, so the
func (s *Service) staffWorkspace(staffID string) string {
	return strings.ToUpper(strings.TrimSpace(s.staffDirectory()[staffID].WorkspaceID))
}

// staffName resolves a single staff member's display name, falling back to the
func (s *Service) staffName(staffID string) string {
	if name := s.staffNames()[staffID]; name != "" {
		return name
	}
	return staffID
}

// shiftDateLabel renders the calendar day a shift ended on, so the toast says
func shiftDateLabel(endDate time.Time) string {
	return endDate.Format("02 Jan 2006")
}

// shiftEndedReminderMessage is the management toast shown when a cash handler
func shiftEndedReminderMessage(name, endTime string, endDate time.Time) string {
	return fmt.Sprintf("Reminder: Staff member %s shift ended at %s on %s (>20m ago). Please submit Z-Report!", name, endTime, shiftDateLabel(endDate))
}

// shiftAutoClockoutMessage is the management toast shown after the grace period
func shiftAutoClockoutMessage(name, endTime string, endDate time.Time) string {
	return fmt.Sprintf("Staff member %s was automatically clocked out after shift ended at %s on %s.", name, endTime, shiftDateLabel(endDate))
}

// shiftEndedForceLogoutMessage is the toast pushed to the staff member's own
func shiftEndedForceLogoutMessage(endTime string, endDate time.Time) string {
	return fmt.Sprintf("Your shift ended at %s on %s and the 20-minute grace period has passed. You have been clocked out.", endTime, shiftDateLabel(endDate))
}

// staffClockInMessage is the management toast for a clock-in, naming the
func staffClockInMessage(name string, isLate bool, latenessMins int) string {
	if isLate {
		return fmt.Sprintf("Staff member %s clocked in %d min late", name, latenessMins)
	}
	return fmt.Sprintf("Staff member %s clocked in", name)
}

func (s *Service) CheckAndAutoClockOut(hub *wshub.Hub) {
	shifts, err := s.db.GetOpenShifts()
	if err != nil || len(shifts) == 0 {
		return
	}

	dir := s.staffDirectory()

	now := time.Now()
	for _, shift := range shifts {
		staffName := strings.TrimSpace(dir[shift.StaffID].Name)
		if staffName == "" {
			staffName = shift.StaffID
		}
		// The employee's own workspace decides which bell this alert belongs to.
		staffWS := strings.ToUpper(strings.TrimSpace(dir[shift.StaffID].WorkspaceID))
		schedEnd := strings.TrimSpace(shift.ScheduledEnd)
		schedStart := strings.TrimSpace(shift.ScheduledStart)

		if schedEnd == "" {
			win, err := s.db.GetStaffShiftWindow(shift.StaffID, shift.ClockInTime)
			if err == nil && win != nil && win.EndTime != "" {
				schedEnd = win.EndTime
				schedStart = win.StartTime
			}
		}

		if schedEnd == "" {
			continue
		}

		endH, endM, err := parseHHMM(schedEnd)
		if err != nil {
			continue
		}

		shiftDay := shift.ClockInTime
		shiftEndDate := time.Date(shiftDay.Year(), shiftDay.Month(), shiftDay.Day(), endH, endM, 0, 0, now.Location())

		if schedStart != "" {
			startH, startM, serr := parseHHMM(schedStart)
			if serr == nil {
				startMins := startH*60 + startM
				endMins := endH*60 + endM
				if endMins < startMins {
					// Overnight shift
					shiftEndDate = shiftEndDate.AddDate(0, 0, 1)
				}
			}
		}

		// Grace period is 20 minutes past shift end
		graceDeadline := shiftEndDate.Add(20 * time.Minute)
		if now.Before(graceDeadline) {
			continue
		}

		if zErr := s.db.CanCashManagerClockOut(shift.StaffID); zErr != nil {
			go s.db.RecordAuditLog(shift.StaffID, staffName, staffWS, "AUTO_CLOCKOUT_BLOCKED",
				fmt.Sprintf(`{"module":"Staff [Attendance]","target_entity":"Staff: %s","context":"Auto-clockout blocked: cash manager owes Z-Report"}`, staffName), "WARNING")
			continue
		}

		// Auto clock out the staff member
		log.Printf("[AUTO-CLOCKOUT] Automatically clocking out staff %s (shift ended %s, deadline %s passed)", shift.StaffID, schedEnd, graceDeadline.Format("15:04"))
		if err := s.db.CloseShift(shift.ID, now, 0, false); err != nil {
			log.Printf("[AUTO-CLOCKOUT] Failed to close shift %s: %v", shift.ID, err)
			continue
		}

		go s.db.RecordAuditLog(shift.StaffID, "System", staffWS, "AUTO_CLOCK_OUT",
			fmt.Sprintf(`{"module":"Staff [Attendance]","target_entity":"Staff: %s","context":"Staff member auto-clocked out after shift end (%s) + 20min grace period expired"}`, staffName, schedEnd), "LOW")

		if hub != nil {
			hub.BroadcastUserClockedOut(shift.StaffID)
			hub.BroadcastForceLogout(shift.StaffID, shiftEndedForceLogoutMessage(schedEnd, shiftEndDate))
		}
	}
}

func parseHHMM(s string) (int, int, error) {
	var h, m int
	if _, err := fmt.Sscanf(strings.TrimSpace(s), "%d:%d", &h, &m); err != nil {
		return 0, 0, err
	}
	if h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, 0, fmt.Errorf("hour or minute out of range: %q", s)
	}
	return h, m, nil
}

