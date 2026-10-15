package attendance

import (
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/google/uuid"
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
//
// This is the normal case for a re-login (inactivity lock, screen wake, workspace
// switch). Callers MUST treat it as a "session resume": no new shift row, no change
// to the original clock_in_time, and no recomputation of lateness.
var ErrAlreadyClockedIn = errors.New("ALREADY_CLOCKED_IN")

// ErrNotClockedIn signals there is no open shift to close.
var ErrNotClockedIn = errors.New("NOT_CLOCKED_IN")

// ErrOutsideShiftWindow signals the staff member has no shift scheduled right now,
// or their scheduled shift is outside the clock-in window (which opens
// ClockInGraceMinutes before the start and closes at the end of the shift).
//
// It carries the resolved window so the handler can show the staff member exactly
// when they are allowed in instead of a generic refusal.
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
//
// meta carries the lateness computed by the client on the genuine first
// clock-in. It is written once, here, and never recomputed: a resume returns the
// existing shift untouched. Persisting it is what lets the Salary & Lateness tab
// show the same figure to the staff member, to a superadmin on another device,
// and after a restart.
func (s *Service) ClockIn(userID string, meta models.ClockInMeta) (*models.Shift, error) {
	// Idempotency: an open shift already exists → this is a session resume, not a
	// fresh clock-in. Return the EXISTING shift untouched so clock_in_time and any
	// lateness computed on that first clock-in are preserved for the whole day.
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
		go s.db.RecordAuditLog(userID, author, "SUPERADMIN", "MANUAL_CLOCK_IN_OVERRIDE", fmt.Sprintf(`{"module":"Staff [Attendance]","target_entity":"Staff: %s","reason":"%s","override_by":"%s"}`, userID, meta.OverrideReason, author), "MEDIUM")
	} else {
		go s.db.RecordAuditLog(userID, "System", "SYSTEM", "CLOCK_IN", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"Staff: %s","context":"Staff member clocked in"}`, userID), "LOW")
	}

	return shift, nil
}

// ForceClockOut closes an active shift without blocking on Z-Report enforcement,
// used when Superadmin administratively kicks or closes a staff member's shift.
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
//
// This is the only thing that makes a shift non-active. Until it runs, later logins
// are session resumes and the original clock-in time / lateness remain authoritative.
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

	go s.db.RecordAuditLog(userID, "System", "SYSTEM", "CLOCK_OUT", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"Staff: %s","context":"Staff member clocked out"}`, userID), "LOW")

	return activeShift, nil
}


func (s *Service) ResumeShiftToday(userID string) error {
	return s.db.ResumeShiftToday(userID)
}

// StartAutoClockoutWorker starts a background worker that checks open shifts periodically.
// If a staff member's shift ended >= 20 minutes ago and they haven't clocked out,
// it automatically closes the shift and notifies the clients to kick the staff to login.
func (s *Service) StartAutoClockoutWorker(hub *wshub.Hub) {
	ticker := time.NewTicker(20 * time.Second)
	go func() {
		for range ticker.C {
			s.CheckAndAutoClockOut(hub)
		}
	}()
}

// staffDirectory builds a staff ID → record lookup once per pass so alerts and
// toasts can name the employee instead of leaking a raw emp_###### identifier,
// and can carry the employee's workspace so a Bar & Grill clock-in never shows
// up in the Restaurant notification bell.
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
// alerts about them are only delivered inside that workspace. Unknown staff
// members resolve to "" (venue-wide) rather than guessing a workspace.
func (s *Service) staffWorkspace(staffID string) string {
	return strings.ToUpper(strings.TrimSpace(s.staffDirectory()[staffID].WorkspaceID))
}

// staffName resolves a single staff member's display name, falling back to the
// raw ID only when the record genuinely cannot be found.
func (s *Service) staffName(staffID string) string {
	if name := s.staffNames()[staffID]; name != "" {
		return name
	}
	return staffID
}

// shiftDateLabel renders the calendar day a shift ended on, so the toast says
// which day's shift is in question rather than only the wall-clock time.
func shiftDateLabel(endDate time.Time) string {
	return endDate.Format("02 Jan 2006")
}

// shiftEndedReminderMessage is the management toast shown when a cash handler
// still owes a Z-Report past their shift end. It names the employee and the
// shift's date instead of echoing a raw emp_###### identifier.
func shiftEndedReminderMessage(name, endTime string, endDate time.Time) string {
	return fmt.Sprintf("Reminder: Staff member %s shift ended at %s on %s (>20m ago). Please submit Z-Report!", name, endTime, shiftDateLabel(endDate))
}

// shiftAutoClockoutMessage is the management toast shown after the grace period
// expired and the staff member was clocked out automatically.
func shiftAutoClockoutMessage(name, endTime string, endDate time.Time) string {
	return fmt.Sprintf("Staff member %s was automatically clocked out after shift ended at %s on %s.", name, endTime, shiftDateLabel(endDate))
}

// shiftEndedForceLogoutMessage is the toast pushed to the staff member's own
// terminal when their session is ended after the grace period.
func shiftEndedForceLogoutMessage(endTime string, endDate time.Time) string {
	return fmt.Sprintf("Your shift ended at %s on %s and the 20-minute grace period has passed. You have been clocked out.", endTime, shiftDateLabel(endDate))
}

// staffClockInMessage is the management toast for a clock-in, naming the
// employee rather than echoing their emp_###### identifier.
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

		// If scheduled_end is missing from shift record, try to resolve from roster window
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

		// Staff shift ended >= 20 minutes ago!
		// Check if blocked by Z-Report for cash managers
		if zErr := s.db.CanCashManagerClockOut(shift.StaffID); zErr != nil {
			// Cash manager owes Z-report, send notification reminder instead of kicking blindly
			if hub != nil {
				hub.BroadcastNotification(models.Notification{
					ID:            uuid.NewString(),
					Type:          "staff",
					Message:       shiftEndedReminderMessage(staffName, schedEnd, shiftEndDate),
					TargetID:      shift.StaffID,
					ActionContext: "view_staff",
					WorkspaceID:   staffWS,
					Severity:      "WARNING",
				}, "MANAGEMENT")
			}
			continue
		}

		// Auto clock out the staff member
		log.Printf("[AUTO-CLOCKOUT] Automatically clocking out staff %s (shift ended %s, deadline %s passed)", shift.StaffID, schedEnd, graceDeadline.Format("15:04"))
		if err := s.db.CloseShift(shift.ID, now, 0, false); err != nil {
			log.Printf("[AUTO-CLOCKOUT] Failed to close shift %s: %v", shift.ID, err)
			continue
		}

		go s.db.RecordAuditLog(shift.StaffID, "System", "SYSTEM", "AUTO_CLOCK_OUT",
			fmt.Sprintf(`{"module":"System [Staff]","target_entity":"Staff: %s","context":"Staff member auto-clocked out after shift end (%s) + 20min grace period expired"}`, shift.StaffID, schedEnd), "LOW")

		if hub != nil {
			hub.BroadcastUserClockedOut(shift.StaffID)
			hub.BroadcastForceLogout(shift.StaffID, shiftEndedForceLogoutMessage(schedEnd, shiftEndDate))
			hub.BroadcastNotification(models.Notification{
				ID:            uuid.NewString(),
				Type:          "staff",
				Message:       shiftAutoClockoutMessage(staffName, schedEnd, shiftEndDate),
				TargetID:      shift.StaffID,
				ActionContext: "view_staff",
				WorkspaceID:   staffWS,
				Severity:      "INFO",
			}, "MANAGEMENT")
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

