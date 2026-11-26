package ai

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// ScreenshotAnalysis captures OCR text and whether an uploaded customer image
// looks like a legitimate bank/fintech payment transfer screenshot.
type ScreenshotAnalysis struct {
	OCRText               string `json:"ocr_text,omitempty"`
	OCRAvailable          bool   `json:"ocr_available"`
	OCRError              error  `json:"-"`
	IsBankReceipt         bool   `json:"is_bank_receipt"`
	Reason                string `json:"reason"`
	DetectedAmount        string `json:"detected_amount,omitempty"`
	DetectedBank          string `json:"detected_bank,omitempty"`
	DetectedStatus        string `json:"detected_status,omitempty"`
	DetectedReference     string `json:"detected_reference,omitempty"`
	AmountMatchesExpected *bool  `json:"amount_matches_expected,omitempty"`
}

// extractReceiptTextFn is swappable in tests so receipt classification and
// HandleIncomingMessage flows can be exercised deterministically without OS OCR.
var extractReceiptTextFn = extractReceiptTextOS

var (
	nairaAmountRe   = regexp.MustCompile(`(?i)(?:₦\s*|ngn\s*|\bn)([1-9][0-9,]*(?:\.[0-9]{1,2})?)`)
	decimalAmountRe = regexp.MustCompile(`\b([1-9][0-9]{0,2}(?:,[0-9]{3})+(?:\.[0-9]{2})?)\b`)
	nubanAccountRe  = regexp.MustCompile(`\b\d{10}\b`)
	refPatternRe    = regexp.MustCompile(`(?i)(?:session\s*id|ref(?:erence)?(?:\s*(?:id|no|number))?|transaction\s*(?:id|ref(?:erence)?))\s*[:#-]?\s*([a-z0-9-]{6,40})`)
)

// ResolveLocalMediaPath maps a saved `/media/...` URL or relative path to disk.
func ResolveLocalMediaPath(mediaURL string) string {
	trimmed := strings.TrimSpace(mediaURL)
	if trimmed == "" {
		return ""
	}
	trimmed = strings.SplitN(trimmed, "?", 2)[0]
	if strings.HasPrefix(trimmed, "/media/") {
		rel := strings.TrimPrefix(trimmed, "/")
		return filepath.FromSlash(rel)
	}
	return filepath.FromSlash(trimmed)
}

// AnalyzePaymentScreenshot runs local OCR on a stored image URL/path and
// evaluates whether it looks like a bank transfer receipt screenshot.
func AnalyzePaymentScreenshot(mediaURL string, expectedAmount float64) ScreenshotAnalysis {
	diskPath := ResolveLocalMediaPath(mediaURL)
	if diskPath == "" {
		return ScreenshotAnalysis{
			OCRAvailable: false,
			OCRError:     fmt.Errorf("empty media path"),
			Reason:       "No image file path to inspect",
		}
	}
	if _, err := os.Stat(diskPath); err != nil {
		return ScreenshotAnalysis{
			OCRAvailable: false,
			OCRError:     err,
			Reason:       fmt.Sprintf("Image file missing: %v", err),
		}
	}
	txt, err := extractReceiptTextFn(diskPath)
	if err != nil {
		return ScreenshotAnalysis{
			OCRAvailable: false,
			OCRError:     err,
			Reason:       fmt.Sprintf("OCR engine unavailable: %v", err),
		}
	}
	res := ClassifyPaymentScreenshot(txt, expectedAmount)
	res.OCRAvailable = true
	return res
}

// stripUJChatBoilerplate removes lines belonging to UJ Kitchen's own WhatsApp
// chat or bill bubble so screenshotting our WhatsApp bill/chat alone never
// impersonates a bank transfer receipt, while split-screen bank receipts keep
// their real banking transfer lines intact.
func stripUJChatBoilerplate(raw string) string {
	norm := strings.ReplaceAll(raw, "\r\n", "\n")
	lines := strings.Split(norm, "\n")
	lineBoilerplate := []string{
		"uj kitchen",
		"order bill",
		"total amount to pay",
		"*total:",
		"total:",
		"*pay:*",
		"pay:",
		"items ordered",
		"payment details",
		"send your payment screenshot",
		"send a screenshot of your payment",
		"reply with your receipt screenshot",
		"please send receipt after transfer",
		"no cash on delivery",
		"full payment required before prep",
		".................................",
		"how would you like to be served",
		"reply \"full menu\"",
		"reply *\"full menu\"",
		"just sent you our menu flyer",
		"welcome back,",
		"good to see you again",
		"please hold on a bit while our team confirms",
		"we have received your payment screenshot",
	}
	kept := make([]string, 0, len(lines))
	for _, ln := range lines {
		low := strings.ToLower(strings.TrimSpace(ln))
		if low == "" {
			continue
		}
		skip := false
		for _, p := range lineBoilerplate {
			if strings.Contains(low, p) {
				skip = true
				break
			}
		}
		if !skip {
			kept = append(kept, ln)
		}
	}
	cleaned := strings.Join(kept, "\n")
	for _, p := range lineBoilerplate {
		re := regexp.MustCompile(`(?i)` + regexp.QuoteMeta(p))
		cleaned = re.ReplaceAllString(cleaned, " ")
	}
	return strings.TrimSpace(cleaned)
}

// ClassifyPaymentScreenshot classifies extracted OCR text as a real bank/fintech
// transfer screenshot vs a wrong/unrelated/rubbish screenshot.
func ClassifyPaymentScreenshot(ocrText string, expectedAmount float64) ScreenshotAnalysis {
	trimmedRaw := strings.Join(strings.Fields(strings.TrimSpace(ocrText)), " ")
	analysis := ScreenshotAnalysis{
		OCRText:      strings.TrimSpace(ocrText),
		OCRAvailable: true,
	}
	if len(trimmedRaw) < 4 {
		analysis.IsBankReceipt = false
		analysis.Reason = "No readable bank transaction text found in the image"
		return analysis
	}

	cleaned := stripUJChatBoilerplate(ocrText)
	low := strings.ToLower(strings.Join(strings.Fields(cleaned), " "))
	if len(low) < 4 {
		analysis.IsBankReceipt = false
		analysis.Reason = "Image only shows WhatsApp chat/bill text without a bank transfer receipt"
		return analysis
	}

	strongPhrases := []string{
		"transaction receipt", "transfer receipt", "payment receipt", "electronic receipt",
		"payment advice", "share payment advice", "share receipt", "transaction summary",
		"transfer summary", "transaction details", "transfer details",
		"beneficiary account", "beneficiary name", "beneficiary bank", "beneficiary",
		"recipient account", "recipient name", "sender name", "sender account",
		"originator", "destination bank", "receiving bank", "recipient bank",
		"transaction type", "transaction reference", "transaction ref", "transaction id",
		"session id", "nip session", "reference number", "ref no",
		"value date", "transaction date", "transaction status",
		"transfer successful", "payment successful", "transaction successful",
		"transfer complete", "transfer completed", "transferred to",
		"debit alert", "interbank", "other-local-banks", "local banks",
		"microfinance bank", "account credited", "narration",
	}
	bankNames := []string{
		"opay", "palmpay", "moniepoint", "kuda", "gtbank", "guaranty trust",
		"access bank", "accesscorp", "zenith bank", "zenith", "first bank", "firstbank",
		"united bank for africa", "uba", "ecobank", "fidelity bank", "fcmb",
		"wema bank", "alat", "sterling bank", "stanbic", "polaris bank",
		"union bank", "keystone", "providus", "jaiz", "tajbank", "lotus bank",
		"paystack", "flutterwave", "nomba", "carbon", "fairmoney", "paga", "rubies", "vbank",
	}
	statusWords := []string{
		"successful", "success", "completed", "approved", "settled", "debited", "pending!",
	}
	transferVerbs := []string{
		"transfer", "transaction", "payment", "receipt", "amount", "fee", "charges", "account", "bank",
	}
	nonReceiptHints := []string{
		"screen recording", "privacy of the host", "live broadcast",
		"type a message", "message yourself", "missed voice call", "missed video call",
		"full menu", "lemme see the menu", "what would you like to order",
	}

	countMatches := func(phrases []string) (int, string) {
		count := 0
		first := ""
		for _, p := range phrases {
			if strings.Contains(low, p) {
				count++
				if first == "" {
					first = p
				}
			}
		}
		return count, first
	}

	strongCount, firstStrong := countMatches(strongPhrases)
	bankCount, firstBank := countMatches(bankNames)
	statusCount, firstStatus := countMatches(statusWords)
	verbCount, _ := countMatches(transferVerbs)
	nonReceiptCount, firstNonReceipt := countMatches(nonReceiptHints)

	hasNuban := nubanAccountRe.MatchString(cleaned)
	var detectedRef string
	if m := refPatternRe.FindStringSubmatch(cleaned); len(m) >= 2 {
		detectedRef = strings.TrimSpace(m[1])
		if strongCount == 0 {
			strongCount = 1
			firstStrong = "reference"
		}
	}

	// Extract numeric amounts in cleaned text
	var parsedAmounts []float64
	var formattedAmount string
	for _, m := range nairaAmountRe.FindAllStringSubmatch(cleaned, -1) {
		if len(m) >= 2 {
			valStr := strings.ReplaceAll(m[1], ",", "")
			if v, err := strconv.ParseFloat(valStr, 64); err == nil && v > 0 {
				parsedAmounts = append(parsedAmounts, v)
				if formattedAmount == "" {
					formattedAmount = "₦" + formatNaira(v)
				}
			}
		}
	}
	if formattedAmount == "" {
		for _, m := range decimalAmountRe.FindAllStringSubmatch(cleaned, -1) {
			if len(m) >= 2 {
				valStr := strings.ReplaceAll(m[1], ",", "")
				if v, err := strconv.ParseFloat(valStr, 64); err == nil && v >= 50 {
					parsedAmounts = append(parsedAmounts, v)
					if formattedAmount == "" {
						formattedAmount = "₦" + formatNaira(v)
					}
				}
			}
		}
	}

	analysis.DetectedAmount = formattedAmount
	analysis.DetectedBank = strings.ToUpper(firstBank)
	analysis.DetectedStatus = strings.ToUpper(strings.TrimSuffix(firstStatus, "!"))
	analysis.DetectedReference = detectedRef

	if expectedAmount > 0 && len(parsedAmounts) > 0 {
		matched := false
		for _, amt := range parsedAmounts {
			diff := math.Abs(amt - expectedAmount)
			if diff <= math.Max(50.0, expectedAmount*0.03) {
				matched = true
				formattedAmount = "₦" + formatNaira(amt)
				analysis.DetectedAmount = formattedAmount
				break
			}
		}
		analysis.AmountMatchesExpected = &matched
	}

	hasAmount := formattedAmount != ""
	isReceipt := strongCount >= 2 ||
		(strongCount >= 1 && (bankCount >= 1 || statusCount >= 1 || hasAmount || hasNuban)) ||
		(bankCount >= 1 && statusCount >= 1 && (hasAmount || hasNuban)) ||
		(hasAmount && statusCount >= 1 && verbCount >= 2)

	if isReceipt {
		analysis.IsBankReceipt = true
		parts := []string{"Bank transfer receipt detected"}
		if analysis.DetectedBank != "" {
			parts = append(parts, "bank="+analysis.DetectedBank)
		}
		if analysis.DetectedAmount != "" {
			parts = append(parts, "amount="+analysis.DetectedAmount)
		}
		if analysis.DetectedStatus != "" {
			parts = append(parts, "status="+analysis.DetectedStatus)
		}
		if firstStrong != "" && analysis.DetectedBank == "" {
			parts = append(parts, "signal="+firstStrong)
		}
		analysis.Reason = strings.Join(parts, ", ")
		return analysis
	}

	analysis.IsBankReceipt = false
	if nonReceiptCount > 0 {
		analysis.Reason = fmt.Sprintf("Screenshot appears to be non-receipt content (%s)", firstNonReceipt)
	} else {
		analysis.Reason = "Screenshot does not show recognizable bank transfer receipt details"
	}
	return analysis
}
