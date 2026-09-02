package orders

import (
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/printer"
	"github.com/officialmsc/rms/internal/security"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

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

	order, err := h.service.CreateOrder(req)
	if err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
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

	for _, item := range order.Items {
		if err := h.db.DeductInventory(item.ItemID, float64(item.Quantity)); err != nil {
			log.Printf("[ORDER] inventory deduction failed for %s: %v (non-fatal)", item.ItemID, err)
		} else {
			h.hub.BroadcastInventoryUpdated(fiber.Map{"deducted_item_id": item.ItemID})
		}
	}

	return c.Status(fiber.StatusCreated).JSON(order)
}

func (h *Handler) ListOrders(c *fiber.Ctx) error {
	orders, err := h.db.ListOrders()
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
			SubTicketID:   uuid.New().String(),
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
