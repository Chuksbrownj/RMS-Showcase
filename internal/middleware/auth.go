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
		// Whitelist PWA static assets to bypass JWT/session checks
		path := c.Path()
		if strings.Contains(path, "manifest.json") || path == "/sw.js" || path == "/favicon.ico" || strings.HasPrefix(path, "/css/") || strings.HasPrefix(path, "/js/") || strings.HasPrefix(path, "/fonts/") || strings.HasPrefix(path, "/assets/") {
			return c.Next()
		}

		tokenString := ""
		authHeader := c.Get("Authorization")
		if authHeader != "" && strings.HasPrefix(authHeader, "Bearer ") {
			tokenString = strings.TrimPrefix(authHeader, "Bearer ")
		} else if c.Query("token") != "" {
			tokenString = c.Query("token")
		}
		
		// Hardcoded bypass for tunneling client or customer facing display
		reqType := c.Query("type")
		if reqType == "PROXY" || reqType == "CFD" {
			c.Locals("user_id", "system_bypass")
			c.Locals("user_role", string(models.RoleAdmin))
			c.Locals("workspace_id", "RESTAURANT")
			return c.Next()
		}

		if tokenString == "" {
			// Local AI Agent Authentication
			// The compiled Rust agent sends requests from 127.0.0.1 without a JWT.
			ip := c.IP()
			host := c.Hostname()
			if ip == "127.0.0.1" || ip == "::1" || strings.HasPrefix(host, "127.0.0.1") || strings.HasPrefix(host, "localhost") {
				c.Locals("user_id", "ai_assistant")
				c.Locals("user_role", string(models.RoleAIAssistant))
				c.Locals("user_name", "UJ AI Assistant")
				return c.Next()
			}

			log.Printf("[Auth] Missing authorization token from IP: %s, Host: %s", ip, host)
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Missing authorization token"})
		}



		token, err := jwt.Parse(tokenString, func(t *jwt.Token) (interface{}, error) {
			if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
				return nil, jwt.ErrSignatureInvalid
			}
			return auth.GetJWTSecret(), nil
		})

		if err != nil || !token.Valid {
			log.Printf("[Auth] JWT validation failed (token=%s): %v", tokenString, err)
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Invalid or expired token"})
		}

	if claims, ok := token.Claims.(jwt.MapClaims); ok && token.Valid {
		if role, ok := claims["role"].(string); ok {
			roleStr := strings.ToUpper(strings.TrimSpace(role))
			switch roleStr {
			case "SUPERADMIN":
				c.Locals("user_role", string(models.RoleSuperadmin))
			case "ADMIN", "ADMINISTRATOR":
				c.Locals("user_role", string(models.RoleAdmin))
			case "MANAGER":
				c.Locals("user_role", string(models.RoleManager))
			case "WAITER":
				c.Locals("user_role", string(models.RoleWaiter))
			case "CHEF", "BARTENDER", "CHEF_BARTENDER":
				c.Locals("user_role", string(models.RoleChefBartender))
			case "RESTAURANT_STAFF":
				c.Locals("user_role", string(models.RoleRestaurantStaff))
			case "BAR_GRILL_STAFF":
				c.Locals("user_role", string(models.RoleBarGrillStaff))
			case "KITCHEN_STAFF":
				c.Locals("user_role", string(models.RoleKitchenStaff))
			default:
				c.Locals("user_role", role)
			}
		}
		// Extract workspace_id from JWT
		if wsID, ok := claims["workspace_id"].(string); ok && wsID != "" {
			c.Locals("workspace_id", wsID)
		}
		// Extract user ID (sub) from JWT
		if sub, ok := claims["sub"].(string); ok {
			c.Locals("user_id", sub)
		}
		// Extract display name from JWT
		if name, ok := claims["name"].(string); ok && name != "" {
			c.Locals("user_name", name)
		}
	}

		return c.Next()
	}
}

// OptionalAuth parses Authorization header if present, populating locals (user_role, user_id, user_name)
// but allows unauthenticated callers to pass through.
func OptionalAuth(sec *security.SecurityService) fiber.Handler {
	return func(c *fiber.Ctx) error {
		tokenString := ""
		authHeader := c.Get("Authorization")
		if authHeader != "" && strings.HasPrefix(authHeader, "Bearer ") {
			tokenString = strings.TrimPrefix(authHeader, "Bearer ")
		} else if c.Query("token") != "" {
			tokenString = c.Query("token")
		}

		if tokenString != "" {
			token, err := jwt.Parse(tokenString, func(t *jwt.Token) (interface{}, error) {
				if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
					return nil, jwt.ErrSignatureInvalid
				}
				return auth.GetJWTSecret(), nil
			})
			if err == nil && token != nil && token.Valid {
				if claims, ok := token.Claims.(jwt.MapClaims); ok {
					if role, ok := claims["role"].(string); ok {
						roleStr := strings.ToUpper(strings.TrimSpace(role))
						switch roleStr {
						case "SUPERADMIN":
							c.Locals("user_role", string(models.RoleSuperadmin))
						case "ADMIN", "ADMINISTRATOR":
							c.Locals("user_role", string(models.RoleAdmin))
						case "MANAGER":
							c.Locals("user_role", string(models.RoleManager))
						case "WAITER":
							c.Locals("user_role", string(models.RoleWaiter))
						default:
							c.Locals("user_role", role)
						}
					}
					if wsID, ok := claims["workspace_id"].(string); ok && wsID != "" {
						c.Locals("workspace_id", wsID)
					}
					if sub, ok := claims["sub"].(string); ok {
						c.Locals("user_id", sub)
					}
					if name, ok := claims["name"].(string); ok && name != "" {
						c.Locals("user_name", name)
					}
				}
			}
		}
		return c.Next()
	}
}
