package models

import "time"

type ShiftStatus string

const (
	ShiftStatusOpen          ShiftStatus = "OPEN"
	ShiftStatusClosed        ShiftStatus = "CLOSED"
	ShiftStatusResumePending ShiftStatus = "RESUME_PENDING"
)

type Shift struct {
	ID           string      `json:"id"`
	StaffID      string      `json:"staff_id"`
	ClockInTime  time.Time   `json:"clock_in_time"`
	ClockOutTime *time.Time  `json:"clock_out_time,omitempty"`
	Status       ShiftStatus `json:"status"`

	// Lateness recorded on the FIRST clock-in of the shift. Persisted so the
	// Salary & Lateness figures are the same for everyone (staff member,
	// superadmin, another device) instead of living only in one browser's
	// localStorage. Never recomputed on a session resume.
	LatenessMins int    `json:"lateness_mins"`
	IsLate       bool   `json:"is_late"`
	ShiftLabel   string `json:"shift_label,omitempty"`
	ScheduledStart string `json:"scheduled_start,omitempty"` // "HH:MM"
	ScheduledEnd   string `json:"scheduled_end,omitempty"`   // "HH:MM"
	EarlyLeaveMins int    `json:"early_leave_mins"`
	IsEarlyLeave   bool   `json:"is_early_leave"`
	IsResume       bool   `json:"is_resume,omitempty"`

	// Manual override fields
	ManualOverride bool   `json:"manual_override"`
	OverrideReason string `json:"override_reason,omitempty"`
	OverrideBy     string `json:"override_by,omitempty"`
}

// ClockInMeta is the lateness context a client reports when it records a genuine
// first clock-in. LatenessMins is expected to have already had the
// LatenessGraceMinutes grace applied and to be a whole number of minutes.
type ClockInMeta struct {
	LatenessMins   int    `json:"lateness_mins"`
	IsLate         bool   `json:"is_late"`
	ShiftLabel     string `json:"shift_label,omitempty"`
	ScheduledStart string `json:"scheduled_start,omitempty"`
	ScheduledEnd   string `json:"scheduled_end,omitempty"`

	// Manual override metadata
	ManualOverride bool   `json:"manual_override"`
	OverrideReason string `json:"override_reason,omitempty"`
	OverrideBy     string `json:"override_by,omitempty"`
}

// ClockInGraceMinutes is how long BEFORE a scheduled shift start a staff member
// may clock in. After the start time they are late by however many minutes they
// missed, but are still allowed in for the remainder of the shift.
const ClockInGraceMinutes = 30

// LatenessGraceMinutes is the late-arrival grace period. Arriving up to this many
// minutes after the scheduled start is NOT recorded as lateness, so it is never
// shown in Salary & Lateness and never produces a pay deduction. Only lateness
// beyond it (LatenessMins > LatenessGraceMinutes) is recorded.
const LatenessGraceMinutes = 10

// ShiftWindow is the resolved clock-in window for a staff member relative to a
// scheduled roster shift.
//
// It is the server-side authority for "may this person log in right now?", which
// used to be decided only in the browser and was therefore trivially bypassable.
// A staff member with no scheduled shift has HasShift=false and Allowed=false.
type ShiftWindow struct {
	// HasShift is true when the staff member has at least one roster shift
	// covering today or yesterday (yesterday covers overnight shifts still
	// running past midnight).
	HasShift bool `json:"has_shift"`

	// Allowed is true when now falls inside [ShiftStart-30m, ShiftEnd].
	Allowed bool `json:"allowed"`

	// IsLate / LatenessMins describe arriving after the scheduled start.
	IsLate       bool `json:"is_late"`
	LatenessMins int  `json:"lateness_mins"`

	// The matched (or nearest upcoming) scheduled shift.
	Date      string `json:"date,omitempty"`
	StartTime string `json:"start_time,omitempty"` // "HH:MM"
	EndTime   string `json:"end_time,omitempty"`   // "HH:MM"
	Label     string `json:"label,omitempty"`

	ShiftStart time.Time `json:"shift_start,omitempty"`
	ShiftEnd   time.Time `json:"shift_end,omitempty"`

	// WindowOpens is ShiftStart minus ClockInGraceMinutes; WindowCloses is
	// ShiftEnd. Both are zero when no shift was found.
	WindowOpens  time.Time `json:"window_opens,omitempty"`
	WindowCloses time.Time `json:"window_closes,omitempty"`

	// NextWindowOpens is when the staff member next becomes eligible, used to
	// build a helpful denial message when Allowed is false but a shift exists.
	NextWindowOpens *time.Time `json:"next_window_opens,omitempty"`

	// Reason is a human-readable explanation suitable for the login screen.
	Reason string `json:"reason,omitempty"`
}

// RegisterShiftState holds the live financial register shift and opening float
// scoped to a specific workspace (e.g. RESTAURANT or BAR_GRILL).
type RegisterShiftState struct {
	WorkspaceID      string  `json:"workspace_id"`
	ShiftID          string  `json:"shift_id"`
	OpenedAt         string  `json:"opened_at"`
	OpeningFloat     float64 `json:"opening_float"`
	FloatSetManually bool    `json:"float_set_manually"`
	SetByID          string  `json:"set_by_id,omitempty"`
	SetByName        string  `json:"set_by_name,omitempty"`
	SetAt            string  `json:"set_at,omitempty"`
	Status           string  `json:"status"` // "OPEN" | "CLOSED"
}
