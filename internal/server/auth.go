package server

import (
	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
)

type AuthHandler struct {
	db database.DB
}

func NewAuthHandler(db database.DB) *AuthHandler {
	return &AuthHandler{db: db}
}

type loginRequest struct {
	Username string `json:"username"`
	Pin      string `json:"pin"`
}

func (h *AuthHandler) Login(c *fiber.Ctx) error {
	var req loginRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request payload"})
	}

	if req.Username == "" || req.Pin == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Username and pin are required"})
	}

	token, err := h.db.AuthenticateByPin(req.Username, req.Pin)
	if err != nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Invalid credentials"})
	}

	return c.JSON(fiber.Map{
		"token": token,
	})
}
