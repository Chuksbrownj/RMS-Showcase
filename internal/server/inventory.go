package server

import (
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type MenuSyncHook interface {
	OnMenuChanged()
}

type InventoryHandler struct {
	db           database.DB
	hub          *wshub.Hub
	menuSyncHook MenuSyncHook
}

func (h *InventoryHandler) SetMenuSyncHook(hook MenuSyncHook) {
	h.menuSyncHook = hook
}

func NewInventoryHandler(db database.DB, hub *wshub.Hub) *InventoryHandler {
	return &InventoryHandler{db: db, hub: hub}
}

func (h *InventoryHandler) List(c *fiber.Ctx) error {
	// Extract scope from context
	scope := middleware.GetScope(c)
	if scope == nil {
		return fiber.NewError(fiber.StatusUnauthorized, "no scope context")
	}

	workspace := scope.WorkspaceScope
	if scope.Role == models.RoleAIAssistant {
		if ws := c.Query("workspace_id"); ws != "" {
			workspace = ws
		}
	}

	// Use scope-aware query
	items, err := h.db.ListInventoryScoped(workspace, scope.IsKitchen)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "inventory could not be loaded")
	}

	// Format for AI Assistant
	if scope.Role == models.RoleAIAssistant {
		// The agent never reads settings, so the menu payload is its only
		// source of truth about the currency. Without it the model invents
		// one — it was quoting "$28" for a menu priced in naira.
		//
		// IMPORTANT: the prebuilt Rust agent deserialises this response into a
		// fixed struct `MenuItem { id, name, price, category, in_stock }` and
		// drops every other key. Verified empirically — extra fields such as
		// price_display/currency_symbol never reach the model. `category` is
		// therefore the only free-text field that survives, so the currency is
		// carried there on every item. (The agent does not echo category
		// strings verbatim — it invents its own section headings — so this is
		// safe to display to customers too.)
		money := ResolveCurrency(h.db, workspace)
		aiAvail := database.GetAIMenuAvailabilityMap(h.db)
		aiItems := aiMenuForWithAvailability(items, money, formatAvailableTablesNote(h.db), aiAvail)
		return c.JSON(aiItems)
	}

	return c.JSON(fiber.Map{"items": items})
}

func formatAvailableTablesNote(db database.DB) string {
	if db == nil {
		return ""
	}
	formatWs := func(ws string) string {
		_, tables, err := db.GetTables(ws)
		if err != nil || len(tables) == 0 {
			return "none"
		}
		seen := map[int]bool{}
		var nums []int
		for _, t := range tables {
			if t.TableNumber > 0 && !seen[t.TableNumber] {
				seen[t.TableNumber] = true
				nums = append(nums, t.TableNumber)
			}
		}
		if len(nums) == 0 {
			return "none"
		}
		for i := 0; i < len(nums); i++ {
			for j := i + 1; j < len(nums); j++ {
				if nums[j] < nums[i] {
					nums[i], nums[j] = nums[j], nums[i]
				}
			}
		}
		parts := make([]string, len(nums))
		for i, n := range nums {
			parts[i] = fmt.Sprintf("Table %d", n)
		}
		return strings.Join(parts, ", ")
	}
	return fmt.Sprintf("AVAILABLE TABLES: Restaurant=[%s]; Bar & Grill=[%s]. ", formatWs("RESTAURANT"), formatWs("BAR_GRILL"))
}

// aiMenuFor shapes the inventory rows into the payload the WhatsApp agent reads.
//
// This is separated from the handler because it encodes a contract with a
// compiled binary that cannot be seen from here: get one field's JSON type
// wrong and the HTTP call still returns 200 while the assistant reports an empty
// menu. Keeping it a pure function makes that contract testable.
//
// Contract, verified against the shipped agent:
//   - `price` is a JSON NUMBER in major units (naira), not a formatted string.
//   - `category` is free text and is the only field that survives the agent's
//     deserialisation, so it carries the currency and the side-of-house prompt.
//   - `in_stock` is a bool; raw ingredients are excluded entirely.
func aiMenuFor(items []models.InventoryRecord, money CurrencyInfo) []map[string]interface{} {
	return aiMenuForWithTables(items, money, "")
}

func menuAreaRank(area string) int {
	switch strings.ToUpper(strings.TrimSpace(area)) {
	case "RESTAURANT":
		return 0
	case "BAR & GRILL":
		return 1
	default:
		return 2
	}
}

func menuShelfRank(h menuHeading) int {
	switch strings.ToUpper(strings.TrimSpace(h.shelf)) {
	case "FOOD", "GRILL":
		return 0
	case "DRINK", "BAR":
		return 1
	default:
		return 2
	}
}

func aiMenuForWithTables(items []models.InventoryRecord, money CurrencyInfo, tablesNote string) []map[string]interface{} {
	return aiMenuForWithAvailability(items, money, tablesNote, nil)
}

func aiMenuForWithAvailability(items []models.InventoryRecord, money CurrencyInfo, tablesNote string, aiAvail map[string]bool) []map[string]interface{} {
	filtered := make([]models.InventoryRecord, 0, len(items))
	for _, item := range items {
		// Raw ingredients are stock, not menu. Quoting "Prime Beef Patty (180g)"
		// or "Artisan Brioche Buns" to a guest is nonsense, and was the most
		// visible sign that the AI was reading the whole stock ledger.
		if item.IsRawIngredient || strings.TrimSpace(item.Name) == "" {
			continue
		}
		filtered = append(filtered, item)
	}

	// Present Restaurant items strictly first, then Bar & Grill, then Exclusive,
	// ordered cleanly by shelf and culinary segment so the AI outputs Restaurant first.
	sort.SliceStable(filtered, func(i, j int) bool {
		hi := menuHeadingFor(filtered[i].EntityID, string(filtered[i].ProductGroup))
		hj := menuHeadingFor(filtered[j].EntityID, string(filtered[j].ProductGroup))
		if ai, aj := menuAreaRank(hi.area), menuAreaRank(hj.area); ai != aj {
			return ai < aj
		}
		if si, sj := menuShelfRank(hi), menuShelfRank(hj); si != sj {
			return si < sj
		}
		segi := ResolveDishSegment(filtered[i].Name, filtered[i].EntityID, string(filtered[i].ProductGroup), filtered[i].MenuSegment)
		segj := ResolveDishSegment(filtered[j].Name, filtered[j].EntityID, string(filtered[j].ProductGroup), filtered[j].MenuSegment)
		if ri, rj := models.SegmentDisplayRank(segi), models.SegmentDisplayRank(segj); ri != rj {
			return ri < rj
		}
		return strings.ToLower(strings.TrimSpace(filtered[i].Name)) < strings.ToLower(strings.TrimSpace(filtered[j].Name))
	})

	out := make([]map[string]interface{}, 0, len(filtered))
	for _, item := range filtered {
		// Stored in cents, quoted in major units (naira). The order catalog
		// bills the same way (cents/100), so the menu the agent reads matches —
		// 2200 cents is 22.00, not 2,200.
		major := float64(item.SellingPriceCents) / 100.0
		availableToday := true
		if aiAvail != nil {
			if flag, ok := aiAvail[item.ItemID]; ok {
				availableToday = flag
			}
		}
		effectiveStock := item.Quantity
		if !availableToday {
			effectiveStock = 0
		}

		// Preserve an item's effective availability for the AI tool: when SuperAdmin toggles
		// an item OFF for today, treat it as unavailable (in_stock: false, no TO ORDER line)
		// without changing physical inventory quantities.
		itemForCat := item
		itemForCat.Quantity = effectiveStock

		out = append(out, map[string]interface{}{
			"id":   item.ItemID,
			"name": item.Name,
			// MUST stay a JSON number.
			//
			// The agent's MenuItem.price is numeric. Sending a pre-formatted
			// string ("NGN 700.00") makes the whole array fail to parse, the tool
			// return zero items, and the assistant tell the customer it cannot
			// load the menu — while the HTTP call itself returns 200.
			"price":    major,
			"category": aiMenuCategoryForRecord(itemForCat, money, tablesNote, len(out) == 0),
			"in_stock": effectiveStock > 0,
			// Extra keys are dropped by the agent's struct; kept because a future
			// build may use them, and because they cost nothing.
			"in_stock_note": stockNote(effectiveStock),
		})
	}
	return out
}

// GetAIMenuSegments exposes lightweight item -> area/segment metadata for the
// local WhatsApp bridge so staff-configured sections are preserved reliably.
func (h *InventoryHandler) GetAIMenuSegments(c *fiber.Ctx) error {
	if h == nil || h.db == nil {
		return c.JSON(fiber.Map{"items": []interface{}{}})
	}
	items, err := h.db.ListInventoryScoped("", false)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "menu segments could not be loaded")
	}
	aiAvail := database.GetAIMenuAvailabilityMap(h.db)
	type segmentEntry struct {
		Name            string `json:"name"`
		Segment         string `json:"segment"`
		ExplicitSegment string `json:"explicit_segment,omitempty"`
		Area            string `json:"area"`
	}
	entries := make([]segmentEntry, 0, len(items))
	for _, item := range items {
		if item.IsRawIngredient || strings.TrimSpace(item.Name) == "" {
			continue
		}
		if flag, exists := aiAvail[item.ItemID]; exists && !flag {
			continue
		}
		hMeta := menuHeadingFor(item.EntityID, string(item.ProductGroup))
		explicit := models.NormalizeMenuSegment(item.MenuSegment)
		entries = append(entries, segmentEntry{
			Name:            strings.TrimSpace(item.Name),
			Segment:         ResolveDishSegment(item.Name, item.EntityID, string(item.ProductGroup), explicit),
			ExplicitSegment: explicit,
			Area:            hMeta.area,
		})
	}
	return c.JSON(fiber.Map{"items": entries})
}

func itemBelongsToWorkspaceMenu(item models.InventoryRecord, wsFilter string) bool {
	if item.IsRawIngredient || strings.TrimSpace(item.Name) == "" {
		return false
	}
	wsUpper := strings.ToUpper(strings.TrimSpace(wsFilter))
	if wsUpper == "" || wsUpper == "ALL" {
		return true
	}
	hMeta := menuHeadingFor(item.EntityID, string(item.ProductGroup))
	itemWs := strings.ToUpper(strings.TrimSpace(item.WorkspaceID))
	pg := strings.ToUpper(strings.TrimSpace(string(item.ProductGroup)))
	ent := strings.ToUpper(strings.TrimSpace(item.EntityID))
	isExclusive := hMeta.area == "EXCLUSIVE" || pg == string(models.ProductGroupStandard) || pg == "EXCLUSIVE" || ent == "KITCHEN"
	if isExclusive && itemWs == "" {
		return true
	}
	if wsUpper == string(models.WorkspaceBarGrill) {
		return itemWs == string(models.WorkspaceBarGrill) || hMeta.area == "BAR & GRILL"
	}
	if wsUpper == string(models.WorkspaceRestaurant) {
		return itemWs == string(models.WorkspaceRestaurant) || hMeta.area == "RESTAURANT"
	}
	return true
}

func notifyAIMenuChanged(hub *wshub.Hub) {
	if hub != nil {
		hub.BroadcastSettingsUpdated(map[string]interface{}{
			"ai_menu_availability_updated": true,
		})
	}
	go func() {
		client := &http.Client{Timeout: 1500 * time.Millisecond}
		_, _ = client.Post("http://127.0.0.1:3005/internal/menu-segments-refresh", "application/json", strings.NewReader("{}"))
	}()
}

// GetAIMenuAvailability returns the daily AI menu toggle list for SuperAdmin management
// across Restaurant and Bar & Grill workspaces.
func (h *InventoryHandler) GetAIMenuAvailability(c *fiber.Ctx) error {
	if h == nil || h.db == nil {
		return c.JSON(fiber.Map{"items": []interface{}{}})
	}
	items, err := h.db.ListInventoryScoped("", false)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "inventory could not be loaded")
	}
	aiAvail := database.GetAIMenuAvailabilityMap(h.db)
	wsFilter := strings.ToUpper(strings.TrimSpace(c.Query("workspace")))

	type aiMenuToggleItem struct {
		ID                string  `json:"id"`
		Name              string  `json:"name"`
		SellingPriceCents int64   `json:"selling_price_cents"`
		Quantity          float64 `json:"quantity"`
		ProductGroup      string  `json:"product_group"`
		EntityID          string  `json:"entity_id"`
		WorkspaceID       string  `json:"workspace_id"`
		Area              string  `json:"area"`
		Segment           string  `json:"segment"`
		Available         bool    `json:"ai_available"`
	}

	out := make([]aiMenuToggleItem, 0, len(items))
	for _, it := range items {
		if !itemBelongsToWorkspaceMenu(it, wsFilter) {
			continue
		}
		hMeta := menuHeadingFor(it.EntityID, string(it.ProductGroup))
		seg := ResolveDishSegment(it.Name, it.EntityID, string(it.ProductGroup), models.NormalizeMenuSegment(it.MenuSegment))
		avail := true
		if flag, ok := aiAvail[it.ItemID]; ok {
			avail = flag
		}
		out = append(out, aiMenuToggleItem{
			ID:                it.ItemID,
			Name:              strings.TrimSpace(it.Name),
			SellingPriceCents: it.SellingPriceCents,
			Quantity:          it.Quantity,
			ProductGroup:      string(it.ProductGroup),
			EntityID:          it.EntityID,
			WorkspaceID:       it.WorkspaceID,
			Area:              hMeta.area,
			Segment:           seg,
			Available:         avail,
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Area != out[j].Area {
			return menuAreaRank(out[i].Area) < menuAreaRank(out[j].Area)
		}
		if ri, rj := models.SegmentDisplayRank(out[i].Segment), models.SegmentDisplayRank(out[j].Segment); ri != rj {
			return ri < rj
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return c.JSON(fiber.Map{"items": out})
}

// SetAIMenuAvailability updates a single item's daily AI menu availability (SuperAdmin only).
func (h *InventoryHandler) SetAIMenuAvailability(c *fiber.Ctx) error {
	rawID, err := url.PathUnescape(c.Params("itemID"))
	if err != nil || strings.TrimSpace(rawID) == "" {
		rawID = c.Params("itemID")
	}
	itemID := strings.TrimSpace(rawID)
	if itemID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "item_id is required")
	}
	var req struct {
		Available bool `json:"available"`
	}
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}
	actor, _ := c.Locals("user_name").(string)
	if actor == "" {
		actor, _ = c.Locals("user_id").(string)
	}
	if err := database.SetAIMenuItemAvailability(h.db, itemID, req.Available, actor); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to update AI menu availability")
	}
	notifyAIMenuChanged(h.hub)
	if h.menuSyncHook != nil {
		h.menuSyncHook.OnMenuChanged()
	}
	return c.JSON(fiber.Map{"status": "ok", "item_id": itemID, "ai_available": req.Available})
}

// BulkSetAIMenuAvailability enables or disables multiple items in a workspace menu at once (SuperAdmin only).
func (h *InventoryHandler) BulkSetAIMenuAvailability(c *fiber.Ctx) error {
	var req struct {
		ItemIDs   []string `json:"item_ids"`
		Workspace string   `json:"workspace"`
		Available bool     `json:"available"`
	}
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}
	ids := req.ItemIDs
	if len(ids) == 0 {
		items, err := h.db.ListInventoryScoped("", false)
		if err != nil {
			return fiber.NewError(fiber.StatusInternalServerError, "inventory could not be loaded")
		}
		for _, it := range items {
			if itemBelongsToWorkspaceMenu(it, req.Workspace) {
				ids = append(ids, it.ItemID)
			}
		}
	}
	actor, _ := c.Locals("user_name").(string)
	if actor == "" {
		actor, _ = c.Locals("user_id").(string)
	}
	if err := database.SetAIMenuBulkAvailability(h.db, ids, req.Available, actor); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to update AI menu availability")
	}
	notifyAIMenuChanged(h.hub)
	if h.menuSyncHook != nil {
		h.menuSyncHook.OnMenuChanged()
	}
	return c.JSON(fiber.Map{"status": "ok", "count": len(ids), "ai_available": req.Available})
}

func (h *InventoryHandler) Upsert(c *fiber.Ctx) error {
	var item models.InventoryRecord
	if err := c.BodyParser(&item); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid inventory payload")
	}
	item.MenuSegment = models.NormalizeMenuSegment(item.MenuSegment)
	paramID := c.Params("itemID")
	if item.ItemID == "" {
		item.ItemID = paramID
	}
	if item.ItemID != paramID {
		return fiber.NewError(fiber.StatusBadRequest, "item ID mismatch")
	}

	// GAP-B4: Enforce workspace isolation on inventory upsert.
	// A scoped user may only manage items whose product_group corresponds to
	// their workspace, or EXCLUSIVE items (which are shared across workspaces).
	// Global users (IsGlobal=true) are unrestricted.
	scope := middleware.GetScope(c)
	if scope != nil && !scope.IsGlobal && !scope.IsKitchen && scope.WorkspaceScope != "" {
		pg := string(item.ProductGroup)
		valid := false
		if pg == string(models.ProductGroupRawIngredients) || pg == string(models.ProductGroupStandard) || pg == "EXCLUSIVE" {
			valid = true
		} else if scope.WorkspaceScope == string(models.WorkspaceRestaurant) {
			if pg == string(models.ProductGroupFood) || pg == string(models.ProductGroupDrinks) {
				valid = true
			}
		} else if scope.WorkspaceScope == string(models.WorkspaceBarGrill) {
			if pg == string(models.ProductGroupBar) || pg == string(models.ProductGroupGrill) || pg == string(models.ProductGroupDrinks) {
				valid = true
			}
		}

		if !valid {
			return fiber.NewError(fiber.StatusForbidden,
				"access denied: cannot manage inventory items outside your workspace's product group")
		}
	}

	if scope != nil && scope.WorkspaceScope != "" && item.WorkspaceID == "" {
		pg := string(item.ProductGroup)
		if pg != string(models.ProductGroupStandard) && pg != "EXCLUSIVE" && item.EntityID != "KITCHEN" && item.EntityID != "EXCLUSIVE" {
			item.WorkspaceID = scope.WorkspaceScope
		}
	}

	if err := h.db.UpsertInventory(item); err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, "inventory could not be saved: "+err.Error())
	}

	if scope != nil {
		actor := scope.UserName
		if actor == "" {
			actor = "System"
		}
		details := fmt.Sprintf(`{"module":"Inventory [Inventory]","target_entity":"Item: %s","name":"%s","quantity":%.2f,"context":"Updated inventory qty"}`, item.Name, item.Name, item.Quantity)
		go h.db.RecordAuditLog(scope.UserID, actor, scope.WorkspaceScope, "INVENTORY_ADJUSTMENT", details, "HIGH")
	}

	h.hub.BroadcastInventoryUpdated(item)
	if h.menuSyncHook != nil {
		h.menuSyncHook.OnMenuChanged()
	}

	return c.Status(fiber.StatusOK).JSON(item)
}

func (h *InventoryHandler) Delete(c *fiber.Ctx) error {
	itemID := c.Params("itemID")
	scope := middleware.GetScope(c)

	existing, _ := h.db.GetInventoryItem(itemID)
	if existing != nil && scope != nil && (scope.WorkspaceScope == string(models.WorkspaceRestaurant) || scope.WorkspaceScope == string(models.WorkspaceBarGrill)) {
		// Prevent deleting an item that strictly belongs to the other workspace
		if existing.WorkspaceID != "" && existing.WorkspaceID != scope.WorkspaceScope {
			return fiber.NewError(fiber.StatusForbidden, "access denied: cannot delete inventory items belonging to another workspace")
		}
		// If deleting a shared (STANDARD / EXCLUSIVE / KITCHEN) item from one workspace,
		// re-scope it to the other workspace so the other workspace's inventory is unaffected.
		isShared := existing.WorkspaceID == "" && (existing.ProductGroup == models.ProductGroupStandard || string(existing.ProductGroup) == "EXCLUSIVE" || existing.EntityID == "KITCHEN")
		if isShared {
			updated := *existing
			if scope.WorkspaceScope == string(models.WorkspaceBarGrill) {
				updated.WorkspaceID = string(models.WorkspaceRestaurant)
				updated.EntityID = "RESTAURANT"
				updated.ProductGroup = models.ProductGroupFood
			} else {
				updated.WorkspaceID = string(models.WorkspaceBarGrill)
				updated.EntityID = "GRILL"
				updated.ProductGroup = models.ProductGroupGrill
			}
			if err := h.db.UpsertInventory(updated); err != nil {
				return fiber.NewError(fiber.StatusInternalServerError, "inventory item could not be updated")
			}
			actor := scope.UserName
			if actor == "" {
				actor = "System"
			}
			go h.db.RecordAuditLog(scope.UserID, actor, scope.WorkspaceScope, "INVENTORY_DELETED", fmt.Sprintf(`{"module":"Inventory [Inventory]","target_entity":"Item: %s","itemId":"%s","context":"Removed shared item from %s workspace"}`, itemID, itemID, scope.WorkspaceScope), "HIGH")
			h.hub.BroadcastInventoryUpdated(updated)
			return c.SendStatus(fiber.StatusNoContent)
		}
	}

	if err := h.db.DeleteInventory(itemID); err != nil {
		return fiber.NewError(fiber.StatusNotFound, "inventory item could not be deleted")
	}

	if scope != nil {
		actor := scope.UserName
		if actor == "" {
			actor = "System"
		}
		go h.db.RecordAuditLog(scope.UserID, actor, scope.WorkspaceScope, "INVENTORY_DELETED", fmt.Sprintf(`{"module":"Inventory [Inventory]","target_entity":"Item: %s","itemId":"%s","context":"Deleted inventory item"}`, itemID, itemID), "HIGH")
	}

	h.hub.BroadcastInventoryUpdated(fiber.Map{"deleted_item_id": itemID})
	if h.menuSyncHook != nil {
		h.menuSyncHook.OnMenuChanged()
	}

	return c.SendStatus(fiber.StatusNoContent)
}

type spoilageRequest struct {
	ItemID      string  `json:"item_id"`
	Quantity    float64 `json:"quantity"`
	Reason      string  `json:"reason"`
	OverridePIN string  `json:"override_pin"`
}

func (h *InventoryHandler) RecordSpoilage(c *fiber.Ctx) error {
	var req spoilageRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid spoilage payload")
	}

	if req.ItemID == "" || req.Quantity <= 0 {
		return fiber.NewError(fiber.StatusBadRequest, "item_id and positive quantity are required")
	}
	if req.OverridePIN == "" {
		return fiber.NewError(fiber.StatusUnauthorized, "Manager override PIN required")
	}

	// Validate the PIN against staff database
	managerID, err := h.db.AuthenticateByPin("", req.OverridePIN)
	if err != nil || managerID == "" {
		return fiber.NewError(fiber.StatusUnauthorized, "Invalid manager PIN")
	}

	// Extract role from the authenticated manager token (format is ID:Role)
	parts := strings.SplitN(managerID, ":", 2)
	staffID := managerID
	if len(parts) == 2 {
		staffID = parts[0]
		mgrRole := parts[1]
		if mgrRole != string(models.RoleAdmin) && mgrRole != string(models.RoleManager) && mgrRole != "SUPERADMIN" {
			return fiber.NewError(fiber.StatusUnauthorized, "PIN holder role not authorized for spoilage")
		}
	}

	// Deduct from inventory
	deductions := []database.StockDeduction{
		{ItemID: req.ItemID, Quantity: req.Quantity},
	}
	if err := h.db.DeductInventoryBatch(deductions); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to deduct inventory: "+err.Error())
	}

	// Log to audit logs
	scope := middleware.GetScope(c)
	workspaceScope := ""
	if scope != nil {
		workspaceScope = scope.WorkspaceScope
	}

	actor := staffID
	if len(parts) == 2 && scope != nil {
		// Attempt to use the logged in user name if available, otherwise fallback
		actor = scope.UserName
	}
	if actor == "" {
		actor = "System"
	}
	details := fmt.Sprintf(`{"module":"Inventory [Inventory]","target_entity":"Item: %s","itemId":"%s","quantity":%.2f,"reason":"%s","context":"Logged spoilage"}`, req.ItemID, req.ItemID, req.Quantity, req.Reason)
	go h.db.RecordAuditLog(staffID, actor, workspaceScope, "INVENTORY_SPOILAGE", details, "HIGH")

	// Broadcast update so the UI refreshes
	// We just fetch the updated item to broadcast it
	items, _ := h.db.ListInventory()
	for _, item := range items {
		if item.ItemID == req.ItemID {
			h.hub.BroadcastInventoryUpdated(item)
			break
		}
	}

	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "success", "message": "Spoilage logged successfully"})
}
