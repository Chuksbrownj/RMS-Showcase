package server

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	wshub "github.com/officialmsc/rms/internal/websocket"

	"github.com/officialmsc/rms/internal/models"
)

func TestPinOwner(t *testing.T) {
	staff := []models.StaffEmployee{
		{ID: "emp_1", Name: "Alice", Status: "active", Pin: "1111"},
		{ID: "emp_2", Name: "Bob", Status: "active", Pin: "2222"},
		{ID: "emp_3", Name: "Gone", Status: "deleted", Pin: "3333"},
		{ID: "emp_4", Name: "NoPin", Status: "active"},
		{ID: "ai_assistant", Name: "UJ AI Assistant", Role: "AI_ASSISTANT", Status: "active", Pin: "0000"},
		{ID: "emp_5", Name: "Eve", Status: "active", Pin: "0000"},
	}

	if owner, taken := pinOwner(staff, "2222", ""); !taken || owner.ID != "emp_2" {
		t.Errorf("a password already in use must be reported as taken by its owner, got %v %v", owner.ID, taken)
	}
	if _, taken := pinOwner(staff, "9999", ""); taken {
		t.Error("an unused password must be accepted")
	}
	if _, taken := pinOwner(staff, "1111", "emp_1"); taken {
		t.Error("keeping your own password while editing your record must be allowed")
	}
	if _, taken := pinOwner(staff, "3333", ""); taken {
		t.Error("a deleted staff record must not reserve a password")
	}
	if _, taken := pinOwner(staff, "", ""); taken {
		t.Error("an empty password must not match anything")
	}
	// Surrounding whitespace is how a typed PIN can drift.
	if _, taken := pinOwner(staff, " 2222 ", ""); !taken {
		t.Error("whitespace around the password must not defeat the check")
	}
	// The AI service account shares the superadmin PIN by design and is not a
	// person who can be clocked in, so it does not reserve the password.
	owner, taken := pinOwner(staff, "0000", "")
	if !taken || owner.ID != "emp_5" {
		t.Errorf("the password must be attributed to the human who holds it, got %q", owner.ID)
	}
}

// A staff member sharing a password with a colleague can clock in as them, and
// every clock-in, approval and till movement would then be attributed to the
// wrong person — so creation must refuse it and say whose password it is.
func TestStaffHandler_Create_RejectsPasswordAlreadyInUse(t *testing.T) {
	db := newMockDB()
	db.staff = []models.StaffEmployee{
		{ID: "emp_001", Name: "Alice", Role: "WAITER", Status: "active", Pin: "2847"},
	}
	h := NewStaffHandler(db, wshub.NewHub())

	app := newTestApp()
	app.Post("/staff", h.Create)

	body, _ := json.Marshal(models.CreateStaffPayload{Name: "Mallory", Pin: "2847", Role: "WAITER"})
	req := httptest.NewRequest("POST", "/staff", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 for a password already in use, got %d", resp.StatusCode)
	}

	var out map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	// This is the shape the production ErrorHandler emits and api.js reads.
	msg, _ := out["error"].(string)
	if !strings.Contains(msg, "Password unavailable") {
		t.Errorf("the refusal must say the password is unavailable, got %q", msg)
	}
	if !strings.Contains(msg, "Alice") {
		t.Errorf("the refusal must name the staff member who holds it, got %q", msg)
	}
	for _, s := range db.staff {
		if s.Name == "Mallory" {
			t.Error("a staff member must not be created with a password already in use")
		}
	}
}

func TestStaffHandler_Create_AllowsFreePassword(t *testing.T) {
	db := newMockDB()
	db.staff = []models.StaffEmployee{
		{ID: "emp_001", Name: "Alice", Role: "WAITER", Status: "active", Pin: "2847"},
	}
	h := NewStaffHandler(db, wshub.NewHub())

	app := newTestApp()
	app.Post("/staff", h.Create)

	body, _ := json.Marshal(models.CreateStaffPayload{Name: "Bob", Pin: "9900", Role: "WAITER"})
	req := httptest.NewRequest("POST", "/staff", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 201 {
		t.Fatalf("expected 201 for an unused password, got %d", resp.StatusCode)
	}
}

// The same rule must hold when a manager changes an existing staff member's
// password, while still letting them re-save their own.
func TestStaffHandler_Update_RejectsPasswordAlreadyInUse(t *testing.T) {
	db := newMockDB()
	db.staff = []models.StaffEmployee{
		{ID: "emp_001", Name: "Alice", Role: "WAITER", Status: "active", Pin: "1111"},
		{ID: "emp_002", Name: "Bob", Role: "WAITER", Status: "active", Pin: "2222"},
	}
	h := NewStaffHandler(db, wshub.NewHub())

	app := newTestApp()
	app.Put("/staff/:userID", h.Update)

	body, _ := json.Marshal(models.UpdateStaffPayload{Pin: "1111"})
	req := httptest.NewRequest("PUT", "/staff/emp_002", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 409 {
		t.Fatalf("expected 409 when changing to a colleague's password, got %d", resp.StatusCode)
	}
	for _, s := range db.staff {
		if s.ID == "emp_002" && s.Pin != "2222" {
			t.Errorf("password must not have changed, got %q", s.Pin)
		}
	}
}

func TestStaffHandler_Update_AllowsOwnPassword(t *testing.T) {
	db := newMockDB()
	db.staff = []models.StaffEmployee{
		{ID: "emp_001", Name: "Alice", Role: "WAITER", Status: "active", Pin: "1111"},
	}
	h := NewStaffHandler(db, wshub.NewHub())

	app := newTestApp()
	app.Put("/staff/:userID", h.Update)

	body, _ := json.Marshal(models.UpdateStaffPayload{Name: "Alice N.", Pin: "1111"})
	req := httptest.NewRequest("PUT", "/staff/emp_001", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, _ := app.Test(req, -1)

	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 when re-saving your own password, got %d", resp.StatusCode)
	}
}