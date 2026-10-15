package biometrics

import (
	"strings"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

func TestFingerprintOwnerRejectsAlreadyEnrolledFinger(t *testing.T) {
	staff := []models.StaffEmployee{
		{ID: "emp_1", Name: "Alice", FingerprintID: 1, FingerprintTemplate: "QUFB"},
		{ID: "emp_2", Name: "Bob", FingerprintID: 2, FingerprintTemplate: "QkJC"},
		{ID: "emp_3", Name: "Ghost", FingerprintID: 3, FingerprintTemplate: "R0hP", Status: "deleted"},
	}

	owner, taken := fingerprintOwner(staff, "emp_2", "QUFB")
	if !taken {
		t.Fatal("a finger already enrolled for another staff member must be rejected")
	}
	if owner.ID != "emp_1" {
		t.Errorf("expected owner emp_1, got %q", owner.ID)
	}

	// Re-enrolling your own finger is allowed.
	if _, taken := fingerprintOwner(staff, "emp_1", "QUFB"); taken {
		t.Error("re-enrolling the same staff member's own finger must be allowed")
	}

	// A new finger nobody has is free.
	if _, taken := fingerprintOwner(staff, "emp_2", "RkZG"); taken {
		t.Error("an unclaimed fingerprint must be allowed")
	}

	// A deleted record no longer holds the fingerprint.
	if _, taken := fingerprintOwner(staff, "emp_1", "R0hP"); taken {
		t.Error("a deleted staff record must not block enrollment")
	}
}

func TestFingerprintClaimedErrorNamesTheOwner(t *testing.T) {
	err := fingerprintClaimedError(models.StaffEmployee{Name: "Chidera"})
	if !strings.Contains(err.Error(), "Chidera") {
		t.Errorf("the refusal must name the staff member who owns the finger, got %q", err.Error())
	}
	if !strings.Contains(err.Error(), "already registered") {
		t.Errorf("the refusal must explain the clash, got %q", err.Error())
	}
}

func TestNextFingerprintIDIsUnique(t *testing.T) {
	staff := []models.StaffEmployee{
		{ID: "emp_1", Name: "Alice", FingerprintID: 1},
		{ID: "emp_2", Name: "Bob", FingerprintID: 2},
		{ID: "emp_3", Name: "Cara", FingerprintID: 4},
		{ID: "emp_4", Name: "Dee", FingerprintID: 0}, // no fingerprint yet
	}

	// The old scheme (sum of the staff id's characters) handed out the same
	// slot to different people; the scanner answers with a slot id, so a clash
	// made every scan resolve to the wrong staff member.
	if got := nextFingerprintID(staff, "emp_4"); got != 3 {
		t.Errorf("nextFingerprintID = %d, want the lowest free slot 3", got)
	}
	// A staff member who already holds a slot keeps it.
	if got := nextFingerprintID(staff, "emp_1"); got != 1 {
		t.Errorf("nextFingerprintID for an existing holder = %d, want their own slot 1", got)
	}

	// Only staff without a slot ever get one allocated, and no new allocation
	// may land on a slot somebody already holds.
	taken := map[int]bool{}
	for _, st := range staff {
		if st.FingerprintID > 0 {
			taken[st.FingerprintID] = true
		}
	}
	for _, st := range staff {
		if st.FingerprintID > 0 {
			continue
		}
		id := nextFingerprintID(staff, st.ID)
		if id <= 0 {
			t.Fatalf("fingerprint slot must be positive, got %d", id)
		}
		if taken[id] {
			t.Errorf("slot %d is already in use but was handed to %s", id, st.ID)
		}
		taken[id] = true
	}
}