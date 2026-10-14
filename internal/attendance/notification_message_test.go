package attendance

import (
	"strings"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

// The auto-clockout worker used to broadcast "Staff member emp_6786900 ...",
// which surfaced as a bare identifier in the management toast. Names must be
// resolved from the staff table instead.
func TestStaffNameResolvesDisplayName(t *testing.T) {
	db, err := database.Open(t.TempDir()+"/rms_attendance_toast.db", "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { db.Close() })

	id, err := db.CreateStaff(models.CreateStaffPayload{
		Name:        "Adaeze Okonkwo",
		Role:        "CASHIER",
		Pin:         "4321",
		Email:       "adaeze@toast.test",
		Phone:       "+15550000001",
		PayType:     "monthly",
		StartDate:   "2024-01-01",
		WorkspaceID: "RESTAURANT",
	})
	if err != nil {
		t.Fatalf("create staff: %v", err)
	}

	svc := NewService(db)
	if got := svc.staffName(id); got != "Adaeze Okonkwo" {
		t.Fatalf("staffName(%s) = %q, want the staff display name", id, got)
	}

	// A genuinely missing record still needs *something* readable in the toast.
	if got := svc.staffName("emp_missing"); got != "emp_missing" {
		t.Fatalf("staffName(missing) = %q, want fallback to the raw id", got)
	}
}

func TestShiftEndedToastsNameStaffAndDate(t *testing.T) {
	endDate := time.Date(2026, time.October, 14, 16, 0, 0, 0, time.Local)

	if got := shiftDateLabel(endDate); got != "14 Oct 2026" {
		t.Fatalf("shiftDateLabel = %q, want %q", got, "14 Oct 2026")
	}

	reminder := shiftEndedReminderMessage("Adaeze Okonkwo", "16:00", endDate)
	if !strings.Contains(reminder, "Adaeze Okonkwo") {
		t.Errorf("reminder must name the staff member, got %q", reminder)
	}
	if !strings.Contains(reminder, "16:00 on 14 Oct 2026") {
		t.Errorf("reminder must show the shift date, got %q", reminder)
	}
	if strings.Contains(reminder, "emp_") {
		t.Errorf("reminder must not leak a raw staff id, got %q", reminder)
	}

	auto := shiftAutoClockoutMessage("Adaeze Okonkwo", "16:00", endDate)
	if !strings.Contains(auto, "Adaeze Okonkwo") || !strings.Contains(auto, "16:00 on 14 Oct 2026") {
		t.Errorf("auto clockout toast must name staff and date, got %q", auto)
	}

	force := shiftEndedForceLogoutMessage("16:00", endDate)
	if !strings.Contains(force, "16:00 on 14 Oct 2026") {
		t.Errorf("force logout toast must show the shift date, got %q", force)
	}
}

func TestStaffClockInToastNamesStaff(t *testing.T) {
	if got := staffClockInMessage("Adaeze Okonkwo", false, 0); got != "Staff member Adaeze Okonkwo clocked in" {
		t.Errorf("on-time clock-in = %q", got)
	}
	late := staffClockInMessage("Adaeze Okonkwo", true, 12)
	if !strings.Contains(late, "Adaeze Okonkwo") || !strings.Contains(late, "12 min late") {
		t.Errorf("late clock-in = %q", late)
	}
	if strings.Contains(late, "emp_") {
		t.Errorf("late clock-in must not leak a raw staff id, got %q", late)
	}
}
