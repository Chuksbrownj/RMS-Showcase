package currency

import (
	"fmt"
	"strings"

	"github.com/officialmsc/rms/internal/database"
)

// CurrencyInfo is what the AI assistant needs in order to quote prices to a
// customer. Without it the agent has no way to know whether "2500" means
// naira, dollars or pounds, and defaults to dollars.
type CurrencyInfo struct {
	Code   string `json:"currency_code"`
	Symbol string `json:"currency_symbol"`
}

// Normalise the many shapes this value has taken across settings migrations.
func cleanCurrencyToken(v interface{}) string {
	s, ok := v.(string)
	if !ok {
		return ""
	}
	s = strings.TrimSpace(s)
	// Strip a JSON-quoted wrapper if the raw value was persisted as a string
	// literal inside another string (e.g. `"\"NGN\""`).
	s = strings.Trim(s, `"`)
	return strings.TrimSpace(s)
}

// ResolveCurrency reads the application's configured currency from settings.
// It deliberately tolerates every key spelling that has shipped over time
// (`currency_symbol`, `currency_code`, and the older nested
// `general.currencySymbol` / `global.currencySymbol` forms) so that a menu can
// never silently fall back to dollars just because settings were written by an
// older build.
//
// Defaults to NNG/₦ because every menu price in this product is stored in
// kobo and has always been quoted to customers in naira.
func ResolveCurrency(db database.DB, scopeWorkspace string) CurrencyInfo {
	info := CurrencyInfo{Code: "NGN", Symbol: "₦"}

	// Never let a missing store take an order response down over a price label.
	if db == nil {
		return info
	}

	settings, err := db.GetSettingsScoped(scopeWorkspace)
	if err != nil || settings == nil {
		return info
	}

	symbolKeys := []string{"currency_symbol", "currencySymbol", "general.currencySymbol", "global.currencySymbol"}
	codeKeys := []string{"currency_code", "currencyCode", "general.currencyCode", "global.currencyCode"}

	for _, k := range symbolKeys {
		if tok := cleanCurrencyToken(settings[k]); tok != "" {
			info.Symbol = tok
			break
		}
	}
	for _, k := range codeKeys {
		if tok := cleanCurrencyToken(settings[k]); tok != "" {
			info.Code = tok
			break
		}
	}

	// Some installs store the ISO code in the symbol slot (and vice-versa).
	// Detect that and pick the glyph, because the agent needs a glyph to
	// render in a WhatsApp message.
	if isISOCode(info.Symbol) && !isISOCode(info.Code) {
		info.Code = info.Symbol
		info.Symbol = symbolForCode(info.Code)
	}
	if isISOCode(info.Code) && !isISOCode(info.Symbol) {
		info.Symbol = symbolForCode(info.Code)
	}
	if info.Symbol == "" {
		info.Symbol = symbolForCode(info.Code)
	}
	if info.Code == "" {
		info.Code = codeForSymbol(info.Symbol)
	}
	return info
}

func isISOCode(s string) bool {
	if len(s) != 3 {
		return false
	}
	for _, r := range s {
		if r < 'A' || r > 'Z' {
			return false
		}
	}
	return true
}

var symbolByCode = map[string]string{
	"NGN": "₦", "USD": "$", "EUR": "€", "GBP": "£", "GHS": "₵",
	"ZAR": "R", "KES": "KSh", "CAD": "C$", "AUD": "A$", "INR": "₹",
	"JPY": "¥", "CNY": "¥", "BRL": "R$", "NPR": "₨", "PKR": "₨",
}

func symbolForCode(code string) string {
	if s, ok := symbolByCode[strings.ToUpper(code)]; ok {
		return s
	}
	return strings.ToUpper(code) + " "
}

func codeForSymbol(sym string) string {
	for code, s := range symbolByCode {
		if s == sym {
			return code
		}
	}
	return "NGN"
}

// FormatPrice renders a major-unit amount with the currency glyph attached,
// e.g. "₦2,500.00". The agent quotes this verbatim, so the symbol must be
// present — otherwise the model reaches for "$" out of habit.
func (c CurrencyInfo) FormatPrice(major float64) string {
	return fmt.Sprintf("%s%.2f", c.Symbol, major)
}

// FormatPricePlain renders the amount with the currency CODE and no glyph:
// "NGN 2500.00".
//
// This is what the WhatsApp assistant is quoted. A glyph is unreliable over
// WhatsApp — it depends on the model reproducing a multi-byte character, and
// when it does guess instead it invents the wrong one (this menu was being
// quoted back to customers as ₹, Indian rupees). "NGN 2500.00" is plain ASCII
// that the model can copy verbatim, and it comes from the app's own settings
// rather than being invented.
func (c CurrencyInfo) FormatPricePlain(major float64) string {
	return fmt.Sprintf("%s %.2f", strings.ToUpper(c.Code), major)
}
