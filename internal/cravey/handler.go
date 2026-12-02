package cravey

import (
	"context"
	"net/url"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
)

type Handler struct {
	svc *Service
}

func NewHandler(svc *Service) *Handler {
	return &Handler{svc: svc}
}

func (h *Handler) ListOrders(c *fiber.Ctx) error {
	wsScope := middleware.GetScopeWorkspaceID(c)
	filter := c.Query("status")
	orders, err := h.svc.ListOrders(wsScope, filter)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "could not load Cravey orders")
	}
	stagedCount := 0
	for _, o := range orders {
		if o.RMSStatus == string(models.OrderStatusStaged) {
			stagedCount++
		}
	}
	return c.JSON(fiber.Map{
		"orders":       orders,
		"count":        len(orders),
		"staged_count": stagedCount,
	})
}

// GetMenu returns the live Cravey menu payload generated from RMS inventory.
func (h *Handler) GetMenu(c *fiber.Ctx) error {
	req, err := h.svc.BuildMenuSyncRequest()
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "could not build live Cravey menu")
	}
	return c.JSON(fiber.Map{
		"restaurant": h.svc.GetConfig().RestaurantID,
		"count":      len(req.Items),
		"menu":       req.Items,
		"config":     req,
	})
}

func (h *Handler) SyncNow(c *fiber.Ctx) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	menuErr := h.svc.SyncMenuNow(ctx)
	imported, pollErr := h.svc.PollOrdersNow(ctx)
	return c.JSON(fiber.Map{
		"ok":       menuErr == nil && pollErr == nil,
		"imported": imported,
		"menu_err": errText(menuErr),
		"poll_err": errText(pollErr),
		"config":   h.svc.GetConfig(),
	})
}

func (h *Handler) GetConfig(c *fiber.Ctx) error {
	return c.JSON(h.svc.GetConfig())
}

func (h *Handler) UpdateConfig(c *fiber.Ctx) error {
	var next Config
	if err := c.BodyParser(&next); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid configuration payload")
	}
	saved, err := h.svc.UpdateConfig(next)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, err.Error())
	}
	return c.JSON(saved)
}

func decodeIDParam(c *fiber.Ctx) string {
	raw, _ := url.PathUnescape(c.Params("id"))
	if strings.TrimSpace(raw) == "" {
		raw = c.Params("id")
	}
	return strings.TrimSpace(raw)
}

func (h *Handler) AddCharges(c *fiber.Ctx) error {
	id := decodeIDParam(c)
	var req struct {
		ExtraCharges []models.ExtraCharge `json:"extra_charges"`
	}
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid extra charges payload")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	view, err := h.svc.AddCharges(ctx, id, req.ExtraCharges)
	if err != nil {
		return fiber.NewError(fiber.StatusBadRequest, err.Error())
	}
	return c.JSON(fiber.Map{"ok": true, "order": view})
}

func (h *Handler) ConfirmPayment(c *fiber.Ctx) error {
	id := decodeIDParam(c)
	var req struct {
		PaymentMethod string `json:"payment_method"`
	}
	if len(c.Body()) > 0 {
		_ = c.BodyParser(&req)
	}
	scope := middleware.GetScope(c)
	actorName := "Cashier"
	actorRole := "Staff"
	if scope != nil {
		if scope.UserName != "" {
			actorName = scope.UserName
		}
		if scope.Role != "" {
			actorRole = string(scope.Role)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	view, alreadyConfirmed, err := h.svc.ConfirmPayment(ctx, id, req.PaymentMethod, actorName, actorRole)
	if err != nil {
		return fiber.NewError(fiber.StatusConflict, err.Error())
	}
	return c.JSON(fiber.Map{
		"ok":                true,
		"already_confirmed": alreadyConfirmed,
		"order":             view,
	})
}

func (h *Handler) RejectPayment(c *fiber.Ctx) error {
	id := decodeIDParam(c)
	var req struct {
		Reason string `json:"reason"`
	}
	if len(c.Body()) > 0 {
		_ = c.BodyParser(&req)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	view, err := h.svc.RejectPayment(ctx, id, req.Reason)
	if err != nil {
		return fiber.NewError(fiber.StatusConflict, err.Error())
	}
	return c.JSON(fiber.Map{"ok": true, "order": view})
}

func (h *Handler) AssignRider(c *fiber.Ctx) error {
	id := decodeIDParam(c)
	var req struct {
		Name  string `json:"name"`
		Phone string `json:"phone"`
	}
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid rider payload")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	view, err := h.svc.AssignRider(ctx, id, req.Name, req.Phone)
	if err != nil {
		return fiber.NewError(fiber.StatusBadRequest, err.Error())
	}
	return c.JSON(fiber.Map{"ok": true, "order": view})
}

func (h *Handler) UpdateStatus(c *fiber.Ctx) error {
	id := decodeIDParam(c)
	var req struct {
		Status string `json:"status"`
		Note   string `json:"note"`
	}
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid status payload")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	view, err := h.svc.UpdateFulfillmentStatus(ctx, id, req.Status, req.Note)
	if err != nil {
		return fiber.NewError(fiber.StatusConflict, err.Error())
	}
	return c.JSON(fiber.Map{"ok": true, "order": view})
}

func (h *Handler) MarkDelivered(c *fiber.Ctx) error {
	id := decodeIDParam(c)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	view, err := h.svc.UpdateFulfillmentStatus(ctx, id, "delivered", "Order delivered / completed. Thank you!")
	if err != nil {
		return fiber.NewError(fiber.StatusConflict, err.Error())
	}
	return c.JSON(fiber.Map{"ok": true, "order": view})
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

