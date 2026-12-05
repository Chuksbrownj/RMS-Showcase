package orders

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"

	"github.com/officialmsc/rms/internal/database"
)

// PaymentDetails is where a guest sends money, read from Settings.
type PaymentDetails struct {
	BankName      string
	AccountName   string
	AccountNumber string
}

// Configured reports whether there is anything worth showing a guest.
func (p PaymentDetails) Configured() bool {
	return strings.TrimSpace(p.AccountNumber) != ""
}

// Lines renders the details for the guest's message, or nothing at all when
func (p PaymentDetails) Lines() []string {
	if !p.Configured() {
		return nil
	}

	lines := []string{}
	if b := asciiFold(strings.TrimSpace(p.BankName)); b != "" {
		lines = append(lines, "Bank: "+b)
	}
	if a := asciiFold(strings.TrimSpace(p.AccountName)); a != "" {
		lines = append(lines, "Account name: "+a)
	}
	lines = append(lines, "Account number: "+asciiFold(strings.TrimSpace(p.AccountNumber)))
	return lines
}

// paymentDetailsForWorkspace reads a workspace's payment details.
func PaymentDetailsForWorkspace(db database.DB, workspaceID string) PaymentDetails {
	return paymentDetailsForWorkspace(db, workspaceID)
}

func paymentDetailsForWorkspace(db database.DB, workspaceID string) PaymentDetails {
	var out PaymentDetails
	if db == nil || strings.TrimSpace(workspaceID) == "" {
		return out
	}

	wsClean := strings.ToUpper(strings.TrimSpace(workspaceID))
	settings, err := db.GetSettingsScoped(workspaceID)
	if err != nil {
		return out
	}

	pick := func(v interface{}) string { return strings.TrimSpace(asString(v)) }

	out.BankName = pick(settings["bank_name"])
	out.AccountName = pick(settings["account_name"])
	out.AccountNumber = pick(settings["account_number"])

	if !out.Configured() {
		for _, prefix := range []string{wsClean + ".", strings.ToLower(wsClean) + ".", wsClean + "_", strings.ToLower(wsClean) + "_"} {
			if b := pick(settings[prefix+"bank_name"]); b != "" && out.BankName == "" {
				out.BankName = b
			}
			if a := pick(settings[prefix+"account_name"]); a != "" && out.AccountName == "" {
				out.AccountName = a
			}
			if num := pick(settings[prefix+"account_number"]); num != "" && out.AccountNumber == "" {
				out.AccountNumber = num
			}
		}
	}

	// Nested blob, used when the flat keys are absent.
	if blob, ok := settings["settingsByWorkspace"].(map[string]interface{}); ok {
		// Try exact key, uppercase, or lowercase
		for _, key := range []string{workspaceID, wsClean, strings.ToLower(wsClean)} {
			if wsBlob, ok := blob[key].(map[string]interface{}); ok {
				if details, ok := wsBlob["bankDetails"].(map[string]interface{}); ok {
					if out.BankName == "" {
						out.BankName = asString(details["bankName"])
					}
					if out.AccountName == "" {
						out.AccountName = asString(details["accountName"])
					}
					if out.AccountNumber == "" {
						out.AccountNumber = asString(details["accountNumber"])
					}
				}
				if out.BankName == "" {
					out.BankName = asString(wsBlob["bank_name"])
				}
				if out.AccountName == "" {
					out.AccountName = asString(wsBlob["account_name"])
				}
				if out.AccountNumber == "" {
					out.AccountNumber = asString(wsBlob["account_number"])
				}
				if out.Configured() {
					break
				}
			}
		}
	}

	if !out.Configured() {
		global, gErr := db.GetSettingsScoped("")
		if gErr == nil {
			if wsClean == "WHATSAPP" {
				for _, prefix := range []string{"whatsapp.", "WHATSAPP.", "whatsapp_", "WHATSAPP_"} {
					if b := pick(global[prefix+"bank_name"]); b != "" && out.BankName == "" {
						out.BankName = b
					}
					if a := pick(global[prefix+"account_name"]); a != "" && out.AccountName == "" {
						out.AccountName = a
					}
					if num := pick(global[prefix+"account_number"]); num != "" && out.AccountNumber == "" {
						out.AccountNumber = num
					}
				}
				// Also check settingsByWorkspace in global settings
				if gBlob, ok := global["settingsByWorkspace"].(map[string]interface{}); ok {
					for _, key := range []string{"WHATSAPP", "whatsapp"} {
						if wsBlob, ok := gBlob[key].(map[string]interface{}); ok {
							if details, ok := wsBlob["bankDetails"].(map[string]interface{}); ok {
								if out.BankName == "" {
									out.BankName = asString(details["bankName"])
								}
								if out.AccountName == "" {
									out.AccountName = asString(details["accountName"])
								}
								if out.AccountNumber == "" {
									out.AccountNumber = asString(details["accountNumber"])
								}
							}
						}
					}
				}
			}

			if out.BankName == "" {
				out.BankName = asString(global["bank_name"])
			}
			if out.AccountName == "" {
				out.AccountName = asString(global["account_name"])
			}
			if out.AccountNumber == "" {
				out.AccountNumber = asString(global["account_number"])
			}
		}
	}

	out.BankName = strings.TrimSpace(out.BankName)
	out.AccountName = strings.TrimSpace(out.AccountName)
	out.AccountNumber = strings.TrimSpace(out.AccountNumber)
	return out
}

// asString reads a settings value that may have arrived as JSON.
func asString(v interface{}) string {
	switch t := v.(type) {
	case string:
		return t
	case float64:
		if t == math.Trunc(t) && math.Abs(t) < 1e15 {
			return strconv.FormatInt(int64(t), 10)
		}
		return strconv.FormatFloat(t, 'f', -1, 64)
	case json.Number:
		return t.String()
	case bool:
		return strconv.FormatBool(t)
	}
	return ""
}
