package server

import (
	"encoding/base64"
	"fmt"
	"os"
	"strconv"
	"strings"
	"unicode"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/printer"
)

// sanitizeForPrinter strips non-ASCII characters that thermal printers cannot render.
func sanitizeForPrinter(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r <= unicode.MaxASCII || r == '\n' || r == '\r' || r == '\t' {
			b.WriteRune(r)
		} else {
			// Replace common Unicode with ASCII equivalents
			switch r {
			case '\u2550', '\u2551': // ═ ║
				b.WriteRune('=')
			case '\u2500', '\u2502': // ─ │
				b.WriteRune('-')
			case '\u2026': // …
				b.WriteString("...")
			case '\u2014': // —
				b.WriteString("--")
			case '\u2013': // –
				b.WriteString("-")
			case '\u2018', '\u2019': // ' '
				b.WriteRune('\'')
			case '\u201C', '\u201D': // " "
				b.WriteRune('"')
			default:
				b.WriteRune('?') // unknown non-ASCII → question mark
			}
		}
	}
	return b.String()
}

type PrinterHandler struct {
	router *printer.Router
}

func NewPrinterHandler(router *printer.Router) *PrinterHandler {
	return &PrinterHandler{router: router}
}

type printReceiptRequest struct {
	ReceiptText string `json:"receipt_text"`
	PrinterName string `json:"printer_name"` // optional: target a specific printer
}

// PrintReceipt sends raw receipt text to the configured thermal printer
// bypassing the browser print dialog entirely.
func (h *PrinterHandler) PrintReceipt(c *fiber.Ctx) error {
	var req printReceiptRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid print payload")
	}

	if req.ReceiptText == "" {
		return fiber.NewError(fiber.StatusBadRequest, "receipt_text is required")
	}

	// Sanitize: strip non-ASCII characters that thermal printers can't render
	cleanText := sanitizeForPrinter(req.ReceiptText)
	data := []byte(cleanText)

	if err := h.router.PrintRaw(data); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "print failed: "+err.Error())
	}

	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "printed"})
}

// ListPrinters returns all available printers on the system.
func (h *PrinterHandler) ListPrinters(c *fiber.Ctx) error {
	names, err := h.router.ListPrinters()
	if err != nil {
		return c.Status(fiber.StatusOK).JSON(fiber.Map{
			"printers": []string{},
			"error":    err.Error(),
		})
	}
	return c.JSON(fiber.Map{"printers": names})
}

// TestPrinter sends a test page to the first configured printer.
func (h *PrinterHandler) TestPrinter(c *fiber.Ctx) error {
	if err := h.router.TestPrinter(); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "test print failed: "+err.Error())
	}
	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "test_printed"})
}

// DiscoverPrinters scans all transports (USB, WiFi, Bluetooth, LAN) for available printers.
func (h *PrinterHandler) DiscoverPrinters(c *fiber.Ctx) error {
	printers := printer.DiscoverAll()
	return c.JSON(fiber.Map{
		"printers": printers,
		"count":    len(printers),
	})
}

// AutoConfigure finds and connects to the best available printer automatically.
func (h *PrinterHandler) AutoConfigure(c *fiber.Ctx) error {
	best, err := printer.AutoConfigure()
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, err.Error())
	}
	return c.JSON(fiber.Map{
		"printer": best,
		"status":  "auto_configured",
	})
}

// SetDefaultPrinter updates the .env file and runtime config with the selected printer.
func (h *PrinterHandler) SetDefaultPrinter(c *fiber.Ctx) error {
	var req struct {
		Name      string `json:"name"`
		Transport string `json:"transport"`
		Address   string `json:"address"`
		Port      int    `json:"port"`
	}
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}

	if req.Name == "" {
		return fiber.NewError(fiber.StatusBadRequest, "printer name is required")
	}

	// Determine the env var key based on transport
	var envKey, envValue string
	switch req.Transport {
	case "USB":
		envKey = "RMS_PRINTER_RESTAURANT_NAME"
		envValue = req.Name
	case "WiFi", "LAN":
		envKey = "RMS_PRINTER_RESTAURANT_IP"
		envValue = req.Address
		if req.Port > 0 {
			// Also set the port
			updateEnvFile("RMS_PRINTER_RESTAURANT_PORT", fmt.Sprintf("%d", req.Port))
		}
	default:
		envKey = "RMS_PRINTER_RESTAURANT_NAME"
		envValue = req.Name
	}

	// Update .env file
	if err := updateEnvFile(envKey, envValue); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to update .env: "+err.Error())
	}

	// Also set in current runtime
	os.Setenv(envKey, envValue)

	// Reload the router so the new config takes effect immediately
	h.router.Reload()

	return c.Status(fiber.StatusOK).JSON(fiber.Map{
		"status":  "default_set",
		"printer": req.Name,
		"env_key": envKey,
	})
}

// updateEnvFile updates or adds a key-value pair in the .env file.
func updateEnvFile(key, value string) error {
	envPath := ".env"
	data, err := os.ReadFile(envPath)
	if err != nil {
		// If .env doesn't exist, create it
		if os.IsNotExist(err) {
			return os.WriteFile(envPath, []byte(fmt.Sprintf("%s=%s\n", key, value)), 0644)
		}
		return err
	}

	lines := strings.Split(string(data), "\n")
	found := false
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, key+"=") || strings.HasPrefix(trimmed, key+" =") {
			lines[i] = key + "=" + value
			found = true
			break
		}
	}

	if !found {
		lines = append(lines, key+"="+value)
	}

	return os.WriteFile(envPath, []byte(strings.Join(lines, "\n")), 0644)
}

// TestPrintTo sends a test page to a specific printer by name and transport.
func (h *PrinterHandler) TestPrintTo(c *fiber.Ctx) error {
	var req struct {
		Name      string `json:"name"`
		Transport string `json:"transport"`
		Address   string `json:"address"`
		Port      int    `json:"port"`
	}
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}

	testData := []byte("\x1B@") // ESC @ — Initialize printer
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("================================\n")...)
	testData = append(testData, []byte("       RMS PRINTER TEST          \n")...)
	testData = append(testData, []byte("================================\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte(fmt.Sprintf("Printer: %s\n", req.Name))...)
	testData = append(testData, []byte(fmt.Sprintf("Transport: %s\n", req.Transport))...)
	testData = append(testData, []byte(fmt.Sprintf("Address: %s\n", req.Address))...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("If you see this, the printer works!\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte{0x1D, 0x56, 0x01}...) // GS V 1 — Full cut

	// Create a temporary config for this printer
	cfg := &printer.Config{
		Port: req.Port,
	}

	// Route to the correct transport based on type
	switch req.Transport {
	case "USB":
		// USB printers use the Windows spooler by name
		cfg.PrinterName = req.Name
	case "WiFi", "LAN":
		// Network printers use TCP
		cfg.IP = req.Address
		if cfg.Port == 0 {
			cfg.Port = 9100
		}
	case "Bluetooth":
		// Bluetooth serial printers use the name/COM port
		cfg.PrinterName = req.Name
	default:
		// Unknown — try spooler first, then TCP
		cfg.PrinterName = req.Name
		cfg.IP = req.Address
	}

	// Use the router's test method with this config
	if err := h.router.TestSpecific(cfg, testData); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "test print failed: "+err.Error())
	}

	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "test_printed"})
}

// printRawBytesRequest is the payload for /print/raw
type printRawBytesRequest struct {
	Address    string `json:"address"`     // "IP:port" e.g. "192.168.1.100:9100"
	DataBase64 string `json:"data_base64"` // Base64-encoded ESC/POS byte stream
}

// PrintRawBytes receives pre-built ESC/POS bytes (base64-encoded) from the
// frontend printerPool and forwards them over TCP to a network printer.
//
// This is the relay endpoint that enables workspace-based printer routing
// for wireless / LAN printers that aren't directly connected via USB.
//
// POST /api/v1/print/raw
func (h *PrinterHandler) PrintRawBytes(c *fiber.Ctx) error {
	var req printRawBytesRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}

	if req.Address == "" {
		return fiber.NewError(fiber.StatusBadRequest, "address is required (e.g. 192.168.1.100:9100)")
	}
	if req.DataBase64 == "" {
		return fiber.NewError(fiber.StatusBadRequest, "data_base64 is required")
	}

	// Decode base64 to raw bytes
	data, err := decodeBase64(req.DataBase64)
	if err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid base64: "+err.Error())
	}

	// Ensure the address has a port — default to 9100 (ESC/POS standard)
	addr := req.Address
	if !strings.Contains(addr, ":") {
		addr = addr + ":9100"
	}

	// Build a temporary Config and route through the existing TCP transport
	cfg := &printer.Config{
		IP:   strings.Split(addr, ":")[0],
		Port: parsePort(strings.Split(addr, ":")[1]),
	}

	if err := h.router.TestSpecific(cfg, data); err != nil {
		return fiber.NewError(fiber.StatusServiceUnavailable,
			fmt.Sprintf("printer at %s unreachable: %s", addr, err.Error()),
		)
	}

	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "printed", "address": addr, "bytes": len(data)})
}

// decodeBase64 decodes a standard base64 string to bytes.
func decodeBase64(s string) ([]byte, error) {
	return base64.StdEncoding.DecodeString(s)
}

// parsePort converts a port string to int, defaulting to 9100.
func parsePort(s string) int {
	p, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil || p <= 0 || p > 65535 {
		return 9100
	}
	return p
}
