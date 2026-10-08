package attendance

import (
	"errors"
	"fmt"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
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
	// Check if they already completed a shift today
	completed, err := s.db.HasCompletedShiftToday(userID)
	if err != nil {
		return nil, fmt.Errorf("failed to check completed shifts: %w", err)
	}
	if completed {
		return nil, errors.New("ALREADY_COMPLETED_SHIFT")
	}
	// Lateness is computed HERE, from the roster, rather than taken from the
	// request. This number becomes a pay deduction, so it must not be something a
	// client can inflate; GetStaffShiftWindow already applies the grace period and
	// floors to whole minutes.
	now := time.Now()
	latenessMins := 0
	schedStart, schedEnd, label := "", "", ""

	if win, werr := s.db.GetStaffShiftWindow(userID, now); werr == nil && win != nil && win.Allowed {
		latenessMins = win.LatenessMins
		schedStart, schedEnd, label = win.StartTime, win.EndTime, win.Label
	} else {
		// No resolvable roster (a caller outside the normal clock-in path, or a
		// roster read that failed). Fall back to the reported value, still
		// normalised to whole minutes with the grace period applied.
		latenessMins = int(meta.LatenessMins)
		if latenessMins < 0 {
			latenessMins = 0
		}
		if latenessMins <= models.LatenessGraceMinutes {
			latenessMins = 0
		}
		schedStart, schedEnd, label = meta.ScheduledStart, meta.ScheduledEnd, meta.ShiftLabel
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
	}

	if err := s.db.CreateShift(shift); err != nil {
		return nil, fmt.Errorf("failed to create shift: %w", err)
	}

	go s.db.RecordAuditLog(userID, "System", "SYSTEM", "CLOCK_IN", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"Staff: %s","context":"Staff member clocked in"}`, userID), "LOW")

	return shift, nil
}

// ClockOut closes the staff member's open shift.
//
// This is the only thing that makes a shift non-active. Until it runs, later logins
// are session resumes and the original clock-in time / lateness remain authoritative.
func (s *Service) ClockOut(userID string) error {
	activeShift, err := s.db.GetActiveShift(userID)
	if err != nil {
		return fmt.Errorf("failed to check active shift: %w", err)
	}
	if activeShift == nil {
		return ErrNotClockedIn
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
		return fmt.Errorf("failed to close shift: %w", err)
	}

	go s.db.RecordAuditLog(userID, "System", "SYSTEM", "CLOCK_OUT", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"Staff: %s","context":"Staff member clocked out"}`, userID), "LOW")

	return nil
}
