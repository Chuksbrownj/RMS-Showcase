package orders

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

func TestCreateOrderSanitizesWhatsAppLIDInDeliveryLabelAndCustomerMessage(t *testing.T) {
	app, h := newWhatsAppFlowTestApp(t, models.RoleAIAssistant, "")
	seedItem(t, h.db, "item_beans", "Beans", "RESTAURANT", "FOOD")

	const lidPhone = "21685591875726"
	const realPhone = "2348076179660"
	now := time.Now().Unix()

	if _, err := h.db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, real_phone, jid, customer_name, handling_state, last_message_text, last_message_at)
		VALUES (?, ?, ?, '...Roy', 'AI_HANDLING', 'Yes', ?)`,
		lidPhone, realPhone, lidPhone+"@lid", now,
	); err != nil {
		t.Fatalf("seed @lid conversation: %v", err)
	}
	if _, err := h.db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES ('msg_roy_1', ?, 0, 'Yes', ?)`,
		lidPhone, now,
	); err != nil {
		t.Fatalf("seed message: %v", err)
	}

	body := `{"items":[{"itemID":"item_beans","item_id":"item_beans","quantity":2}],"table":"Delivery: ...Roy (21685591875726) - No 2 Alaafia Street, off Sabo Bus Stop, Ipaja Ayobo, Lagos"}`
	req := httptest.NewRequest("POST", "/api/v1/orders", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, 10000)
	if err != nil {
		t.Fatalf("POST order: %v", err)
	}
	if resp.StatusCode != 201 {
		var raw bytes.Buffer
		_, _ = raw.ReadFrom(resp.Body)
		t.Fatalf("POST order status = %d, want 201; body = %s", resp.StatusCode, raw.String())
	}

	var out map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode response: %v", err)
	}

	for _, field := range []string{"table_label", "table", "delivery_address", "customer_message", "server_notes"} {
		val, _ := out[field].(string)
		if strings.Contains(val, lidPhone) {
			t.Errorf("response %s leaked WhatsApp LID %s: %q", field, lidPhone, val)
		}
		if !strings.Contains(val, "+2348076179660") {
			t.Errorf("response %s missing real phone +2348076179660: %q", field, val)
		}
	}

	orderID, _ := out["order_id"].(string)
	stored, err := h.db.GetOrder(orderID)
	if err != nil || stored == nil {
		t.Fatalf("reload order %s: %v", orderID, err)
	}
	if strings.Contains(stored.TableLabel, lidPhone) || !strings.Contains(stored.TableLabel, "+2348076179660") {
		t.Errorf("stored TableLabel = %q, want +2348076179660 and no %s", stored.TableLabel, lidPhone)
	}
}

