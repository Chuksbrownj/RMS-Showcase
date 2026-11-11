package orders

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"

	"github.com/officialmsc/rms/internal/database"
)

// PaymentDetails is where a guest sends money, read from Settings.
//
// The assistant cannot take a payment and must not pretend to have. What it CAN
// do is tell the guest where to send it, and that is what these details are for:
// the guest transfers, then a member of staff confirms the money actually
// arrived. Without them the guest is told "a staff member will take your
// payment" and then has to wait at the table for someone to walk over — which
// defeats the point of ordering by WhatsApp.
type PaymentDetails struct {
	BankName      string
	AccountName   string
	AccountNumber string
}

// Configured reports whether there is anything worth showing a guest.
//
// Half-configured details are worse than none: quoting a bank with no account
// number sends the guest to a dead end. An account number is the minimum that
// makes the instruction actionable.
func (p PaymentDetails) Configured() bool {
	return strings.TrimSpace(p.AccountNumber) != ""
}

// Lines renders the details for the guest's message, or nothing at all when
// they are not configured.
//
// Everything is folded to ASCII for the same reason the rest of the
// confirmation is: this text crosses the agent and WhatsApp, and a mangled
// account number is a transfer to an account that does not exist.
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
//
// The settings are edited in one screen and stored in two shapes — flat keys
// ("BAR_GRILL.account_number") and the nested blob the frontend syncs
// (settingsByWorkspace.BAR_GRILL.bankDetails) — and staff have used both over
// the years. Reading only one means the details silently vanish for anyone whose
// workspace was set up the other way, so both are consulted, flat first.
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

	// Check flat workspace-prefixed keys (e.g. WHATSAPP.bank_name or whatsapp.bank_name)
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

	// Global fallback, so a business with one account for both sides still works.
	if !out.Configured() {
		global, gErr := db.GetSettingsScoped("")
		if gErr == nil {
			// If looking for WHATSAPP, also check flat whatsapp keys in global settings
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
//
// Numbers matter here: a staff member typing an account number into a field
// that saves it as JSON gives back a float64, and the default formatting turns
// 0123456789 into 1.23456789e+08. Quoting that to a guest sends money nowhere,
// so integral values are rendered as plain digits.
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
