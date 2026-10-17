package orders

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

// The bank transfer details are entered in Settings > General > Bank Transfer
// Details and they change: a new account, a new bank, a closed account. The
// guest must be quoted whatever is configured NOW, so the read happens when the
// confirmation is built and nothing is cached or compiled in.

func newPaymentTestDB(t *testing.T) database.DB {
	t.Helper()
	payDBCounter++
	dsn := fmt.Sprintf("file:aipay_%d_%s?mode=memory&cache=shared", payDBCounter, t.Name())
	opened, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	return opened
}

var payDBCounter int

// writeBankDetails stores details the way the Settings screen does: inside the
// workspace's settings blob, under bankDetails.
func writeBankDetails(t *testing.T, db database.DB, ws, bank, name, number string) {
	t.Helper()

	blob := fmt.Sprintf(
		`{"%s":{"businessName":"UJ Kitchen & Bar","bankDetails":{"bankName":%q,"accountName":%q,"accountNumber":%q}}}`,
		ws, bank, name, number)

	if _, err := db.RawDB().Exec(
		`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
		ws+".settingsByWorkspace", blob); err != nil {
		t.Fatalf("write bank details: %v", err)
	}
}

func TestBankDetailsAreReadFromSettings(t *testing.T) {
	db := newPaymentTestDB(t)
	writeBankDetails(t, db, "BAR_GRILL", "First Bank PLC", "UJ Kitchen and Bar Ltd", "0123456789")

	p := paymentDetailsForWorkspace(db, string(models.WorkspaceBarGrill))

	if !p.Configured() {
		t.Fatal("details configured in Settings must be found")
	}
	if p.BankName != "First Bank PLC" || p.AccountName != "UJ Kitchen and Bar Ltd" || p.AccountNumber != "0123456789" {
		t.Errorf("got %+v", p)
	}
}

// The point of the whole exercise: change the account, and the next order must
// quote the new one. A cached read would keep sending money to the old account.
func TestChangingTheAccountIsPickedUpImmediately(t *testing.T) {
	db := newPaymentTestDB(t)
	h := &Handler{db: db}

	writeBankDetails(t, db, "BAR_GRILL", "First Bank PLC", "UJ Kitchen and Bar Ltd", "0123456789")
	first := paymentDetailsForWorkspace(db, string(models.WorkspaceBarGrill))
	if first.AccountNumber != "0123456789" {
		t.Fatalf("setup failed, got %q", first.AccountNumber)
	}

	// The business moves the account.
	writeBankDetails(t, db, "BAR_GRILL", "Zenith Bank", "UJ Kitchen and Bar Ltd", "9988776655")

	second := paymentDetailsForWorkspace(h.db, string(models.WorkspaceBarGrill))
	if second.AccountNumber != "9988776655" {
		t.Errorf("after a change the guest must be given the NEW number, got %q", second.AccountNumber)
	}
	if second.BankName != "Zenith Bank" {
		t.Errorf("the bank name must change too, got %q", second.BankName)
	}
}

// The two sides of the house can pay into different accounts, and the order
// decides which one the guest is told about.
func TestWorkspacesUseTheirOwnAccount(t *testing.T) {
	db := newPaymentTestDB(t)

	if _, err := db.RawDB().Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
		"RESTAURANT.settingsByWorkspace",
		`{"RESTAURANT":{"bankDetails":{"bankName":"Restaurant Bank","accountName":"UJ Restaurant","accountNumber":"1111111111"}}}`); err != nil {
		t.Fatalf("write restaurant details: %v", err)
	}
	if _, err := db.RawDB().Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
		"BAR_GRILL.settingsByWorkspace",
		`{"BAR_GRILL":{"bankDetails":{"bankName":"Bar Bank","accountName":"UJ Bar","accountNumber":"2222222222"}}}`); err != nil {
		t.Fatalf("write bar details: %v", err)
	}

	restaurant := paymentDetailsForWorkspace(db, string(models.WorkspaceRestaurant))
	bar := paymentDetailsForWorkspace(db, string(models.WorkspaceBarGrill))

	if restaurant.AccountNumber != "1111111111" {
		t.Errorf("restaurant order should quote the restaurant account, got %q", restaurant.AccountNumber)
	}
	if bar.AccountNumber != "2222222222" {
		t.Errorf("bar order should quote the bar account, got %q", bar.AccountNumber)
	}
}

// Nothing configured must mean nothing said. Telling a guest to transfer to an
// account that does not exist is worse than saying nothing.
func TestNoDetailsMeansNoPaymentBlock(t *testing.T) {
	db := newPaymentTestDB(t)

	p := paymentDetailsForWorkspace(db, string(models.WorkspaceBarGrill))
	if p.Configured() {
		t.Errorf("with nothing in Settings nothing should be offered, got %+v", p)
	}
	if lines := p.Lines(); len(lines) != 0 {
		t.Errorf("an unconfigured business must produce no lines, got %v", lines)
	}
}

// A bank name but no account number is a dead end: the guest cannot transfer.
func TestAccountNumberIsRequired(t *testing.T) {
	db := newPaymentTestDB(t)
	if _, err := db.RawDB().Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
		"RESTAURANT.settingsByWorkspace",
		`{"RESTAURANT":{"bankDetails":{"bankName":"First Bank","accountName":"UJ","accountNumber":"  "}}}`); err != nil {
		t.Fatalf("write: %v", err)
	}

	p := paymentDetailsForWorkspace(db, string(models.WorkspaceRestaurant))
	if p.Configured() {
		t.Errorf("a blank account number must not count as configured, got %+v", p)
	}
}

// The payment block goes before the closing, and carries the order number as the
// reference — a transfer that cannot be matched to a bill is lost money.
func TestConfirmationQuotesTheAccountWithTheOrderNumber(t *testing.T) {
	order := &models.MasterOrder{
		OrderID: "YOEZJM", WorkspaceID: models.WorkspaceBarGrill,
		TableLabel: "Table 02", Total: 26.40,
	}
	payment := PaymentDetails{BankName: "First Bank PLC", AccountName: "UJ Kitchen & Bar", AccountNumber: "0123456789"}

	msg := buildAIOrderConfirmation(order, testMoney(), venuesForOrder(order), payment)

	for _, want := range []string{
		"Paying by transfer?",
		"Bank: First Bank PLC",
		"Account name: UJ Kitchen & Bar",
		"Account number: 0123456789",
		"quote order number YOEZJM as the reference",
		"confirm it has arrived",
	} {
		if !strings.Contains(msg, want) {
			t.Errorf("the guest must be told %q\n--- message ---\n%s", want, msg)
		}
	}

	// The details must come before the closing question, not after it.
	if strings.Index(msg, "Account number:") > strings.Index(msg, "Is there anything else") {
		t.Error("the payment details must appear before the closing invitation")
	}
}

// And with nothing configured the message must be unchanged.
func TestConfirmationOmitsBlockWhenUnconfigured(t *testing.T) {
	order := &models.MasterOrder{OrderID: "YOEZJM", WorkspaceID: models.WorkspaceBarGrill, Total: 26.40}

	msg := buildAIOrderConfirmation(order, testMoney(), venuesForOrder(order), PaymentDetails{})

	if strings.Contains(msg, "Paying by transfer") || strings.Contains(msg, "Account number") {
		t.Errorf("an unconfigured business must not be quoted account details, got:\n%s", msg)
	}
	if !strings.Contains(msg, "member of our on-site staff will bring it over and take your payment") {
		t.Errorf("paying at the table must still be offered, got:\n%s", msg)
	}
}

// Account details travel to the guest's phone, so they face the same mangling
// as the rest of the message.
func TestPaymentDetailsArePlainASCII(t *testing.T) {
	order := &models.MasterOrder{OrderID: "YOEZJM", WorkspaceID: models.WorkspaceBarGrill, Total: 26.40}
	payment := PaymentDetails{
		BankName:      "Fidelity Bank — “Trade”",
		AccountName:   "UJ Kitchen & Bar 🍽",
		AccountNumber: "0123456789",
	}

	msg := buildAIOrderConfirmation(order, testMoney(), venuesForOrder(order), payment)

	for _, r := range msg {
		if r <= 0x7F || r == '₦' {
			continue
		}
		t.Errorf("found %q (U+%04X) in the payment block — a mangled account number sends money nowhere", r, r)
		break
	}
	if !strings.Contains(msg, "Account number: 0123456789") {
		t.Errorf("the account number itself must survive intact, got:\n%s", msg)
	}
}

// An account number saved as a JSON number must not render as 1.23456789e+08.
func TestAccountNumberSurvivesJSONNumbers(t *testing.T) {
	db := newPaymentTestDB(t)
	if _, err := db.RawDB().Exec(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
		"RESTAURANT.settingsByWorkspace",
		`{"RESTAURANT":{"bankDetails":{"bankName":"B","accountName":"A","accountNumber":1234567890}}}`); err != nil {
		t.Fatalf("write: %v", err)
	}

	p := paymentDetailsForWorkspace(db, string(models.WorkspaceRestaurant))
	if strings.ContainsAny(p.AccountNumber, "eE.") {
		t.Errorf("an account number must never render in exponent notation, got %q", p.AccountNumber)
	}
	if p.AccountNumber != "1234567890" {
		t.Errorf("got %q, want 1234567890", p.AccountNumber)
	}
}

var _ = time.Now
