package transactions

import (
	"encoding/json"
	"math"
	"strconv"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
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

// toCents converts a float amount to integer cents for exact money comparisons.
func toCents(v float64) int64 {
	return int64(math.Round(v * 100))
}

// CreateTransaction records payment(s) for an order.
//
// It accepts either:
//   - a single transaction object (legacy shape), or
//   - a batch of payer payment records for one order:
//     {"expected_total": 108.50, "transactions": [...]} or a raw JSON array.
//
// Transaction IDs are decoupled from order IDs: each recorded row keeps its own
// generated (or client-supplied) id so one order can own multiple payments.
func (h *Handler) CreateTransaction(c *fiber.Ctx) error {
	raw := c.Body()

	var single models.Transaction
	singleErr := json.Unmarshal(raw, &single)
	// A legacy single-transaction object must carry an order id.
	if singleErr == nil && single.OrderID != "" {
		return h.createSingle(c, single)
	}

	// Batch shape: {"expected_total": ..., "transactions": [...]}.
	var wrapper struct {
		ExpectedTotal *float64             `json:"expected_total"`
		Transactions  []models.Transaction `json:"transactions"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil && len(wrapper.Transactions) > 0 {
		return h.createBatch(c, wrapper.Transactions, wrapper.ExpectedTotal)
	}

	// Batch shape: a raw array of payment records.
	var arr []models.Transaction
	if err := json.Unmarshal(raw, &arr); err == nil && len(arr) > 0 {
		return h.createBatch(c, arr, nil)
	}

	// A transaction-shaped object is missing its required order id.
	if singleErr == nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "order_id is required"})
	}

	return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
		"error": "invalid request body: provide a transaction object or a non-empty transactions array",
	})
}

func (h *Handler) createSingle(c *fiber.Ctx, tx models.Transaction) error {
	// Validate workspace access
	scope := middleware.GetScope(c)
	if scope != nil && tx.WorkspaceID != "" {
		if !scope.CanAccessWorkspace(tx.WorkspaceID) {
			return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "access denied to this workspace"})
		}
	}

	if err := h.db.RecordTransaction(&tx); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
	}

	h.hub.BroadcastTransactionRecorded(tx)

	return c.Status(fiber.StatusCreated).JSON(tx)
}

func (h *Handler) createBatch(c *fiber.Ctx, txs []models.Transaction, expectedTotal *float64) error {
	// Validate workspace access for all transactions
	scope := middleware.GetScope(c)
	for i := range txs {
		if scope != nil && txs[i].WorkspaceID != "" {
			if !scope.CanAccessWorkspace(txs[i].WorkspaceID) {
				return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
					"error": "access denied to workspace for row " + strconv.Itoa(i+1),
				})
			}
		}
	}

	// Server-side validation of the payer array before anything is persisted.
	var sumCents int64
	for i := range txs {
		if txs[i].OrderID == "" {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "order_id is required (row " + strconv.Itoa(i+1) + ")",
			})
		}
		if txs[i].Total <= 0 {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "total must be greater than zero (row " + strconv.Itoa(i+1) + ")",
			})
		}
		if len(txs) > 1 && txs[i].PayerLabel == "" {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "payer_label is required for split payments (row " + strconv.Itoa(i+1) + ")",
			})
		}
		sumCents += toCents(txs[i].Total)
	}
	if expectedTotal != nil && sumCents != toCents(*expectedTotal) {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
			"error":          "contributions do not add up to the order total",
			"expected_total": *expectedTotal,
			"actual_total":   float64(sumCents) / 100,
		})
	}

	if err := h.db.RecordTransactions(txs); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
	}

	for i := range txs {
		h.hub.BroadcastTransactionRecorded(txs[i])
	}

	return c.Status(fiber.StatusCreated).JSON(fiber.Map{"transactions": txs})
}

func (h *Handler) ListTransactions(c *fiber.Ctx) error {
	// Extract scope from context
	scope := middleware.GetScope(c)
	if scope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "no scope context"})
	}

	// Kitchen staff cannot access financial data
	if scope.IsKitchen {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "kitchen staff cannot access financial data"})
	}

	// Use scope-aware query
	txs, err := h.db.GetTransactionsScoped(scope.WorkspaceScope)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
	}
	return c.JSON(fiber.Map{"transactions": txs})
}

func (h *Handler) RefundTransaction(c *fiber.Ctx) error {
	txID := c.Params("transactionID")
	var req models.RefundRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "invalid payload"})
	}

	if err := h.db.RefundTransaction(txID, req); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
	}

	// We could broadcast the refund event so clients refresh transactions
	// h.hub.Broadcast... (we can just let clients fetch again, or implement a specific event later)

	return c.JSON(fiber.Map{"success": true})
}
