package transactions

import (
	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type Handler struct {
	db  database.DB
	hub *wshub.Hub
}

func NewHandler(db database.DB, hub *wshub.Hub) *Handler {
	return &Handler{
		db:  db,
		hub: hub,
	}
}

func (h *Handler) CreateTransaction(c *fiber.Ctx) error {
	var tx models.Transaction
	if err := c.BodyParser(&tx); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request body"})
	}

	if err := h.db.RecordTransaction(&tx); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
	}

	h.hub.BroadcastTransactionRecorded(tx)

	return c.Status(fiber.StatusCreated).JSON(tx)
}

func (h *Handler) ListTransactions(c *fiber.Ctx) error {
	txs, err := h.db.GetTransactions()
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
	}
	return c.JSON(fiber.Map{"transactions": txs})
}
