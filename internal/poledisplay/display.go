package poledisplay

import (
	_ "embed"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"go.bug.st/serial"
	"golang.org/x/sys/windows/registry"
)

//go:embed binaries/epos_rear_display.exe
var embeddedDriver []byte

const poleDisplayCells = 8

func newHiddenCmd(name string, arg ...string) *exec.Cmd {
	cmd := exec.Command(name, arg...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd
}

var (
	driverMu            sync.Mutex
	extractedDriverPath string
)

// GetDriverExe returns the path to the extracted or local EPOS display driver executable.
func GetDriverExe() string {
	driverMu.Lock()
	defer driverMu.Unlock()

	driverNames := []string{
		"display.exe",
		"Display.exe",
		"epos_display.exe",
		"Epos_Display.exe",
		"epos_rare_display.exe",
		"epos_rear_display.exe",
	}

	if extractedDriverPath != "" {
		if _, err := os.Stat(extractedDriverPath); err == nil {
			return extractedDriverPath
		}
	}

	// 1. Check adjacent to current executable
	if exePath, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exePath)
		for _, name := range driverNames {
			candidate := filepath.Join(exeDir, name)
			if _, statErr := os.Stat(candidate); statErr == nil {
				extractedDriverPath = candidate
				return candidate
			}
			binCandidate := filepath.Join(exeDir, "bin", name)
			if _, statErr := os.Stat(binCandidate); statErr == nil {
				extractedDriverPath = binCandidate
				return binCandidate
			}
		}
	}

	// 2. Check %TEMP%\rms-binaries\
	tempDir := filepath.Join(os.TempDir(), "rms-binaries")
	_ = os.MkdirAll(tempDir, 0777)
	for _, name := range driverNames {
		candidate := filepath.Join(tempDir, name)
		if _, statErr := os.Stat(candidate); statErr == nil {
			extractedDriverPath = candidate
			return candidate
		}
	}

	// 3. Check %APPDATA%\RMSClient\binaries\
	if appData := os.Getenv("APPDATA"); appData != "" {
		appDir := filepath.Join(appData, "RMSClient", "binaries")
		_ = os.MkdirAll(appDir, 0777)
		for _, name := range driverNames {
			candidate := filepath.Join(appDir, name)
			if _, statErr := os.Stat(candidate); statErr == nil {
				extractedDriverPath = candidate
				return candidate
			}
		}
	}

	// 4. Extract embedded driver into %TEMP%\rms-binaries\ and %APPDATA%\RMSClient\binaries\
	if len(embeddedDriver) > 0 {
		var firstTarget string
		for _, name := range driverNames {
			target := filepath.Join(tempDir, name)
			if err := os.WriteFile(target, embeddedDriver, 0777); err == nil && firstTarget == "" {
				firstTarget = target
			}
			if appData := os.Getenv("APPDATA"); appData != "" {
				appTarget := filepath.Join(appData, "RMSClient", "binaries", name)
				_ = os.WriteFile(appTarget, embeddedDriver, 0777)
			}
		}
		if firstTarget != "" {
			extractedDriverPath = firstTarget
			log.Printf("[PoleDisplay] Extracted embedded display drivers to %s (%d bytes)", tempDir, len(embeddedDriver))
			return firstTarget
		}
	}

	return ""
}

// PadPrice formats a price for the customer rear LED:
// thousands separators removed, left-padded with spaces so the string fills
// all 8 digit cells (e.g. "12.60" -> "    12.60"), and terminated with CR.
func PadPrice(price string) string {
	var clean strings.Builder
	for _, r := range strings.TrimSpace(price) {
		if (r >= '0' && r <= '9') || r == '.' || r == '-' {
			clean.WriteRune(r)
		}
	}
	s := clean.String()
	if s == "" {
		s = "0.00"
	}
	cells := len(strings.ReplaceAll(s, ".", ""))
	if cells < poleDisplayCells {
		s = strings.Repeat(" ", poleDisplayCells-cells) + s
	}
	return s + "\r"
}

// PinnedPorts returns the COM ports explicitly configured for the pole display
// through the RMS_POLE_COM environment variable (comma separated, e.g.
// "COM2"). An empty result means "probe the machine" — the historical behaviour.
func PinnedPorts() []string {
	raw := strings.TrimSpace(os.Getenv("RMS_POLE_COM"))
	if raw == "" {
		return nil
	}
	var ports []string
	for _, p := range strings.Split(raw, ",") {
		p = strings.ToUpper(strings.TrimSpace(p))
		if p != "" {
			ports = append(ports, p)
		}
	}
	return ports
}

// FindAvailableComPorts queries the serial API, Windows Registry, and static fallbacks.
// When RMS_POLE_COM pins the port (the EPOS register wires the rear display to
// COM2) only that port is used, so the price packet can never be sprayed onto an
// unrelated port such as a Bluetooth receipt printer.
func FindAvailableComPorts() []string {
	if pinned := PinnedPorts(); len(pinned) > 0 {
		return pinned
	}

	portMap := make(map[string]bool)
	var ports []string

	addPort := func(p string) {
		p = strings.ToUpper(strings.TrimSpace(p))
		if p != "" && !portMap[p] {
			portMap[p] = true
			ports = append(ports, p)
		}
	}

	// 1. Query go.bug.st/serial GetPortsList()
	if list, err := serial.GetPortsList(); err == nil {
		for _, p := range list {
			addPort(p)
		}
	}

	// 2. Query Windows Registry HKLM\HARDWARE\DEVICEMAP\SERIALCOMM
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DEVICEMAP\SERIALCOMM`, registry.QUERY_VALUE)
	if err == nil {
		defer key.Close()
		names, err := key.ReadValueNames(0)
		if err == nil {
			for _, name := range names {
				val, _, err := key.GetStringValue(name)
				if err == nil {
					addPort(val)
				}
			}
		}
	}

	// 3. Fallback ports
	for _, p := range []string{"COM1", "COM2", "COM3", "COM4"} {
		addPort(p)
	}

	return ports
}

// WriteDirect sends the formatted 16-byte ESC/POS packet to the customer pole display via COM ports.
func WriteDirect(price string, explicitPort string) bool {
	padded := PadPrice(price)

	// 16-byte packet: 6 bytes ESC/POS header + 10 bytes padded string with \r
	// 0x0C: Clear / FormFeed
	// 0x1B, 0x40: ESC @ (Init)
	// 0x1B, 0x51, 0x41: ESC Q A (Select display / overwrite)
	pkt := []byte{0x0C, 0x1B, 0x40, 0x1B, 0x51, 0x41}
	pkt = append(pkt, []byte(padded)...)

	var ports []string
	if explicitPort != "" {
		ports = append(ports, explicitPort)
	} else {
		ports = FindAvailableComPorts()
	}

	wroteAny := false
	for _, port := range ports {
		// Track success per port: a shared flag would let the first lucky port
		// suppress the copy /b fallback on every port that follows it, which is
		// exactly how a display on COM2 stays dark when COM1 happens to open.
		wrote := false
		for _, baud := range []int{2400, 9600} {
			mode := &serial.Mode{
				BaudRate: baud,
				DataBits: 8,
				Parity:   serial.NoParity,
				StopBits: serial.OneStopBit,
			}
			p, err := serial.Open(port, mode)
			if err == nil {
				p.SetReadTimeout(300 * time.Millisecond)
				n, wErr := p.Write(pkt)
				p.Close()
				if wErr == nil && n > 0 {
					log.Printf("[PoleDisplay] Successfully wrote %d bytes to %s @ %d baud", n, port, baud)
					wrote = true
					break
				}
			}
		}

		// Fallback: mode & copy /b if serial port could not be opened via serial.Open
		if !wrote {
			cmd := newHiddenCmd("cmd", "/c", "mode", port, "BAUD=2400", "PARITY=n", "DATA=8", "STOP=1")
			_ = cmd.Run()
			tmpBin := filepath.Join(os.TempDir(), fmt.Sprintf("rms_pole_%s.bin", port))
			if err := os.WriteFile(tmpBin, pkt, 0644); err == nil {
				copyCmd := newHiddenCmd("cmd", "/c", "copy", "/b", tmpBin, port)
				if errCopy := copyCmd.Run(); errCopy == nil {
					log.Printf("[PoleDisplay] Fallback copy /b wrote to %s @ 2400 baud", port)
					wrote = true
				}
				os.Remove(tmpBin)
			}
		}

		wroteAny = wroteAny || wrote
	}
	return wroteAny
}

// UpdateHardwarePrice sends the price to the digital pole display directly on this PC.
// It executes BOTH:
// 1. Direct serial COM write (COM1/COM2 @ 2400 baud) for instant <1ms response.
// 2. Dedicated vendor driver executable (display.exe / epos_display.exe / epos_rare_display.exe).
func UpdateHardwarePrice(price string) bool {
	cleaned := strings.TrimSpace(price)
	if cleaned == "" {
		cleaned = "0.00"
	}

	// 1. Direct serial write to physical register COM ports
	serialSuccess := WriteDirect(cleaned, "")

	// 2. Run the dedicated embedded hardware driver executable (passing price as string)
	driverSuccess := false
	driver := GetDriverExe()
	if driver != "" {
		cmd := newHiddenCmd(driver, cleaned)
		cmd.Dir = filepath.Dir(driver)
		out, err := cmd.CombinedOutput()
		if err == nil {
			log.Printf("[PoleDisplay] %s %q: %s", filepath.Base(driver), cleaned, strings.TrimSpace(string(out)))
			driverSuccess = true
		} else {
			log.Printf("[PoleDisplay] Driver %s exited with %v (%s)", filepath.Base(driver), err, strings.TrimSpace(string(out)))
		}
	}

	return serialSuccess || driverSuccess
}

// StartWorker starts a thread-safe background consumer for price updates.
func StartWorker() chan<- string {
	priceChan := make(chan string, 100)
	go func() {
		// Initialize digital pole display on startup with 0.00
		log.Printf("[PoleDisplay] Starting on ports %v (set RMS_POLE_COM=COM2 to pin the rear display)", FindAvailableComPorts())
		UpdateHardwarePrice("0.00")

		for price := range priceChan {
			// Drain buffered updates to keep only the latest cart total
			for len(priceChan) > 0 {
				price = <-priceChan
			}

			UpdateHardwarePrice(price)
		}
	}()
	return priceChan
}
