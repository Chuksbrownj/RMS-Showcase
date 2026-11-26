package server

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
)

func openTestSQLiteDB(t *testing.T, name string) database.DB {
	t.Helper()
	db, err := database.Open(filepath.Join(t.TempDir(), name+".db"), "")
	if err != nil {
		t.Fatalf("open sqlite db: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func injectScopeMiddleware(role models.Role, ws string, uid string) fiber.Handler {
	return func(c *fiber.Ctx) error {
		c.Locals("user_role", string(role))
		c.Locals("user_id", uid)
		c.Locals("user_name", "Test User")
		c.Locals(middleware.ScopeKey, &middleware.UserScope{
			Role:           role,
			IsGlobal:       ws == "",
			WorkspaceScope: ws,
			UserID:         uid,
			UserName:       "Test User",
		})
		return c.Next()
	}
}

func TestSettingsAllScopePersistenceAndNoBankRevert(t *testing.T) {
	db := openTestSQLiteDB(t, "settings_all")
	sh := NewSettingsHandler(db, nil)

	app := fiber.New()
	app.Use(injectScopeMiddleware(models.RoleSuperadmin, "", "emp_004"))
	app.Get("/api/v1/settings", sh.GetSettings)
	app.Put("/api/v1/settings", sh.UpdateSettings)

	// Simulate an ALL-scope save where bankDetails holds the new account number
	// even if cfd.bankAccounts[0] wasn't updated alongside or carries old fallback data.
	payload := map[string]interface{}{
		"address":                 "18 Adeola Odeku, VI",
		"phone":                   "08090001111",
		"inactivity_lock_minutes": 15,
		"global": map[string]interface{}{
			"address":               "18 Adeola Odeku, VI",
			"phone":                 "08090001111",
			"inactivityLockMinutes": 15,
		},
		"settingsByWorkspace": map[string]interface{}{
			"RESTAURANT": map[string]interface{}{
				"address": "18 Adeola Odeku, VI",
				"phone":   "08090001111",
				"bankDetails": map[string]interface{}{
					"bankName":      "Access Bank",
					"accountName":   "UJ Restaurant Ltd",
					"accountNumber": "9876543210",
				},
				"cfd": map[string]interface{}{
					"bankAccounts": []map[string]interface{}{
						{
							"id":            "bank_restaurant_1",
							"bankName":      "Old Bank",
							"accountName":   "Old Account",
							"accountNumber": "1029384756",
						},
					},
				},
			},
			"BAR_GRILL": map[string]interface{}{
				"address": "18 Adeola Odeku, VI",
				"phone":   "08090001111",
				"bankDetails": map[string]interface{}{
					"bankName":      "GTBank",
					"accountName":   "UJ Bar Ltd",
					"accountNumber": "0112233445",
				},
			},
		},
	}

	rawBody, _ := json.Marshal(payload)
	req := httptest.NewRequest("PUT", "/api/v1/settings", bytes.NewReader(rawBody))
	req.Header.Set("Content-Type", "application/json")
	resp, err := app.Test(req)
	if err != nil {
		t.Fatalf("PUT /settings: %v", err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("PUT /settings status = %d, want 200", resp.StatusCode)
	}

	// Verify GET from All scope AND from RESTAURANT scope retain the exact saved values
	allSettings, err := db.GetSettingsScoped("")
	if err != nil {
		t.Fatalf("GetSettingsScoped(''): %v", err)
	}
	if got := allSettings["address"]; got != "18 Adeola Odeku, VI" {
		t.Errorf("global address = %v, want 18 Adeola Odeku, VI", got)
	}
	if got := allSettings["phone"]; got != "08090001111" {
		t.Errorf("global phone = %v, want 08090001111", got)
	}

	restScoped, err := db.GetSettingsScoped("RESTAURANT")
	if err != nil {
		t.Fatalf("GetSettingsScoped(RESTAURANT): %v", err)
	}
	if got := restScoped["account_number"]; got != "9876543210" {
		t.Errorf("RESTAURANT account_number = %v, want 9876543210 (must not revert to stale cfd.bankAccounts[0])", got)
	}
	if got := restScoped["address"]; got != "18 Adeola Odeku, VI" {
		t.Errorf("RESTAURANT address = %v, want 18 Adeola Odeku, VI", got)
	}
	if got := restScoped["phone"]; got != "08090001111" {
		t.Errorf("RESTAURANT phone = %v, want 08090001111", got)
	}

	// Non-superadmin PUT cannot overwrite SuperAdmin's inactivity_lock_minutes
	mgrApp := fiber.New()
	mgrApp.Use(injectScopeMiddleware(models.RoleManager, "RESTAURANT", "emp_mgr"))
	mgrApp.Put("/api/v1/settings", sh.UpdateSettings)

	mgrBody, _ := json.Marshal(map[string]interface{}{
		"inactivity_lock_minutes": 0,
		"global": map[string]interface{}{
			"inactivityLockMinutes": 0,
		},
	})
	mgrReq := httptest.NewRequest("PUT", "/api/v1/settings", bytes.NewReader(mgrBody))
	mgrReq.Header.Set("Content-Type", "application/json")
	mgrResp, _ := mgrApp.Test(mgrReq)
	if mgrResp.StatusCode != 200 {
		t.Fatalf("manager PUT status = %d, want 200", mgrResp.StatusCode)
	}

	afterMgr, _ := db.GetSettingsScoped("")
	if got := afterMgr["inactivity_lock_minutes"]; got != float64(15) {
		t.Errorf("inactivity_lock_minutes = %v (%T), want 15 preserved against non-superadmin", got, got)
	}
}

func TestSuperadminAIMenuAvailabilityControlsAndAIFiltering(t *testing.T) {
	db := openTestSQLiteDB(t, "ai_menu_avail")
	inv := NewInventoryHandler(db, nil)

	if err := db.UpsertInventory(models.InventoryRecord{
		ItemID:            "food_jollof",
		Name:              "Jollof Rice",
		EntityID:          "RESTAURANT",
		ProductGroup:      models.ProductGroupFood,
		WorkspaceID:       "RESTAURANT",
		Quantity:          25,
		SellingPriceCents: 350000,
	}); err != nil {
		t.Fatalf("seed jollof: %v", err)
	}
	if err := db.UpsertInventory(models.InventoryRecord{
		ItemID:            "bar_suya",
		Name:              "Beef Suya",
		EntityID:          "BAR_GRILL",
		ProductGroup:      models.ProductGroupGrill,
		WorkspaceID:       "BAR_GRILL",
		Quantity:          15,
		SellingPriceCents: 450000,
	}); err != nil {
		t.Fatalf("seed suya: %v", err)
	}

	// 1. Manager cannot call SuperAdmin menu availability routes
	mgrApp := fiber.New()
	mgrApp.Use(injectScopeMiddleware(models.RoleManager, "RESTAURANT", "emp_mgr"))
	mgrApp.Put("/api/v1/ai/menu-availability/:itemID", middleware.RequireRole(models.RoleSuperadmin), inv.SetAIMenuAvailability)
	mgrReq := httptest.NewRequest("PUT", "/api/v1/ai/menu-availability/food_jollof", bytes.NewBufferString(`{"available":false}`))
	mgrReq.Header.Set("Content-Type", "application/json")
	mgrResp, _ := mgrApp.Test(mgrReq)
	if mgrResp.StatusCode != 403 {
		t.Fatalf("manager toggle status = %d, want 403 Forbidden", mgrResp.StatusCode)
	}

	// 2. SuperAdmin toggles Jollof Rice OFF for today's AI menu
	saApp := fiber.New()
	saApp.Use(injectScopeMiddleware(models.RoleSuperadmin, "", "emp_004"))
	saApp.Get("/api/v1/ai/menu-availability", middleware.RequireRole(models.RoleSuperadmin), inv.GetAIMenuAvailability)
	saApp.Put("/api/v1/ai/menu-availability/:itemID", middleware.RequireRole(models.RoleSuperadmin), inv.SetAIMenuAvailability)

	putReq := httptest.NewRequest("PUT", "/api/v1/ai/menu-availability/food_jollof", bytes.NewBufferString(`{"available":false}`))
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := saApp.Test(putReq)
	if err != nil || putResp.StatusCode != 200 {
		t.Fatalf("superadmin toggle OFF status = %v, err = %v", putResp, err)
	}

	// Verify Bar & Grill list still has Beef Suya enabled, Restaurant shows Jollof Off
	listRest := httptest.NewRequest("GET", "/api/v1/ai/menu-availability?workspace=RESTAURANT", nil)
	respRest, _ := saApp.Test(listRest)
	var restBody struct {
		Items []struct {
			ID        string `json:"id"`
			Available bool   `json:"ai_available"`
		} `json:"items"`
	}
	_ = json.NewDecoder(respRest.Body).Decode(&restBody)
	foundJollof := false
	for _, it := range restBody.Items {
		if it.ID == "food_jollof" {
			foundJollof = true
			if it.Available {
				t.Errorf("food_jollof expected ai_available=false")
			}
		}
	}
	if !foundJollof {
		t.Errorf("expected food_jollof in RESTAURANT availability list")
	}

	// 3. AI Inventory endpoint marks Jollof as in_stock=false & UNAVAILABLE without modifying physical stock
	aiApp := fiber.New()
	aiApp.Use(injectScopeMiddleware(models.RoleAIAssistant, "", "ai_assistant"))
	aiApp.Get("/api/v1/inventory", inv.List)
	aiApp.Get("/api/v1/ai/menu-segments", inv.GetAIMenuSegments)

	aiInvResp, _ := aiApp.Test(httptest.NewRequest("GET", "/api/v1/inventory", nil))
	var aiMenu []map[string]interface{}
	_ = json.NewDecoder(aiInvResp.Body).Decode(&aiMenu)
	for _, m := range aiMenu {
		if m["id"] == "food_jollof" {
			if m["in_stock"] != false {
				t.Errorf("toggled-off Jollof Rice should have in_stock=false, got %v", m["in_stock"])
			}
			if cat, _ := m["category"].(string); !strings.Contains(cat, "UNAVAILABLE") {
				t.Errorf("toggled-off Jollof Rice category missing UNAVAILABLE: %q", cat)
			}
		}
		if m["id"] == "bar_suya" && m["in_stock"] != true {
			t.Errorf("enabled Beef Suya should have in_stock=true, got %v", m["in_stock"])
		}
	}

	// Physical inventory stock remains untouched
	jollofRec, _ := db.GetInventoryItem("food_jollof")
	if jollofRec == nil || jollofRec.Quantity != 25 {
		t.Errorf("physical stock changed unexpectedly: %+v", jollofRec)
	}

	// Menu segments exclude toggled-off Jollof Rice while preserving Beef Suya
	segResp, _ := aiApp.Test(httptest.NewRequest("GET", "/api/v1/ai/menu-segments", nil))
	var segBody struct {
		Items []struct {
			Name string `json:"name"`
		} `json:"items"`
	}
	_ = json.NewDecoder(segResp.Body).Decode(&segBody)
	for _, s := range segBody.Items {
		if s.Name == "Jollof Rice" {
			t.Errorf("menu-segments should exclude toggled-off Jollof Rice")
		}
	}
}

func TestRefreshSessionEndpointIssuesValidToken(t *testing.T) {
	db := openTestSQLiteDB(t, "auth_refresh")
	ah := &AuthHandler{db: db}

	app := fiber.New()
	app.Use(func(c *fiber.Ctx) error {
		c.Locals("user_id", "emp_004")
		c.Locals("user_role", string(models.RoleSuperadmin))
		c.Locals("user_name", "Superadmin Root")
		return c.Next()
	})
	app.Post("/api/v1/auth/refresh", ah.RefreshSession)

	resp, err := app.Test(httptest.NewRequest("POST", "/api/v1/auth/refresh", nil))
	if err != nil {
		t.Fatalf("POST /auth/refresh: %v", err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("refresh status = %d, want 200", resp.StatusCode)
	}
	var out map[string]string
	_ = json.NewDecoder(resp.Body).Decode(&out)
	if strings.Count(out["token"], ".") != 2 {
		t.Errorf("expected valid JWT token, got %q", out["token"])
	}
}

