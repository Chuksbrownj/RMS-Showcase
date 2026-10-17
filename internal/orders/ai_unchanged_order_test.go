package orders

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"net/http/httptest"
)

func TestAIUnchangedOrderDoesNotRepeatReceipt(t *testing.T) {
	db := newAppendTestDB(t)
	seedOrder(t, db, "IX3LM8", "tbl_02", string(models.WorkspaceRestaurant))

	h := newAppendHandler(db)
	app := fiber.New()
	var responseBody []byte

	app.Post("/test", func(c *fiber.Ctx) error {
		order := &models.MasterOrder{
			OrderID:     "IX3LM8",
			WorkspaceID: models.WorkspaceRestaurant,
			TableID:     "tbl_02",
			TableLabel:  "Table 02",
			Status:      models.OrderStatusPending,
			Total:       20.67,
			Items: []models.OrderItem{
				{ItemID: "beer_pint_01", Name: "Craft IPA (Pint)", Quantity: 3, UnitPrice: 6.50},
			},
			CreatedAt: time.Now().UTC(),
		}

		scope := &middleware.UserScope{
			UserID:   "ai_assistant",
			UserName: "UJ AI Assistant",
			Role:     models.RoleAIAssistant,
		}

		// When the customer repeats the same items or sends conversational messages (no new items to cook)
		changed := []models.OrderItem{} // empty diff

		err := h.respondWithAIOrder(c, order, scope, changed)
		responseBody = c.Response().Body()
		return err
	})

	req := httptest.NewRequest("POST", "/test", nil)
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("test request failed: %v", err)
	}
	if resp.StatusCode != fiber.StatusCreated {
		t.Fatalf("status = %d, want 201", resp.StatusCode)
	}

	var res map[string]interface{}
	if err := json.Unmarshal(responseBody, &res); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}

	custMsg, _ := res["customer_message"].(string)
	if strings.Contains(custMsg, "Your order has been placed! Order number:") {
		t.Errorf("expected customer_message NOT to repeat full order receipt, got: %s", custMsg)
	}
	if strings.Contains(custMsg, "Paying by transfer?") {
		t.Errorf("expected customer_message NOT to repeat bank transfer details, got: %s", custMsg)
	}
	if !strings.Contains(custMsg, "You are welcome!") {
		t.Errorf("expected customer_message to be conversational and say 'You are welcome!', got: %s", custMsg)
	}
	if !strings.Contains(custMsg, "IX3LM8") {
		t.Errorf("expected customer_message to mention order ID, got: %s", custMsg)
	}

	rule, _ := res["customer_message_rule"].(string)
	if !strings.Contains(rule, "Do NOT repeat the full order") {
		t.Errorf("expected customer_message_rule to forbid repeating full order, got: %s", rule)
	}
}
