package orders

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/ai"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/security"
	"github.com/officialmsc/rms/internal/websocket"
)

var persTestCounter int

func newTestPersonalizationApp(t *testing.T) (*fiber.App, database.DB) {
	t.Helper()
	persTestCounter++
	dsn := fmt.Sprintf("file:pers_test_%d_%s?mode=memory&cache=shared", persTestCounter, t.Name())
	db, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("database.Open: %v", err)
	}

	app := fiber.New()
	hub := websocket.NewHub()
	ordersH := NewHandler(NewOrderService(NewInMemoryCatalog()), security.NewSecurityService(noopSecurityBridge{}), hub, nil, db)
	aiH := ai.NewAIHandler(db)

	app.Use(func(c *fiber.Ctx) error {
		c.Locals("user_role", string(models.RoleAIAssistant))
		c.Locals("user_id", "ai_bot")
		c.Locals("user_name", "UJ AI Assistant")
		return c.Next()
	})

	app.Post("/api/v1/orders", ordersH.CreateOrder)
	app.Post("/api/v1/ai/incoming", aiH.HandleIncomingMessage)

	return app, db
}

func TestAIDelivery_ShorthandSavedAddressResolvesHomeAndOffice(t *testing.T) {
	app, db := newTestPersonalizationApp(t)
	defer db.Close()

	phone := "2348071637484"

	// 1. Seed customer profile with Home and Office addresses
	prof := &ai.CustomerProfile{
		Phone:         phone,
		CustomerName:  "Success",
		HomeAddress:   "Delivery: Success (08071637484) - 2, Iya Road, off Oshin Bus Stop, Ipaja, Lagos, Landmark: Gate irons",
		OfficeAddress: "Delivery: Success (08071637484) - 14 Admiralty Way, Lekki Phase 1, Landmark: Ebeano",
		Preferences: map[string]string{
			"Suya": "extra spicy no onions",
		},
	}
	if err := ai.SaveCustomerProfile(db, prof); err != nil {
		t.Fatalf("failed to save profile: %v", err)
	}

	// Seed conversation record
	_, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_at, updated_at)
		VALUES (?, 'Success', 'AI_HANDLING', unixepoch(), unixepoch())`, phone)
	if err != nil {
		t.Fatalf("failed to seed conversation: %v", err)
	}

	// Seed inventory item for Restaurant so validation passes
	_ = db.UpsertInventory(models.InventoryRecord{
		ItemID:            "item_beef_suya",
		Name:              "Suya",
		Quantity:          20,
		SellingPriceCents: 150000,
		EntityID:          "RESTAURANT",
		ProductGroup:      models.ProductGroupFood,
	})

	// Seed recent message so ResolveActiveGuestPhone finds this phone
	_, err = db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, text, is_from_me, timestamp)
		VALUES ('msg_addr_1', ?, 'Deliver to Home please', 0, unixepoch())`, phone)
	if err != nil {
		t.Fatalf("failed to seed message: %v", err)
	}

	// 2. AI submits order with shorthand "table": "Home"
	reqBody := map[string]interface{}{
		"items": []map[string]interface{}{
			{"itemID": "item_beef_suya", "item_id": "item_beef_suya", "quantity": 2},
		},
		"table": "Home",
	}
	bodyBytes, _ := json.Marshal(reqBody)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/orders", bytes.NewReader(bodyBytes))
	req.Header.Set("Content-Type", "application/json")

	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 200/201, got %d", resp.StatusCode)
	}

	var created models.MasterOrder
	_ = json.NewDecoder(resp.Body).Decode(&created)

	if created.OrderType != "DELIVERY" {
		t.Errorf("expected OrderType DELIVERY, got %q", created.OrderType)
	}
	if !strings.Contains(created.TableLabel, "2, Iya Road") || !strings.Contains(created.TableLabel, "Ipaja") {
		t.Errorf("expected TableLabel to resolve to full Home address, got %q", created.TableLabel)
	}
}

func TestAIPersonalization_BillSplitAndReorderContext(t *testing.T) {
	app, db := newTestPersonalizationApp(t)
	defer db.Close()

	phone := "2348012345678"

	// 1. Seed customer profile with "The Usual" order and preferences
	prof := &ai.CustomerProfile{
		Phone:        phone,
		CustomerName: "Ada",
		Preferences: map[string]string{
			"Shawarma": "extra pepper",
		},
		UsualOrder: &ai.SavedOrderSummary{
			OrderID:   "ORD_USUAL",
			Summary:   "2x Shawarma, 1x Chapman",
			Total:     11000,
			ItemsJSON: `[{"itemID":"shw","item_id":"shw","quantity":2},{"itemID":"chp","item_id":"chp","quantity":1}]`,
		},
	}
	_ = ai.SaveCustomerProfile(db, prof)

	// Seed Table 1 active order with ₦24,000 total
	_, _ = db.RawDB().Exec(`
		INSERT INTO orders (order_id, order_type, table_id, table_label, total, status, created_at)
		VALUES ('ORD_TBL1', 'DINE_IN', 'tbl_01', 'Restaurant table 1', 24000, 'PENDING', unixepoch())`)

	// 2. Incoming message asking to split bill: "We are 4 people at Table 1, split the bill for us."
	inReq := map[string]interface{}{
		"from":      phone + "@s.whatsapp.net",
		"text":      "We are 4 people at Table 1, split the bill for us.",
		"messageId": "msg_split_1",
		"timestamp": 1700000000,
	}
	inBytes, _ := json.Marshal(inReq)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/ai/incoming", bytes.NewReader(inBytes))
	req.Header.Set("Content-Type", "application/json")

	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("incoming request failed: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}

	var respData map[string]interface{}
	_ = json.NewDecoder(resp.Body).Decode(&respData)

	aiCtx, _ := respData["ai_context"].(string)
	if aiCtx == "" {
		t.Fatal("expected ai_context in incoming response")
	}

	// Verify bill split calculation (24,000 / 4 = 6,000)
	if !strings.Contains(aiCtx, "BILL SPLIT CALCULATION") {
		t.Error("expected BILL SPLIT CALCULATION in ai_context")
	}
	if !strings.Contains(aiCtx, "6,000") {
		t.Errorf("expected 6,000 per person in ai_context, got:\n%s", aiCtx)
	}

	// Verify preparation preferences memory
	if !strings.Contains(aiCtx, "Shawarma") || !strings.Contains(aiCtx, "extra pepper") {
		t.Errorf("expected Shawarma extra pepper in ai_context, got:\n%s", aiCtx)
	}

	// Verify "The Usual" order shortcut
	if !strings.Contains(aiCtx, "\"The Usual\" / \"Same thing\": 2x Shawarma, 1x Chapman") {
		t.Errorf("expected The Usual shortcut in ai_context, got:\n%s", aiCtx)
	}
}
