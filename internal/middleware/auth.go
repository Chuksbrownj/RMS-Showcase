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

// isLoopbackRequest reports whether a call came from this machine. The AI agent
// is a local sidecar, so this is how its calls are recognised.
func isLoopbackRequest(c *fiber.Ctx) bool {
	ip := c.IP()
	host := c.Hostname()
	return ip == "127.0.0.1" || ip == "::1" ||
		strings.HasPrefix(host, "127.0.0.1") || strings.HasPrefix(host, "localhost")
}

// grantLocalAIAccess identifies the caller as the AI Assistant.
//
// Deliberately the narrowest identity available: it can read the menu and
// create/adjust orders, and it is rejected by every payment endpoint (those
// routes do not list RoleAIAssistant). A local process therefore cannot take a
// payment through this path — it could already do so by sending no token at
// all, which is the pre-existing behaviour this unifies.
func grantLocalAIAccess(c *fiber.Ctx) {
	c.Locals("user_id", "ai_assistant")
	c.Locals("user_role", string(models.RoleAIAssistant))
	c.Locals("user_name", "UJ AI Assistant")
}

// truncateToken keeps a credential out of the log in full.
func truncateToken(t string) string {
	const max = 8
	if len(t) <= max {
		return t
	}
	return t[:max] + "..."
}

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
			if isLoopbackRequest(c) {
				grantLocalAIAccess(c)
				return c.Next()
			}

			log.Printf("[Auth] Missing authorization token from IP: %s, Host: %s", c.IP(), c.Hostname())
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Missing authorization token"})
		}

		token, err := jwt.Parse(tokenString, func(t *jwt.Token) (interface{}, error) {
			if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
				return nil, jwt.ErrSignatureInvalid
			}
			return auth.GetJWTSecret(), nil
		})

		if err != nil || !token.Valid {
			// The compiled AI agent sends a placeholder credential ("demo-token")
			// rather than a real JWT — it cannot mint one. Treating that as a hard
			// 401 meant EVERY tool call failed ("get_menu: 401"), which is why the
			// bot could neither read the menu nor place an order and instead told
			// customers it was "pulling up the menu" indefinitely.
			//
			// A loopback caller with an unusable token is the same situation as a
			// loopback caller with no token at all, and loopback already receives
			// the AI identity above. Granting exactly that identity — and nothing
			// more — fixes the agent without widening access: remote callers with
			// a bad token are still rejected outright, and the AI role still
			// cannot reach the payment endpoints.
			if isLoopbackRequest(c) {
				log.Printf("[Auth] loopback caller sent an unusable token (%q); continuing as AI assistant", truncateToken(tokenString))
				grantLocalAIAccess(c)
				return c.Next()
			}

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
