package server

import (
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/golang-jwt/jwt/v5"
	"github.com/officialmsc/rms/internal/approval"
	"github.com/officialmsc/rms/internal/auth"
	"github.com/officialmsc/rms/internal/biometrics"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/websocket"
)

type AuthHandler struct {
	db         database.DB
	pinFailure *pinFailureGuard
	bioSvc     *biometrics.Service
	hub        *websocket.Hub
}

func (h *AuthHandler) GetDB() database.DB {
	return h.db
}

// pinFailureGuard blocks only REPEATED failed PIN verifications (brute-force),
type pinFailureGuard struct {
	mu     sync.Mutex
	max    int
	window time.Duration
	failed map[string][]time.Time
}

func newPinFailureGuard(max int, window time.Duration) *pinFailureGuard {
	return &pinFailureGuard{max: max, window: window, failed: make(map[string][]time.Time)}
}

func (g *pinFailureGuard) key(c *fiber.Ctx) string {
	scope := middleware.GetScope(c)
	if scope != nil && scope.UserID != "" {
		return scope.UserID
	}
	return c.IP()
}

// record counts one failed verification. It returns true when the number of
func (g *pinFailureGuard) record(c *fiber.Ctx) bool {
	key := g.key(c)
	now := time.Now()
	g.mu.Lock()
	defer g.mu.Unlock()
	fresh := make([]time.Time, 0, len(g.failed[key])+1)
	for _, t := range g.failed[key] {
		if now.Sub(t) <= g.window {
			fresh = append(fresh, t)
		}
	}
	fresh = append(fresh, now)
	g.failed[key] = fresh
	return len(fresh) > g.max
}

// clear forgets all recorded failures for the caller (called on success).
func (g *pinFailureGuard) clear(c *fiber.Ctx) {
	key := g.key(c)
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.failed, key)
}

func NewAuthHandler(db database.DB, bioSvc *biometrics.Service, hub *websocket.Hub) *AuthHandler {
	return &AuthHandler{
		db:         db,
		pinFailure: newPinFailureGuard(5, 5*time.Minute), // 5 fails per 5m
		bioSvc:     bioSvc,
		hub:        hub,
	}
}

type loginRequest struct {
	Username    string `json:"username"`
	Pin         string `json:"pin"`
	WorkspaceID string `json:"workspace_id,omitempty"` // Optional: for workspace switching
}

type RosterShift struct {
	ID             string  `json:"id"`
	EmployeeID     string  `json:"employeeId"`
	EmployeeName   string  `json:"employeeName"`
	Role           string  `json:"role"`
	Date           string  `json:"date"`
	DayOfWeek      string  `json:"dayOfWeek"`
	ShiftBlock     string  `json:"shiftBlock"`
	ShiftLabel     string  `json:"shiftLabel"`
	StartTime      string  `json:"startTime"`
	EndTime        string  `json:"endTime"`
	Hours          float64 `json:"hours"`
	Status         string  `json:"status"`
	IsOverride     bool    `json:"isOverride,omitempty"`
	OverrideReason string  `json:"overrideReason,omitempty"`
}

type PublicStaffMember struct {
	ID                  string `json:"id"`
	Name                string `json:"name"`
	Role                string `json:"role"`
	Status              string `json:"status"`
	Avatar              string `json:"avatar,omitempty"`
	WorkspaceID         string `json:"workspace_id"`
	FingerprintID       int    `json:"fingerprintId,omitempty"`
	FingerprintTemplate string `json:"fingerprint_template,omitempty"`
}

// Helper function to query the database
func (h *AuthHandler) isStaffOnShift(staffID string) (bool, error) {
	return h.db.IsStaffOnShift(staffID)
}

// roleBypassesShiftWindow reports whether a role may open the app without a
func roleBypassesShiftWindow(role string) bool {
	switch strings.ToUpper(strings.TrimSpace(role)) {
	case string(models.RoleSuperadmin), string(models.RoleAdmin):
		return true
	}
	return false
}

// enforceShiftWindow is the server-side boundary for "may this person log in
func (h *AuthHandler) enforceShiftWindow(c *fiber.Ctx, userID, role string) (window *models.ShiftWindow, allowed bool, err error) {
	if roleBypassesShiftWindow(role) {
		return nil, true, nil
	}

	active, err := h.db.GetActiveShift(userID)
	if err != nil {
		return nil, false, c.Status(fiber.StatusInternalServerError).
			JSON(fiber.Map{"error": "Error verifying clock-in status"})
	}
	if active != nil {
		return nil, true, nil
	}

	// If no active shift, they must use the Timeclock to clock in first.
	log.Printf("[AUTH] Login DENIED: user=%s role=%s code=NOT_CLOCKED_IN", userID, role)
	c.Set("Clear-Site-Data", "\"cache\"") // Bust old SW caches holding old CSS/JS
	_ = c.Status(fiber.StatusForbidden).JSON(fiber.Map{
		"error":   "NOT_CLOCKED_IN",
		"message": "Access Denied: You must clock in via the Timeclock before logging into the POS.",
	})
	return nil, false, nil
}

// normalizeWorkspaceID maps the various spellings a staff record may carry for
func normalizeWorkspaceID(ws string) string {
	n := strings.ToUpper(strings.TrimSpace(ws))
	n = strings.NewReplacer(" ", "", "_", "", "&", "", "-", "").Replace(n)
	switch n {
	case "RESTAURANT":
		return string(models.WorkspaceRestaurant)
	case "BARGRILL", "BARANDGRILL":
		return string(models.WorkspaceBarGrill)
	case "GLOBAL", "ALL", "":
		return ""
	}
	return strings.TrimSpace(ws)
}

func (h *AuthHandler) Login(c *fiber.Ctx) error {
	var req loginRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request payload"})
	}

	req.Pin = strings.TrimSpace(req.Pin)
	if req.Pin == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "PIN is required"})
	}

	result, err := h.db.AuthenticateByPin(req.Username, req.Pin)
	if err != nil {
		if strings.Contains(err.Error(), "ACCOUNT_INACTIVE") {
			return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
				"error":   "ACCOUNT_INACTIVE",
				"message": "Access Denied: Your account is inactive. Please contact the administrator.",
			})
		}
		auditUser := strings.TrimSpace(req.Username)
		if auditUser == "" {
			auditUser = "[PIN Login]"
		}
		go h.db.RecordAuditLog("", auditUser, "", "FAILED_LOGIN", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"User: %s","username":"%s","context":"Failed PIN login"}`, auditUser, auditUser), "HIGH")
		c.Set("Clear-Site-Data", "\"cache\"") // Bust old SW caches holding old CSS/JS
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Invalid credentials"})
	}

	var tokenString string
	var shiftWindow *models.ShiftWindow
	var allowed bool
	var gateErr error

	// Detect pure-Go path result ("id:ROLE" has no dots — JWTs have 2 dots)
	if !strings.Contains(result, ".") {
		parts := strings.SplitN(result, ":", 2)
		if len(parts) != 2 {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Internal auth error"})
		}
		userID, role := parts[0], parts[1]

		var activeStaff *models.StaffEmployee
		if staffList, lerr := h.db.ListStaff(); lerr == nil {
			for i := range staffList {
				if staffList[i].ID == userID {
					activeStaff = &staffList[i]
					break
				}
			}
		}
		if activeStaff != nil && activeStaff.Status != "active" {
			return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
				"error":   "ACCOUNT_INACTIVE",
				"message": "Access Denied: Your account is inactive. Please contact the administrator.",
			})
		}

		shiftWindow, allowed, gateErr = h.enforceShiftWindow(c, userID, role)
		if gateErr != nil {
			return gateErr
		}
		if !allowed {
			go h.db.RecordAuditLog("", req.Username, "", "DENIED_LOGIN", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"User: %s","username":"%s","context":"Login denied — outside rostered shift window"}`, req.Username, req.Username), "MEDIUM")
			return nil // 403 body already written by enforceShiftWindow
		}

		workspaceID, _ := h.db.GetStaffWorkspaceID(userID)
		workspaceID = normalizeWorkspaceID(workspaceID)

		// Resolve the identity of the account that ACTUALLY authenticated.
		displayName := strings.TrimSpace(req.Username)
		if activeStaff != nil && strings.TrimSpace(activeStaff.Name) != "" {
			displayName = activeStaff.Name
		}

		// Use requested workspace if provided and valid for this user's role
		var effectiveWorkspaceID string
		log.Printf("[AUTH] Login: user=%s, role=%s, requested_workspace=%s, staff_workspace=%s", userID, role, req.WorkspaceID, workspaceID)
		roleForPermissions := models.Role(role)
		fmt.Println("[AUTH] BEFORE: role=[", role, "] ||| role==SUPERADMIN:", role == "SUPERADMIN")
		log.Printf("[AUTH] Login: roleForPermissions='%s' (len=%d)", roleForPermissions, len(roleForPermissions))
		if roleForPermissions == models.RoleSuperadmin || roleForPermissions == models.RoleAdmin {
			roleForPermissions = models.RoleAdmin
			log.Printf("[AUTH] Login: NORMALIZED SUPERADMIN/ADMIN→%s for permissions lookup", roleForPermissions)
		}
		if role == string(models.RoleManager) {
			if workspaceID != "" && workspaceID != "GLOBAL" {
				effectiveWorkspaceID = workspaceID
			} else if req.WorkspaceID != "" {
				effectiveWorkspaceID = req.WorkspaceID
			} else {
				effectiveWorkspaceID = workspaceID
			}
		} else if req.WorkspaceID != "" {
			// Validate the requested workspace against the user's role permissions
			perms := models.RolePermissions[models.Role(roleForPermissions)]
			log.Printf("[AUTH] Login: role=%s, role_permissions_workspace_access=%v", roleForPermissions, perms.WorkspaceAccess)
			validWorkspace := false
			for _, ws := range perms.WorkspaceAccess {
				log.Printf("[AUTH] Login: checking workspace %s against requested %s", ws, req.WorkspaceID)
				if string(ws) == req.WorkspaceID {
					validWorkspace = true
					break
				}
			}
			log.Printf("[AUTH] Login: validWorkspace=%v", validWorkspace)
			if validWorkspace {
				effectiveWorkspaceID = req.WorkspaceID
			} else {
				effectiveWorkspaceID = workspaceID
			}
		} else {
			effectiveWorkspaceID = workspaceID
		}
		log.Printf("[AUTH] Login: effectiveWorkspaceID=%s", effectiveWorkspaceID)

		claims := jwt.MapClaims{
			"id":           userID,
			"user_id":      userID,
			"sub":          userID,
			"name":         displayName,
			"role":         role,
			"workspace_id": effectiveWorkspaceID,
			"exp":          time.Now().Add(24 * time.Hour).Unix(),
		}
		token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
		signed, err := token.SignedString(auth.GetJWTSecret())
		if err != nil {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to issue token"})
		}
		tokenString = signed

		// Task 1: Audit Log for Login
		go h.db.RecordAuditLog(userID, displayName, effectiveWorkspaceID, "LOGIN", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"User: %s","username":"%s","context":"Logged in via PIN"}`, displayName, displayName), "LOW")
	} else {
		// Rust path — already a valid JWT, pass through
		tokenString = result
	}

	return c.JSON(fiber.Map{"token": tokenString, "shift_window": shiftWindow})
}

func (h *AuthHandler) LoginBiometric(c *fiber.Ctx) error {
	var req struct {
		StaffID       string `json:"staff_id"`
		FingerprintID int    `json:"fingerprint_id"`
	}
	_ = c.BodyParser(&req)

	var staff *models.StaffEmployee
	if strings.TrimSpace(req.StaffID) != "" || req.FingerprintID > 0 {
		staffList, err := h.db.ListStaff()
		if err != nil {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to verify staff"})
		}
		targetID := strings.TrimSpace(req.StaffID)
		for i := range staffList {
			st := &staffList[i]
			if strings.EqualFold(st.Status, "deleted") || strings.TrimSpace(st.FingerprintTemplate) == "" {
				continue
			}
			if (targetID != "" && st.ID == targetID) || (targetID == "" && req.FingerprintID > 0 && st.FingerprintID == req.FingerprintID) {
				staff = st
				break
			}
		}
		if staff == nil {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Fingerprint not recognized."})
		}
	} else {
		// 1. Identify user via physical hardware on local server
		var err error
		staff, err = h.bioSvc.Identify()
		if err != nil {
			if strings.Contains(err.Error(), "NO_MATCH") {
				return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Fingerprint not recognized."})
			}
			// Hardware unavailable or timeout
			errMsg := err.Error()
			if strings.Contains(errMsg, "hardware error:") {
				parts := strings.SplitN(errMsg, "hardware error:", 2)
				if len(parts) > 1 {
					errMsg = strings.TrimSpace(parts[1])
				}
			} else {
				errMsg = "Biometric scanner unavailable: " + errMsg
			}
			return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{"error": errMsg})
		}
	}

	userID := staff.ID
	role := staff.Role

	// 2. Check if staff is active
	if staff.Status != "active" {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "Access Denied: Your account is inactive."})
	}

	shiftWindow, allowed, gateErr := h.enforceShiftWindow(c, userID, role)
	if gateErr != nil {
		return gateErr
	}
	if !allowed {
		return nil // 403 body already written by enforceShiftWindow
	}

	// 4. Generate Token
	workspaceID, _ := h.db.GetStaffWorkspaceID(userID)

	// For biometric login, use the workspace from staff record
	claims := jwt.MapClaims{
		"id":           userID,
		"user_id":      userID,
		"sub":          userID,
		"name":         staff.Name,
		"role":         role,
		"workspace_id": workspaceID,
		"exp":          time.Now().Add(24 * time.Hour).Unix(),
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString(auth.GetJWTSecret())
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to issue token"})
	}

	// Task 1: Audit Log for LoginBiometric
	go h.db.RecordAuditLog(staff.ID, staff.Name, workspaceID, "LOGIN", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"User: %s","username":"%s","context":"Logged in via Biometrics"}`, staff.Name, staff.Name), "LOW")
	return c.JSON(fiber.Map{"token": signed, "shift_window": shiftWindow})
}

// GetPublicStaffRoster provides active staff names, roles, and current published roster
func (h *AuthHandler) GetPublicStaffRoster(c *fiber.Ctx) error {
	allStaff, err := h.db.ListStaff()
	if err != nil {
		allStaff = []models.StaffEmployee{}
	}

	var publicStaff []PublicStaffMember
	for _, s := range allStaff {
		if s.Status == "active" {
			publicStaff = append(publicStaff, PublicStaffMember{
				ID:                  s.ID,
				Name:                s.Name,
				Role:                s.Role,
				Status:              s.Status,
				Avatar:              s.Avatar,
				WorkspaceID:         s.WorkspaceID,
				FingerprintID:       s.FingerprintID,
				FingerprintTemplate: s.FingerprintTemplate,
			})
		}
	}

	var schedule []RosterShift
	var publishStatus interface{}

	settings, err := h.db.GetSettings()
	if err == nil && settings != nil {
		if rosterVal, exists := settings["rms_roster_data"]; exists && rosterVal != nil {
			var rosterRaw []byte
			switch v := rosterVal.(type) {
			case string:
				rosterRaw = []byte(v)
			case []byte:
				rosterRaw = v
			default:
				if b, err := json.Marshal(v); err == nil {
					rosterRaw = b
				}
			}

			if len(rosterRaw) > 0 {
				var rosterData struct {
					Schedule            []RosterShift `json:"schedule"`
					RosterPublishStatus interface{}   `json:"rosterPublishStatus"`
				}
				if err := json.Unmarshal(rosterRaw, &rosterData); err == nil {
					schedule = rosterData.Schedule
					publishStatus = rosterData.RosterPublishStatus
				}
			}
		}
	}

	if schedule == nil {
		schedule = []RosterShift{}
	}

	return c.JSON(fiber.Map{
		"staff":               publicStaff,
		"schedule":            schedule,
		"rosterPublishStatus": publishStatus,
	})
}

type overrideRequest struct {
	Pin     string `json:"pin"`
	Action  string `json:"action"`
	Context string `json:"context"`
	Method    string `json:"method"`
	ManagerID string `json:"managerId"`
}

func (h *AuthHandler) VerifyPin(c *fiber.Ctx) error {
	var req overrideRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request payload"})
	}

	genericError := fiber.Map{"error": "Authorization failed"}

	var manager *models.StaffEmployee

	if strings.EqualFold(req.Method, "biometric") {
		emp, err := h.authorizeBiometricOverride(req.ManagerID)
		if err != nil {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
				"error": "Fingerprint approval was not accepted. Please authorise with your PIN instead.",
			})
		}
		manager = emp
	} else {
		emp, err := h.db.AuthenticateManagerByPin(req.Pin)
		if err != nil {
			if h.pinFailure.record(c) {
				return c.Status(fiber.StatusTooManyRequests).JSON(fiber.Map{"error": "Too many failed PIN attempts. Please wait."})
			}
			return c.Status(fiber.StatusUnauthorized).JSON(genericError)
		}
		h.pinFailure.clear(c)
		manager = emp
	}

	scope := middleware.GetScope(c)
	if scope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(genericError)
	}

	role := models.Role(manager.Role)
	if !isManagerRole(role) {
		return c.Status(fiber.StatusForbidden).JSON(genericError)
	}
	if role != models.RoleSuperadmin && role != models.RoleAdmin {
		if manager.WorkspaceID != string(scope.WorkspaceScope) {
			return c.Status(fiber.StatusForbidden).JSON(genericError)
		}
	}

	if err := h.db.RecordManagerOverride(manager.ID, scope.UserID, string(scope.WorkspaceScope), req.Action, req.Context); err != nil {
		log.Printf("[AUTH] Failed to record manager override audit: %v", err)
	}

	go h.db.RecordAuditLog(
		manager.ID,
		manager.Name,
		string(scope.WorkspaceScope),
		"MANAGER_OVERRIDE",
		fmt.Sprintf(`{"module":"Staff [Auth]","target_entity":"Manager: %s","action":"%s","context":"%s"}`, manager.Name, req.Action, req.Context),
		"MEDIUM",
	)

	return c.JSON(fiber.Map{
		"manager": fiber.Map{
			"id":   manager.ID,
			"name": manager.Name,
			"role": manager.Role,
		},
		"approval": approval.Mint(manager.ID, req.Action),
	})
}

// authorizeBiometricOverride verifies a fingerprint approval server-side.
func (h *AuthHandler) authorizeBiometricOverride(managerID string) (*models.StaffEmployee, error) {
	managerID = strings.TrimSpace(managerID)
	if managerID == "" {
		return nil, fmt.Errorf("no manager identified")
	}

	staff, err := h.db.ListStaff()
	if err != nil {
		return nil, err
	}
	for i := range staff {
		emp := &staff[i]
		if emp.ID != managerID {
			continue
		}
		if !isManagerRole(models.Role(emp.Role)) {
			return nil, fmt.Errorf("not a manager")
		}
		if strings.TrimSpace(emp.FingerprintTemplate) == "" {
			return nil, fmt.Errorf("no fingerprint enrolled")
		}
		return emp, nil
	}
	return nil, fmt.Errorf("unknown staff member")
}

type switchWorkspaceRequest struct {
	WorkspaceID string `json:"workspace_id"`
}

func (h *AuthHandler) SwitchWorkspace(c *fiber.Ctx) error {
	var req switchWorkspaceRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request payload"})
	}

	scope := middleware.GetScope(c)
	if scope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Unauthorized"})
	}

	// Validate requested workspace
	if req.WorkspaceID != "" && req.WorkspaceID != "RESTAURANT" && req.WorkspaceID != "BAR_GRILL" && req.WorkspaceID != "BAR_AND_GRILL" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid workspace ID"})
	}
	if req.WorkspaceID == "BAR_AND_GRILL" {
		req.WorkspaceID = "BAR_GRILL"
	}

	role := models.Role(scope.Role)
	allowed := false
	if role == models.RoleSuperadmin || role == models.RoleAdmin {
		allowed = true
	} else {
		// Check staff record workspace assignment
		staffWS, _ := h.db.GetStaffWorkspaceID(scope.UserID)
		staffWS = normalizeWorkspaceID(staffWS)
		if staffWS != "" && staffWS != "GLOBAL" {
			// Staff explicitly assigned to a single workspace
			if req.WorkspaceID != staffWS {
				return c.Status(fiber.StatusForbidden).JSON(fiber.Map{
					"error": fmt.Sprintf("Staff is assigned to %s and cannot switch to %s", staffWS, req.WorkspaceID),
				})
			}
			allowed = true
		} else {
			// Unpinned / global staff: check role permissions
			perms, ok := models.RolePermissions[role]
			if ok {
				if req.WorkspaceID == "" {
					allowed = true
				} else {
					for _, ws := range perms.WorkspaceAccess {
						if string(ws) == req.WorkspaceID {
							allowed = true
							break
						}
					}
				}
			}
		}
	}

	if !allowed {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "Insufficient privileges to switch workspace"})
	}

	// Issue new JWT with the updated workspace_id
	var userName string
	var originalRole string
	if name, ok := c.Locals("user_name").(string); ok && name != "" {
		userName = name
	}
	if roleStr, ok := c.Locals("user_role").(string); ok && roleStr != "" {
		originalRole = roleStr
	}
	if userName == "" {
		userName = "Staff User"
	}
	if originalRole == "" {
		originalRole = string(scope.Role)
	}

	claims := jwt.MapClaims{
		"id":           scope.UserID,
		"user_id":      scope.UserID,
		"sub":          scope.UserID,
		"name":         userName,
		"role":         originalRole,
		"workspace_id": req.WorkspaceID,
		"exp":          time.Now().Add(24 * time.Hour).Unix(),
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString(auth.GetJWTSecret())
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to issue new token"})
	}

	return c.JSON(fiber.Map{"token": signed})
}

// RefreshSession issues a fresh 24-hour JWT for an active authenticated session
func (h *AuthHandler) RefreshSession(c *fiber.Ctx) error {
	userID, _ := c.Locals("user_id").(string)
	userRole, _ := c.Locals("user_role").(string)
	userName, _ := c.Locals("user_name").(string)
	wsID, _ := c.Locals("workspace_id").(string)
	if strings.TrimSpace(userID) == "" || userID == "ai_assistant" || userID == "system_bypass" {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Unauthorized"})
	}

	if staffList, err := h.db.ListStaff(); err == nil {
		for _, st := range staffList {
			if st.ID == userID {
				if st.Status != "active" {
					return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "Access Denied: Your account is inactive."})
				}
				if strings.TrimSpace(st.Name) != "" {
					userName = st.Name
				}
				if strings.TrimSpace(st.Role) != "" {
					userRole = st.Role
				}
				break
			}
		}
	}

	roleUpper := strings.ToUpper(strings.TrimSpace(userRole))
	if roleUpper != string(models.RoleSuperadmin) && roleUpper != string(models.RoleAdmin) {
		if active, err := h.db.GetActiveShift(userID); err != nil || active == nil {
			return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{
				"error":   "NOT_CLOCKED_IN",
				"message": "Your shift is no longer active.",
			})
		}
	}

	if strings.TrimSpace(userName) == "" {
		userName = "Staff User"
	}

	claims := jwt.MapClaims{
		"id":           userID,
		"user_id":      userID,
		"sub":          userID,
		"name":         userName,
		"role":         userRole,
		"workspace_id": wsID,
		"exp":          time.Now().Add(24 * time.Hour).Unix(),
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString(auth.GetJWTSecret())
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to refresh token"})
	}

	return c.JSON(fiber.Map{"token": signed})
}
