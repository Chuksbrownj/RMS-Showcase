//go:build !windows

package printer

import "fmt"

// printViaSpooler is not available on non-Windows platforms.
func printViaSpooler(printerName string, data []byte) error {
	return fmt.Errorf("Windows print spooler not available on this platform")
}

// listWindowsPrinters returns empty on non-Windows platforms.
func listWindowsPrinters() ([]string, error) {
	return nil, fmt.Errorf("Windows printer listing not available on this platform")
}

// isWindows returns false on non-Windows platforms.
func isWindows() bool { return false }

// PrintTextViaSpooler is not available on non-Windows platforms.
func PrintTextViaSpooler(printerName string, text string) error {
	return fmt.Errorf("Windows print spooler not available on this platform")
}
