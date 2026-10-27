package printer

import (
	"encoding/base64"
	"fmt"
	"log"
	"net"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/websocket"
)

var printerLocks sync.Map

// printerCooldown is the gap Windows COM and serial drivers need to release a
// port handle before the next print reopens it.
const printerCooldown = 500 * time.Millisecond

// printerLock serialises prints to one device and remembers when the last one
// finished, so the cooldown can be waited out at the START of the next print
// rather than at the end of this one.
type printerLock struct {
	mu        sync.Mutex
	lastPrint time.Time
}

func getPrinterLock(id string) *printerLock {
	l, _ := printerLocks.LoadOrStore(id, &printerLock{})
	return l.(*printerLock)
}

type Router struct {
	db        database.DB
	formatter *Formatter
	hub       *websocket.Hub
	mu        sync.Mutex
}

func NewRouter(formatter *Formatter, db database.DB, hub *websocket.Hub) *Router {
	return &Router{
		db:        db,
		formatter: formatter,
		hub:       hub,
	}
}

// Reload is a no-op now that we use the database directly.
func (r *Router) Reload() {
}

func (r *Router) Printers() ([]models.PrinterConfig, error) {
	if r == nil || r.db == nil {
		return nil, fmt.Errorf("router or db is nil")
	}
	return r.db.ListPrintersConfig()
}

func (r *Router) PrintSubTicket(ticket models.SubTicket) error {
	if r.db == nil {
		return fmt.Errorf("database not initialized")
	}

	var targetPrinters []*models.PrinterConfig

	// 1. If explicit TargetPrinterIDs are provided, look them up.
	if len(ticket.TargetPrinterIDs) > 0 {
		for _, targetID := range ticket.TargetPrinterIDs {
			p, err := r.db.GetPrinter(targetID)
			if err == nil && p.Enabled {
				targetPrinters = append(targetPrinters, &p)
			} else {
				log.Printf("[PRINTER] GetPrinter failed for targetID=%s: err=%v, p.Enabled=%v", targetID, err, p.Enabled)
			}
		}

	}

	// 2. Centralized Hardware Routing based on entity/product group
	isExclusive := false
	if ticket.EntityID == models.EntityKitchen {
		isExclusive = true
	} else {
		for _, item := range ticket.Items {
			pg := strings.ToUpper(strings.TrimSpace(string(item.ProductGroup)))
			entity := strings.ToUpper(strings.TrimSpace(string(item.EntityID)))
			id := strings.ToLower(strings.TrimSpace(item.ItemID))
			if pg == "STANDARD" || pg == "EXCLUSIVE" || item.ProductGroup == models.ProductGroupStandard || entity == "KITCHEN" || strings.HasPrefix(id, "exclusive_") {
				isExclusive = true
				break
			}
		}
	}

	if len(targetPrinters) == 0 {
		settings, _ := r.db.GetSettings()
		if hwRaw, ok := settings["hardware"]; ok {
			if hwMap, ok := hwRaw.(map[string]interface{}); ok {
				// Determine which mapping map to use
				mappingKey := ""

				if isExclusive {
					mappingKey = "exclusivePrinters"
				} else if ticket.EntityID == models.EntityGrill {
					mappingKey = "grillPrinters"
				} else if ticket.EntityID == models.EntityKitchen {
					mappingKey = "kitchenPrinters"
				} else if ticket.EntityID == models.EntityBar {
					mappingKey = "barPrinters"
				}

				if mappingKey != "" {
					if mapRaw, ok := hwMap[mappingKey]; ok {
						if typeMap, ok := mapRaw.(map[string]interface{}); ok {
							mappedRaw, ok := typeMap[string(ticket.OriginWorkspace)]

							if ok {
								if mappedArr, ok := mappedRaw.([]interface{}); ok {
									for _, idRaw := range mappedArr {
										if idStr, ok := idRaw.(string); ok {
											p, err := r.db.GetPrinter(idStr)
											if err == nil && p.Enabled {
												targetPrinters = append(targetPrinters, &p)
											}
										}
									}
								}
							}
						}
					}
				}
			}
		}
	}

	// For GRILL sub-tickets, if not mapped in hardware settings, look for designated GRILL printer
	if len(targetPrinters) == 0 && ticket.EntityID == models.EntityGrill {
		allPrinters, err := r.db.ListPrintersConfig()
		if err == nil {
			for _, p := range allPrinters {
				if p.Enabled && strings.EqualFold(p.Role, "GRILL") {
					pCopy := p
					targetPrinters = append(targetPrinters, &pCopy)
					log.Printf("[PRINTER] Found designated GRILL printer by role: %s (%s)", p.Name, p.ID)
					break
				}
			}
		}
		if len(targetPrinters) == 0 {
			bgPrinters, err := r.db.GetPrintersByWorkspace(string(models.WorkspaceBarGrill))
			if err == nil {
				for _, p := range bgPrinters {
					if p.Enabled {
						pCopy := p
						targetPrinters = append(targetPrinters, &pCopy)
						log.Printf("[PRINTER] Fallback to BAR_GRILL workspace printer: %s (%s)", p.Name, p.ID)
						break
					}
				}
			}
		}
	}

	// For EXCLUSIVE sub-tickets, if not found under ticket's workspace, check other workspaces or Role == KITCHEN
	if len(targetPrinters) == 0 && isExclusive {
		settings, _ := r.db.GetSettings()
		if hwRaw, ok := settings["hardware"]; ok {
			if hwMap, ok := hwRaw.(map[string]interface{}); ok {
				if mapRaw, ok := hwMap["exclusivePrinters"]; ok {
					if typeMap, ok := mapRaw.(map[string]interface{}); ok {
						for _, idsRaw := range typeMap {
							if arr, ok := idsRaw.([]interface{}); ok {
								for _, idRaw := range arr {
									if idStr, ok := idRaw.(string); ok {
										p, err := r.db.GetPrinter(idStr)
										if err == nil && p.Enabled {
											pCopy := p
											targetPrinters = append(targetPrinters, &pCopy)
											log.Printf("[PRINTER] Found exclusive printer from workspace map: %s (%s)", p.Name, p.ID)
											break
										}
									}
								}
							}
							if len(targetPrinters) > 0 {
								break
							}
						}
					}
				}
			}
		}
		if len(targetPrinters) == 0 {
			allPrinters, err := r.db.ListPrintersConfig()
			if err == nil {
				for _, p := range allPrinters {
					if p.Enabled && strings.EqualFold(p.Role, "KITCHEN") {
						pCopy := p
						targetPrinters = append(targetPrinters, &pCopy)
						log.Printf("[PRINTER] Found designated KITCHEN printer by role: %s (%s)", p.Name, p.ID)
						break
					}
				}
			}
		}
	}

	// 2. Fallback routing: for NON-exclusive items, route to the default printer for
	// the origin workspace. For EXCLUSIVE items, if the designated exclusive printer
	// was not found (stale ID or unconfigured), we return an error so the frontend
	// can show the reroute modal — this prevents silently printing on the wrong printer.
	if len(targetPrinters) == 0 {
		if isExclusive {
			// Check if there was actually a mapping configured for this workspace.
			// If there was a mapping but the printer ID is stale/missing, return error
			// so the frontend reroute modal is triggered. Do NOT silently fall back.
			settings, _ := r.db.GetSettings()
			hasExclusiveMapping := false
			if hwRaw, ok := settings["hardware"]; ok {
				if hwMap, ok := hwRaw.(map[string]interface{}); ok {
					if mapRaw, ok := hwMap["exclusivePrinters"]; ok {
						if typeMap, ok := mapRaw.(map[string]interface{}); ok {
							if ids, ok := typeMap[string(ticket.OriginWorkspace)]; ok {
								if arr, ok := ids.([]interface{}); ok && len(arr) > 0 {
									hasExclusiveMapping = true
								}
							}
						}
					}
				}
			}
			if hasExclusiveMapping {
				// A printer was configured but not resolvable — signal the frontend to reroute
				log.Printf("[PRINTER] Exclusive printer configured for workspace %s but not found in DB — returning PRINTER_UNREACHABLE so frontend can reroute", ticket.OriginWorkspace)
				return fmt.Errorf("PRINTER_UNREACHABLE: exclusive printer for workspace %s is configured but not found (stale ID — reassign in Settings)", ticket.OriginWorkspace)
			}
			// No explicit mapping configured at all — also error so frontend reroute modal fires
			log.Printf("[PRINTER] No exclusive printer configured for workspace %s — returning error for frontend reroute", ticket.OriginWorkspace)
			return fmt.Errorf("PRINTER_UNREACHABLE: no exclusive printer configured for workspace %s", ticket.OriginWorkspace)
		}
		// Non-exclusive items: fall back to default workspace printer
		printers, err := r.db.GetPrintersByWorkspace(string(ticket.OriginWorkspace))
		if err == nil {
			for _, p := range printers {
				if p.Enabled && p.IsDefault {
					pCopy := p
					targetPrinters = append(targetPrinters, &pCopy)
					log.Printf("[PRINTER] Non-exclusive fallback to default workspace printer: %s (%s)", p.Name, p.ID)
					break
				}
			}
			// If no default found, pick any enabled printer for this workspace
			if len(targetPrinters) == 0 {
				for _, p := range printers {
					if p.Enabled {
						pCopy := p
						targetPrinters = append(targetPrinters, &pCopy)
						log.Printf("[PRINTER] Non-exclusive: no default printer — falling back to first enabled workspace printer: %s (%s)", p.Name, p.ID)
						break
					}
				}
			}
		}
	}

	if len(targetPrinters) == 0 {
		log.Printf("[PRINTER] PrintSubTicket returning error! len(ticket.TargetPrinterIDs)=%d, targetPrinters empty. isExclusive=%v, Workspace=%s", len(ticket.TargetPrinterIDs), isExclusive, ticket.OriginWorkspace)
		return fmt.Errorf("no explicit route or default printer configured for workspace %s", ticket.OriginWorkspace)
	}

	data := r.formatter.FormatSubTicket(ticket)

	// Print to all targets
	for _, targetPrinter := range targetPrinters {
		err := r.PrintToPrinter(targetPrinter.ID, data)
		if err != nil {
			log.Printf("[PRINTER] Job failed (%s), queuing: %v", targetPrinter.ID, err)

			summary := fmt.Sprintf("%d items", len(ticket.Items))
			if len(ticket.Items) > 0 {
				summary = ticket.Items[0].Name
				if len(ticket.Items) > 1 {
					summary += fmt.Sprintf(" + %d more", len(ticket.Items)-1)
				}
			}

			job := models.PrintJob{
				ID:           "print_" + uuid.NewString()[:8],
				OrderID:      ticket.ParentOrderID,
				WorkspaceID:  string(ticket.OriginWorkspace),
				PrinterID:    targetPrinter.ID,
				ItemsSummary: summary,
				Payload:      data,
				Status:       models.PrintJobStatusFailed,
				ErrorMessage: err.Error(),
				CreatedAt:    time.Now().Unix(),
				UpdatedAt:    time.Now().Unix(),
			}

			if dbErr := r.db.CreatePrintJob(job); dbErr != nil {
				log.Printf("[PRINTER] Failed to save print job to queue: %v", dbErr)
			}

			if r.hub != nil {
				r.hub.BroadcastPrintJobQueued(map[string]interface{}{"job": job})
			}
		}
	}

	// Always return nil so the frontend thinks the order was completely successful
	// The failed jobs are queued and handled by the print retry system
	return nil
}

// QueueJob saves a failed print job to the database and broadcasts an alert to the frontend.
func (r *Router) QueueJob(orderID, workspaceID, printerID, summary string, data []byte, printErr error) {
	if r.db == nil {
		return
	}

	errStr := "Unknown error"
	if printErr != nil {
		errStr = printErr.Error()
	}

	job := models.PrintJob{
		ID:           "print_" + uuid.NewString()[:8],
		OrderID:      orderID,
		WorkspaceID:  workspaceID,
		PrinterID:    printerID,
		ItemsSummary: summary,
		Payload:      data,
		Status:       models.PrintJobStatusFailed,
		ErrorMessage: errStr,
		CreatedAt:    time.Now().Unix(),
		UpdatedAt:    time.Now().Unix(),
	}

	if dbErr := r.db.CreatePrintJob(job); dbErr != nil {
		log.Printf("[PRINTER] Failed to save print job to queue: %v", dbErr)
	}

	if r.hub != nil {
		r.hub.BroadcastPrintJobQueued(map[string]interface{}{"job": job})
	}
}

// PrintRaw is deprecated for broadcasting. We will explicitly fail if no target.
func (r *Router) PrintRaw(data []byte) error {
	return fmt.Errorf("PrintRaw without explicit printer_id is unsupported")
}

func (r *Router) PrintToPrinter(printerID string, data []byte) error {
	if r.db == nil {
		return fmt.Errorf("database not initialized")
	}

	p, err := r.db.GetPrinter(printerID)
	if err != nil {
		return fmt.Errorf("printer %s not found: %w", printerID, err)
	}
	if !p.Enabled {
		return fmt.Errorf("printer %s is disabled", p.Name)
	}

	lockID := p.Address
	if lockID == "" {
		lockID = printerID
	}
	lock := getPrinterLock(lockID)
	lock.mu.Lock()
	defer lock.mu.Unlock()

	// Wait out the driver's release time BEFORE printing, not after.
	//
	// Sleeping on the way out kept the request blocked for half a second per
	// print, so an order that fans out to two stations cost the caller a full
	// second — and `POST /orders` measured a steady 870ms while every other
	// endpoint sat under 50ms. That is long enough for the WhatsApp assistant's
	// HTTP client to give up on the call: the order landed in the kitchen and
	// the guest never heard about it, then sent "hello?" into the void.
	//
	// The gap itself is unchanged. It is simply charged to the next print
	// instead of to this request, so a caller now returns as soon as its own
	// print is done.
	if wait := printerCooldown - time.Since(lock.lastPrint); wait > 0 {
		time.Sleep(wait)
	}

	err = r.printToConfig(&p, data)
	lock.lastPrint = time.Now()
	return err
}

// printToConfig routes to the best available transport for a given config.
func (r *Router) printToConfig(cfg *models.PrinterConfig, data []byte) error {
	var err error

	switch cfg.Transport {
	case "PROXY":
		// Route via WebSocket to the hardware proxy
		if cfg.ProxyClientID == "" {
			return fmt.Errorf("printer %q is configured for PROXY but has no proxy_client_id", cfg.Name)
		}

		if !r.hub.HasProxyClient(cfg.ProxyClientID) {
			return fmt.Errorf("Print Failed: Target Register Offline or Unregistered")
		}

		jobID := uuid.NewString()
		payload := map[string]interface{}{
			"job_id":       jobID,
			"printer_name": cfg.Address,
			"data_base64":  base64.StdEncoding.EncodeToString(data),
		}

		// Send to the specific proxy client
		err = r.hub.SendToClient(cfg.ProxyClientID, websocket.EventPrinterProxyJob, payload)
		if err != nil {
			return fmt.Errorf("proxy print job failed immediately: %w", err)
		}
		// Notice: we do not block and wait for PRINTER_JOB_ACK right now.
		// Returning nil implies the job was successfully routed. If the connection was dropped, it returns the error immediately.

	case "WIFI":
		err = r.printViaTCP(cfg, data)

	case "BLUETOOTH":
		// Try Windows spooler first (if address is a printer name); fall back to raw COM write
		err = PrintViaSpooler(cfg.Address, data)
		if err != nil {
			err = r.printViaUSB(cfg, data)
		}

	case "USB":
		// USB (Xprinter / Windows spooler) — address is the Windows printer name, e.g. "Bar" or "XP-80T"
		printerName := strings.TrimSpace(cfg.Address)
		if printerName == "" {
			printerName = "XP-80T"
		}
		// Try Windows spooler with raw ESC/POS bytes first
		err = PrintViaSpooler(printerName, data)
		if err != nil {
			// Fall back to xprinter.exe with a plain-text representation (no logo, can't do binary)
			text := sanitiseForXprinter(data)
			err = r.PrintXprinterTextFile(text, printerName)
		}

	default:
		// Legacy fallback
		err = PrintViaSpooler(cfg.Address, data)
		if err != nil {
			err = r.printViaUSB(cfg, data)
		}
	}

	if err != nil {
		log.Printf("[PRINTER] transport %s failed for %s (%s): %v", cfg.Transport, cfg.Name, cfg.Address, err)
	}
	return err
}

// ListPrinters returns all available printer names on the system.
func (r *Router) ListPrinters() ([]string, error) {
	return ListWindowsPrinters()
}

// GetProxyPrinters returns all discovered proxy printers from connected clients.
func (r *Router) GetProxyPrinters() []interface{} {
	if r.hub != nil {
		return r.hub.GetProxyPrinters()
	}
	return nil
}

// TestPrinter sends a test page to a specific printer.
func (r *Router) TestPrinter(printerID string) error {
	if r.db == nil {
		return fmt.Errorf("database not initialized")
	}
	p, err := r.db.GetPrinter(printerID)
	if err != nil {
		return fmt.Errorf("printer %s not found: %w", printerID, err)
	}

	testData := []byte("\x1B@") // ESC @ — Initialize printer
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("================================\n")...)
	testData = append(testData, []byte("       RMS PRINTER TEST          \n")...)
	testData = append(testData, []byte("================================\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte(fmt.Sprintf("Name: %s\n", p.Name))...)
	testData = append(testData, []byte(fmt.Sprintf("Transport: %s\n", p.Transport))...)
	testData = append(testData, []byte(fmt.Sprintf("Address: %s\n", p.Address))...)
	testData = append(testData, []byte("Printer is working correctly!\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte("\n")...)
	testData = append(testData, []byte{0x1D, 0x56, 0x01}...) // GS V 1 — Full cut

	return r.printToConfig(&p, testData)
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

	cleanName := strings.TrimSpace(printerName)
	if cleanName == "" {
		cleanName = "XP-80T"
	}

	if runtime.GOOS == "windows" {
		return PrintTextViaSpooler(cleanName, text)
	}

	return fmt.Errorf("text fallback is only supported on windows")
}

func (r *Router) describeConfig(cfg *models.PrinterConfig) string {
	switch cfg.Transport {
	case "WIFI":
		return fmt.Sprintf("TCP (%s:%d)", cfg.Address, cfg.Port)
	case "BLUETOOTH":
		return fmt.Sprintf("Bluetooth (%s)", cfg.Address)
	case "USB":
		return fmt.Sprintf("USB/Xprinter (%s)", cfg.Address)
	}
	return "unknown"
}

// sanitiseForXprinter strips ESC/POS control bytes and returns printable text.
// Used as a fallback when routing USB jobs through xprinter.exe text mode.
func sanitiseForXprinter(data []byte) string {
	var sb strings.Builder
	i := 0
	for i < len(data) {
		b := data[i]

		// Handle GS v 0 raster bit image (Logo)
		if b == 0x1D && i+7 < len(data) && data[i+1] == 0x76 && data[i+2] == 0x30 {
			// GS v 0 m xL xH yL yH
			xL := int(data[i+4])
			xH := int(data[i+5])
			yL := int(data[i+6])
			yH := int(data[i+7])
			xBytes := xL + xH*256
			yDots := yL + yH*256
			imageSize := xBytes * yDots
			i += 8 + imageSize
			continue
		}

		switch {
		case b == 0x1B || b == 0x1D: // ESC or GS — skip command sequence
			i += 2 // skip ESC/GS + command byte; parameters handled next iteration
		case b == 0x0A: // LF
			sb.WriteByte('\n')
			i++
		case b >= 0x20 && b < 0x7F: // printable ASCII
			sb.WriteByte(b)
			i++
		default:
			i++
		}
	}
	return sb.String()
}

func (r *Router) printViaTCP(cfg *models.PrinterConfig, data []byte) error {
	addr := net.JoinHostPort(cfg.Address, strconv.Itoa(cfg.Port))
	conn, err := net.DialTimeout("tcp", addr, 1500*time.Millisecond)
	if err != nil {
		return fmt.Errorf("printer unreachable at %s: %w", addr, err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	_, err = conn.Write(data)
	return err
}

func (r *Router) printViaUSB(cfg *models.PrinterConfig, data []byte) error {
	address := cfg.Address
	if runtime.GOOS == "windows" && strings.HasPrefix(strings.ToUpper(address), "COM") && !strings.HasPrefix(address, `\\.\`) {
		address = `\\.\` + address
	}

	type openResult struct {
		f   *os.File
		err error
	}
	ch := make(chan openResult, 1)

	go func() {
		f, err := os.OpenFile(address, os.O_WRONLY, 0600)
		ch <- openResult{f: f, err: err}
	}()

	select {
	case res := <-ch:
		if res.err != nil {
			return fmt.Errorf("cannot open USB/COM device %s: %w", address, res.err)
		}
		defer res.f.Close()
		_, err := res.f.Write(data)
		return err
	case <-time.After(2 * time.Second):
		return fmt.Errorf("timeout opening USB/COM device %s after 2s (device offline or busy)", address)
	}
}
