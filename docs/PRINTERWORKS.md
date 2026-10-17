# RMS Thermal Printer Architecture & Spooler Guide (`PRINTERWORKS.md`)

This document is the definitive guide on how the RMS native thermal printing pipeline works, why the Windows Spooler fails if misconfigured, and the exact working implementation to prevent or resolve printing failures in the future.

---

## 1. Golden Rules for RMS Thermal Printing

1. **`"RAW"` MUST Be the Primary Datatype (Try 1):**
   Thermal receipt printers (ESC/POS, Xprinter XP-80, etc.) expect raw binary command streams (cut commands, font sizes, alignment, logos, barcodes).
   The document must be started using:
   ```go
   p.StartDocument("RMS Receipt", "RAW")
   ```
2. **DO NOT Call `p.StartRawDocument()` First:**
   In the `github.com/alexbrainman/printer` library, `StartRawDocument()` inspects the driver's attributes. If Windows marks the driver with XPS capabilities (common on Windows 10/11 for v4 drivers), it passes `"XPS_PASS"` to Windows `StartDocPrinterW`.
   Thermal printers reject `"XPS_PASS"` with Win32 Error 13 (`ERROR_INVALID_DATA`: *"The data is invalid"*).
3. **The Poisoned Handle Trap:**
   When `StartDocPrinter` fails on a printer handle, Windows leaves the handle in an aborted/invalidated state. Calling `StartDocument` on the **same** handle fails immediately. Each attempt/fallback **must** open its own fresh handle with `printer.Open(printerName)` and close it with `defer p.Close()`.
4. **The Ghost Job Head-of-Line Blocking Trap:**
   When `StartRawDocument` fails, Windows Spooler creates a **0-byte job** with status `Paused, Printing, Retained` at Position 1 of the queue.
   Because the Windows Print Spooler processes jobs sequentially:
   - **All future jobs (orders, receipts, test prints) are accepted by Windows but remain stuck in the queue forever.**
   - The Go backend receives `nil` from fallback text modes and reports `200 OK` (so the UI displays *"Test page sent!"* or *"Order paid & processed"*), but **nothing physically prints**.

---

## 2. Complete Working Implementation

File: [`internal/printer/spooler_windows.go`](file:///c:/Users/HP%20Zbook%20Studio/Desktop/RMS/RMS/internal/printer/spooler_windows.go)

```go
//go:build windows

package printer

import (
	"fmt"
	"log"

	"github.com/alexbrainman/printer"
)

// PrintViaSpooler sends raw ESC/POS data to a named Windows printer
// through the Windows print spooler.
// Uses StartDocument with "RAW" datatype first, which is standard for thermal printers.
func PrintViaSpooler(printerName string, data []byte) error {
	if printerName == "" {
		return fmt.Errorf("printer name is required for Windows spooler")
	}

	// Try 1 (Primary): StartDocument with explicit "RAW" datatype.
	// For POS thermal receipt printers (ESC/POS), "RAW" is the required datatype.
	err := func() error {
		p, err := printer.Open(printerName)
		if err != nil {
			return fmt.Errorf("cannot open printer %q: %w", printerName, err)
		}
		defer p.Close()

		if err := p.StartDocument("RMS Receipt", "RAW"); err != nil {
			return err
		}
		if err := p.StartPage(); err != nil {
			p.EndDocument()
			return err
		}
		if _, err := p.Write(data); err != nil {
			p.EndPage()
			p.EndDocument()
			return err
		}
		if err := p.EndPage(); err != nil {
			p.EndDocument()
			return err
		}
		return p.EndDocument()
	}()
	if err == nil {
		log.Printf("[PRINTER] Sent %d bytes to %q via StartDocument(RAW)", len(data), printerName)
		return nil
	}
	log.Printf("[PRINTER] StartDocument(RAW) failed for %q: %v", printerName, err)

	// Try 2 (Fallback): StartRawDocument with fresh handle
	err = func() error {
		p, err := printer.Open(printerName)
		if err != nil {
			return fmt.Errorf("cannot open printer %q: %w", printerName, err)
		}
		defer p.Close()

		if err := p.StartRawDocument("RMS Receipt"); err != nil {
			return err
		}
		if err := p.StartPage(); err != nil {
			p.EndDocument()
			return err
		}
		if _, err := p.Write(data); err != nil {
			p.EndPage()
			p.EndDocument()
			return err
		}
		if err := p.EndPage(); err != nil {
			p.EndDocument()
			return err
		}
		return p.EndDocument()
	}()
	if err == nil {
		log.Printf("[PRINTER] Sent %d bytes to %q via StartRawDocument", len(data), printerName)
		return nil
	}
	log.Printf("[PRINTER] StartRawDocument failed for %q: %v", printerName, err)

	// Try 3 (Fallback): StartDocument with "TEXT" datatype on fresh handle
	err = func() error {
		p, err := printer.Open(printerName)
		if err != nil {
			return fmt.Errorf("cannot open printer %q: %w", printerName, err)
		}
		defer p.Close()

		if err := p.StartDocument("RMS Receipt", "TEXT"); err != nil {
			return err
		}
		if err := p.StartPage(); err != nil {
			p.EndDocument()
			return err
		}
		if _, err := p.Write(data); err != nil {
			p.EndPage()
			p.EndDocument()
			return err
		}
		if err := p.EndPage(); err != nil {
			p.EndDocument()
			return err
		}
		return p.EndDocument()
	}()
	if err == nil {
		log.Printf("[PRINTER] Sent %d bytes to %q via StartDocument(TEXT)", len(data), printerName)
		return nil
	}

	return fmt.Errorf("all spooler modes failed for %q: %w", printerName, err)
}

// ListWindowsPrinters returns all installed printer names on the system.
func ListWindowsPrinters() ([]string, error) {
	names, err := printer.ReadNames()
	if err != nil {
		return nil, fmt.Errorf("cannot list printers: %w", err)
	}
	log.Printf("[PRINTER] Found %d Windows printers", len(names))
	return names, nil
}

func isWindows() bool { return true }

// PrintTextViaSpooler sends plain text to a named Windows printer
// using the TEXT datatype (GDI rendering).
func PrintTextViaSpooler(printerName string, text string) error {
	p, err := printer.Open(printerName)
	if err != nil {
		return fmt.Errorf("cannot open printer %q: %w", printerName, err)
	}
	defer p.Close()

	if err := p.StartDocument("RMS Receipt Text", "TEXT"); err != nil {
		return err
	}
	if err := p.StartPage(); err != nil {
		p.EndDocument()
		return err
	}
	if _, err := p.Write([]byte(text)); err != nil {
		p.EndPage()
		p.EndDocument()
		return err
	}
	if err := p.EndPage(); err != nil {
		p.EndDocument()
		return err
	}
	return p.EndDocument()
}
```

---

## 3. How Routing & Database Configuration Works

In RMS, orders and test prints find their printer through the following chain:

1. **Frontend Trigger:**
   - **Test Print:** Calls `POST /api/v1/printers/test` with `{ "printer_id": "<id>" }`.
   - **Order Placement:** Calls `POST /api/v1/orders`. If sub-tickets exist, backend routes via `r.printer.PrintSubTicket(ticket)`.
   - **Receipt Print:** Calls `POST /api/v1/printers/receipt`.
2. **Printer Lookup:**
   - The backend checks `settings` table in `rms_local.db` under the key `hardware`.
   - `hardware.exclusivePrinters` maps workspaces (`BAR_GRILL`, `RESTAURANT`) to Printer IDs:
     ```json
     {
       "exclusivePrinters": {
         "BAR_GRILL": ["prt_1790359367504340900"],
         "RESTAURANT": ["prt_1791551211398612700"]
       }
     }
     ```
   - Each printer ID is looked up in the `printers` table:
     - `Transport`: `"USB"`
     - `Address`: Must match the **Windows Printer Name** exactly (e.g., `Bar`).
3. **Execution:**
   - `internal/printer/router.go` (`printToConfig`) calls `PrintViaSpooler(cfg.Address, data)`.

---

## 4. Diagnostics & Troubleshooting Checklist

If printing stops working, run through these exact checks:

### Step 1: Check Windows Print Queue for Stuck / Paused Jobs
Run in PowerShell:
```powershell
Get-PrintJob -PrinterName 'Bar'
```
If you see any job with `JobStatus` containing `Paused`, `Retained`, or `Size: 0`:
**Clear the queue immediately:**
```powershell
Get-PrintJob -PrinterName 'Bar' | Remove-PrintJob
```
Verify the queue is empty:
```powershell
(Get-PrintJob -PrinterName 'Bar').Count # Must return 0
```

### Step 2: Verify the Physical USB Device is Connected
Run in PowerShell:
```powershell
Get-PnpDevice | Where-Object { $_.FriendlyName -like '*POS-80*' -and $_.Status -eq 'OK' }
```
Look for:
```
FriendlyName : Printer POS-80
InstanceId   : USBPRINT\PRINTERPOS-80\...&USB002
Status       : OK
Present      : True
```

### Step 3: Verify the Windows Printer Name and Port
Run in PowerShell:
```powershell
Get-Printer | Select-Object Name, PortName, DriverName, PrinterStatus
```
Ensure:
- Printer Name is `Bar` (or matching what is in `printers` table `Address`).
- Port is `USB002` (matching the active USB printer).
- Status is `Normal`.

### Step 4: Verify Database Printer Mapping
In `rms_local.db`:
```sql
SELECT id, name, role, transport, address, workspace_id, is_default, enabled FROM printers;
```
Ensure:
- `transport` is `USB`.
- `address` is the exact Windows printer name (e.g. `Bar`).
- `enabled` is `1` (true).

### Step 5: Test Standalone RAW Spooler Write
Run this Go script to test if the spooler delivers bytes to the hardware:
```go
package main

import (
	"log"
	"github.com/alexbrainman/printer"
)

func main() {
	p, err := printer.Open("Bar")
	if err != nil { log.Fatal(err) }
	defer p.Close()

	data := []byte("\x1B@\nRMS Direct Test\n\n\n\x1dV\x00")
	if err := p.StartDocument("Test", "RAW"); err != nil { log.Fatal(err) }
	defer p.EndDocument()
	if err := p.StartPage(); err != nil {
		p.EndDocument()
		log.Fatal(err)
	}
	defer p.EndPage()
	p.Write(data)
}
```
If this prints, the hardware and spooler are 100% operational.
