package server

import (
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/golang-jwt/jwt/v5"
	"github.com/officialmsc/rms/internal/auth"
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

	// AuthenticateByPin returns either:
	//   pure-Go path:  "id:ROLE"   (e.g. "emp_004:SUPERADMIN")
	//   Rust path:     a pre-signed JWT string
	result, err := h.db.AuthenticateByPin(req.Username, req.Pin)
	if err != nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Invalid credentials"})
	}

	var tokenString string

	// Detect pure-Go path result ("id:ROLE" has no dots — JWTs have 2 dots)
	if !strings.Contains(result, ".") {
		parts := strings.SplitN(result, ":", 2)
		if len(parts) != 2 {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Internal auth error"})
		}
		userID, role := parts[0], parts[1]

		claims := jwt.MapClaims{
			"sub":  userID,
			"name": req.Username,
			"role": role,
			"exp":  time.Now().Add(12 * time.Hour).Unix(),
		}
		token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
		signed, err := token.SignedString(auth.GetJWTSecret())
		if err != nil {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to issue token"})
		}
		tokenString = signed
	} else {
		// Rust path — already a valid JWT, pass through
		tokenString = result
	}

	return c.JSON(fiber.Map{"token": tokenString})
}

type mockScanRequest struct {
	FingerprintID int `json:"fingerprintId"`
}

func (h *AuthHandler) MockFingerprintScan(c *fiber.Ctx) error {
	var req mockScanRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request payload"})
	}

	result, err := h.db.AuthenticateByFingerprint(req.FingerprintID)
	if err != nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Fingerprint not recognized"})
	}

	parts := strings.SplitN(result, ":", 2)
	if len(parts) != 2 {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Internal auth error"})
	}
	userID, role := parts[0], parts[1]

	claims := jwt.MapClaims{
		"sub":  userID,
		"name": "Biometric User", // In a real system, you'd fetch the name
		"role": role,
		"exp":  time.Now().Add(12 * time.Hour).Unix(),
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString(auth.GetJWTSecret())
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to issue token"})
	}

	return c.JSON(fiber.Map{"token": signed})
}

