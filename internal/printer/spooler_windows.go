//go:build windows

package printer

import (
	"fmt"
	"log"
	"syscall"

	"github.com/alexbrainman/printer"
)

func hiddenSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
}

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
