package middleware

import (
	"log"
	"strings"

	"github.com/gofiber/fiber/v2"
	"github.com/golang-jwt/jwt/v5"
	"github.com/officialmsc/rms/internal/auth"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/security"
)

func Auth(sec *security.SecurityService) fiber.Handler {
	return func(c *fiber.Ctx) error {
		authHeader := c.Get("Authorization")
		if authHeader == "" || !strings.HasPrefix(authHeader, "Bearer ") {
			log.Printf("[Auth] Missing or malformed Authorization header")
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Missing or malformed authorization token"})
		}

		tokenString := strings.TrimPrefix(authHeader, "Bearer ")

		token, err := jwt.Parse(tokenString, func(t *jwt.Token) (interface{}, error) {
			if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
				return nil, jwt.ErrSignatureInvalid
			}
			return auth.GetJWTSecret(), nil
		})

		if err != nil || !token.Valid {
			log.Printf("[Auth] JWT validation failed: %v", err)
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Invalid or expired token"})
		}

		if claims, ok := token.Claims.(jwt.MapClaims); ok && token.Valid {
			if role, ok := claims["role"].(string); ok {
				roleStr := strings.ToUpper(strings.TrimSpace(role))
				switch roleStr {
				case "ADMIN", "ADMINISTRATOR", "SUPERADMIN":
					c.Locals("user_role", string(models.RoleAdmin))
				case "MANAGER":
					c.Locals("user_role", string(models.RoleManager))
				case "WAITER":
					c.Locals("user_role", string(models.RoleWaiter))
				case "CHEF", "BARTENDER", "CHEF_BARTENDER":
					c.Locals("user_role", string(models.RoleChefBartender))
				default:
					c.Locals("user_role", role)
				}
			}
		}

		return c.Next()
	}
}
