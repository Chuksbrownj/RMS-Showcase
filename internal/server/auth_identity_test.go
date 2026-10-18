package server

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/golang-jwt/jwt/v5"
	"github.com/officialmsc/rms/internal/biometrics"
	"github.com/officialmsc/rms/internal/models"
)

// identityDB simulates the real sqlite behaviour that caused the identity leak:
// the PIN belongs to Sarah, but the login screen sent a different (stale) username.
type identityDB struct {
	*mockDB
}

func (d *identityDB) AuthenticateByPin(_, pin string) (string, error) {
	if pin == "2847" {
		return "emp_sarah:WAITER", nil
	}
	return "", os.ErrPermission
}
func (d *identityDB) GetStaffWorkspaceID(id string) (string, error) {
	if id == "emp_sarah" {
		return "Bar & Grill", nil // non-canonical spelling on the staff record
	}
	return "", nil
}
func (d *identityDB) RecordAuditLog(_, _, _, _, _, _ string) error { return nil }

// GetStaffShiftWindow keeps this test focused on token identity: Sarah is treated
// as inside her clock-in window so the roster gate does not mask the assertions.
func (d *identityDB) GetStaffShiftWindow(_ string, _ time.Time) (*models.ShiftWindow, error) {
	return &models.ShiftWindow{HasShift: true, Allowed: true}, nil
}

func (d *identityDB) GetActiveShift(userID string) (*models.Shift, error) {
	return &models.Shift{ID: "shift_" + userID, StaffID: userID, Status: "OPEN"}, nil
}

func TestLoginIssuesAuthenticatedStaffIdentity(t *testing.T) {
	m := newMockDB()
	m.staff = []models.StaffEmployee{
		{ID: "emp_chidera", Name: "Chidera", Role: "WAITER", Status: "active"},
		{ID: "emp_sarah", Name: "Sarah bill", Role: "WAITER", Status: "active", WorkspaceID: "Bar & Grill"},
	}
	db := &identityDB{mockDB: m}
	cwd, _ := os.Getwd()
	h := NewAuthHandler(db, biometrics.NewService(db, cwd), nil)
	app := fiber.New()
	app.Post("/login", h.Login)

	// The login screen had "Chidera" pre-selected, but Sarah typed HER pin.
	body, _ := json.Marshal(map[string]string{"username": "Chidera", "pin": "2847"})
	req := httptest.NewRequest("POST", "/login", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("login status = %d, want 200", resp.StatusCode)
	}
	var out struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	claims := jwt.MapClaims{}
	if _, _, err := jwt.NewParser().ParseUnverified(out.Token, claims); err != nil {
		t.Fatal(err)
	}
	if claims["sub"] != "emp_sarah" {
		t.Errorf("sub = %v, want emp_sarah", claims["sub"])
	}
	if claims["name"] != "Sarah bill" {
		t.Errorf("name = %v, want %q (must not echo the client-supplied username)", claims["name"], "Sarah bill")
	}
	if claims["workspace_id"] != "BAR_GRILL" {
		t.Errorf("workspace_id = %v, want BAR_GRILL", claims["workspace_id"])
	}
}

func TestNormalizeWorkspaceID(t *testing.T) {
	for in, want := range map[string]string{
		"BAR_GRILL": "BAR_GRILL", "Bar & Grill": "BAR_GRILL", "BAR_AND_GRILL": "BAR_GRILL",
		"restaurant": "RESTAURANT", "RESTAURANT": "RESTAURANT",
		"GLOBAL": "", "all": "", "": "",
	} {
		if got := normalizeWorkspaceID(in); got != want {
			t.Errorf("normalizeWorkspaceID(%q)=%q want %q", in, got, want)
		}
	}
}
