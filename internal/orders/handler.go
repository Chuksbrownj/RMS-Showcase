package orders

import (
	"encoding/json"
	"log"

	"github.com/gofiber/fiber/v2"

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
		return fiber.NewError(fiber.StatusInternalServerError, "order could not be persisted")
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
			log.Printf("[ORDER] inventory deduction failed for %s: %v", item.ItemID, err)
			return fiber.NewError(fiber.StatusInternalServerError, "inventory could not be updated")
		}
		h.hub.BroadcastInventoryUpdated(fiber.Map{"deducted_item_id": item.ItemID})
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
