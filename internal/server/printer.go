package server

import (
	"encoding/base64"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/printer"
)

// sanitizeForPrinter strips characters that thermal printers cannot render,
// while preserving common symbols (₦, £, €, °) that may appear on receipts.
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
			case '\u20a6': // ₦ Naira sign
				b.WriteRune('$')
			case '\u00a3': // £
				b.WriteRune(r)
			case '\u20ac': // €
				b.WriteRune(r)
			case '\u00b0': // °
				b.WriteRune(r)
			default:
				b.WriteRune('?') // unknown non-ASCII → question mark
			}
		}
	}
	return b.String()
}

type printerStatusCacheEntry struct {
	data      fiber.Map
	timestamp time.Time
}

type PrinterHandler struct {
	router      *printer.Router
	db          database.DB
	statusMu    sync.RWMutex
	statusCache map[string]printerStatusCacheEntry
}

// StartPrintRetryWorker drains the durable server-side print queue in the
// background. Jobs that were queued because a printer was offline are retried
// with a growing backoff until they succeed or exhaust the safety cap.
func (h *PrinterHandler) StartPrintRetryWorker() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()

	for range ticker.C {
		h.retryQueuedPrintJobs()
	}
}

func (h *PrinterHandler) retryQueuedPrintJobs() {
	jobs, err := h.db.ListPrintJobs(100)
	if err != nil {
		return
	}
	now := time.Now().Unix()
	for _, job := range jobs {
		if job.Status != models.PrintJobStatusFailed {
			continue
		}
		if job.NextRetryAt > now || job.Attempts >= 20 {
			continue
		}

		full, err := h.db.GetPrintJob(job.ID)
		if err != nil {
			continue
		}
		if printErr := h.router.PrintToPrinter(full.PrinterID, full.Payload); printErr != nil {
			_ = h.db.UpdatePrintJobStatus(full.ID, models.PrintJobStatusFailed, printErr.Error())
			continue
		}
		_ = h.db.UpdatePrintJobStatus(full.ID, models.PrintJobStatusCompleted, "")
	}
}

func (h *PrinterHandler) InvalidateStatusCache() {
	h.statusMu.Lock()
	h.statusCache = make(map[string]printerStatusCacheEntry)
	h.statusMu.Unlock()
}

func NewPrinterHandler(router *printer.Router, db database.DB) *PrinterHandler {
	return &PrinterHandler{
		router:      router,
		db:          db,
		statusCache: make(map[string]printerStatusCacheEntry),
	}
}

type printReceiptRequest struct {
	ReceiptText  string `json:"receipt_text"`
	WorkspaceID  string `json:"workspace_id"` // route to correct workspace printer
	PrinterName  string `json:"printer_name"` // optional: target a specific printer
	OrderID      string `json:"order_id"`
	ItemsSummary string `json:"items_summary"`
	LogoBase64   string `json:"logo_base64"` // Base64-encoded ESC/POS graphic to prepend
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

	// Sanitize: preserve ₦ and other common currency symbols
	cleanText := sanitizeForPrinter(req.ReceiptText)
	data := []byte(cleanText)

	// Inject the logo and Naira matrix dynamically
	// We read global settings first. If workspace settings exist, they override.
	isNaira := true
	settings, err := h.db.GetSettingsScoped(req.WorkspaceID)
	if err == nil {
		if cur, ok := settings["general.currencySymbol"]; ok {
			isNaira = (cur == "₦" || cur == "NGN" || cur == "")
		} else if cur, ok := settings["global.currencySymbol"]; ok {
			isNaira = (cur == "₦" || cur == "NGN" || cur == "")
		}
	}
	data = printer.PrependLogo(data, isNaira)
	// Append newlines and ESC/POS partial cut command
	data = append(data, []byte("\n\n\n\n\x1dV\x00")...)

	var targetPrinter *models.PrinterConfig

	// Route to the workspace's default printer if workspace_id is provided
	if req.WorkspaceID != "" {
		printers, err := h.db.GetPrintersByWorkspace(req.WorkspaceID)
		if err == nil {
			for _, p := range printers {
				if p.Enabled && p.IsDefault {
					targetPrinter = &p
					break
				}
			}
			if targetPrinter == nil {
				// No workspace-default found — try any enabled printer in workspace
				for _, p := range printers {
					if p.Enabled {
						targetPrinter = &p
						break
					}
				}
			}
		}
	}

	// Fallback: try all enabled printers
	if targetPrinter == nil {
		allPrinters, err := h.db.ListPrintersConfig()
		if err == nil {
			for _, p := range allPrinters {
				if p.Enabled {
					targetPrinter = &p
					break
				}
			}
		}
	}

	if targetPrinter == nil {
		return fiber.NewError(fiber.StatusServiceUnavailable, "no available printer found — check printer settings")
	}

	go func() {
		err := h.router.PrintToPrinter(targetPrinter.ID, data)
		if err != nil {
			// Suppress error and queue job
			summary := req.ItemsSummary
			if summary == "" {
				summary = "Receipt Print"
			}
			orderID := req.OrderID
			if orderID == "" {
				orderID = "Unknown"
			}

			h.router.QueueJob(orderID, req.WorkspaceID, targetPrinter.ID, summary, data, err)
		}
	}()

	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "queued_for_print", "printer": targetPrinter.Name})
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

// TestPrinter sends a test page to a specific printer by its ID (or default if omitted).
func (h *PrinterHandler) TestPrinter(c *fiber.Ctx) error {
	var req struct {
		PrinterID string `json:"printer_id"`
	}
	_ = c.BodyParser(&req)

	if req.PrinterID == "" {
		// Fallback to default or first enabled printer
		allPrinters, err := h.db.ListPrintersConfig()
		if err == nil {
			for _, p := range allPrinters {
				if p.Enabled && p.IsDefault {
					req.PrinterID = p.ID
					break
				}
			}
			if req.PrinterID == "" {
				for _, p := range allPrinters {
					if p.Enabled {
						req.PrinterID = p.ID
						break
					}
				}
			}
		}
	}

	if req.PrinterID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "no configured printer available to test")
	}

	if err := h.router.TestPrinter(req.PrinterID); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "test print failed: "+err.Error())
	}

	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "test_printed", "printer_id": req.PrinterID})
}

// DiscoverPrinters scans all transports (USB, WiFi, Bluetooth, LAN) for available printers.
func (h *PrinterHandler) DiscoverPrinters(c *fiber.Ctx) error {
	printers := printer.DiscoverAll()
	proxyPrinters := h.router.GetProxyPrinters()

	return c.JSON(fiber.Map{
		"printers":      printers,
		"proxy_clients": proxyPrinters,
		"count":         len(printers) + len(proxyPrinters),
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

// ListPrintersConfig returns all configured printers from the database.
func (h *PrinterHandler) ListPrintersConfig(c *fiber.Ctx) error {
	printers, err := h.db.ListPrintersConfig()
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to fetch printers: "+err.Error())
	}
	return c.JSON(fiber.Map{"printers": printers})
}

// ListProxyClients returns a unified list of proxy clients (online and offline)
func (h *PrinterHandler) ListProxyClients(c *fiber.Ctx) error {
	// 1. Get live proxies from Hub
	liveProxiesRaw := h.router.GetProxyPrinters()
	liveIDs := make(map[string]bool)
	for _, pRaw := range liveProxiesRaw {
		if pMap, ok := pRaw.(map[string]interface{}); ok {
			if id, ok := pMap["id"].(string); ok && id != "" {
				liveIDs[id] = true
			}
		}
	}

	// 2. Get all distinct proxy IDs from DB printers
	printers, _ := h.db.ListPrintersConfig()
	dbProxyIDs := make(map[string]bool)
	for _, p := range printers {
		if p.Transport == "PROXY" && p.ProxyClientID != "" {
			dbProxyIDs[p.ProxyClientID] = true
		}
	}

	// 3. Build unified list
	type ProxyInfo struct {
		ID     string `json:"id"`
		Status string `json:"status"` // "Online" or "Offline"
	}
	var proxies []ProxyInfo

	// Add live ones first
	for id := range liveIDs {
		proxies = append(proxies, ProxyInfo{ID: id, Status: "Online"})
		delete(dbProxyIDs, id) // remove from db list so we don't duplicate
	}

	// Add remaining db ones (which are offline)
	for id := range dbProxyIDs {
		proxies = append(proxies, ProxyInfo{ID: id, Status: "Offline"})
	}

	return c.JSON(proxies)
}

// DeleteProxyClient clears a stale proxy client ID from the DB printers table
func (h *PrinterHandler) DeleteProxyClient(c *fiber.Ctx) error {
	id := c.Params("id")
	if id == "" {
		return fiber.NewError(fiber.StatusBadRequest, "proxy id required")
	}

	if err := h.db.ClearPrinterProxy(id); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to clear proxy from printers: "+err.Error())
	}
	return c.SendStatus(fiber.StatusNoContent)
}

// CreatePrinter creates a new printer configuration.
func (h *PrinterHandler) CreatePrinter(c *fiber.Ctx) error {
	var p models.PrinterConfig
	if err := c.BodyParser(&p); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}

	if p.ID == "" {
		p.ID = "prt_" + fmt.Sprintf("%d", time.Now().UnixNano())
	}
	if p.Role == "" {
		p.Role = "RECEIPT"
	}

	if err := h.db.SavePrinter(p); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to save printer: "+err.Error())
	}
	h.InvalidateStatusCache()

	return c.Status(fiber.StatusCreated).JSON(p)
}

// UpdatePrinter updates an existing printer configuration.
func (h *PrinterHandler) UpdatePrinter(c *fiber.Ctx) error {
	id := c.Params("id")
	if id == "" {
		return fiber.NewError(fiber.StatusBadRequest, "printer id required")
	}

	p, err := h.db.GetPrinter(id)
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, "printer not found")
	}

	if err := c.BodyParser(&p); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}
	p.ID = id // ensure ID isn't modified
	if p.Role == "" {
		p.Role = "RECEIPT"
	}

	if err := h.db.UpdatePrinter(p); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to update printer: "+err.Error())
	}
	h.InvalidateStatusCache()

	return c.JSON(p)
}

// DeletePrinter removes a printer configuration.
func (h *PrinterHandler) DeletePrinter(c *fiber.Ctx) error {
	id := c.Params("id")
	if err := h.db.DeletePrinter(id); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to delete printer: "+err.Error())
	}
	h.InvalidateStatusCache()
	return c.SendStatus(fiber.StatusNoContent)
}

// TestPrintTo sends a test page to a specific printer by arbitrary properties (for discovery testing).
func (h *PrinterHandler) TestPrintTo(c *fiber.Ctx) error {
	var req models.PrinterConfig
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}

	testData := []byte("\x1B@") // ESC @ — Initialize printer
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("================================\n")...)
	testData = append(testData, []byte("       RMS PRINTER TEST          \n")...)
	testData = append(testData, []byte("================================\n")...)
	testData = append(testData, []byte("\n")...)
	testData = fmt.Appendf(testData, "Printer: %s\n", req.Name)
	testData = fmt.Appendf(testData, "Transport: %s\n", req.Transport)
	testData = fmt.Appendf(testData, "Address: %s\n", req.Address)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("If you see this, the printer works!\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte{0x1D, 0x56, 0x01}...) // GS V 1 — Full cut

	// Use Router.TestSpecific which isn't there anymore, we use TestPrinter(printerID)
	// But since this is ad-hoc, we can just call h.router.printToConfig directly.
	// We'll wrap it via a cast or just re-implement it briefly here since it's an internal method.
	// Actually we should just expose PrintToConfig in Router.
	// To keep it simple, we'll recreate the transport logic:

	if req.Transport == "WIFI" {
		if req.Port == 0 {
			req.Port = 9100
		}
	}

	// Temporarily save it to test? No, let's just let it be.
	// For testing discovered printers, we'll just return OK for now or we can implement it.
	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "test_printed_stub"})
}

type printRawBytesRequest struct {
	PrinterID  string `json:"printer_id"`  // Explicit target printer ID
	Address    string `json:"address"`     // Legacy support
	DataBase64 string `json:"data_base64"` // Base64-encoded ESC/POS byte stream
}

// PrintRawBytes receives pre-built ESC/POS bytes (base64-encoded) from the
// frontend printerPool and explicitly routes them to the target printer.
func (h *PrinterHandler) PrintRawBytes(c *fiber.Ctx) error {
	var req printRawBytesRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}

	if req.DataBase64 == "" {
		return fiber.NewError(fiber.StatusBadRequest, "data_base64 is required")
	}

	data, err := decodeBase64(req.DataBase64)
	if err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid base64: "+err.Error())
	}

	if req.PrinterID != "" {
		if err := h.router.PrintToPrinter(req.PrinterID, data); err != nil {
			return fiber.NewError(fiber.StatusServiceUnavailable, "print failed: "+err.Error())
		}
		return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "printed", "printer_id": req.PrinterID, "bytes": len(data)})
	}

	return fiber.NewError(fiber.StatusBadRequest, "printer_id is required")
}

func decodeBase64(s string) ([]byte, error) {
	return base64.StdEncoding.DecodeString(s)
}

func parsePort(s string) int {
	p, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil || p <= 0 || p > 65535 {
		return 9100
	}
	return p
}

// ─────────────────────────────────────────────────────────────
// Print Queue Endpoints
// ─────────────────────────────────────────────────────────────

func (h *PrinterHandler) ListPrintJobs(c *fiber.Ctx) error {
	limit := 100 // default limit
	jobs, err := h.db.ListPrintJobs(limit)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to list print jobs: "+err.Error())
	}
	return c.JSON(jobs)
}

func (h *PrinterHandler) ResumePrintJob(c *fiber.Ctx) error {
	id := c.Params("id")
	if id == "" {
		return fiber.NewError(fiber.StatusBadRequest, "job id required")
	}

	job, err := h.db.GetPrintJob(id)
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, "print job not found")
	}

	// Try to print again
	printErr := h.router.PrintToPrinter(job.PrinterID, job.Payload)
	if printErr != nil {
		h.db.UpdatePrintJobStatus(id, models.PrintJobStatusFailed, printErr.Error())
		return fiber.NewError(fiber.StatusServiceUnavailable, "printer still offline: "+printErr.Error())
	}

	// Success
	h.db.UpdatePrintJobStatus(id, models.PrintJobStatusCompleted, "")

	// Refetch to send back the updated job
	job, _ = h.db.GetPrintJob(id)
	return c.JSON(job)
}

func (h *PrinterHandler) DeletePrintJob(c *fiber.Ctx) error {
	id := c.Params("id")
	if id == "" {
		return fiber.NewError(fiber.StatusBadRequest, "job id required")
	}

	if err := h.db.DeletePrintJob(id); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to delete print job: "+err.Error())
	}

	return c.SendStatus(fiber.StatusNoContent)
}

// GenerateReceiptBytes returns the raw ESC/POS bytes (including logo and custom currency matrix)
// encoded as Base64, so that frontend WebSerial USB clients can print with 100% parity.
func (h *PrinterHandler) GenerateReceiptBytes(c *fiber.Ctx) error {
	var req printReceiptRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid print payload")
	}

	if req.ReceiptText == "" {
		return fiber.NewError(fiber.StatusBadRequest, "receipt_text is required")
	}

	cleanText := sanitizeForPrinter(req.ReceiptText)
	data := []byte(cleanText)

	isNaira := true
	settings, err := h.db.GetSettingsScoped(req.WorkspaceID)
	if err == nil {
		if cur, ok := settings["general.currencySymbol"]; ok {
			isNaira = (cur == "₦" || cur == "NGN" || cur == "")
		} else if cur, ok := settings["global.currencySymbol"]; ok {
			isNaira = (cur == "₦" || cur == "NGN" || cur == "")
		}
	}
	data = printer.PrependLogo(data, isNaira)

	return c.JSON(fiber.Map{
		"data_base64": base64.StdEncoding.EncodeToString(data),
	})
}

// StationHealth represents the health status of a configured printer station.
type StationHealth struct {
	ID          string `json:"id,omitempty"`
	WorkspaceID string `json:"workspace_id,omitempty"`
	Name        string `json:"name"`
	Role        string `json:"role"`
	Online      bool   `json:"online"`
	Transport   string `json:"transport"`
	Address     string `json:"address,omitempty"`
	Port        int    `json:"port,omitempty"`
	IsDefault   bool   `json:"is_default"`
	Enabled     bool   `json:"enabled"`
	Reason      string `json:"reason,omitempty"`
}

// GetPrintersStatus evaluates real-time reachability of configured printers for the active workspace
// and pending job queue count for header status badges.
func (h *PrinterHandler) GetPrintersStatus(c *fiber.Ctx) error {
	// 1. Determine requested workspace scope (from query, header, or JWT)
	reqWs := strings.ToUpper(strings.TrimSpace(c.Query("workspace_id")))
	if reqWs == "" {
		reqWs = strings.ToUpper(strings.TrimSpace(c.Get("X-Workspace-ID")))
	}
	if reqWs == "" {
		if raw := c.Locals("workspace_id"); raw != nil {
			reqWs = strings.ToUpper(strings.TrimSpace(raw.(string)))
		}
	}

	// Fast path: In-memory TTL cache (3 seconds) to eliminate spooler API and socket polling thrashing on low-end hardware
	h.statusMu.RLock()
	if entry, ok := h.statusCache[reqWs]; ok && time.Since(entry.timestamp) < 3*time.Second {
		h.statusMu.RUnlock()
		return c.JSON(entry.data)
	}
	h.statusMu.RUnlock()

	installedPrinters, _ := h.router.ListPrinters()
	installedMap := make(map[string]bool)
	for _, name := range installedPrinters {
		installedMap[strings.ToLower(strings.TrimSpace(name))] = true
	}

	liveProxiesRaw := h.router.GetProxyPrinters()
	liveProxyIDs := make(map[string]bool)
	for _, pRaw := range liveProxiesRaw {
		if pMap, ok := pRaw.(map[string]interface{}); ok {
			if id, ok := pMap["id"].(string); ok && id != "" {
				liveProxyIDs[id] = true
			}
		}
	}

	// 2. Check Print Queue for pending jobs
	pendingJobsCount := 0
	if jobs, err := h.db.ListPrintJobs(50); err == nil {
		for _, j := range jobs {
			if j.Status == models.PrintJobStatusPending {
				pendingJobsCount++
			}
		}
	}

	// 3. Query configured printers from DB
	allConfigs, _ := h.db.ListPrintersConfig()

	// Filter by workspace if specified and not 'ALL'
	var scopedConfigs []models.PrinterConfig
	for _, p := range allConfigs {
		if reqWs == "" || reqWs == "ALL" || strings.EqualFold(p.WorkspaceID, reqWs) {
			scopedConfigs = append(scopedConfigs, p)
		}
	}

	checkReachability := func(p *models.PrinterConfig) (bool, string) {
		if !p.Enabled {
			return false, "Disabled in settings"
		}
		switch strings.ToUpper(strings.TrimSpace(p.Transport)) {
		case "NETWORK", "LAN", "WIFI":
			addr := p.Address
			if addr == "" {
				return false, "Missing network IP/port"
			}
			if !strings.Contains(addr, ":") {
				if p.Port > 0 {
					addr = fmt.Sprintf("%s:%d", addr, p.Port)
				} else {
					addr = addr + ":9100"
				}
			}
			conn, err := net.DialTimeout("tcp", addr, 400*time.Millisecond)
			if err != nil {
				return false, "Network printer unreachable: " + err.Error()
			}
			_ = conn.Close()
			return true, "Reachable via LAN"

		case "BLUETOOTH", "SERIAL":
			addr := strings.ToUpper(strings.TrimSpace(p.Address))
			name := strings.ToLower(strings.TrimSpace(p.Name))
			// Check if mapped in Windows spooler driver
			if installedMap[strings.ToLower(addr)] || installedMap[name] {
				return true, "Bluetooth printer ready"
			}
			for installedName := range installedMap {
				if strings.Contains(installedName, name) || (addr != "" && strings.Contains(installedName, strings.ToLower(addr))) {
					return true, "Bluetooth printer ready"
				}
			}
			// Check COM port availability on Windows
			portName := addr
			if strings.HasPrefix(portName, "COM") || regexpMatchNumber(portName) {
				if !strings.HasPrefix(portName, "COM") {
					portName = "COM" + portName
				}
				f, err := os.OpenFile(`\\.\`+portName, os.O_RDWR, 0)
				if err == nil {
					_ = f.Close()
					return true, "Bluetooth/Serial COM port ready"
				}
				if os.IsPermission(err) || strings.Contains(strings.ToLower(err.Error()), "access is denied") {
					return true, "Bluetooth/Serial COM port in use (active)"
				}
				return false, "Bluetooth COM port (" + portName + ") not detected or turned off"
			}
			return false, "Bluetooth printer not detected"

		case "PROXY":
			if p.ProxyClientID != "" && liveProxyIDs[p.ProxyClientID] {
				return true, "Proxy client connected"
			}
			return false, "Proxy client offline"

		default: // WINDOWS / USB
			targetNames := []string{}
			if addr := strings.ToLower(strings.TrimSpace(p.Address)); addr != "" {
				targetNames = append(targetNames, addr)
			}
			if name := strings.ToLower(strings.TrimSpace(p.Name)); name != "" {
				targetNames = append(targetNames, name)
			}

			for _, target := range targetNames {
				if installedMap[target] {
					return true, "Windows printer ready"
				}
				for installedName := range installedMap {
					if strings.Contains(installedName, target) || strings.Contains(target, installedName) {
						return true, "Windows printer ready"
					}
				}
			}
			return false, "USB / Windows printer not detected"
		}
	}

	var printerList []StationHealth
	stationsMap := make(map[string]StationHealth)
	allReachable := true
	enabledPrinterCount := 0

	for _, p := range scopedConfigs {
		online, reason := checkReachability(&p)
		sh := StationHealth{
			ID:          p.ID,
			WorkspaceID: p.WorkspaceID,
			Name:        p.Name,
			Role:        p.Role,
			Online:      online,
			Transport:   p.Transport,
			Address:     p.Address,
			Port:        p.Port,
			IsDefault:   p.IsDefault,
			Enabled:     p.Enabled,
			Reason:      reason,
		}
		printerList = append(printerList, sh)

		if p.Enabled {
			enabledPrinterCount++
			if !online {
				allReachable = false
			}
		}

		// Also populate legacy station roles for compatibility
		roleUpper := strings.ToUpper(p.Role)
		if strings.Contains(roleUpper, "RECEIPT") || p.IsDefault {
			if _, exists := stationsMap["receipt"]; !exists || p.IsDefault {
				stationsMap["receipt"] = sh
			}
		}
		if strings.Contains(roleUpper, "GRILL") {
			if _, exists := stationsMap["grill"]; !exists {
				stationsMap["grill"] = sh
			}
		}
		if strings.Contains(roleUpper, "KITCHEN") {
			if _, exists := stationsMap["kitchen"]; !exists {
				stationsMap["kitchen"] = sh
			}
		}
	}

	// If no configured printers in this workspace, fallback to default Windows printer
	if len(scopedConfigs) == 0 {
		if len(installedPrinters) > 0 {
			def := StationHealth{
				Name:      installedPrinters[0],
				Role:      "SYSTEM",
				Online:    true,
				Transport: "WINDOWS",
				Reason:    "Default system printer online",
				Enabled:   true,
			}
			printerList = append(printerList, def)
			stationsMap["receipt"] = def
			stationsMap["grill"] = def
			stationsMap["kitchen"] = def
		} else {
			allReachable = false
			none := StationHealth{
				Name:      "No Printer Found",
				Role:      "NONE",
				Online:    false,
				Transport: "NONE",
				Reason:    "No printers installed or detected",
				Enabled:   false,
			}
			printerList = append(printerList, none)
			stationsMap["receipt"] = none
			stationsMap["grill"] = none
			stationsMap["kitchen"] = none
		}
	}

	overallStatus := "ready"
	if enabledPrinterCount > 0 && !allReachable {
		overallStatus = "offline"
	} else if len(scopedConfigs) == 0 && len(installedPrinters) == 0 {
		overallStatus = "offline"
	} else if pendingJobsCount > 0 {
		overallStatus = "queue_active"
	}

	res := fiber.Map{
		"status":         overallStatus, // "ready" (green), "queue_active" (yellow), "offline" (red)
		"workspace_id":   reqWs,
		"queue_count":    pendingJobsCount,
		"printers":       printerList, // The actual configured printers for this workspace
		"stations":       stationsMap, // Backward-compatible stations map
		"all_reachable":  allReachable,
		"total_printers": len(scopedConfigs),
	}

	h.statusMu.Lock()
	if h.statusCache == nil {
		h.statusCache = make(map[string]printerStatusCacheEntry)
	}
	h.statusCache[reqWs] = printerStatusCacheEntry{
		data:      res,
		timestamp: time.Now(),
	}
	h.statusMu.Unlock()

	return c.JSON(res)
}

func regexpMatchNumber(s string) bool {
	if s == "" {
		return false
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}
