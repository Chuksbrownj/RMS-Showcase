package cravey

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

type stubDispatcher struct {
	mu         sync.Mutex
	dispatched []*models.MasterOrder
	announced  []string
}

func (s *stubDispatcher) DispatchAIOrderToKitchen(order *models.MasterOrder) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dispatched = append(s.dispatched, order)
}

func (s *stubDispatcher) AnnounceOrderChanged(order *models.MasterOrder, reason string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if order != nil {
		s.announced = append(s.announced, order.OrderID+":"+reason)
	}
}

func openTestCraveyEnv(t *testing.T) (database.DB, *stubDispatcher) {
	t.Helper()
	dsn := fmt.Sprintf("file:cravey_test_%s?mode=memory&cache=shared", strings.ReplaceAll(t.Name(), "/", "_"))
	db, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open test db: %v", err)
	}
	t.Cleanup(db.Close)
	return db, &stubDispatcher{}
}

func TestCraveySyncStageConfirmRiderDeliverFlow(t *testing.T) {
	db, dispatcher := openTestCraveyEnv(t)

	// Seed sellable items + raw ingredient + bank transfer settings.
	_ = db.UpsertInventory(models.InventoryRecord{
		ItemID:            "food_jollof",
		EntityID:          "KITCHEN",
		ProductGroup:      models.ProductGroupStandard,
		WorkspaceID:       "RESTAURANT",
		MenuSegment:       "Mains",
		Name:              "Party Jollof & Chicken",
		Quantity:          10,
		SellingPriceCents: 350000,
	})
	_ = db.UpsertInventory(models.InventoryRecord{
		ItemID:            "raw_oil",
		EntityID:          "KITCHEN",
		ProductGroup:      models.ProductGroupRawIngredients,
		Name:              "Cooking Oil",
		Quantity:          20,
		IsRawIngredient:   true,
		SellingPriceCents: 50000,
	})
	_ = db.UpdateSettings(map[string]interface{}{
		"RESTAURANT.bank_name":      "Access Bank",
		"RESTAURANT.account_name":   "UJ Kitchen Ltd",
		"RESTAURANT.account_number": "0099887766",
	})

	var (
		mu             sync.Mutex
		syncedMenuReq  *MenuSyncRequest
		statusPatches  []StatusPatchRequest
		remoteOrders   []RemoteOrder
	)
	remoteOrders = []RemoteOrder{
		{
			ID:                "crv-order-1",
			UserID:            "ada",
			VenueID:           "uj",
			WorkspaceID:       "RESTAURANT",
			Fulfillment:       "delivery",
			Address:           "24 Akin Adesola, VI",
			CustomerPhone:     "+2348090001111",
			PaymentMethod:     "bank_transfer",
			PaymentStatus:     "pending_verification",
			PaymentReference:  "NIP-4411",
			ClaimCode:         "4821",
			Status:            "placed",
			PlacedAt:          "2026-11-26T12:00:00Z",
			Customer:          RemoteCustomer{ID: "ada", Name: "Ada", Handle: "@ada", Email: "ada@example.com"},
			Lines:             []RemoteOrderLine{{ItemID: "food_jollof", Name: "Party Jollof & Chicken", Quantity: 2, UnitPrice: 3500}},
		},
		{
			ID:          "crv-old-done",
			UserID:      "ben",
			VenueID:     "uj",
			Fulfillment: "pickup",
			Status:      "delivered",
			Lines:       []RemoteOrderLine{{ItemID: "food_jollof", Quantity: 1, UnitPrice: 3500}},
		},
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Cravey-Api-Key") != "test-key" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/api/restaurants/uj/menu":
			var req MenuSyncRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			syncedMenuReq = &req
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/online-orders":
			_ = json.NewEncoder(w).Encode(OnlineOrdersResponse{
				Count:  len(remoteOrders),
				Orders: remoteOrders,
			})
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/online-orders/") && strings.HasSuffix(r.URL.Path, "/status"):
			var patch StatusPatchRequest
			_ = json.NewDecoder(r.Body).Decode(&patch)
			statusPatches = append(statusPatches, patch)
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
		APIKey:       "test-key",
		RestaurantID: "uj",
	}); err != nil {
		t.Fatalf("update config: %v", err)
	}

	// 1. Menu sync pushes sellable items only + bank details.
	if err := svc.SyncMenuNow(context.Background()); err != nil {
		t.Fatalf("sync menu: %v", err)
	}
	mu.Lock()
	if syncedMenuReq == nil || len(syncedMenuReq.Items) == 0 {
		t.Fatalf("expected non-empty synced menu: %+v", syncedMenuReq)
	}
	foundJollof := false
	foundRaw := false
	for _, it := range syncedMenuReq.Items {
		if it.ID == "food_jollof" && it.PriceNaira == 3500 {
			foundJollof = true
		}
		if it.ID == "raw_oil" {
			foundRaw = true
		}
	}
	if !foundJollof {
		t.Fatalf("expected food_jollof (3500) in synced menu, got %+v", syncedMenuReq.Items)
	}
	if foundRaw {
		t.Fatalf("raw ingredient raw_oil should not be included in customer menu")
	}
	if syncedMenuReq.AccountNumber != "0099887766" {
		t.Fatalf("expected synced account number 0099887766, got %q", syncedMenuReq.AccountNumber)
	}
	mu.Unlock()

	// 2. Poll orders stages new order as AI_STAGED with Source=CRAVEY_APP, skips old delivered one.
	imported, err := svc.PollOrdersNow(context.Background())
	if err != nil || imported != 1 {
		t.Fatalf("first poll imported=%d err=%v, want 1", imported, err)
	}
	// Second poll is strictly idempotent.
	imported2, err := svc.PollOrdersNow(context.Background())
	if err != nil || imported2 != 0 {
		t.Fatalf("second poll imported=%d err=%v, want 0", imported2, err)
	}

	stagedList, err := svc.ListOrders("RESTAURANT", "staged")
	if err != nil || len(stagedList) != 1 {
		t.Fatalf("expected 1 staged order, got %d (err=%v)", len(stagedList), err)
	}
	view := stagedList[0]
	if view.RMSStatus != string(models.OrderStatusStaged) {
		t.Fatalf("expected AI_STAGED, got %s", view.RMSStatus)
	}
	if view.Total != 7350 {
		t.Fatalf("expected total 7350 (7000 + 5%% seeded tax), got %.2f", view.Total)
	}

	// 3. Before payment confirmed, rider dispatch must be blocked.
	if _, err := svc.AssignRider(context.Background(), view.CraveyOrderID, "Musa", "+2348055556666"); err == nil {
		t.Fatalf("expected error assigning rider before payment confirmation")
	}

	// 4. Add delivery fee before confirming payment.
	charged, err := svc.AddCharges(context.Background(), view.CraveyOrderID, []models.ExtraCharge{
		{Name: "Delivery Fee", Type: "fixed", Amount: 1500},
	})
	if err != nil || charged.Total != 8850 {
		t.Fatalf("add charges got total=%.2f err=%v, want 8850", charged.Total, err)
	}

	// 5. Confirm payment -> records transaction, deducts stock, dispatches KDS, notifies Cravey.
	confirmed, already, err := svc.ConfirmPayment(context.Background(), view.CraveyOrderID, "Cravey Transfer", "AdaCashier", "ADMIN")
	if err != nil || already {
		t.Fatalf("confirm payment failed: already=%v err=%v", already, err)
	}
	if confirmed.RMSStatus != string(models.OrderStatusPending) || !confirmed.Paid {
		t.Fatalf("expected PENDING + paid=true, got %+v", confirmed)
	}
	invAfter, _ := db.GetInventoryItem("food_jollof")
	if invAfter.Quantity != 8 {
		t.Fatalf("expected stock deducted to 8, got %.2f", invAfter.Quantity)
	}
	if len(dispatcher.dispatched) != 1 {
		t.Fatalf("expected 1 kitchen dispatch after confirmation, got %d", len(dispatcher.dispatched))
	}

	// Idempotent confirmation retry must not double-dispatch or double-charge.
	_, already2, err := svc.ConfirmPayment(context.Background(), view.CraveyOrderID, "", "AdaCashier", "ADMIN")
	if err != nil || !already2 {
		t.Fatalf("expected idempotent retry already=true, got %v err=%v", already2, err)
	}

	// 6. Assign rider -> syncs out_for_delivery.
	withRider, err := svc.AssignRider(context.Background(), view.CraveyOrderID, "Musa", "+2348055556666")
	if err != nil || withRider.DriverName != "Musa" {
		t.Fatalf("assign rider failed: %+v err=%v", withRider, err)
	}

	// 7. Mark delivered -> RMS status FULFILLED, Cravey patched delivered.
	doneView, err := svc.UpdateFulfillmentStatus(context.Background(), view.CraveyOrderID, "delivered", "Delivered")
	if err != nil || doneView.RMSStatus != string(models.OrderStatusFulfilled) {
		t.Fatalf("mark delivered failed: %+v err=%v", doneView, err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(statusPatches) < 3 {
		t.Fatalf("expected Cravey status patches for charges/confirmed/out_for_delivery/delivered, got %+v", statusPatches)
	}
}

func TestCraveyRejectPaymentDoesNotRestockUndeductedOrder(t *testing.T) {
	db, dispatcher := openTestCraveyEnv(t)
	_ = db.UpsertInventory(models.InventoryRecord{
		ItemID:            "food_suya",
		EntityID:          "GRILL",
		ProductGroup:      models.ProductGroupGrill,
		WorkspaceID:       "BAR_GRILL",
		Name:              "Beef Suya",
		Quantity:          5,
		SellingPriceCents: 200000,
	})

	var lastPatch StatusPatchRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/online-orders" {
			_ = json.NewEncoder(w).Encode(OnlineOrdersResponse{
				Count: 1,
				Orders: []RemoteOrder{{
					ID:          "crv-reject-1",
					UserID:      "ada",
					VenueID:     "uj",
					WorkspaceID: "BAR_GRILL",
					Fulfillment: "pickup",
					Status:      "placed",
					Customer:    RemoteCustomer{ID: "ada", Name: "Ada", Handle: "@ada"},
					Lines:       []RemoteOrderLine{{ItemID: "food_suya", Quantity: 2, UnitPrice: 2000}},
				}},
			})
			return
		}
		if r.Method == http.MethodPatch {
			_ = json.NewDecoder(r.Body).Decode(&lastPatch)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
	}))
	defer srv.Close()

	svc := NewService(db, nil, dispatcher)
	_, _ = svc.UpdateConfig(Config{Enabled: true, APIURL: srv.URL, APIKey: "k", RestaurantID: "uj"})
	if _, err := svc.PollOrdersNow(context.Background()); err != nil {
		t.Fatalf("poll: %v", err)
	}

	rejected, err := svc.RejectPayment(context.Background(), "crv-reject-1", "No bank alert received")
	if err != nil {
		t.Fatalf("reject payment: %v", err)
	}
	if rejected.RMSStatus != string(models.OrderStatusCancelled) || rejected.PaymentStatus != "rejected" {
		t.Fatalf("unexpected rejected view: %+v", rejected)
	}
	inv, _ := db.GetInventoryItem("food_suya")
	if inv.Quantity != 5 {
		t.Fatalf("expected stock unchanged at 5, got %.2f", inv.Quantity)
	}
	if lastPatch.Status != "payment_rejected" || lastPatch.PaymentStatus != "rejected" {
		t.Fatalf("expected Cravey patched payment_rejected, got %+v", lastPatch)
	}
}

func TestCraveyPollOrdersPreservesV01MenuNotice(t *testing.T) {
	db, dispatcher := openTestCraveyEnv(t)
	_ = db.UpsertInventory(models.InventoryRecord{
		ItemID:            "food_jollof",
		EntityID:          "KITCHEN",
		ProductGroup:      models.ProductGroupStandard,
		WorkspaceID:       "RESTAURANT",
		Name:              "Jollof & Chicken",
		Quantity:          5,
		SellingPriceCents: 250000,
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && r.URL.Path == "/api/restaurants/uj/menu" {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/online-orders" {
			_ = json.NewEncoder(w).Encode(OnlineOrdersResponse{Count: 0, Orders: nil})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	svc := NewService(db, nil, dispatcher)
	_, _ = svc.UpdateConfig(Config{Enabled: true, APIURL: srv.URL, APIKey: "k", RestaurantID: "uj"})

	_ = svc.SyncMenuNow(context.Background())
	if _, err := svc.PollOrdersNow(context.Background()); err != nil {
		t.Fatalf("poll: %v", err)
	}

	cfg := svc.GetConfig()
	if cfg.LastOrderSync == "" {
		t.Fatalf("expected LastOrderSync timestamp to populate")
	}
	if !strings.Contains(cfg.LastError, "v0.1") {
		t.Fatalf("expected v0.1 read-only menu notice to stay visible after poll, got %q", cfg.LastError)
	}
}
