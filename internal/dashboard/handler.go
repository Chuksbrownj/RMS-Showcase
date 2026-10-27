package dashboard

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/websocket"
)

// Handler provides consolidated dashboard endpoints for Super Admin.
type Handler struct {
	db  database.DB
	hub *websocket.Hub
}

// NewHandler creates a new dashboard handler.
func NewHandler(db database.DB) *Handler {
	return &Handler{db: db}
}

// SetHub attaches the WebSocket hub for real-time broadcasts.
func (h *Handler) SetHub(hub *websocket.Hub) {
	h.hub = hub
}

// ConsolidatedDashboard represents the aggregated dashboard data for Super Admin.
type ConsolidatedDashboard struct {
	Combined struct {
		TotalRevenue   float64 `json:"totalRevenue"`
		TotalOrders    int     `json:"totalOrders"`
		TotalPayments  float64 `json:"totalPayments"`
		AvgOrderValue  float64 `json:"avgOrderValue"`
		OrderCount     int     `json:"orderCount"`
	} `json:"combined"`
	Restaurant struct {
		Revenue      float64 `json:"revenue"`
		Orders       int     `json:"orders"`
		Payments     float64 `json:"payments"`
		AvgOrder     float64 `json:"avgOrder"`
		OrderCount   int     `json:"orderCount"`
	} `json:"restaurant"`
	BarGrill struct {
		Revenue      float64 `json:"revenue"`
		Orders       int     `json:"orders"`
		Payments     float64 `json:"payments"`
		AvgOrder     float64 `json:"avgOrder"`
		OrderCount   int     `json:"orderCount"`
	} `json:"barGrill"`
	// ExclusiveRevenue tracks revenue from EXCLUSIVE items, attributed to originating workspace
	ExclusiveRevenue struct {
		Restaurant float64 `json:"restaurant"`
		BarGrill   float64 `json:"barGrill"`
		Total      float64 `json:"total"`
	} `json:"exclusiveRevenue"`

	// ViewScope indicates which workspace the data is scoped to.
	// Empty string = global/consolidated view.
	ViewScope models.WorkspaceID `json:"viewScope"`

	// IsGlobalView indicates whether this is a global/consolidated view or workspace-scoped view.
	IsGlobalView bool `json:"isGlobalView"`

	// OutOfStock indicates the number of inventory items with zero or negative stock within the current scope.
	OutOfStock int `json:"outOfStock"`
}

// GetConsolidatedDashboard returns aggregated dashboard data.
// For Super Admin with global scope: returns data across all workspaces.
// For Super Admin with workspace scope (after workspace switch): returns data for that workspace only.
// Only accessible by Super Admin (ADMIN role).
func (h *Handler) GetConsolidatedDashboard(c *fiber.Ctx) error {
	// Verify the user is authenticated
	scope := middleware.GetScope(c)
	if scope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
			"error": "authentication required",
		})
	}

	// Only ADMIN (Super Admin) can access consolidated dashboard
	// MANAGER role can access workspace-scoped dashboards but not consolidated view
	if scope.Role != models.RoleAdmin && scope.Role != models.RoleSuperadmin {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
			"error": "access denied: consolidated dashboard requires Super Admin access",
		})
	}

	// Determine the workspace scope to use.
	// If user has a workspace_id set in JWT (after workspace switch), use it for strict isolation.
	// Otherwise, use empty string for global/consolidated view.
	workspaceScope := scope.WorkspaceScope
	if workspaceScope == "" {
		// Global scope: fetch all data across workspaces
		workspaceScope = ""
	}

	// Fetch orders and transactions with appropriate scope
	// isKitchen=false because Super Admin is not Kitchen staff
	orders, err := h.db.ListOrdersScoped(workspaceScope, false)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error": "failed to load orders",
		})
	}

	transactions, err := h.db.GetTransactionsScoped(workspaceScope)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error": "failed to load transactions",
		})
	}

	dashboard := h.aggregateDashboard(orders, transactions)

	// Fetch inventory to compute OutOfStock metric scoped to workspace
	inventory, err := h.db.ListInventoryScoped(workspaceScope, false)
	if err == nil {
		for _, item := range inventory {
			if item.Quantity <= 0 {
				dashboard.OutOfStock++
			}
		}
	}

	// Add metadata about the current view scope
	dashboard.ViewScope = models.WorkspaceID(workspaceScope)
	if workspaceScope == "" {
		dashboard.IsGlobalView = true
	} else {
		dashboard.IsGlobalView = false
	}

	return c.JSON(dashboard)
}

// aggregateDashboard computes consolidated metrics from orders and transactions.
// Revenue attribution is based on order.workspace_id (settlement ownership),
// NOT on fulfillment lineage (Kitchen does not create a third revenue bucket).
func (h *Handler) aggregateDashboard(orders []models.MasterOrder, transactions []models.Transaction) *ConsolidatedDashboard {
	result := &ConsolidatedDashboard{}

	// Initialize counters
	result.Combined.TotalRevenue = 0
	result.Combined.TotalOrders = 0
	result.Combined.TotalPayments = 0
	result.Restaurant.Revenue = 0
	result.Restaurant.Orders = 0
	result.Restaurant.Payments = 0
	result.BarGrill.Revenue = 0
	result.BarGrill.Orders = 0
	result.BarGrill.Payments = 0
	result.ExclusiveRevenue.Restaurant = 0
	result.ExclusiveRevenue.BarGrill = 0

	// Aggregate from orders (operational metrics)
	for _, order := range orders {
		wsID := string(order.WorkspaceID)
		if wsID == "" {
			continue // Skip orders without workspace assignment
		}

		switch models.WorkspaceID(wsID) {
		case models.WorkspaceRestaurant:
			result.Restaurant.Orders++
			result.Restaurant.Revenue += order.Total
			result.Combined.TotalOrders++
			result.Combined.TotalRevenue += order.Total
		case models.WorkspaceBarGrill:
			result.BarGrill.Orders++
			result.BarGrill.Revenue += order.Total
			result.Combined.TotalOrders++
			result.Combined.TotalRevenue += order.Total
		}
	}

	// Aggregate from transactions (payment/settlement data)
	// Transactions are attributed to the workspace that owns the order
	for _, tx := range transactions {
		wsID := tx.WorkspaceID
		if wsID == "" {
			continue // Skip transactions without workspace assignment
		}

		// Only count completed payments (not refunds)
		if tx.Status == "REFUNDED" {
			continue
		}

		// Use the transaction total (which represents actual payment)
		paymentAmount := tx.Total

		switch models.WorkspaceID(wsID) {
		case models.WorkspaceRestaurant:
			result.Restaurant.Payments += paymentAmount
			result.Combined.TotalPayments += paymentAmount
		case models.WorkspaceBarGrill:
			result.BarGrill.Payments += paymentAmount
			result.Combined.TotalPayments += paymentAmount
		}
	}

	// Calculate derived metrics
	if result.Combined.TotalOrders > 0 {
		result.Combined.AvgOrderValue = result.Combined.TotalRevenue / float64(result.Combined.TotalOrders)
	}
	if result.Restaurant.Orders > 0 {
		result.Restaurant.AvgOrder = result.Restaurant.Revenue / float64(result.Restaurant.Orders)
	}
	if result.BarGrill.Orders > 0 {
		result.BarGrill.AvgOrder = result.BarGrill.Revenue / float64(result.BarGrill.Orders)
	}

	// Order count from transactions (completed orders with payments)
	result.Restaurant.OrderCount = result.Restaurant.Orders
	result.BarGrill.OrderCount = result.BarGrill.Orders

	// Exclusive revenue is tracked separately but attributed to originating workspace
	// This is populated from transaction data if available
	// The Kitchen fulfillment does NOT create a separate revenue bucket

	return result
}

// GetOverrides returns a list of manager overrides/audit logs for the dashboard.
func (h *Handler) GetOverrides(c *fiber.Ctx) error {
	scope := middleware.GetScope(c)
	if scope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
			"error": "authentication required",
		})
	}

	// Only SuperAdmin and Manager/Admin can view overrides
	if scope.Role != models.RoleAdmin && scope.Role != models.RoleManager && scope.Role != models.RoleSuperadmin {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
			"error": "access denied: insufficient permissions to view audit logs",
		})
	}

	limit := c.QueryInt("limit", 100)
	offset := c.QueryInt("offset", 0)

	// Workspace scope is empty for SUPERADMIN if they haven't explicitly filtered, 
	// but middleware.GetScope automatically parses the JWT.
	workspaceScope := scope.WorkspaceScope
	
	// Support specific workspace query if superadmin
	requestedWS := c.Query("workspace_id", workspaceScope)
	if scope.Role == models.RoleSuperadmin {
		workspaceScope = requestedWS
	} else {
		workspaceScope = scope.WorkspaceScope // Force their own workspace
	}

	overrides, err := h.db.ListAuditLogs(workspaceScope, limit, offset)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error": "failed to fetch audit logs",
		})
	}

	totalCount, err := h.db.CountAuditLogs(workspaceScope)
	if err != nil {
		totalCount = len(overrides) // fallback
	}

	return c.JSON(fiber.Map{
		"logs":  overrides,
		"total": totalCount,
	})
}

func (h *Handler) LogAuditAction(c *fiber.Ctx) error {
	scope := middleware.GetScope(c)
	if scope == nil {
		return c.SendStatus(fiber.StatusUnauthorized)
	}
	var req models.CreateAuditLogRequest
	if err := c.BodyParser(&req); err != nil {
		return c.SendStatus(fiber.StatusBadRequest)
	}

	actor := scope.UserName
	if actor == "" {
		actor = req.Actor
	}
	if actor == "" {
		actor = "System"
	}

	// Merge module and target_entity into details
	detailsMap := make(map[string]interface{})
	if err := json.Unmarshal([]byte(req.Details), &detailsMap); err != nil {
		detailsMap["message"] = req.Details
	}
	if req.Module != "" {
		detailsMap["module"] = req.Module
	}
	if req.TargetEntity != "" {
		detailsMap["target_entity"] = req.TargetEntity
	}
	
	detailsBytes, _ := json.Marshal(detailsMap)
	finalDetails := string(detailsBytes)

	err := h.db.RecordAuditLog(scope.UserID, actor, scope.WorkspaceScope, req.Action, finalDetails, req.Severity)
	if err != nil {
		return c.SendStatus(fiber.StatusInternalServerError)
	}
	return c.SendStatus(fiber.StatusOK)
}

func (h *Handler) ClearAuditLogs(c *fiber.Ctx) error {
	if err := h.db.ClearAuditLogs(); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error": "Failed to clear audit logs",
		})
	}

	scope := middleware.GetScope(c)
	actor := "System"
	userID := ""
	if scope != nil {
		if scope.UserName != "" {
			actor = scope.UserName
		}
		userID = scope.UserID
	}

	// Log that the logs were cleared, so there's at least one trace left
	go h.db.RecordAuditLog(userID, actor, "SYSTEM", "AUDIT_CLEARED", `{"module":"System [Settings]", "target_entity":"Audit Logs", "context":"Superadmin cleared all audit logs"}`, "CRITICAL")

	return c.SendStatus(fiber.StatusOK)
}

// SaveZReport handles the submission of a new End-of-Day Z-Report
func (h *Handler) SaveZReport(c *fiber.Ctx) error {
	var z models.ZReport
	if err := c.BodyParser(&z); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid payload"})
	}

	if z.ID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Missing ID"})
	}

	if err := h.db.SaveZReport(&z); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to save Z-Report"})
	}

	if z.WorkspaceID != "" {
		_ = h.db.SaveRegisterShiftState(&models.RegisterShiftState{
			WorkspaceID:      strings.ToUpper(strings.TrimSpace(z.WorkspaceID)),
			Status:           "CLOSED",
			FloatSetManually: false,
			OpeningFloat:     0,
		})
	}

	if h.hub != nil && z.WorkspaceID != "" {
		h.hub.BroadcastShiftReset(fiber.Map{
			"workspace_id":  z.WorkspaceID,
			"closed_at":     z.ClosedAt,
			"report_number": z.ReportNumber,
		})
	}

	return c.JSON(fiber.Map{
		"message":       "Z-Report saved successfully",
		"id":            z.ID,
		"report_number": z.ReportNumber,
	})
}

// GetCurrentShiftState returns the current shift register state and opening float for the requested workspace.
func (h *Handler) GetCurrentShiftState(c *fiber.Ctx) error {
	workspaceID := c.Query("workspace")
	if workspaceID == "" {
		workspaceID = c.Query("workspace_id")
	}
	if workspaceID == "" {
		workspaceID = "RESTAURANT"
	}

	state, err := h.db.GetRegisterShiftState(workspaceID)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to retrieve register shift state"})
	}

	return c.JSON(state)
}

// SetOpeningFloat sets the opening float for the workspace register shift.
// Both Super Admin and Cash Handlers can set the float for that shift for the day.
func (h *Handler) SetOpeningFloat(c *fiber.Ctx) error {
	var req struct {
		WorkspaceID  string  `json:"workspace_id"`
		OpeningFloat float64 `json:"opening_float"`
		StaffID      string  `json:"staff_id"`
		StaffName    string  `json:"staff_name"`
	}

	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid payload"})
	}

	ws := strings.ToUpper(strings.TrimSpace(req.WorkspaceID))
	if ws == "" || ws == "ALL" || ws == "GLOBAL" {
		ws = "RESTAURANT"
	}

	// Extract actor from middleware scope if not provided in payload
	scope := middleware.GetScope(c)
	actorID := req.StaffID
	actorName := req.StaffName
	if scope != nil {
		if actorID == "" {
			actorID = scope.UserID
		}
		if actorName == "" {
			actorName = scope.UserName
		}
	}

	existing, _ := h.db.GetRegisterShiftState(ws)
	shiftID := fmt.Sprintf("shift_%d", time.Now().Unix())
	openedAt := time.Now().Format(time.RFC3339)
	if existing != nil && existing.ShiftID != "" && existing.Status == "OPEN" {
		shiftID = existing.ShiftID
		if existing.OpenedAt != "" {
			openedAt = existing.OpenedAt
		}
	}

	state := &models.RegisterShiftState{
		WorkspaceID:      ws,
		ShiftID:          shiftID,
		OpenedAt:         openedAt,
		OpeningFloat:     req.OpeningFloat,
		FloatSetManually: true,
		SetByID:          actorID,
		SetByName:        actorName,
		SetAt:            time.Now().Format(time.RFC3339),
		Status:           "OPEN",
	}

	if err := h.db.SaveRegisterShiftState(state); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to save register shift state"})
	}

	// Broadcast via WebSocket to Native, Smart Client, Tablets
	if h.hub != nil {
		h.hub.BroadcastShiftFloatUpdated(state)
	}

	return c.JSON(fiber.Map{
		"message": "Opening float set successfully",
		"state":   state,
	})
}

// ListZReports returns all saved Z-Reports
func (h *Handler) ListZReports(c *fiber.Ctx) error {
	workspaceID := c.Query("workspace_id")
	if workspaceID == "" {
		workspaceID = "ALL" // default to all if none provided
	}

	reports, err := h.db.ListZReports(workspaceID)
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to retrieve Z-Reports"})
	}

	if reports == nil {
		reports = []models.ZReport{}
	}

	return c.JSON(reports)
}

// DeleteZReport deletes a specific Z-Report by ID
func (h *Handler) DeleteZReport(c *fiber.Ctx) error {
	id := c.Params("id")
	if id == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Z-Report ID is required"})
	}

	if err := h.db.DeleteZReport(id); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to delete Z-Report"})
	}

	scope := middleware.GetScope(c)
	actor := "Manager"
	userID := ""
	workspaceID := "ALL"
	if scope != nil {
		if scope.UserName != "" {
			actor = scope.UserName
		}
		userID = scope.UserID
		if scope.WorkspaceScope != "" {
			workspaceID = scope.WorkspaceScope
		}
	}

	go h.db.RecordAuditLog(userID, actor, workspaceID, "DELETE_Z_REPORT", fmt.Sprintf(`{"target":"Z-Report","id":"%s"}`, id), "WARNING")

	return c.JSON(fiber.Map{"message": "Z-Report deleted successfully", "id": id})
}

