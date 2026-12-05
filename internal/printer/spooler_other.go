//go:build !windows

package printer

import (
	"fmt"
	"syscall"
)

func hiddenSysProcAttr() *syscall.SysProcAttr {
	return nil
}

// PrintViaSpooler is not available on non-Windows platforms.
func PrintViaSpooler(printerName string, data []byte) error {
	return fmt.Errorf("Windows print spooler not available on this platform")
}

// ListWindowsPrinters returns empty on non-Windows platforms.
func ListWindowsPrinters() ([]string, error) {
	return nil, fmt.Errorf("Windows printer listing not available on this platform")
}

// isWindows returns false on non-Windows platforms.
func isWindows() bool { return false }

// PrintTextViaSpooler is not available on non-Windows platforms.
func PrintTextViaSpooler(printerName string, text string) error {
	return fmt.Errorf("Windows print spooler not available on this platform")
}
