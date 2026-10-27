package middleware

import (
	"log"
	"strings"

	"github.com/gofiber/fiber/v2"
	"github.com/golang-jwt/jwt/v5"
	"github.com/officialmsc/rms/internal/auth"
	"github.com/officialmsc/rms/internal/models"
)

// UserScope represents a user's effective access scope.
// It determines WHAT data the user can see and WHERE they can operate.
type UserScope struct {
	// UserID is the operator's ID from the JWT sub claim.
	UserID string

	// UserName is the operator's display name from the JWT name claim.
	UserName string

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
	// Superadmin and Admin have root access across all workspaces
	if s.Role == models.RoleSuperadmin || s.Role == models.RoleAdmin {
		return true
	}

	if s.Role == models.RoleAIAssistant {
		// ScopeGuard sets IsGlobal=true for the AI assistant — honour it so
		// that get_order_status calls succeed regardless of which workspace the
		// order belongs to. Without this the AI gets a 403 when looking up an
		// order and tells the customer it cannot find it, even though the order
		// was placed successfully moments before.
		if s.IsGlobal {
			return true
		}
		perms, ok := models.RolePermissions[s.Role]
		if ok {
			for _, allowed := range perms.WorkspaceAccess {
				if string(allowed) == workspaceID {
					return true
				}
			}
		}
		return false
	}
	if s.Role == models.RoleManager {
		if s.WorkspaceScope != "" && s.WorkspaceScope != "GLOBAL" {
			return s.WorkspaceScope == workspaceID
		}
		if s.WorkspaceScope == "GLOBAL" || s.IsGlobal {
			return true
		}
		return false
	}
	if s.IsGlobal {
		return true
	}
	if s.IsKitchen {
		// Kitchen staff can access both workspaces for fulfillment
		return true
	}
	// Direct match with assigned workspace scope
	if s.WorkspaceScope == workspaceID {
		return true
	}

	// Check role permissions: if the role is allowed to access this workspace
	perms, ok := models.RolePermissions[s.Role]
	if ok {
		for _, allowed := range perms.WorkspaceAccess {
			if string(allowed) == workspaceID {
				return true
			}
		}
	}

	return false
}

// CanAccessFinancials returns true if the user can access financial data
// (transactions, revenue reports, etc.) within their scope.
// Kitchen staff and line staff (RESTAURANT_STAFF, BAR_GRILL_STAFF) are excluded.
// Global users see all workspaces; workspace-scoped Managers/Admins see only their workspace.
func (s *UserScope) CanAccessFinancials() bool {
	if s.IsKitchen {
		return false
	}
	if s.Role == models.RoleSuperadmin || s.Role == models.RoleAdmin {
		return true
	}
	if s.IsGlobal {
		return true
	}
	// Workspace-scoped management roles (Admin/Manager with a workspace set) can
	// access financials within their workspace scope.
	return s.WorkspaceScope != "" &&
		(s.Role == models.RoleAdmin || s.Role == models.RoleSuperadmin || s.Role == models.RoleManager)
}

// CanManageStaff returns true if the user can manage staff within their scope.
// Kitchen staff and line staff are excluded — only management roles can manage staff.
func (s *UserScope) CanManageStaff() bool {
	if s.IsKitchen {
		return false
	}
	if s.Role == models.RoleSuperadmin || s.Role == models.RoleAdmin {
		return true
	}
	if s.IsGlobal {
		return true
	}
	return s.WorkspaceScope != "" &&
		(s.Role == models.RoleAdmin || s.Role == models.RoleSuperadmin || s.Role == models.RoleManager)
}

// CanManageSettings returns true if the user can manage settings within their scope.
// Kitchen staff and line staff are excluded — only management roles can manage settings.
func (s *UserScope) CanManageSettings() bool {
	if s.IsKitchen {
		return false
	}
	if s.Role == models.RoleSuperadmin || s.Role == models.RoleAdmin {
		return true
	}
	if s.IsGlobal {
		return true
	}
	return s.WorkspaceScope != "" &&
		(s.Role == models.RoleAdmin || s.Role == models.RoleSuperadmin || s.Role == models.RoleManager)
}

// CanManageInventory returns true if the user can manage inventory.
func (s *UserScope) CanManageInventory() bool {
	if s.Role == models.RoleSuperadmin || s.Role == models.RoleAdmin {
		return true
	}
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

		// Extract user_id from context (set by Auth middleware) so downstream
		// audit trails (manager overrides, etc.) record the real operator.
		if uidRaw := c.Locals("user_id"); uidRaw != nil {
			scope.UserID = uidRaw.(string)
		}
		// Extract display name from JWT for human-readable audit attribution
		if nameRaw := c.Locals("user_name"); nameRaw != nil {
			scope.UserName = nameRaw.(string)
		}

		// Determine scope type based on role
		switch scope.Role {
		case models.RoleSuperadmin, models.RoleAdmin:
			log.Printf("[SCOPE CHECK] Role: %s, Workspace: %s (from JWT)", scope.Role, scope.WorkspaceScope)
			
			// Global roles: can access all workspaces
			// BUT if workspace_id is explicitly requested via header (e.g. frontend workspace switch),
			// respect it and scope the user to that workspace for strict isolation
			reqWsID := c.Get("X-Workspace-ID")
			if reqWsID != "" && models.IsValidWorkspace(models.WorkspaceID(reqWsID)) {
				scope.IsGlobal = false
				scope.WorkspaceScope = reqWsID
				log.Printf("[SCOPE CHECK] Super Admin dynamically SCOPED to requested workspace via header: %s", scope.WorkspaceScope)
			} else if scope.WorkspaceScope != "" {
				// Workspace explicitly set in JWT - scope to that workspace for strict isolation
				scope.IsGlobal = false
				log.Printf("[SCOPE CHECK] Super Admin SCOPED to workspace: %s", scope.WorkspaceScope)
				// Validate the workspace_id
				if !models.IsValidWorkspace(models.WorkspaceID(scope.WorkspaceScope)) {
					return fiber.NewError(fiber.StatusForbidden, "invalid workspace_id in token")
				}
			} else {
				// No workspace_id in JWT - full global access
				scope.IsGlobal = true
				scope.WorkspaceScope = "" // Empty = global
				log.Printf("[SCOPE CHECK] Super Admin GLOBAL access (no workspace in JWT)")
			}

		case models.RoleManager:
			log.Printf("[SCOPE CHECK] Manager Role: %s, Workspace: %s (from JWT)", scope.Role, scope.WorkspaceScope)
			// Manager role is strictly scoped to their assigned workspace.
			// A manager assigned to a specific workspace (e.g., "Restaurant") must only see
			// and access data for that workspace.
			if scope.WorkspaceScope != "" && scope.WorkspaceScope != "GLOBAL" {
				scope.IsGlobal = false
				// If a header was passed requesting another workspace, strictly reject it
				reqWsID := c.Get("X-Workspace-ID")
				if reqWsID != "" && reqWsID != scope.WorkspaceScope {
					log.Printf("[SCOPE CHECK] Manager attempted access to unauthorized workspace %s (assigned: %s)", reqWsID, scope.WorkspaceScope)
					return fiber.NewError(fiber.StatusForbidden, "access denied: manager is strictly scoped to workspace "+scope.WorkspaceScope)
				}
			} else if scope.WorkspaceScope == "GLOBAL" {
				reqWsID := c.Get("X-Workspace-ID")
				if reqWsID != "" && models.IsValidWorkspace(models.WorkspaceID(reqWsID)) {
					scope.IsGlobal = false
					scope.WorkspaceScope = reqWsID
				} else {
					scope.IsGlobal = true
					scope.WorkspaceScope = ""
				}
			} else {
				scope.IsGlobal = false
			}

		case models.RoleKitchenStaff:
			// Kitchen staff: fulfillment-only access to both workspaces
			scope.IsKitchen = true
			scope.WorkspaceScope = "" // Empty but IsKitchen = true

		case models.RoleAIAssistant:
			// AI Assistant acts across all permitted workspaces
			scope.IsGlobal = true
			scope.WorkspaceScope = ""
			log.Printf("[SCOPE CHECK] AI Assistant GLOBAL access")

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
			log.Printf("[SCOPE CHECK] Legacy Role: %s, Workspace: %s (from JWT)", scope.Role, scope.WorkspaceScope)
			// Legacy roles: check JWT workspace_id, otherwise global
			// These are backward-compatible roles
			if scope.WorkspaceScope != "" {
				// Workspace-scoped legacy role - scope to that workspace
				scope.IsGlobal = false
				log.Printf("[SCOPE CHECK] Legacy role SCOPED to workspace: %s", scope.WorkspaceScope)
			} else {
				scope.IsGlobal = true
				log.Printf("[SCOPE CHECK] Legacy role GLOBAL access (no workspace in JWT)")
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

		token, err := auth.ParseToken(tokenString)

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
				// Check if workspace_id is explicitly set in JWT
				if wsID, ok := claims["workspace_id"].(string); ok && wsID != "" {
					// Workspace explicitly set - scope to that workspace for strict isolation
					scope.IsGlobal = false
					scope.WorkspaceScope = wsID
				} else {
					// No workspace_id in JWT - full global access
					scope.IsGlobal = true
					scope.WorkspaceScope = ""
				}
			case "MANAGER":
				scope.Role = models.RoleManager
				// Check if workspace_id is explicitly set in JWT
				if wsID, ok := claims["workspace_id"].(string); ok && wsID != "" {
					// Workspace explicitly set - scope to that workspace for strict isolation
					scope.IsGlobal = false
					scope.WorkspaceScope = wsID
				} else {
					// No workspace_id in JWT - full global access
					scope.IsGlobal = true
					scope.WorkspaceScope = ""
				}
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

