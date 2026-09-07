package printer

import (
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

func TestDefaultConfigsAreOptIn(t *testing.T) {
	for _, key := range []string{
		"RMS_PRINTER_BAR_IP", "RMS_PRINTER_BAR_PORT", "RMS_PRINTER_BAR_USB_PATH", "RMS_PRINTER_BAR_NAME",
		"RMS_PRINTER_GRILL_IP", "RMS_PRINTER_GRILL_PORT", "RMS_PRINTER_GRILL_USB_PATH", "RMS_PRINTER_GRILL_NAME",
		"RMS_PRINTER_RESTAURANT_IP", "RMS_PRINTER_RESTAURANT_PORT", "RMS_PRINTER_RESTAURANT_USB_PATH", "RMS_PRINTER_RESTAURANT_NAME",
	} {
		t.Setenv(key, "")
	}

	if configs := DefaultConfigs(); len(configs) != 0 {
		t.Fatalf("expected no implicit printers, got %d", len(configs))
	}
}

func TestDefaultConfigsReadEnvironment(t *testing.T) {
	t.Setenv("RMS_PRINTER_GRILL_IP", "127.0.0.1")
	t.Setenv("RMS_PRINTER_GRILL_PORT", "12345")
	// Clear other entities so only Grill is configured
	for _, key := range []string{
		"RMS_PRINTER_BAR_IP", "RMS_PRINTER_BAR_PORT", "RMS_PRINTER_BAR_USB_PATH", "RMS_PRINTER_BAR_NAME",
		"RMS_PRINTER_RESTAURANT_IP", "RMS_PRINTER_RESTAURANT_PORT", "RMS_PRINTER_RESTAURANT_USB_PATH", "RMS_PRINTER_RESTAURANT_NAME",
	} {
		t.Setenv(key, "")
	}

	configs := DefaultConfigs()
	if len(configs) != 1 {
		t.Fatalf("expected one configured printer, got %d", len(configs))
	}
	if configs[0].EntityID != models.EntityGrill || configs[0].IP != "127.0.0.1" || configs[0].Port != 12345 {
		t.Fatalf("unexpected printer config: %+v", configs[0])
	}

}

func TestUnconfiguredPrinterIsSkipped(t *testing.T) {
	router := NewRouter(NewFormatter(), nil)
	if err := router.PrintSubTicket(models.SubTicket{EntityID: models.EntityGrill}); err != nil {
		t.Fatalf("unconfigured printer should be skipped: %v", err)
	}
}
