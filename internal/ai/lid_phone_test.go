package ai

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/models"
)

func TestLIDPhoneSanitization_RoyScenario(t *testing.T) {
	db := newTestMemoryDB(t)
	defer db.Close()

	const lidPhone = "21685591875726"
	const realPhone = "2348076179660"

	// 1. Seed Roy's @lid conversation with known real_phone, plus staged order #TM841P storing the raw LID.
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations
			(phone, real_phone, jid, customer_name, handling_state, staged_order_id, order_stage, updated_at, last_message_at)
		VALUES (?, ?, ?, '...Roy', 'AI_HANDLING', 'TM841P', 'AWAITING_CHARGES', unixepoch(), unixepoch())`,
		lidPhone, realPhone, lidPhone+"@lid",
	); err != nil {
		t.Fatalf("seed conversation: %v", err)
	}

	rawLabel := "Delivery: ...Roy (21685591875726) - No 2 Alaafia Street, off Sabo Bus Stop, Ipaja Ayobo, Lagos, Landmark: Sabo Bus Stop"
	items := []models.OrderItem{{ItemID: "beans", Name: "Beans", Quantity: 2, UnitPrice: 1400}}
	// Past fulfilled order feeding customer profile memory with a leaked LID:
	if err := db.PersistOrder(&models.MasterOrder{
		OrderID:     "X10IX6",
		OrderType:   "DELIVERY",
		WorkspaceID: models.WorkspaceRestaurant,
		TableLabel:  "Delivery: ...Roy (21685591875726) - 5 Halogen Street, off So Easy, Ipaja Ayobo, Lagos, Landmark: So Easy",
		ServerNotes: "Delivery Address: ...Roy (21685591875726) - 5 Halogen Street, off So Easy, Ipaja Ayobo, Lagos, Landmark: So Easy",
		Items:       items,
		Subtotal:    2800,
		Total:       2800,
		Status:      models.OrderStatusFulfilled,
	}); err != nil {
		t.Fatalf("persist past order: %v", err)
	}
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversation_orders (phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, 'X10IX6', 'RESTAURANT', 2800, 'FULFILLED', unixepoch() - 3600)`, lidPhone)

	// Active staged order #TM841P still storing the raw LID:
	if err := db.PersistOrder(&models.MasterOrder{
		OrderID:     "TM841P",
		OrderType:   "DELIVERY",
		WorkspaceID: models.WorkspaceRestaurant,
		TableLabel:  rawLabel,
		ServerNotes: "Delivery Address: ...Roy (21685591875726) - No 2 Alaafia Street, off Sabo Bus Stop, Ipaja Ayobo, Lagos, Landmark: Sabo Bus Stop",
		Items:       items,
		Subtotal:    2800,
		Total:       2800,
		Status:      models.OrderStatusStaged,
	}); err != nil {
		t.Fatalf("persist staged order: %v", err)
	}
	_, _ = db.RawDB().Exec(`
		INSERT INTO ai_conversation_orders (phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, 'TM841P', 'RESTAURANT', 2800, 'AI_STAGED', unixepoch())`, lidPhone)

	// 2. Customer profile & prompt must never leak 21685591875726 and must show +2348076179660.
	prof := RefreshCustomerProfile(db, lidPhone)
	if strings.Contains(prof.HomeAddress, lidPhone) {
		t.Fatalf("RefreshCustomerProfile leaked LID in HomeAddress: %q", prof.HomeAddress)
	}
	if !strings.Contains(prof.HomeAddress, "+2348076179660") {
		t.Errorf("RefreshCustomerProfile should use real phone +2348076179660 in HomeAddress, got: %q", prof.HomeAddress)
	}

	ctx := FormatPersonalizationContext(db, lidPhone, "Send beans to No 2 Alaafia", nil)
	if strings.Contains(ctx, lidPhone) {
		t.Fatalf("FormatPersonalizationContext leaked LID %s in prompt:\n%s", lidPhone, ctx)
	}
	if !strings.Contains(ctx, "+2348076179660") {
		t.Errorf("FormatPersonalizationContext should include real phone +2348076179660, got:\n%s", ctx)
	}

	// 3. GetConversations heals #TM841P in DB & response.
	h := NewAIHandler(db)
	app := fiber.New()
	app.Get("/conversations", h.GetConversations)
	app.Post("/conversations/:phone/charges", h.AddStagedOrderCharges)
	app.Post("/conversations/:phone/resend-bill", h.ResendStagedBill)

	resp, err := app.Test(httptest.NewRequest("GET", "/conversations", nil), -1)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("GET /conversations failed: err=%v status=%v", err, resp)
	}
	var convos []models.AIConversation
	if err := json.NewDecoder(resp.Body).Decode(&convos); err != nil {
		t.Fatalf("decode convos: %v", err)
	}
	if len(convos) != 1 || convos[0].StagedOrder == nil {
		t.Fatalf("expected 1 convo with staged order, got %+v", convos)
	}
	if strings.Contains(convos[0].StagedOrder.TableLabel, lidPhone) || !strings.Contains(convos[0].StagedOrder.TableLabel, "+2348076179660") {
		t.Errorf("GetConversations staged TableLabel = %q, want +2348076179660 and no %s", convos[0].StagedOrder.TableLabel, lidPhone)
	}

	// 4. AddStagedOrderCharges & ResendStagedBill never emit LID digits in bill_text.
	chargeReq := httptest.NewRequest("POST", "/conversations/"+lidPhone+"/charges", strings.NewReader(`{"extra_charges":[{"name":"Delivery Fee","amount":1500,"type":"fixed"}]}`))
	chargeReq.Header.Set("Content-Type", "application/json")
	chargeResp, err := app.Test(chargeReq, -1)
	if err != nil || chargeResp.StatusCode != 200 {
		t.Fatalf("charges failed: err=%v status=%v", err, chargeResp)
	}
	var chargeBody struct {
		BillText string `json:"bill_text"`
	}
	_ = json.NewDecoder(chargeResp.Body).Decode(&chargeBody)
	if strings.Contains(chargeBody.BillText, lidPhone) || !strings.Contains(chargeBody.BillText, "+2348076179660") {
		t.Errorf("bill_text should use +2348076179660 and never %s, got:\n%s", lidPhone, chargeBody.BillText)
	}

	resendResp, err := app.Test(httptest.NewRequest("POST", "/conversations/"+lidPhone+"/resend-bill", nil), -1)
	if err != nil || resendResp.StatusCode != 200 {
		t.Fatalf("resend failed: err=%v status=%v", err, resendResp)
	}
	var resendBody struct {
		BillText string `json:"bill_text"`
	}
	_ = json.NewDecoder(resendResp.Body).Decode(&resendBody)
	if strings.Contains(resendBody.BillText, lidPhone) || !strings.Contains(resendBody.BillText, "+2348076179660") {
		t.Errorf("resend bill_text should use +2348076179660 and never %s, got:\n%s", lidPhone, resendBody.BillText)
	}

	// 5. Alternate receiver phone in parens must remain intact, while unknown real_phone strips LID cleanly.
	altLabel := "Delivery: ...Roy (08091234567) - No 2 Alaafia Street, Landmark: Sabo"
	if got := SanitizeDeliveryLabel(db, lidPhone, altLabel); !strings.Contains(got, "(08091234567)") {
		t.Errorf("expected alternate phone (08091234567) preserved, got %q", got)
	}

	const unknownLid = "78576628052161"
	_, _ = db.RawDB().Exec(`INSERT INTO ai_conversations (phone, real_phone, jid, customer_name, updated_at) VALUES (?, '', ?, 'Guest', unixepoch())`, unknownLid, unknownLid+"@lid")
	stripped := SanitizeDeliveryLabel(db, unknownLid, "Delivery: Guest (78576628052161) - 10 Marina Road, Lagos, Landmark: CMS")
	if strings.Contains(stripped, unknownLid) {
		t.Errorf("expected unknown LID stripped from %q", stripped)
	}
	promptUnknown := FormatPersonalizationContext(db, unknownLid, "Hello", nil)
	if strings.Contains(promptUnknown, unknownLid) {
		t.Errorf("expected unknown LID omitted from personalization prompt:\n%s", promptUnknown)
	}
}
