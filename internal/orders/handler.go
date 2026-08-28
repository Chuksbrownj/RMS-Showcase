package orders

import (
	"encoding/json"
	"log"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/inventory"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/printer"
	"github.com/officialmsc/rms/internal/security"
	dbsync "github.com/officialmsc/rms/internal/sync"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type Handler struct {
	service   *OrderService
	security  *security.SecurityService
	hub       *wshub.Hub
	printer   *printer.Router
	inventory *inventory.InventoryService
	sync      *dbsync.Worker
	db        database.DB
}

func NewHandler(
	svc *OrderService,
	sec *security.SecurityService,
	hub *wshub.Hub,
	pr *printer.Router,
	inv *inventory.InventoryService,
	sw *dbsync.Worker,
	db database.DB,
) *Handler {
	return &Handler{
		service:   svc,
		security:  sec,
		hub:       hub,
		printer:   pr,
		inventory: inv,
		sync:      sw,
		db:        db,
	}
}

func (h *Handler) CreateOrder(c *fiber.Ctx) error {
	sanitized, err := h.security.SanitizePayload(c.Body())
	if err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "payload rejected by security layer")
	}

	var req models.CreateOrderRequest
	if err := json.Unmarshal(sanitized, &req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid request body")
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

	h.sync.Enqueue(order)

	if prs, err := h.inventory.DeductForOrder(order.Items); err != nil {
		log.Printf("[ORDER] inventory deduction error: %v", err)
	} else if len(prs) > 0 {
		log.Printf("[ORDER] %d low-stock purchase requests generated", len(prs))
	}

	return c.Status(fiber.StatusCreated).JSON(order)
}

func (h *Handler) ListOrders(c *fiber.Ctx) error {
	return c.Status(fiber.StatusOK).JSON(fiber.Map{
		"orders": []interface{}{},
		"note":   "DB query integration pending",
	})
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

	if err := h.db.UpdateOrderStatus(orderID, string(req.Status)); err != nil {
		log.Printf("[ORDER] db status update failed for %s: %v", orderID, err)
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
