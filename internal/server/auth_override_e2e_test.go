package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"os"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/security"
	"github.com/officialmsc/rms/internal/biometrics"
)

type e2eBridge struct{}

func (e2eBridge) ValidateJWT(string) (string, bool, error) { return "ADMIN", true, nil }
func (e2eBridge) SanitizeInput(s string) (string, error)   { return s, nil }
func (e2eBridge) SignTransaction([]byte) (string, error)   { return "", nil }

// rosterToday writes a shift that is open right now for each named staff member,
// mirroring what the roster editor stores in settings["rms_roster_data"].
func rosterToday(t *testing.T, db database.DB, staff map[string]struct {
	role string
	ws   string
}) {
	t.Helper()

	byName := map[string]models.StaffEmployee{}
	list, err := db.ListStaff()
	if err != nil {
		t.Fatalf("list staff for roster: %v", err)
	}
	for _, s := range list {
		byName[s.Name] = s
	}

	now := time.Now()
	day := now.Format("2006-01-02")
	start := now.Add(-30 * time.Minute)
	end := now.Add(4 * time.Hour)

	entries := make([]map[string]any, 0, len(staff))
	for name, meta := range staff {
		rec, ok := byName[name]
		if !ok {
			t.Fatalf("roster: staff %q not found", name)
		}
		entries = append(entries, map[string]any{
			"id":           "e2e_shift_" + rec.ID,
			"employeeId":   rec.ID,
			"employeeName": name,
			"role":         meta.role,
			"workspace_id": meta.ws,
			"date":         day,
			"shiftBlock":   "e2e",
			"shiftLabel":   "E2E Shift",
			"startTime":    start.Format("15:04"),
			"endTime":      end.Format("15:04"),
			"status":       "scheduled",
		})
	}

	blob, err := json.Marshal(map[string]any{"schedule": entries})
	if err != nil {
		t.Fatalf("roster marshal: %v", err)
	}
	if err := db.UpdateSettings(map[string]any{"rms_roster_data": string(blob)}); err != nil {
		t.Fatalf("roster settings write: %v", err)
	}
}

func e2eErrorHandler() fiber.ErrorHandler {
	return func(c *fiber.Ctx, err error) error {
		code := fiber.StatusInternalServerError
		if e, ok := err.(*fiber.Error); ok {
			code = e.Code
		}
		return c.Status(code).JSON(fiber.Map{"error": err.Error()})
	}
}

// buildOverrideStack opens a real seeded SQLite DB, creates the staff fixtures used
// by the override matrix, and wires the real routing chain:
//   login (real handler) + [/api/v1] Auth -> WorkspaceContext -> ScopeGuard -> VerifyPin.
func buildOverrideStack(t *testing.T) (database.DB, *fiber.App) {
	t.Helper()
	db, err := database.Open(t.TempDir()+"/rms_override_e2e.db", "")
	if err != nil {
		t.Fatalf("open e2e db: %v", err)
	}
	t.Cleanup(func() { db.Close() })

	create := func(name, role, pin, ws string) {
		t.Helper()
		if _, err := db.CreateStaff(models.CreateStaffPayload{
			Name: name, Role: role, Pin: pin, WorkspaceID: ws,
			Email:     name + "@e2e.test",
			Phone:     "+15550000000",
			PayType:   "monthly",
			StartDate: "2024-01-01",
		}); err != nil {
			t.Fatalf("create fixture %s: %v", name, err)
		}
	}

	// Seeded by database.Open: "Superadmin Root" / "0000" (SUPERADMIN, global).
	create("Rest Mgr E2E", "MANAGER", "1111", "RESTAURANT")
	create("BG Mgr E2E", "MANAGER", "2222", "BAR_GRILL")
	create("Ghost Super E2E", "SUPERADMIN", "4321", "")
	create("Test Waiter E2E", "WAITER", "1234", "RESTAURANT")

	// Every non-admin login is gated on the roster (must be 30 min before the
	// shift start through to the end of the shift), so the managers and the
	// waiter need shifts covering right now.
	rosterToday(t, db, map[string]struct {
		role string
		ws   string
	}{
		"Rest Mgr E2E":    {"MANAGER", "RESTAURANT"},
		"BG Mgr E2E":      {"MANAGER", "BAR_GRILL"},
		"Test Waiter E2E": {"WAITER", "RESTAURANT"},
	})

	// Deactivate the ghost SUPERADMIN so test "inactive superadmin rejected" holds.
	staff, err := db.ListStaff()
	if err != nil {
		t.Fatalf("list staff: %v", err)
	}
	for _, s := range staff {
		if s.Name == "Ghost Super E2E" {
			if err := db.UpdateStaff(s.ID, models.UpdateStaffPayload{Status: "inactive", WorkspaceID: &s.WorkspaceID}); err != nil {
				t.Fatalf("deactivate ghost: %v", err)
			}
		}
		if s.Role != string(models.RoleSuperadmin) {
			_ = db.CreateShift(&models.Shift{
				ID:          "e2e_shift_" + s.ID,
				StaffID:     s.ID,
				ClockInTime: time.Now(),
				Status:      models.ShiftStatusOpen,
				ShiftLabel:  "E2E Shift",
			})
		}
	}

	sec := security.NewSecurityService(e2eBridge{})
	cwd, _ := os.Getwd()
	bioSvc := biometrics.NewService(db, cwd)
	authH := NewAuthHandler(db, bioSvc, nil)

	app := fiber.New(fiber.Config{ErrorHandler: e2eErrorHandler()})
	app.Post("/login", authH.Login)
	api := app.Group("/api/v1", middleware.Auth(sec), middleware.WorkspaceContext(), middleware.ScopeGuard())
	api.Post("/auth/override", authH.VerifyPin)
	return db, app
}

func e2eLogin(t *testing.T, app *fiber.App, username, pin, ws string) string {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{"username": username, "pin": pin, "workspace_id": ws})
	req := httptest.NewRequest("POST", "/login", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)
	var out struct {
		Token string `json:"token"`
		Error string `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode login: %v", err)
	}
	if resp.StatusCode != 200 || out.Token == "" {
		t.Fatalf("login %s (ws=%q) failed: status=%d error=%q", username, ws, resp.StatusCode, out.Error)
	}
	return out.Token
}

func e2eOverride(app *fiber.App, token, pin string) (*http.Response, map[string]interface{}) {
	payload, _ := json.Marshal(map[string]string{"pin": pin, "action": "REFUND", "context": "e2e"})
	req := httptest.NewRequest("POST", "/api/v1/auth/override", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, _ := app.Test(req, -1)
	body := map[string]interface{}{}
	_ = json.NewDecoder(resp.Body).Decode(&body)
	return resp, body
}

// TestAuthOverride_EndToEnd exercises real login -> real middleware chain -> real
// VerifyPin against a real seeded DB for the full role/workspace/PIN matrix.
func TestAuthOverride_EndToEnd(t *testing.T) {
	_, app := buildOverrideStack(t)

	cases := []struct {
		name        string
		operator    string
		operatorPin string
		operatorWS  string
		managerPin  string
		want        int
	}{
		{"superadmin approves Restaurant", "Superadmin Root", "0000", "RESTAURANT", "0000", 200},
		{"superadmin approves Bar & Grill", "Superadmin Root", "0000", "BAR_GRILL", "0000", 200},
		{"wrong pin rejected", "Superadmin Root", "0000", "RESTAURANT", "8888", 401},
		{"inactive superadmin rejected", "Superadmin Root", "0000", "RESTAURANT", "4321", 401},
		{"restaurant manager approves restaurant", "Rest Mgr E2E", "1111", "RESTAURANT", "1111", 200},
		{"restaurant manager cannot approve bar & grill", "BG Mgr E2E", "2222", "BAR_GRILL", "1111", 403},
		{"bar & grill manager cannot approve restaurant", "Rest Mgr E2E", "1111", "RESTAURANT", "2222", 403},
		{"bar & grill manager approves bar & grill", "BG Mgr E2E", "2222", "BAR_GRILL", "2222", 200},
		{"waiter pin cannot authorize (unauthorized role)", "Test Waiter E2E", "1234", "RESTAURANT", "1234", 401},
		{"waiter authorised by superadmin pin succeeds", "Test Waiter E2E", "1234", "RESTAURANT", "0000", 200},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			token := e2eLogin(t, app, tc.operator, tc.operatorPin, tc.operatorWS)
			resp, body := e2eOverride(app, token, tc.managerPin)
			if resp.StatusCode != tc.want {
				t.Fatalf("expected %d, got %d (body=%v)", tc.want, resp.StatusCode, body)
			}
			if tc.want == 200 {
				mgr, ok := body["manager"].(map[string]interface{})
				if !ok {
					t.Fatalf("expected manager object in 200 body, got %v", body)
				}
				if mgr["id"] == nil || mgr["name"] == nil || mgr["role"] == nil {
					t.Errorf("manager object missing id/name/role: %v", mgr)
				}
				if _, leak := mgr["pin"]; leak {
					t.Error("manager response must not contain a pin")
				}
			} else {
				if _, hasManager := body["manager"]; hasManager {
					t.Error("failure response must not include a manager object")
				}
			}
		})
	}
}

// TestAuthOverride_ValidPINNeverRateLimited guards the original regression: the
// old blanket router limiter 429'd a VALID superadmin PIN on the 6th request
// within a minute ([200 200 200 200 200 429]). With the failure-only guard, any
// number of successful overrides must never be throttled.
func TestAuthOverride_ValidPINNeverRateLimited(t *testing.T) {
	_, app := buildOverrideStack(t)
	token := e2eLogin(t, app, "Superadmin Root", "0000", "")
	for i := 0; i < 8; i++ {
		resp, _ := e2eOverride(app, token, "0000")
		if resp.StatusCode != 200 {
			t.Fatalf("valid superadmin PIN rejected (request %d): status=%d", i+1, resp.StatusCode)
		}
	}
}

// TestAuthOverride_BruteForceLockout verifies the failure-only guard still blocks
// brute force: after repeated wrong PINs the user is throttled, and a correct PIN
// immediately after clears the counter.
func TestAuthOverride_BruteForceLockout(t *testing.T) {
	_, app := buildOverrideStack(t)
	token := e2eLogin(t, app, "Superadmin Root", "0000", "")

	statuses := []int{}
	for i := 0; i < 6; i++ {
		resp, _ := e2eOverride(app, token, "8888")
		statuses = append(statuses, resp.StatusCode)
	}
	t.Logf("override statuses for 6 consecutive WRONG pins: %v", statuses)
	for i, s := range statuses[:5] {
		if s != 401 {
			t.Errorf("wrong pin request %d: expected 401, got %d", i+1, s)
		}
	}
	if statuses[5] != 429 {
		t.Errorf("expected 6th wrong pin to be throttled (429), got %d", statuses[5])
	}

	resp, _ := e2eOverride(app, token, "0000")
	if resp.StatusCode != 200 {
		t.Fatalf("valid pin after failed attempts must succeed (success clears lockout), got %d", resp.StatusCode)
	}
}