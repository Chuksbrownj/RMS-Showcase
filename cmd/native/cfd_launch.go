//go:build windows

package main

import (
	"github.com/officialmsc/rms/internal/cfd"
)

func launchCFDOnSecondaryMonitor(port string, workspace string, terminalID string) (string, error) {
	return cfd.LaunchNativeCFD(port, workspace, terminalID)
}
