//go:build windows

package main

import (
	"testing"
)

func TestClientBiometricHelpers(t *testing.T) {
	if !isScannerHardwareAbsent("[FAIL] Could not open fingerprint device: Init failed (-2)") {
		t.Fatal("expected hardware-absent error to be detected")
	}
	if isScannerHardwareAbsent("[FAIL] Scan 1/3 failed: Capture timeout") {
		t.Fatal("capture timeout on a connected scanner must not be treated as hardware-absent")
	}

	raw := []byte("ZKSDK init ok\n{\"event\":\"enrolled\",\"name\":\"Alice\",\"template_base64\":\"QUFB\",\"timestamp\":\"2026-11-05T12:00:00Z\"}\n")
	extracted, err := extractClientZKJSON(raw)
	if err != nil {
		t.Fatalf("extractClientZKJSON failed: %v", err)
	}
	if string(extracted) != `{"event":"enrolled","name":"Alice","template_base64":"QUFB","timestamp":"2026-11-05T12:00:00Z"}` {
		t.Fatalf("unexpected extracted JSON: %s", string(extracted))
	}

	staff := []clientStaffTemplate{
		{ID: "emp_1", Name: "Alice", Status: "active", FingerprintID: 1, FingerprintTemplate: "QUFB"},
		{ID: "emp_2", Name: "Bob", Status: "active", FingerprintID: 2, FingerprintTemplate: "QkJC"},
		{ID: "emp_3", Name: "Deleted", Status: "deleted", FingerprintID: 3, FingerprintTemplate: "Q0ND"},
	}

	if owner, taken := clientFingerprintOwner(staff, "emp_2", "QUFB"); !taken || owner.ID != "emp_1" {
		t.Fatalf("expected emp_1 to own template QUFB, got taken=%v owner=%+v", taken, owner)
	}
	if _, taken := clientFingerprintOwner(staff, "emp_1", "QUFB"); taken {
		t.Fatal("re-enrolling own template should not be rejected")
	}
	if _, taken := clientFingerprintOwner(staff, "emp_1", "Q0ND"); taken {
		t.Fatal("deleted staff template should not block enrollment")
	}

	if nextSlot := clientNextFingerprintID(staff, "emp_4"); nextSlot != 4 {
		t.Fatalf("expected next slot 4, got %d", nextSlot)
	}
}

