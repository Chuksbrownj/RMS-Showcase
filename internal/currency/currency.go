package currency

import (
	"fmt"
	"strings"

	"github.com/officialmsc/rms/internal/database"
)

// CurrencyInfo is what the AI assistant needs in order to quote prices to a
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
	s = strings.Trim(s, `"`)
	return strings.TrimSpace(s)
}

// ResolveCurrency reads the application's configured currency from settings.
func ResolveCurrency(db database.DB, scopeWorkspace string) CurrencyInfo {
	info := CurrencyInfo{Code: "NGN", Symbol: "₦"}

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
func (c CurrencyInfo) FormatPrice(major float64) string {
	return fmt.Sprintf("%s%.2f", c.Symbol, major)
}

// FormatPricePlain renders the amount with the currency CODE and no glyph:
func (c CurrencyInfo) FormatPricePlain(major float64) string {
	return fmt.Sprintf("%s %.2f", strings.ToUpper(c.Code), major)
}
