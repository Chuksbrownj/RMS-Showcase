package orders

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/security"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

func newTestAITriggerApp(t *testing.T, h *Handler) *fiber.App {
	t.Helper()
	app := fiber.New()
	app.Post("/orders", func(c *fiber.Ctx) error {
		c.Locals("user_id", "ai_assistant")
		c.Locals("user_role", string(models.RoleAIAssistant))
		c.Locals("user_name", "UJ AI Assistant")
		c.Locals(middleware.ScopeKey, &middleware.UserScope{
			UserID:   "ai_assistant",
			UserName: "UJ AI Assistant",
			Role:     models.RoleAIAssistant,
			IsGlobal: true,
		})
		return h.CreateOrder(c)
	})
	return app
}

func TestAIPickupOrderCreatedAsWalkInPickupAndNotDelivery(t *testing.T) {
	db := newAppendTestDB(t)
	seedItem(t, db, "shw_1", "Shawarma", "KITCHEN", "STANDARD")
	seedItem(t, db, "chp_1", "Chapman", "BAR", "DRINKS")

	hub := wshub.NewHub()
	go hub.Run()
	h := NewHandler(NewOrderService(NewInMemoryCatalog()), security.NewSecurityService(noopSecurityBridge{}), hub, nil, db)
	app := newTestAITriggerApp(t, h)

	payload := map[string]interface{}{
		"table": "Pickup",
		"items": []map[string]interface{}{
			{"itemID": "shw_1", "item_id": "shw_1", "quantity": 2},
			{"itemID": "chp_1", "item_id": "chp_1", "quantity": 2},
		},
	}
	bodyBytes, _ := json.Marshal(payload)

	req := httptest.NewRequest("POST", "/orders", bytes.NewReader(bodyBytes))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("POST /orders failed: %v", err)
	}
	if resp.StatusCode != fiber.StatusCreated {
		var errBody bytes.Buffer
		_, _ = errBody.ReadFrom(resp.Body)
		t.Fatalf("pickup order status = %d, want 201: %s", resp.StatusCode, errBody.String())
	}

	var res map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if res["order_type"] != "WALK_IN" {
		t.Errorf("order_type = %v, want WALK_IN", res["order_type"])
	}
	if res["table_label"] != "Pickup" {
		t.Errorf("table_label = %v, want Pickup", res["table_label"])
	}
	msg, _ := res["customer_message"].(string)
	if !strings.Contains(msg, "noted for Pickup") {
		t.Errorf("customer_message = %q, want mention of Pickup", msg)
	}
	if strings.Contains(strings.ToLower(msg), "delivery fee") || strings.Contains(strings.ToLower(msg), "delivery address") {
		t.Errorf("pickup confirmation must never mention delivery fee/address, got: %q", msg)
	}
}

func TestRecentPickupChoiceOverridesAccidentalDeliverySubmission(t *testing.T) {
	db := newAppendTestDB(t)
	seedItem(t, db, "shw_1", "Shawarma", "KITCHEN", "STANDARD")
	seedItem(t, db, "chp_1", "Chapman", "BAR", "DRINKS")

	phone := "2348121266163"
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, real_phone, last_message_at, updated_at)
		VALUES (?, 'Chuksbrownj', 'AI_HANDLING', ?, unixepoch(), unixepoch())`, phone, phone); err != nil {
		t.Fatalf("seed conversation: %v", err)
	}
	// Exact sequence from bug screenshot: asked delivery -> No -> Pickup -> Confirm? -> Yes
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp) VALUES
		('m1', ?, 1, 'Home delivery?', unixepoch() - 25),
		('m2', ?, 0, 'No', unixepoch() - 20),
		('m3', ?, 1, 'No problem — dine-in or pickup instead? Please confirm so I can place the order.', unixepoch() - 15),
		('m4', ?, 0, 'Pickup', unixepoch() - 10),
		('m5', ?, 1, '*Shawarma x2* ₦32, *Chapman x2* ₦2,400 — total ₦2,432 for pickup. Confirm?', unixepoch() - 5),
		('m6', ?, 0, 'Yes', unixepoch() - 2)`,
		phone, phone, phone, phone, phone, phone); err != nil {
		t.Fatalf("seed transcript: %v", err)
	}

	hub := wshub.NewHub()
	go hub.Run()
	h := NewHandler(NewOrderService(NewInMemoryCatalog()), security.NewSecurityService(noopSecurityBridge{}), hub, nil, db)
	app := newTestAITriggerApp(t, h)

	// AI accidentally passes the saved delivery address even though customer just confirmed Pickup!
	payload := map[string]interface{}{
		"table": "Delivery: Chuksbrownj (+2348121266163) - 1 Oyebola Tiamiyu Street, Oshin Welder Bus-Stop, Ayobo-Ishefun, Lagos",
		"items": []map[string]interface{}{
			{"itemID": "shw_1", "item_id": "shw_1", "quantity": 2},
			{"itemID": "chp_1", "item_id": "chp_1", "quantity": 2},
		},
	}
	bodyBytes, _ := json.Marshal(payload)

	req := httptest.NewRequest("POST", "/orders", bytes.NewReader(bodyBytes))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("POST /orders failed: %v", err)
	}
	if resp.StatusCode != fiber.StatusCreated {
		var errBody bytes.Buffer
		_, _ = errBody.ReadFrom(resp.Body)
		t.Fatalf("status = %d, want 201: %s", resp.StatusCode, errBody.String())
	}

	var res map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if res["order_type"] != "WALK_IN" {
		t.Errorf("expected server Pickup guard to force WALK_IN, got %v", res["order_type"])
	}
	if res["table_label"] != "Pickup" {
		t.Errorf("expected table_label='Pickup', got %v", res["table_label"])
	}
	orderID, _ := res["order_id"].(string)
	saved, err := db.GetOrder(orderID)
	if err != nil || saved == nil {
		t.Fatalf("reload saved order: %v", err)
	}
	if saved.OrderType != "WALK_IN" || saved.TableLabel != "Pickup" {
		t.Errorf("persisted order = (%q, %q), want (WALK_IN, Pickup)", saved.OrderType, saved.TableLabel)
	}
	if strings.Contains(strings.ToLower(saved.TableLabel), "oyebola") || strings.Contains(strings.ToLower(saved.ServerNotes), "oyebola") {
		t.Errorf("pickup order must not carry delivery address: label=%q notes=%q", saved.TableLabel, saved.ServerNotes)
	}
}

