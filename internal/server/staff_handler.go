package server

import (
	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

type StaffHandler struct {
	db database.DB
}

func NewStaffHandler(db database.DB) *StaffHandler {
	return &StaffHandler{db: db}
}

func (h *StaffHandler) List(c *fiber.Ctx) error {
	staff, err := h.db.ListStaff()
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "staff could not be loaded")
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
	return c.SendStatus(fiber.StatusNoContent)
}
