//go:build !windows

package cfd

import "fmt"

// EnumMonitors returns no monitors on non-Windows platforms.
func EnumMonitors() []MonitorBounds {
	return nil
}

// FindCFDBrowser is only supported on Windows hosts.
func FindCFDBrowser() (string, error) {
	return "", fmt.Errorf("native CFD browser discovery is only supported on Windows")
}

// LaunchBrowserKiosk is only supported on Windows hosts.
func LaunchBrowserKiosk(_ string) error {
	return fmt.Errorf("native CFD browser launch is only supported on Windows")
}
