package ai

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/gofiber/fiber/v2"
)

func TestClassifyPaymentScreenshot(t *testing.T) {
	cases := []struct {
		name           string
		ocrText        string
		expectedAmount float64
		wantReceipt    bool
	}{
		{
			name: "Real Ecobank/Moniepoint Receipt with Split WhatsApp Bill Header",
			ocrText: `UJ KITCHEN AND BAR - ORDER BILL
TOTAL AMOUNT TO PAY: ₦5,000.00
Pending!
NGN 5,000.00
BENEFICIARY ACCOUNT
TRANSACTION TYPE
SENDER NAME
Destination Bank MONIEPOINT MICROFINANCE BANK
Share Payment Advice`,
			expectedAmount: 5000,
			wantReceipt:    true,
		},
		{
			name:           "Real OPay Receipt Single Line",
			ocrText:        "Umar Sani 7013741376 Other-Local-Banks SUCCESS IBEMGBO OPAY NGN 2,500.00",
			expectedAmount: 2500,
			wantReceipt:    true,
		},
		{
			name:           "Minimalist Transfer Success Popup",
			ocrText:        "Transaction Successful! Amount: ₦4,200.00 Fee: ₦10.00 Reference: TX991234",
			expectedAmount: 4200,
			wantReceipt:    true,
		},
		{
			name:           "Live Broadcast Screen Recording Privacy Error",
			ocrText:        "10:50 To protect the privacy of the host, screen recording is not allowed in this live broadcast room",
			expectedAmount: 2100,
			wantReceipt:    false,
		},
		{
			name: "WhatsApp Chat Screenshot",
			ocrText: `You +234 812 126 6163
Welcome back, ...Roy!
Yh lemme see the menu 11:32 AM
I've just sent you our menu flyer
Type a message`,
			expectedAmount: 2100,
			wantReceipt:    false,
		},
		{
			name: "Customer Screenshots Our Own WhatsApp Bill Only",
			ocrText: `*UJ KITCHEN AND BAR - ORDER BILL*
Items Ordered:
• 1x Jollof Rice - ₦2,500
Subtotal: ₦2,500
Total Amount To Pay: ₦3,700
Bank: Moniepoint
Account Number: 1234567890`,
			expectedAmount: 3700,
			wantReceipt:    false,
		},
		{
			name:           "Blank Or Meme Photo With No Text",
			ocrText:        "",
			expectedAmount: 2100,
			wantReceipt:    false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ClassifyPaymentScreenshot(tc.ocrText, tc.expectedAmount)
			if got.IsBankReceipt != tc.wantReceipt {
				t.Fatalf("ClassifyPaymentScreenshot(%q) IsBankReceipt=%v, want %v (reason=%q)",
					tc.name, got.IsBankReceipt, tc.wantReceipt, got.Reason)
			}
		})
	}
}

func TestHandleIncomingMessage_RejectsNonBankScreenshotAndAcceptsBankReceipt(t *testing.T) {
	origWD, _ := os.Getwd()
	tmpDir := t.TempDir()
	_ = os.Chdir(tmpDir)
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	origOCR := extractReceiptTextFn
	t.Cleanup(func() { extractReceiptTextFn = origOCR })

	db := newAICancelTestDB(t)
	defer db.Close()

	phone := "21685591875726"
	orderID := "OC8HB1"
	_, err := db.RawDB().Exec(`
		INSERT INTO orders (order_id, workspace_id, order_type, table_label, status, subtotal, tax, total, created_at)
		VALUES (?, 'RESTAURANT', 'DELIVERY', 'WhatsApp: 21685591875726', 'STAGED', 2000, 100, 2100, datetime('now'))`,
		orderID)
	if err != nil {
		t.Fatalf("seed order: %v", err)
	}
	_, err = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, staged_order_id, order_stage, jid, real_phone)
		VALUES (?, '...Roy', 'AI_HANDLING', ?, 'AWAITING_PAYMENT', ?, '2348076179660')`,
		phone, orderID, phone+"@lid")
	if err != nil {
		t.Fatalf("seed conversation: %v", err)
	}

	h := NewAIHandler(db, nil)
	app := fiber.New()
	app.Post("/ai/incoming", h.HandleIncomingMessage)

	dummyImg := base64.StdEncoding.EncodeToString([]byte("fake-jpeg-bytes"))

	// 1. Wrong screenshot (TikTok/Live privacy screen): must NOT accept payment!
	extractReceiptTextFn = func(path string) (string, error) {
		return "10:50 To protect the privacy of the host, screen recording is not allowed in this live broadcast room", nil
	}
	payload, _ := json.Marshal(map[string]interface{}{
		"sessionId":   "default_restaurant_line",
		"from":        phone + "@lid",
		"phoneNumber": "2348076179660",
		"name":        "...Roy",
		"text":        "[Image]",
		"messageId":   "msg_bad_screenshot",
		"media": map[string]string{
			"mimetype": "image/jpeg",
			"base64":   dummyImg,
		},
	})
	req := httptest.NewRequest(http.MethodPost, "/ai/incoming", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("app.Test bad screenshot: %v", err)
	}
	var badResp map[string]interface{}
	rawBody, _ := io.ReadAll(resp.Body)
	_ = json.Unmarshal(rawBody, &badResp)
	if badResp["handling"] != "AI_HANDLING" {
		t.Fatalf("expected AI_HANDLING for non-bank screenshot, got %#v (body=%s)", badResp["handling"], rawBody)
	}
	aiCtx, _ := badResp["ai_context"].(string)
	if !strings.Contains(aiCtx, "NOT A BANK TRANSFER RECEIPT") || !strings.Contains(aiCtx, "screen recording is not allowed") {
		t.Fatalf("expected ai_context to warn AI with OCR text, got: %s", aiCtx)
	}
	var stage, state, receiptURL string
	_ = db.RawDB().QueryRow(`SELECT order_stage, handling_state, COALESCE(receipt_url, '') FROM ai_conversations WHERE phone = ?`, phone).Scan(&stage, &state, &receiptURL)
	if stage != "AWAITING_PAYMENT" || state != "AI_HANDLING" || receiptURL != "" {
		t.Fatalf("expected stage=AWAITING_PAYMENT, state=AI_HANDLING, receipt='' after rubbish screenshot; got stage=%q state=%q receipt=%q", stage, state, receiptURL)
	}

	// 2. Genuine bank transfer screenshot: accepts as PAYMENT_SUBMITTED + STAFF_HANDLING!
	extractReceiptTextFn = func(path string) (string, error) {
		return "Transaction Successful! NGN 2,100.00 Destination Bank MONIEPOINT MICROFINANCE BANK BENEFICIARY ACCOUNT 1234567890 Session ID: 0904052611", nil
	}
	payload2, _ := json.Marshal(map[string]interface{}{
		"sessionId":   "default_restaurant_line",
		"from":        phone + "@lid",
		"phoneNumber": "2348076179660",
		"name":        "...Roy",
		"text":        "[Image]",
		"messageId":   "msg_real_receipt",
		"media": map[string]string{
			"mimetype": "image/jpeg",
			"base64":   dummyImg,
		},
	})
	req2 := httptest.NewRequest(http.MethodPost, "/ai/incoming", bytes.NewReader(payload2))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := app.Test(req2, -1)
	if err != nil {
		t.Fatalf("app.Test valid receipt: %v", err)
	}
	var okResp map[string]interface{}
	rawBody2, _ := io.ReadAll(resp2.Body)
	_ = json.Unmarshal(rawBody2, &okResp)
	if okResp["handling"] != "STAFF_HANDLING" {
		t.Fatalf("expected STAFF_HANDLING for genuine receipt, got %#v", okResp["handling"])
	}
	_ = db.RawDB().QueryRow(`SELECT order_stage, handling_state, COALESCE(receipt_url, '') FROM ai_conversations WHERE phone = ?`, phone).Scan(&stage, &state, &receiptURL)
	if stage != "PAYMENT_SUBMITTED" || receiptURL == "" {
		t.Fatalf("expected PAYMENT_SUBMITTED + receipt_url set; got stage=%q state=%q receipt=%q", stage, state, receiptURL)
	}

	// 3. OCR engine failure fails open safely so payments aren't blocked.
	_, _ = db.RawDB().Exec(`UPDATE ai_conversations SET order_stage = 'AWAITING_PAYMENT', handling_state = 'AI_HANDLING', receipt_url = '' WHERE phone = ?`, phone)
	extractReceiptTextFn = func(path string) (string, error) {
		return "", fmt.Errorf("winrt ocr unavailable")
	}
	payload3, _ := json.Marshal(map[string]interface{}{
		"sessionId": "default_restaurant_line",
		"from":      phone + "@lid",
		"text":      "[Image]",
		"messageId": "msg_ocr_err",
		"media":     map[string]string{"mimetype": "image/jpeg", "base64": dummyImg},
	})
	req3 := httptest.NewRequest(http.MethodPost, "/ai/incoming", bytes.NewReader(payload3))
	req3.Header.Set("Content-Type", "application/json")
	resp3, _ := app.Test(req3, -1)
	var errResp map[string]interface{}
	rawBody3, _ := io.ReadAll(resp3.Body)
	_ = json.Unmarshal(rawBody3, &errResp)
	if errResp["handling"] != "STAFF_HANDLING" {
		t.Fatalf("expected fail-open STAFF_HANDLING when OCR unavailable, got %#v", errResp["handling"])
	}
}

func TestSendMessage_PreservesLidPrimaryAndValidFallback(t *testing.T) {
	origWD, _ := os.Getwd()
	_ = os.Chdir(t.TempDir())
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	db := newAICancelTestDB(t)
	defer db.Close()

	phone := "21685591875726"
	realPhone := "2348076179660"
	_, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, jid, real_phone)
		VALUES (?, '...Roy', 'AI_HANDLING', ?, ?)`,
		phone, phone+"@lid", realPhone)
	if err != nil {
		t.Fatalf("seed conversation: %v", err)
	}

	var captured map[string]interface{}
	mockBridge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &captured)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"messageId":"wa_out_1","msgKeyJson":"{\"remoteJid\":\"21685591875726@lid\",\"fromMe\":true,\"id\":\"wa_out_1\"}","deliveredTo":"21685591875726@lid"}`))
	}))
	defer mockBridge.Close()

	origBridge := bridgeBaseURL
	bridgeBaseURL = mockBridge.URL
	t.Cleanup(func() { bridgeBaseURL = origBridge })

	h := NewAIHandler(db, nil)
	app := fiber.New()
	app.Post("/ai/conversations/:phone/send", h.SendMessage)

	dummyImg := base64.StdEncoding.EncodeToString([]byte("test-img"))
	reqBody, _ := json.Marshal(map[string]interface{}{
		"text": "Here is your menu flyer!",
		"media": map[string]string{
			"mimetype": "image/jpeg",
			"base64":   dummyImg,
		},
	})
	// Request by real_phone to verify canonical resolution AND @lid primary preservation even with media
	req := httptest.NewRequest(http.MethodPost, "/ai/conversations/"+realPhone+"/send", bytes.NewReader(reqBody))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("SendMessage test error: %v", err)
	}
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 200 OK, got %d: %s", resp.StatusCode, b)
	}
	if captured["to"] != phone+"@lid" {
		t.Fatalf("expected primary to=%q (keeping @lid thread intact), got %#v", phone+"@lid", captured["to"])
	}
	if captured["fallbackTo"] != realPhone+"@s.whatsapp.net" {
		t.Fatalf("expected fallbackTo=%q, got %#v", realPhone+"@s.whatsapp.net", captured["fallbackTo"])
	}

	// Verify message stored under canonical conversation phone
	var storedText string
	if err := db.RawDB().QueryRow(`SELECT text FROM ai_messages WHERE phone = ? AND id = 'wa_out_1'`, phone).Scan(&storedText); err != nil {
		t.Fatalf("expected outgoing message stored under canonical phone %q: %v", phone, err)
	}

	// Corrupted real_phone matching lidBare must NEVER generate a fallbackTo
	if fb := buildVerifiedLidFallback("21685591875726@lid", "21685591875726"); fb != "" {
		t.Fatalf("expected empty fallback when real_phone matches lid bare digits, got %q", fb)
	}
}

func TestHandleIncomingMessage_GeneralScreenshotOCRContextAndStaffInvalidReceipt(t *testing.T) {
	origWD, _ := os.Getwd()
	_ = os.Chdir(t.TempDir())
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	origOCR := extractReceiptTextFn
	t.Cleanup(func() { extractReceiptTextFn = origOCR })

	db := newAICancelTestDB(t)
	defer db.Close()

	phone := "2348091112222"
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, jid)
		VALUES (?, 'Tolu', 'AI_HANDLING', ?)`, phone, phone+"@s.whatsapp.net")

	h := NewAIHandler(db, nil)
	app := fiber.New()
	app.Post("/ai/incoming", h.HandleIncomingMessage)

	dummyImg := base64.StdEncoding.EncodeToString([]byte("menu-dish-photo"))
	extractReceiptTextFn = func(path string) (string, error) {
		return "Pepper Soup Special ₦4,500", nil
	}
	payload, _ := json.Marshal(map[string]interface{}{
		"sessionId": "default_restaurant_line",
		"from":      phone + "@s.whatsapp.net",
		"name":      "Tolu",
		"text":      "[Image]",
		"messageId": "msg_general_ocr",
		"media":     map[string]string{"mimetype": "image/jpeg", "base64": dummyImg},
	})
	req := httptest.NewRequest(http.MethodPost, "/ai/incoming", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("app.Test general ocr: %v", err)
	}
	var bodyMap map[string]interface{}
	raw, _ := io.ReadAll(resp.Body)
	_ = json.Unmarshal(raw, &bodyMap)
	ctxStr, _ := bodyMap["ai_context"].(string)
	if !strings.Contains(ctxStr, "CUSTOMER IMAGE / SCREENSHOT TEXT (OCR)") || !strings.Contains(ctxStr, "Pepper Soup Special") {
		t.Fatalf("expected OCR text in ai_context for general image, got: %s", ctxStr)
	}
}

func TestAnalyzeRealWinRTReceiptSamplesIfPresent(t *testing.T) {
	samples := []struct {
		relPath     string
		wantReceipt bool
	}{
		{"../../bin/media/receipts/receipt_1794566509328_7b3d3290.jpg", false},
		{"../../bin/media/receipts/receipt_1794566070321_c0f1d5f6.jpg", false},
		{"../../bin/media/receipts/receipt_1794160598054_05787d29.jpg", true},
		{"../../bin/media/receipts/receipt_1794125512724_be016063.jpg", true},
	}
	tested := 0
	for _, s := range samples {
		if _, err := os.Stat(s.relPath); err != nil {
			continue
		}
		tested++
		res := AnalyzePaymentScreenshot(s.relPath, 5000)
		if res.OCRError != nil {
			t.Fatalf("WinRT OCR failed on %s: %v", s.relPath, res.OCRError)
		}
		if res.IsBankReceipt != s.wantReceipt {
			t.Fatalf("sample %s: IsBankReceipt=%v, want %v (reason=%q, text=%q)",
				s.relPath, res.IsBankReceipt, s.wantReceipt, res.Reason, res.OCRText)
		}
		t.Logf("Verified sample %s -> IsBankReceipt=%v (%s)", s.relPath, res.IsBankReceipt, res.Reason)
	}
	if tested == 0 {
		t.Skip("no sample receipt images present on disk")
	}
}

