package server

import (
	"strings"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/printer"
)

// XprinterHandler wraps xprinter.exe execution through the printer router.
type XprinterHandler struct {
	router *printer.Router
}

func NewXprinterHandler(router *printer.Router) *XprinterHandler {
	return &XprinterHandler{router: router}
}

type xprinterStatusRequest struct {
	PrinterName string `json:"printer_name"`
}

type xprinterTestRequest struct {
	PrinterName string `json:"printer_name"`
}

type xprinterPrintRequest struct {
	PrinterName string `json:"printer_name"`
	Text        string `json:"text"`
}

// Status returns the current xprinter.exe configuration reachable by the server.
func (h *XprinterHandler) Status(c *fiber.Ctx) error {
	name := "XP-80T"
	if h.router != nil {
		if cfg, ok := h.router.XprinterConfig(); ok && cfg.PrinterName != "" {
			name = cfg.PrinterName
		}
	}

	return c.JSON(fiber.Map{
		"printer_name": name,
		"transport":    "USB",
		"status":       "ready",
	})
}

// Test sends a plain text test file to xprinter.exe for the configured printer.
func (h *XprinterHandler) Test(c *fiber.Ctx) error {
	var req xprinterTestRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid xprinter test payload")
	}

	name := strings.TrimSpace(req.PrinterName)
	if name == "" && h.router != nil {
		if cfg, ok := h.router.XprinterConfig(); ok && cfg.PrinterName != "" {
			name = cfg.PrinterName
		}
	}
	if name == "" {
		name = "XP-80T"
	}

	testText := "TEST RECEIPT\n2x Jollof Rice     NGN 4,000\n1x Chapman         NGN 1,500\nTOTAL              NGN 5,500\nThank you!\n"

	if err := h.router.PrintXprinterTextFile(testText, name); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "xprinter test failed: "+err.Error())
	}

	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "tested"})
}

// Print sends a plain text payload to xprinter.exe for the configured printer.
func (h *XprinterHandler) Print(c *fiber.Ctx) error {
	var req xprinterPrintRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid xprinter print payload")
	}

	name := strings.TrimSpace(req.PrinterName)
	if name == "" && h.router != nil {
		if cfg, ok := h.router.XprinterConfig(); ok && cfg.PrinterName != "" {
			name = cfg.PrinterName
		}
	}
	if name == "" {
		name = "XP-80T"
	}

	if req.Text == "" {
		return fiber.NewError(fiber.StatusBadRequest, "xprinter text is required")
	}

	if err := h.router.PrintXprinterTextFile(req.Text, name); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "xprinter print failed: "+err.Error())
	}

	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "printed"})
}


