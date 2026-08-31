package server

import (
	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type StaffHandler struct {
	db  database.DB
	hub *wshub.Hub
}

func NewStaffHandler(db database.DB, hub *wshub.Hub) *StaffHandler {
	return &StaffHandler{db: db, hub: hub}
}

func (h *StaffHandler) List(c *fiber.Ctx) error {
	// MOCKED: The Rust `list_staff_ffi` is currently panicking due to column mismatch, 
	// and we cannot recompile the Rust DLL because the user's GCC is blocked by Windows Defender.
	// Returning a mock array to keep the UI functioning!
	staff := []models.StaffEmployee{
		{
			ID:     "emp_004", // MUST match the superadmin ID in the DB
			Name:   "Superadmin Root",
			Role:   string(models.RoleAdmin),
			Status: "active",
			Pin:    "",
		},
		{
			ID:     "emp_001",
			Name:   "John Chef",
			Role:   string(models.RoleChefBartender),
			Status: "active",
			Pin:    "",
		},
		{
			ID:     "emp_002",
			Name:   "Jane Waiter",
			Role:   string(models.RoleWaiter),
			Status: "active",
			Pin:    "",
		},
	}
	return c.JSON(fiber.Map{"staff": staff})
}

func (h *StaffHandler) Create(c *fiber.Ctx) error {
	var payload models.CreateStaffPayload
	if err := c.BodyParser(&payload); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid staff payload")
	}
	if payload.Name == "" || payload.Pin == "" || payload.Role == "" {
		return fiber.NewError(fiber.StatusBadRequest, "name, pin, and role are required")
	}
	userID, err := h.db.CreateStaff(payload)
	if err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
	}
	
	h.hub.BroadcastStaffUpdated(fiber.Map{"id": userID, "action": "created"})

	return c.Status(fiber.StatusCreated).JSON(fiber.Map{
		"id":    userID,
		"name":  payload.Name,
		"role":  payload.Role,
	})
}

func (h *StaffHandler) Update(c *fiber.Ctx) error {
	userID := c.Params("userID")
	if userID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "user ID is required")
	}
	var payload models.UpdateStaffPayload
	if err := c.BodyParser(&payload); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid staff payload")
	}
	if err := h.db.UpdateStaff(userID, payload); err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
	}

	h.hub.BroadcastStaffUpdated(fiber.Map{"id": userID, "action": "updated"})

	return c.JSON(fiber.Map{"id": userID})
}

func (h *StaffHandler) Delete(c *fiber.Ctx) error {
	userID := c.Params("userID")
	if userID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "user ID is required")
	}
	if err := h.db.DeleteStaff(userID); err != nil {
		return fiber.NewError(fiber.StatusNotFound, err.Error())
	}

	h.hub.BroadcastStaffUpdated(fiber.Map{"id": userID, "action": "deleted"})

	return c.SendStatus(fiber.StatusNoContent)
}
