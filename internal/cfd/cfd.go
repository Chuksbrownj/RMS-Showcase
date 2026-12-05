package cfd

import (
	"fmt"
	"net/url"
)

// MonitorBounds describes the geometry of an attached display.
type MonitorBounds struct {
	X, Y, W, H int
	Primary    bool
}

// FindSecondaryMonitor returns the first non-primary monitor.
func FindSecondaryMonitor() (MonitorBounds, bool) {
	for _, m := range EnumMonitors() {
		if !m.Primary {
			return m, true
		}
	}
	return MonitorBounds{}, false
}

// LaunchNativeCFD formats the host URL and launches CFD on the secondary monitor.
func LaunchNativeCFD(port string, workspace string, terminalID string) (string, error) {
	if workspace != "BAR_GRILL" {
		workspace = "RESTAURANT"
	}
	cfdURL := fmt.Sprintf("http://localhost:%s/?fresh=1&cfd=1&workspace=%s&terminalId=%s#/cfd", port, workspace, url.QueryEscape(terminalID))
	err := LaunchBrowserKiosk(cfdURL)
	return cfdURL, err
}
