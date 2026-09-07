package middleware

import (
	"strings"

	"github.com/gofiber/fiber/v2"
	"github.com/golang-jwt/jwt/v5"
	"github.com/officialmsc/rms/internal/auth"
	"github.com/officialmsc/rms/internal/models"
)

// UserScope represents a user's effective access scope.
// It determines WHAT data the user can see and WHERE they can operate.
type UserScope struct {
	// Role is the user's role (ADMIN, MANAGER, WAITER, etc.)
	Role models.Role

	// WorkspaceScope is the workspace the user is assigned to.
	// Empty string = global (can access all workspaces).
	// For Kitchen Staff, this is empty but they have fulfillment-only access.
	WorkspaceScope string

	// IsGlobal indicates the user can access all workspaces.
	IsGlobal bool

	// IsKitchen indicates the user is Kitchen Staff with fulfillment-only access.
	// Kitchen Staff can see Exclusive items from both workspaces but NOT
	// financial transactions, staff management, or settings.
	IsKitchen bool
}

// CanAccessWorkspace returns true if the user can access the given workspace.
func (s *UserScope) CanAccessWorkspace(workspaceID string) bool {
	if s.IsGlobal {
		return true
	}
	if s.IsKitchen {
		// Kitchen staff can access both workspaces for fulfillment
		return true
	}
	// Workspace-specific roles can only access their assigned workspace
	return s.WorkspaceScope == workspaceID
}

// CanAccessFinancials returns true if the user can access financial data
// (transactions, revenue reports, etc.).
func (s *UserScope) CanAccessFinancials() bool {
	return s.IsGlobal
}

// CanManageStaff returns true if the user can manage staff.
func (s *UserScope) CanManageStaff() bool {
	return s.IsGlobal
}

// CanManageSettings returns true if the user can manage settings.
func (s *UserScope) CanManageSettings() bool {
	return s.IsGlobal
}

// CanManageInventory returns true if the user can manage inventory.
func (s *UserScope) CanManageInventory() bool {
	return s.IsGlobal || s.Role == models.RoleManager
}

// CanViewOrders returns true if the user can view orders.
func (s *UserScope) CanViewOrders() bool {
	// All authenticated users can view orders within their scope
	return true
}

// ScopeKey is the Fiber context key for the UserScope.
const ScopeKey = "user_scope"

// ScopeGuard extracts the user's scope from JWT claims and stores it
// in the Fiber context. This middleware MUST run AFTER Auth.
//
// The scope is derived from:
//   - The user's role (from JWT claims)
//   - The user's workspace_id (from JWT claims)
//   - The role's permission set (from models.RolePermissions)
//
// The scope is NOT derived from client-supplied parameters.
func ScopeGuard() fiber.Handler {
	return func(c *fiber.Ctx) error {
		scope := &UserScope{}

		// Extract role from context (set by Auth middleware)
		roleRaw := c.Locals("user_role")
		if roleRaw != nil {
			scope.Role = models.Role(roleRaw.(string))
		}

		// Extract workspace_id from context (set by Auth middleware)
		wsIDRaw := c.Locals("workspace_id")
		if wsIDRaw != nil {
			scope.WorkspaceScope = wsIDRaw.(string)
		}

		// Determine scope type based on role
		switch scope.Role {
		case models.RoleAdmin, models.RoleManager:
			// Global roles: can access all workspaces
			scope.IsGlobal = true
			scope.WorkspaceScope = "" // Empty = global

		case models.RoleKitchenStaff:
			// Kitchen staff: fulfillment-only access to both workspaces
			scope.IsKitchen = true
			scope.WorkspaceScope = "" // Empty but IsKitchen = true

		case models.RoleRestaurantStaff:
			// Restaurant staff: scoped to Restaurant workspace
			if scope.WorkspaceScope == "" {
				scope.WorkspaceScope = string(models.WorkspaceRestaurant)
			}

		case models.RoleBarGrillStaff:
			// Bar & Grill staff: scoped to Bar & Grill workspace
			if scope.WorkspaceScope == "" {
				scope.WorkspaceScope = string(models.WorkspaceBarGrill)
			}

		case models.RoleWaiter, models.RoleChefBartender:
			// Legacy roles: check JWT workspace_id, otherwise global
			// These are backward-compatible roles
			if scope.WorkspaceScope != "" {
				// Workspace-scoped legacy role
			} else {
				scope.IsGlobal = true
			}

		default:
			// Unknown role: deny access
			return fiber.NewError(fiber.StatusForbidden, "unknown role")
		}

		// Store scope in context
		c.Locals(ScopeKey, scope)

		return c.Next()
	}
}

// GetScope extracts the UserScope from Fiber context.
// Returns nil if not set (should not happen after ScopeGuard).
func GetScope(c *fiber.Ctx) *UserScope {
	if scope := c.Locals(ScopeKey); scope != nil {
		return scope.(*UserScope)
	}
	return nil
}

// GetScopeWorkspaceID returns the workspace_id for scoped queries.
// Returns empty string for global users (meaning: return all data).
func GetScopeWorkspaceID(c *fiber.Ctx) string {
	scope := GetScope(c)
	if scope == nil {
		return ""
	}
	if scope.IsGlobal {
		return "" // Empty = all workspaces
	}
	return scope.WorkspaceScope
}

// ValidateWorkspaceAccess checks if the current user can access the given workspace.
// Returns nil if access is allowed, or a Fiber error if denied.
func ValidateWorkspaceAccess(c *fiber.Ctx, targetWorkspace string) error {
	scope := GetScope(c)
	if scope == nil {
		return fiber.NewError(fiber.StatusUnauthorized, "no scope context")
	}

	if targetWorkspace == "" {
		return nil // No workspace specified = ok
	}

	if !scope.CanAccessWorkspace(targetWorkspace) {
		return fiber.NewError(fiber.StatusForbidden, "access denied to this workspace")
	}

	return nil
}

// ScopeGuardFromJWT is an alternative that extracts scope directly from JWT
// claims without relying on the Auth middleware's context. This is useful
// for endpoints that need scope but don't go through the standard Auth flow.
func ScopeGuardFromJWT() fiber.Handler {
	return func(c *fiber.Ctx) error {
		authHeader := c.Get("Authorization")
		if authHeader == "" || !strings.HasPrefix(authHeader, "Bearer ") {
			return c.Next()
		}

		tokenString := strings.TrimPrefix(authHeader, "Bearer ")

		token, err := jwt.Parse(tokenString, func(t *jwt.Token) (interface{}, error) {
			if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
				return nil, jwt.ErrSignatureInvalid
			}
			return auth.GetJWTSecret(), nil
		})

		if err != nil || !token.Valid {
			return c.Next()
		}

		claims, ok := token.Claims.(jwt.MapClaims)
		if !ok || !token.Valid {
			return c.Next()
		}

		scope := &UserScope{}

		// Extract role
		if role, ok := claims["role"].(string); ok {
			roleStr := strings.ToUpper(strings.TrimSpace(role))
			switch roleStr {
			case "ADMIN", "ADMINISTRATOR", "SUPERADMIN":
				scope.Role = models.RoleAdmin
				scope.IsGlobal = true
			case "MANAGER":
				scope.Role = models.RoleManager
				scope.IsGlobal = true
			case "RESTAURANT_STAFF":
				scope.Role = models.RoleRestaurantStaff
			case "BAR_GRILL_STAFF":
				scope.Role = models.RoleBarGrillStaff
			case "KITCHEN_STAFF":
				scope.Role = models.RoleKitchenStaff
				scope.IsKitchen = true
			case "WAITER":
				scope.Role = models.RoleWaiter
				scope.IsGlobal = true // Legacy: default to global
			case "CHEF", "BARTENDER", "CHEF_BARTENDER":
				scope.Role = models.RoleChefBartender
				scope.IsGlobal = true // Legacy: default to global
			default:
				scope.Role = models.Role(role)
			}
		}

		// Extract workspace_id
		if wsID, ok := claims["workspace_id"].(string); ok && wsID != "" {
			scope.WorkspaceScope = wsID
		}

		// For workspace-specific roles, ensure workspace is set
		if scope.Role == models.RoleRestaurantStaff && scope.WorkspaceScope == "" {
			scope.WorkspaceScope = string(models.WorkspaceRestaurant)
		}
		if scope.Role == models.RoleBarGrillStaff && scope.WorkspaceScope == "" {
			scope.WorkspaceScope = string(models.WorkspaceBarGrill)
		}

		c.Locals(ScopeKey, scope)
		return c.Next()
	}
}
