package orders

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gofiber/fiber/v2"

	"github.com/google/uuid"
	"github.com/officialmsc/rms/internal/ai"
	"github.com/officialmsc/rms/internal/approval"

	"github.com/officialmsc/rms/internal/currency"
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
	applyTableAlias(&req)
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

	if !req.DeferInventory {
		h.broadcastStockDeductions(diffItems)
	}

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

	// Which side of the house is this order for, and do we actually know?
	//
	// The two businesses bill separately, so an order filed under the wrong one
	// is invisible to the staff who have to serve it. The agent's request struct
	// has no venue field and most of the menu is shared between the two sides,
	// so "which one is this?" frequently has no answer available — and guessing
	// used to mean a Restaurant order that nobody at Bar & Grill ever sees.
	// An order is therefore held until the side is known, rather than filed
	// against a default.
	venueKnown := false
	if isAIRequest(c) {
		for _, raw := range []string{req.Venue, req.Workspace, req.Table} {
			if _, ok := venueWorkspaceToken(raw); ok {
				venueKnown = true
				break
			}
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
		if isAIRequest(c) {
			// Route the order to the side of the house it actually belongs to.
			//
			// The agent sends no workspace, so this used to be a flat RESTAURANT
			// default — which silently billed a Bar drink to a Restaurant table
			// and kept the sale off the Bar & Grill screen entirely.
			if ws, decided := h.aiWorkspaceForItems(&req); decided {
				req.WorkspaceID = ws
				venueKnown = true
			} else {
				req.WorkspaceID = models.WorkspaceRestaurant
			}
			wsUpper = string(req.WorkspaceID)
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
	applyTableAlias(&req)
	if tblNum, err := strconv.Atoi(req.TableID); err == nil {
		req.TableID = fmt.Sprintf("tbl_%02d", tblNum)
	}

	// AI Compatibility: the agent speaks in human table labels ("Table 2",
	// "2", "table 02"). Resolve those to a real table row so the DINE_IN
	// validation below passes and Pending Bills can group by table. Prefer an
	// exact ID match first; fall back to matching by table number.
	//
	// The search spans BOTH workspaces, and it counts how many workspaces own a
	// table with that number. A guest saying "table 3" is describing a physical
	// place, and table 3 only exists at Bar & Grill — that single fact settles
	// which side of the house they are on. "Table 2" exists on both sides and
	// settles nothing, which is why the order is held back for confirmation
	// rather than guessed.
	if isAIRequest(c) && req.TableID != "" {
		if _, tblErr := h.db.GetTable(req.TableID); tblErr != nil {
			n, convOK := tableNumberFrom(req.TableID)
			if convOK {
				type hit struct {
					id, label, ws string
				}
				var hits []hit

				for _, ws := range []string{string(models.WorkspaceRestaurant), string(models.WorkspaceBarGrill)} {
					_, tables, listErr := h.db.GetTables(ws)
					if listErr != nil {
						continue
					}
					for _, t := range tables {
						if t.TableNumber == n {
							hits = append(hits, hit{id: t.ID, label: fmt.Sprintf("Table %02d", t.TableNumber), ws: ws})
							break
						}
					}
				}

				switch {
				case len(hits) == 1:
					// Only one side has this table, so the table IS the venue.
					req.TableID = hits[0].id
					if req.TableLabel == "" {
						req.TableLabel = hits[0].label
					}
					req.WorkspaceID = models.WorkspaceID(hits[0].ws)
					venueKnown = true

				case len(hits) > 1:
					// The number exists on both sides. Prefer the side the items
					// already pointed at; otherwise this stays unresolved and the
					// order is held for confirmation.
					preferred := ""
					for _, h := range hits {
						if strings.EqualFold(h.ws, string(req.WorkspaceID)) {
							preferred = h.ws
							req.TableID = h.id
							if req.TableLabel == "" {
								req.TableLabel = h.label
							}
							break
						}
					}
					if preferred == "" {
						req.TableID = hits[0].id
						if req.TableLabel == "" {
							req.TableLabel = hits[0].label
						}
					}
				}
			}
		}
	}

	isWalkInTable := strings.HasPrefix(strings.ToLower(req.TableID), "walk-in") || strings.ToLower(req.TableID) == "takeout"

	// The agent's request struct is `{items, table}` — it never sends
	// order_type. A named physical table therefore arrives with an empty type,
	// every DINE_IN check below is skipped, and an unknown table only blows up
	// deep in the persistence layer as a 500 the assistant reports to the
	// customer as "the order system errored out". Inferring DINE_IN here means
	// the table is actually validated, and the guest gets a real answer.
	if roleStr, ok := c.Locals("user_role").(string); ok && roleStr == string(models.RoleAIAssistant) && req.OrderType == "" && req.TableID != "" && !isWalkInTable {
		req.OrderType = "DINE_IN"
	}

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
			// Spelled out because this text is read by the AI assistant, not just
			// logged. "Table not found" made the customer believe the system was
			// down; naming the fix lets the assistant ask the guest the one
			// question that resolves it.
			//
			// The instruction points at the `table` field on purpose. The agent's
			// request struct is `{items, table}` — there is no venue field for it
			// to set, and telling it to set one only had it retrying the same
			// failing call. The side of the house travels inside the table label.
			return fiber.NewError(fiber.StatusBadRequest,
				`table not found: no table matches "`+req.TableLabel+`". Ask the guest which table number they are sitting at and which side of the house they are on (Restaurant or Bar & Grill), then retry with the table field written as "Bar & Grill table 2" or "Restaurant table 2" — the side of the house goes in front of the table number.`)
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

	// Collapse a retried AI order before it can be persisted. The agent does not
	// send an idempotency key, so its tool loop re-issuing create_order would
	// otherwise create a second bill for the same conversation.
	aiDedupeKey := ""
	if isAIRequest(c) && req.IdempotencyKey == "" && req.TableID != "" {
		aiDedupeKey = aiOrderSignature(&req) + "@" + req.TableID
		if handled, err := h.dedupeRepeatedAIOrder(c, &req, aiDedupeKey); handled {
			if err != nil {
				return err
			}
			return nil
		}
	}

	// Do not file an order against a guessed side of the house.
	//
	// Restaurant and Bar & Grill are separate businesses. An order placed under the
	// wrong one never reaches the staff who have to serve it: it sits on the other
	// terminal's pending bills, or nowhere they look, while the customer is told it
	// is on its way. Most of the menu is sold from both sides, so there is often
	// nothing to infer from — which makes holding the order the only honest option.
	if isAIRequest(c) && !venueKnown {
		return fiber.NewError(fiber.StatusBadRequest,
			"cannot place this order yet: I do not know whether the guest is in the Restaurant or at Bar & Grill. "+
				"Ask the guest which side they are on, then place the order again with \"venue\" set to RESTAURANT or BAR_GRILL. "+
				"Also ask how many they want and whether that is portions or bottles, and confirm the table number for dine-in.")
	}

	// An order may only contain items that side of the house actually sells.
	if err := h.validateItemsForWorkspace(&req); err != nil {
		return err
	}

	// "Add 2 more of the same" must land on the bill already open, not start a
	// second one — and it must add TWO, not five.
	//
	// The assistant reasons in totals. It sees the bill holds 3 pints, hears
	// "two more", and sends quantity 5 meaning "five in total". Treating that as
	// an increment is what made the tab run away: 3 became 8, then 13, and the
	// guest was quoted for drinks nobody had ordered.
	//
	// So on an open bill the quantity is a TARGET for that item, not a delta.
	// Items the assistant did not mention keep what they have. A lower target is
	// honoured too, which is how a correction gets made.
	//
	// Only an unpaid order is extended. Once staff settle the bill, the next
	// drink is a new round, and a new number is right.
	if isAIRequest(c) {
		if open, found := h.openOrderForTable(req.TableID, string(req.WorkspaceID)); found {
			desired := aiTargetItems(open.Items, req.Items)
			if len(desired) == 0 {
				return fiber.NewError(fiber.StatusBadRequest,
					"the order would end up empty — the guest asked for fewer items than are already on this bill, which needs a staff member to sort out")
			}

			before := totalsByItem(open.Items)
			updated, _, diff, err := h.service.UpdateOrderItems(open, desired, getTaxRate(h.db, string(req.WorkspaceID)))
			if err != nil {
				return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
			}

			log.Printf("[ORDER] AI updated existing order %s on %s: %v -> %v",
				open.OrderID, open.TableLabel, before, totalsByItem(updated.Items))

			if err := h.persistOrderAtomic(updated, diff, req.DeferInventory); err != nil {
				return err
			}
			return h.respondWithAIOrder(c, updated, scope)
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

	if !req.DeferInventory {
		h.broadcastStockDeductions(order.Items)
	}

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

	responseMap := h.orderForCaller(order, scope)
	responseBytes, _ := json.Marshal(responseMap)
	if req.IdempotencyKey != "" {
		cacheKey := string(req.WorkspaceID) + ":" + req.IdempotencyKey
		_ = h.db.SaveIdempotencyResponse(cacheKey, responseBytes)
	}
	if isAIRequest(c) {
		_ = h.db.SaveIdempotencyResponse(string(req.WorkspaceID)+":ai-auto:"+aiDedupeKey, responseBytes)
	}

	// An order taken over WhatsApp by the AI still has to be PAID FOR by a
	// person. The AI has no payment tool, so tell the floor: this order is
	// waiting on staff to settle the bill, and the conversation should be taken
	// over. Without this the customer is told the order is in and nobody knows
	// a human is now needed.
	if scope != nil && scope.Role == models.RoleAIAssistant {
		paymentNotif := models.Notification{
			ID:            uuid.NewString(),
			Type:          "order",
			Message:       fmt.Sprintf("WhatsApp order #%s placed by the AI — take over the chat and process payment with the customer", order.OrderID),
			TargetID:      order.OrderID,
			ActionContext: "view_pending_order",
			WorkspaceID:   string(order.WorkspaceID),
			Severity:      "WARNING",
		}
		if err := h.db.AddNotification(&paymentNotif); err == nil {
			h.hub.BroadcastNotification(paymentNotif, "MANAGEMENT")
		} else {
			log.Printf("[ORDER] failed to raise AI payment hand-off notice for %s: %v", order.OrderID, err)
		}

		// Send the guest their confirmation ourselves.
		//
		// The agent is supposed to forward `customer_message`, and it mostly
		// does — but when it doesn't, the order still reaches the kitchen and
		// the guest is left staring at silence, sending "what's your order id?"
		// into a chat that has already gone quiet. That happened repeatedly, and
		// the order number is the one thing they cannot do without.
		//
		// The guest is identified only when exactly one conversation is waiting
		// for a reply; if that is ambiguous nothing is sent, and the log says
		// why, rather than guessing and sending a stranger a bill.
		confirmation, _ := responseMap["customer_message"].(string)
		go h.deliverAIConfirmation(order, confirmation)
	}

	c.Set("Content-Type", "application/json")
	return c.Status(fiber.StatusCreated).Send(responseBytes)
}

// deliverAIConfirmation hands the guest their confirmation directly, so the
// order number reaches them even when the agent stops after the tool call.
//
// Failing here is logged, never returned: the order is already placed and the
// response body already built. A WhatsApp delivery problem must not undo either.
func (h *Handler) deliverAIConfirmation(order *models.MasterOrder, confirmation string) {
	if strings.TrimSpace(confirmation) == "" {
		return
	}
	ai.DeliverOrderConfirmation(h.db, order.OrderID, confirmation)
}

// dispatchAIOrderToKitchen routes kitchen-fulfilled items (product groups
// EXCLUSIVE/STANDARD — the shared "exclusive" menu) of an AI-created order to
// the KITCHEN station: it appends a pending sub-ticket to the order, persists
// it, broadcasts it to live KDS screens and queues a kitchen printer run.
// This mirrors what the POS frontend does via /api/v1/kitchen/print, which AI
// orders have no terminal to call.
func (h *Handler) dispatchAIOrderToKitchen(order *models.MasterOrder) {
	// Route each line to the station that actually prepares it.
	//
	// The previous check matched product groups "EXCLUSIVE"/"STANDARD", neither
	// of which exists in the live data. The real groups are GRILL, FOOD, BAR
	// and STANDARD, so in practice every grill dish and every shared-menu dish
	// went unprinted and were only ever made if a member of staff noticed the
	// screen, while a can of 7UP (STANDARD) was sent to the kitchen printer.
	//
	// Routing is by product group because that is the operator's own division of
	// the menu, with entity as the fallback for rows that have no group set.
	byStation := map[models.EntityID][]models.OrderItem{}
	for _, it := range order.Items {
		station, ok := aiStationFor(it)
		if !ok {
			continue
		}
		// Only Bar & Grill has a grill printer. A grill-group line on a
		// Restaurant order must fall through to the kitchen rather than
		// raising a GRILL sub-ticket that nothing will ever print.
		if station == models.EntityGrill && order.WorkspaceID != models.WorkspaceBarGrill {
			station = models.EntityKitchen
		}
		byStation[station] = append(byStation[station], it)
	}

	for station, items := range byStation {
		h.dispatchAIStationSubTicket(order, station, items)
	}
}

// aiStationFor decides which station prepares an item, if any.
//
// Drinks are deliberately excluded: a bar order is pulled at the bar and a soft
// drink is not a kitchen job, so printing them to a kitchen printer is noise the
// staff have to learn to ignore.
func aiStationFor(it models.OrderItem) (models.EntityID, bool) {
	switch strings.ToUpper(strings.TrimSpace(string(it.ProductGroup))) {
	case "GRILL":
		return models.EntityGrill, true
	case "FOOD", "EXCLUSIVE":
		// The shared "exclusive" menu — prepared centrally, sold from both sides.
		return models.EntityKitchen, true
	case "BAR", "STANDARD", "BEVERAGE", "DRINKS":
		return "", false
	}

	// No product group on the line: fall back to the entity it was sold under.
	switch models.EntityID(strings.ToUpper(strings.TrimSpace(string(it.EntityID)))) {
	case models.EntityGrill:
		return models.EntityGrill, true
	case models.EntityKitchen:
		return models.EntityKitchen, true
	}
	return "", false
}

// dispatchAIStationSubTicket raises one sub-ticket per station and puts it in
// front of that station's KDS screen and printer.
func (h *Handler) dispatchAIStationSubTicket(order *models.MasterOrder, station models.EntityID, items []models.OrderItem) {
	if len(items) == 0 {
		return
	}

	st := models.SubTicket{
		SubTicketID:     fmt.Sprintf("sub_%s", generateShortID()),
		ParentOrderID:   order.OrderID,
		TableID:         order.TableID,
		TableLabel:      order.TableLabel,
		OrderNumber:     order.OrderNumber,
		OriginWorkspace: order.WorkspaceID,
		EntityID:        station,
		Items:           items,
		Status:          models.SubTicketPending,
		CreatedAt:       time.Now(),
	}
	order.SubTickets = append(order.SubTickets, st)

	if err := h.db.PersistOrder(order); err != nil {
		log.Printf("[ORDER] AI order %s: failed to persist %s sub-ticket: %v", order.OrderID, station, err)
		return
	}

	h.hub.BroadcastKDSNewSubticket(station, st)

	// Print off the request path.
	//
	// By this point the order is committed, the sub-ticket is persisted and the
	// KDS screen has been told, so the only thing left is talking to a printer.
	// Doing that inline meant the guest's confirmation waited on hardware: a
	// slow or absent printer held the whole `POST /orders` open, and the
	// assistant's HTTP client timed out first — the order reached the kitchen
	// and the customer was told nothing at all. Failures are queued by
	// PrintSubTicket for retry, so nothing is lost by letting it run behind us.
	go h.printSubTicketAsync(order.OrderID, station, st)

	log.Printf("[ORDER] AI order %s: dispatched %d item(s) to the %s station (sub-ticket %s)",
		order.OrderID, len(items), station, st.SubTicketID)
}

// printSubTicketAsync prints a sub-ticket off the request path. The sub-ticket
// is passed by value so the caller cannot mutate it while the print runs.
func (h *Handler) printSubTicketAsync(orderID string, station models.EntityID, st models.SubTicket) {
	if err := h.printer.PrintSubTicket(st); err != nil {
		log.Printf("[ORDER] order %s: %s print failed for sub-ticket %s: %v", orderID, station, st.SubTicketID, err)
	}
}

// dispatchAIOrderToKitchenLegacy is the previous single-station behaviour, kept
// only as documentation of what it got wrong. See dispatchAIOrderToKitchen.
func (h *Handler) dispatchAIOrderToKitchenLegacy(order *models.MasterOrder) {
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

// itemLookupWindow bounds the rescue lookup below. Long enough to cover the
// agent checking its own work seconds later, short enough that an old item id
// cannot resurrect a settled order from last week.
const itemLookupWindow = 10 * time.Minute

func (h *Handler) GetOrder(c *fiber.Ctx) error {
	orderID := c.Params("orderID")
	if orderID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "orderID is required")
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil {
		// The agent verifies its own order by calling get_order_status, and it
		// passes an ITEM id — `GET /orders/beer_pint_01` → 404. The agent then
		// reads the 404 as "the order did not go through" and tells the customer
		// it could not place it, seconds after the order reached the kitchen and
		// its own confirmation arrived.
		//
		// That 404 was a lie caused by a mismatch we control. So when the id is
		// not an order, look for the order that just took that item and answer
		// with that: the agent gets a real order, the customer gets the truth.
		if rescued := h.recentOrderContainingItem(orderID); rescued != nil {
			log.Printf("[ORDER] get_order_status asked for %q, which is an item — answering with order %s",
				orderID, rescued.OrderID)
			order = rescued
		} else {
			return fiber.NewError(fiber.StatusNotFound, "order not found")
		}
	}

	if order.WorkspaceID != "" {
		if err := middleware.ValidateWorkspaceAccess(c, string(order.WorkspaceID)); err != nil {
			return err
		}
	}

	return c.Status(fiber.StatusOK).JSON(h.orderForCaller(order, middleware.GetScope(c)))
}

// recentOrderContainingItem finds the newest order, placed moments ago, that
// includes the given item. This exists solely to rescue the agent's malformed
// status lookup — it never runs when a real order id was supplied.
func (h *Handler) recentOrderContainingItem(itemID string) *models.MasterOrder {
	if strings.TrimSpace(itemID) == "" {
		return nil
	}

	cutoff := time.Now().Add(-itemLookupWindow)
	rows, err := h.db.RawDB().Query(`
		SELECT order_id FROM orders
		WHERE created_at >= ?
		ORDER BY created_at DESC
		LIMIT 50`, cutoff.UTC().Format("2006-01-02T15:04:05.999Z"))
	if err != nil {
		log.Printf("[ORDER] item lookup failed for %q: %v", itemID, err)
		return nil
	}
	defer rows.Close()

	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			continue
		}
		ids = append(ids, id)
	}

	for _, id := range ids {
		order, err := h.db.GetOrder(id)
		if err != nil || order == nil {
			continue
		}
		for _, it := range order.Items {
			if it.ItemID == itemID {
				return order
			}
		}
	}
	return nil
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
	// OverrideApproval is the short-lived signed token minted by
	// POST /api/v1/auth/override once the manager has been verified. Preferred
	// over the PIN: the PIN is then checked exactly once, server-side, and an
	// approval granted by fingerprint works too.
	OverrideApproval string `json:"override_approval"`
	Reason           string `json:"reason"`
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
		// A signed approval from /auth/override is enough on its own. This is the
		// path a fingerprint approval takes: it proved the manager to the server
		// once, and carries that proof here rather than a PIN the browser no
		// longer holds. Without it, approving with a fingerprint visibly
		// "succeeded" and the cancel still failed — which is what the operator
		// was seeing.
		if mgrID, ok := approval.Verify(req.OverrideApproval, "VOID_ORDER"); ok {
			log.Printf("[ORDER] cancel of %s authorised by approved manager %s", orderID, mgrID)
		} else {
			// No usable approval: fall back to a direct PIN.
			if req.OverridePIN == "" {
				return fiber.NewError(fiber.StatusUnauthorized,
					"Manager authorisation required: the approval has expired, so enter your PIN again.")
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
		WorkspaceID: func() string {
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

// orderForCaller renders an order for the response.
//
// The WhatsApp AI agent deserialises order responses into a fixed struct
// `Order { orderID, subtotal, tax }`. Our wire format is snake_case
// (`order_id`), so without the camelCase alias the agent reads an EMPTY order id
// — it tells the customer an order was placed and cannot name it, and every
// follow-up tool call (status, kitchen notes) fails on a blank id. Extra keys
// are ignored by the browser POS, so the alias is safe for every caller.
//
// The same struct carries no currency field, so the totals are also rendered as
// display strings in the APP's configured currency. Without them the model is
// left to guess from a bare number and reaches for "$" by habit.
func (h *Handler) orderForCaller(order *models.MasterOrder, scope *middleware.UserScope) fiber.Map {
	out := fiber.Map{
		"order_id":     order.OrderID,
		"orderID":      order.OrderID,
		"order_number": order.OrderNumber,
		"order_type":   order.OrderType,
		"workspace_id": string(order.WorkspaceID),
		"source":       string(order.Source),
		"table_id":     order.TableID,
		"table_label":  order.TableLabel,
		"waiter_name":  order.WaiterName,
		"items":        order.Items,
		"subtickets":   order.SubTickets,
		"subtotal":     order.Subtotal,
		"tax":          order.Tax,
		"total":        order.Total,
		"status":       string(order.Status),
		"server_notes": order.ServerNotes,
		"created_at":   order.CreatedAt,
	}

	if scope != nil && scope.Role == models.RoleAIAssistant {
		money := currency.ResolveCurrency(h.db, string(order.WorkspaceID))
		out["currency_code"] = money.Code
		out["currency_symbol"] = money.Symbol
		out["currency_note"] = "Every amount in this order is in " + money.Code + " (" + money.Symbol + "). Quote them exactly as written."
		out["subtotal_display"] = money.FormatPrice(order.Subtotal)
		out["total_display"] = money.FormatPrice(order.Total)

		// Which side of the house the guest is on. The menu asks for this before
		// ordering, so echo it back on the order: it is what tells staff which POS
		// / station has to process it.
		venues := venuesForOrder(order)
		out["venue"] = strings.Join(sortedKeys(venues), " + ")
		out["venue_note"] = "Tell the customer which side their order is going to and that staff will confirm."

		// Payment is a staff action. Say so in the response the agent reads, so
		// its next message to the customer asks a human to settle the bill
		// instead of pretending to take the money.
		out["payment_status"] = "AWAITING_STAFF"
		out["payment_note"] = "Payment is not handled here. Tell the customer a staff member will come to take payment, and ask them to confirm."

		// What to tell the customer, now that the order actually exists.
		//
		// Without this the assistant has confirmed a change and then had nothing
		// to report: the order number, the line items and the total all exist in
		// the response but the model has to assemble a reply from raw fields,
		// which it did badly enough to leave customers staring at silence. The
		// lines are pre-formatted so there is nothing left to guess.
		out["customer_message"] = buildAIOrderConfirmation(order, money, venuesForOrder(order))

		// The order number is what the guest quotes when they come back about the
		// order — "what happened to YOEZJM?" — and it is the only identifier they
		// hold, since there is no receipt or link. Observed: the order reached the
		// kitchen and the guest was told the order was placed, but the number was
		// left out of the message, so the follow-up they had no way to make.
		out["order_reference"] = order.OrderID
		out["order_reference_note"] = "You MUST tell the customer their order number is " + order.OrderID +
			". It is the only reference they have — there is no receipt or link — so they need it to ask about, change or cancel the order later. Never end the order confirmation without it."

		// A confirmation the model re-words is a confirmation that loses whatever
		// it skipped. Say plainly: this exact text is the reply.
		out["customer_message_rule"] = "Send customer_message to the customer word for word. Do not summarise it, do not rewrite it, do not drop any line, and do not ask a further question before the order number has been given."
		out["order_confirmed"] = true
	}
	return out
}

// venuesForOrder is the set of customer-facing venues on an order.
//
// The order's resolved workspace is the anchor. A shared KITCHEN line adds
// nothing here: once the side of the house is known, a kitchen item is simply
// part of that side's order, and listing it as "Restaurant or Bar & Grill"
// beside "Bar & Grill" reads to the guest — and to the model relaying it — as
// though the order had not been decided.
func venuesForOrder(order *models.MasterOrder) map[string]bool {
	venues := map[string]bool{}

	home := ""
	switch order.WorkspaceID {
	case models.WorkspaceRestaurant:
		home = "Restaurant"
	case models.WorkspaceBarGrill:
		home = "Bar & Grill"
	}

	// An item belonging to the other side still has to be named, or a mixed
	// order would send food to the wrong screen.
	for _, it := range order.Items {
		if v := aiVenueLabel(it.EntityID); v != "" && v != sharedVenueLabel {
			venues[v] = true
		}
	}
	if home != "" {
		venues[home] = true
	}
	return venues
}

// sharedVenueLabel marks an item both sides of the house can serve.
const sharedVenueLabel = "Restaurant or Bar & Grill"

// confirmationLine is one row of the guest's bill.
type confirmationLine struct {
	name      string
	quantity  int
	lineTotal float64
}

// consolidateLines rolls the order's lines up by item for the guest's bill.
//
// The stored order keeps one line per addition, because the kitchen needs each
// addition as its own ticket. Shown raw, though, a guest who asked for two
// pints and then two more was told:
//
//	4x Craft IPA - 26.00
//	2x Craft IPA - 13.00
//	2x Craft IPA - 13.00
//
// which is both wrong-looking and wrong-reading: the first line is the merged
// total and the rest are the same drinks counted again. A running tab is one
// line per drink, so that is what the guest is shown.
//
// Lines with different notes stay separate — "no onions" is a genuinely
// different order.
func consolidateLines(items []models.OrderItem) []confirmationLine {
	type key struct {
		id    string
		notes string
	}

	order := make([]key, 0, len(items))
	merged := make(map[key]*confirmationLine, len(items))

	for _, it := range items {
		k := key{id: it.ItemID, notes: it.Notes}
		line, seen := merged[k]
		if !seen {
			name := it.Name
			if name == "" {
				name = it.ItemID
			}
			line = &confirmationLine{name: name}
			merged[k] = line
			order = append(order, k)
		}
		line.quantity += it.Quantity
		line.lineTotal += it.UnitPrice * float64(it.Quantity)
	}

	out := make([]confirmationLine, 0, len(order))
	for _, k := range order {
		out = append(out, *merged[k])
	}
	return out
}

// buildAIOrderConfirmation is the reply the assistant should send verbatim.
//
// It carries the three things the customer needs and the model kept forgetting:
// that the order is placed, the order number to quote, and the total. Payment is
// handed to a human explicitly, so the assistant does not imply it has taken the
// money.
//
// The order number is not decoration. It is the only handle the guest has —
// there is no receipt, no email and no web link — so it is what they quote when
// they ask about the order later, and what staff read off the screen. It gets
// its own line near the top and is repeated in the closing line, because a
// confirmation without it leaves the guest unable to follow up on anything.
func buildAIOrderConfirmation(order *models.MasterOrder, money currency.CurrencyInfo, venues map[string]bool) string {
	var b strings.Builder

	fmt.Fprintf(&b, "Your order has been placed.\n\n")
	fmt.Fprintf(&b, "Order number: %s\n", order.OrderID)
	b.WriteString("Keep this number - quote it any time you want to check on or change this order.\n\n")

	if order.TableLabel != "" {
		fmt.Fprintf(&b, "Table: %s", order.TableLabel)
		if v := strings.Join(sortedKeys(venues), " + "); v != "" {
			fmt.Fprintf(&b, " (%s)", v)
		}
		b.WriteString("\n")
	} else if v := strings.Join(sortedKeys(venues), " + "); v != "" {
		fmt.Fprintf(&b, "Side: %s\n", v)
	}

	b.WriteString("\n")
	for _, line := range consolidateLines(order.Items) {
		fmt.Fprintf(&b, "- %dx %s - %s\n",
			line.quantity, asciiFold(line.name), money.FormatPrice(line.lineTotal))
	}

	fmt.Fprintf(&b, "\nTotal: %s\n", money.FormatPrice(order.Total))

	// The three reassurances a guest is owed, in one place: the order exists, a
	// human is on it, and they are not the one taking the money.
	//
	// "Our team" was not enough. A guest reading a WhatsApp message at 2pm has no
	// way to tell a restaurant team from an auto-reply, so it is spelled out —
	// this is our on-site staff, in the building, preparing it.
	// Plain ASCII, and that is deliberate rather than lazy.
	//
	// This text crosses two boundaries we do not control before it reaches the
	// guest: the agent's HTTP client and the WhatsApp library. A single
	// character that is not plain ASCII can arrive as "â€”" or "ðŸ¥î", which
	// is not decoration — it reads as a broken message and customers ask what it
	// means. Em dashes become hyphens, emoji are dropped, and the only symbol
	// kept is the naira sign, which carries meaning and is rendered correctly.
	//
	// There is a test, TestConfirmationIsPlainASCII, that fails if a character
	// like this ever comes back.
	b.WriteString("\nYour order has gone straight to our on-site kitchen and bar team - they are preparing it now and it will be with you very soon.\n")
	b.WriteString("A member of our on-site staff will bring it over and take your payment at your table.")
	if v := strings.Join(sortedKeys(venues), " + "); v != "" {
		fmt.Fprintf(&b, " They have been notified for %s.", v)
	}

	fmt.Fprintf(&b, "\n\nIf anything else comes up - another round, a change, or a question about this order - just reply here and quote order number %s. Is there anything else I can help you with?",
		order.OrderID)

	return b.String()
}

// asciiFold reduces text to plain ASCII for the customer-facing confirmation.
//
// Item names come from inventory, which a human typed into the stock screen. One
// smart quote or pasted emoji in a dish name would otherwise carry non-ASCII
// into every guest's WhatsApp message, where it has already proven to arrive
// mangled. Common punctuation is translated to its plain equivalent rather than
// dropped, so "Chef's "Special" Platter" still reads correctly.
func asciiFold(s string) string {
	if s == "" {
		return s
	}
	replacer := strings.NewReplacer(
		"‘", "'", "’", "'", "“", "\"", "”", "\"",
		"–", "-", "—", "-", "…", "...", " ", " ",
		"×", "x", "·", "-", "•", "-",
		"🍽", "", "🍽️", "", "😊", "", "✅", "", "😀", "",
	)
	folded := replacer.Replace(s)

	var b strings.Builder
	b.Grow(len(folded))
	for _, r := range folded {
		if r < 0x80 {
			b.WriteRune(r)
			continue
		}
		if r == '₦' { // the one symbol worth keeping
			b.WriteRune(r)
		}
	}
	return b.String()
}

// totalsByItem renders a line list as "item=quantity" for the log, so a
// complaint about the maths can be read straight off the server.
func totalsByItem(items []models.OrderItem) map[string]int {
	out := map[string]int{}
	for _, it := range items {
		out[it.ItemID] += it.Quantity
	}
	return out
}

// aiTargetItems builds the full line list a guest's bill should end up with.
//
// The assistant does not send a delta. It reads the current bill, works out
// what the new total should be, and sends that: "you have 3, two more" becomes
// quantity 5. Read as an increment that turns 3 into 8, and a second attempt
// turns 8 into 13 — which is exactly what the guest was billed for.
//
// So here, the quantity is the target for that item on this bill. Lines the
// assistant did not mention keep the quantity they already have, because
// "add 2 beers" must not quietly drop the food that came earlier.
//
// Notes are part of the identity: "no onions" is a different order from plain.
func aiTargetItems(existing []models.OrderItem, requested []models.OrderItemRequest) []models.OrderItemRequest {
	type key struct {
		id    string
		notes string
	}

	targets := map[key]int{}
	order := make([]key, 0, len(existing)+len(requested))

	for _, it := range existing {
		k := key{it.ItemID, it.Notes}
		if _, seen := targets[k]; !seen {
			order = append(order, k)
		}
		targets[k] += it.Quantity
	}

	for _, r := range requested {
		k := key{r.ItemID, r.Notes}
		if _, seen := targets[k]; !seen {
			order = append(order, k)
		}
		targets[k] = r.Quantity
	}

	out := make([]models.OrderItemRequest, 0, len(order))
	for _, k := range order {
		q := targets[k]
		if q <= 0 {
			// The guest asked for fewer than are on the bill, or none at all.
			// A zero line is dropped so the item leaves the order and its stock
			// comes back.
			continue
		}
		out = append(out, models.OrderItemRequest{ItemID: k.id, Notes: k.notes, Quantity: q})
	}
	return out
}

// openOrderForTable finds the unpaid order already open on a table.
//
// "Unpaid" is the whole point: an order that has been settled belongs to a
// finished visit, and extending it would quietly change a bill the customer has
// already paid. A transaction against the order is what settles it, and the
// status is checked too, because a voided or cancelled order must never be
// extended either.
func (h *Handler) openOrderForTable(tableID, workspaceID string) (*models.MasterOrder, bool) {
	if strings.TrimSpace(tableID) == "" {
		return nil, false
	}

	rows, err := h.db.RawDB().Query(`
		SELECT order_id
		FROM orders
		WHERE table_id = ?
		  AND (workspace_id = ? OR ? = '')
		  AND status NOT IN ('CANCELLED', 'REFUNDED')
		ORDER BY created_at DESC
		LIMIT 10`, tableID, workspaceID, workspaceID)
	if err != nil {
		log.Printf("[ORDER] open-order lookup failed for table %s: %v", tableID, err)
		return nil, false
	}
	defer rows.Close()

	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			continue
		}
		ids = append(ids, id)
	}

	for _, id := range ids {
		var settled int
		if err := h.db.RawDB().QueryRow(
			`SELECT COUNT(*) FROM transactions WHERE order_id = ?`, id).Scan(&settled); err == nil && settled > 0 {
			continue // already paid for
		}

		order, err := h.db.GetOrder(id)
		if err != nil || order == nil {
			continue
		}
		return order, true
	}
	return nil, false
}

// respondWithAIOrder renders the AI response for an order, whether it was just
// created or extended, so both paths give the guest the same guarantee: the
// order number, the full line items and the new total.
func (h *Handler) respondWithAIOrder(c *fiber.Ctx, order *models.MasterOrder, scope *middleware.UserScope) error {
	responseMap := h.orderForCaller(order, scope)
	responseBytes, _ := json.Marshal(responseMap)

	needsPersist := false
	for i := range order.Items {
		if order.Items[i].ProductGroup == "" || order.Items[i].EntityID == "" {
			if inv, err := h.db.GetInventoryItem(order.Items[i].ItemID); err == nil {
				if order.Items[i].ProductGroup == "" {
					order.Items[i].ProductGroup = inv.ProductGroup
					needsPersist = true
				}
				if order.Items[i].EntityID == "" {
					order.Items[i].EntityID = models.EntityID(inv.EntityID)
					needsPersist = true
				}
			}
		}
	}
	if needsPersist {
		_ = h.db.PersistOrder(order)
	}
	h.dispatchAIOrderToKitchen(order)
	h.broadcastStockDeductions(order.Items)

	confirmation, _ := responseMap["customer_message"].(string)
	go h.deliverAIConfirmation(order, confirmation)

	c.Set("Content-Type", "application/json")
	return c.Status(fiber.StatusCreated).Send(responseBytes)
}

// aiVenueLabel maps an order item's entity onto the customer-facing area, so an
// AI-placed order is attributed to Restaurant or Bar & Grill for the staff who
// has to process it.
func aiVenueLabel(entity models.EntityID) string {
	switch strings.ToUpper(strings.TrimSpace(string(entity))) {
	case "BAR":
		return "Bar & Grill"
	case "GRILL":
		return "Bar & Grill"
	case "RESTAURANT":
		return "Restaurant"
	case "KITCHEN":
		return sharedVenueLabel
	case "":
		return ""
	default:
		return strings.TrimSpace(string(entity))
	}
}

// tableNumberFrom pulls the number out of whatever the caller wrote as a table.
//
// It has to understand "tbl_02" as well as "2" and "table 2", because the
// numeric normalisation above rewrites a bare "2" into "tbl_02" before this
// runs. Without the tbl_ prefix here, the AI's table number never reaches the
// lookup and the order is rejected with "table tbl_02 does not exist" — while
// the real table row is sitting there with TableNumber 2.
func tableNumberFrom(label string) (int, bool) {
	s := strings.TrimSpace(strings.ToLower(label))
	if s == "" {
		// No table was named at all. Must not fall through to table 0.
		return 0, false
	}

	// A table label is a venue phrase with a number on the end, but the model
	// spells it every way: "table 2", "tbl_02", "T7", "bar table 2",
	// "Bar & Grill table 12", "restaurant - 4", "B&G table 1", "bar-and-grill 3".
	// Peeling known venue words off the front was tried first and is fragile —
	// the words overlap ("bar" sits inside "bar-and-grill") so which one gets
	// removed first decides the answer, and a leftover fragment like "and" in
	// front of the number made the whole label unparseable.
	//
	// The number is what matters and there is exactly one of them, so take the
	// last run of digits and ignore the prose around it.

	runs := digitRuns(s)
	switch {
	case len(runs) == 0:
		// "walk-in", "bar" — a venue with no table. Not table zero.
		return 0, false
	case len(runs) > 1 && !strings.ContainsAny(s, " \t"):
		// No prose and more than one number means this is not a table label at
		// all, it is an identifier — a table UUID such as
		// 91d3d812-05a6-4047-8b7d-503d57840f9f, or a raw id like a9407b62-f465.
		// Pulling the last digit group out of one of those would invent a table
		// number nobody asked for.
		return 0, false
	}

	digits := runs[len(runs)-1]

	// Zero-padding is meaningless here: "02" and "2" are the same table.
	trimmed := strings.TrimLeft(digits, "0")
	if trimmed == "" {
		trimmed = "0" // "tbl_00" is table zero, not an unparseable label
	}
	n, err := strconv.Atoi(trimmed)
	if err != nil {
		return 0, false
	}
	return n, true
}

// digitRuns returns every maximal run of digits in s, in order.
func digitRuns(s string) []string {
	var runs []string
	var cur strings.Builder
	flush := func() {
		if cur.Len() > 0 {
			runs = append(runs, cur.String())
			cur.Reset()
		}
	}
	for _, r := range s {
		if r >= '0' && r <= '9' {
			cur.WriteRune(r)
			continue
		}
		flush()
	}
	flush()
	return runs
}

// aiWorkspaceForItems decides which side of the house an AI order belongs to.
//
// The business has two workspaces that bill separately — Restaurant and Bar &
// Grill — and a WhatsApp order lands in whichever one it is filed under. The
// agent's request struct is `{ items, table }` and carries no workspace at all,
// so without this every order silently defaulted to RESTAURANT: a guest ordering
// a Bar drink was billed to a Restaurant table, and the Bar & Grill screen never
// showed the sale.
//
// Three sources are consulted, strongest first:
//
//  1. An explicit venue on the request (workspace_id / venue / workspace), for
//     when the agent is updated to send the guest's answer.
//  2. The table label, because a model that has just been told "Bar & Grill,
//     table 2" will often repeat it as "bar table 2".
//  3. The entities of the items themselves.
//
// It returns decided=false whenever the evidence is mixed or purely shared. The
// shared "exclusive" menu is prepared in the kitchen and sold from both sides,
// so most items carry no side at all — and guessing there is exactly the bug
// this exists to fix.
func (h *Handler) aiWorkspaceForItems(req *models.CreateOrderRequest) (models.WorkspaceID, bool) {
	// 1. Explicit venue from the agent.
	for _, raw := range []string{string(req.WorkspaceID), req.Venue, req.Workspace} {
		if ws, ok := venueWorkspaceToken(raw); ok {
			return ws, true
		}
	}

	// 2. The guest's own words, echoed into the table field.
	if ws, ok := venueWorkspaceToken(req.Table); ok {
		return ws, true
	}

	// 3. What was actually ordered.
	restaurants, barGrills := 0, 0
	for _, item := range req.Items {
		rec, err := h.db.GetInventoryItem(item.ItemID)
		if err != nil || rec == nil {
			continue
		}
		switch ws, ok := venueWorkspaceToken(string(rec.EntityID)); {
		case ok && ws == models.WorkspaceRestaurant:
			restaurants++
		case ok && ws == models.WorkspaceBarGrill:
			barGrills++
		}
	}

	switch {
	case barGrills > 0 && restaurants == 0:
		return models.WorkspaceBarGrill, true
	case restaurants > 0 && barGrills == 0:
		return models.WorkspaceRestaurant, true
	default:
		// Mixed sides, or nothing decisive (the shared kitchen menu).
		return "", false
	}
}

// venueWorkspaceToken recognises a side of the house written any of the ways a
// guest or a model might spell it.
//
// This runs over whatever text arrived — the table label included — so it has to
// be careful with substring matching. "BARGRILL" contains "BAR", but so does
// "BARBER", and filing an order under Bar & Grill because of an unrelated word
// is worse than not answering at all.
func venueWorkspaceToken(raw string) (models.WorkspaceID, bool) {
	s := strings.ToUpper(strings.TrimSpace(raw))
	if s == "" {
		return "", false
	}

	// "B&G" is a common shorthand and collapses into two one-letter tokens once
	// the separators go, so it is caught on the raw string first.
	if strings.Contains(s, "B&G") {
		return models.WorkspaceBarGrill, true
	}

	// Collapse the separators and punctuation models sprinkle in: "bar & grill",
	// "bar-and-grill", "BAR_GRILL", "bar/grill", "at the bar, table 2" all
	// become one comparable form. The punctuation matters: without it "bar,"
	// fails the whole-word test and a guest sitting at the bar is read as
	// having named no venue at all.
	norm := strings.NewReplacer(
		"&", " ", "-", " ", "_", " ", "/", " ", ".", " ",
		",", " ", ";", " ", ":", " ", "'", " ", "(", " ", ")", " ", "#", " ",
	).Replace(s)
	norm = strings.Join(strings.Fields(norm), " ")

	// Restaurant first: "bar" must not win on a string that also says
	// "restaurant", and "rest" is a prefix of "restaurant" so both are matched
	// as whole words.
	if hasWord(norm, "RESTAURANT") || hasWord(norm, "REST") || hasWord(norm, "DINING") {
		return models.WorkspaceRestaurant, true
	}
	if hasWord(norm, "BAR") || hasWord(norm, "BARGRILL") || hasWord(norm, "GRILL") {
		return models.WorkspaceBarGrill, true
	}
	return "", false
}

// hasWord reports whether want appears in s as a whole word.
func hasWord(s, want string) bool {
	for i := 0; i+len(want) <= len(s); i++ {
		if s[i:i+len(want)] != want {
			continue
		}
		beforeOK := i == 0 || s[i-1] == ' '
		afterOK := i+len(want) == len(s) || s[i+len(want)] == ' '
		if beforeOK && afterOK {
			return true
		}
	}
	return false
}

// isAIRequest reports whether the caller is the WhatsApp AI assistant.
func isAIRequest(c *fiber.Ctx) bool {
	role, ok := c.Locals("user_role").(string)
	return ok && role == string(models.RoleAIAssistant)
}

// aiOrderSignature identifies "the same order asked for twice".
//
// It is built from the workspace, the table and the item lines, because that is
// everything that makes two requests the same order. The customer's phone is
// deliberately excluded: two people at one table ordering the same drink are
// two orders.
func aiOrderSignature(req *models.CreateOrderRequest) string {
	lines := make([]string, 0, len(req.Items))
	for _, it := range req.Items {
		id := it.ItemID
		if id == "" {
			id = it.ItemIDAlt
		}
		lines = append(lines, fmt.Sprintf("%s x%d", id, it.Quantity))
	}
	sort.Strings(lines)
	return strings.Join(lines, "|")
}

// entityServesWorkspace reports whether an item is sold on a given side of the
// house.
//
// Inventory has no workspace column — it is one shared pool — so an item's side
// is carried entirely by its entity. The kitchen ("exclusive") menu is prepared
// centrally and sold from both, which is why KITCHEN serves everywhere.
func entityServesWorkspace(entity models.EntityID, ws models.WorkspaceID) bool {
	switch models.EntityID(strings.ToUpper(strings.TrimSpace(string(entity)))) {
	case models.EntityKitchen:
		return true
	case models.EntityBar, models.EntityGrill:
		return ws == models.WorkspaceBarGrill
	case models.EntityRestaurant:
		return ws == models.WorkspaceRestaurant
	default:
		// An item with no entity is sold wherever the guest is sitting; refusing
		// it would break orders for rows that were never classified.
		return true
	}
}

// validateItemsForWorkspace refuses an order that names items the chosen side of
// the house does not sell.
//
// Without this the assistant cheerfully bills a Bar drink to the Restaurant: the
// order lands, looks valid, and the Bar & Grill never sees the sale — so the
// guest is served the wrong drink by whoever happens to be on that side, or not
// at all. The rejection is written for the assistant to relay, and it lists what
// IS available so the customer is advised rather than left waiting on an order
// that was never going to be fulfilled.
func (h *Handler) validateItemsForWorkspace(req *models.CreateOrderRequest) error {
	var unavailable []string
	var outOfStock []string

	for _, item := range req.Items {
		id := item.ItemID
		if id == "" {
			id = item.ItemIDAlt
		}
		rec, err := h.db.GetInventoryItem(id)
		if err != nil || rec == nil {
			unavailable = append(unavailable, fmt.Sprintf("%s (not on the menu)", id))
			continue
		}
		if !entityServesWorkspace(models.EntityID(rec.EntityID), req.WorkspaceID) {
			unavailable = append(unavailable, fmt.Sprintf("%s (%s only)", rec.Name, aiVenueLabel(models.EntityID(rec.EntityID))))
			continue
		}
		if rec.Quantity <= 0 {
			outOfStock = append(outOfStock, rec.Name)
		}
	}

	if len(unavailable) == 0 && len(outOfStock) == 0 {
		return nil
	}

	side := "Restaurant"
	if req.WorkspaceID == models.WorkspaceBarGrill {
		side = "Bar & Grill"
	}

	var b strings.Builder
	if len(unavailable) > 0 {
		fmt.Fprintf(&b, "cannot place this order at %s: %s. ", side, strings.Join(unavailable, ", "))
		b.WriteString("Ask the guest whether they are in the Restaurant or at Bar & Grill, or offer them something that side does have. ")
	}
	if len(outOfStock) > 0 {
		fmt.Fprintf(&b, "Out of stock right now: %s. ", strings.Join(outOfStock, ", "))
		b.WriteString("Tell the guest what is sold out and offer the rest of the menu. ")
	}
	b.WriteString("Do not promise the order will be prepared.")

	return fiber.NewError(fiber.StatusBadRequest, b.String())
}

// aiWithinDedupeWindow reports whether a cached order is recent enough to be a
// retry rather than a genuinely new order.
//
// The dedupe key is derived only from the table and the item lines, so without
// this the guard would refuse the same order forever — including a guest who
// orders the same two things tomorrow. An unparseable or missing timestamp is
// treated as NOT within the window, so a malformed cache row can never silently
// swallow a real order.
func aiWithinDedupeWindow(createdAt string, now time.Time) bool {
	t, err := time.Parse(time.RFC3339, createdAt)
	if err != nil {
		return false
	}
	age := now.Sub(t)
	// A clock that has drifted backwards must not widen the window.
	if age < 0 {
		return true
	}
	return age <= aiDedupeWindow
}

// aiDedupeWindow is how long an identical AI order is treated as a repeat.
//
// Sixty seconds is comfortably longer than the tool retry that causes the
// duplicate (observed at 2s), and comfortably shorter than a guest genuinely
// re-ordering the same thing at the same table through a chat conversation,
// which always passes through another confirmation round trip first.
const aiDedupeWindow = 60 * time.Second

// dedupeRepeatedAIOrder collapses a retried AI order onto the original.
//
// The agent should send an `idempotency_key` and does not, so its tool loop
// re-issuing create_order produced real double-bills: two identical PENDING
// orders, same table, same total, two seconds apart. Returning the original
// rather than a new order is the only outcome that is safe when the caller
// cannot be trusted to be idempotent — the alternative is charging a guest
// twice for one conversation.
//
// It reports handled separately from error because the interesting case is
// success: a Fiber handler returns nil when it has written a response, so a
// `if err != nil { return }` guard would log the collapse and then carry on
// creating the order anyway.
func (h *Handler) dedupeRepeatedAIOrder(c *fiber.Ctx, req *models.CreateOrderRequest, dedupeKey string) (bool, error) {
	if dedupeKey == "" || len(req.Items) == 0 {
		return false, nil
	}
	cacheKey := string(req.WorkspaceID) + ":ai-auto:" + dedupeKey

	cached, err := h.db.GetIdempotencyResponse(cacheKey)
	if err != nil || len(cached) == 0 {
		return false, nil
	}

	var existing map[string]interface{}
	if jsonErr := json.Unmarshal(cached, &existing); jsonErr != nil {
		return false, nil
	}

	// The window is what makes this safe rather than permanent.
	//
	// The key is derived only from the table and the item lines, so it is the
	// SAME key for a guest ordering the same two things tomorrow as it is for a
	// tool retry two seconds after they ordered them. Without an expiry the guard
	// silently refuses every repeat order from then on — which is exactly the
	// kind of quiet data loss that is harder to notice than the double-billing
	// it was introduced to fix.
	if createdAt, ok := existing["created_at"].(string); ok {
		if !aiWithinDedupeWindow(createdAt, time.Now()) {
			return false, nil
		}
	}

	if id, _ := existing["order_id"].(string); id != "" {
		log.Printf("[ORDER] collapsed a repeated AI order for table %s onto existing order %s", req.TableLabel, id)
	}

	c.Set("Content-Type", "application/json")
	// 200, not 201: nothing new was created, and the distinction is what a
	// well-behaved caller uses to decide whether to retry.
	return true, c.Status(fiber.StatusOK).Send(cached)
}

// applyTableAlias folds the agent's `table` field into TableID.
//
// The prebuilt agent's CreateOrderRequest is `{ items, table }` — it has no
// `table_id` field at all, so without this the table number the guest gives is
// silently discarded and the dine-in bill lands with no table on it. The
// dedicated TableID wins when both are present, so the POS/frontend contract is
// untouched.
func applyTableAlias(req *models.CreateOrderRequest) {
	if req == nil {
		return
	}
	if strings.TrimSpace(req.TableID) == "" {
		req.TableID = strings.TrimSpace(req.Table)
	}
}

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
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
		"orderID":      orderID, // camelCase alias for the WhatsApp AI agent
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
