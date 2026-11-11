package database

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/officialmsc/rms/internal/models"
)

func TestGetSettingsScopedHydratesWhatsAppWorkspaceBankDetails(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "wa_settings.db"), "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	payload := map[string]interface{}{
		"bank_name":      "Global Fallback Bank",
		"account_number": "9999999999",
		"account_name":   "Global Account",
		"settingsByWorkspace": map[string]interface{}{
			"RESTAURANT": map[string]interface{}{
				"bankDetails": map[string]interface{}{
					"bankName":      "GTBank",
					"accountNumber": "0111222333",
					"accountName":   "UJ Restaurant",
				},
			},
			"BAR_GRILL": map[string]interface{}{
				"bankDetails": map[string]interface{}{
					"bankName":      "Zenith Bank",
					"accountNumber": "0444555666",
					"accountName":   "UJ Bar & Grill",
				},
			},
			"WHATSAPP": map[string]interface{}{
				"bankDetails": map[string]interface{}{
					"bankName":      "Providus Bank",
					"accountNumber": "0123456789",
					"accountName":   "UJ Online Channel",
				},
				"cfd": map[string]interface{}{
					"bankAccounts": []interface{}{
						map[string]interface{}{
							"bankName":      "Providus Bank",
							"accountNumber": "0123456789",
							"accountName":   "UJ Online Channel",
						},
					},
				},
			},
		},
	}

	if err := db.UpdateSettingsScoped("", payload); err != nil {
		t.Fatalf("UpdateSettingsScoped: %v", err)
	}

	waScoped, err := db.GetSettingsScoped("WHATSAPP")
	if err != nil {
		t.Fatalf("GetSettingsScoped(WHATSAPP): %v", err)
	}
	if got := waScoped["bank_name"]; got != "Providus Bank" {
		t.Errorf("WHATSAPP bank_name = %v, want Providus Bank", got)
	}
	if got := waScoped["account_number"]; got != "0123456789" {
		t.Errorf("WHATSAPP account_number = %v, want 0123456789", got)
	}
	if got := waScoped["account_name"]; got != "UJ Online Channel" {
		t.Errorf("WHATSAPP account_name = %v, want UJ Online Channel", got)
	}

	sw, ok := waScoped["settingsByWorkspace"].(map[string]interface{})
	if !ok {
		t.Fatalf("missing settingsByWorkspace map in scoped response")
	}
	waBlob, ok := sw["WHATSAPP"].(map[string]interface{})
	if !ok {
		t.Fatalf("missing WHATSAPP workspace entry in settingsByWorkspace")
	}
	bd, ok := waBlob["bankDetails"].(map[string]interface{})
	if !ok || bd["accountNumber"] != "0123456789" {
		t.Errorf("hydrated settingsByWorkspace.WHATSAPP.bankDetails = %#v, want 0123456789", waBlob["bankDetails"])
	}

	// Ensure Restaurant workspace was not clobbered by WHATSAPP settings.
	resScoped, err := db.GetSettingsScoped("RESTAURANT")
	if err != nil {
		t.Fatalf("GetSettingsScoped(RESTAURANT): %v", err)
	}
	if got := resScoped["bank_name"]; got != "GTBank" {
		t.Errorf("RESTAURANT bank_name = %v, want GTBank", got)
	}

	// Clearing WHATSAPP bank details must overwrite flat & nested entries instead of retaining stale digits.
	clearPayload := map[string]interface{}{
		"settingsByWorkspace": map[string]interface{}{
			"WHATSAPP": map[string]interface{}{
				"bankDetails": map[string]interface{}{
					"bankName":      "",
					"accountNumber": "",
					"accountName":   "",
				},
				"cfd": map[string]interface{}{
					"bankAccounts": []interface{}{},
				},
			},
		},
	}
	if err := db.UpdateSettingsScoped("", clearPayload); err != nil {
		t.Fatalf("UpdateSettingsScoped clear: %v", err)
	}
	waCleared, err := db.GetSettingsScoped("WHATSAPP")
	if err != nil {
		t.Fatalf("GetSettingsScoped(WHATSAPP) after clear: %v", err)
	}
	if got := waCleared["account_number"]; got != "" {
		t.Errorf("cleared WHATSAPP account_number = %v, want empty string", got)
	}
}

func TestCanCashManagerClockOutIgnoresWhatsAppTransfers(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "wa_clockout.db"), "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	mgrID, err := db.CreateStaff(models.CreateStaffPayload{
		Name:          "Floor Cash Manager",
		Role:          "MANAGER",
		Pin:           "4321",
		WorkspaceID:   "RESTAURANT",
		IsCashManager: true,
	})
	if err != nil {
		t.Fatalf("CreateStaff: %v", err)
	}

	err = db.CreateShift(&models.Shift{
		ID:          uuid.NewString(),
		StaffID:     mgrID,
		ClockInTime: time.Now().Add(-2 * time.Hour),
		Status:      models.ShiftStatusOpen,
	})
	if err != nil {
		t.Fatalf("CreateShift: %v", err)
	}

	// Record a WhatsApp Transfer transaction (id tx_ai_* settled inside RESTAURANT).
	err = db.RecordTransaction(&models.Transaction{
		ID:              "tx_ai_WA100",
		OrderID:         "WA100",
		WorkspaceID:     "RESTAURANT",
		Timestamp:       time.Now().UnixMilli(),
		Subtotal:        5000,
		Total:           5500,
		GrossAllocation: 5500,
		NetAmount:       5500,
		AmountPaid:      5500,
		PaymentMethod:   "WhatsApp Transfer",
		OrderType:       "DELIVERY",
		Table:           "Delivery: 14 Admiralty Way",
		Waiter:          "AI Assistant",
		ServerStaffID:   "ai_assistant",
		ServerRole:      "AI_ASSISTANT",
		Status:          "PAID",
	})
	if err != nil {
		t.Fatalf("RecordTransaction WA: %v", err)
	}

	// Physical floor cash manager must NOT be blocked from clocking out by WhatsApp transfers.
	if err := db.CanCashManagerClockOut(mgrID); err != nil {
		t.Fatalf("CanCashManagerClockOut with only WhatsApp Transfer = %v, want nil", err)
	}

	// Now record a physical POS Cash sale in RESTAURANT -> clock-out MUST require Z-report.
	err = db.RecordTransaction(&models.Transaction{
		ID:              "tx_pos_CASH1",
		OrderID:         "POS_C1",
		WorkspaceID:     "RESTAURANT",
		Timestamp:       time.Now().UnixMilli(),
		Subtotal:        2500,
		Total:           2500,
		GrossAllocation: 2500,
		NetAmount:       2500,
		AmountPaid:      2500,
		PaymentMethod:   "Cash",
		OrderType:       "DINE_IN",
		Table:           "Table 2",
		Waiter:          "Waiter 1",
		ServerStaffID:   "staff_1",
		ServerRole:      "WAITER",
		Status:          "PAID",
	})
	if err != nil {
		t.Fatalf("RecordTransaction POS Cash: %v", err)
	}

	if err := db.CanCashManagerClockOut(mgrID); err == nil || err.Error() != "Z_REPORT_REQUIRED" {
		t.Fatalf("CanCashManagerClockOut after POS Cash sale = %v, want Z_REPORT_REQUIRED", err)
	}

	// Saving a RESTAURANT Z-Report after the transaction timestamp must unblock clock-out.
	err = db.SaveZReport(&models.ZReport{
		ID:          uuid.NewString(),
		Type:        "Z_REPORT",
		Title:       "Restaurant Z-Report",
		OpenedAt:    time.Now().Add(-2 * time.Hour).UTC().Format(time.RFC3339),
		ClosedAt:    time.Now().Add(2 * time.Second).UTC().Format(time.RFC3339),
		WorkspaceID: "RESTAURANT",
		CashierID:   mgrID,
		CashierName: "Floor Cash Manager",
		ManagerID:   mgrID,
		ManagerName: "Floor Cash Manager",
	})
	if err != nil {
		t.Fatalf("SaveZReport: %v", err)
	}

	if err := db.CanCashManagerClockOut(mgrID); err != nil {
		t.Fatalf("CanCashManagerClockOut after Z-Report = %v, want nil", err)
	}
}

func TestWorkspaceBusinessLogoPersistenceAndClear(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "ws_logo.db"), "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	// Seed an initial save where RESTAURANT.business_logo is empty string (mirroring syncToBackendNow defaults)
	initial := map[string]interface{}{
		"RESTAURANT.business_logo": "",
		"settingsByWorkspace": map[string]interface{}{
			"RESTAURANT": map[string]interface{}{
				"businessName": "UJ Kitchen & Bar",
				"businessLogo": "",
			},
			"BAR_GRILL": map[string]interface{}{
				"businessName": "UJ Bar & Grill",
				"businessLogo": "",
			},
		},
	}
	if err := db.UpdateSettingsScoped("RESTAURANT", initial); err != nil {
		t.Fatalf("seed settings: %v", err)
	}

	// Simulate dropping a logo via workspace settingsByWorkspace update (even without top-level RESTAURANT.business_logo)
	const logoData = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
	dropPayload := map[string]interface{}{
		"settingsByWorkspace": map[string]interface{}{
			"RESTAURANT": map[string]interface{}{
				"businessName": "UJ Kitchen & Bar",
				"businessLogo": logoData,
			},
			"BAR_GRILL": map[string]interface{}{
				"businessName": "UJ Bar & Grill",
				"businessLogo": "",
			},
		},
	}
	if err := db.UpdateSettingsScoped("RESTAURANT", dropPayload); err != nil {
		t.Fatalf("drop logo update: %v", err)
	}

	resScoped, err := db.GetSettingsScoped("RESTAURANT")
	if err != nil {
		t.Fatalf("GetSettingsScoped(RESTAURANT): %v", err)
	}
	if got := resScoped["business_logo"]; got != logoData {
		t.Errorf("RESTAURANT business_logo = %v, want %v", got, logoData)
	}
	sw, _ := resScoped["settingsByWorkspace"].(map[string]interface{})
	restBlob, _ := sw["RESTAURANT"].(map[string]interface{})
	if got := restBlob["businessLogo"]; got != logoData {
		t.Errorf("settingsByWorkspace.RESTAURANT.businessLogo = %v, want %v", got, logoData)
	}
	// Ensure BAR_GRILL stayed empty
	barBlob, _ := sw["BAR_GRILL"].(map[string]interface{})
	if got := barBlob["businessLogo"]; got != "" {
		t.Errorf("BAR_GRILL businessLogo = %v, want empty string", got)
	}

	// Explicitly clearing logo must clear both camelCase and snake_case keys
	clearPayload := map[string]interface{}{
		"RESTAURANT.business_logo": "",
		"settingsByWorkspace": map[string]interface{}{
			"RESTAURANT": map[string]interface{}{
				"businessLogo": "",
			},
		},
	}
	if err := db.UpdateSettingsScoped("RESTAURANT", clearPayload); err != nil {
		t.Fatalf("clear logo update: %v", err)
	}
	resCleared, err := db.GetSettingsScoped("RESTAURANT")
	if err != nil {
		t.Fatalf("GetSettingsScoped(RESTAURANT) after clear: %v", err)
	}
	if got := resCleared["business_logo"]; got != "" {
		t.Errorf("cleared RESTAURANT business_logo = %v, want empty string", got)
	}
	swCleared, _ := resCleared["settingsByWorkspace"].(map[string]interface{})
	restCleared, _ := swCleared["RESTAURANT"].(map[string]interface{})
	if got := restCleared["businessLogo"]; got != "" {
		t.Errorf("cleared settingsByWorkspace.RESTAURANT.businessLogo = %v, want empty string", got)
	}
}


