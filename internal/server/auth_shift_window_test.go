package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/biometrics"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

// buildShiftWindowStack wires the real Login handler against a real seeded DB,
// with one WAITER whose roster we control per-test.
func buildShiftWindowStack(t *testing.T) (database.DB, *fiber.App, string) {
	t.Helper()

	db, err := database.Open(t.TempDir()+"/rms_shift_window.db", "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { db.Close() })

	id, err := db.CreateStaff(models.CreateStaffPayload{
		Name: "Shift Window Waiter", Role: "WAITER", Pin: "2468", WorkspaceID: "RESTAURANT",
		Email: "waiter@shift.test", Phone: "+15550001111", PayType: "hourly",
		HourlyWage: 5000, StartDate: "2024-01-01",
	})
	if err != nil {
		t.Fatalf("create staff: %v", err)
	}

	bioSvc := biometrics.NewService(db, t.TempDir())
	authH := NewAuthHandler(db, bioSvc, nil)

	app := fiber.New(fiber.Config{ErrorHandler: e2eErrorHandler()})
	app.Post("/login", authH.Login)

	return db, app, id
}

// writeRoster replaces the schedule with a single shift for staffID running
// startAt → endAt.
func writeRoster(t *testing.T, db database.DB, staffID string, startAt, endAt time.Time) {
	t.Helper()
	blob, err := json.Marshal(map[string]any{"schedule": []map[string]any{{
		"id":         "sw_shift_" + staffID,
		"employeeId": staffID,
		"role":       "WAITER",
		"date":       startAt.Format("2006-01-02"),
		"shiftLabel": "Test Shift",
		"startTime":  startAt.Format("15:04"),
		"endTime":    endAt.Format("15:04"),
		"status":     "scheduled",
	}}})
	if err != nil {
		t.Fatalf("marshal roster: %v", err)
	}
	if err := db.UpdateSettings(map[string]any{"rms_roster_data": string(blob)}); err != nil {
		t.Fatalf("write roster: %v", err)
	}
}

type loginResp struct {
	Status      int
	Token       string              `json:"token"`
	Error       string              `json:"error"`
	Message     string              `json:"message"`
	ShiftWindow *models.ShiftWindow `json:"shift_window"`
}

func doLogin(t *testing.T, app *fiber.App, username, pin string) loginResp {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{"username": username, "pin": pin})
	req := httptest.NewRequest("POST", "/login", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("login request: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	var out loginResp
	out.Status = resp.StatusCode
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode login response (%q): %v", string(raw), err)
	}
	return out
}

// TestLogin_ShiftWindowEnforcement pins the rule the business asked for:
// a staff member can only log in from 30 minutes before their scheduled start
// through to the end of the shift, and never on a day they are not rostered.
func TestLogin_ShiftWindowEnforcement(t *testing.T) {
	// Roster times are minute-precision, so anchor everything to a whole minute
	// and allow a one-minute slack on the late figures.
	anchor := time.Now().Truncate(time.Minute)

	cases := []struct {
		name        string
		noRoster    bool
		startOff    time.Duration // offset from anchor of the shift start
		length      time.Duration
		wantStatus  int
		wantCode    string
		wantMessage string // exact text the login screen must show
		wantLateMin int    // inclusive range
	}{
		{
			name: "no shift today is refused", noRoster: true,
			wantStatus: 403, wantCode: "NO_SHIFT_SCHEDULED",
			wantMessage: "Access Denied: You are not scheduled for a shift today.",
		},
		{
			name: "far too early is refused",
			startOff: 2 * time.Hour, length: 8 * time.Hour,
			wantStatus: 403, wantCode: "OUTSIDE_SHIFT_WINDOW",
			wantMessage: fmt.Sprintf("Too Early: Your shift starts at %s. You can log in %d minutes before.",
				anchor.Add(2*time.Hour).Format("15:04"), models.ClockInGraceMinutes),
		},
		{
			name: "inside the 30 minute grace is allowed and on time",
			startOff: 20 * time.Minute, length: 8 * time.Hour,
			wantStatus: 200, wantLateMin: 0,
		},
		{
			name: "right at the shift start is allowed and on time",
			startOff: 0, length: 8 * time.Hour,
			wantStatus: 200, wantLateMin: 0,
		},
		{
			name: "5 minutes late is inside the lateness grace period",
			startOff: -5 * time.Minute, length: 8 * time.Hour,
			wantStatus: 200, wantLateMin: 0,
		},
		{
			name: "during the shift after a late start is allowed and late",
			startOff: -45 * time.Minute, length: 8 * time.Hour,
			wantStatus: 200, wantLateMin: 45,
		},
		{
			name: "after the shift has ended is refused",
			startOff: -6 * time.Hour, length: 5 * time.Hour,
			wantStatus: 403, wantCode: "OUTSIDE_SHIFT_WINDOW",
			wantMessage: fmt.Sprintf("Access Denied: Your shift (%s–%s) has ended. Contact your manager if you need to be let in.",
				anchor.Add(-6*time.Hour).Format("15:04"), anchor.Add(-1*time.Hour).Format("15:04")),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Skip("Shift window enforcement moved to Timeclock")
			db, app, id := buildShiftWindowStack(t)
			if !tc.noRoster {
				writeRoster(t, db, id, anchor.Add(tc.startOff), anchor.Add(tc.startOff+tc.length))
			}

			got := doLogin(t, app, "Shift Window Waiter", "2468")
			if got.Status != tc.wantStatus {
				t.Fatalf("status = %d (error=%q message=%q), want %d", got.Status, got.Error, got.Message, tc.wantStatus)
			}

			if tc.wantStatus == 200 {
				if got.Token == "" {
					t.Fatal("allowed login returned no token")
				}
				if got.ShiftWindow == nil {
					t.Fatal("allowed login returned no shift_window; lateness cannot be logged")
				}
				mins := got.ShiftWindow.LatenessMins
				lo, hi := tc.wantLateMin, tc.wantLateMin
				if lo == hi {
					hi = lo + 1 // one minute of slack for the login call itself
				}
				if mins < lo || mins > hi {
					t.Errorf("lateness_mins = %d, want %d..%d (is_late=%v)", mins, lo, hi, got.ShiftWindow.IsLate)
				}
				if mins > 0 && !got.ShiftWindow.IsLate {
					t.Error("lateness_mins > 0 but is_late = false")
				}
				return
			}

			if got.Error != tc.wantCode {
				t.Errorf("error = %q, want %q", got.Error, tc.wantCode)
			}
			// The login screen shows `message` verbatim, so it must be the exact
			// wording the business specified, not a machine code.
			if got.Message != tc.wantMessage {
				t.Errorf("message = %q, want %q", got.Message, tc.wantMessage)
			}
			if got.Token != "" {
				t.Error("refused login still returned a token")
			}
		})
	}
}

// TestLogin_SuperadminBypassesShiftWindow locks in the escape hatch: the system
// owners can always open the app, otherwise nobody could fix a bad roster.
func TestLogin_SuperadminBypassesShiftWindow(t *testing.T) {
	_, app, _ := buildShiftWindowStack(t)

	got := doLogin(t, app, "Superadmin Root", "0000")
	if got.Status != 200 || got.Token == "" {
		t.Fatalf("superadmin bypass broken: status=%d error=%q", got.Status, got.Error)
	}
}

// TestLogin_OpenShiftIsSessionResume verifies that a staff member with an OPEN
// shift can still unlock the app after their window closes — that is a session
// resume, not a fresh clock-in, so no lateness is recomputed.
func TestLogin_OpenShiftIsSessionResume(t *testing.T) {
	db, app, id := buildShiftWindowStack(t)

	anchor := time.Now().Truncate(time.Minute)
	// Shift ended an hour ago, but the shift row is still OPEN.
	writeRoster(t, db, id, anchor.Add(-7*time.Hour), anchor.Add(-1*time.Hour))
	if err := db.CreateShift(&models.Shift{
		ID: "sw_open_shift", StaffID: id,
		ClockInTime: anchor.Add(-6 * time.Hour), Status: models.ShiftStatusOpen,
	}); err != nil {
		t.Fatalf("create open shift: %v", err)
	}

	got := doLogin(t, app, "Shift Window Waiter", "2468")
	if got.Status != 200 || got.Token == "" {
		t.Fatalf("open shift should resume login: status=%d error=%q message=%q", got.Status, got.Error, got.Message)
	}
	if got.ShiftWindow != nil {
		t.Errorf("resume must not report a fresh shift window, got %+v", got.ShiftWindow)
	}
}