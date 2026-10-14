package orders

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/printer"
	"github.com/officialmsc/rms/internal/security"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

var idempotencyCache sync.Map

// generateShortID returns a 6-character uppercase alphanumeric string.
func generateShortID() string {
	const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
	var sb strings.Builder
	for i := 0; i < 6; i++ {
		sb.WriteByte(chars[rand.Intn(len(chars))])
	}
	return sb.String()
}

type Handler struct {
	service  *OrderService
	security *security.SecurityService
	hub      *wshub.Hub
	printer  *printer.Router
	db       database.DB
}

func NewHandler(
	svc *OrderService,
	sec *security.SecurityService,
	hub *wshub.Hub,
	pr *printer.Router,
	db database.DB,
) *Handler {
	return &Handler{
		service:  svc,
		security: sec,
		hub:      hub,
		printer:  pr,
		db:       db,
	}
}

func getTaxRate(db database.DB, workspaceID string) float64 {
	settings, err := db.GetSettingsScoped(workspaceID)
	if err != nil || settings == nil {
		return 0.0
	}

	// The frontend saves settings as: key="taxes" value={"globalTaxRate": 5.0}
	// It also sends a flat key "tax_rate" string. Check both.

	// 1. Try nested taxes.globalTaxRate (primary path)
	if taxesRaw, ok := settings["taxes"]; ok {
		if taxesMap, ok := taxesRaw.(map[string]interface{}); ok {
			if tr, ok := taxesMap["globalTaxRate"]; ok {
				switch v := tr.(type) {
				case float64:
					return v / 100.0
				case int:
					return float64(v) / 100.0
				case string:
					if f, err := strconv.ParseFloat(v, 64); err == nil {
						return f / 100.0
					}
				}
			}
		}
	}

	// 2. Try flat "tax_rate" key (legacy/secondary path)
	if tr, ok := settings["tax_rate"]; ok {
		switch v := tr.(type) {
		case float64:
			return v / 100.0
		case string:
			if f, err := strconv.ParseFloat(v, 64); err == nil {
				return f / 100.0
			}
		}
	}

	// 3. Try flat "globalTaxRate" key
	if tr, ok := settings["globalTaxRate"]; ok {
		switch v := tr.(type) {
		case float64:
			return v / 100.0
		case string:
			if f, err := strconv.ParseFloat(v, 64); err == nil {
				return f / 100.0
			}
		}
	}

	return 0.0 // Default to 0% - no tax if not configured
}

func (h *Handler) AppendToOrder(c *fiber.Ctx) error {
	orderID := c.Params("orderID")
	if orderID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "orderID is required")
	}

	var req models.CreateOrderRequest // We can reuse CreateOrderRequest for appending items
	if err := json.Unmarshal(c.Body(), &req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
	}
	for index := range req.Items {
		sanitized, err := h.security.SanitizePayload([]byte(req.Items[index].Notes))
		if err != nil {
			return fiber.NewError(fiber.StatusBadRequest, "payload rejected by security layer")
		}
		req.Items[index].Notes = string(sanitized)

		if req.Items[index].Discount > 0 {
			if roleStr, ok := c.Locals("user_role").(string); ok && strings.ToUpper(roleStr) == "STAFF" {
				return fiber.NewError(fiber.StatusForbidden, "Staff members are not authorized to apply manual discounts.")
			}
		}
	}

	if req.IdempotencyKey != "" {
		cacheKey := string(req.WorkspaceID) + ":" + req.IdempotencyKey

		// In-memory atomic lock (prevents concurrent identical requests)
		if _, loaded := idempotencyCache.LoadOrStore(cacheKey, "PROCESSING"); loaded {
			// If it's already processing or done, check DB. If DB has it, return it.
			if dbResponse, err := h.db.GetIdempotencyResponse(cacheKey); err == nil {
				c.Set("Content-Type", "application/json")
				return c.Send(dbResponse)
			}
			return fiber.NewError(fiber.StatusConflict, "Request is currently being processed")
		}
		defer idempotencyCache.Delete(cacheKey)

		// SQLite-backed check (survives restarts)
		if dbResponse, err := h.db.GetIdempotencyResponse(cacheKey); err == nil {
			c.Set("Content-Type", "application/json")
			return c.Send(dbResponse)
		}
	}
	// Normalize numeric table IDs from the frontend (e.g. "5" -> "tbl_05")
	if tblNum, err := strconv.Atoi(req.TableID); err == nil {
		req.TableID = fmt.Sprintf("tbl_%02d", tblNum)
	}

	isWalkInTable := strings.HasPrefix(strings.ToLower(req.TableID), "walk-in") || strings.ToLower(req.TableID) == "takeout"
	if req.OrderType == "WALK_IN" && !isWalkInTable {
		return fiber.NewError(fiber.StatusBadRequest, "WALK_IN orders cannot be assigned to a physical table")
	}
	if req.OrderType == "DINE_IN" && (req.TableID == "" || isWalkInTable) {
		return fiber.NewError(fiber.StatusBadRequest, "DINE_IN orders require a valid physical table ID")
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, "order not found")
	}

	// Validate workspace access: user must be able to access the order's workspace
	if order.WorkspaceID != "" {
		if err := middleware.ValidateWorkspaceAccess(c, string(order.WorkspaceID)); err != nil {
			return err
		}
	}

	prevItemCount := len(order.Items)

	updatedOrder, newSubTickets, err := h.service.AppendItemsToOrder(order, req.Items, getTaxRate(h.db, string(order.WorkspaceID)))
	if err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
	}

	// Reserve stock for just the newly appended lines, atomically with the order row.
	// If another terminal sold the last unit milliseconds before this request, reject
	// before persisting anything so the order row and KDS tickets never describe stock
	// that is no longer available.
	addedItems := updatedOrder.Items[prevItemCount:]
	if err := h.persistOrderAtomic(updatedOrder, addedItems, req.DeferInventory); err != nil {
		return err
	}

	scope := middleware.GetScope(c)
	if scope != nil {
		go h.db.RecordAuditLog(scope.UserID, scope.UserName, scope.WorkspaceScope, "ORDER_APPENDED", fmt.Sprintf(`{"module":"Orders [POS]","target_entity":"Order %s","context":"Added %d items to order"}`, updatedOrder.OrderID, len(addedItems)), "LOW")
		for _, item := range addedItems {
			if item.Discount > 0 {
				go h.db.RecordAuditLog(scope.UserID, scope.UserName, scope.WorkspaceScope, "DISCOUNT", fmt.Sprintf(`{"module":"Orders [POS]","target_entity":"Order %s","order_id":"%s", "itemId":"%s", "discountValue":%.2f, "context":"Manual item discount"}`, updatedOrder.OrderID, updatedOrder.OrderID, item.ItemID, item.Discount), "LOW")
			}
		}
	}

	for _, st := range newSubTickets {
		h.hub.BroadcastKDSNewSubticket(st.EntityID, st)

		go func(ticket models.SubTicket) {
			if err := h.printer.PrintSubTicket(ticket); err != nil {
				log.Printf("[ORDER] print failed for new sub-ticket %s: %v", ticket.SubTicketID, err)
			}
		}(st)
	}

	h.broadcastStockDeductions(addedItems)

	h.hub.BroadcastOrderUpdated(order.OrderID, "ORDER_APPENDED")

	responseBytes, _ := json.Marshal(updatedOrder)
	if req.IdempotencyKey != "" {
		cacheKey := string(req.WorkspaceID) + ":" + req.IdempotencyKey
		_ = h.db.SaveIdempotencyResponse(cacheKey, responseBytes)
	}

	c.Set("Content-Type", "application/json")
	return c.Send(responseBytes)
}

func (h *Handler) UpdateOrderItems(c *fiber.Ctx) error {
	orderID := c.Params("orderID")
	if orderID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "orderID is required")
	}

	var req models.CreateOrderRequest // We reuse CreateOrderRequest for the new updated full cart
	if err := json.Unmarshal(c.Body(), &req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
	}
	for index := range req.Items {
		sanitized, err := h.security.SanitizePayload([]byte(req.Items[index].Notes))
		if err != nil {
			return fiber.NewError(fiber.StatusBadRequest, "payload rejected by security layer")
		}
		req.Items[index].Notes = string(sanitized)

		if req.Items[index].Discount > 0 {
			if roleStr, ok := c.Locals("user_role").(string); ok && strings.ToUpper(roleStr) == "STAFF" {
				return fiber.NewError(fiber.StatusForbidden, "Staff members are not authorized to apply manual discounts.")
			}
		}
	}

	if req.IdempotencyKey != "" {
		cacheKey := string(req.WorkspaceID) + ":" + req.IdempotencyKey

		if _, loaded := idempotencyCache.LoadOrStore(cacheKey, "PROCESSING"); loaded {
			if dbResponse, err := h.db.GetIdempotencyResponse(cacheKey); err == nil {
				c.Set("Content-Type", "application/json")
				return c.Send(dbResponse)
			}
			return fiber.NewError(fiber.StatusConflict, "Request is currently being processed")
		}
		defer idempotencyCache.Delete(cacheKey)

		if dbResponse, err := h.db.GetIdempotencyResponse(cacheKey); err == nil {
			c.Set("Content-Type", "application/json")
			return c.Send(dbResponse)
		}
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, "order not found")
	}

	if order.WorkspaceID != "" {
		if err := middleware.ValidateWorkspaceAccess(c, string(order.WorkspaceID)); err != nil {
			return err
		}
	}

	updatedOrder, _, diffItems, err := h.service.UpdateOrderItems(order, req.Items, getTaxRate(h.db, string(order.WorkspaceID)))
	if err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
	}

	if err := h.persistOrderAtomic(updatedOrder, diffItems, req.DeferInventory); err != nil {
		return err
	}

	scope := middleware.GetScope(c)
	if scope != nil {
		for _, diff := range diffItems {
			if diff.Quantity < 0 {
				go h.db.RecordAuditLog(scope.UserID, scope.UserName, scope.WorkspaceScope, "VOID", fmt.Sprintf(`{"module":"Orders [POS]","target_entity":"Order %s","order_id":"%s", "itemId":"%s", "name":"%s", "quantity":%d, "context":"Removed from order"}`, orderID, orderID, diff.ItemID, diff.Name, -diff.Quantity), "HIGH")
			}
		}
	}

	// Automatic printing/broadcasting is disabled here.
	// The frontend explicitly calls /api/v1/kitchen/print to handle KDS/Hardware printing with fallback logic.

	if !req.DeferInventory { h.broadcastStockDeductions(diffItems) }

	h.hub.BroadcastOrderUpdated(order.OrderID, "ORDER_ITEMS_UPDATED")

	responseBytes, _ := json.Marshal(updatedOrder)
	if req.IdempotencyKey != "" {
		cacheKey := string(req.WorkspaceID) + ":" + req.IdempotencyKey
		_ = h.db.SaveIdempotencyResponse(cacheKey, responseBytes)
	}

	c.Set("Content-Type", "application/json")
	return c.Send(responseBytes)
}

func (h *Handler) CreateOrder(c *fiber.Ctx) error {
	// Strict Backend Middleware Gating: Ensure the user still has an active shift
	userID, ok := c.Locals("user_id").(string)
	if !ok || userID == "" {
		return fiber.NewError(fiber.StatusUnauthorized, "invalid session identity")
	}

	roleStr, _ := c.Locals("user_role").(string)
	roleUpper := strings.ToUpper(roleStr)
	if roleUpper != string(models.RoleAdmin) && roleUpper != string(models.RoleSuperadmin) && roleUpper != string(models.RoleAIAssistant) && userID != "system_bypass" {
		shift, err := h.db.GetActiveShift(userID)
		if err != nil || shift == nil {
			// Returning 401 triggers the frontend's api.js to auto-logout the user and clear the session
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
				"error":   "Shift Ended",
				"message": "You have clocked out. You cannot create orders until you clock back in.",
			})
		}
	}

	var req models.CreateOrderRequest
	if err := json.Unmarshal(c.Body(), &req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
	}
	for index := range req.Items {
		if req.Items[index].ItemID == "" && req.Items[index].ItemIDAlt != "" {
			req.Items[index].ItemID = req.Items[index].ItemIDAlt
		}
		sanitized, err := h.security.SanitizePayload([]byte(req.Items[index].Notes))
		if err != nil {
			return fiber.NewError(fiber.StatusBadRequest, "payload rejected by security layer")
		}
		req.Items[index].Notes = string(sanitized)

		if req.Items[index].Discount > 0 {
			if roleStr, ok := c.Locals("user_role").(string); ok && strings.ToUpper(roleStr) == "STAFF" {
				return fiber.NewError(fiber.StatusForbidden, "Staff members are not authorized to apply manual discounts.")
			}
		}
	}

	// Use workspace_id from request body, fallback to JWT context
	if req.WorkspaceID == "" {
		if wsID := c.Locals("workspace_id"); wsID != nil {
			req.WorkspaceID = models.WorkspaceID(wsID.(string))
		}
	}

	// Security Point 7: Enforce that identity comes from the authentication context.
	// Client-supplied fields must not override the actual authenticated user.
	if userName, ok := c.Locals("user_name").(string); ok && userName != "" {
		req.WaiterName = userName
	}

	// Hard reject: orders must target a specific workspace.
	// Empty workspace_id means the user is in the consolidated "All" view —
	// creating orders there would produce unassigned ghost orders that
	// bypass workspace scoping and corrupt dashboard statistics.
	// Exception: the WhatsApp AI assistant is authenticated over loopback with
	// no workspace in its context. Its orders default to RESTAURANT so they
	// behave like any other dine-in order (pending bill, KDS, printing).
	wsUpper := strings.ToUpper(strings.TrimSpace(string(req.WorkspaceID)))
	if wsUpper == "" || wsUpper == "ALL" {
		if roleStr, ok := c.Locals("user_role").(string); ok && roleStr == string(models.RoleAIAssistant) {
			req.WorkspaceID = models.WorkspaceRestaurant
			wsUpper = string(models.WorkspaceRestaurant)
		} else {
			return fiber.NewError(fiber.StatusBadRequest, "orders cannot be created in the consolidated 'All' workspace view — please switch to a specific workspace first")
		}
	}

	// Validate workspace access using scope
	scope := middleware.GetScope(c)
	if scope != nil && req.WorkspaceID != "" {
		if !scope.CanAccessWorkspace(string(req.WorkspaceID)) {
			return fiber.NewError(fiber.StatusForbidden, "access denied to this workspace")
		}
	}

	// AI Compatibility: Extract idempotency key from headers if missing from body
	if req.IdempotencyKey == "" {
		if val := c.Get("Idempotency-Key"); val != "" {
			req.IdempotencyKey = val
		} else if val := c.Get("X-Tool-Call-ID"); val != "" {
			req.IdempotencyKey = val
		} else if val := c.Get("X-Message-ID"); val != "" {
			req.IdempotencyKey = val
		}
	}

	if req.IdempotencyKey != "" {
		cacheKey := string(req.WorkspaceID) + ":" + req.IdempotencyKey

		// In-memory atomic lock (prevents concurrent identical requests)
		if _, loaded := idempotencyCache.LoadOrStore(cacheKey, "PROCESSING"); loaded {
			// If it's already processing or done, check DB. If DB has it, return it.
			if dbResponse, err := h.db.GetIdempotencyResponse(cacheKey); err == nil {
				c.Set("Content-Type", "application/json")
				return c.Send(dbResponse)
			}
			return fiber.NewError(fiber.StatusConflict, "Request is currently being processed")
		}
		defer idempotencyCache.Delete(cacheKey)

		// SQLite-backed check (survives restarts)
		if dbResponse, err := h.db.GetIdempotencyResponse(cacheKey); err == nil {
			c.Set("Content-Type", "application/json")
			return c.Send(dbResponse)
		}
	}
	// Normalize numeric table IDs from the frontend (e.g. "5" -> "tbl_05")
	if tblNum, err := strconv.Atoi(req.TableID); err == nil {
		req.TableID = fmt.Sprintf("tbl_%02d", tblNum)
	}

	// AI Compatibility: the agent speaks in human table labels ("Table 2",
	// "2", "table 02"). Resolve those to a real table row so the DINE_IN
	// validation below passes and Pending Bills can group by table. Prefer an
	// exact ID match first; fall back to matching by table number.
	if roleStr, ok := c.Locals("user_role").(string); ok && roleStr == string(models.RoleAIAssistant) && req.TableID != "" {
		if _, tblErr := h.db.GetTable(req.TableID); tblErr != nil {
			if _, tables, listErr := h.db.GetTables(string(req.WorkspaceID)); listErr == nil {
				numStr := strings.TrimSpace(strings.ToLower(req.TableID))
				numStr = strings.TrimPrefix(numStr, "table ")
				numStr = strings.TrimPrefix(numStr, "table")
				if n, convErr := strconv.Atoi(numStr); convErr == nil {
					for _, t := range tables {
						if t.TableNumber == n {
							req.TableID = t.ID
							if req.TableLabel == "" {
								req.TableLabel = fmt.Sprintf("Table %02d", t.TableNumber)
							}
							break
						}
					}
				}
			}
		}
	}

	isWalkInTable := strings.HasPrefix(strings.ToLower(req.TableID), "walk-in") || strings.ToLower(req.TableID) == "takeout"
	if req.OrderType == "WALK_IN" && req.TableID != "" && !isWalkInTable {
		return fiber.NewError(fiber.StatusBadRequest, "WALK_IN orders cannot be assigned to a physical table")
	}
	if req.OrderType == "DINE_IN" && (req.TableID == "" || isWalkInTable) {
		return fiber.NewError(fiber.StatusBadRequest, "DINE_IN orders require a valid physical table ID")
	}
	if req.OrderType == "DINE_IN" {
		// Only block if staff has manually locked this table (status = OCCUPIED).
		// Multiple simultaneous orders on the same table are allowed.
		tbl, tblErr := h.db.GetTable(req.TableID)
		if tblErr != nil {
			return fiber.NewError(fiber.StatusBadRequest, "Table not found")
		}
		if tbl.WorkspaceID != string(req.WorkspaceID) {
			return fiber.NewError(fiber.StatusBadRequest, "Table does not belong to the requested workspace")
		}
		if tbl.Status == "OCCUPIED" {
			return fiber.NewError(fiber.StatusConflict, "Table is manually locked — unlock it before placing new orders")
		}
		// Auto-resolve table_label from DB if frontend didn't provide one
		if req.TableLabel == "" && tbl.TableNumber > 0 {
			req.TableLabel = fmt.Sprintf("Table %02d", tbl.TableNumber)
		}
	}

	order, err := h.service.CreateOrder(req, getTaxRate(h.db, string(req.WorkspaceID)))
	if err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
	}

	if scope != nil {
		go h.db.RecordAuditLog(scope.UserID, scope.UserName, scope.WorkspaceScope, "ORDER_CREATED", fmt.Sprintf(`{"module":"Orders [POS]","target_entity":"Order %s","context":"Created order for table %s"}`, order.OrderID, order.TableID), "LOW")
		for _, item := range order.Items {
			if item.Discount > 0 {
				go h.db.RecordAuditLog(scope.UserID, scope.UserName, scope.WorkspaceScope, "DISCOUNT", fmt.Sprintf(`{"module":"Orders [POS]","target_entity":"Order %s","order_id":"%s", "itemId":"%s", "discountValue":%.2f, "context":"Manual item discount"}`, order.OrderID, order.OrderID, item.ItemID, item.Discount), "LOW")
			}
		}
	}

	// Persist the order and reserve stock atomically if not deferred
	if err := h.persistOrderAtomic(order, order.Items, req.DeferInventory); err != nil {
		return err
	}

	// Automatic printing/broadcasting is disabled here.
	// The frontend explicitly calls /api/v1/kitchen/print to handle KDS/Hardware printing with fallback logic.

	// AI-created orders have no POS terminal behind them to run that
	// dispatch, so the backend does the kitchen leg work itself: tag items
	// with their catalog entity/product group, then route kitchen-fulfilled
	// items (the "exclusive" menu) to the KITCHEN station — sub-ticket on
	// the order, live KDS broadcast, and a kitchen printer run.
	if roleStr, ok := c.Locals("user_role").(string); ok && roleStr == string(models.RoleAIAssistant) {
		if req.Source == "" {
			req.Source = models.SourceWhatsAppMiniApp
			order.Source = req.Source
		}
		for i := range order.Items {
			it := &order.Items[i]
			if it.ProductGroup == "" || it.EntityID == "" {
				if inv, invErr := h.db.GetInventoryItem(it.ItemID); invErr == nil {
					if it.ProductGroup == "" {
						it.ProductGroup = inv.ProductGroup
					}
					if it.EntityID == "" {
						it.EntityID = models.EntityID(inv.EntityID)
					}
				}
			}
		}
		h.dispatchAIOrderToKitchen(order)
	}

	if !req.DeferInventory { h.broadcastStockDeductions(order.Items) }

	// Create and broadcast Incoming Order Notification
	incomingNotif := models.Notification{
		ID:            uuid.NewString(),
		Type:          "order",
		Message:       fmt.Sprintf("New order #%s received", order.OrderID),
		TargetID:      order.OrderID,
		ActionContext: "view_pending_order",
		WorkspaceID:   string(order.WorkspaceID),
		Severity:      "INFO",
	}
	if err := h.db.AddNotification(&incomingNotif); err == nil {
		h.hub.BroadcastNotification(incomingNotif, "")
	} else {
		log.Printf("[ORDER] Failed to persist incoming order notification: %v", err)
	}

	responseBytes, _ := json.Marshal(order)
	if req.IdempotencyKey != "" {
		cacheKey := string(req.WorkspaceID) + ":" + req.IdempotencyKey
		_ = h.db.SaveIdempotencyResponse(cacheKey, responseBytes)
	}

	c.Set("Content-Type", "application/json")
	return c.Status(fiber.StatusCreated).Send(responseBytes)
}

// dispatchAIOrderToKitchen routes kitchen-fulfilled items (product groups
// EXCLUSIVE/STANDARD — the shared "exclusive" menu) of an AI-created order to
// the KITCHEN station: it appends a pending sub-ticket to the order, persists
// it, broadcasts it to live KDS screens and queues a kitchen printer run.
// This mirrors what the POS frontend does via /api/v1/kitchen/print, which AI
// orders have no terminal to call.
func (h *Handler) dispatchAIOrderToKitchen(order *models.MasterOrder) {
	kitchenItems := make([]models.OrderItem, 0, len(order.Items))
	for _, it := range order.Items {
		pg := strings.ToUpper(string(it.ProductGroup))
		if pg == "EXCLUSIVE" || pg == "STANDARD" {
			kitchenItems = append(kitchenItems, it)
		}
	}
	if len(kitchenItems) == 0 {
		return
	}

	st := models.SubTicket{
		SubTicketID:     fmt.Sprintf("sub_%s", generateShortID()),
		ParentOrderID:   order.OrderID,
		TableID:         order.TableID,
		TableLabel:      order.TableLabel,
		OrderNumber:     order.OrderNumber,
		OriginWorkspace: order.WorkspaceID,
		EntityID:        models.EntityKitchen,
		Items:           kitchenItems,
		Status:          models.SubTicketPending,
		CreatedAt:       time.Now(),
	}
	order.SubTickets = append(order.SubTickets, st)

	if err := h.db.PersistOrder(order); err != nil {
		log.Printf("[ORDER] AI order %s: failed to persist kitchen sub-ticket: %v", order.OrderID, err)
	}

	h.hub.BroadcastKDSNewSubticket(models.EntityKitchen, st)
	if err := h.printer.PrintSubTicket(st); err != nil {
		log.Printf("[ORDER] AI order %s: kitchen print failed for sub-ticket %s: %v", order.OrderID, st.SubTicketID, err)
	}
	log.Printf("[ORDER] AI order %s: dispatched %d kitchen item(s) to KDS/printer (sub-ticket %s)", order.OrderID, len(kitchenItems), st.SubTicketID)
}

// persistOrderAtomic writes the order and reserves inventory for the given lines in a
// single database transaction, so a failed persist can never leave a ghost stock
// deduction behind. When any line cannot be fully covered — e.g. another terminal sold
// the last unit between the UI render and this request — it returns a 409 Conflict
// with a clear message so the frontend can refresh availability and let the waiter
// adjust the order.
func (h *Handler) persistOrderAtomic(order *models.MasterOrder, items []models.OrderItem, deferInventory bool) error {
	if deferInventory {
		if err := h.db.PersistOrder(order); err != nil {
			return err
		}
		return nil
	}

	order.InventoryDeducted = true
	deductions := make([]database.StockDeduction, 0, len(items))
	names := make(map[string]string, len(items))
	for _, it := range items {
		if it.Name != "" {
			names[it.ItemID] = it.Name
		}

		invRecord, err := h.db.GetInventoryItem(it.ItemID)
		if err != nil {
			// If not found in inventory, just fallback to standard 1:1 deduction
			// (or the DB will reject it anyway if stock is missing).
			deductions = append(deductions, database.StockDeduction{ItemID: it.ItemID, Quantity: float64(it.Quantity)})
			continue
		}

		if invRecord.RecipeJSON != "" && invRecord.RecipeJSON != "{}" && invRecord.RecipeJSON != "[]" {
			var recipe map[string]float64
			if err := json.Unmarshal([]byte(invRecord.RecipeJSON), &recipe); err == nil {
				// Deduct raw ingredients defined in the recipe instead of the parent composite item
				for ingredientID, ingredientQty := range recipe {
					totalDeduction := ingredientQty * float64(it.Quantity)
					deductions = append(deductions, database.StockDeduction{ItemID: ingredientID, Quantity: totalDeduction})
				}
				continue
			} else {
				log.Printf("[ORDER] Error parsing recipe_json for item %s: %v", it.ItemID, err)
			}
		}

		// Fallback for standalone / raw items
		deductions = append(deductions, database.StockDeduction{ItemID: it.ItemID, Quantity: float64(it.Quantity)})
	}

	// Capture pre-deduction stock to check for low-stock thresholds
	type stockCheck struct {
		Threshold float64
		OldQty    float64
		Name      string
		Workspace string
	}
	preStock := make(map[string]stockCheck)
	for _, d := range deductions {
		if invRecord, err := h.db.GetInventoryItem(d.ItemID); err == nil && invRecord != nil {
			preStock[d.ItemID] = stockCheck{
				Threshold: invRecord.LowStockThreshold,
				OldQty:    invRecord.Quantity,
				Name:      invRecord.Name,
				Workspace: string(invRecord.EntityID), // Assuming EntityID acts as Workspace scoping for inventory
			}
		}
	}

	if err := h.db.PersistOrderWithDeductions(order, deductions); err != nil {
		var shortage *database.InsufficientStockError
		if errors.As(err, &shortage) {
			name := names[shortage.ItemID]
			if name == "" {
				name = shortage.ItemID
			}
			log.Printf("[ORDER] stock shortage on %s (available %.3f, requested %.3f): %v", shortage.ItemID, shortage.Available, shortage.Requested, err)
			return fiber.NewError(fiber.StatusConflict, fmt.Sprintf("Insufficient stock for %q — another terminal may have just taken the last unit. The menu has been refreshed.", name))
		}
		log.Printf("[ORDER] db persist failed for %s: %v", order.OrderID, err)
		return fiber.NewError(fiber.StatusInternalServerError, fmt.Sprintf("order could not be persisted: %v", err))
	}

	// Evaluate post-deduction thresholds for warnings
	for _, d := range deductions {
		pre, exists := preStock[d.ItemID]
		if !exists {
			continue
		}
		newQty := pre.OldQty - d.Quantity
		if pre.OldQty >= pre.Threshold && newQty < pre.Threshold {
			// Trigger low stock notification
			lowStockNotif := models.Notification{
				ID:            uuid.NewString(),
				Type:          "inventory",
				Message:       fmt.Sprintf("Low stock alert: %s is down to %.1f", pre.Name, newQty),
				TargetID:      d.ItemID,
				ActionContext: "open_restock_modal",
				WorkspaceID:   pre.Workspace,
				Severity:      "WARNING",
			}
			if err := h.db.AddNotification(&lowStockNotif); err == nil {
				h.hub.BroadcastNotification(lowStockNotif, "MANAGEMENT") // Notify management
			} else {
				log.Printf("[ORDER] Failed to persist low stock notification: %v", err)
			}
		}
	}

	return nil
}

// broadcastStockDeductions pushes a live inventory update for every changed item so
// other terminals immediately grey out anything that just sold out.
func (h *Handler) broadcastStockDeductions(items []models.OrderItem) {
	seen := make(map[string]bool, len(items))
	for _, it := range items {
		if seen[it.ItemID] {
			continue
		}
		seen[it.ItemID] = true
		h.hub.BroadcastInventoryUpdated(fiber.Map{"deducted_item_id": it.ItemID})
	}
}

func (h *Handler) ListOrders(c *fiber.Ctx) error {
	// Extract scope from context (set by ScopeGuard middleware)
	scope := middleware.GetScope(c)
	if scope == nil {
		return fiber.NewError(fiber.StatusUnauthorized, "no scope context")
	}

	// Kitchen staff can view orders with Exclusive items from both workspaces
	// but not financial/admin data
	orders, err := h.db.ListOrdersScoped(scope.WorkspaceScope, scope.IsKitchen)
	if err != nil {
		log.Printf("[ORDER] db list failed: %v", err)
		return fiber.NewError(fiber.StatusInternalServerError, "orders could not be loaded")
	}
	return c.Status(fiber.StatusOK).JSON(fiber.Map{"orders": orders})
}

func (h *Handler) GetOrder(c *fiber.Ctx) error {
	orderID := c.Params("orderID")
	if orderID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "orderID is required")
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, "order not found")
	}

	if order.WorkspaceID != "" {
		if err := middleware.ValidateWorkspaceAccess(c, string(order.WorkspaceID)); err != nil {
			return err
		}
	}

	return c.Status(fiber.StatusOK).JSON(order)
}

type updateStatusRequest struct {
	Status          models.SubTicketStatus `json:"status"`
	InventoryAction string                 `json:"inventory_action,omitempty"`
}

func (h *Handler) UpdateSubTicketStatus(c *fiber.Ctx) error {
	var req updateStatusRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
	}

	orderID := c.Params("orderID")
	subTicketID := c.Params("subTicketID")

	order, err := h.db.GetOrder(orderID)
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, "order not found")
	}
	if order.WorkspaceID != "" {
		if err := middleware.ValidateWorkspaceAccess(c, string(order.WorkspaceID)); err != nil {
			return err
		}
	}

	if err := h.db.UpdateSubTicketStatus(orderID, subTicketID, string(req.Status)); err != nil {
		log.Printf("[ORDER] db status update failed for %s: %v", orderID, err)
		return fiber.NewError(fiber.StatusInternalServerError, "sub-ticket status could not be persisted")
	}

	scope := middleware.GetScope(c)
	if scope != nil {
		go h.db.RecordAuditLog(scope.UserID, scope.UserName, scope.WorkspaceScope, "KDS_STATUS_UPDATE", fmt.Sprintf(`{"module":"System [KDS]","target_entity":"Ticket %s","context":"Updated ticket to %s"}`, subTicketID, req.Status), "LOW")
	}

	order, _ = h.db.GetOrder(orderID)
	wsID := ""
	waiterName := ""
	if order != nil {
		wsID = string(order.WorkspaceID)
		waiterName = order.WaiterName
	}

	payload := fiber.Map{
		"order_id":      orderID,
		"sub_ticket_id": subTicketID,
		"status":        req.Status,
		"workspace_id":  wsID,
		"waiter_name":   waiterName,
	}

	if req.Status == models.SubTicketReady || req.Status == models.SubTicketFulfilled {
		h.hub.BroadcastOrderStatusChanged(payload)
	}

	if req.Status == models.SubTicketRejected {
		// Create and broadcast Kitchen Rejection Notification
		order, err := h.db.GetOrder(orderID)
		workspaceID := ""
		if err == nil && order != nil {
			var restockItems []database.StockDeduction
			var rejectedMap = make(map[string]int)

			for _, sub := range order.SubTickets {
				if sub.SubTicketID == subTicketID {
					for _, item := range sub.Items {
						if item.Quantity > 0 {
							restockItems = append(restockItems, database.StockDeduction{
								ItemID:   item.ItemID,
								Quantity: float64(item.Quantity),
							})
							rejectedMap[item.ItemID] += item.Quantity
						}
					}
					break
				}
			}

			if len(restockItems) > 0 {
				if strings.ToUpper(req.InventoryAction) == "TRASH" || strings.ToUpper(req.InventoryAction) == "THRASH" {
					log.Printf("[ORDER] sub-ticket %s thrashed; skipping restock", subTicketID)
					// Log spoilage for each item
					for _, rItem := range restockItems {
						go h.db.RecordAuditLog(
							"SYSTEM",
							"Kitchen Display",
							workspaceID,
							"INVENTORY_SPOILAGE",
							fmt.Sprintf("Thrashed %v units of %s during kitchen rejection for Order #%s", rItem.Quantity, rItem.ItemID, orderID),
							"WARNING",
						)
					}
				} else {
					// 1. Restock the items (Default behavior)
					if restockErr := h.db.RestockInventoryBatch(restockItems); restockErr != nil {
						log.Printf("[ORDER] auto-restock failed for rejected sub-ticket %s: %v", subTicketID, restockErr)
					} else {
						log.Printf("[ORDER] successfully auto-restocked %d items for rejected sub-ticket %s", len(restockItems), subTicketID)
					}
				}

				// 2. Remove items from the MasterOrder so the customer isn't billed for them
				var newItems []models.OrderItem
				for _, item := range order.Items {
					if rejectQty, ok := rejectedMap[item.ItemID]; ok && rejectQty > 0 {
						if item.Quantity > rejectQty {
							item.Quantity -= rejectQty
							rejectedMap[item.ItemID] = 0 // Fully consumed
							newItems = append(newItems, item)
						} else {
							rejectedMap[item.ItemID] -= item.Quantity // Consume part of it
						}
					} else {
						newItems = append(newItems, item)
					}
				}
				order.Items = newItems

				// 3. Recalculate financial totals
				var newSubtotal float64
				for _, item := range order.Items {
					newSubtotal += item.UnitPrice * float64(item.Quantity)
				}
				order.Subtotal = newSubtotal
				taxRate := getTaxRate(h.db, string(order.WorkspaceID))
				order.Tax = float64(int(newSubtotal*taxRate*100+0.5)) / 100 // round to 2 decimals
				order.Total = float64(int((order.Subtotal+order.Tax)*100+0.5)) / 100

				// 4. Update the sub-ticket status directly in the order object so it persists correctly
				for i := range order.SubTickets {
					if order.SubTickets[i].SubTicketID == subTicketID {
						order.SubTickets[i].Status = models.SubTicketRejected
						break
					}
				}

				// 5. Persist the updated order
				if persistErr := h.db.PersistOrder(order); persistErr != nil {
					log.Printf("[ORDER] failed to persist order %s after sub-ticket rejection: %v", orderID, persistErr)
				} else {
					// Broadcast that the entire order has changed so the UI reflects the removed items
					h.hub.BroadcastOrderStatusChanged(fiber.Map{
						"order_id":     orderID,
						"status":       "UPDATED_REJECTED",
						"workspace_id": string(order.WorkspaceID),
					})
				}
			}

			workspaceID = string(order.WorkspaceID)
		}

		rejectNotif := models.Notification{
			ID:            uuid.NewString(),
			Type:          "order",
			Message:       fmt.Sprintf("Kitchen rejected ticket for order #%s", orderID),
			TargetID:      orderID,
			ActionContext: "open_refund_modal",
			WorkspaceID:   workspaceID,
			Severity:      "CRITICAL",
		}
		if err := h.db.AddNotification(&rejectNotif); err == nil {
			h.hub.BroadcastNotification(rejectNotif, "") // Everyone in the workspace sees it
		} else {
			log.Printf("[ORDER] Failed to persist rejection notification: %v", err)
		}
	}

	return c.Status(fiber.StatusOK).JSON(payload)
}

type printRetryRequest struct {
	SubTicketID string `json:"sub_ticket_id"`
}

func (h *Handler) RetryPrint(c *fiber.Ctx) error {
	orderID := c.Params("orderID")
	if orderID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "orderID is required")
	}

	var req printRetryRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
	}
	if req.SubTicketID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "sub_ticket_id is required")
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, "order not found")
	}

	var targetTicket *models.SubTicket
	for i := range order.SubTickets {
		if order.SubTickets[i].SubTicketID == req.SubTicketID {
			targetTicket = &order.SubTickets[i]
			break
		}
	}

	if targetTicket == nil {
		return fiber.NewError(fiber.StatusNotFound, "sub-ticket not found in order")
	}

	err = h.printer.PrintSubTicket(*targetTicket)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, fmt.Sprintf("print failed: %v", err))
	}

	return c.SendStatus(fiber.StatusOK)
}

func (h *Handler) PrintKitchen(c *fiber.Ctx) error {
	var req struct {
		OrderID           string             `json:"order_id"`
		WorkspaceID       string             `json:"workspace_id"`
		FallbackPrinterID string             `json:"fallback_printer_id"`
		Items             []models.OrderItem `json:"items"`
	}

	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}

	if req.OrderID == "" || len(req.Items) == 0 {
		return fiber.NewError(fiber.StatusBadRequest, "order_id and items are required")
	}

	order, err := h.db.GetOrder(req.OrderID)
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, "order not found")
	}
	if order.WorkspaceID != "" {
		if err := middleware.ValidateWorkspaceAccess(c, string(order.WorkspaceID)); err != nil {
			return err
		}
	}

	now := time.Now()

	subTicketsToPrint := make(map[string]*models.SubTicket)
	needsDBUpdate := false

	unmappedItems := make(map[models.EntityID][]models.OrderItem)
	hasExclusive := false

	for _, item := range req.Items {
		pg := strings.ToUpper(string(item.ProductGroup))
		if pg == "EXCLUSIVE" || pg == "STANDARD" {
			hasExclusive = true
			foundInDB := false
			for i := range order.SubTickets {
				for _, stItem := range order.SubTickets[i].Items {
					if stItem.ItemID == item.ItemID {
						subTicketsToPrint[order.SubTickets[i].SubTicketID] = &order.SubTickets[i]
						foundInDB = true
						break
					}
				}
				if foundInDB {
					break
				}
			}

			if !foundInDB {
				entity := models.EntityKitchen
				unmappedItems[entity] = append(unmappedItems[entity], item)
			}
		}
	}

	if !hasExclusive {
		return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "ok", "message": "no exclusive items to print"})
	}

	for entityID, items := range unmappedItems {
		var targetPrinterIDs []string
		if req.FallbackPrinterID != "" {
			targetPrinterIDs = append(targetPrinterIDs, req.FallbackPrinterID)
		}

		st := models.SubTicket{
			SubTicketID:      fmt.Sprintf("sub_%s", generateShortID()),
			ParentOrderID:    req.OrderID,
			TableID:          order.TableID,
			TableLabel:       order.TableLabel,
			OrderNumber:      order.OrderNumber,
			OriginWorkspace:  models.WorkspaceID(req.WorkspaceID),
			EntityID:         entityID,
			TargetPrinterIDs: targetPrinterIDs,
			Items:            items,
			Status:           models.SubTicketPending,
			CreatedAt:        now,
		}

		order.SubTickets = append(order.SubTickets, st)
		subTicketsToPrint[st.SubTicketID] = &order.SubTickets[len(order.SubTickets)-1]
		needsDBUpdate = true
	}

	if req.FallbackPrinterID != "" {
		for _, st := range subTicketsToPrint {
			hasFallback := false
			for _, pid := range st.TargetPrinterIDs {
				if pid == req.FallbackPrinterID {
					hasFallback = true
					break
				}
			}
			if !hasFallback {
				st.TargetPrinterIDs = append(st.TargetPrinterIDs, req.FallbackPrinterID)
				needsDBUpdate = true
			}
		}
	}

	if needsDBUpdate {
		if err := h.db.PersistOrder(order); err != nil {
			log.Printf("[ORDER] db persist failed for order %s: %v", order.OrderID, err)
		}
	}

	var printErrors []error

	for _, st := range subTicketsToPrint {
		h.hub.BroadcastKDSNewSubticket(st.EntityID, *st)

		if err := h.printer.PrintSubTicket(*st); err != nil {
			log.Printf("[ORDER] print failed for sub-ticket %s: %v", st.SubTicketID, err)
			printErrors = append(printErrors, err)
		}
	}

	if len(printErrors) > 0 {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"status": "PRINTER_UNREACHABLE",
			"error":  fmt.Sprintf("exclusive printer failed: %v", printErrors[0]),
		})
	}

	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "ok"})
}

type cancelOrderRequest struct {
	OverridePIN string `json:"override_pin"`
	Reason      string `json:"reason"`
}

func (h *Handler) CancelOrder(c *fiber.Ctx) error {
	orderID := c.Params("orderID")
	if orderID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "orderID is required")
	}

	// Validate workspace access for this order
	if err := middleware.ValidateWorkspaceAccess(c, ""); err != nil {
		// For workspace-scoped users, we need to check the order's workspace
		order, err := h.db.GetOrder(orderID)
		if err != nil {
			return fiber.NewError(fiber.StatusNotFound, "order not found")
		}
		if order.WorkspaceID != "" {
			if err := middleware.ValidateWorkspaceAccess(c, string(order.WorkspaceID)); err != nil {
				return err
			}
		}
	}

	var req cancelOrderRequest
	_ = c.BodyParser(&req) // body may be empty

	// Check if the user's JWT role allows direct cancellation
	role := c.Locals("user_role")
	isManagerOrAbove := role == string(models.RoleAdmin) || role == string(models.RoleManager)

	if !isManagerOrAbove {
		// Cashier: require a valid override PIN
		if req.OverridePIN == "" {
			return fiber.NewError(fiber.StatusUnauthorized, "Manager override PIN required")
		}
		// Validate the PIN against staff database
		managerID, err := h.db.AuthenticateByPin("", req.OverridePIN)
		if err != nil || managerID == "" {
			return fiber.NewError(fiber.StatusUnauthorized, "Invalid manager PIN")
		}
		// Extract role from the authenticated manager token
		parts := strings.SplitN(managerID, ":", 2)
		if len(parts) == 2 {
			mgrRole := parts[1]
			if mgrRole != string(models.RoleAdmin) && mgrRole != string(models.RoleManager) && mgrRole != "SUPERADMIN" {
				return fiber.NewError(fiber.StatusUnauthorized, "PIN holder role not authorized for cancellation")
			}
		}
	}

	// Cancel the order in the database
	if err := h.db.CancelOrder(orderID); err != nil {
		log.Printf("[ORDER] cancel failed for %s: %v", orderID, err)
		return fiber.NewError(fiber.StatusInternalServerError, fmt.Sprintf("cancel failed: %v", err))
	}

	if scope := middleware.GetScope(c); scope != nil {
		go h.db.RecordAuditLog(scope.UserID, scope.UserName, scope.WorkspaceScope, "VOID", fmt.Sprintf(`{"module":"Orders [POS]","target_entity":"Order %s","order_id":"%s", "reason":"%s", "context":"Voided entire order"}`, orderID, orderID, req.Reason), "HIGH")
	}

	// Fetch order details to free table and restock inventory
	order, err := h.db.GetOrder(orderID)
	if err == nil && order != nil {
		// NOTE: Table status is now manually managed by staff.
		// Cancelling a single order does NOT auto-release the table,
		// since other orders may still be running on the same table.

		// Calculate restock quantities and update inventory
		var restockItems []database.StockDeduction
		for _, item := range order.Items {
			if item.Quantity > 0 {
				restockItems = append(restockItems, database.StockDeduction{
					ItemID:   item.ItemID,
					Quantity: float64(item.Quantity),
				})
			}
		}

		if len(restockItems) > 0 {
			if restockErr := h.db.RestockInventoryBatch(restockItems); restockErr != nil {
				log.Printf("[ORDER] inventory restock failed for cancelled order %s: %v", orderID, restockErr)
			} else {
				log.Printf("[ORDER] successfully restocked %d items for cancelled order %s", len(restockItems), orderID)
			}
		}
	}

	wsID := ""
	if order != nil {
		wsID = string(order.WorkspaceID)
	}

	// Broadcast status change to all clients
	h.hub.BroadcastOrderStatusChanged(fiber.Map{
		"order_id":     orderID,
		"status":       "CANCELLED",
		"reason":       req.Reason,
		"workspace_id": wsID,
	})

	// Push a bell notification for the cancellation
	cancelNotif := models.Notification{
		ID:            uuid.NewString(),
		Type:          "order",
		Message:       fmt.Sprintf("Order #%s was cancelled", orderID),
		TargetID:      orderID,
		ActionContext: "view_kds",
		WorkspaceID:   func() string {
			if order != nil {
				return string(order.WorkspaceID)
			}
			return ""
		}(),
		Severity: "WARNING",
	}
	if addErr := h.db.AddNotification(&cancelNotif); addErr == nil {
		h.hub.BroadcastNotification(cancelNotif, "")
	}

	log.Printf("[ORDER] Order %s cancelled (reason: %s)", orderID, req.Reason)
	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "cancelled", "order_id": orderID})
}

type updateOrderNotesRequest struct {
	ServerNotes string `json:"server_notes"`
	Notes       string `json:"notes"`
}

// UpdateOrderNotes persists the waitress notepad text attached to an order.
// Called by the debounced frontend autosave; empty notes are a valid clear.
func (h *Handler) UpdateOrderNotes(c *fiber.Ctx) error {
	orderID := c.Params("orderID")
	if orderID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "orderID is required")
	}

	var req updateOrderNotesRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, "order not found")
	}
	if order.WorkspaceID != "" {
		if err := middleware.ValidateWorkspaceAccess(c, string(order.WorkspaceID)); err != nil {
			return err
		}
	}

	notes := strings.TrimSpace(req.ServerNotes)
	if notes == "" {
		notes = strings.TrimSpace(req.Notes)
	}
	if err := h.db.UpdateOrderNotes(orderID, notes); err != nil {
		log.Printf("[ORDER] notes update failed for %s: %v", orderID, err)
		if errors.Is(err, database.ErrOrderNotFound) {
			return fiber.NewError(fiber.StatusNotFound, "order not found")
		}
		return fiber.NewError(fiber.StatusInternalServerError, "server notes could not be persisted")
	}

	return c.Status(fiber.StatusOK).JSON(fiber.Map{
		"order_id":     orderID,
		"server_notes": notes,
	})
}

// PrintGrill routes grill items to the designated grill printer
func (h *Handler) PrintGrill(c *fiber.Ctx) error {
	var req struct {
		OrderID           string             `json:"order_id"`
		WorkspaceID       string             `json:"workspace_id"`
		FallbackPrinterID string             `json:"fallback_printer_id"`
		Items             []models.OrderItem `json:"items"`
	}

	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}

	if req.OrderID == "" || len(req.Items) == 0 {
		return fiber.NewError(fiber.StatusBadRequest, "order_id and items are required")
	}

	order, err := h.db.GetOrder(req.OrderID)
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, "order not found")
	}
	if order.WorkspaceID != "" {
		if err := middleware.ValidateWorkspaceAccess(c, string(order.WorkspaceID)); err != nil {
			return err
		}
	}

	now := time.Now()

	subTicketsToPrint := make(map[string]*models.SubTicket)
	needsDBUpdate := false

	unmappedItems := make(map[models.EntityID][]models.OrderItem)
	hasGrill := false

	for _, item := range req.Items {
		if strings.ToUpper(string(item.ProductGroup)) == "GRILL" {
			hasGrill = true
			foundInDB := false
			for i := range order.SubTickets {
				for _, stItem := range order.SubTickets[i].Items {
					if stItem.ItemID == item.ItemID {
						subTicketsToPrint[order.SubTickets[i].SubTicketID] = &order.SubTickets[i]
						foundInDB = true
						break
					}
				}
				if foundInDB {
					break
				}
			}

			if !foundInDB {
				entity := models.EntityGrill
				unmappedItems[entity] = append(unmappedItems[entity], item)
			}
		}
	}

	if !hasGrill {
		return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "ok", "message": "no grill items to print"})
	}

	// Resolve the GRILL printer for this workspace
	var grillPrinterID string
	printers, _ := h.db.GetPrintersByWorkspace(req.WorkspaceID)
	for _, p := range printers {
		if p.Enabled && strings.ToUpper(p.Role) == "GRILL" {
			grillPrinterID = p.ID
			break
		}
	}
	if grillPrinterID == "" {
		grillPrinterID = req.FallbackPrinterID
	}
	log.Printf("[ORDER] PrintGrill resolved grillPrinterID=%s for workspace=%s, unmapped=%d", grillPrinterID, req.WorkspaceID, len(unmappedItems))

	for entityID, items := range unmappedItems {
		var targetPrinterIDs []string
		if grillPrinterID != "" {
			targetPrinterIDs = append(targetPrinterIDs, grillPrinterID)
		}

		st := models.SubTicket{
			SubTicketID:      fmt.Sprintf("sub_%s", generateShortID()),
			ParentOrderID:    req.OrderID,
			TableID:          order.TableID,
			TableLabel:       order.TableLabel,
			OrderNumber:      order.OrderNumber,
			OriginWorkspace:  models.WorkspaceID(req.WorkspaceID),
			EntityID:         entityID,
			TargetPrinterIDs: targetPrinterIDs,
			Items:            items,
			Status:           models.SubTicketPending,
			CreatedAt:        now,
		}

		order.SubTickets = append(order.SubTickets, st)
		subTicketsToPrint[st.SubTicketID] = &order.SubTickets[len(order.SubTickets)-1]
		needsDBUpdate = true
	}

	if grillPrinterID != "" {
		for _, st := range subTicketsToPrint {
			hasPrinter := false
			for _, pid := range st.TargetPrinterIDs {
				if pid == grillPrinterID {
					hasPrinter = true
					break
				}
			}
			if !hasPrinter {
				st.TargetPrinterIDs = append(st.TargetPrinterIDs, grillPrinterID)
				needsDBUpdate = true
			}
		}
	}

	if needsDBUpdate {
		if err := h.db.PersistOrder(order); err != nil {
			log.Printf("[ORDER] db persist failed for order %s: %v", order.OrderID, err)
		}
	}

	var printErrors []error

	for _, st := range subTicketsToPrint {
		h.hub.BroadcastKDSNewSubticket(st.EntityID, *st)

		if err := h.printer.PrintSubTicket(*st); err != nil {
			log.Printf("[ORDER] print failed for sub-ticket %s: %v", st.SubTicketID, err)
			printErrors = append(printErrors, err)
		}
	}

	if len(printErrors) > 0 {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"status": "PRINTER_UNREACHABLE",
			"error":  fmt.Sprintf("grill printer failed: %v", printErrors[0]),
		})
	}

	return c.Status(fiber.StatusOK).JSON(fiber.Map{
		"status":      "ok",
		"message":     fmt.Sprintf("sent %d sub-tickets to grill", len(subTicketsToPrint)),
		"sub_tickets": subTicketsToPrint,
	})
}

func (h *Handler) TransferOrder(c *fiber.Ctx) error {
	orderID := c.Params("orderID")

	var req struct {
		TableID   string `json:"table_id"`
		TableName string `json:"table_name"`
	}

	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request body"})
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil || order == nil {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{"error": "Order not found"})
	}

	oldTableID := order.TableID

	if err := h.db.TransferOrder(orderID, req.TableID, req.TableName); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
	}

	// Update table statuses
	if oldTableID != "" {
		activeOrders, err := h.db.GetActiveOrders(oldTableID, "", string(order.WorkspaceID))
		if err == nil && len(activeOrders) == 0 {
			if err := h.db.UpdateTableStatus(oldTableID, "AVAILABLE"); err == nil {
				h.hub.BroadcastTableUpdated(fiber.Map{"table_id": oldTableID, "status": "AVAILABLE"})
			}
		}
	}

	if req.TableID != "" {
		if err := h.db.UpdateTableStatus(req.TableID, "OCCUPIED"); err == nil {
			h.hub.BroadcastTableUpdated(fiber.Map{"table_id": req.TableID, "status": "OCCUPIED"})
		}
	}

	h.hub.BroadcastOrderUpdated(orderID, "transferred")

	return c.JSON(fiber.Map{"success": true})
}

// GetUnpaidOrdersReport fetches any order that was completed but never resolved with a transaction.
func (h *Handler) GetUnpaidOrdersReport(c *fiber.Ctx) error {
	// Optional workspace scoping
	workspaceScope := ""
	scope := middleware.GetScope(c)
	if scope != nil {
		workspaceScope = scope.WorkspaceScope
	}

	orders, err := h.db.ListOrdersScoped(workspaceScope, false)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to list orders")
	}

	transactions, err := h.db.GetTransactionsScoped(workspaceScope)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to list transactions")
	}

	// Map transactions by OrderID
	paidOrders := make(map[string]bool)
	for _, tx := range transactions {
		paidOrders[tx.OrderID] = true
	}

	type UnpaidReportItem struct {
		OrderID     string             `json:"order_id"`
		OrderNumber int                `json:"order_number"`
		CreatedAt   string             `json:"created_at"`
		WaiterName  string             `json:"waiter_name"`
		Total       float64            `json:"total"`
		Items       []models.OrderItem `json:"items"`
	}

	var unpaid []UnpaidReportItem

	for _, o := range orders {
		if o.Status == models.OrderStatusFulfilled && !paidOrders[o.OrderID] && o.Total > 0 {
			unpaid = append(unpaid, UnpaidReportItem{
				OrderID:     o.OrderID,
				OrderNumber: o.OrderNumber,
				CreatedAt:   o.CreatedAt.Format("2006-01-02 15:04:05"),
				WaiterName:  o.WaiterName,
				Total:       o.Total,
				Items:       o.Items,
			})
		}
	}

	return c.JSON(fiber.Map{
		"unpaid_orders": unpaid,
		"count":         len(unpaid),
	})
}

func (h *Handler) CommitInventory(c *fiber.Ctx) error {
	orderID := c.Params("orderID")
	if orderID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "orderID is required")
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil {
		return fiber.NewError(fiber.StatusNotFound, "order not found")
	}

	if order.WorkspaceID != "" {
		if err := middleware.ValidateWorkspaceAccess(c, string(order.WorkspaceID)); err != nil {
			return err
		}
	}

	if order.InventoryDeducted {
		return c.JSON(fiber.Map{"status": "ok"})
	}

	order.InventoryDeducted = true

	// Calculate and deduct inventory (deferInventory = false)
	if err := h.persistOrderAtomic(order, order.Items, false); err != nil {
		return err
	}

	h.broadcastStockDeductions(order.Items)
	return c.JSON(fiber.Map{"status": "ok"})
}
