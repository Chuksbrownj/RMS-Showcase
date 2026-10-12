package middleware

import (
	"strings"

	"github.com/gofiber/fiber/v2"
	"github.com/golang-jwt/jwt/v5"
	"github.com/officialmsc/rms/internal/auth"
	"github.com/officialmsc/rms/internal/models"
)

// WorkspaceContext extracts workspace_id from the JWT claims and stores
// it in the Fiber context. For global roles (Super Admin, Manager), the
// workspace_id may be empty, meaning they can access all workspaces.
//
// This middleware MUST run AFTER the Auth middleware.
func WorkspaceContext() fiber.Handler {
	return func(c *fiber.Ctx) error {
		// Extract workspace_id from JWT claims
		authHeader := c.Get("Authorization")
		if authHeader == "" || !strings.HasPrefix(authHeader, "Bearer ") {
			return c.Next() // No auth — let downstream middleware handle
		}

		tokenString := strings.TrimPrefix(authHeader, "Bearer ")

		token, err := jwt.Parse(tokenString, func(t *jwt.Token) (interface{}, error) {
			if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
				return nil, jwt.ErrSignatureInvalid
			}
			return auth.GetJWTSecret(), nil
		})

		if err != nil || !token.Valid {
			return c.Next() // Invalid token — let downstream middleware handle
		}

		if claims, ok := token.Claims.(jwt.MapClaims); ok && token.Valid {
			// Extract workspace_id from JWT
			if wsID, ok := claims["workspace_id"].(string); ok && wsID != "" {
				c.Locals("workspace_id", wsID)
			}

			// Extract user_id for downstream use
			if sub, ok := claims["sub"].(string); ok {
				c.Locals("user_id", sub)
			}
		}

		return c.Next()
	}
}

// RequireWorkspace ensures the request has a valid workspace context.
// For global roles (Super Admin, Manager), this middleware allows access
// to all workspaces. For workspace-specific roles, it validates that the
// requested workspace matches the user's assigned workspace.
//
// Usage: api.Use(middleware.RequireWorkspace())
func RequireWorkspace() fiber.Handler {
	return func(c *fiber.Ctx) error {
		role := c.Locals("user_role")
		if role == nil {
			return fiber.NewError(fiber.StatusUnauthorized, "unauthorized")
		}

		userRole := models.Role(role.(string))

		// Global roles (Super Admin, Admin) can access any workspace
		if userRole == models.RoleAdmin || userRole == models.RoleSuperadmin {
			return c.Next()
		}

		// Workspace-specific roles must have a workspace_id in JWT
		wsID := c.Locals("workspace_id")
		if wsID == nil || wsID.(string) == "" {
			// Legacy roles without workspace assignment — allow for backward compatibility
			return c.Next()
		}

		workspaceID := models.WorkspaceID(wsID.(string))

		// Validate workspace exists
		if !models.IsValidWorkspace(workspaceID) {
			return fiber.NewError(fiber.StatusBadRequest, "invalid workspace")
		}

		// Check if role has access to this workspace
		perms, ok := models.RolePermissions[userRole]
		if !ok {
			return fiber.NewError(fiber.StatusForbidden, "unknown role")
		}

		for _, allowed := range perms.WorkspaceAccess {
			if allowed == workspaceID {
				return c.Next()
			}
		}

		return fiber.NewError(fiber.StatusForbidden, "access denied to this workspace")
	}
}

// GetWorkspaceID extracts the workspace_id from Fiber context.
// Returns empty string if not set (global access).
func GetWorkspaceID(c *fiber.Ctx) string {
	if wsID := c.Locals("workspace_id"); wsID != nil {
		return wsID.(string)
	}
	return ""
}
