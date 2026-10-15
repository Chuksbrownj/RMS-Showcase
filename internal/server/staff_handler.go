package server

import (
	"errors"
	"fmt"
	"log"
	"strings"
	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type StaffHandler struct {
	db  database.DB
	hub *wshub.Hub
}

func NewStaffHandler(db database.DB, hub *wshub.Hub) *StaffHandler {
	return &StaffHandler{db: db, hub: hub}
}

// validateStaffWorkspace ensures the workspace assignment is valid for the given role.
// - Global roles (ADMIN, MANAGER) can have empty workspace_id (global access)
// - KITCHEN_STAFF cannot have a workspace_id (they access both workspaces for fulfillment)
// - RESTAURANT_STAFF must have RESTAURANT workspace_id
// - BAR_GRILL_STAFF must have BAR_GRILL workspace_id
func validateStaffWorkspace(role string, workspaceID string) error {
	if role == "" {
		return nil // No role specified, skip validation
	}

	// Normalize role string
	roleNorm := strings.ToUpper(strings.TrimSpace(role))

	// Kitchen staff must NOT have a workspace assignment (they access both workspaces)
	if roleNorm == string(models.RoleKitchenStaff) {
		if workspaceID != "" {
			return errors.New("KITCHEN_STAFF cannot be assigned to a specific workspace — they have fulfillment access to both")
		}
		return nil
	}

	// Global roles can have empty workspace_id (global access)
	if roleNorm == string(models.RoleAdmin) || roleNorm == string(models.RoleManager) {
		// Empty workspace_id = global access, which is valid
		// Non-empty workspace_id is also acceptable for scoped views
		if workspaceID != "" && !models.IsValidWorkspace(models.WorkspaceID(workspaceID)) {
			return errors.New("invalid workspace ID")
		}
		return nil
	}

	// Workspace-specific roles must have the correct workspace assignment
	switch roleNorm {
	case string(models.RoleRestaurantStaff):
		if workspaceID != string(models.WorkspaceRestaurant) {
			return errors.New("RESTAURANT_STAFF must be assigned to the RESTAURANT workspace")
		}
	case string(models.RoleBarGrillStaff):
		if workspaceID != string(models.WorkspaceBarGrill) {
			return errors.New("BAR_GRILL_STAFF must be assigned to the BAR_GRILL workspace")
		}
	}

	return nil
}

func (h *StaffHandler) List(c *fiber.Ctx) error {
	// Extract scope from context
	scope := middleware.GetScope(c)
	if scope == nil {
		return fiber.NewError(fiber.StatusUnauthorized, "no scope context")
	}

	// Kitchen staff cannot access staff management data
	if scope.IsKitchen {
		return fiber.NewError(fiber.StatusForbidden, "kitchen staff cannot access staff management")
	}

	// Use scope-aware query
	staff, err := h.db.ListStaffScoped(scope.WorkspaceScope)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to list staff")
	}
	if staff == nil {
		staff = []models.StaffEmployee{}
	}

	// Non-admin/manager staff may only see their own record — prevents the
	// frontend from loading the full roster into memory for line-level users.
	callerID, _ := c.Locals("user_id").(string)
	
	// DEBUG
	log.Printf("[STAFF_HANDLER] List called! scope.Role=%s, callerID=%s", scope.Role, callerID)

	switch scope.Role {
	case models.RoleAdmin, models.RoleSuperadmin:
		// full roster with all profiles
	case models.RoleManager:
		// Managers see all regular staff members, but the superadmin profile must be
		// filtered out and completely invisible to anyone with a manager role.
		filtered := make([]models.StaffEmployee, 0, len(staff))
		for _, s := range staff {
			r := strings.ToUpper(strings.TrimSpace(s.Role))
			if r != string(models.RoleAdmin) && r != string(models.RoleSuperadmin) {
				filtered = append(filtered, s)
			}
		}
		staff = filtered
	default:
		if callerID != "" {
			for _, s := range staff {
				if s.ID == callerID {
					staff = []models.StaffEmployee{s}
					break
				}
			}
		}
	}

	// Redact plaintext PINs before the list leaves the API.
	// Superadmin / Admin see every PIN; for managers and other staff,
	// staff login PINs are completely hidden/omitted.
	redactStaffPins(staff, callerID, scope.Role)

	return c.JSON(fiber.Map{"staff": staff})
}

// redactStaffPins zeroes out plaintext PINs for staff the caller is not allowed
// to see. Superadmin / Admin may view PINs.
// When a manager views the staff list, staff login PINs must be completely hidden/omitted.
func redactStaffPins(staff []models.StaffEmployee, callerID string, callerRole models.Role) {
	if callerRole == models.RoleAdmin || callerRole == models.RoleSuperadmin {
		return
	}
	for i := range staff {
		if callerID != "" && staff[i].ID == callerID {
			continue
		}
		staff[i].Pin = ""
	}
}

// pinOwner returns the staff member who already uses this PIN, ignoring
// excludeID (the record being edited), deleted records and the AI service
// account (which shares the superadmin PIN by design and is never clocked in
// by a person).
//
// Uniqueness is enforced across the whole staff book on purpose: PINs are typed
// on a shared keypad to clock in, so the same PIN in Restaurant and Bar & Grill
// is just as much a collision as two waiters sharing one.
func pinOwner(staff []models.StaffEmployee, pin string, excludeID string) (models.StaffEmployee, bool) {
	pin = strings.TrimSpace(pin)
	if pin == "" {
		return models.StaffEmployee{}, false
	}
	for _, st := range staff {
		if st.ID == excludeID || strings.EqualFold(st.Status, "deleted") {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(st.Role), "AI_ASSISTANT") {
			continue
		}
		if strings.TrimSpace(st.Pin) == pin {
			return st, true
		}
	}
	return models.StaffEmployee{}, false
}

// passwordUnavailableError is the 409 returned when a PIN is already taken.
func passwordUnavailableError(owner models.StaffEmployee) error {
	name := strings.TrimSpace(owner.Name)
	if name == "" {
		name = "another staff member"
	}
	return fiber.NewError(fiber.StatusConflict, fmt.Sprintf(
		"Password unavailable: %s already uses this password. Each staff member needs their own so attendance and approvals can be traced to the right person — please choose a different one.",
		name,
	))
}

func (h *StaffHandler) Create(c *fiber.Ctx) error {
	var payload models.CreateStaffPayload
	if err := c.BodyParser(&payload); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid staff payload")
	}
	if payload.Name == "" || payload.Pin == "" || payload.Role == "" {
		return fiber.NewError(fiber.StatusBadRequest, "name, pin, and role are required")
	}

	// A PIN that belongs to another staff member is refused: with a shared PIN
	// anyone can clock in as a colleague, and the login screen cannot say who
	// actually checked in.
	staffList, err := h.db.ListStaff()
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to verify the password")
	}
	if owner, taken := pinOwner(staffList, payload.Pin, ""); taken {
		return passwordUnavailableError(owner)
	}

	// GAP-B3: Enforce workspace isolation on staff creation.
	// If the caller is scoped to a workspace (not global), their workspace scope
	// must match the target staff record's workspace assignment.
	// This prevents a scoped Manager from creating staff in the other workspace.
	scope := middleware.GetScope(c)
	if scope != nil && !scope.IsGlobal && !scope.IsKitchen && scope.WorkspaceScope != "" {
		// Scoped caller: workspace-specific roles must be assigned to the caller's workspace
		// unless the payload specifies KITCHEN_STAFF (which has no workspace).
		roleNorm := strings.ToUpper(strings.TrimSpace(payload.Role))
		if roleNorm != string(models.RoleKitchenStaff) {
			// Override workspace to the caller's scope — a scoped Manager can only
			// create staff within their own workspace.
			payload.WorkspaceID = scope.WorkspaceScope
		}
	}

	// Validate workspace assignment for the role
	if err := validateStaffWorkspace(payload.Role, payload.WorkspaceID); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, err.Error())
	}

	userID, err := h.db.CreateStaff(payload)
	if err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
	}

	h.hub.BroadcastStaffUpdated(fiber.Map{"id": userID, "action": "created"})

	if scope != nil {
		actor := scope.UserName
		if actor == "" {
			actor = "System"
		}
		go h.db.RecordAuditLog(scope.UserID, actor, scope.WorkspaceScope, "STAFF_CREATED", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"Staff: %s","target_user_id":"%s", "name":"%s", "role":"%s"}`, payload.Name, userID, payload.Name, payload.Role), "HIGH")
	}

	return c.Status(fiber.StatusCreated).JSON(fiber.Map{
		"id":           userID,
		"name":         payload.Name,
		"role":         payload.Role,
		"workspace_id": payload.WorkspaceID,
	})
}

func (h *StaffHandler) Update(c *fiber.Ctx) error {
	userID := c.Params("userID")
	if userID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "user ID is required")
	}
	var payload models.UpdateStaffPayload
	if err := c.BodyParser(&payload); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid staff payload")
	}

	// GAP-B3: Enforce workspace isolation on staff update.
	// Fetch the target staff member's workspace and reject the update if the
	// caller's scope does not cover that workspace.
	// SUPERADMIN/ADMIN and self-edits are always allowed regardless of scope.
	scope := middleware.GetScope(c)
	if scope != nil && !scope.IsGlobal {
		isPrivilegedRole := scope.Role == models.RoleSuperadmin || scope.Role == models.RoleAdmin
		isSelfEdit := scope.UserID == userID
		if !isPrivilegedRole && !isSelfEdit {
			targetWS, err := h.db.GetStaffWorkspaceID(userID)
			if err != nil {
				return fiber.NewError(fiber.StatusNotFound, "staff member not found")
			}
			// Kitchen staff have no workspace — only global users or Kitchen Staff
			// themselves can manage them. Scoped workspace managers cannot.
			if targetWS == "" && !scope.IsKitchen {
				// Target is a global/kitchen staff member — only global admins can edit
				return fiber.NewError(fiber.StatusForbidden, "access denied: cannot modify global or kitchen staff from a workspace scope")
			}
			if targetWS != "" && !scope.CanAccessWorkspace(targetWS) {
				return fiber.NewError(fiber.StatusForbidden, "access denied to this workspace")
			}
		}
	}

	// Validate workspace/role combination if either is being updated
	if (payload.WorkspaceID != nil && *payload.WorkspaceID != "") || payload.Role != "" {
		wsToValidate := ""
		if payload.WorkspaceID != nil {
			wsToValidate = *payload.WorkspaceID
		}
		if err := validateStaffWorkspace(payload.Role, wsToValidate); err != nil {
			return fiber.NewError(fiber.StatusBadRequest, err.Error())
		}
	}

	// Changing a PIN to one that already belongs to a colleague is refused.
	// excludeID is the staff being edited, so keeping their own PIN is allowed.
	if payload.Pin != "" {
		staffList, err := h.db.ListStaff()
		if err != nil {
			return fiber.NewError(fiber.StatusInternalServerError, "failed to verify the password")
		}
		if owner, taken := pinOwner(staffList, payload.Pin, userID); taken {
			return passwordUnavailableError(owner)
		}
	}

	if err := h.db.UpdateStaff(userID, payload); err != nil {
		return fiber.NewError(fiber.StatusUnprocessableEntity, err.Error())
	}

	h.hub.BroadcastStaffUpdated(fiber.Map{"id": userID, "action": "updated"})

	if scope != nil {
		actor := scope.UserName
		if actor == "" {
			actor = "System"
		}
		go h.db.RecordAuditLog(scope.UserID, actor, scope.WorkspaceScope, "STAFF_UPDATED", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"Staff: %s","target_user_id":"%s", "new_role":"%s"}`, userID, userID, payload.Role), "HIGH")
	}

	wsID := ""
	if payload.WorkspaceID != nil {
		wsID = *payload.WorkspaceID
	}
	return c.JSON(fiber.Map{"id": userID, "workspace_id": wsID})
}

func (h *StaffHandler) Delete(c *fiber.Ctx) error {
	userID := c.Params("userID")
	if userID == "" {
		return fiber.NewError(fiber.StatusBadRequest, "user ID is required")
	}

	// GAP-B3: Enforce workspace isolation on staff deletion.
	// Fetch the target staff member's workspace and reject if the caller's
	// scope does not cover that workspace.
	// SUPERADMIN/ADMIN are always allowed regardless of scope.
	scope := middleware.GetScope(c)
	if scope != nil && !scope.IsGlobal {
		isPrivilegedRole := scope.Role == models.RoleSuperadmin || scope.Role == models.RoleAdmin
		if !isPrivilegedRole {
			targetWS, err := h.db.GetStaffWorkspaceID(userID)
			if err != nil {
				return fiber.NewError(fiber.StatusNotFound, "staff member not found")
			}
			// Global/kitchen staff can only be deleted by global admins
			if targetWS == "" && !scope.IsKitchen {
				return fiber.NewError(fiber.StatusForbidden, "access denied: cannot delete global or kitchen staff from a workspace scope")
			}
			if targetWS != "" && !scope.CanAccessWorkspace(targetWS) {
				return fiber.NewError(fiber.StatusForbidden, "access denied to this workspace")
			}
		}
	}

	if err := h.db.DeleteStaff(userID); err != nil {
		return fiber.NewError(fiber.StatusNotFound, err.Error())
	}

	h.hub.BroadcastStaffUpdated(fiber.Map{"id": userID, "action": "deleted"})

	if scope != nil {
		actor := scope.UserName
		if actor == "" {
			actor = "System"
		}
		go h.db.RecordAuditLog(scope.UserID, actor, scope.WorkspaceScope, "STAFF_DELETED", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"Staff: %s","target_user_id":"%s"}`, userID, userID), "HIGH")
	}

	return c.SendStatus(fiber.StatusNoContent)
}
