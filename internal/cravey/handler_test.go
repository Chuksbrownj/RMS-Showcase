package cravey

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/models"
)

func TestCraveyHTTPHandlersEndToEnd(t *testing.T) {
	db, dispatcher := openTestCraveyEnv(t)
	_ = db.UpsertInventory(models.InventoryRecord{
		ItemID:            "uj_jollof_http",
		EntityID:          "KITCHEN",
		ProductGroup:      models.ProductGroupStandard,
		WorkspaceID:       "RESTAURANT",
		Name:              "Jollof & Chicken",
		Quantity:          12,
		SellingPriceCents: 250000,
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/online-orders":
			_ = json.NewEncoder(w).Encode(OnlineOrdersResponse{
				Count: 1,
				Orders: []RemoteOrder{{
					ID:          "crv-http-1",
					UserID:      "ada",
					VenueID:     "uj",
					WorkspaceID: "RESTAURANT",
					Fulfillment: "pickup",
					ClaimCode:   "9012",
					Status:      "placed",
					Customer:    RemoteCustomer{ID: "ada", Name: "Ada", Handle: "@ada"},
					Lines:       []RemoteOrderLine{{ItemID: "uj_jollof_http", Quantity: 2, UnitPrice: 2500}},
				}},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/api/restaurants/uj/menu":
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodPatch:
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	svc := NewService(db, nil, dispatcher)
	if _, err := svc.UpdateConfig(Config{
		Enabled:      true,
		APIURL:       srv.URL,
		APIKey:       "k",
		RestaurantID: "uj",
	}); err != nil {
		t.Fatalf("update config: %v", err)
	}

	h := NewHandler(svc)
	app := fiber.New()
	app.Get("/cravey/menu", h.GetMenu)
	app.Get("/cravey/orders", h.ListOrders)
	app.Post("/cravey/sync-now", h.SyncNow)
	app.Post("/cravey/orders/:id/confirm-payment", h.ConfirmPayment)
	app.Post("/cravey/orders/:id/delivered", h.MarkDelivered)
	app.Get("/cravey/config", h.GetConfig)

	respMenu, err := app.Test(httptest.NewRequest(http.MethodGet, "/cravey/menu", nil))
	if err != nil || respMenu.StatusCode != 200 {
		t.Fatalf("get menu failed: err=%v status=%v", err, respMenu)
	}
	var menuBody struct {
		Restaurant string         `json:"restaurant"`
		Count      int            `json:"count"`
		Menu       []MenuSyncItem `json:"menu"`
	}
	_ = json.NewDecoder(respMenu.Body).Decode(&menuBody)
	hasTestItem := false
	for _, it := range menuBody.Menu {
		if it.ID == "uj_jollof_http" && it.Name == "Jollof & Chicken" {
			hasTestItem = true
			break
		}
	}
	if menuBody.Restaurant != "uj" || menuBody.Count != len(menuBody.Menu) || !hasTestItem {
		t.Fatalf("unexpected live menu response: %+v", menuBody)
	}

	reqSync := httptest.NewRequest(http.MethodPost, "/cravey/sync-now", strings.NewReader(`{}`))
	respSync, err := app.Test(reqSync)
	if err != nil || respSync.StatusCode != 200 {
		t.Fatalf("sync-now failed: status=%v err=%v", respSync, err)
	}

	respList, err := app.Test(httptest.NewRequest(http.MethodGet, "/cravey/orders?status=staged", nil))
	if err != nil || respList.StatusCode != 200 {
		t.Fatalf("list orders failed: err=%v", err)
	}
	var listBody struct {
		Count       int               `json:"count"`
		StagedCount int               `json:"staged_count"`
		Orders      []StagedOrderView `json:"orders"`
	}
	_ = json.NewDecoder(respList.Body).Decode(&listBody)
	if listBody.Count != 1 || listBody.StagedCount != 1 {
		t.Fatalf("expected 1 staged order, got %+v", listBody)
	}

	reqConfirm := httptest.NewRequest(http.MethodPost, "/cravey/orders/crv-http-1/confirm-payment", strings.NewReader(`{"payment_method":"Cravey Transfer"}`))
	reqConfirm.Header.Set("Content-Type", "application/json")
	respConfirm, err := app.Test(reqConfirm)
	if err != nil || respConfirm.StatusCode != 200 {
		t.Fatalf("confirm failed: err=%v status=%d", err, respConfirm.StatusCode)
	}

	respDeliver, err := app.Test(httptest.NewRequest(http.MethodPost, "/cravey/orders/crv-http-1/delivered", nil))
	if err != nil || respDeliver.StatusCode != 200 {
		t.Fatalf("delivered failed: err=%v status=%d", err, respDeliver.StatusCode)
	}
}

