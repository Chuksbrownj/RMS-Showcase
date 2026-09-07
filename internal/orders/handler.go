package orders

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/printer"
	"github.com/officialmsc/rms/internal/security"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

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

	updatedOrder, newSubTickets, err := h.service.AppendItemsToOrder(order, req.Items)
	if err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
	}

	// Reserve stock for just the newly appended lines. If another terminal sold the
	// last unit milliseconds before this request, reject before persisting anything so
	// the order row and KDS tickets never describe stock that is no longer available.
	addedItems := updatedOrder.Items[prevItemCount:]
	if err := h.reserveOrderStock(addedItems); err != nil {
		return err
	}

	if err := h.db.PersistOrder(updatedOrder); err != nil {
		log.Printf("[ORDER] db persist failed for appended order %s: %v", order.OrderID, err)
		return fiber.NewError(fiber.StatusInternalServerError, fmt.Sprintf("order could not be persisted: %v", err))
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

	return c.Status(fiber.StatusOK).JSON(updatedOrder)
}

func (h *Handler) CreateOrder(c *fiber.Ctx) error {
	var req models.CreateOrderRequest
	if err := json.Unmarshal(c.Body(), &req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
	}
	for index := range req.Items {
		sanitized, err := h.security.SanitizePayload([]byte(req.Items[index].Notes))
		if err != nil {
			return fiber.NewError(fiber.StatusBadRequest, "payload rejected by security layer")
		}
		req.Items[index].Notes = string(sanitized)
	}

	// Use workspace_id from request body, fallback to JWT context
	if req.WorkspaceID == "" {
		if wsID := c.Locals("workspace_id"); wsID != nil {
			req.WorkspaceID = models.WorkspaceID(wsID.(string))
		}
	}

	// Validate workspace access using scope
	scope := middleware.GetScope(c)
	if scope != nil && req.WorkspaceID != "" {
		if !scope.CanAccessWorkspace(string(req.WorkspaceID)) {
			return fiber.NewError(fiber.StatusForbidden, "access denied to this workspace")
		}
	}

	order, err := h.service.CreateOrder(req)
	if err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
	}

	// Reserve stock atomically BEFORE persisting or printing. If any line is already
	// sold out (another terminal grabbed the last unit), reject the whole order so no
	// ghost order row or kitchen ticket is created for an unfulfillable ticket.
	if err := h.reserveOrderStock(order.Items); err != nil {
		return err
	}

	if err := h.db.PersistOrder(order); err != nil {
		log.Printf("[ORDER] db persist failed for %s: %v", order.OrderID, err)
		return fiber.NewError(fiber.StatusInternalServerError, fmt.Sprintf("order could not be persisted: %v", err))
	}

	for _, st := range order.SubTickets {
		h.hub.BroadcastKDSNewSubticket(st.EntityID, st)

		go func(ticket models.SubTicket) {
			if err := h.printer.PrintSubTicket(ticket); err != nil {
				log.Printf("[ORDER] print failed for sub-ticket %s: %v", ticket.SubTicketID, err)
			}
		}(st)
	}

	h.broadcastStockDeductions(order.Items)

	return c.Status(fiber.StatusCreated).JSON(order)
}

// reserveOrderStock atomically reserves inventory for a set of order lines. When any
// line cannot be fully covered — e.g. another terminal sold the last unit between the
// UI render and this request — it returns a 409 Conflict with a clear message so the
// frontend can refresh availability and let the waiter adjust the order.
func (h *Handler) reserveOrderStock(items []models.OrderItem) error {
	deductions := make([]database.StockDeduction, 0, len(items))
	names := make(map[string]string, len(items))
	for _, it := range items {
		deductions = append(deductions, database.StockDeduction{ItemID: it.ItemID, Quantity: float64(it.Quantity)})
		if it.Name != "" {
			names[it.ItemID] = it.Name
		}
	}
	if err := h.db.DeductInventoryBatch(deductions); err != nil {
		var shortage *database.InsufficientStockError
		if errors.As(err, &shortage) {
			name := names[shortage.ItemID]
			if name == "" {
				name = shortage.ItemID
			}
			log.Printf("[ORDER] stock shortage on %s (available %.3f, requested %.3f): %v", shortage.ItemID, shortage.Available, shortage.Requested, err)
			return fiber.NewError(fiber.StatusConflict, fmt.Sprintf("Insufficient stock for %q — another terminal may have just taken the last unit. The menu has been refreshed.", name))
		}
		log.Printf("[ORDER] inventory reservation failed: %v", err)
		return fiber.NewError(fiber.StatusInternalServerError, "order could not be completed because inventory could not be reserved")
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

type updateStatusRequest struct {
	Status models.SubTicketStatus `json:"status"`
}

func (h *Handler) UpdateSubTicketStatus(c *fiber.Ctx) error {
	var req updateStatusRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
	}

	orderID := c.Params("orderID")
	subTicketID := c.Params("subTicketID")

	if err := h.db.UpdateSubTicketStatus(orderID, subTicketID, string(req.Status)); err != nil {
		log.Printf("[ORDER] db status update failed for %s: %v", orderID, err)
		return fiber.NewError(fiber.StatusInternalServerError, "sub-ticket status could not be persisted")
	}

	payload := fiber.Map{
		"order_id":      orderID,
		"sub_ticket_id": subTicketID,
		"status":        req.Status,
	}

	if req.Status == models.SubTicketReady || req.Status == models.SubTicketFulfilled {
		h.hub.BroadcastOrderStatusChanged(payload)
	}

	return c.Status(fiber.StatusOK).JSON(payload)
}

func (h *Handler) PrintKitchen(c *fiber.Ctx) error {
	var req struct {
		OrderID string             `json:"order_id"`
		Items   []models.OrderItem `json:"items"`
	}

	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}

	if req.OrderID == "" || len(req.Items) == 0 {
		return fiber.NewError(fiber.StatusBadRequest, "order_id and items are required")
	}

	now := time.Now()
	grouped := make(map[models.EntityID][]models.OrderItem)
	for _, item := range req.Items {
		entity := item.EntityID
		if entity == "" {
			entity = models.EntityRestaurant
		}
		grouped[entity] = append(grouped[entity], item)
	}

	for entityID, items := range grouped {
		st := models.SubTicket{
			SubTicketID:   fmt.Sprintf("sub_%s", generateShortID()),
			ParentOrderID: req.OrderID,
			EntityID:      entityID,
			Items:         items,
			Status:        models.SubTicketPending,
			CreatedAt:     now,
		}

		h.hub.BroadcastKDSNewSubticket(st.EntityID, st)

		go func(ticket models.SubTicket) {
			if err := h.printer.PrintSubTicket(ticket); err != nil {
				log.Printf("[ORDER] print failed for sub-ticket %s: %v", ticket.SubTicketID, err)
			}
		}(st)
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

	// Broadcast status change to all clients
	h.hub.BroadcastOrderStatusChanged(fiber.Map{
		"order_id": orderID,
		"status":   "CANCELLED",
		"reason":   req.Reason,
	})

	log.Printf("[ORDER] Order %s cancelled (reason: %s)", orderID, req.Reason)
	return c.Status(fiber.StatusOK).JSON(fiber.Map{"status": "cancelled", "order_id": orderID})
}

type updateOrderNotesRequest struct {
	ServerNotes string `json:"server_notes"`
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

	notes := strings.TrimSpace(req.ServerNotes)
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

