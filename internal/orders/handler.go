package orders

import (
	"bytes"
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

type ExternalOrderHook interface {
	OnOrderStatusChanged(rmsOrderID, rmsStatus, note string)
}

type Handler struct {
	service  *OrderService
	security *security.SecurityService
	hub      *wshub.Hub
	printer  *printer.Router
	db       database.DB
	extHook  ExternalOrderHook
}

func (h *Handler) SetExternalOrderHook(hook ExternalOrderHook) {
	h.extHook = hook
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

	if req.ExtraCharges != nil || req.ExtraChargesTotal > 0 {
		order.ExtraCharges = req.ExtraCharges
		order.ExtraChargesTotal = req.ExtraChargesTotal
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

	// BroadcastOrderUpdated carries no workspace in its payload, so it is
	// deliberately dropped for workspace-scoped terminals to avoid leaking one
	// side of the house into the other. That leaves a POS sitting on the right
	// workspace with no way to learn the bill changed, which is how "add 2 more"
	// on an existing bill could leave the terminal showing a total that is no
	// longer the one the guest is about to pay. This event does carry the
	// workspace, so the terminal that owns the bill does hear about it.
	h.announceOrderChanged(updatedOrder, "items_updated")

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
		if patched, ok := coerceNumericTableFields(c.Body()); ok {
			err = json.Unmarshal(patched, &req)
		}
		if err != nil {
			return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
		}
	}
	for index := range req.Items {
		if req.Items[index].ItemID == "" {
			// Accept the field names the assistant actually has to hand. The
			// menu calls it "id"; the order request calls it "itemID"; and
			// sometimes the model reaches for "name" instead. Rejecting an
			// otherwise perfect order over a field name costs the sale and
			// tells the guest nothing useful.
			for _, alias := range []string{req.Items[index].ItemIDAlt, req.Items[index].ID} {
				if alias != "" {
					req.Items[index].ItemID = alias
					break
				}
			}
		}
		if req.Items[index].ItemID == "" && req.Items[index].Name != "" {
			if resolved, err := h.resolveItemIDByName(req.Items[index].Name); err == nil {
				req.Items[index].ItemID = resolved
			}
		}
		if req.Items[index].ItemID == "" {
			// Relayable: the assistant has to tell the guest rather than retry.
			return fiber.NewError(fiber.StatusBadRequest,
				fmt.Sprintf("cannot tell which item %q is: no id was given and no menu item has that name. "+
					"Ask the guest what they would like to order, choose the item from the menu, "+
					"and place the order again with that item's exact id in the itemID field.",
					req.Items[index].Name))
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
			// Delivery orders are fulfilled and dispatched from the Restaurant delivery desk,
			// regardless of whether they contain kitchen food or bar drinks.
			isAIDelivery := req.OrderType == "DELIVERY" ||
				strings.HasPrefix(strings.ToLower(strings.TrimSpace(req.Table)), "delivery") ||
				strings.HasPrefix(strings.ToLower(strings.TrimSpace(req.TableID)), "delivery")
			if isAIDelivery {
				req.WorkspaceID = models.WorkspaceRestaurant
				venueKnown = true
			} else if ws, decided := h.aiWorkspaceForItems(&req); decided {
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

	// Remember exactly what was asked for before any of the normalisation below
	// rewrites it.
	//
	// The "table not found" refusal has to quote the guest's own words back to
	// the assistant so it can ask them again. It used to quote req.TableLabel,
	// which is only ever set on a *successful* lookup, so every failure said
	// `no table matches ""` — an empty search term. The assistant could not work
	// out what had been looked up, so it retried the identical call three times
	// and the guest got nothing but silence.
	requestedTable := strings.TrimSpace(req.TableID)

	// If the AI assistant passed a shorthand saved address (e.g. "Home", "Office",
	// "Delivery", "saved address"), resolve it against the customer's address book.
	// Never resolve a saved delivery address when the table clearly names Pickup,
	// Walk-in, Takeout, or Takeaway.
	if isAIRequest(c) && !isPickupRequestString(requestedTable) &&
		!strings.HasPrefix(strings.ToLower(requestedTable), "walk") &&
		!strings.EqualFold(requestedTable, "takeout") &&
		!strings.EqualFold(requestedTable, "takeaway") {
		guestPhone := ai.ResolveActiveGuestPhoneForOrder(h.db, requestedTable, req.Items)
		if guestPhone != "" {
			query := requestedTable
			if query == "" || strings.EqualFold(query, "delivery") || strings.EqualFold(query, "delivery:") {
				query = "default"
			}
			if resolvedAddr, ok := ai.ResolveCustomerSavedAddress(h.db, guestPhone, query); ok && resolvedAddr != "" {
				requestedTable = resolvedAddr
				req.TableID = resolvedAddr
				req.Table = resolvedAddr
			}
		}
	}

	// AI Delivery & Walk-In / Takeaway / Pickup parsing:
	// The agent's request struct is {items, table} and has no separate order_type
	// or delivery_address field, so it passes "Delivery: <address>" for delivery,
	// "Pickup" for in-restaurant self-collection, or "Restaurant Walk-in" for walk-in.
	aiHandledOrderType := false
	if isAIRequest(c) && requestedTable == "" &&
		strings.TrimSpace(req.Venue) == "" &&
		strings.TrimSpace(req.Workspace) == "" &&
		strings.TrimSpace(req.OrderType) == "" {
		return fiber.NewError(fiber.StatusBadRequest,
			"cannot place this order yet because the \"table\" field was left empty. "+
				"FOLLOW THESE RULES: "+
				"1) If the guest chose DELIVERY (outside the business premises): NEVER ask whether they are in the Restaurant or at Bar & Grill! "+
				"If they already gave their name (or it is known on file), active call line (or WhatsApp fallback), and delivery address with number and street name (landmark is optional) or have a confirmed saved address in context, call create_order right now with \"table\" set to \"Delivery: <Customer Name> (<Phone or WhatsApp>) - <street address>\". "+
				"If any required delivery detail is missing, briefly ask ONLY for the missing detail(s): Name (only if unknown), Active call line (or stick with WhatsApp if unavailable), and Delivery address (number and street name; landmark optional), then call create_order. "+
				"2) If the guest chose PICKUP (coming to the restaurant to collect themselves — NEVER delivery, no delivery address/fee): set \"table\" to \"Pickup\". "+
				"3) If the guest is DINE-IN on the premises: ask whether they are in the Restaurant or at Bar & Grill and their table number, then set \"table\" to \"Restaurant table <N>\" or \"Bar & Grill table <N>\". "+
				"4) If the guest is WALK-IN / TAKEAWAY on the premises: ask whether they are at the Restaurant or Bar & Grill, then set \"table\" to \"Restaurant Walk-in\" or \"Bar & Grill Walk-in\".")
	}
	if isAIRequest(c) && requestedTable != "" {
		if aiType, aiAddr, matched := parseAIDeliveryOrTakeaway(requestedTable); matched {
			aiHandledOrderType = true
			guestPhoneForGuard := ai.ResolveActiveGuestPhoneForOrder(h.db, requestedTable, req.Items)
			if aiType == "DELIVERY" && guestPhoneForGuard != "" && recentConversationChosePickup(h.db, guestPhoneForGuard) {
				log.Printf("[ORDER] Overriding accidental AI DELIVERY -> WALK_IN Pickup for %s (table=%q)", guestPhoneForGuard, requestedTable)
				aiType = "WALK_IN"
				aiAddr = "Pickup"
			}
			if aiType == "DELIVERY" {
				if aiAddr == "" {
					// Attempt to resolve against customer's saved address
					if guestPhone := guestPhoneForGuard; guestPhone != "" {
						if resolvedAddr, ok := ai.ResolveCustomerSavedAddress(h.db, guestPhone, "default"); ok && resolvedAddr != "" {
							if rType, rAddr, rMatch := parseAIDeliveryOrTakeaway(resolvedAddr); rMatch && deliveryAddressLooksComplete(rAddr) {
								aiType = rType
								aiAddr = rAddr
								requestedTable = resolvedAddr
							}
						}
					}
				}
				if aiAddr == "" {
					return fiber.NewError(fiber.StatusBadRequest,
						"cannot place this delivery order yet: no delivery details were given. "+
							"Do NOT ask whether the guest is in the Restaurant or at Bar & Grill. "+
							"Briefly ask ONLY for the missing delivery details: Name (only if unknown), Active call line (or stick with WhatsApp if unavailable), and Delivery address (number and street name; landmark is optional). "+
							"Note that delivery fee is added before payment, then pass \"Delivery: <Customer Name> (<Phone or WhatsApp>) - <street address>\".")
				}
				lowerAddr := strings.ToLower(aiAddr)
				isPlaceholderAddr := strings.Contains(lowerAddr, "saved address") || strings.Contains(lowerAddr, "address on file") || strings.Contains(lowerAddr, "saved delivery") || strings.Contains(lowerAddr, "not provided")
				if !deliveryAddressLooksComplete(aiAddr) || isPlaceholderAddr {
					// Check if this returning customer has a complete saved delivery address on file
					guestPhone := guestPhoneForGuard
					if guestPhone == "" {
						if pStart := strings.Index(requestedTable, "("); pStart >= 0 {
							if pEnd := strings.Index(requestedTable[pStart:], ")"); pEnd > 0 {
								guestPhone = strings.TrimSpace(requestedTable[pStart+1 : pStart+pEnd])
							}
						}
					}
					if guestPhone != "" {
						if resolvedAddr, ok := ai.ResolveCustomerSavedAddress(h.db, guestPhone, "default"); ok && resolvedAddr != "" {
							if rType, rAddr, rMatch := parseAIDeliveryOrTakeaway(resolvedAddr); rMatch && deliveryAddressLooksComplete(rAddr) {
								aiType = rType
								aiAddr = rAddr
								requestedTable = resolvedAddr
							}
						}
					}
				}
				if !deliveryAddressLooksComplete(aiAddr) || strings.Contains(strings.ToLower(aiAddr), "saved address") || strings.Contains(strings.ToLower(aiAddr), "address on file") {
					return fiber.NewError(fiber.StatusBadRequest,
						"cannot place this delivery order yet: the delivery address is incomplete or a placeholder ('saved address'). "+
							"The rider needs an actual street address (number and street name; landmark is optional). "+
							"Briefly ask for their missing details: Name (only if unknown), Active call line (or stick with WhatsApp if unavailable), and Delivery address (number and street name). "+
							"Do NOT ask whether they are in the Restaurant or at Bar & Grill. "+
							"Then place the order with \"Delivery: <Customer Name> (<Phone or WhatsApp>) - <street address>\".")
				}
				venueKnown = true
				req.OrderType = "DELIVERY"
				req.TableID = ""
				req.Table = ""
				sanitizedLabel := ai.SanitizeDeliveryLabel(h.db, ai.ResolveActiveGuestPhoneForOrder(h.db, requestedTable, req.Items), "Delivery: "+aiAddr)
				sanitizedAddr := strings.TrimSpace(sanitizedLabel)
				if strings.HasPrefix(strings.ToLower(sanitizedAddr), "delivery:") {
					sanitizedAddr = strings.TrimSpace(sanitizedAddr[len("delivery:"):])
				}
				req.TableLabel = sanitizedLabel
				if req.ServerNotes == "" {
					req.ServerNotes = "Delivery Address: " + sanitizedAddr
				} else if !strings.Contains(req.ServerNotes, sanitizedAddr) {
					req.ServerNotes += " | Delivery Address: " + sanitizedAddr
				}
			} else if aiType == "WALK_IN" {
				venueKnown = true
				req.OrderType = "WALK_IN"
				req.TableID = ""
				req.Table = ""
				if strings.EqualFold(aiAddr, "Pickup") || isPickupRequestString(requestedTable) {
					req.TableLabel = "Pickup"
					if req.ServerNotes == "" {
						req.ServerNotes = "Pickup (In-Restaurant)"
					} else if !strings.Contains(strings.ToLower(req.ServerNotes), "pickup") {
						req.ServerNotes += " | Pickup (In-Restaurant)"
					}
				} else if req.TableLabel == "" {
					req.TableLabel = "Takeout"
				}
			}
		}
	}

	// Strip the side of the house off the front of the table field.
	//
	// The agent is told to write "Bar & Grill table 2" because its request
	// struct has no venue field. That leaves the venue baked into the table
	// name, so "Restaurant table Q" has to become "Q" before it can be matched
	// against a real table — otherwise no lettered or named table resolves and
	// every guest who gives one gets a refusal.
	if !aiHandledOrderType {
		req.TableID = stripVenuePrefix(req.TableID)
		req.Table = stripVenuePrefix(req.Table)

		if tblNum, err := strconv.Atoi(req.TableID); err == nil {
			req.TableID = fmt.Sprintf("tbl_%02d", tblNum)
		}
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
		if existingTbl, tblErr := h.db.GetTable(req.TableID); tblErr != nil || existingTbl == nil || !venueKnown || existingTbl.WorkspaceID != string(req.WorkspaceID) {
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
				case len(hits) == 1 && (!venueKnown || strings.EqualFold(hits[0].ws, string(req.WorkspaceID))):
					// Only one side has this table (and the guest did not name the other side),
					// so the table IS the venue.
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

	isWalkInTable := strings.HasPrefix(strings.ToLower(req.TableID), "walk-in") ||
		strings.HasPrefix(strings.ToLower(req.TableID), "walk in") ||
		strings.ToLower(req.TableID) == "takeout" ||
		strings.ToLower(req.TableID) == "takeaway" ||
		isPickupRequestString(req.TableID) ||
		(strings.ToLower(req.TableID) == "delivery" && req.OrderType != "DINE_IN")

	// A guest who is not sitting anywhere still gets a table field, because the
	// agent's request struct has nowhere else to put it: it writes
	// "Walk-in" or "Takeout" and expects the server to understand.
	//
	// Those are not table rows, so leaving the string in place meant the
	// persistence layer rejected it and the guest was told "the order system
	// errored out" — a 500 for a completely ordinary takeaway. Clearing it puts
	// the order on the walk-in path, which is what was meant.
	if isWalkInTable {
		isDeliv := strings.ToLower(req.TableID) == "delivery" || req.OrderType == "DELIVERY"
		isPickup := isPickupRequestString(req.TableID) || isPickupRequestString(req.TableLabel)
		req.TableID = ""
		if isDeliv {
			if req.TableLabel == "" {
				req.TableLabel = "Delivery"
			}
		} else if isPickup {
			req.TableLabel = "Pickup"
		} else if req.TableLabel == "" {
			req.TableLabel = "Takeout"
		}
	}

	// The agent's request struct is `{items, table}` — it never sends
	// order_type. A named physical table therefore arrives with an empty type,
	// every DINE_IN check below is skipped, and an unknown table only blows up
	// deep in the persistence layer as a 500 the assistant reports to the
	// customer as "the order system errored out". Inferring DINE_IN here means
	// the table is actually validated, and the guest gets a real answer.
	//
	// A takeaway is the mirror image: no table at all means nobody is sitting
	// down, so it is a walk-in rather than a bill with a missing table.
	if roleStr, ok := c.Locals("user_role").(string); ok && roleStr == string(models.RoleAIAssistant) && req.OrderType == "" {
		if req.TableID != "" {
			req.OrderType = "DINE_IN"
		} else {
			req.OrderType = "WALK_IN"
			if req.TableLabel == "" {
				req.TableLabel = "Takeout"
			}
		}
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

		// Resilient Table Resolution:
		// If table lookup failed by ID, or if the table found belongs to another workspace (e.g. tablet sent
		// table number or a table ID from a sister workspace with identical table number), resolve the
		// target physical table within req.WorkspaceID.
		if tbl == nil || tblErr != nil || tbl.WorkspaceID != string(req.WorkspaceID) {
			targetNum := 0
			if tbl != nil && tbl.TableNumber > 0 {
				targetNum = tbl.TableNumber
			} else {
				if n, ok := tableNumberFrom(req.TableID); ok {
					targetNum = n
				} else if n, ok := tableNumberFrom(req.Table); ok {
					targetNum = n
				} else if n, ok := tableNumberFrom(req.TableLabel); ok {
					targetNum = n
				}
			}

			matchedInWS := false
			if targetNum > 0 && req.WorkspaceID != "" {
				_, wsTables, listErr := h.db.GetTables(string(req.WorkspaceID))
				if listErr == nil {
					for _, t := range wsTables {
						if t.TableNumber == targetNum {
							tbl = &t
							tblErr = nil
							matchedInWS = true
							req.TableID = t.ID
							if req.TableLabel == "" {
								req.TableLabel = fmt.Sprintf("Table %02d", t.TableNumber)
							}
							break
						}
					}
				}
			}
			// If an AI guest normalized "4" -> "tbl_04" (which belongs to Restaurant),
			// and Bar & Grill has no Table 4, treat it as table-not-found in Bar & Grill
			// so the guest receives Bar & Grill's valid table list and guidance.
			if !matchedInWS && isAIRequest(c) && tbl != nil && req.WorkspaceID != "" && tbl.WorkspaceID != string(req.WorkspaceID) {
				tbl = nil
			}
		}

		if tblErr != nil || tbl == nil {
			asked := requestedTable
			if asked == "" {
				asked = "(nothing)"
			}
			where := string(req.WorkspaceID)
			if where == "" {
				where = "this restaurant"
			}
			valid := h.tableNumbersForWorkspace(req.WorkspaceID)
			msg := `table not found: there is no table called "` + asked + `" at ` + where + `. ` +
				`Tell the guest now that we could not find that table, and ask them for a valid table number. ` +
				`Suggest that they check around their table for the right table number sign in case they are not sure or entered the wrong one. ` +
				`Do NOT call create_order again with the same table - you will be refused again and the guest will get no reply at all. `
			if len(valid) > 0 {
				msg += `The valid table numbers at ` + where + ` are: ` + valid + `. `
			}
			msg += `Also confirm which side of the house they are on (Restaurant or Bar & Grill), then place the order once with ` +
				`the table field written as "Bar & Grill table 2" or "Restaurant table 2" - the side of the house goes in front of the table number.`
			if isAIRequest(c) {
				venueDisplay := "our venue"
				switch req.WorkspaceID {
				case models.WorkspaceRestaurant:
					venueDisplay = "the Restaurant"
				case models.WorkspaceBarGrill:
					venueDisplay = "Bar & Grill"
				}
				ai.DeliverTableGuidance(h.db, asked, venueDisplay, valid)
			}
			return fiber.NewError(fiber.StatusBadRequest, msg)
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
	if isAIRequest(c) && req.IdempotencyKey == "" {
		dedupeTarget := req.TableID
		if dedupeTarget == "" && req.OrderType == "DELIVERY" && req.TableLabel != "" {
			dedupeTarget = req.TableLabel
		}
		if dedupeTarget != "" {
			aiDedupeKey = aiOrderSignature(&req) + "@" + dedupeTarget
			if handled, err := h.dedupeRepeatedAIOrder(c, &req, aiDedupeKey); handled {
				if err != nil {
					return err
				}
				return nil
			}
		}
	}

	// Prevent a blind LLM follow-up turn (e.g. customer replying "Ok" or asking
	// about their rider after payment confirmation/dispatch) from re-submitting
	// the exact same items and generating a duplicate staged order & second bill.
	if isAIRequest(c) && len(req.Items) > 0 && strings.TrimSpace(req.OrderID) == "" {
		if handled, err := h.guardPostConfirmationDuplicateAIOrder(c, &req, scope); handled {
			return err
		}
	}

	// Do not file an order against a guessed side of the house.
	//
	// Restaurant and Bar & Grill are separate businesses. An order placed under the
	// wrong one never reaches the staff who have to serve it: it sits on the other
	// terminal's pending bills, or nowhere they look, while the customer is told it
	// is on its way. Most of the menu is sold from both sides, so there is often
	// nothing to infer from — which makes holding the order the only honest option.
	if isAIRequest(c) && !venueKnown && req.OrderType != "DELIVERY" && req.OrderType != "WALK_IN" {
		return fiber.NewError(fiber.StatusBadRequest,
			"cannot place this order yet: I do not know whether the guest is in the Restaurant or at Bar & Grill. "+
				"Ask the guest which side they are on, then place the order again with \"venue\" set to RESTAURANT or BAR_GRILL. "+
				"Also ask how many they want and whether that is portions or bottles, and confirm the table number for dine-in.")
	}

	// An order may only contain items that side of the house actually sells.
	if err := h.validateItemsForWorkspace(&req, isAIRequest(c)); err != nil {
		log.Printf("[AI-ORDER] CreateOrder validation error: %v, table=%q, items=%+v", err, requestedTable, req.Items)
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
		var (
			open      *models.MasterOrder
			found     bool
			stagedErr error
		)
		open, found, stagedErr = h.openStagedOrderForAI(c, &req)
		if stagedErr != nil {
			// Order exists but is finalised (receipt printed) — tell the guest.
			return fiber.NewError(fiber.StatusConflict, stagedErr.Error())
		}
		if !found {
			activePhone := ai.ResolveActiveConversationPhoneForOrder(h.db, req.TableID, req.Items)
			if activePhone == "" && !ai.HasAnyRecentConversation(h.db) {
				open, found = h.openOrderForTable(req.TableID, string(req.WorkspaceID))
				if !found && req.OrderType == "DELIVERY" && req.TableLabel != "" {
					open, found = h.openOrderForDelivery(req.TableLabel, string(req.WorkspaceID))
				}
			}
		}
		if found {
			desired := aiTargetItems(open.Items, req.Items)
			if len(desired) == 0 {
				return fiber.NewError(fiber.StatusBadRequest,
					"the order would end up empty — the guest asked for fewer items than are already on this bill, which needs a staff member to sort out")
			}

			before := totalsByItem(open.Items)
			openWS := string(open.WorkspaceID)
			if openWS == "" {
				openWS = string(req.WorkspaceID)
			}
			updated, _, diff, err := h.service.UpdateOrderItems(open, desired, getTaxRate(h.db, openWS))
			if err != nil {
				return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
			}

			var settledCount int
			if h.db != nil {
				_ = h.db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = ?`, updated.OrderID).Scan(&settledCount)
			}
			if settledCount == 0 {
				updated.Status = models.OrderStatusStaged
			}

			log.Printf("[ORDER] AI updated existing order %s on %s: %v -> %v",
				open.OrderID, open.TableLabel, before, totalsByItem(updated.Items))

			if err := h.persistOrderAtomic(updated, diff, req.DeferInventory); err != nil {
				return err
			}
			// The diff, not the order: only the lines the guest actually changed are
			// new work for the kitchen. Handing over the whole bill re-printed
			// everything already being cooked.
			return h.respondWithAIOrder(c, updated, scope, diff)
		}
	}

	order, err := h.service.CreateOrder(req, getTaxRate(h.db, string(req.WorkspaceID)))
	if err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
	}
	if isAIRequest(c) {
		// Every WhatsApp order - delivery, dine-in and walk-in - is prepaid.
		// Stage it: do NOT send it to KDS, the printer, dispatch, or active
		// bills until staff confirm the payment.
		order.Status = models.OrderStatusStaged
		if req.Source == "" {
			req.Source = models.SourceWhatsAppMiniApp
			order.Source = req.Source
		}
		// Tag items with catalog entity/product_group BEFORE persisting so that
		// staged orders retain authoritative metadata when payment is confirmed later.
		if h.db != nil {
			for i := range order.Items {
				it := &order.Items[i]
				if inv, invErr := h.db.GetInventoryItem(it.ItemID); invErr == nil {
					if it.ProductGroup == "" || it.ProductGroup == "FOOD" {
						if inv.ProductGroup != "" {
							it.ProductGroup = inv.ProductGroup
						}
					}
					if it.EntityID == "" || it.EntityID == models.EntityRestaurant {
						if inv.EntityID != "" {
							it.EntityID = models.EntityID(inv.EntityID)
						}
					}
				}
			}
		}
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
	// dispatch, so once released (non-staged), route kitchen-fulfilled
	// items (EXCLUSIVE/STANDARD) and GRILL items to KDS/printers.
	if isAIRequest(c) && order.Status != models.OrderStatusStaged {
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

	if isAIRequest(c) && order.Status == models.OrderStatusStaged {
		guestPhone := ai.LinkStagedOrderToGuest(h.db, order.OrderID)
		if guestPhone != "" {
			if order.OrderType == "DELIVERY" || strings.HasPrefix(strings.ToLower(order.TableLabel), "delivery:") {
				cleanLabel := ai.SanitizeDeliveryLabel(h.db, guestPhone, order.TableLabel)
				cleanNotes := ai.SanitizeDeliveryText(h.db, guestPhone, order.ServerNotes)
				if cleanLabel != order.TableLabel || cleanNotes != order.ServerNotes {
					order.TableLabel = cleanLabel
					order.ServerNotes = cleanNotes
					_, _ = h.db.RawDB().Exec(`UPDATE orders SET table_label = ?, server_notes = ? WHERE order_id = ?`, cleanLabel, cleanNotes, order.OrderID)
				}
			}
			log.Printf("[ORDER] staged order %s linked to conversation %s", order.OrderID, guestPhone)
			go ai.RefreshCustomerProfile(h.db, guestPhone)
		}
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
		h.deliverAIConfirmation(order, confirmation)
	}

	// Tell every open terminal that a bill now exists.
	//
	// This was the missing half of the WhatsApp story: the order was written
	// correctly and the guest was told the number, but nothing reached the POS,
	// so the bill only appeared after a staff member happened to refresh. A
	// guest waiting at a table with their order on the kitchen screen and no
	// bill to settle is the worst outcome this system can produce, and the
	// broadcast is what closes it.
	if order.Status != models.OrderStatusStaged {
		h.announceOrderChanged(order, "created")
	}

	c.Set("Content-Type", "application/json")
	return c.Status(fiber.StatusCreated).Send(responseBytes)
}

// announceOrderChanged pushes an ORDER_CREATED event so live POS terminals
// re-read /orders/active and the bill appears without a refresh.
//
// The payload carries identity only. The client re-syncs rather than patching
// its own state, because the tab shape (table label, workspace, kitchen status,
// VAT) is derived on the server and a half-correct local patch would drift out
// of step with the bill — which is the one number a guest is about to be
// charged.
func (h *Handler) DispatchAIOrderToKitchen(order *models.MasterOrder) {
	h.dispatchAIOrderToKitchen(order)
}

func (h *Handler) AnnounceOrderChanged(order *models.MasterOrder, reason string) {
	h.announceOrderChanged(order, reason)
}

func (h *Handler) GetPaymentLines(workspaceID string) []string {
	p := paymentDetailsForWorkspace(h.db, workspaceID)
	return p.Lines()
}

func (h *Handler) announceOrderChanged(order *models.MasterOrder, reason string) {
	if h.hub == nil || order == nil {
		return
	}
	h.hub.BroadcastOrderCreated(orderChangedPayload(order, reason))
}

// orderChangedPayload builds the ORDER_CREATED event.
//
// workspace_id is not decoration. The hub scopes delivery by reading it, and it
// is the only field that says which side of the house a bill belongs to. Leave
// it out and either every terminal in the venue refreshes for a bill that is
// not theirs, or none of them do.
func orderChangedPayload(order *models.MasterOrder, reason string) fiber.Map {
	return fiber.Map{
		"order_id":     order.OrderID,
		"order_number": order.OrderNumber,
		"table_id":     order.TableID,
		"table_label":  order.TableLabel,
		"order_type":   order.OrderType,
		"workspace_id": string(order.WorkspaceID),
		"source":       order.Source,
		"change":       reason,
		"total":        order.Total,
	}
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
	h.dispatchAIItemsToStations(order, order.Items)
}

// dispatchAIItemsToStations routes only the lines it is given.
//
// Splitting the two callers apart is what stops an order being re-printed in
// full every time it is touched. A guest who adds one more drink to a bill of
// six items must put one line on the grill printer, not six: a reprint of the
// whole bill makes the kitchen cook the first five courses a second time, and
// staff learn to ignore the printer, which is how a genuinely new ticket stops
// being made at all.
//
// Passing an empty slice therefore means "nothing to make", and is different
// from passing nil, which means "the whole order".
func (h *Handler) dispatchAIItemsToStations(order *models.MasterOrder, lines []models.OrderItem) {
	// Route each line to the station that actually prepares it.
	//
	// Sub-tickets are generated ONLY for:
	//   1. EXCLUSIVE items (prepared centrally, dispatched to designated exclusive/kitchen printer).
	//   2. GRILL items (dispatched to designated grill printer).
	// Other items like regular FOOD, DRINKS, and BAR do NOT produce sub-tickets;
	// they appear on the final customer receipt.
	byStation := map[models.EntityID][]models.OrderItem{}
	for _, it := range lines {
		if h.db != nil && (it.ProductGroup == "" || it.EntityID == "") {
			if inv, invErr := h.db.GetInventoryItem(it.ItemID); invErr == nil {
				if it.ProductGroup == "" && inv.ProductGroup != "" {
					it.ProductGroup = inv.ProductGroup
				}
				if it.EntityID == "" && inv.EntityID != "" {
					it.EntityID = models.EntityID(inv.EntityID)
				}
			}
		}
		station, ok := aiStationFor(it)
		if !ok {
			continue
		}
		byStation[station] = append(byStation[station], it)
	}

	for station, items := range byStation {
		h.dispatchAIStationSubTicket(order, station, items)
	}
}

// isDrinkItem checks if an order item is a beverage/drink that should never
// produce a kitchen/grill sub-ticket.
func isDrinkItem(it models.OrderItem) bool {
	pg := strings.ToUpper(strings.TrimSpace(string(it.ProductGroup)))
	if pg == "BAR" || pg == "DRINKS" || pg == "DRINK" || pg == "BEVERAGE" || pg == "BEVERAGES" {
		return true
	}
	entity := strings.ToUpper(strings.TrimSpace(string(it.EntityID)))
	if entity == "BAR" {
		return true
	}
	name := strings.ToLower(strings.TrimSpace(it.Name))
	id := strings.ToLower(strings.TrimSpace(it.ItemID))
	if strings.Contains(id, "drink") || strings.Contains(id, "beverage") || strings.Contains(id, "wine") || strings.Contains(id, "beer") || strings.Contains(id, "cocktail") || strings.Contains(id, "softdrink") {
		return true
	}
	words := strings.FieldsFunc(name, func(r rune) bool {
		return !('a' <= r && r <= 'z' || 'A' <= r && r <= 'Z' || '0' <= r && r <= '9')
	})
	drinkWords := map[string]bool{
		"water": true, "7up": true, "pepsi": true, "coke": true, "coca-cola": true,
		"fanta": true, "sprite": true, "soda": true, "beer": true, "wine": true,
		"gin": true, "tonic": true, "chapman": true, "cocktail": true, "malt": true,
		"juice": true, "beverage": true, "beverages": true, "drink": true, "drinks": true,
		"whisky": true, "whiskey": true, "vodka": true, "tequila": true, "rum": true,
		"champagne": true, "spirit": true, "spirits": true, "liqueur": true, "brandy": true,
		"stout": true, "lager": true, "cider": true, "heineken": true, "guinness": true,
	}
	for _, w := range words {
		if drinkWords[w] {
			return true
		}
	}
	return false
}

// isExclusiveItem checks if an item belongs to the exclusive/standard station.
func isExclusiveItem(it models.OrderItem) bool {
	if isDrinkItem(it) {
		return false
	}
	pg := strings.ToUpper(strings.TrimSpace(string(it.ProductGroup)))
	if pg == "EXCLUSIVE" || pg == "STANDARD" {
		return true
	}
	entity := strings.ToUpper(strings.TrimSpace(string(it.EntityID)))
	if entity == "KITCHEN" || entity == "EXCLUSIVE" {
		return true
	}
	id := strings.ToLower(strings.TrimSpace(it.ItemID))
	if strings.HasPrefix(id, "exclusive_") || strings.Contains(id, "exclusive") {
		return true
	}
	return false
}

// isGrillItem checks if an item belongs to the grill station.
func isGrillItem(it models.OrderItem) bool {
	if isDrinkItem(it) {
		return false
	}
	pg := strings.ToUpper(strings.TrimSpace(string(it.ProductGroup)))
	if pg == "GRILL" {
		return true
	}
	entity := strings.ToUpper(strings.TrimSpace(string(it.EntityID)))
	if entity == "GRILL" {
		return true
	}
	id := strings.ToLower(strings.TrimSpace(it.ItemID))
	if strings.HasPrefix(id, "bargrill_") && !isExclusiveItem(it) {
		return true
	}
	return false
}

// aiStationFor decides which station prepares an item, if any.
//
// Exclusive items go to the designated Exclusive / Kitchen printer.
// Grill items go to the designated Grill printer.
// Other items (regular FOOD, DRINKS, BAR) come out only on the final receipt
// and do not produce a sub-ticket.
func aiStationFor(it models.OrderItem) (models.EntityID, bool) {
	if isDrinkItem(it) {
		return "", false
	}
	if isGrillItem(it) {
		return models.EntityGrill, true
	}
	if isExclusiveItem(it) {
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
	if h == nil || h.printer == nil {
		return
	}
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
		if rec, err := h.db.GetInventoryItem(it.ItemID); err == nil && rec != nil {
			h.hub.BroadcastInventoryUpdated(*rec)
			if rec.RecipeJSON != "" && rec.RecipeJSON != "{}" && rec.RecipeJSON != "[]" {
				var recipe map[string]float64
				if err := json.Unmarshal([]byte(rec.RecipeJSON), &recipe); err == nil {
					for ingredientID := range recipe {
						if !seen[ingredientID] {
							seen[ingredientID] = true
							if ingRec, ingErr := h.db.GetInventoryItem(ingredientID); ingErr == nil && ingRec != nil {
								h.hub.BroadcastInventoryUpdated(*ingRec)
							}
						}
					}
				}
			}
		} else {
			h.hub.BroadcastInventoryUpdated(fiber.Map{"deducted_item_id": it.ItemID})
		}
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
		if h.extHook != nil {
			h.extHook.OnOrderStatusChanged(orderID, string(req.Status), fmt.Sprintf("Kitchen ticket %s marked %s", subTicketID, strings.ToLower(string(req.Status))))
		}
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
		if (pg == "EXCLUSIVE" || pg == "STANDARD") && !isDrinkItem(item) {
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
		if order.InventoryDeducted || order.Source != models.SourceCraveyApp {
			for _, item := range order.Items {
				if item.Quantity > 0 {
					restockItems = append(restockItems, database.StockDeduction{
						ItemID:   item.ItemID,
						Quantity: float64(item.Quantity),
					})
				}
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

	// Update any associated ai_conversation and ai_conversation_orders
	var convPhone string
	if h.db != nil {
		_ = h.db.RawDB().QueryRow(`SELECT phone FROM ai_conversations WHERE staged_order_id = ? OR linked_order_id = ? LIMIT 1`, orderID, orderID).Scan(&convPhone)
		_, _ = h.db.RawDB().Exec(`
			UPDATE ai_conversations
			SET staged_order_id = '',
				order_stage = 'CANCELLED',
				receipt_url = '',
				updated_at = unixepoch()
			WHERE staged_order_id = ? OR linked_order_id = ?`, orderID, orderID)
		_, _ = h.db.RawDB().Exec(`UPDATE ai_conversation_orders SET status = 'CANCELLED' WHERE order_id = ?`, orderID)
	}

	wsID := ""
	if order != nil {
		wsID = string(order.WorkspaceID)
		h.announceOrderChanged(order, "cancelled")
	}
	if h.extHook != nil {
		h.extHook.OnOrderStatusChanged(orderID, "CANCELLED", req.Reason)
	}

	// Broadcast status change to all clients
	h.hub.BroadcastOrderStatusChanged(fiber.Map{
		"order_id":     orderID,
		"status":       "CANCELLED",
		"reason":       req.Reason,
		"workspace_id": wsID,
	})

	if convPhone != "" && order != nil {
		money := currency.ResolveCurrency(h.db, string(order.WorkspaceID))
		var paidCount int
		var orderStage string
		if h.db != nil {
			_ = h.db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = ?`, orderID).Scan(&paidCount)
			_ = h.db.RawDB().QueryRow(`SELECT order_stage FROM ai_conversations WHERE staged_order_id = ? OR linked_order_id = ? LIMIT 1`, orderID, orderID).Scan(&orderStage)
		}
		isPaidAndConfirmed := paidCount > 0 || orderStage == "CONFIRMED" || string(order.Status) == "PAID"

		var cancelMsg string
		if isPaidAndConfirmed {
			cancelMsg = fmt.Sprintf("Your order #%s has been cancelled on our system. Since payment was confirmed, your full refund of %s will be processed by our team shortly. Please reply with the bank account details (Bank Name, Account Number, and Account Name) where you would like the money to be transferred to. We apologize for any inconvenience!", order.OrderID, money.FormatPrice(order.Total))
		} else {
			cancelMsg = fmt.Sprintf("Your order #%s has been cancelled on our system. As no payment was verified for this order, no charges were deducted. Would you like to start a fresh new order, or continue from where you stopped?", order.OrderID)
		}
		go func(p, msg string) {
			if sendErr := ai.SendViaBridge(h.db, p, msg); sendErr != nil {
				log.Printf("[ORDER] failed to send cancellation WhatsApp message to %s: %v", p, sendErr)
			}
		}(convPhone, cancelMsg)
	}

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
func callerTableString(order *models.MasterOrder) string {
	if order == nil {
		return ""
	}
	if order.TableLabel != "" {
		return order.TableLabel
	}
	return order.TableID
}

// callerOrderItems formats order line items so both the browser POS (snake_case
// `item_id`, `unit_price`) and the prebuilt Rust WhatsApp agent (`itemID`,
// `price`, unsigned `quantity`, non-null `items` array) deserialise cleanly.
func callerOrderItems(items []models.OrderItem) []fiber.Map {
	out := make([]fiber.Map, 0, len(items))
	for _, it := range items {
		qty := it.Quantity
		if qty < 0 {
			qty = 0
		}
		m := fiber.Map{
			"item_id":    it.ItemID,
			"itemID":     it.ItemID,
			"entity_id":  it.EntityID,
			"name":       it.Name,
			"unit_price": it.UnitPrice,
			"price":      it.UnitPrice,
			"quantity":   qty,
			"printed":    it.Printed,
		}
		if it.ProductGroup != "" {
			m["product_group"] = it.ProductGroup
		}
		if it.Discount != 0 {
			m["discount"] = it.Discount
		}
		if it.Notes != "" {
			m["notes"] = it.Notes
		}
		out = append(out, m)
	}
	return out
}

func (h *Handler) orderForCaller(order *models.MasterOrder, scope *middleware.UserScope) fiber.Map {
	sanitizedOrder := order
	if order != nil && (order.OrderType == "DELIVERY" || strings.HasPrefix(strings.ToLower(order.TableLabel), "delivery:")) {
		copyOrd := *order
		copyOrd.TableLabel = ai.SanitizeDeliveryText(h.db, "", order.TableLabel)
		copyOrd.ServerNotes = ai.SanitizeDeliveryText(h.db, "", order.ServerNotes)
		sanitizedOrder = &copyOrd
	}
	out := fiber.Map{
		"order_id":            sanitizedOrder.OrderID,
		"orderID":             sanitizedOrder.OrderID,
		"order_number":        sanitizedOrder.OrderNumber,
		"order_type":          sanitizedOrder.OrderType,
		"workspace_id":        string(sanitizedOrder.WorkspaceID),
		"source":              string(sanitizedOrder.Source),
		"table_id":            sanitizedOrder.TableID,
		"table_label":         sanitizedOrder.TableLabel,
		"table":               callerTableString(sanitizedOrder),
		"waiter_name":         sanitizedOrder.WaiterName,
		"items":               callerOrderItems(sanitizedOrder.Items),
		"subtickets":          sanitizedOrder.SubTickets,
		"subtotal":            sanitizedOrder.Subtotal,
		"tax":                 sanitizedOrder.Tax,
		"extra_charges":       sanitizedOrder.ExtraCharges,
		"extra_charges_total": sanitizedOrder.ExtraChargesTotal,
		"total":               sanitizedOrder.Total,
		"status":              string(sanitizedOrder.Status),
		"server_notes":        sanitizedOrder.ServerNotes,
		"created_at":          sanitizedOrder.CreatedAt,
	}

	if scope != nil && scope.Role == models.RoleAIAssistant {
		money := currency.ResolveCurrency(h.db, string(order.WorkspaceID))
		out["currency_code"] = money.Code
		out["currency_symbol"] = money.Symbol
		out["currency_note"] = "Every amount in this order is in " + money.Code + " (" + money.Symbol + "). Quote them exactly as written."
		// For AI requests, the prebuilt WhatsApp agent desktop binary only deserialises
		// `Order { orderID, subtotal, tax }` and lacks `total`. When extra charges exist
		// (such as delivery fees and takeaway packs), order.Subtotal is only the raw items subtotal.
		// If order.Total > 0, set out["subtotal"] to order.Total so the AI agent reads and quotes
		// the true total order amount (including extra charges) rather than under-quoting the subtotal.
		if order.Total > 0 {
			out["subtotal"] = order.Total
			out["subtotal_display"] = money.FormatPrice(order.Total)
		} else {
			out["subtotal_display"] = money.FormatPrice(order.Subtotal)
		}
		out["total_display"] = money.FormatPrice(order.Total)
		if order.Tax <= 0 {
			out["tax_note"] = "Tax is 0 (0% VAT). Do NOT mention or add any tax to the bill or order confirmation."
		}

		isDelivery := sanitizedOrder.OrderType == "DELIVERY"
		deliveryAddr := strings.TrimSpace(sanitizedOrder.TableLabel)
		if strings.HasPrefix(strings.ToLower(deliveryAddr), "delivery:") {
			deliveryAddr = strings.TrimSpace(deliveryAddr[len("delivery:"):])
		}

		// Which side of the house the guest is on (for on-premises orders), or
		// Delivery when the customer ordered for outside the business premises.
		if isDelivery {
			out["venue"] = "Delivery"
			out["venue_note"] = "This is a delivery order outside the business premises. Do NOT ask whether the customer is in the Restaurant or at Bar & Grill."
			out["delivery_address"] = deliveryAddr
			out["delivery_address_note"] = "Use these exact delivery details for dispatch. If the customer's full name, active phone number, house/plot number, street, area, or nearest landmark is missing, ask the customer for the missing detail before staff send the bill."
			out["payment_status"] = "AWAITING_STAFF"
			out["payment_note"] = "Payment is not handled by you. Do NOT accept or promise cash on delivery. Tell the customer our team is preparing the bill with the delivery fee, that the bill will be sent here, and that the order will only be prepared and dispatched after payment is confirmed."
		} else {
			venues := venuesForOrder(order)
			out["venue"] = strings.Join(sortedKeys(venues), " + ")
			out["venue_note"] = "Tell the customer which side their order is going to and that staff will confirm."
			out["payment_status"] = "AWAITING_STAFF"
			out["payment_note"] = "Payment is not handled by you. Do NOT offer cash or card payments. Tell the customer the bill with bank transfer details will be sent here and the kitchen will only start after their bank transfer payment is confirmed."
		}

		// What to tell the customer, now that the order actually exists.
		//
		// Without this the assistant has confirmed a change and then had nothing
		// to report: the order number, the line items and the total all exist in
		// the response but the model has to assemble a reply from raw fields,
		// which it did badly enough to leave customers staring at silence. The
		// lines are pre-formatted so there is nothing left to guess.
		if order.Status == models.OrderStatusCancelled {
			var paidCount int
			var orderStage string
			if h.db != nil {
				_ = h.db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = ?`, order.OrderID).Scan(&paidCount)
				_ = h.db.RawDB().QueryRow(`SELECT order_stage FROM ai_conversations WHERE staged_order_id = ? OR linked_order_id = ? LIMIT 1`, order.OrderID, order.OrderID).Scan(&orderStage)
			}
			isPaid := paidCount > 0 || orderStage == "CONFIRMED" || string(order.Status) == "PAID"

			out["order_state"] = "CANCELLED"
			out["order_confirmed"] = false
			out["status_description"] = "Order cancelled"
			if isPaid {
				out["status_instruction"] = fmt.Sprintf("Order #%s has been CANCELLED. Payment was confirmed (%s). Tell the customer their full refund of %s will be processed by staff and ask them where they want the money transferred to (Bank Name, Account Number, and Account Name).", order.OrderID, money.FormatPrice(order.Total), money.FormatPrice(order.Total))
				out["customer_message"] = fmt.Sprintf("Your order #%s has been cancelled on our system. Since payment was confirmed, your full refund of %s will be processed by our team shortly. Please reply with the bank account details (Bank Name, Account Number, and Account Name) where you would like the money to be transferred to.", order.OrderID, money.FormatPrice(order.Total))
				out["order_state_note"] = fmt.Sprintf("Order #%s is CANCELLED with confirmed payment. Tell the customer their refund of %s will be processed and ask where they want the money transferred to.", order.OrderID, money.FormatPrice(order.Total))
			} else {
				out["status_instruction"] = fmt.Sprintf("Order #%s was CANCELLED before payment was confirmed. Do NOT offer or discuss a refund because no payment was taken. Tell the customer the order is cancelled with zero charges, and ask if they would like to start a fresh new order or continue from where they stopped.", order.OrderID)
				out["customer_message"] = fmt.Sprintf("Your order #%s has been cancelled. As no payment was verified, no charges were deducted. Would you like to start a fresh order or continue from where you stopped?", order.OrderID)
				out["order_state_note"] = fmt.Sprintf("Order #%s is CANCELLED without payment. No refund applies. Prompt them to start a new order or continue from where they stopped.", order.OrderID)
			}
		} else if order.Status == models.OrderStatusStaged {
			var orderStage string
			if h.db != nil {
				_ = h.db.RawDB().QueryRow("SELECT order_stage FROM ai_conversations WHERE staged_order_id = ? LIMIT 1", order.OrderID).Scan(&orderStage)
			}
			out["payment_status"] = "STAGED_AWAITING_CHARGES"
			if orderStage == "AWAITING_PAYMENT" {
				out["status_description"] = "Bill sent to customer; awaiting bank transfer payment receipt"
				out["status_instruction"] = "The bill has already been sent to this customer with bank account details. Do NOT offer to confirm or place the order yourself, and do NOT call create_order again for the same items. Even if the customer says 'Done' or claims they have paid, ONLY staff clicking 'Confirm Payment' in the POS is the source of truth before an order can be processed. Tell the customer to complete the bank transfer and send their payment receipt screenshot here. Do NOT offer cash or ATM card payment."
				if isDelivery {
					out["customer_message"] = fmt.Sprintf("Your bill for order #%s has been sent with the delivery fee included. Please transfer to the account details and reply with your payment receipt screenshot. Once our staff confirm your bank transfer, your order will be prepared for dispatch.", order.OrderID)
				} else {
					out["customer_message"] = fmt.Sprintf("Your order #%s is ready and the bill has been sent. Please transfer to the account details and reply with your payment receipt screenshot so our team can confirm it before the kitchen begins (WhatsApp orders are bank transfer only — cash and card are not accepted).", order.OrderID)
				}
			} else if orderStage == "PAYMENT_SUBMITTED" {
				out["status_description"] = "Payment receipt submitted; awaiting staff verification"
				out["status_instruction"] = "The customer has uploaded their payment receipt. Staff are currently verifying it in the POS. Even if the customer says 'Done' or claims they have paid, ONLY staff clicking 'Confirm Payment' in the POS is the source of truth. Do NOT tell them it is confirmed yet and do NOT call create_order again."
				if isDelivery {
					out["customer_message"] = fmt.Sprintf("We have received your payment receipt for order #%s! Our team is verifying it now. Once confirmed, your order will be prepared for dispatch and the rider will contact you.", order.OrderID)
				} else {
					out["customer_message"] = fmt.Sprintf("We have received your payment receipt for order #%s! Our team is verifying it right now. Once confirmed, your order will be sent straight to the kitchen.", order.OrderID)
				}
			} else {
				out["status_description"] = "Order staged; awaiting staff extra charges and bill"
				if isDelivery {
					out["status_instruction"] = "This delivery order is noted. Our staff are preparing the bill with the delivery fee. Tell the customer concisely in one message that the order is noted and the final bill will be sent here shortly, and that payment confirmation by staff is required before dispatch. Even if the customer says 'Done' or claims they have paid, ONLY staff clicking 'Confirm Payment' in the POS is the source of truth. Do NOT say the order is on the way and do NOT call create_order again for the same items."
					out["customer_message"] = fmt.Sprintf("Order #%s has been noted! Delivery address: %s. Your final bill with the delivery fee will be sent here shortly.", order.OrderID, deliveryAddr)
				} else if isPickupRequestString(order.TableLabel) || strings.Contains(strings.ToLower(order.ServerNotes), "pickup") {
					out["status_instruction"] = "This pickup order is noted for in-restaurant collection (NOT delivery). Do NOT mention delivery or ask for a delivery address. Tell the customer concisely in one message that Pickup order #" + order.OrderID + " is noted and the final bill will be sent here shortly for full payment before kitchen prep starts. Even if the customer says 'Done' or claims they have paid, ONLY staff clicking 'Confirm Payment' in the POS is the source of truth."
					out["customer_message"] = fmt.Sprintf("Order #%s has been noted for Pickup! Your final bill will be sent here shortly.", order.OrderID)
				} else {
					out["status_instruction"] = "This order is noted. Tell the customer concisely in one message that the order is noted and the final bill will be sent here shortly. Even if the customer says 'Done' or claims they have paid, ONLY staff clicking 'Confirm Payment' in the POS is the source of truth."
					out["customer_message"] = fmt.Sprintf("Order #%s has been noted! Your final bill will be sent here shortly.", order.OrderID)
				}
			}
			out["order_state"] = "STAGED"
			out["order_state_note"] = "Order " + order.OrderID + " is STAGED and awaiting bill preparation and staff payment confirmation in the POS. Even if the customer claims they have paid, ONLY staff clicking 'Confirm Payment' in the POS is the source of truth. Do NOT create a duplicate order for the same items, and do NOT tell the customer it has gone to the kitchen, is on the way, or has been handed to a rider."
			out["order_confirmed"] = false
		} else {
			pd := paymentDetailsForWorkspace(h.db, "WHATSAPP")
			if !pd.Configured() {
				pd = paymentDetailsForWorkspace(h.db, string(order.WorkspaceID))
			}
			out["customer_message"] = buildAIOrderConfirmation(
				order, money, venuesForOrder(order),
				pd,
			)
			if isDelivery && (order.Status == models.OrderStatusPending || order.Status == models.OrderStatusProcessing) {
				out["order_state"] = "PAID"
				out["order_state_note"] = "Order " + order.OrderID + " is PAID and is being prepared for dispatch. Do NOT ask for payment again and do NOT tell the customer it has been delivered; staff will mark it Delivered once the rider hands it over."
			} else {
				out["order_state"] = "PLACED"
				out["order_state_note"] = "Order " + order.OrderID + " is ALREADY PLACED and has gone to the kitchen. " +
					"Do NOT ask the customer to confirm it again, and do NOT create a second order for it. " +
					"If they want to change it, send the WHOLE order again with the new quantities and it will be updated on this same order, keeping the number " + order.OrderID + ". " +
					"Quantities you send are the TOTAL they want on the bill, never an extra amount on top of it."
			}
			out["order_confirmed"] = true
		}

		// The order number is what the guest quotes when they come back about the
		// order — "what happened to YOEZJM?" — and it is the only identifier they
		// hold, since there is no receipt or link. Observed: the order reached the
		// kitchen and the guest was told the order was placed, but the number was
		// left out of the message, so the follow-up they had no way to make.
		out["order_reference"] = order.OrderID
		out["order_reference_note"] = "You MUST tell the customer their order number is " + order.OrderID +
			". It is the only reference they have - there is no receipt or link - so they need it to ask about, change or cancel the order later. Never end the order confirmation without it."

		// A confirmation the model re-words is a confirmation that loses whatever
		// it skipped. Say plainly: this exact text is the reply.
		out["customer_message_rule"] = "Send customer_message to the customer word for word. Do not summarise it, do not rewrite it, do not drop any line, and do not ask a further question before the order number has been given."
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
// payment is read from Settings at the moment this message is built — never
// cached, never compiled in — so the account details a guest is given are
// whatever the business currently has configured. Change the number in
// Settings and the next order quotes the new one; there is no second copy to
// keep in step.
//
// It carries the three things the customer needs and the model kept forgetting:
// that the order is placed, the order number to quote, and the total. Payment is
// handed to a human explicitly, so the assistant does not imply it has taken the
// money.
//
// The order number is not decoration. It is the only handle the guest has -
// there is no receipt, no email and no web link - so it is what they quote when
// they ask about the order later, and what staff read off the screen. It sits on
// the second line.
//
// This message is deliberately short. It ran to about twenty-five lines before,
// with the order number buried under four sentences of reassurance and a
// paragraph about transfers. A guest reading it on a phone at a table had to
// scroll to find their own order number. Same facts, roughly a third of the
// lines, with the number where it can be found immediately.
//
// It stays plain ASCII, and that is deliberate rather than lazy. This text
// crosses two boundaries we do not control before it reaches the guest: the
// agent's HTTP client and the WhatsApp library. A single character that is not
// plain ASCII can arrive as "â€”" or "ðŸ¥î", which is not decoration - it
// reads as a broken message and customers ask what it means. Em dashes become
// hyphens, emoji are dropped, and the only symbol kept is the naira sign, which
// carries meaning and is rendered correctly. The warmth comes from the wording
// instead. TestConfirmationIsPlainASCII fails if that ever slips.
func buildAIOrderConfirmation(order *models.MasterOrder, money currency.CurrencyInfo, venues map[string]bool, payment PaymentDetails) string {
	var b strings.Builder

	// "Our team" was not enough. A guest reading a WhatsApp message has no way to
	// tell a restaurant from an auto-reply, so the human is named rather than
	// assumed.
	//
	// The order number goes on the FIRST line, with the good news, because it is
	// the one thing the guest must be able to find without scrolling and there
	// is no receipt, email or web link to look it up on. The warmth comes from
	// the wording: this text is plain ASCII because a single emoji crosses two
	// boundaries we do not control (the agent's HTTP client, then the WhatsApp
	// library) and has already reached guests as mojibake. See
	// TestConfirmationIsPlainASCII.
	fmt.Fprintf(&b, "Your order has been placed! Order number: %s\n", order.OrderID)

	if order.OrderType == "DELIVERY" {
		addr := strings.TrimSpace(order.TableLabel)
		if strings.HasPrefix(strings.ToLower(addr), "delivery:") {
			addr = strings.TrimSpace(addr[len("delivery:"):])
		}
		if addr != "" {
			fmt.Fprintf(&b, "Delivery address: %s\n", asciiFold(addr))
		}
	} else if order.TableLabel != "" {
		fmt.Fprintf(&b, "Table: %s", asciiFold(order.TableLabel))
		if v := strings.Join(sortedKeys(venues), " + "); v != "" {
			fmt.Fprintf(&b, " (%s)", v)
		}
		b.WriteString("\n")
	} else if v := strings.Join(sortedKeys(venues), " + "); v != "" {
		fmt.Fprintf(&b, "Side: %s\n", v)
	}

	// One line for the items rather than a line each. A six-item order was taking
	// six lines to say what one line says perfectly well. The guard matters: an
	// order with no parsed items used to print a bare "Items:" and read as a
	// truncated message.
	if parts := itemSummaryLine(order); parts != "" {
		fmt.Fprintf(&b, "%s\n", parts)
	}

	fmt.Fprintf(&b, "Total: %s\n", money.FormatPrice(order.Total))

	// One sentence covers all three reassurances a guest is owed: the order is
	// being made now, a person is doing it, and they are not the one taking the
	// money. It used to take four lines to say the same three things.
	if order.OrderType == "DELIVERY" {
		fmt.Fprintf(&b, "\nPreparing it now. A member of our on-site staff will arrange delivery and take your payment.")
	} else {
		fmt.Fprintf(&b, "\nPreparing it now. A member of our on-site staff will bring it over and take your payment.")
	}
	fmt.Fprintf(&b, "\nNote: Delivery fees or extra charges may be applied to your order after everything is settled.")

	// Where to send the money, when it has been configured in Settings.
	//
	// Order matters here. The guest is told how to pay BEFORE the conversation is
	// flagged for a person, so by the time staff see it the guest already has
	// the details and is transferring, and what staff have to do is confirm the
	// money arrived. A transfer quoted without an order number as the reference
	// cannot be matched to a bill, so the number goes out with it.
	if payment.Configured() {
		b.WriteString("\n\nPaying by transfer? Send it to:")
		for _, line := range payment.Lines() {
			fmt.Fprintf(&b, "\n%s", line)
		}
		fmt.Fprintf(&b, "\nPlease quote order number %s as the reference and reply here when sent so we can confirm it has arrived.", order.OrderID)
	}

	fmt.Fprintf(&b, "\n\nIs there anything else I can help you with? Quote %s.",
		order.OrderID)

	return b.String()
}

// itemSummaryLine renders the order's contents on a single line, or "" when
// nothing could be parsed.
//
// Returning "" rather than a bare "Items:" matters: an order whose lines failed
// to consolidate used to reach the guest as a message with an empty label on it,
// which reads as a truncated or broken confirmation.
func itemSummaryLine(order *models.MasterOrder) string {
	var parts []string
	for _, line := range consolidateLines(order.Items) {
		if line.name == "" {
			continue
		}
		parts = append(parts, fmt.Sprintf("%s x%d", asciiFold(line.name), line.quantity))
	}
	if len(parts) == 0 {
		return ""
	}
	return "Items: " + strings.Join(parts, ", ")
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
//
// The workspace must match exactly, with no wildcard for an unknown one. This
// lookup is what merges a new WhatsApp request into a bill that is already open,
// so a loose match is how two different customers end up sharing one order
// number: a Restaurant guest's drink landed on a Bar & Grill table's existing
// bill and both parties were quoted the same reference. Creating a fresh order
// when the workspace is unknown costs an extra number; merging into somebody
// else's bill costs a wrong bill and a refund.
//
// One bill per table is still correct and intended — two people sharing a table
// share its bill, and "add another round" has to land on the same number.
func (h *Handler) openStagedOrderForAI(c *fiber.Ctx, req *models.CreateOrderRequest) (*models.MasterOrder, bool, error) {
	// 1. Explicit order_id in the request — trust it if we can find the order.
	cleanOrderID := strings.TrimSpace(strings.TrimPrefix(req.OrderID, "#"))
	if cleanOrderID != "" {
		if o, err := h.db.GetOrder(cleanOrderID); err == nil && o != nil {
			if open, finalised := h.checkActiveOrderForAI(o); open {
				return finalised, true, nil
			} else if finalised == nil {
				// Cancelled/refunded — do not block with a finalised error; fall through.
			} else {
				return nil, false, fmt.Errorf(
					"order #%s has already been finalised and the receipt has been printed. "+
						"Tell the customer that order #%s is closed and offer to start a fresh new order so there won't be any mix-up.",
					o.OrderID, o.OrderID,
				)
			}
		}
	}

	// 2. Identify the guest by the conversation state.
	guestPhone := ai.ResolveActiveConversationPhoneForOrder(h.db, req.TableID, req.Items)
	if guestPhone != "" {
		var stagedID, linkedID, stage string
		err := h.db.RawDB().QueryRow(
			`SELECT COALESCE(staged_order_id,''), COALESCE(linked_order_id,''), COALESCE(order_stage,'')
			   FROM ai_conversations WHERE phone = ?`, guestPhone,
		).Scan(&stagedID, &linkedID, &stage)
		if err == nil {
			// 2a. Staged (pre-confirmation) order path.
			if stagedID != "" && stage != "CONFIRMED" {
				if o, err := h.db.GetOrder(stagedID); err == nil && o != nil {
					if open, ret := h.checkActiveOrderForAI(o); open && matchesAIOrderTarget(ret, req) {
						return ret, true, nil
					}
				}
			}
			// 2b. Active / confirmed order path — payment confirmed but receipt not yet printed.
			//     linked_order_id is set when staff confirm payment on a staged order.
			//
			// That pointer outlives the order it names. A guest who ordered last
			// week still has linked_order_id set, and refusing the new order
			// because the OLD one is settled is not a correction — it is a
			// returning customer who can never order again. Observed: one
			// closed order on a chat, then every later create_order answered
			// with "the order has already been finalised" and the guest told
			// the restaurant's system was down.
			//
			// So a settled link is dropped here and a fresh order is allowed. The
			// link only keeps its meaning while the order it points at is still
			// open, which is exactly the case where adding items belongs on it.
			if linkedID != "" {
				if o, err := h.db.GetOrder(linkedID); err == nil && o != nil {
					if open, ret := h.checkActiveOrderForAI(o); open {
						if matchesAIOrderTarget(ret, req) {
							return ret, true, nil
						}
					} else if ret != nil {
						if _, unlinkErr := h.db.RawDB().Exec(
							`UPDATE ai_conversations SET linked_order_id = '', updated_at = unixepoch()
							   WHERE phone = ? AND linked_order_id = ?`, guestPhone, linkedID); unlinkErr != nil {
							log.Printf("[ORDER] could not clear settled conversation link %s on %s: %v", linkedID, guestPhone, unlinkErr)
						}
						log.Printf("[ORDER] guest %s: order %s is settled — starting a new order instead of refusing it", guestPhone, o.OrderID)
					}
				}
			}
		}
	}
	return nil, false, nil
}

func matchesAIOrderTarget(o *models.MasterOrder, req *models.CreateOrderRequest) bool {
	if o == nil || req == nil {
		return true
	}
	if strings.TrimSpace(req.OrderID) != "" {
		return true
	}
	if req.OrderType != "" && o.OrderType != "" && !strings.EqualFold(req.OrderType, o.OrderType) {
		return false
	}
	if req.TableID != "" && o.TableID != "" && !strings.EqualFold(req.TableID, o.TableID) {
		return false
	}
	if req.OrderType == "DINE_IN" && req.WorkspaceID != "" && o.WorkspaceID != "" && !strings.EqualFold(string(req.WorkspaceID), string(o.WorkspaceID)) {
		return false
	}
	return true
}

// checkActiveOrderForAI returns (true, order) when the order is open and unpaid,
// making it legal to add items before payment is settled.
// It returns (false, nil) when the order is closed/cancelled/not found.
// It returns (false, order) when the order is already paid or fulfilled.
func (h *Handler) checkActiveOrderForAI(o *models.MasterOrder) (bool, *models.MasterOrder) {
	if o == nil {
		return false, nil
	}
	// Cancelled orders cannot be extended.
	if o.Status == models.OrderStatusCancelled {
		return false, nil
	}
	// FULFILLED orders have had their receipt printed — signal finalised.
	if o.Status == models.OrderStatusFulfilled {
		return false, o
	}
	// Check the transactions table: once payment is recorded (or receipt printed),
	// the order is settled and a subsequent WhatsApp order starts a fresh staged bill.
	var settled int
	_ = h.db.RawDB().QueryRow(
		`SELECT COUNT(*) FROM transactions WHERE order_id = ?`, o.OrderID,
	).Scan(&settled)
	if settled > 0 {
		return false, o
	}
	// Order is open and unpaid — safe to add.
	return true, o
}

func (h *Handler) openOrderForTable(tableID, workspaceID string) (*models.MasterOrder, bool) {
	if strings.TrimSpace(tableID) == "" {
		return nil, false
	}
	workspaceID = strings.ToUpper(strings.TrimSpace(workspaceID))
	if workspaceID == "" {
		// Without this the query would match any order on the table, including
		// one belonging to the other side of the house.
		return nil, false
	}

	rows, err := h.db.RawDB().Query(`
		SELECT order_id
		FROM orders
		WHERE table_id = ?
		  AND workspace_id = ?
		  AND status NOT IN ('CANCELLED', 'REFUNDED')
		ORDER BY created_at DESC
		LIMIT 10`, tableID, workspaceID)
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
		// Skip fulfilled / cancelled orders.
		if order.Status == models.OrderStatusCancelled || order.Status == models.OrderStatusFulfilled {
			continue
		}
		return order, true
	}
	return nil, false
}

// respondWithAIOrder renders the AI response for an order, whether it was just
// created or extended, so both paths give the guest the same guarantee: the
// order number, the full line items and the new total.
//
// changed is the signed per-item delta on the update path, and nil on the create
// path. It is what gets sent to the kitchen and what gets broadcast as stock
// movement. Getting this wrong is not cosmetic: passing the whole order instead
// of the delta re-prints the entire bill every time a guest adds a drink, so the
// kitchen cooks the earlier courses again and staff stop reading the printer.
func (h *Handler) respondWithAIOrder(c *fiber.Ctx, order *models.MasterOrder, scope *middleware.UserScope, changed []models.OrderItem) error {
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

	// The delta needs the same treatment, and this is load-bearing rather than
	// tidiness. The assistant's request is {items, table}: it sends neither an
	// entity nor a product group, so the diff items arrive blank and nothing can
	// tell a grill line from a bar line. Without this, a guest adding two more
	// chicken to a bill the kitchen already had produced no ticket at all — the
	// extra food was never made, and the guest was told it was on its way.
	for i := range changed {
		if inv, err := h.db.GetInventoryItem(changed[i].ItemID); err == nil {
			if changed[i].ProductGroup == "" || changed[i].ProductGroup == "FOOD" {
				if inv.ProductGroup != "" {
					changed[i].ProductGroup = inv.ProductGroup
				}
			}
			if changed[i].EntityID == "" || changed[i].EntityID == models.EntityRestaurant {
				if inv.EntityID != "" {
					changed[i].EntityID = models.EntityID(inv.EntityID)
				}
			}
		}
	}

	// Lines the kitchen still has to make. Only increases: a guest who takes
	// something off the bill has not asked for it to be cooked.
	toPrint := aiLinesToCook(changed)
	if len(toPrint) == 0 {
		log.Printf("[ORDER] AI order %s: nothing new to make (no increase on the bill)", order.OrderID)
	}

	isStaged := order.Status == models.OrderStatusStaged
	if !isStaged {
		// A staged order is not work for the kitchen or the rider yet. It only
		// becomes work after staff confirm the payment. Sending it here was how
		// an unpaid WhatsApp order could reach the KDS just because the guest
		// added a drink while waiting for the bill.
		h.dispatchAIItemsToStations(order, toPrint)

		// Stock movement is the delta, for the same reason: the live inventory
		// panels deduct what they are told, and re-announcing the whole bill would
		// deduct everything a second time.
		h.broadcastStockDeductions(changed)
	}

	billChanged := false
	for _, it := range changed {
		if it.Quantity != 0 {
			billChanged = true
			break
		}
	}

	// Announce the order card update so active-bill panels refresh immediately.
	if !isStaged && billChanged {
		h.announceOrderChanged(order, "updated")
		// Update the ai_conversation_orders total so the conversation panel
		// shows the correct amount after additions.
		_, _ = h.db.RawDB().Exec(
			`UPDATE ai_conversation_orders SET total = ? WHERE order_id = ?`,
			order.Total, order.OrderID,
		)
	}

	if isStaged {
		ai.EnsureStagedOrderLinked(h.db, order.OrderID, billChanged)
		if billChanged {
			// The bill the customer may already be looking at is now stale. Put
			// the conversation back to "build the bill" so staff re-send the
			// updated total before any payment is checked, and clear the old
			// receipt so a receipt for the old amount cannot be confirmed.
			if _, err := h.db.RawDB().Exec(`
				UPDATE ai_conversations
				SET order_stage = 'AWAITING_CHARGES', receipt_url = '', updated_at = unixepoch()
				WHERE staged_order_id = ? AND order_stage != 'CONFIRMED'`, order.OrderID); err != nil {
				log.Printf("[ORDER] AI staged order %s: could not reset order_stage after item change: %v", order.OrderID, err)
			}

			responseMap["order_stage"] = "AWAITING_CHARGES"
			responseMap["payment_status"] = "STAGED_AWAITING_CHARGES"
			responseMap["status_description"] = "Order updated; revised bill required"
			responseMap["status_instruction"] = "The customer changed this unpaid order. Do NOT tell them the order is with the kitchen or on the way. Staff must re-send the revised bill with any delivery fee before payment is confirmed."
			if order.OrderType == "DELIVERY" {
				responseMap["customer_message"] = fmt.Sprintf(
					"Updated delivery order #%s. Our team will send the revised bill with the delivery fee shortly.",
					order.OrderID,
				)
			} else {
				responseMap["customer_message"] = fmt.Sprintf(
					"Updated order #%s. Our team will send your revised bill shortly before prep starts.",
					order.OrderID,
				)
			}
			responseMap["customer_message_rule"] = "Send customer_message word for word. Do NOT repeat the old total or old bank details; the revised bill will be sent separately by staff."
			responseMap["order_state"] = "STAGED"
			responseMap["order_state_note"] = "Order " + order.OrderID + " is STAGED and its bill is being revised after the customer changed items. Do NOT tell the customer it has gone to the kitchen, is on the way, or has been handed to a rider."
			responseMap["order_confirmed"] = false
			confirmation, _ := responseMap["customer_message"].(string)
			h.deliverAIConfirmation(order, confirmation)
		} else if changed != nil {
			// No bill change: the customer or assistant submitted the exact same items
			// while their initial order is still unpaid/staged. Do NOT create a duplicate
			// order; ask the customer whether they meant to place a duplicate order or
			// are following up on their initial order, and remind them that staff must
			// click Confirm Payment in the POS before anything is processed.
			responseMap["duplicate_order_prevented"] = true
			responseMap["status_instruction"] = fmt.Sprintf(
				"DUPLICATE ORDER BLOCKED: The customer already has unpaid staged order #%s for these exact items. "+
					"Do NOT process or create a second order. Ask the customer first whether they actually want to place a separate duplicate order; "+
					"if not, remind them that their initial order #%s is already noted so they can complete payment for #%s first. "+
					"Even if the customer says 'Done' or claims they have paid, the sole source of truth is our staff clicking 'Confirm Payment' in the POS before anything can be processed.",
				order.OrderID, order.OrderID, order.OrderID,
			)
			if order.OrderType == "DELIVERY" {
				responseMap["customer_message"] = fmt.Sprintf(
					"Order #%s is already noted with these exact items and awaiting payment. Send your transfer receipt screenshot if you have paid, or let us know if you want a separate order.",
					order.OrderID,
				)
			} else {
				responseMap["customer_message"] = fmt.Sprintf(
					"Order #%s is already noted with these exact items and awaiting payment. Send your transfer receipt screenshot if you have paid, or let us know if you want a separate order.",
					order.OrderID,
				)
			}
			responseMap["customer_message_rule"] = "This order is still awaiting staff payment confirmation with the exact same items. Ask the customer if they meant to place a duplicate order or are referring to their initial order, and remind them that staff must confirm their payment before the order is processed. Do NOT repeat bank details or pretend payment is confirmed."
			responseMap["order_state"] = "STAGED"
			responseMap["order_state_note"] = "Order " + order.OrderID + " is STAGED and awaiting staff payment confirmation in the POS. No new items were requested. Even if the customer says they have paid, ONLY staff clicking 'Confirm Payment' in the POS is the source of truth."
			responseMap["order_confirmed"] = false
			responseBytes, _ = json.Marshal(responseMap)
			log.Printf("[ORDER] AI staged order %s: suppressing duplicate order creation (same items, awaiting payment)", order.OrderID)
		} else {
			confirmation, _ := responseMap["customer_message"].(string)
			h.deliverAIConfirmation(order, confirmation)
		}
	} else if changed != nil && billChanged && len(toPrint) > 0 {
		// Items were added to an ACTIVE (already-confirmed) order.
		// Calculate how much the customer has already paid and the remaining balance.
		var alreadyPaid float64
		_ = h.db.RawDB().QueryRow(
			`SELECT COALESCE(SUM(amount_paid),0) FROM transactions WHERE order_id = ?`, order.OrderID,
		).Scan(&alreadyPaid)

		currencySymbol := "₦"
		balanceDue := order.Total - alreadyPaid
		if balanceDue < 0 {
			balanceDue = 0
		}

		// Build the added-items summary for the customer message.
		var addedLines []string
		for _, it := range toPrint {
			addedLines = append(addedLines, fmt.Sprintf("- %s × %d — %s%.2f", it.Name, it.Quantity, currencySymbol, it.UnitPrice*float64(it.Quantity)))
		}
		addedSummary := strings.Join(addedLines, "\n")

		responseMap["order_stage"] = "CONFIRMED"
		responseMap["payment_status"] = "ACTIVE_ADDITION"
		responseMap["already_paid"] = alreadyPaid
		responseMap["balance_due"] = balanceDue
		if alreadyPaid > 0 {
			responseMap["customer_message"] = fmt.Sprintf(
				"Added to order **%s**:\n%s\n\nTotal: %s%.2f | Paid: %s%.2f\n*Balance: %s%.2f* — please transfer and send your receipt here.",
				order.OrderID, addedSummary,
				currencySymbol, order.Total,
				currencySymbol, alreadyPaid,
				currencySymbol, balanceDue,
			)
		} else {
			responseMap["customer_message"] = fmt.Sprintf(
				"Added to order **%s**:\n%s\n\nNew Total: %s%.2f — team will update your bill.",
				order.OrderID, addedSummary, currencySymbol, order.Total,
			)
		}
		responseMap["customer_message_rule"] = "Send customer_message word for word to the customer."
		confirmation, _ := responseMap["customer_message"].(string)
		h.deliverAIConfirmation(order, confirmation)
	} else if changed != nil && len(toPrint) == 0 {
		// When no new items were added (or identical items re-submitted), do NOT re-deliver
		// the repetitive order confirmation receipt and bank transfer info over and over.
		// Instead, provide a warm, conversational acknowledgment until staff take over.
		if order.OrderType == "DELIVERY" {
			responseMap["customer_message"] = fmt.Sprintf(
				"You are welcome! Order %s is already placed and being prepared (%s) — staff will arrange delivery shortly.",
				order.OrderID, order.TableLabel,
			)
		} else {
			responseMap["customer_message"] = fmt.Sprintf(
				"You are welcome! Order %s is already placed and being prepared for %s — staff will attend to you shortly.",
				order.OrderID, order.TableLabel,
			)
		}
		responseMap["customer_message_rule"] = "This order is already placed and being prepared with no new items requested. Do NOT repeat the full order, bill total, bank details, or item list. Reply conversationally to the customer: say they are welcome, reassure them that staff is preparing their order and will take over at their table, and that they can always text if they need anything."
		responseMap["order_state_note"] = "Order " + order.OrderID + " is ALREADY PLACED. No new items were requested. Do NOT repeat the order confirmation or payment details. Reply warmly and conversationally."
		responseBytes, _ = json.Marshal(responseMap)
		log.Printf("[ORDER] AI order %s: suppressing repeated confirmation delivery (no new items to cook)", order.OrderID)
	} else {
		confirmation, _ := responseMap["customer_message"].(string)
		h.deliverAIConfirmation(order, confirmation)
	}

	c.Set("Content-Type", "application/json")
	return c.Status(fiber.StatusCreated).Send(responseBytes)
}

// aiLinesToCook decides which lines of an updated bill are new work for the
// kitchen.
//
// changed is always the signed delta on this path — the create path prints the
// whole order through dispatchAIOrderToKitchen instead, so there is no "is this
// an update" flag to get wrong. Only increases count: a guest who takes
// something off the bill has not asked for it to be cooked.
//
// The two failure modes here were both live. Sending the whole order re-printed
// the entire bill every time a guest added a drink, so the kitchen cooked the
// earlier courses twice and staff stopped reading the printer — which is how a
// genuinely new ticket goes missing as well.
func aiLinesToCook(changed []models.OrderItem) []models.OrderItem {
	var toCook []models.OrderItem
	for _, it := range changed {
		if it.Quantity > 0 {
			toCook = append(toCook, it)
		}
	}
	return toCook
}

// resolveItemIDByName finds an inventory item by the name the guest spoke.
//
// It is a fallback for a malformed order line, not a general lookup: an exact
// match only, case- and space-insensitively. Fuzzy matching would risk billing a
// guest for "chicken" when they asked for "Chicken and Chips", which is worse
// than asking them to repeat themselves.
func (h *Handler) resolveItemIDByName(name string) (string, error) {
	want := strings.ToLower(strings.TrimSpace(name))
	if want == "" {
		return "", fmt.Errorf("no name given")
	}
	items, err := h.db.ListInventory()
	if err != nil {
		return "", err
	}
	for _, it := range items {
		if it.IsRawIngredient {
			continue
		}
		if strings.ToLower(strings.TrimSpace(it.Name)) == want {
			return it.ItemID, nil
		}
	}
	return "", fmt.Errorf("no menu item named %q", name)
}

func normalizeDeliveryLabelForMatch(s string) string {
	lower := strings.ToLower(strings.TrimSpace(s))
	if strings.HasPrefix(lower, "delivery:") {
		lower = strings.TrimSpace(lower[len("delivery:"):])
	}
	var b strings.Builder
	lastSpace := true
	for _, r := range lower {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			lastSpace = false
		} else if !lastSpace {
			b.WriteRune(' ')
			lastSpace = true
		}
	}
	return strings.TrimSpace(b.String())
}

// openOrderForDelivery finds an unpaid delivery order already open for the same
// delivery address so follow-up additions land on the same bill (even if the
// follow-up item comes from the other workspace).
func (h *Handler) openOrderForDelivery(tableLabel, workspaceID string) (*models.MasterOrder, bool) {
	if h.db == nil || strings.TrimSpace(tableLabel) == "" {
		return nil, false
	}
	workspaceID = strings.ToUpper(strings.TrimSpace(workspaceID))
	wantNorm := normalizeDeliveryLabelForMatch(tableLabel)

	rows, err := h.db.RawDB().Query(`
		SELECT order_id, COALESCE(table_label, '')
		FROM orders
		WHERE order_type = 'DELIVERY'
		  AND status NOT IN ('CANCELLED', 'REFUNDED', 'FULFILLED')
		ORDER BY CASE WHEN table_label = ? THEN 0 ELSE 1 END,
		         CASE WHEN workspace_id = ? THEN 0 ELSE 1 END,
		         created_at DESC
		LIMIT 20`, strings.TrimSpace(tableLabel), workspaceID)
	if err != nil {
		return nil, false
	}
	defer rows.Close()

	var ids []string
	for rows.Next() {
		var id, lbl string
		if err := rows.Scan(&id, &lbl); err != nil {
			continue
		}
		if strings.TrimSpace(lbl) == strings.TrimSpace(tableLabel) ||
			(wantNorm != "" && normalizeDeliveryLabelForMatch(lbl) == wantNorm) {
			ids = append(ids, id)
		}
	}

	for _, id := range ids {
		var settled int
		if err := h.db.RawDB().QueryRow(
			`SELECT COUNT(*) FROM transactions WHERE order_id = ?`, id).Scan(&settled); err == nil && settled > 0 {
			continue
		}
		order, err := h.db.GetOrder(id)
		if err != nil || order == nil {
			continue
		}
		// Skip finalised status.
		if order.Status == models.OrderStatusCancelled || order.Status == models.OrderStatusFulfilled {
			continue
		}
		return order, true
	}
	return nil, false
}

// parseAIDeliveryOrTakeaway detects when the WhatsApp AI assistant passes a
// delivery order (e.g. "Delivery: 15 Admiralty Way, Lekki") or a walk-in/takeaway
// order (e.g. "Restaurant Walk-in" or "Bar & Grill Takeaway") inside the `table` field.
func parseAIDeliveryOrTakeaway(raw string) (orderType string, deliveryAddress string, matched bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "", false
	}

	// Strip any leading venue prefix ("Bar & Grill", "Restaurant", etc.)
	rest := stripLeadingVenueName(s)
	// Strip optional leading "table" / "tbl" word if the model wrote "Restaurant table Delivery: ..."
	lowerRest := strings.ToLower(rest)
	hadTableWord := false
	for _, tp := range []string{"table ", "tbl ", "table-", "tbl-"} {
		if strings.HasPrefix(lowerRest, tp) {
			rest = strings.TrimSpace(rest[len(tp):])
			lowerRest = strings.ToLower(rest)
			hadTableWord = true
			break
		}
	}

	// Check for Pickup vs Walk-In / Takeaway
	switch lowerRest {
	case "pickup", "pick-up", "pick up", "self pickup", "self-pickup", "for pickup", "pickup order", "self collection", "collection":
		return "WALK_IN", "Pickup", true
	case "walk-in", "walk in", "walkin", "takeaway", "take-away", "take away", "takeout", "take-out", "take out":
		return "WALK_IN", "", true
	}
	for _, pp := range []string{"pickup:", "pick-up:", "pick up:", "pickup (", "pick-up (", "pick up ("} {
		if strings.HasPrefix(lowerRest, pp) {
			return "WALK_IN", "Pickup", true
		}
	}

	// Check for Delivery
	for _, dp := range []string{"home delivery", "delivery to", "deliver to", "delivery address", "delivery", "deliver"} {
		if strings.HasPrefix(lowerRest, dp) {
			after := rest[len(dp):]
			// Must be end of string or followed by space/punctuation so a hypothetical word starting with "deliver" is safe
			if after != "" {
				first := after[0]
				if (first >= 'a' && first <= 'z') || (first >= 'A' && first <= 'Z') || (first >= '0' && first <= '9') {
					continue
				}
			}
			addr := strings.TrimSpace(strings.TrimLeft(after, " \t:-,;.|/"))
			lowerAddr := strings.ToLower(addr)
			for _, ap := range []string{"address:", "address -", "address ", "to:", "to ", "at "} {
				if strings.HasPrefix(lowerAddr, ap) {
					addr = strings.TrimSpace(strings.TrimLeft(addr[len(ap):], " \t:-,;.|/"))
					lowerAddr = strings.ToLower(addr)
				}
			}
			addr = trimDeliveryValue(addr)
			switch strings.ToLower(addr) {
			case "", "none", "n/a", "na", "unknown", "tbd", "not provided", "no address", "null", "nil", "?":
				return "DELIVERY", "", true
			}
			return "DELIVERY", addr, true
		}
	}

	// Fallback: if the AI put a full street address directly into `table` without
	// writing "Delivery:" in front (e.g. "1 Oyebola Tiamiyu Street, Oshin Welder Bus-Stop Ayobo-Ishefun"),
	// treat it as DELIVERY rather than failing table lookup.
	if !hadTableWord && looksLikeDeliveryAddress(s) {
		return "DELIVERY", trimDeliveryValue(s), true
	}

	return "", "", false
}

func trimDeliveryValue(raw string) string {
	s := strings.Trim(raw, " \t\"'")
	for len(s) >= 2 && s[0] == '(' && s[len(s)-1] == ')' {
		// Only unwrap outer parens when '(' at index 0 closes at the final ')'.
		depth := 0
		wrapsAll := true
		for i := 0; i < len(s)-1; i++ {
			if s[i] == '(' {
				depth++
			} else if s[i] == ')' {
				depth--
				if depth == 0 {
					wrapsAll = false
					break
				}
			}
		}
		if !wrapsAll {
			break
		}
		s = strings.Trim(s[1:len(s)-1], " \t\"'")
	}
	return s
}

func countDigits(s string) int {
	n := 0
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			n++
		}
	}
	return n
}

func isPhoneOrLabelToken(tok string) bool {
	clean := strings.ToLower(strings.Trim(tok, " \t,;:.-()[]{}\"'"))
	switch clean {
	case "", "name", "customer", "recipient", "phone", "tel", "mobile", "contact", "number":
		return true
	}
	digits := countDigits(clean)
	return digits >= 7
}

// deliveryAddressLooksComplete validates that the address portion of a delivery
// table string has real street info (number and street name; landmark optional)
// while still rejecting placeholders like "Lagos" or "my house".
func deliveryAddressLooksComplete(raw string) bool {
	addr := strings.TrimSpace(raw)
	if addr == "" {
		return false
	}
	// If formatted as "<Name> (<Phone or WhatsApp>) - <Address>", validate the <Address> portion.
	if idx := strings.Index(addr, " - "); idx > 0 {
		left := addr[:idx]
		leftLower := strings.ToLower(strings.TrimSpace(left))
		if countDigits(left) >= 7 ||
			strings.HasPrefix(leftLower, "name:") ||
			strings.Contains(leftLower, "(whatsapp") ||
			(strings.Contains(left, "(") && strings.Contains(left, ")")) {
			addr = strings.TrimSpace(addr[idx+3:])
		}
	}
	nonMetaWords := 0
	hasDigit := false
	for _, f := range strings.Fields(addr) {
		if !isPhoneOrLabelToken(f) {
			nonMetaWords++
			for _, r := range f {
				if r >= '0' && r <= '9' {
					hasDigit = true
					break
				}
			}
		}
	}
	if nonMetaWords < 2 || (nonMetaWords < 3 && !hasDigit) {
		return false
	}
	lower := strings.ToLower(addr)
	switch lower {
	case "my house", "my place", "my address", "home", "office", "lagos", "abuja", "nigeria", "unknown", "none":
		return false
	}
	if strings.Contains(lower, "saved address") || strings.Contains(lower, "address on file") || strings.Contains(lower, "saved delivery") || strings.Contains(lower, "not provided") {
		return false
	}
	return true
}

func looksLikeDeliveryAddress(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	lower := strings.ToLower(s)
	fields := strings.Fields(lower)
	if len(fields) < 3 {
		return false
	}
	for _, f := range fields {
		clean := strings.Trim(f, ",.;:!?\"'()-/")
		if clean == "table" || clean == "tbl" || strings.HasPrefix(clean, "tbl_") {
			return false
		}
	}
	if strings.Contains(lower, "bus-stop") || strings.Contains(lower, "bus stop") {
		return true
	}
	addrWords := map[string]bool{
		"street": true, "st": true, "road": true, "rd": true,
		"avenue": true, "ave": true, "close": true, "crescent": true,
		"estate": true, "junction": true, "expressway": true, "highway": true,
		"lane": true, "boulevard": true, "drive": true, "way": true,
	}
	for _, f := range fields {
		for _, tok := range strings.FieldsFunc(f, func(r rune) bool {
			return (r < 'a' || r > 'z') && (r < '0' || r > '9')
		}) {
			if addrWords[tok] {
				return true
			}
		}
	}
	return false
}

func isPickupRequestString(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	rest := strings.ToLower(stripLeadingVenueName(s))
	for _, tp := range []string{"table ", "tbl ", "table-", "tbl-"} {
		if strings.HasPrefix(rest, tp) {
			rest = strings.TrimSpace(rest[len(tp):])
			break
		}
	}
	switch rest {
	case "pickup", "pick-up", "pick up", "self pickup", "self-pickup", "for pickup", "pickup order", "self collection", "collection":
		return true
	}
	for _, pp := range []string{"pickup:", "pick-up:", "pick up:", "pickup (", "pick-up (", "pick up ("} {
		if strings.HasPrefix(rest, pp) {
			return true
		}
	}
	return false
}

func recentConversationChosePickup(db database.DB, phone string) bool {
	if db == nil || db.RawDB() == nil {
		return false
	}
	digits := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, phone)
	if digits == "" {
		return false
	}
	if strings.HasPrefix(digits, "0") && len(digits) == 11 {
		digits = "234" + digits[1:]
	}

	var realPhone, jid string
	_ = db.RawDB().QueryRow(
		`SELECT COALESCE(real_phone, ''), COALESCE(jid, '') FROM ai_conversations WHERE phone = ? OR real_phone = ? OR jid = ? LIMIT 1`,
		digits, digits, digits,
	).Scan(&realPhone, &jid)

	candidates := []string{digits, "+" + digits, digits + "@s.whatsapp.net", digits + "@lid"}
	if realPhone != "" {
		candidates = append(candidates, realPhone, "+"+realPhone, realPhone+"@s.whatsapp.net")
	}
	if jid != "" {
		lidBase := strings.Split(strings.Split(jid, "@")[0], ":")[0]
		candidates = append(candidates, jid, lidBase)
	}
	placeholders := make([]string, len(candidates))
	args := make([]interface{}, len(candidates))
	for i, c := range candidates {
		placeholders[i] = "?"
		args[i] = c
	}

	query := fmt.Sprintf(`
		SELECT is_from_me, COALESCE(text, '')
		FROM ai_messages
		WHERE COALESCE(deleted_for_everyone, 0) = 0
		  AND timestamp >= unixepoch() - 900
		  AND phone IN (%s)
		ORDER BY timestamp DESC, rowid DESC
		LIMIT 10`, strings.Join(placeholders, ","))
	rows, err := db.RawDB().Query(query, args...)
	if err != nil {
		return false
	}
	defer rows.Close()

	type msgRow struct {
		fromMe int
		text   string
	}
	var msgs []msgRow
	for rows.Next() {
		var r msgRow
		if err := rows.Scan(&r.fromMe, &r.text); err == nil {
			msgs = append(msgs, r)
		}
	}

	isShortConfirm := func(s string) bool {
		switch strings.Trim(s, ".!?, ") {
		case "yes", "yeah", "yea", "yep", "ok", "okay", "sure", "confirm", "confirmed", "proceed", "go ahead", "place it", "do it":
			return true
		}
		return false
	}
	mentionsPickup := func(s string) bool {
		return strings.Contains(s, "pickup") ||
			strings.Contains(s, "pick-up") ||
			strings.Contains(s, "pick up") ||
			strings.Contains(s, "come get") ||
			strings.Contains(s, "collect it myself")
	}
	mentionsDeliveryChoice := func(s string) bool {
		if strings.Contains(s, "no delivery") || strings.Contains(s, "not delivery") || strings.Contains(s, "not home delivery") {
			return false
		}
		return strings.Contains(s, "home delivery") ||
			strings.Contains(s, "deliver to") ||
			strings.Contains(s, "for delivery") ||
			strings.Contains(s, "delivery please") ||
			looksLikeDeliveryAddress(s)
	}

	for i, m := range msgs {
		low := strings.ToLower(strings.TrimSpace(m.text))
		if low == "" {
			continue
		}
		if m.fromMe == 0 {
			if mentionsPickup(low) {
				return true
			}
			if mentionsDeliveryChoice(low) {
				return false
			}
			if isShortConfirm(low) {
				for j := i + 1; j < len(msgs); j++ {
					if msgs[j].fromMe == 1 {
						aiLow := strings.ToLower(strings.TrimSpace(msgs[j].text))
						if strings.Contains(aiLow, "pickup") || strings.Contains(aiLow, "pick-up") || strings.Contains(aiLow, "pick up") {
							if strings.Contains(aiLow, "for pickup") || strings.Contains(aiLow, "pickup?") || strings.Contains(aiLow, "pickup.") || strings.Contains(aiLow, "pickup instead") {
								return true
							}
						}
						if strings.Contains(aiLow, "deliver to ") || strings.Contains(aiLow, "home delivery?") {
							return false
						}
						break
					}
				}
			}
		} else {
			if strings.Contains(low, "has been noted for pickup") {
				return true
			}
			if strings.Contains(low, "*uj kitchen and bar - order bill*") || strings.Contains(low, "payment confirmed") {
				break
			}
		}
	}
	return false
}

// stripLeadingVenueName removes a leading "Restaurant" or "Bar & Grill" prefix
// and any separator immediately after it.
func stripLeadingVenueName(raw string) string {
	s := strings.TrimSpace(raw)
	for _, prefix := range []string{
		"bar & grill", "bar and grill", "bar-and-grill", "bar/grill", "bar_grill", "bar grill", "b&g",
		"restaurant", "restro", "dining", "grill", "bar", "rest",
	} {
		if len(s) >= len(prefix) && strings.EqualFold(s[:len(prefix)], prefix) {
			rem := s[len(prefix):]
			if rem == "" {
				return ""
			}
			first := rem[0]
			if (first >= 'a' && first <= 'z') || (first >= 'A' && first <= 'Z') || (first >= '0' && first <= '9') {
				continue
			}
			return strings.TrimSpace(strings.TrimLeft(rem, " \t:-,;.|/"))
		}
	}
	return s
}

// stripVenuePrefix removes a leading side-of-the-house from a table name.
//
// The agent is told to send "Bar & Grill table 2" rather than a separate venue
// field, because its request struct has no venue field. The side of the house is
// therefore baked into the table name and has to be taken back off before the
// rest can be matched against a real table.
//
// Only a leading match is removed, and only the venue words: "Bar & Grill table
// Q" becomes "Q", while a table genuinely called "Grill" survives because the
// prefix has to be followed by a table word.
func stripVenuePrefix(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return s
	}
	if _, ok := venueWorkspaceToken(s); !ok {
		return s
	}
	// Drop everything up to and including the word that introduces the table.
	for _, marker := range []string{" table ", " tbl ", " table-", " tbl-"} {
		if i := strings.Index(strings.ToLower(s), marker); i >= 0 {
			return strings.TrimSpace(s[i+len(marker):])
		}
	}
	// A bare venue word with no table part: there is no table to resolve.
	return ""
}

// tableNumbersForWorkspace lists the table numbers a guest can actually be
// seated at, for the refusal message.
//
// It is the difference between "enter a valid table number" and "enter one of
// these". A guest who said "table Q" cannot guess what Q was meant to be; being
// told the room runs 1 to 4 answers the question the guest was actually asking.
func (h *Handler) tableNumbersForWorkspace(ws models.WorkspaceID) string {
	if h.db == nil || strings.TrimSpace(string(ws)) == "" {
		return ""
	}
	_, tables, err := h.db.GetTables(string(ws))
	if err != nil {
		return ""
	}
	var nums []string
	seen := map[int]bool{}
	for _, t := range tables {
		if t.TableNumber <= 0 || seen[t.TableNumber] {
			continue
		}
		seen[t.TableNumber] = true
		nums = append(nums, fmt.Sprintf("Table %d", t.TableNumber))
	}
	if len(nums) == 0 {
		return ""
	}
	sort.Slice(nums, func(i, j int) bool {
		a, _ := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(nums[i], "Table ")))
		b, _ := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(nums[j], "Table ")))
		return a < b
	})
	return strings.Join(nums, ", ")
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
	// Reduce the label to just the part that could be a table number, and refuse
	// if anything unrecognised is left over.
	//
	// The previous version took the last run of digits and ignored everything
	// around it. That silently turned "table Q2" into table 2 — a guess about
	// where the guest is sitting, made on their behalf, with no way for either
	// of them to see it had happened. A guest whose table does not exist must be
	// asked which one they are at, not quietly seated somewhere else.
	s := strings.ToLower(strings.TrimSpace(label))
	if s == "" {
		return 0, false
	}

	// Everything that is not a letter, digit or space becomes a space, and a
	// letter directly against a digit is split too. Without this "bar-and-grill"
	// collapses to "barandgrill" and "tbl_02" to "tbl02", neither of which can
	// then be peeled apart.
	var b strings.Builder
	var prev rune
	for _, r := range s {
		isAlnum := (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9')
		isDigit := r >= '0' && r <= '9'
		switch {
		case isAlnum:
			if prev != 0 && isDigit != (prev >= '0' && prev <= '9') {
				b.WriteRune(' ')
			}
			b.WriteRune(r)
		case r == ' ':
			b.WriteRune(' ')
		default:
			b.WriteRune(' ')
		}
		prev = r
	}
	s = strings.Join(strings.Fields(b.String()), " ")

	// Peel the words the model is known to wrap the number in, longest first so
	// "bar and grill" goes before "bar". "t" is only peeled when it is directly
	// in front of a digit, or "table" would be left as "able".
	for {
		before := s
		for _, w := range []string{
			"bar and grill", "bar grill", "b g", "bg", "restaurant", "restro",
			"grill", "bar", "btg", "rt", "the", "at", "table", "tbl",
			"number", "no", "seat", "table no", "t",
		} {
			s = strings.TrimSpace(strings.ReplaceAll(s, " "+w+" ", " "))
			s = strings.TrimSpace(strings.ReplaceAll(s, " "+w, " "))
			if strings.HasPrefix(s, w+" ") {
				s = strings.TrimSpace(strings.TrimPrefix(s, w))
			}
		}
		if s == before {
			break
		}
		if s == "" {
			return 0, false
		}
	}

	if s == "" {
		return 0, false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			// Something we do not recognise is still attached to the number —
			// "q2", "a3", "12x". Seating the guest somewhere we invented is worse
			// than asking them.
			return 0, false
		}
	}

	trimmed := strings.TrimLeft(s, "0")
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
	// 0. Delivery orders are always handled and dispatched via Restaurant delivery desk.
	if req.OrderType == "DELIVERY" ||
		strings.HasPrefix(strings.ToLower(strings.TrimSpace(req.Table)), "delivery") ||
		strings.HasPrefix(strings.ToLower(strings.TrimSpace(req.TableID)), "delivery") {
		return models.WorkspaceRestaurant, true
	}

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

	// 2.5. Recent WhatsApp conversation context: the prebuilt agent's tool schema
	// declares `table` as an integer, so it frequently omits the venue prefix on
	// `table` even when the guest and assistant just confirmed "Restaurant, table 1"
	// or "Bar & Grill". Check the active conversation before letting a shared/bar
	// drink item entity misroute a Restaurant diner's order to Bar & Grill.
	if ws, ok := h.venueFromRecentConversation(); ok {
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

	// If the string opens with an explicit side-of-the-house prefix followed by
	// "delivery" or "walk-in"/"takeaway", honour that leading prefix before
	// scanning words inside a street address.
	for _, bgPrefix := range []string{"BAR GRILL DELIVERY", "BAR AND GRILL DELIVERY", "BAR DELIVERY", "GRILL DELIVERY"} {
		if strings.HasPrefix(norm, bgPrefix) {
			return models.WorkspaceBarGrill, true
		}
	}
	for _, restPrefix := range []string{"RESTAURANT DELIVERY", "REST DELIVERY", "DINING DELIVERY"} {
		if strings.HasPrefix(norm, restPrefix) {
			return models.WorkspaceRestaurant, true
		}
	}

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

// itemServesWorkspace reports whether an inventory item can be ordered from the
// given workspace. It checks product_group first (e.g. DRINKS, STANDARD/EXCLUSIVE
// are available everywhere, BAR/GRILL for Bar & Grill, FOOD for Restaurant)
// and falls back to entityServesWorkspace.
func itemServesWorkspace(rec *models.InventoryRecord, ws models.WorkspaceID) bool {
	if rec == nil {
		return true
	}
	pg := strings.ToUpper(strings.TrimSpace(string(rec.ProductGroup)))
	// STANDARD / EXCLUSIVE and DRINKS are served across both Restaurant and Bar & Grill
	if pg == "STANDARD" || pg == "EXCLUSIVE" || pg == "DRINKS" {
		return true
	}
	if ws == models.WorkspaceBarGrill && (pg == "BAR" || pg == "GRILL") {
		return true
	}
	if ws == models.WorkspaceRestaurant && pg == "FOOD" {
		return true
	}
	return entityServesWorkspace(models.EntityID(rec.EntityID), ws)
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
func (h *Handler) validateItemsForWorkspace(req *models.CreateOrderRequest, isAI bool) error {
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
		if !isAI && req.OrderType != "DELIVERY" && req.OrderType != "WALK_IN" && !itemServesWorkspace(rec, req.WorkspaceID) {
			unavailable = append(unavailable, fmt.Sprintf("%s (%s only)", rec.Name, aiVenueLabel(models.EntityID(rec.EntityID))))
			continue
		}
		if isAI && !database.IsItemAvailableForAI(h.db, rec.ItemID) {
			outOfStock = append(outOfStock, rec.Name)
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
		if status, _ := existing["status"].(string); status == string(models.OrderStatusStaged) {
			existing["duplicate_order_prevented"] = true
			existing["status_instruction"] = fmt.Sprintf(
				"DUPLICATE ORDER BLOCKED: The customer already has unpaid staged order #%s for these exact items. "+
					"Do NOT process or create a second order. Ask the customer first whether they actually want to place a separate duplicate order; "+
					"if not, remind them that their initial order #%s is already noted so they can complete payment for #%s first. "+
					"Even if the customer says 'Done' or claims they have paid, the sole source of truth is our staff clicking 'Confirm Payment' in the POS before anything can be processed.",
				id, id, id,
			)
			existing["customer_message"] = fmt.Sprintf(
				"Order #%s is already noted with these exact items and awaiting payment. Send your transfer receipt screenshot if you have paid, or let us know if you want a separate order.",
				id,
			)
			if updatedBytes, mErr := json.Marshal(existing); mErr == nil {
				cached = updatedBytes
			}
		}
	}

	c.Set("Content-Type", "application/json")
	// 200, not 201: nothing new was created, and the distinction is what a
	// well-behaved caller uses to decide whether to retry.
	return true, c.Status(fiber.StatusOK).Send(cached)
}

// guardPostConfirmationDuplicateAIOrder blocks an accidental duplicate AI order
// when the customer already has a recently confirmed/paid/dispatched (or just
// fulfilled) order with the exact same item IDs and quantities, unless the
// customer's latest message explicitly asked to repeat or place another order.
func (h *Handler) guardPostConfirmationDuplicateAIOrder(c *fiber.Ctx, req *models.CreateOrderRequest, scope *middleware.UserScope) (bool, error) {
	if h.db == nil || req == nil || len(req.Items) == 0 {
		return false, nil
	}

	now := time.Now()
	phone := ai.ResolveActiveConversationPhoneForOrder(h.db, req.TableID, req.Items)
	if phone != "" && customerExplicitlyAskedToReorder(h.db, phone) {
		return false, nil
	}

	seen := map[string]bool{}
	var candidateIDs []string
	addCandidate := func(id string) {
		id = strings.TrimSpace(id)
		if id != "" && !seen[id] {
			seen[id] = true
			candidateIDs = append(candidateIDs, id)
		}
	}

	activeLinkedSet := map[string]bool{}
	if phone != "" {
		var stagedID, linkedID, stage string
		if err := h.db.RawDB().QueryRow(
			`SELECT COALESCE(staged_order_id, ''), COALESCE(linked_order_id, ''), COALESCE(order_stage, '')
			 FROM ai_conversations WHERE phone = ?`, phone,
		).Scan(&stagedID, &linkedID, &stage); err == nil {
			if stage == "CONFIRMED" {
				if stagedID != "" {
					activeLinkedSet[strings.TrimSpace(stagedID)] = true
					addCandidate(stagedID)
				}
				if linkedID != "" {
					activeLinkedSet[strings.TrimSpace(linkedID)] = true
					addCandidate(linkedID)
				}
			}
		}

		cutoffUnix := now.Add(-60 * time.Minute).Unix()
		if rows, qErr := h.db.RawDB().Query(`
			SELECT COALESCE(order_id, '')
			FROM ai_conversation_orders
			WHERE phone = ? AND linked_at >= ?
			ORDER BY linked_at DESC
			LIMIT 6`, phone, cutoffUnix); qErr == nil {
			for rows.Next() {
				var oid string
				if rows.Scan(&oid) == nil {
					addCandidate(oid)
				}
			}
			rows.Close()
		}
	}

	if req.OrderType == "DELIVERY" && strings.TrimSpace(req.TableLabel) != "" {
		wantNorm := normalizeDeliveryLabelForMatch(req.TableLabel)
		wantPhoneKey := extractDeliveryPhoneKey(req.TableLabel)
		if rows, qErr := h.db.RawDB().Query(`
			SELECT order_id, COALESCE(table_label, '')
			FROM orders
			WHERE order_type = 'DELIVERY'
			  AND status IN ('PENDING', 'PROCESSING', 'FULFILLED')
			ORDER BY created_at DESC
			LIMIT 20`); qErr == nil {
			for rows.Next() {
				var oid, lbl string
				if rows.Scan(&oid, &lbl) != nil {
					continue
				}
				if (wantNorm != "" && normalizeDeliveryLabelForMatch(lbl) == wantNorm) ||
					(wantPhoneKey != "" && extractDeliveryPhoneKey(lbl) == wantPhoneKey) {
					addCandidate(oid)
				}
			}
			rows.Close()
		}
	} else if req.OrderType == "DINE_IN" && strings.TrimSpace(req.TableID) != "" && req.WorkspaceID != "" {
		if rows, qErr := h.db.RawDB().Query(`
			SELECT order_id
			FROM orders
			WHERE order_type = 'DINE_IN'
			  AND table_id = ?
			  AND workspace_id = ?
			  AND status IN ('PENDING', 'PROCESSING', 'FULFILLED')
			ORDER BY created_at DESC
			LIMIT 10`, req.TableID, string(req.WorkspaceID)); qErr == nil {
			for rows.Next() {
				var oid string
				if rows.Scan(&oid) == nil {
					addCandidate(oid)
				}
			}
			rows.Close()
		}
	}

	for _, oid := range candidateIDs {
		ord, err := h.db.GetOrder(oid)
		if err != nil || ord == nil {
			continue
		}
		if ord.Status != models.OrderStatusPending &&
			ord.Status != models.OrderStatusProcessing &&
			ord.Status != models.OrderStatusFulfilled {
			continue
		}
		if !sameRequestedItems(ord.Items, req.Items) {
			continue
		}

		ageMin, ageOK := orderAgeMinutes(ord.CreatedAt, now)
		if ord.Status == models.OrderStatusFulfilled {
			if !ageOK || ageMin > 15 {
				continue
			}
		} else {
			maxAge := 60.0
			if activeLinkedSet[ord.OrderID] {
				maxAge = 180.0
			}
			if ageOK && ageMin > maxAge {
				continue
			}
		}

		// Even when ResolveActiveConversationPhone could not pick a single waiting
		// chat (e.g. multiple active chats), check the exact owner chat of ord.OrderID
		// so a genuine "send the same order again" still goes through.
		if phone == "" {
			var ownerPhone string
			_ = h.db.RawDB().QueryRow(`
				SELECT COALESCE(phone, '')
				FROM ai_conversation_orders
				WHERE order_id = ?
				ORDER BY linked_at DESC
				LIMIT 1`, ord.OrderID).Scan(&ownerPhone)
			if ownerPhone != "" && customerExplicitlyAskedToReorder(h.db, ownerPhone) {
				return false, nil
			}
		}

		log.Printf("[ORDER] blocked post-confirmation duplicate AI order matching #%s (status=%s)", ord.OrderID, ord.Status)
		resp := h.orderForCaller(ord, scope)
		resp["duplicate_order_prevented"] = true
		resp["order_state"] = "PAID"
		resp["order_confirmed"] = true
		resp["status_instruction"] = fmt.Sprintf(
			"DUPLICATE POST-CONFIRMATION ORDER BLOCKED: Order #%s was ALREADY paid and confirmed. "+
				"Do NOT send another bill and do NOT create another order. Reassure the customer briefly about order #%s.",
			ord.OrderID, ord.OrderID,
		)
		resp["customer_message"] = fmt.Sprintf(
			"Order #%s is already confirmed — no new bill needed. Let us know if you'd like anything else!",
			ord.OrderID,
		)
		resp["customer_message_rule"] = "Order #" + ord.OrderID + " is ALREADY paid and confirmed. Do NOT mention or send another bill; reassure the customer briefly."
		return true, c.Status(fiber.StatusOK).JSON(resp)
	}

	return false, nil
}

func sameRequestedItems(existing []models.OrderItem, incoming []models.OrderItemRequest) bool {
	if len(existing) == 0 || len(incoming) == 0 {
		return false
	}
	exMap := make(map[string]int, len(existing))
	for _, it := range existing {
		id := strings.TrimSpace(it.ItemID)
		if id != "" && it.Quantity > 0 {
			exMap[id] += it.Quantity
		}
	}
	inMap := make(map[string]int, len(incoming))
	for _, it := range incoming {
		id := strings.TrimSpace(it.ItemID)
		if id != "" && it.Quantity > 0 {
			inMap[id] += it.Quantity
		}
	}
	if len(exMap) == 0 || len(exMap) != len(inMap) {
		return false
	}
	for id, qty := range exMap {
		if inMap[id] != qty {
			return false
		}
	}
	return true
}

func extractDeliveryPhoneKey(label string) string {
	var cur strings.Builder
	var best string
	flush := func() {
		if cur.Len() >= 8 && cur.Len() <= 15 && cur.Len() > len(best) {
			best = cur.String()
		}
		cur.Reset()
	}
	for _, r := range label {
		if r >= '0' && r <= '9' {
			cur.WriteRune(r)
		} else {
			flush()
		}
	}
	flush()
	if len(best) > 10 {
		return best[len(best)-10:]
	}
	return best
}

func customerExplicitlyAskedToReorder(db database.DB, phone string) bool {
	if db == nil || strings.TrimSpace(phone) == "" {
		return false
	}
	cutoff := time.Now().Add(-10 * time.Minute).Unix()
	rows, err := db.RawDB().Query(`
		SELECT COALESCE(text, '')
		FROM ai_messages
		WHERE phone = ? AND is_from_me = 0 AND timestamp >= ?
		ORDER BY timestamp DESC, rowid DESC
		LIMIT 2`, phone, cutoff)
	if err != nil {
		return false
	}
	defer rows.Close()

	for rows.Next() {
		var txt string
		if rows.Scan(&txt) != nil {
			continue
		}
		norm := strings.ToLower(txt)
		norm = strings.NewReplacer(
			",", " ", ".", " ", "!", " ", "?", " ", ";", " ", ":", " ",
			"(", " ", ")", " ", "\"", " ", "'", " ", "-", " ",
		).Replace(norm)
		norm = " " + strings.Join(strings.Fields(norm), " ") + " "
		for _, kw := range []string{
			" again ", " another ", " repeat ", " second ", " reorder ",
			" re order ", " new order ", " same order ", " same thing ",
			" more ", " extra ", " additional ", " double ",
		} {
			if strings.Contains(norm, kw) {
				return true
			}
		}
	}
	return false
}

func orderAgeMinutes(createdAt time.Time, now time.Time) (float64, bool) {
	if createdAt.IsZero() {
		return 0, false
	}
	age := now.Sub(createdAt).Minutes()
	if age < 0 {
		age = 0
	}
	return age, true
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

	order.ServerNotes = notes
	return c.Status(fiber.StatusOK).JSON(h.orderForCaller(order, middleware.GetScope(c)))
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
		if strings.ToUpper(string(item.ProductGroup)) == "GRILL" && !isDrinkItem(item) {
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

// FulfillOrder closes an active order whose payment has already been recorded
// (for example, a prepaid WhatsApp dine-in or walk-in order after staff serve
// the table or hand it over at the counter) without creating a duplicate transaction.
func (h *Handler) FulfillOrder(c *fiber.Ctx) error {
	orderID := strings.TrimSpace(c.Params("orderID"))
	if orderID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "orderID is required")
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil || order == nil {
		return fiber.NewError(fiber.StatusNotFound, "order not found")
	}

	if order.WorkspaceID != "" {
		if err := middleware.ValidateWorkspaceAccess(c, string(order.WorkspaceID)); err != nil {
			return err
		}
	}

	if order.Status == models.OrderStatusCancelled {
		return fiber.NewError(fiber.StatusConflict, "a cancelled order cannot be fulfilled")
	}
	if order.Status == models.OrderStatusStaged {
		return fiber.NewError(fiber.StatusConflict, "confirm payment before fulfilling this order")
	}

	var paidCount int
	if err := h.db.RawDB().QueryRow(
		`SELECT COUNT(*) FROM transactions WHERE order_id = ? AND UPPER(COALESCE(status, 'PAID')) != 'REFUNDED'`,
		order.OrderID,
	).Scan(&paidCount); err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "could not verify payment status")
	}
	if paidCount == 0 {
		return fiber.NewError(fiber.StatusConflict, "payment has not been recorded for this order yet — please use Settle Bill")
	}

	if order.Status != models.OrderStatusFulfilled {
		if err := h.db.UpdateOrderStatus(order.OrderID, models.OrderStatusFulfilled); err != nil {
			return fiber.NewError(fiber.StatusInternalServerError, "failed to update order status")
		}
		order.Status = models.OrderStatusFulfilled
	}

	_, _ = h.db.RawDB().Exec(
		`UPDATE ai_conversation_orders SET status = ? WHERE order_id = ?`,
		string(models.OrderStatusFulfilled), order.OrderID,
	)
	_, _ = h.db.RawDB().Exec(
		`UPDATE ai_conversations SET staged_order_id = '', receipt_url = '', updated_at = unixepoch() WHERE staged_order_id = ?`,
		order.OrderID,
	)

	if scope := middleware.GetScope(c); scope != nil {
		go h.db.RecordAuditLog(scope.UserID, scope.UserName, scope.WorkspaceScope, "ORDER_FULFILLED",
			fmt.Sprintf(`{"module":"Orders [POS]","target_entity":"Order %s","order_id":"%s","context":"Marked prepaid order fulfilled"}`, order.OrderID, order.OrderID), "LOW")
	}

	h.hub.BroadcastOrderStatusChanged(fiber.Map{
		"order_id":     order.OrderID,
		"status":       string(models.OrderStatusFulfilled),
		"workspace_id": string(order.WorkspaceID),
	})
	h.announceOrderChanged(order, "fulfilled")
	if h.extHook != nil {
		h.extHook.OnOrderStatusChanged(order.OrderID, string(models.OrderStatusFulfilled), "Order fulfilled at UJ Kitchen")
	}

	return c.JSON(fiber.Map{
		"ok":       true,
		"order_id": order.OrderID,
		"status":   string(models.OrderStatusFulfilled),
	})
}

func coerceNumericTableFields(raw []byte) ([]byte, bool) {
	var m map[string]interface{}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&m); err != nil || m == nil {
		return nil, false
	}
	changed := false
	for _, k := range []string{"table", "table_id"} {
		switch v := m[k].(type) {
		case json.Number:
			m[k] = v.String()
			changed = true
		case float64:
			m[k] = strconv.FormatFloat(v, 'f', -1, 64)
			changed = true
		}
	}
	if !changed {
		return nil, false
	}
	out, err := json.Marshal(m)
	if err != nil {
		return nil, false
	}
	return out, true
}

func (h *Handler) venueFromRecentConversation() (models.WorkspaceID, bool) {
	if h.db == nil {
		return "", false
	}
	phone := ai.ResolveActiveConversationPhone(h.db)
	if phone == "" {
		return "", false
	}
	cutoff := time.Now().Add(-30 * time.Minute).Unix()
	rows, err := h.db.RawDB().Query(`
		SELECT COALESCE(text, '')
		FROM ai_messages
		WHERE phone = ? AND timestamp >= ?
		ORDER BY timestamp DESC, rowid DESC
		LIMIT 12`, phone, cutoff)
	if err != nil {
		return "", false
	}
	defer rows.Close()

	for rows.Next() {
		var text string
		if err := rows.Scan(&text); err != nil {
			continue
		}
		if ws, ok := venueFromConversationMessage(text); ok {
			return ws, true
		}
	}
	return "", false
}

func venueFromConversationMessage(raw string) (models.WorkspaceID, bool) {
	if strings.TrimSpace(raw) == "" {
		return "", false
	}
	// Skip full menu messages and formal payment bills that list account names.
	if strings.Contains(raw, "*UJ RESTAURANT - MENU*") ||
		strings.Contains(raw, "*UJ KITCHEN AND BAR - ORDER BILL*") ||
		strings.Contains(raw, "### BAR & GRILL") ||
		strings.Contains(raw, "*BANK PAYMENT DETAILS:*") ||
		strings.Contains(raw, "*Pay:*") {
		return "", false
	}
	// Strip the business brand name so "Welcome to UJ Kitchen and Bar" does not
	// falsely read as the customer choosing Bar & Grill.
	scrubbed := strings.ToUpper(raw)
	for _, brand := range []string{
		"UJ KITCHEN AND BAR",
		"UJ KITCHEN & BAR",
		"UJ KITCHENS",
		"UJ BAR & GRILL LTD",
		"UJ BAR AND GRILL LTD",
	} {
		scrubbed = strings.ReplaceAll(scrubbed, brand, " ")
	}

	hasBar := strings.Contains(scrubbed, "B&G")
	norm := strings.NewReplacer(
		"&", " ", "-", " ", "_", " ", "/", " ", ".", " ",
		",", " ", ";", " ", ":", " ", "'", " ", "’", " ", "(", " ", ")", " ", "#", " ", "!", " ", "?", " ",
	).Replace(scrubbed)
	norm = strings.Join(strings.Fields(norm), " ")

	hasRest := hasWord(norm, "RESTAURANT") || hasWord(norm, "REST")
	if !hasBar {
		hasBar = hasWord(norm, "BAR") || hasWord(norm, "GRILL") || hasWord(norm, "BARGRILL")
	}

	// Only accept unambiguous single-side mentions; a question offering both
	// ("Are you in the Restaurant or at Bar & Grill?") leaves the choice open.
	if hasRest && !hasBar {
		return models.WorkspaceRestaurant, true
	}
	if hasBar && !hasRest {
		return models.WorkspaceBarGrill, true
	}
	return "", false
}
