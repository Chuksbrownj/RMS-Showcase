package middleware

import (
	"strings"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

func RequireActiveShift(db database.DB) fiber.Handler {
	return func(c *fiber.Ctx) error {
		userID, ok := c.Locals("user_id").(string)
		if !ok || userID == "" {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Unauthorized"})
		}
		
		userRole, _ := c.Locals("user_role").(string)
		roleStr := strings.ToUpper(strings.TrimSpace(userRole))
		
		if roleStr == string(models.RoleAdmin) || roleStr == string(models.RoleSuperadmin) || roleStr == string(models.RoleAIAssistant) || userID == "system_bypass" {
			return c.Next()
		}

		active, err := db.GetActiveShift(userID)
		if err != nil || active == nil {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
				"error": "NOT_CLOCKED_IN",
				"message": "You have been logged out because your shift was closed.",
			})
		}
		return c.Next()
	}
}