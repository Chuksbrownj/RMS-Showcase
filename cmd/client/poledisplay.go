package main

import (
	"fmt"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.bug.st/serial"
	"golang.org/x/sys/windows/registry"
)

// poleDisplayCells is the number of digit cells on the rear LED (decimal points
// are lit on an existing cell and do not occupy one).
const poleDisplayCells = 8

// padPoleDisplay formats a price for the rear LED: thousands separators removed,
// left-padded with spaces so the string fills all 8 digit cells (e.g. "285.60" ->
// "   285.60"), and terminated with CR to close the ESC Q A entry. Every cell is
// rewritten, so digits of the previous value cannot bleed through.
func padPoleDisplay(price string) string {
	s := strings.ReplaceAll(strings.TrimSpace(price), ",", "")
	cells := len(strings.ReplaceAll(s, ".", ""))
	if cells < poleDisplayCells {
		s = strings.Repeat(" ", poleDisplayCells-cells) + s
	}
	return s + "\r"
}

// isBarGrillWorkspace reports whether a CFD payload workspace tag identifies the
// Bar & Grill workspace. Empty / unknown tags are rejected on purpose.
func isBarGrillWorkspace(ws string) bool {
	n := strings.ToUpper(strings.TrimSpace(ws))
	n = strings.NewReplacer(" ", "", "_", "", "&", "", "-", "").Replace(n)
	return n == "BARGRILL" || n == "BARANDGRILL" || n == "BAR" || n == "GRILL"
}

// formatPrice converts a float64 total into a comma-thousand-separated string
// with 2 decimal places, e.g. 17004.79 → "17,004.79".
// This matches the format the epos_rear_display.exe hardware driver expects.
func formatPrice(amount float64) string {
	amount = math.Round(amount*100) / 100
	intPart := int64(amount)
	frac := int64(math.Round((amount - float64(intPart)) * 100))

	s := fmt.Sprintf("%d", intPart)
	if intPart < 0 {
		s = s[1:]
	}
	var result []byte
	for i, c := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			result = append(result, ',')
		}
		result = append(result, byte(c))
	}
	formatted := string(result)
	if intPart < 0 {
		formatted = "-" + formatted
	}
	return fmt.Sprintf("%s.%02d", formatted, frac)
}

// discoverCOMPorts finds all serial/COM ports available on the system dynamically.
// COM2 is the designated physical pole display port and is always placed first.
func discoverCOMPorts() []string {
	var otherPorts []string
	seen := map[string]bool{"COM2": true}

	addPort := func(p string) {
		up := strings.ToUpper(strings.TrimSpace(p))
		if up != "" && !seen[up] {
			seen[up] = true
			otherPorts = append(otherPorts, up)
		}
	}

	// 1. Cross-platform detection via go.bug.st/serial
	if list, err := serial.GetPortsList(); err == nil {
		for _, p := range list {
			addPort(p)
		}
	}

	// 2. Windows registry scan for active serial communication ports (SERIALCOMM)
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DEVICEMAP\SERIALCOMM`, registry.QUERY_VALUE); err == nil {
		defer k.Close()
		if names, err := k.ReadValueNames(0); err == nil {
			for _, name := range names {
				if val, _, err := k.GetStringValue(name); err == nil {
					addPort(val)
				}
			}
		}
	}

	// 3. Fallback ports list
	for _, p := range []string{"COM1", "COM3", "COM4", "COM5", "COM6"} {
		addPort(p)
	}

	// COM2 is always prioritized first
	return append([]string{"COM2"}, otherPorts...)
}

var (
	driverMu        sync.Mutex
	activeDriverCmd *exec.Cmd
)

func runDriverAsync(driverExe string, price string) {
	driverMu.Lock()
	defer driverMu.Unlock()

	// If a previous driver instance is still writing to COM2, allow it up to 350ms to finish its UART write
	if activeDriverCmd != nil && activeDriverCmd.Process != nil {
		proc := activeDriverCmd.Process
		done := make(chan struct{})
		go func(p *os.Process) {
			_, _ = p.Wait()
			close(done)
		}(proc)

		select {
		case <-done:
		case <-time.After(350 * time.Millisecond):
			_ = proc.Kill()
		}
		activeDriverCmd = nil
	}

	cmd := newHiddenCmd(driverExe, price)
	cmd.Stdin = strings.NewReader("\r\n\r\n")

	if err := cmd.Start(); err != nil {
		log.Printf("[PoleDisplay] Failed to start driver %s: %v", filepath.Base(driverExe), err)
		return
	}

	activeDriverCmd = cmd

	go func(c *exec.Cmd) {
		_ = c.Wait()
		driverMu.Lock()
		if activeDriverCmd == c {
			activeDriverCmd = nil
		}
		driverMu.Unlock()
	}(cmd)
}

// writeToPoleDisplay writes the formatted price to the customer rear pole display
// using both direct ESC/POS serial write across discovered COM ports (prioritizing COM2)
// and invoking the external display driver executable (epos-rear-display.exe / Display.exe).
func writeToPoleDisplay(price string) {
	log.Printf("[PoleDisplay] Updating rear display with price: %q", price)

	// 1. Direct COM port write (probes COM2 first, then others) at 2400 baud
	arg := padPoleDisplay(price)
	cmdBytes := append([]byte{0x0C, 0x1B, '@', 0x1B, 'Q', 'A'}, []byte(arg)...)
	ports := discoverCOMPorts()
	log.Printf("[PoleDisplay] Probing COM ports for direct write: %v", ports)

	writtenDirect := false
	for _, portName := range ports {
		mode := &serial.Mode{
			BaudRate: 2400,
			DataBits: 8,
			Parity:   serial.NoParity,
			StopBits: serial.OneStopBit,
		}
		p, err := serial.Open(portName, mode)
		if err == nil {
			p.SetReadTimeout(300 * time.Millisecond)
			n, wErr := p.Write(cmdBytes)
			p.Close()
			if wErr == nil && n > 0 {
				log.Printf("[PoleDisplay] Direct serial write successfully wrote %d bytes to %s @ 2400 baud", n, portName)
				writtenDirect = true
				if portName == "COM2" {
					break // Successfully wrote to dedicated pole display port COM2
				}
			}
		}
	}

	// 2. Also invoke external driver executable (epos-rear-display.exe / Display.exe)
	// asynchronously with process tracking so it never blocks the worker loop!
	driverExe := findDriverExecutable()
	if driverExe != "" {
		log.Printf("[PoleDisplay] Invoking driver %s with %q...", filepath.Base(driverExe), price)
		runDriverAsync(driverExe, price)
	} else if !writtenDirect {
		log.Printf("[PoleDisplay] Note: No serial port write or driver executable succeeded on this machine")
	}
}

// findDriverExecutable scans all candidate locations for the rear pole display driver executable.
// It checks both epos-rear-display.exe (hyphenated), epos_rear_display.exe (underscored), Display.exe, etc.
func findDriverExecutable() string {
	names := []string{
		"epos-rear-display.exe",
		"epos_rear_display.exe",
		"Display.exe",
		"Epos_Display.exe",
		"epos-display.exe",
		"epos_display.exe",
		"Epos-Rear-Display.exe",
		"Epos_Rear_Display.exe",
	}

	var searchDirs []string
	if exePath, err := os.Executable(); err == nil {
		d := filepath.Dir(exePath)
		searchDirs = append(searchDirs, d, filepath.Join(d, "bin"))
	}
	if len(os.Args) > 0 && os.Args[0] != "" {
		d := filepath.Dir(os.Args[0])
		searchDirs = append(searchDirs, d, filepath.Join(d, "bin"))
	}
	searchDirs = append(searchDirs, ".", "bin", `C:\RMS\bin`, `C:\RMS`)

	seen := make(map[string]bool)
	for _, dir := range searchDirs {
		for _, name := range names {
			p := filepath.Clean(filepath.Join(dir, name))
			low := strings.ToLower(p)
			if seen[low] {
				continue
			}
			seen[low] = true
			if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
				return p
			}
		}
	}
	return ""
}

func startKioskWorker() chan<- string {
	priceChan := make(chan string, 100)
	go func() {
		var lastPrice string
		for price := range priceChan {
			// Drain intermediate queued prices so we always take the freshest
			for len(priceChan) > 0 {
				price = <-priceChan
			}
			// Deduplicate back-to-back identical cart broadcasts
			if price == lastPrice {
				continue
			}
			lastPrice = price
			writeToPoleDisplay(price)
		}
	}()
	return priceChan
}
