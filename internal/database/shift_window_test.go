package database

import (
	"encoding/json"
	"testing"
	"time"
)

// seedRoster writes a schedule into settings["rms_roster_data"] — the same place
// the roster editor persists it, and the source of truth on a fresh install.
func seedRoster(t *testing.T, db DB, entries []map[string]any) {
	t.Helper()
	blob, err := json.Marshal(map[string]any{"schedule": entries})
	if err != nil {
		t.Fatalf("marshal roster: %v", err)
	}
	if err := db.UpdateSettings(map[string]any{"rms_roster_data": string(blob)}); err != nil {
		t.Fatalf("write roster settings: %v", err)
	}
}

func openShiftWindowDB(t *testing.T) DB {
	t.Helper()
	db, err := Open(t.TempDir()+"/shift_window.db", "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func shiftEntry(staffID, date, start, end string) map[string]any {
	return map[string]any{
		"id":         "roster_" + staffID + "_" + date,
		"employeeId": staffID,
		"role":       "WAITER",
		"date":       date,
		"shiftLabel": "Test Shift",
		"startTime":  start,
		"endTime":    end,
		"status":     "scheduled",
	}
}

// TestGetStaffShiftWindow_OvernightShift is the regression test for a shift that
// started yesterday and runs past midnight: the login gate must still see it as
// "during the shift", which requires looking back one day rather than only today.
func TestGetStaffShiftWindow_OvernightShift(t *testing.T) {
	db := openShiftWindowDB(t)

	day := time.Date(2026, 10, 8, 0, 0, 0, 0, time.Local)
	// Yesterday 20:00 → today 04:00.
	seedRoster(t, db, []map[string]any{
		shiftEntry("emp_overnight", day.AddDate(0, 0, -1).Format("2006-01-02"), "20:00", "04:00"),
	})

	shiftStart := day.AddDate(0, 0, -1).Add(20 * time.Hour)

	cases := []struct {
		name     string
		now      time.Time
		allowed  bool
		isLate   bool
		lateMins int
	}{
		{"31 minutes before the start is too early", shiftStart.Add(-31 * time.Minute), false, false, 0},
		{"30 minutes before the start is the first allowed moment", shiftStart.Add(-30 * time.Minute), true, false, 0},
		{"right after the start is inside the late grace period", shiftStart.Add(time.Minute), true, false, 0},
		{"10 minutes late is the last grace-period minute", shiftStart.Add(10 * time.Minute), true, false, 0},
		{"11 minutes late is recorded", shiftStart.Add(11 * time.Minute), true, true, 11},
		{"after midnight, still mid-shift", day.Add(2 * time.Hour), true, true, 360},
		{"late arrival mid-shift", day.Add(3*time.Hour + 20*time.Minute), true, true, 440},
		{"after the shift ends", day.Add(5 * time.Hour), false, false, 0},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			win, err := db.GetStaffShiftWindow("emp_overnight", tc.now)
			if err != nil {
				t.Fatalf("GetStaffShiftWindow: %v", err)
			}
			if !win.HasShift {
				t.Fatal("HasShift = false; the overnight shift was not found")
			}
			if win.Allowed != tc.allowed {
				t.Fatalf("Allowed = %v (reason=%q), want %v", win.Allowed, win.Reason, tc.allowed)
			}
			if win.IsLate != tc.isLate {
				t.Errorf("IsLate = %v, want %v", win.IsLate, tc.isLate)
			}
			if win.LatenessMins != tc.lateMins {
				t.Errorf("LatenessMins = %d, want %d", win.LatenessMins, tc.lateMins)
			}
			if !win.Allowed && win.Reason == "" {
				t.Error("refusal carried no reason")
			}
		})
	}
}

// TestGetStaffShiftWindow_NoRoster makes sure an unrostered staff member is
// refused rather than waved through.
func TestGetStaffShiftWindow_NoRoster(t *testing.T) {
	db := openShiftWindowDB(t)

	day := time.Date(2026, 10, 8, 12, 0, 0, 0, time.Local)
	// Someone else is rostered today — it must not leak into this lookup.
	seedRoster(t, db, []map[string]any{
		shiftEntry("emp_somebodyelse", day.Format("2006-01-02"), "08:00", "16:00"),
	})

	win, err := db.GetStaffShiftWindow("emp_nobody", day)
	if err != nil {
		t.Fatalf("GetStaffShiftWindow: %v", err)
	}
	if win.Allowed {
		t.Fatal("Allowed = true for a staff member with no shift")
	}
	if win.HasShift {
		t.Error("HasShift = true for a staff member with no shift")
	}
	if win.Reason == "" {
		t.Error("refusal carried no reason")
	}
}

// TestGetStaffShiftWindow_RosterEditsTakeEffect is the regression test for a
// login gate that must never serve a STALE schedule.
//
// The roster editor writes settings["rms_roster_data"]. If the lookup kept
// answering from the derived `roster` SQL table after its first read, a manager
// re-assigning a shift would have no effect and staff would be refused on the
// strength of a schedule that no longer exists.
func TestGetStaffShiftWindow_RosterEditsTakeEffect(t *testing.T) {
	db := openShiftWindowDB(t)

	day := time.Date(2026, 10, 8, 0, 0, 0, 0, time.Local)
	now := day.Add(10 * time.Hour) // 10:00

	// 1st roster: not scheduled today at all.
	seedRoster(t, db, []map[string]any{
		shiftEntry("emp_edits", "2026-10-09", "08:00", "16:00"),
	})
	if win, err := db.GetStaffShiftWindow("emp_edits", now); err != nil {
		t.Fatalf("GetStaffShiftWindow: %v", err)
	} else if win.Allowed {
		t.Fatal("Allowed = true with no shift today (before the edit)")
	}

	// 2nd roster: the manager assigns a shift covering right now.
	seedRoster(t, db, []map[string]any{
		shiftEntry("emp_edits", day.Format("2006-01-02"), "08:00", "16:00"),
	})
	win, err := db.GetStaffShiftWindow("emp_edits", now)
	if err != nil {
		t.Fatalf("GetStaffShiftWindow: %v", err)
	}
	if !win.Allowed {
		t.Fatalf("Allowed = false after the manager assigned a covering shift (reason=%q)", win.Reason)
	}
	if !win.IsLate || win.LatenessMins != 120 {
		t.Errorf("lateness = %v/%d, want late by 120", win.IsLate, win.LatenessMins)
	}

	// 3rd roster: the manager removes them again — must go back to blocked.
	seedRoster(t, db, []map[string]any{
		shiftEntry("emp_edits", "2026-10-09", "08:00", "16:00"),
	})
	if win, err := db.GetStaffShiftWindow("emp_edits", now); err != nil {
		t.Fatalf("GetStaffShiftWindow: %v", err)
	} else if win.Allowed {
		t.Fatal("Allowed = true after the manager removed the shift")
	}
}

// TestGetStaffShiftWindow_PrefersLatestStartedShift covers overlapping shifts
// (a late shift followed by an early one): the later start is the one you are on.
func TestGetStaffShiftWindow_PrefersLatestStartedShift(t *testing.T) {
	db := openShiftWindowDB(t)

	day := time.Date(2026, 10, 8, 0, 0, 0, 0, time.Local)
	seedRoster(t, db, []map[string]any{
		shiftEntry("emp_overlap", day.Format("2006-01-02"), "08:00", "20:00"),
		shiftEntry("emp_overlap", day.Format("2006-01-02"), "14:00", "22:00"),
	})

	win, err := db.GetStaffShiftWindow("emp_overlap", day.Add(15*time.Hour))
	if err != nil {
		t.Fatalf("GetStaffShiftWindow: %v", err)
	}
	if !win.Allowed {
		t.Fatalf("Allowed = false (reason=%q), want true", win.Reason)
	}
	if win.StartTime != "14:00" {
		t.Errorf("matched shift = %s, want the 14:00 shift", win.StartTime)
	}
	if !win.IsLate || win.LatenessMins != 60 {
		t.Errorf("lateness = %v/%d mins, want late by 60", win.IsLate, win.LatenessMins)
	}
}

func TestGetStaffShiftWindow_RostersByWorkspaceFallback(t *testing.T) {
	db := openShiftWindowDB(t)

	day := time.Date(2026, 10, 8, 0, 0, 0, 0, time.Local)
	blob, err := json.Marshal(map[string]any{
		"schedule": []map[string]any{
			shiftEntry("emp_bar", day.Format("2006-01-02"), "08:00", "16:00"),
		},
		"rostersByWorkspace": map[string]any{
			"RESTAURANT": []map[string]any{
				shiftEntry("emp_rest", day.Format("2006-01-02"), "09:00", "17:00"),
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal roster: %v", err)
	}
	if err := db.UpdateSettings(map[string]any{"rms_roster_data": string(blob)}); err != nil {
		t.Fatalf("write roster: %v", err)
	}

	win, err := db.GetStaffShiftWindow("emp_rest", day.Add(9*time.Hour+5*time.Minute))
	if err != nil {
		t.Fatalf("GetStaffShiftWindow: %v", err)
	}
	if !win.Allowed {
		t.Fatalf("Allowed = false (reason=%q), want true for RESTAURANT shift stored in rostersByWorkspace", win.Reason)
	}
	if win.StartTime != "09:00" {
		t.Errorf("StartTime = %q, want 09:00", win.StartTime)
	}
}
