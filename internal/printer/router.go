package printer

import (
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

type Config struct {
	EntityID   models.EntityID
	IP         string
	Port       int
	USBPath    string
	PrinterName string // Windows printer name (e.g., "Xprinter XP-80C")
}

type Router struct {
	printers  map[models.EntityID]*Config
	formatter *Formatter
}

// XprinterConfig returns the first printer config that has a Windows printer name set.
func (r *Router) XprinterConfig() (cfg *Config, ok bool) {
	if r == nil {
		return nil, false
	}
	for _, c := range r.printers {
		if c.PrinterName != "" {
			return c, true
		}
	}
	return nil, false
}

// Printers returns a slice of all configured printer configs.
func (r *Router) Printers() []*Config {
	if r == nil {
		return nil
	}
	out := make([]*Config, 0, len(r.printers))
	for _, c := range r.printers {
		out = append(out, c)
	}
	return out
}

func NewRouter(formatter *Formatter, configs []*Config) *Router {
	r := &Router{
		printers:  make(map[models.EntityID]*Config),
		formatter: formatter,
	}
	for _, c := range configs {
		r.printers[c.EntityID] = c
	}
	return r
}

func DefaultConfigs() []*Config {
	configs := make([]*Config, 0, 3)
	for _, entity := range []models.EntityID{models.EntityBar, models.EntityGrill, models.EntityRestaurant} {
		key := "RMS_PRINTER_" + string(entity)
		ip := os.Getenv(key + "_IP")
		usbPath := os.Getenv(key + "_USB_PATH")
		printerName := os.Getenv(key + "_NAME")
		if ip == "" && usbPath == "" && printerName == "" {
			continue
		}

		port := 9100
		if rawPort := os.Getenv(key + "_PORT"); rawPort != "" {
			if parsed, err := strconv.Atoi(rawPort); err == nil && parsed > 0 && parsed <= 65535 {
				port = parsed
			}
		}
		configs = append(configs, &Config{EntityID: entity, IP: ip, Port: port, USBPath: usbPath, PrinterName: printerName})
	}
	return configs
}

// Reload re-reads printer configs from environment variables.
// Call after updating .env to apply changes without server restart.
func (r *Router) Reload() {
	newConfigs := DefaultConfigs()
	for _, c := range newConfigs {
		r.printers[c.EntityID] = c
	}
}

func (r *Router) PrintSubTicket(ticket models.SubTicket) error {
	cfg, ok := r.printers[ticket.EntityID]
	if !ok {
		return nil
	}

	data := r.formatter.FormatSubTicket(ticket)
	return r.printToConfig(cfg, data)
}

// PrintRaw sends raw ESC/POS or plain text bytes to the first configured printer.
// Used for customer receipts, Z-reports, X-reports, etc.
func (r *Router) PrintRaw(data []byte) error {
	var cfg *Config
	for _, c := range r.printers {
		cfg = c
		break
	}
	if cfg == nil {
		return fmt.Errorf("no printer configured")
	}
	return r.printToConfig(cfg, data)
}

// PrintRawTo sends raw bytes to a specific printer by entity ID.
func (r *Router) PrintRawTo(entityID models.EntityID, data []byte) error {
	cfg, ok := r.printers[entityID]
	if !ok {
		return fmt.Errorf("no printer configured for %s", entityID)
	}
	return r.printToConfig(cfg, data)
}

// printToConfig routes to the best available transport for a given config.
// Priority: Windows spooler > USB file > TCP network.
func (r *Router) printToConfig(cfg *Config, data []byte) error {
	var err error

	// 1. Try Windows print spooler (for USB printers like Xprinter XP-80T)
	if cfg.PrinterName != "" {
		err = printViaSpooler(cfg.PrinterName, data)
		if err == nil {
			return nil
		}
		log.Printf("[PRINTER] spooler %q failed: %v, falling back", cfg.PrinterName, err)
	}

	// 2. Try direct USB file write (Linux: /dev/usb/lp0)
	if cfg.USBPath != "" {
		err = r.printViaUSB(cfg, data)
		if err == nil {
			return nil
		}
		log.Printf("[PRINTER] USB %q failed: %v, falling back", cfg.USBPath, err)
	}

	// 3. Try TCP network printer
	if cfg.IP != "" {
		err = r.printViaTCP(cfg, data)
		if err == nil {
			return nil
		}
	}

	if err != nil {
		log.Printf("[PRINTER] all transports failed for %s: %v", cfg.EntityID, err)
	}
	return err
}

// ListPrinters returns all available printer names on the system.
func (r *Router) ListPrinters() ([]string, error) {
	return listWindowsPrinters()
}

// TestPrinter sends a test page to the first configured printer.
func (r *Router) TestPrinter() error {
	var cfg *Config
	for _, c := range r.printers {
		cfg = c
		break
	}
	if cfg == nil {
		return fmt.Errorf("no printer configured")
	}

	testData := []byte("\x1B@") // ESC @ — Initialize printer
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("================================\n")...)
	testData = append(testData, []byte("       RMS PRINTER TEST          \n")...)
	testData = append(testData, []byte("================================\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("Printer is working correctly!\n")...)
	testData = append(testData, []byte(fmt.Sprintf("Transport: %s\n", r.describeConfig(cfg)))...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte{0x1D, 0x56, 0x01}...) // GS V 1 — Full cut

	return r.printToConfig(cfg, testData)
}

// TestSpecific sends a test page to a specific printer config.
func (r *Router) TestSpecific(cfg *Config, data []byte) error {
	return r.printToConfig(cfg, data)
}

// PrintXprinterTextPlantUML sends a plain text file to xprinter.exe, if available.
// The text is written to a temp file and xprinter.exe is invoked with that file
// and the configured printer name. This is intended for USB/XP-80T use via the
// Windows spooler, matching the xprinter.exe CLI contract: xprinter.exe <file> [printer].
func (r *Router) PrintXprinterTextFile(text string, printerName string) error {
	if r == nil {
		return fmt.Errorf("printer router is nil")
	}
	if text == "" {
		return fmt.Errorf("xprinter text is empty")
	}
	if runtime.GOOS != "windows" {
		return fmt.Errorf("xprinter.exe is only supported on windows")
	}

	base := os.Getenv("XPRINTER_EXE_PATH")
	if base == "" {
		if wd, err := os.Getwd(); err == nil {
			base = filepath.Join(wd, "xprinter.exe")
		} else {
			base = "xprinter.exe"
		}
	}

	cleanName := strings.TrimSpace(printerName)
	if cleanName == "" {
		cleanName = "XP-80T"
	}

	tmp, err := os.CreateTemp("", "rms-xprinter-*.txt")
	if err != nil {
		return fmt.Errorf("xprinter temp file: %w", err)
	}
	defer os.Remove(tmp.Name())
	if _, err := io.WriteString(tmp, text); err != nil {
		tmp.Close()
		return fmt.Errorf("xprinter temp file write: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("xprinter temp file close: %w", err)
	}

	cmd := exec.Command(base, tmp.Name(), cleanName)
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		if exitErr, ok := err.(*exec.Error); ok {
			return fmt.Errorf("xprinter.exe failed: %v", exitErr)
		}
		if exitErr, ok := err.(*exec.ExitError); ok {
			return fmt.Errorf("xprinter.exe failed: %v | stdout: %s", exitErr, string(out))
		}
		return fmt.Errorf("xprinter.exe failed: %v", err)
	}

	return nil
}

func (r *Router) describeConfig(cfg *Config) string {
	if cfg.PrinterName != "" {
		return fmt.Sprintf("Windows Spooler (%s)", cfg.PrinterName)
	}
	if cfg.USBPath != "" {
		return fmt.Sprintf("USB (%s)", cfg.USBPath)
	}
	if cfg.IP != "" {
		return fmt.Sprintf("TCP (%s:%d)", cfg.IP, cfg.Port)
	}
	return "unknown"
}

func (r *Router) printViaTCP(cfg *Config, data []byte) error {
	addr := net.JoinHostPort(cfg.IP, strconv.Itoa(cfg.Port))
	conn, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		return fmt.Errorf("printer unreachable at %s: %w", addr, err)
	}
	defer conn.Close()
	_, err = conn.Write(data)
	return err
}

func (r *Router) printViaUSB(cfg *Config, data []byte) error {
	f, err := os.OpenFile(cfg.USBPath, os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("cannot open USB device %s: %w", cfg.USBPath, err)
	}
	defer f.Close()
	_, err = f.Write(data)
	return err
}
