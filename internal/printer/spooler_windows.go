//go:build windows

package printer

import (
	"fmt"
	"log"

	"github.com/alexbrainman/printer"
)

// printViaSpooler sends raw ESC/POS data to a named Windows printer
// through the Windows print spooler.
// Tries StartRawDocument first, falls back to StartDocument with "RAW" datatype.
func PrintViaSpooler(printerName string, data []byte) error {
	if printerName == "" {
		return fmt.Errorf("printer name is required for Windows spooler")
	}

	// Fast pre-check using PowerShell removed to fix 2s printing delay.
	// We rely on the Windows Spooler to manage offline queueing natively.

	p, err := printer.Open(printerName)
	if err != nil {
		return fmt.Errorf("cannot open printer %q: %w", printerName, err)
	}
	defer p.Close()

	// Try 1: StartRawDocument — uses RAW or XPS_PASS depending on driver
	err = func() error {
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

	// Try 2: StartDocument with explicit "RAW" datatype
	err = func() error {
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

	// Try 3: StartDocument with "TEXT" datatype (plain text passthrough)
	err = func() error {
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

// listWindowsPrinters returns all installed printer names on the system.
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
