package transactions

import (
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"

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

const maxIdempotencyKeyLength = 200

// txIdempotencyLocks closes the read-then-write race between two identical
// requests arriving on different goroutines. The durable copy lives in SQLite;
// this map only prevents both requests from reaching the database at once.
var txIdempotencyLocks sync.Map

type idempotencyEnvelope struct {
	Version     int             `json:"v"`
	Fingerprint string          `json:"fingerprint"`
	Status      int             `json:"status"`
	Body        json.RawMessage `json:"body"`
}

// requestIdempotencyKey accepts the standard header first and then the legacy
// body field. Keys are bounded so a malformed client cannot create unbounded
// database rows. An empty key preserves compatibility with older clients.
func requestIdempotencyKey(c *fiber.Ctx, bodyKey string) (string, error) {
	key := strings.TrimSpace(c.Get("Idempotency-Key"))
	if key == "" {
		key = strings.TrimSpace(c.Get("X-Idempotency-Key"))
	}
	if key == "" {
		key = strings.TrimSpace(bodyKey)
	}
	if key == "" {
		return "", nil
	}
	if len(key) > maxIdempotencyKeyLength {
		return "", fmt.Errorf("idempotency key is too long (max %d characters)", maxIdempotencyKeyLength)
	}
	for _, r := range key {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("idempotency key contains invalid control characters")
		}
	}
	return key, nil
}

func txIdempotencyCacheKey(operation, workspace, key string) string {
	return "tx:v1:" + operation + ":" + strings.ToUpper(strings.TrimSpace(workspace)) + ":" + key
}

func bodyFingerprint(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func encodeIdempotencyEnvelope(fingerprint string, status int, body []byte) []byte {
	env := idempotencyEnvelope{
		Version:     1,
		Fingerprint: fingerprint,
		Status:      status,
		Body:        json.RawMessage(body),
	}
	encoded, _ := json.Marshal(env)
	return encoded
}

// replayIdempotent returns (true, nil) when it has already written the saved
// response. A request that reuses a key with a different payload is rejected
// with 409 instead of silently returning another payment's receipt.
func (h *Handler) replayIdempotent(c *fiber.Ctx, cacheKey, fingerprint string) (bool, error) {
	raw, err := h.db.GetIdempotencyResponse(cacheKey)
	if err != nil {
		return false, nil // key not found (or SQLite unavailable; the write will surface it)
	}

	var env idempotencyEnvelope
	if err := json.Unmarshal(raw, &env); err != nil || env.Version != 1 {
		// Legacy keys stored a raw JSON body. Keep them replayable.
		c.Set("Content-Type", "application/json")
		return true, c.Send(raw)
	}
	if env.Fingerprint != fingerprint {
		return true, c.Status(fiber.StatusConflict).JSON(fiber.Map{
			"error": "idempotency key was already used with a different request body",
		})
	}

	status := env.Status
	if status < 200 || status > 599 {
		status = fiber.StatusOK
	}
	c.Set("Content-Type", "application/json")
	return true, c.Status(status).Send(env.Body)
}

func (h *Handler) beginIdempotent(c *fiber.Ctx, cacheKey, fingerprint string) (func(), bool, error) {
	if cacheKey == "" {
		return func() {}, false, nil
	}

	if _, loaded := txIdempotencyLocks.LoadOrStore(cacheKey, struct{}{}); loaded {
		handled, err := h.replayIdempotent(c, cacheKey, fingerprint)
		if handled {
			return nil, true, err
		}
		return nil, true, c.Status(fiber.StatusConflict).JSON(fiber.Map{
			"error": "a request with this idempotency key is already being processed",
		})
	}

	handled, err := h.replayIdempotent(c, cacheKey, fingerprint)
	if err != nil || handled {
		txIdempotencyLocks.Delete(cacheKey)
		return nil, handled, err
	}
	return func() { txIdempotencyLocks.Delete(cacheKey) }, false, nil
}

func (h *Handler) saveIdempotent(cacheKey, fingerprint string, status int, body []byte) {
	if cacheKey == "" {
		return
	}
	if err := h.db.SaveIdempotencyResponse(cacheKey, encodeIdempotencyEnvelope(fingerprint, status, body)); err != nil {
		// The financial write has already succeeded. Log loudly, but do not
		// turn a successful payment into an HTTP failure: the client would
		// retry and could otherwise pay twice.
		log.Printf("[TX] WARNING: failed to persist idempotency response for %s: %v", cacheKey, err)
	}
}

// atomicIdempotentTransactionStore is implemented by the SQLite backend. It
// commits the financial rows and the replay response in one DB transaction so
// a crash can never leave money recorded without its idempotency record.
type atomicIdempotentTransactionStore interface {
	RecordTransactionIdempotent(key string, tx *models.Transaction, response []byte) (bool, error)
	RecordTransactionsIdempotent(key string, txs []models.Transaction, response []byte) (bool, error)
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
		ExpectedTotal  *float64             `json:"expected_total"`
		IdempotencyKey string               `json:"idempotency_key"`
		Transactions   []models.Transaction `json:"transactions"`
	}
	if err := json.Unmarshal(raw, &wrapper); err == nil && len(wrapper.Transactions) > 0 {
		return h.createBatch(c, wrapper.Transactions, wrapper.ExpectedTotal, wrapper.IdempotencyKey)
	}

	// Batch shape: a raw array of payment records.
	var arr []models.Transaction
	if err := json.Unmarshal(raw, &arr); err == nil && len(arr) > 0 {
		bodyKey := ""
		if len(arr) > 0 {
			bodyKey = arr[0].IdempotencyKey
		}
		return h.createBatch(c, arr, nil, bodyKey)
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
	scope := middleware.GetScope(c)
	if scope != nil {
		// Stamp workspace_id from the active JWT scope if the client didn't provide one.
		// This is the primary mechanism for workspace isolation: the JWT carries the
		// active workspace, so every transaction is permanently tagged to it.
		if tx.WorkspaceID == "" && scope.WorkspaceScope != "" {
			tx.WorkspaceID = scope.WorkspaceScope
			log.Printf("[TX] createSingle: stamped workspace_id=%s from JWT scope for order %s", tx.WorkspaceID, tx.OrderID)
		}
		if tx.WorkspaceID != "" && !scope.CanAccessWorkspace(tx.WorkspaceID) {
			return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "access denied to this workspace"})
		}
	}

	key, keyErr := requestIdempotencyKey(c, tx.IdempotencyKey)
	if keyErr != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": keyErr.Error()})
	}

	workspace := tx.WorkspaceID
	if workspace == "" && scope != nil {
		workspace = scope.WorkspaceScope
	}
	cacheKey := ""
	fingerprint := ""
	if key != "" {
		cacheKey = txIdempotencyCacheKey("create", workspace, key)
		fingerprint = bodyFingerprint(c.Body())
		release, handled, idemErr := h.beginIdempotent(c, cacheKey, fingerprint)
		if idemErr != nil {
			return idemErr
		}
		if handled {
			return nil
		}
		defer release()
	}

	// Generate the identifier before persisting so the replay body and the
	// stored row are identical, including when the client omitted an id.
	if tx.ID == "" {
		tx.ID = fmt.Sprintf("tx_%d", time.Now().UnixNano())
	}
	if tx.Timestamp == 0 {
		tx.Timestamp = time.Now().UnixMilli()
	}
	tx.ReceiptPrinted = true

	responseBody, _ := json.Marshal(tx)
	atomicSaved := false
	var recordErr error
	if cacheKey != "" {
		if store, ok := h.db.(atomicIdempotentTransactionStore); ok {
			inserted, err := store.RecordTransactionIdempotent(cacheKey, &tx, encodeIdempotencyEnvelope(fingerprint, fiber.StatusCreated, responseBody))
			if err != nil {
				return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
			}
			atomicSaved = true
			if !inserted {
				handled, replayErr := h.replayIdempotent(c, cacheKey, fingerprint)
				if handled {
					return replayErr
				}
				return c.Status(fiber.StatusConflict).JSON(fiber.Map{"error": "a request with this idempotency key is already being processed"})
			}
		} else {
			recordErr = h.db.RecordTransaction(&tx)
		}
	} else {
		recordErr = h.db.RecordTransaction(&tx)
	}
	if recordErr != nil {
		errMsg := recordErr.Error()
		if strings.Contains(errMsg, "UNIQUE constraint failed: transactions.id") ||
			strings.Contains(errMsg, "UNIQUE constraint failed: transactions.payment_batch_id") {
			return c.Status(fiber.StatusConflict).JSON(fiber.Map{
				"error": "This payment has already been processed. No duplicate payment was created.",
			})
		}
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error": "Payment was not completed. No money was recorded. Please try again.",
		})
	}
	if cacheKey != "" && !atomicSaved {
		h.saveIdempotent(cacheKey, fingerprint, fiber.StatusCreated, responseBody)
	}

	// Emit audit logs for this payment
	if scope != nil {
		ws := tx.WorkspaceID
		actor := scope.UserName
		if actor == "" {
			actor = "System"
		}

		paymentDetails, _ := json.Marshal(map[string]interface{}{
			"tx_id":         tx.ID,
			"order_id":      tx.OrderID,
			"amount":        tx.Total,
			"method":        tx.PaymentMethod,
			"module":        "Orders [Transactions]",
			"target_entity": tx.OrderID,
		})

		if scope != nil {
			go h.db.RecordAuditLog(scope.UserID, actor, ws, "PAYMENT", string(paymentDetails), "LOW")
		}

		if tx.DiscountAmount > 0 {
			discountDetails, _ := json.Marshal(map[string]interface{}{
				"tx_id":         tx.ID,
				"order_id":      tx.OrderID,
				"discountValue": tx.DiscountAmount,
				"discountType":  tx.DiscountType,
				"module":        "Orders [Transactions]",
				"target_entity": tx.OrderID,
			})
			if scope != nil {
				go h.db.RecordAuditLog(scope.UserID, actor, ws, "DISCOUNT", string(discountDetails), "LOW")
			}
		}
	}

	// Update order status to FULFILLED so it clears from Pending Bills
	if err := h.db.UpdateOrderStatus(tx.OrderID, models.OrderStatusFulfilled); err != nil {
		log.Printf("[TX] Failed to update order status to FULFILLED for order %s: %v", tx.OrderID, err)
	}

	h.hub.BroadcastTransactionRecorded(tx)

	// Push a bell notification for the payment
	payNotif := models.Notification{
		ID:            uuid.NewString(),
		Type:          "transaction",
		Message:       fmt.Sprintf("Payment received for Order #%s (%.2f via %s)", tx.OrderID, tx.Total, tx.PaymentMethod),
		TargetID:      tx.OrderID,
		ActionContext: "view_transactions",
		WorkspaceID:   tx.WorkspaceID,
		Severity:      "INFO",
	}
	if addErr := h.db.AddNotification(&payNotif); addErr == nil {
		h.hub.BroadcastNotification(payNotif, "MANAGEMENT")
	}

	return c.Status(fiber.StatusCreated).JSON(tx)
}

func (h *Handler) createBatch(c *fiber.Ctx, txs []models.Transaction, expectedTotal *float64, bodyKey string) error {
	scope := middleware.GetScope(c)
	for i := range txs {
		// Stamp workspace_id from JWT scope if client didn't send one.
		if scope != nil && txs[i].WorkspaceID == "" && scope.WorkspaceScope != "" {
			txs[i].WorkspaceID = scope.WorkspaceScope
		}
		if scope != nil && txs[i].WorkspaceID != "" {
			if !scope.CanAccessWorkspace(txs[i].WorkspaceID) {
				return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
					"error": "access denied to workspace for row " + strconv.Itoa(i+1),
				})
			}
		}
	}
	if scope != nil && scope.WorkspaceScope != "" {
		log.Printf("[TX] createBatch: stamping %d transactions with workspace_id=%s", len(txs), scope.WorkspaceScope)
	}

	// Server-side validation of the payer array before anything is persisted.
	var sumCents int64
	for i := range txs {
		if txs[i].OrderID == "" {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "order_id is required (row " + strconv.Itoa(i+1) + ")",
			})
		}
		if txs[i].GrossAllocation < 0 {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "Negative gross allocation is not allowed.",
			})
		}
		if txs[i].GrossAllocation == 0 && txs[i].Total == 0 {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "Payment amount must be greater than zero.",
			})
		}
		if len(txs) > 1 && txs[i].PayerLabel == "" {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "payer_label is required for split payments (row " + strconv.Itoa(i+1) + ")",
			})
		}

		// Backward compatibility: if GrossAllocation wasn't provided, use Total
		if txs[i].GrossAllocation == 0 && txs[i].Total > 0 {
			txs[i].GrossAllocation = txs[i].Total
			txs[i].NetAmount = txs[i].Total
		}

		grossCents := toCents(txs[i].GrossAllocation)
		discountCents := toCents(txs[i].DiscountAmount)

		if discountCents < 0 {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "Discount amount cannot be negative.",
			})
		}
		if discountCents > grossCents {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "Discount amount cannot exceed the gross allocation.",
			})
		}

		netCents := grossCents - discountCents

		// Force sanitize model
		txs[i].NetAmount = float64(netCents) / 100
		txs[i].Total = txs[i].NetAmount // Total strictly equals NetAmount for legacy reporting

		amountPaidCents := toCents(txs[i].AmountPaid)

		// Tip reconciliation
		if amountPaidCents > 0 && amountPaidCents < netCents {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "Underpayment detected. Amount paid cannot be less than the net amount.",
			})
		}

		// Calculate tip explicitly based on integers
		if amountPaidCents > 0 {
			txs[i].CalculatedTip = float64(amountPaidCents-netCents) / 100
		}

		sumCents += grossCents
	}

	if expectedTotal != nil {
		expectedCents := toCents(*expectedTotal)
		if sumCents < expectedCents {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "Payment is incomplete. The amounts do not cover the full bill.",
			})
		}
		if sumCents > expectedCents {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
				"error": "Overpayment detected. The amounts exceed the full bill.",
			})
		}
	}

	key, keyErr := requestIdempotencyKey(c, bodyKey)
	if keyErr != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": keyErr.Error()})
	}
	batchWorkspace := ""
	if len(txs) > 0 {
		batchWorkspace = txs[0].WorkspaceID
	}
	if batchWorkspace == "" && scope != nil {
		batchWorkspace = scope.WorkspaceScope
	}
	cacheKey := ""
	fingerprint := ""
	if key != "" {
		cacheKey = txIdempotencyCacheKey("create", batchWorkspace, key)
		fingerprint = bodyFingerprint(c.Body())
		release, handled, idemErr := h.beginIdempotent(c, cacheKey, fingerprint)
		if idemErr != nil {
			return idemErr
		}
		if handled {
			return nil
		}
		defer release()
	}

	// Materialize IDs/timestamps before persisting so the replayed body exactly
	// matches the committed rows (and split rows never share an id).
	now := time.Now().UnixNano()
	for i := range txs {
		if txs[i].ID == "" {
			txs[i].ID = fmt.Sprintf("tx_%d_%d", now, i)
		}
		if txs[i].Timestamp == 0 {
			txs[i].Timestamp = time.Now().UnixMilli()
		}
		txs[i].ReceiptPrinted = true
	}
	responseBody, _ := json.Marshal(fiber.Map{"transactions": txs})

	atomicSaved := false
	var recordErr error
	if cacheKey != "" {
		if store, ok := h.db.(atomicIdempotentTransactionStore); ok {
			inserted, err := store.RecordTransactionsIdempotent(cacheKey, txs, encodeIdempotencyEnvelope(fingerprint, fiber.StatusCreated, responseBody))
			if err != nil {
				recordErr = err
			} else {
				atomicSaved = true
				if !inserted {
					handled, replayErr := h.replayIdempotent(c, cacheKey, fingerprint)
					if handled {
						return replayErr
					}
					return c.Status(fiber.StatusConflict).JSON(fiber.Map{"error": "a request with this idempotency key is already being processed"})
				}
			}
		} else {
			recordErr = h.db.RecordTransactions(txs)
		}
	} else {
		recordErr = h.db.RecordTransactions(txs)
	}
	if recordErr != nil {
		errMsg := recordErr.Error()
		if strings.Contains(errMsg, "duplicate id") ||
			strings.Contains(errMsg, "UNIQUE constraint failed: transactions.id") ||
			strings.Contains(errMsg, "UNIQUE constraint failed: transactions.payment_batch_id") {
			return c.Status(fiber.StatusConflict).JSON(fiber.Map{
				"error": "This payment has already been processed. No duplicate payment was created.",
			})
		}
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error": "Payment was not completed. No money was recorded. Please try again.",
		})
	}
	if cacheKey != "" && !atomicSaved {
		h.saveIdempotent(cacheKey, fingerprint, fiber.StatusCreated, responseBody)
	}

	if scope != nil {
		actor := scope.UserName
		if actor == "" {
			actor = "System"
		}
		for _, tx := range txs {
			if tx.DiscountAmount > 0 {
				discountDetails, _ := json.Marshal(map[string]interface{}{
					"tx_id":         tx.ID,
					"discountValue": tx.DiscountAmount,
					"discountType":  tx.DiscountType,
					"module":        "Orders [Transactions]",
					"target_entity": tx.OrderID,
				})
				go h.db.RecordAuditLog(scope.UserID, actor, scope.WorkspaceScope, "DISCOUNT", string(discountDetails), "LOW")
			}
			paymentDetails, _ := json.Marshal(map[string]interface{}{
				"tx_id":         tx.ID,
				"amount":        tx.AmountPaid,
				"method":        tx.PaymentMethod,
				"module":        "Orders [Transactions]",
				"target_entity": tx.OrderID,
			})
			go h.db.RecordAuditLog(scope.UserID, actor, scope.WorkspaceScope, "PAYMENT", string(paymentDetails), "LOW")
		}
	}

	// Update order status to FULFILLED so it clears from Pending Bills
	order, err := h.db.GetOrder(txs[0].OrderID)
	if err == nil && order != nil {
		if len(txs[0].ExtraCharges) > 0 || txs[0].ExtraChargesTotal > 0 {
			order.ExtraCharges = txs[0].ExtraCharges
			order.ExtraChargesTotal = txs[0].ExtraChargesTotal
			order.Total = order.Subtotal + order.Tax + order.ExtraChargesTotal
			_ = h.db.PersistOrder(order)
		}
		if err := h.db.UpdateOrderStatus(txs[0].OrderID, models.OrderStatusFulfilled); err != nil {
			log.Printf("[TX] Failed to update order status to FULFILLED for order %s: %v", txs[0].OrderID, err)
		}

		// Table Vacancy Logic
		if order.TableID != "" {
			activeOrders, err := h.db.GetActiveOrders(order.TableID, "", string(order.WorkspaceID))
			if err == nil && len(activeOrders) == 0 {
				if err := h.db.UpdateTableStatus(order.TableID, "AVAILABLE"); err == nil {
					h.hub.BroadcastTableUpdated(fiber.Map{
						"table_id": order.TableID,
						"status":   "AVAILABLE",
					})
				}
			}
		}
	} else {
		log.Printf("[TX] Failed to fetch order to update status: %v", err)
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

	key, keyErr := requestIdempotencyKey(c, req.IdempotencyKey)
	if keyErr != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": keyErr.Error()})
	}
	scope := middleware.GetScope(c)
	workspace := ""
	if scope != nil {
		workspace = scope.WorkspaceScope
	}
	cacheKey := ""
	fingerprint := ""
	if key != "" {
		cacheKey = txIdempotencyCacheKey("refund:"+txID, workspace, key)
		fingerprint = bodyFingerprint(c.Body())
		release, handled, idemErr := h.beginIdempotent(c, cacheKey, fingerprint)
		if idemErr != nil {
			return idemErr
		}
		if handled {
			return nil
		}
		defer release()
	}

	if err := h.authorizeRefund(c, &req); err != nil {
		return err
	}

	if err := h.db.RefundTransaction(txID, req); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
	}
	if cacheKey != "" {
		// Refund item indexes are naturally replay-safe (already-refunded items
		// are a no-op), so the response save can happen after the DB commit.
		h.saveIdempotent(cacheKey, fingerprint, fiber.StatusOK, []byte(`{"success":true}`))
	}

	if scope != nil {
		actor := scope.UserName
		if actor == "" {
			actor = req.ManagerName
		}
		if actor == "" {
			actor = "System"
		}
		refundDetails, _ := json.Marshal(map[string]interface{}{
			"tx_id":         txID,
			"manager":       req.ManagerName,
			"module":        "Orders [Transactions]",
			"target_entity": txID, // Using txID since OrderID isn't easily accessible here
		})
		go h.db.RecordAuditLog(scope.UserID, actor, scope.WorkspaceScope, "REFUND", string(refundDetails), "HIGH")
	}

	// Push a bell notification for the refund
	refundNotif := models.Notification{
		ID:            uuid.NewString(),
		Type:          "transaction",
		Message:       fmt.Sprintf("Refund processed for transaction #%s", txID),
		TargetID:      txID,
		ActionContext: "view_transactions",
		WorkspaceID: func() string {
			if scope != nil {
				return scope.WorkspaceScope
			}
			return ""
		}(),
		Severity: "WARNING",
	}
	if addErr := h.db.AddNotification(&refundNotif); addErr == nil {
		h.hub.BroadcastNotification(refundNotif, "MANAGEMENT")
	}

	return c.JSON(fiber.Map{"success": true})
}

// authorizeRefund ensures the refund is backed by a server-validated manager
// credential when the operator's session is not already management-level.
// The client-supplied managerName is replaced with the verified manager's name
// so refund logs reference a real, authenticated staff member.
func (h *Handler) authorizeRefund(c *fiber.Ctx, req *models.RefundRequest) error {
	scope := middleware.GetScope(c)
	if scope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "unauthorized"})
	}

	if scope.Role == models.RoleAdmin || scope.Role == models.RoleSuperadmin || scope.Role == models.RoleManager {
		return nil
	}

	if req.ManagerPin == "" {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "manager PIN required"})
	}

	manager, err := h.db.AuthenticateManagerByPin(req.ManagerPin)
	if err != nil {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "authorization failed"})
	}

	if err := h.db.RecordManagerOverride(manager.ID, scope.UserID, scope.WorkspaceScope, "REFUND", "manager-approved financial refund"); err != nil {
		log.Printf("[TX] Failed to record manager override audit: %v", err)
	}

	req.ManagerName = manager.Name
	return nil
}
func (h *Handler) ExportTransactions(c *fiber.Ctx) error {
	scope := middleware.GetScope(c)
	workspaceScope := ""
	if scope != nil {
		workspaceScope = scope.WorkspaceScope
	}

	// Parse optional date range query parameters
	startDate := c.Query("start")
	endDate := c.Query("end")
	startTime := c.Query("startTime")
	endTime := c.Query("endTime")

	txs, err := h.db.GetTransactionsScoped(workspaceScope)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
	}

	// Filter by date range if provided
	if startDate != "" || endDate != "" || startTime != "" || endTime != "" {
		txs = filterTransactionsByDateRange(txs, startDate, endDate, startTime, endTime)
	}

	c.Set("Content-Type", "text/csv")
	c.Set("Content-Disposition", fmt.Sprintf("attachment; filename=\"sales_export_%s.csv\"", time.Now().Format("20060102")))

	writer := csv.NewWriter(c.Response().BodyWriter())

	writer.Write([]string{"Transaction ID", "Order ID", "Workspace", "Status", "Subtotal", "Tax", "Discount", "Total", "Payment Method", "Server/Staff", "Date"})

	for _, tx := range txs {
		// Resolve server/staff name
		serverName := tx.Waiter
		if serverName == "" {
			serverName = tx.ServerStaffID
		}
		if serverName == "" {
			serverName = "N/A"
		}

		writer.Write([]string{
			tx.ID,
			tx.OrderID,
			string(tx.WorkspaceID),
			"COMPLETED", // Transactions are considered completed if they exist
			fmt.Sprintf("%.2f", tx.Subtotal),
			fmt.Sprintf("%.2f", tx.Tax),
			fmt.Sprintf("%.2f", tx.DiscountAmount),
			fmt.Sprintf("%.2f", tx.Total),
			string(tx.PaymentMethod),
			serverName,
			time.UnixMilli(tx.Timestamp).Format(time.RFC3339),
		})
	}

	writer.Flush()
	return nil
}

// filterTransactionsByDateRange filters transactions by date and optional time range.
// Dates are in "2006-01-02" format, times are in "15:04" format.
func filterTransactionsByDateRange(txs []models.Transaction, startDate, endDate, startTime, endTime string) []models.Transaction {
	if startDate == "" && endDate == "" && startTime == "" && endTime == "" {
		return txs
	}

	// Parse start boundary
	var startBoundary time.Time
	if startDate != "" {
		if startTime != "" {
			startBoundary, _ = time.Parse("2006-01-02 15:04", startDate+" "+startTime)
		} else {
			startBoundary, _ = time.Parse("2006-01-02", startDate)
		}
	}

	// Parse end boundary
	var endBoundary time.Time
	if endDate != "" {
		if endTime != "" {
			endBoundary, _ = time.Parse("2006-01-02 15:04", endDate+" "+endTime)
		} else {
			// End of the specified day
			endBoundary, _ = time.Parse("2006-01-02", endDate)
			endBoundary = endBoundary.Add(24*time.Hour - 1*time.Second)
		}
	}

	var filtered []models.Transaction
	for _, tx := range txs {
		txTime := time.UnixMilli(tx.Timestamp)

		// Check start boundary
		if !startBoundary.IsZero() && txTime.Before(startBoundary) {
			continue
		}

		// Check end boundary
		if !endBoundary.IsZero() && txTime.After(endBoundary) {
			continue
		}

		filtered = append(filtered, tx)
	}

	return filtered
}
