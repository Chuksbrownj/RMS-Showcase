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
	"github.com/google/uuid"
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

// pinFailureGuard blocks only REPEATED failed PIN verifications (brute-force),
// never legitimate successful overrides. A successful verification clears the
// counter, so a valid PIN can always be used again immediately.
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
// failures within the window now exceeds max (caller should respond 429).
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
	ID     string `json:"id"`
	Name   string `json:"name"`
	Role   string `json:"role"`
	Status string `json:"status"`
	Avatar string `json:"avatar,omitempty"`
}

// Helper function to query the database
func (h *AuthHandler) isStaffOnShift(staffID string) (bool, error) {
	return h.db.IsStaffOnShift(staffID)
}

// normalizeWorkspaceID maps the various spellings a staff record may carry for
// its assigned workspace onto the canonical workspace IDs used in JWT claims.
// GLOBAL / ALL (or empty) mean "no single workspace" and map to "".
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

	if req.Username == "" || req.Pin == "" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Username and pin are required"})
	}

	// 1. Verify PIN and get Staff details
	// AuthenticateByPin returns either:
	//   pure-Go path:  "id:ROLE"   (e.g. "emp_004:SUPERADMIN")
	//   Rust path:     a pre-signed JWT string
	result, err := h.db.AuthenticateByPin(req.Username, req.Pin)
	if err != nil {
		go h.db.RecordAuditLog("", req.Username, "", "FAILED_LOGIN", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"User: %s","username":"%s","context":"Failed PIN login"}`, req.Username, req.Username), "HIGH")
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Invalid credentials"})
	}

	var tokenString string

	// Detect pure-Go path result ("id:ROLE" has no dots — JWTs have 2 dots)
	if !strings.Contains(result, ".") {
		parts := strings.SplitN(result, ":", 2)
		if len(parts) != 2 {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Internal auth error"})
		}
		userID, role := parts[0], parts[1]

		// 2. Clock-In Gating
		roleUpper := strings.ToUpper(role)
		if roleUpper == string(models.RoleRestaurantStaff) || roleUpper == string(models.RoleBarGrillStaff) || roleUpper == string(models.RoleKitchenStaff) {
			shift, err := h.db.GetActiveShift(userID)
			if err != nil {
				return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Error verifying clock-in status"})
			}
			if shift == nil {
				return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "MUST_CLOCK_IN", "message": "You must clock in via fingerprint first."})
			}
		}

		// 3. Generate Token and Login (Existing logic)
		// Look up workspace_id from staff record
		workspaceID, _ := h.db.GetStaffWorkspaceID(userID)
		workspaceID = normalizeWorkspaceID(workspaceID)

		// Resolve the identity of the account that ACTUALLY authenticated.
		// req.Username is only a hint from the login screen (it may be a stale,
		// pre-selected staff member) and must never be trusted as the identity.
		displayName := strings.TrimSpace(req.Username)
		if staffList, lerr := h.db.ListStaff(); lerr == nil {
			for _, s := range staffList {
				if s.ID == userID {
					if strings.TrimSpace(s.Name) != "" {
						displayName = s.Name
					}
					break
				}
			}
		}

		// Use requested workspace if provided and valid for this user's role
		var effectiveWorkspaceID string
		log.Printf("[AUTH] Login: user=%s, role=%s, requested_workspace=%s, staff_workspace=%s", userID, role, req.WorkspaceID, workspaceID)
		// Normalize SUPERADMIN to ADMIN for permissions lookup (they're the same role with different labels)
		roleForPermissions := models.Role(role)
		fmt.Println("[AUTH] BEFORE: role=[", role, "] ||| role==SUPERADMIN:", role == "SUPERADMIN")
		log.Printf("[AUTH] Login: roleForPermissions='%s' (len=%d)", roleForPermissions, len(roleForPermissions))
		if roleForPermissions == models.RoleSuperadmin || roleForPermissions == models.RoleAdmin {
			roleForPermissions = models.RoleAdmin
			log.Printf("[AUTH] Login: NORMALIZED SUPERADMIN/ADMIN→%s for permissions lookup", roleForPermissions)
		}
		if req.WorkspaceID != "" {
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
				// Requested workspace not allowed for this role — use default from staff record
				effectiveWorkspaceID = workspaceID
			}
		} else {
			effectiveWorkspaceID = workspaceID
		}
		log.Printf("[AUTH] Login: effectiveWorkspaceID=%s", effectiveWorkspaceID)

		claims := jwt.MapClaims{
			"sub":          userID,
			"name":         displayName,
			"role":         role,
			"workspace_id": effectiveWorkspaceID,
			"exp":          time.Now().Add(12 * time.Hour).Unix(),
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


	return c.JSON(fiber.Map{"token": tokenString})
}

func (h *AuthHandler) LoginBiometric(c *fiber.Ctx) error {
	// 1. Identify user via physical hardware
	staff, err := h.bioSvc.Identify()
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

	userID := staff.ID
	role := staff.Role

	// 2. Check if staff is active
	if staff.Status != "active" {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "Access Denied: Your account is inactive."})
	}

	// 3. Clock-In Gating
	roleUpper := strings.ToUpper(role)
	if roleUpper == string(models.RoleRestaurantStaff) || roleUpper == string(models.RoleBarGrillStaff) || roleUpper == string(models.RoleKitchenStaff) {
		shift, err := h.db.GetActiveShift(userID)
		if err != nil {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Error verifying clock-in status"})
		}
		if shift == nil {
			return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "MUST_CLOCK_IN", "message": "You must clock in via fingerprint first."})
		}
	}

	// 4. Generate Token
	workspaceID, _ := h.db.GetStaffWorkspaceID(userID)

	// For biometric login, use the workspace from staff record
	claims := jwt.MapClaims{
		"sub":          userID,
		"name":         staff.Name,
		"role":         role,
		"workspace_id": workspaceID,
		"exp":          time.Now().Add(12 * time.Hour).Unix(),
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString(auth.GetJWTSecret())
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to issue token"})
	}

	// Task 1: Audit Log for LoginBiometric
	go h.db.RecordAuditLog(staff.ID, staff.Name, workspaceID, "LOGIN", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"User: %s","username":"%s","context":"Logged in via Biometrics"}`, staff.Name, staff.Name), "LOW")
	return c.JSON(fiber.Map{"token": signed})
}

// GetPublicStaffRoster provides active staff names, roles, and current published roster
// to unauthenticated clients (e.g. login screen across Cloudflare Tunnel).
func (h *AuthHandler) GetPublicStaffRoster(c *fiber.Ctx) error {
	allStaff, err := h.db.ListStaff()
	if err != nil {
		allStaff = []models.StaffEmployee{}
	}

	var publicStaff []PublicStaffMember
	for _, s := range allStaff {
		if s.Status == "active" {
			publicStaff = append(publicStaff, PublicStaffMember{
				ID:     s.ID,
				Name:   s.Name,
				Role:   s.Role,
				Status: s.Status,
				Avatar: s.Avatar,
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
}

func (h *AuthHandler) VerifyPin(c *fiber.Ctx) error {
	var req overrideRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request payload"})
	}

	genericError := fiber.Map{"error": "Authorization failed"}

	manager, err := h.db.AuthenticateManagerByPin(req.Pin)
	if err != nil {
		if h.pinFailure.record(c) {
			return c.Status(fiber.StatusTooManyRequests).JSON(fiber.Map{"error": "Too many failed PIN attempts. Please wait."})
		}
		return c.Status(fiber.StatusUnauthorized).JSON(genericError)
	}
	h.pinFailure.clear(c)

	scope := middleware.GetScope(c)
	if scope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(genericError)
	}

	role := models.Role(manager.Role)
	if role != models.RoleSuperadmin && role != models.RoleAdmin {
		if manager.WorkspaceID != string(scope.WorkspaceScope) {
			return c.Status(fiber.StatusForbidden).JSON(genericError)
		}
	}

	if err := h.db.RecordManagerOverride(manager.ID, scope.UserID, string(scope.WorkspaceScope), req.Action, req.Context); err != nil {
		log.Printf("[AUTH] Failed to record manager override audit: %v", err)
	}

	overrideNotif := models.Notification{
		ID:            uuid.NewString(),
		Type:          "staff",
		Message:       fmt.Sprintf("Manager %s performed override: %s", manager.Name, req.Action),
		TargetID:      manager.ID,
		ActionContext: "view_overrides",
		WorkspaceID:   string(scope.WorkspaceScope),
		Severity:      "WARNING", // Because overrides are sensitive
	}
	if err := h.db.AddNotification(&overrideNotif); err == nil && h.hub != nil {
		h.hub.BroadcastNotification(overrideNotif, "MANAGEMENT")
	}

	return c.JSON(fiber.Map{
		"manager": fiber.Map{
			"id":   manager.ID,
			"name": manager.Name,
			"role": manager.Role,
		},
	})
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

	// Only Superadmin and Manager can switch workspaces
	role := models.Role(scope.Role)
	if role != models.RoleSuperadmin && role != models.RoleManager && role != models.RoleAdmin {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "Insufficient privileges to switch workspace"})
	}

	// Validate requested workspace
	if req.WorkspaceID != "" && req.WorkspaceID != "RESTAURANT" && req.WorkspaceID != "BAR_GRILL" && req.WorkspaceID != "BAR_AND_GRILL" {
		// Normalise BAR_AND_GRILL to BAR_GRILL if necessary, or just reject
		if req.WorkspaceID == "BAR_AND_GRILL" {
			req.WorkspaceID = "BAR_GRILL"
		} else {
			return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid workspace ID"})
		}
	}

	// Issue new JWT with the updated workspace_id
	var userName string
	var originalRole string
	if userToken, ok := c.Locals("user").(*jwt.Token); ok {
		if claims, ok := userToken.Claims.(jwt.MapClaims); ok {
			if name, ok := claims["name"].(string); ok {
				userName = name
			}
			if roleStr, ok := claims["role"].(string); ok {
				originalRole = roleStr
			}
		}
	}
	if userName == "" {
		userName = "Staff User"
	}
	if originalRole == "" {
		originalRole = string(scope.Role)
	}

	claims := jwt.MapClaims{
		"sub":          scope.UserID,
		"name":         userName,
		"role":         originalRole,
		"workspace_id": req.WorkspaceID,
		"exp":          time.Now().Add(12 * time.Hour).Unix(),
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString(auth.GetJWTSecret())
	if err != nil {
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to issue new token"})
	}

	return c.JSON(fiber.Map{"token": signed})
}
