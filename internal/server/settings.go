package server

import (
	"encoding/json"
	"fmt"
	"log"
	"net"
	"os"
	"strings"
	"sync"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/cfd"
	"github.com/officialmsc/rms/internal/cloudflared"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type SettingsHandler struct {
	db           database.DB
	hub          *wshub.Hub
	writeMu      sync.Mutex
	menuSyncHook MenuSyncHook
}

func (h *SettingsHandler) SetMenuSyncHook(hook MenuSyncHook) {
	h.menuSyncHook = hook
}

func NewSettingsHandler(db database.DB, hub *wshub.Hub) *SettingsHandler {
	return &SettingsHandler{db: db, hub: hub}
}

// withRuntimeSettings overlays values that are owned by the running process
// (the live sync flag and the current Quick Tunnel URL) so the UI never shows a
// stale persisted value after a restart.
func (h *SettingsHandler) withRuntimeSettings(settings map[string]interface{}) map[string]interface{} {
	if settings == nil {
		settings = make(map[string]interface{})
	}

	// Use a narrow optional interface rather than the wide database.DB one:
	// several handler tests use a mock that embeds a nil DB, and calling a
	// promoted method on it would panic.
	syncEnabled := true
	if state, ok := h.db.(interface{ SyncEnabledState() bool }); ok {
		syncEnabled = state.SyncEnabledState()
	} else if raw, ok := settings["cloud_sync_enabled"].(bool); ok {
		syncEnabled = raw
	}
	settings["cloud_sync_enabled"] = syncEnabled

	// The tunnel URL is owned by the running cloudflared process. Overwrite the
	// persisted value even when empty: showing a URL from a previous process is
	// worse than showing "starting...", because users copy it and it 404s.
	tunnelURL := cloudflared.CurrentURL()
	settings["remoteAccessUrl"] = tunnelURL

	if global, ok := settings["global"].(map[string]interface{}); ok {
		global["cloud_sync_enabled"] = syncEnabled
		global["remoteAccessUrl"] = tunnelURL
	}
	return settings
}

// getLocalIP attempts to find the true physical IPv4 address of the host machine,
// explicitly filtering out loopback and common virtual interfaces.
func getLocalIP() string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return "127.0.0.1"
	}
	for _, i := range ifaces {
		// Skip down and loopback interfaces
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagLoopback != 0 {
			continue
		}

		name := strings.ToLower(i.Name)
		// Filter out common virtual adapters
		if strings.Contains(name, "vethernet") ||
			strings.Contains(name, "wsl") ||
			strings.Contains(name, "virtual") ||
			strings.Contains(name, "vmware") ||
			strings.Contains(name, "vbox") ||
			strings.Contains(name, "docker") ||
			strings.Contains(name, "tailscale") ||
			strings.Contains(name, "zerotier") {
			continue
		}

		addrs, err := i.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			if ipnet, ok := addr.(*net.IPNet); ok && !ipnet.IP.IsLoopback() {
				if ipnet.IP.To4() != nil {
					return ipnet.IP.String()
				}
			}
		}
	}
	return "127.0.0.1"
}

// GetSettings returns settings scoped to the caller's workspace.
//
// Behaviour by caller:
//   - Global Admin/Manager (no workspace_id in JWT): returns all global (unprefixed) settings.
//   - Workspace-scoped Admin/Manager (workspace_id in JWT): returns global settings merged with
//     workspace-specific overrides (prefix "WORKSPACE_ID.key" keys overlay global defaults).
//   - All other roles: returns global settings (no workspace-specific keys).
//
// The response always includes a "workspace_scope" field so the frontend
// can display which workspace context the settings belong to.
func (h *SettingsHandler) GetSettings(c *fiber.Ctx) error {
	scope := middleware.GetScope(c)

	// Determine scope workspace — empty means global/consolidated view
	scopeWorkspace := ""
	if scope != nil && !scope.IsGlobal && scope.WorkspaceScope != "" {
		scopeWorkspace = strings.ToUpper(strings.TrimSpace(scope.WorkspaceScope))
	} else if c.Query("workspace") != "" {
		scopeWorkspace = strings.ToUpper(strings.TrimSpace(c.Query("workspace")))
	}

	settings, err := h.db.GetSettingsScoped(scopeWorkspace)
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to get settings")
	}

	// Dynamic LAN IP
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	settings["local_access_url"] = fmt.Sprintf("http://%s:%s", getLocalIP(), port)

	// Inject workspace_scope metadata so the frontend knows the context
	settings["workspace_scope"] = scopeWorkspace
	settings["is_global_view"] = scopeWorkspace == ""

	return c.JSON(h.withRuntimeSettings(settings))
}

// UpdateSettings stores settings with workspace-prefix for workspace-specific keys.
//
// Behaviour:
//   - Global users: settings are stored globally (no prefix).
//   - Workspace-scoped users: workspace-specific keys (tax_rate, printer, etc.) are stored
//     with the workspace prefix. Shared settings (hardware, printers) remain global.
func (h *SettingsHandler) UpdateSettings(c *fiber.Ctx) error {
	var payload map[string]interface{}
	if err := c.BodyParser(&payload); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}

	scope := middleware.GetScope(c)

	// Determine scope workspace — empty means global/consolidated write
	scopeWorkspace := ""
	if scope != nil && !scope.IsGlobal && scope.WorkspaceScope != "" {
		scopeWorkspace = scope.WorkspaceScope
	}

	// Serialize read-merge-write across concurrent Settings PUTs so rapid updates
	// (e.g. logo drop + Save Changes) cannot interleave stale settingsByWorkspace blobs.
	h.writeMu.Lock()
	currentSettings, _ := h.db.GetSettingsScoped(scopeWorkspace)

	// Only SUPERADMIN may change or clear the global inactivity lock duration.
	// Non-superadmin saves (e.g. taxes/receipts) preserve the stored value so they never overwrite it.
	isSuperadmin := scope != nil && (strings.EqualFold(string(scope.Role), string(models.RoleSuperadmin)) ||
		strings.EqualFold(fmt.Sprint(c.Locals("user_role")), string(models.RoleSuperadmin)))
	if !isSuperadmin {
		if existingLock, ok := currentSettings["inactivity_lock_minutes"]; ok {
			payload["inactivity_lock_minutes"] = existingLock
		} else {
			delete(payload, "inactivity_lock_minutes")
		}
		if gMap, ok := payload["global"].(map[string]interface{}); ok {
			if existingGlobal, okG := currentSettings["global"].(map[string]interface{}); okG {
				if existingVal, hasVal := existingGlobal["inactivityLockMinutes"]; hasVal {
					gMap["inactivityLockMinutes"] = existingVal
				} else {
					delete(gMap, "inactivityLockMinutes")
				}
			} else if existingLock, okL := currentSettings["inactivity_lock_minutes"]; okL {
				gMap["inactivityLockMinutes"] = existingLock
			} else {
				delete(gMap, "inactivityLockMinutes")
			}
		}
	}

	// Merge settingsByWorkspace if present to prevent race conditions
	if sw, ok := payload["settingsByWorkspace"].(map[string]interface{}); ok {
		var existing map[string]interface{}
		if ext, extOk := currentSettings["settingsByWorkspace"].(map[string]interface{}); extOk {
			existing = ext
		} else {
			existing = make(map[string]interface{})
		}
		for wsKey, wsVal := range sw {
			if wsValMap, wsValMapOk := wsVal.(map[string]interface{}); wsValMapOk {
				// merge nested map
				var existingWsMap map[string]interface{}
				if extWs, extWsOk := existing[wsKey].(map[string]interface{}); extWsOk {
					existingWsMap = extWs
				} else {
					existingWsMap = make(map[string]interface{})
				}
				for k, v := range wsValMap {
					existingWsMap[k] = v
				}
				existing[wsKey] = existingWsMap
			} else {
				existing[wsKey] = wsVal
			}
		}
		payload["settingsByWorkspace"] = existing
	}

	updateErr := h.db.UpdateSettingsScoped(scopeWorkspace, payload)
	h.writeMu.Unlock()
	if updateErr != nil {
		log.Printf("[ERROR] UpdateSettingsScoped failed: %v", updateErr)
		return fiber.NewError(fiber.StatusInternalServerError, "failed to update settings")
	}

	// Compare payload with currentSettings to find actual modifications
	var changedKeys []string
	var auditKeys []string

	// Keys that shouldn't spam the audit log (frequent automated syncs)
	ignoredAuditKeys := map[string]bool{
		"rms_pos_data":     true,
		"rms_roles_data":   true,
		"rms_audit_logs":   true,
		"rms_staff_data":   true,
		"rms_pos_state":    true,
		"rms_kds_tickets":  true,
		"rms_transactions": true,
	}

	for k, v := range payload {
		// Serialize both to JSON strings to easily compare nested maps/arrays
		oldValBytes, _ := json.Marshal(currentSettings[k])
		newValBytes, _ := json.Marshal(v)
		if string(oldValBytes) != string(newValBytes) {
			changedKeys = append(changedKeys, k)
			if !ignoredAuditKeys[k] {
				auditKeys = append(auditKeys, k)
			}
		}
	}

	// Only log an audit event if something actually changed that is NOT an ignored key
	if scope != nil && len(auditKeys) > 0 {
		actor := scope.UserName
		if actor == "" {
			actor = "System"
		}

		detailsMap := map[string]interface{}{
			"module":        "System [Settings]",
			"target_entity": "Global POS Config",
			"keys":          auditKeys,
		}
		detailsBytes, _ := json.Marshal(detailsMap)

		go h.db.RecordAuditLog(scope.UserID, actor, scopeWorkspace, "SETTINGS_CHANGED", string(detailsBytes), "HIGH")
	}

	// Inject workspace_id into the broadcast payload so the hub's WS filter
	// (settingsWorkspaceOfPayload) can route the update only to the correct
	// workspace clients. An empty string means global — all clients receive it.
	broadcastPayload := make(map[string]interface{}, len(payload)+1)
	for k, v := range payload {
		broadcastPayload[k] = v
	}
	broadcastPayload["workspace_id"] = scopeWorkspace
	if h.hub != nil {
		h.hub.BroadcastSettingsUpdated(broadcastPayload)
	}
	if h.menuSyncHook != nil {
		h.menuSyncHook.OnMenuChanged()
	}

	updatedSettings, err := h.db.GetSettingsScoped(scopeWorkspace)
	if err == nil {
		updatedSettings["workspace_scope"] = scopeWorkspace
		updatedSettings["is_global_view"] = scopeWorkspace == ""
		updatedSettings = h.withRuntimeSettings(updatedSettings)
		return c.JSON(fiber.Map{
			"status":          "success",
			"workspace_scope": scopeWorkspace,
			"settings":        updatedSettings,
		})
	}

	return c.JSON(fiber.Map{"status": "success", "workspace_scope": scopeWorkspace})
}

// ─────────────────────────────────────────────────────────────
// Cloud Sync Controls
// ─────────────────────────────────────────────────────────────

type cloudSyncRequest struct {
	Enabled bool `json:"enabled"`
}

func (h *SettingsHandler) GetCloudSyncStatus(c *fiber.Ctx) error {
	enabled := h.db.IsSyncEnabled()
	return c.JSON(fiber.Map{
		"enabled": enabled,
	})
}

func (h *SettingsHandler) SetCloudSyncStatus(c *fiber.Ctx) error {
	var req cloudSyncRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request body"})
	}

	err := h.db.SetSyncEnabled(req.Enabled)
	if err != nil {
		log.Printf("[SYNC-HANDLER] Error setting sync status: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to update sync settings"})
	}

	// If toggled ON, automatically trigger an immediate sync to catch up
	if req.Enabled {
		go func() {
			_ = h.db.TriggerImmediateSync()
		}()
	}

	if h.hub != nil {
		h.hub.BroadcastSettingsUpdated(map[string]interface{}{
			"cloud_sync_enabled": req.Enabled,
			"workspace_id":       "",
		})
	}

	return c.JSON(fiber.Map{
		"success": true,
		"enabled": req.Enabled,
	})
}

func (h *SettingsHandler) TriggerSyncNow(c *fiber.Ctx) error {
	if !h.db.IsSyncEnabled() {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "Cloud synchronization is disabled. Please enable it first."})
	}

	pulled, pushed, err := h.db.ExecuteSyncCycle()
	if err != nil {
		log.Printf("[SYNC-HANDLER] Error triggering manual sync: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
			"error": fmt.Sprintf("Failed to sync: %v", err),
		})
	}

	// Notify active UI via WebSocket that cloud sync completed
	if h.hub != nil {
		h.hub.BroadcastSettingsUpdated(fiber.Map{
			"event":  "cloud_sync_completed",
			"pulled": pulled,
			"pushed": pushed,
		})
	}

	return c.JSON(fiber.Map{
		"success": true,
		"pulled":  pulled,
		"pushed":  pushed,
		"message": fmt.Sprintf("Cloud sync completed: %d records pulled, %d records pushed", pulled, pushed),
	})
}

// LaunchCFD opens a customer-facing display window for the caller's workspace.
//
// The launch is no longer restricted to the RESTAURANT workspace: a second user
// working in BAR_GRILL must be able to open their own display so customers there
// see that workspace's prices and account numbers too.
func (h *SettingsHandler) LaunchCFD(c *fiber.Ctx) error {
	// The calling POS declares which workspace AND which terminal it is, so the
	// display we open is paired 1-to-1 with this register. Two staff in the same
	// workspace therefore each get their own screen showing only their own cart.
	var req struct {
		Workspace  string `json:"workspace"`
		TerminalID string `json:"terminal_id"`
	}
	_ = c.BodyParser(&req) // best-effort; body is optional

	workspace := strings.ToUpper(strings.TrimSpace(req.Workspace))
	if workspace == "" {
		workspace = strings.ToUpper(strings.TrimSpace(fmt.Sprint(c.Locals("workspace_id"))))
	}
	switch workspace {
	case "RESTAURANT", "BAR_GRILL":
		// valid
	case "", "ALL", "GLOBAL", "<nil>":
		// Global/admin caller with no explicit workspace — use the default.
		workspace = "RESTAURANT"
	default:
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "CFD launch is not permitted for this workspace."})
	}

	// Sanitise the terminal id: it is interpolated into a URL that a browser loads,
	// so strip anything that could alter the query string.
	terminalID := strings.TrimSpace(req.TerminalID)
	terminalID = strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			return r
		}
		return -1
	}, terminalID)

	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	cfdURL, err := cfd.LaunchNativeCFD(port, workspace, terminalID)
	if err != nil {
		log.Printf("[CFD] LaunchNativeCFD failed: %v", err)
		return c.Status(fiber.StatusServiceUnavailable).JSON(fiber.Map{"error": err.Error()})
	}

	return c.JSON(fiber.Map{
		"success":     true,
		"status":      "launched",
		"message":     "CFD launched cleanly in Kiosk Mode",
		"url":         cfdURL,
		"workspace":   workspace,
		"terminal_id": terminalID,
	})
}

type aiToggleRequest struct {
	Enabled bool `json:"enabled"`
}

func (h *SettingsHandler) ToggleAI(c *fiber.Ctx) error {
	var req aiToggleRequest
	if err := c.BodyParser(&req); err != nil {
		return fiber.NewError(fiber.StatusBadRequest, "invalid payload")
	}
	err := h.db.UpdateSettingsScoped("", map[string]interface{}{"ai_enabled": req.Enabled})
	if err != nil {
		return fiber.NewError(fiber.StatusInternalServerError, "failed to update settings")
	}
	h.hub.BroadcastSettingsUpdated(map[string]interface{}{"ai_enabled": req.Enabled})
	return c.JSON(fiber.Map{"status": "success", "ai_enabled": req.Enabled})
}

func (h *SettingsHandler) IsAIEnabled() bool {
	settings, err := h.db.GetSettingsScoped("")
	if err != nil {
		return true // Default to enabled on error
	}
	if enabled, ok := settings["ai_enabled"].(bool); ok {
		return enabled
	}
	return true // Default to enabled if not set
}
