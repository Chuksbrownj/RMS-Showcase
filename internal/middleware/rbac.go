package middleware

import (
	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/models"
)

func RequireRole(roles ...models.Role) fiber.Handler {
	return func(c *fiber.Ctx) error {
		raw := c.Locals("user_role")
		if raw == nil {
			return fiber.NewError(fiber.StatusUnauthorized, "unauthorized")
		}

		role := models.Role(raw.(string))
		
		// Superadmin can do everything.
		if role == models.RoleSuperadmin {
			return c.Next()
		}
		
		for _, r := range roles {
			if role == r {
				return c.Next()
			}
		}

		return fiber.NewError(fiber.StatusForbidden)
	}
}
