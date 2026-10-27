package server

import (
	"strings"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
)

type NotificationHandler struct {
	db database.DB
}

func NewNotificationHandler(db database.DB) *NotificationHandler {
	return &NotificationHandler{
		db: db,
	}
}

// ListUnread handles GET /api/v1/notifications/unread
func (h *NotificationHandler) ListUnread(c *fiber.Ctx) error {
	userScope := c.Locals("user_scope").(*middleware.UserScope)
	if userScope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Unauthorized"})
	}

	ws := string(userScope.WorkspaceScope)
	if reqWS := strings.TrimSpace(c.Query("workspace")); reqWS != "" {
		ws = reqWS
	} else if reqHeaderWS := strings.TrimSpace(c.Get("X-Workspace-ID")); reqHeaderWS != "" {
		ws = reqHeaderWS
	}

	notifications, err := h.db.GetUnreadNotifications(ws, userScope.UserID, string(userScope.Role))
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to fetch notifications"})
	}

	if notifications == nil {
		notifications = []models.Notification{} // Prevent null in JSON
	}

	return c.JSON(notifications)
}

// MarkRead handles PUT /api/v1/notifications/:id/read
func (h *NotificationHandler) MarkRead(c *fiber.Ctx) error {
	notificationID := c.Params("id")
	if notificationID == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Missing notification ID"})
	}

	userScope := c.Locals("user_scope").(*middleware.UserScope)
	if userScope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Unauthorized"})
	}

	if err := h.db.MarkNotificationRead(notificationID, userScope.UserID); err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to mark notification as read"})
	}

	return c.SendStatus(fiber.StatusNoContent)
}
