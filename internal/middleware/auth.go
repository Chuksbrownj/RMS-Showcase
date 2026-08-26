package middleware

import (
	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/security"
)

func Auth(sec *security.SecurityService) fiber.Handler {
	return func(c *fiber.Ctx) error {
		role, err := sec.ValidateAndExtractRole(c.Get("Authorization"))
		if err != nil {
			return fiber.NewError(fiber.StatusUnauthorized, "unauthorized")
		}
		c.Locals("user_role", role)
		return c.Next()
	}
}
