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
