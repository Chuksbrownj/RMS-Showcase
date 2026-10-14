package main

import (
	"testing"

	"github.com/officialmsc/rms/internal/poledisplay"
)

func padPoleDisplay(price string) string {
	return poledisplay.PadPrice(price)
}

func TestPadPoleDisplay(t *testing.T) {
	// Every value must fill all 8 digit cells (decimal points don't take a cell)
	// and end with CR, so no digit of the previous value can remain lit.
	cases := map[string]string{
		"285.60":    "   285.60\r",
		"2.00":      "     2.00\r",
		"272.00":    "   272.00\r",
		"0.00":      "     0.00\r",
		"17,004.79": " 17004.79\r", // thousands separator stripped
		"99999.99":  " 99999.99\r",
	}
	for in, want := range cases {
		if got := padPoleDisplay(in); got != want {
			t.Errorf("padPoleDisplay(%q)=%q, want %q", in, got, want)
		}
	}
}

func TestIsBarGrillWorkspace(t *testing.T) {
	for in, want := range map[string]bool{
		"BAR_GRILL": true, "Bar & Grill": true, "bar_grill": true,
		"": false, "RESTAURANT": false, "ALL": false,
	} {
		if got := isBarGrillWorkspace(in); got != want {
			t.Errorf("isBarGrillWorkspace(%q)=%v want %v", in, got, want)
		}
	}
}

func TestFormatPrice(t *testing.T) {
	cases := map[float64]string{
		285.60:   "285.60",
		2.00:     "2.00",
		17004.79: "17,004.79",
		0.00:     "0.00",
	}
	for in, want := range cases {
		if got := formatPrice(in); got != want {
			t.Errorf("formatPrice(%f)=%q, want %q", in, got, want)
		}
	}
}

func TestDiscoverCOMPorts(t *testing.T) {
	ports := poledisplay.FindAvailableComPorts()
	t.Logf("Discovered COM ports on system: %v", ports)
	if len(ports) == 0 {
		t.Errorf("expected at least one probed or discovered COM port, got 0")
	}
}

func TestFindDriverExecutable(t *testing.T) {
	driver := poledisplay.GetDriverExe()
	t.Logf("GetDriverExe found: %s", driver)
	// The embedded driver is extracted to %TEMP%\\rms-binaries\\ when present.
	if driver == "" {
		t.Logf("Note: No driver executable found in test directory (normal if run from isolated temp dir)")
	}
}

