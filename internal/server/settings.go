package server

import (
	"encoding/json"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strings"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type SettingsHandler struct {
	db  database.DB
	hub *wshub.Hub
}

func NewSettingsHandler(db database.DB, hub *wshub.Hub) *SettingsHandler {
	return &SettingsHandler{db: db, hub: hub}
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
		scopeWorkspace = scope.WorkspaceScope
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

	return c.JSON(settings)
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

	// Fetch current settings BEFORE updating to compare what actually changed
	currentSettings, _ := h.db.GetSettingsScoped(scopeWorkspace)

	if err := h.db.UpdateSettingsScoped(scopeWorkspace, payload); err != nil {
		log.Printf("[ERROR] UpdateSettingsScoped failed: %v", err)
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
			"module": "System [Settings]",
			"target_entity": "Global POS Config",
			"keys": auditKeys,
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
	h.hub.BroadcastSettingsUpdated(broadcastPayload)

	updatedSettings, err := h.db.GetSettingsScoped(scopeWorkspace)
	if err == nil {
		updatedSettings["workspace_scope"] = scopeWorkspace
		updatedSettings["is_global_view"] = scopeWorkspace == ""
		return c.JSON(fiber.Map{
			"status": "success",
			"workspace_scope": scopeWorkspace,
			"settings": updatedSettings,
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

	return c.JSON(fiber.Map{
		"success": true,
		"enabled": req.Enabled,
	})
}

func (h *SettingsHandler) TriggerSyncNow(c *fiber.Ctx) error {
	if !h.db.IsSyncEnabled() {
		return c.Status(fiber.StatusForbidden).JSON(fiber.Map{"error": "Cloud synchronization is disabled. Please enable it first."})
	}

	err := h.db.TriggerImmediateSync()
	if err != nil {
		log.Printf("[SYNC-HANDLER] Error triggering manual sync: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to trigger sync"})
	}

	return c.JSON(fiber.Map{
		"success": true,
		"message": "Cloud sync triggered successfully in the background",
	})
}

func (h *SettingsHandler) LaunchCFD(c *fiber.Ctx) error {
	host := c.Hostname()
	url := fmt.Sprintf("http://%s/?fresh=1#/cfd", host)

	var launched bool
	if runtime.GOOS == "windows" {
		// Critical fix: `start` needs an empty title string "" as its first argument;
		// otherwise it treats "chrome" as the window title and the flags are ignored.
		// --kiosk <URL> (URL as positional arg, not --app=) is the most reliable
		// combination for completely suppressing the title bar AND the URL bar.
		chromeCmd := exec.Command("cmd", "/c", "start", "", "chrome",
			"--kiosk",
			"--no-first-run",
			"--disable-infobars",
			"--disable-translate",
			"--disable-features=TranslateUI",
			"--overscroll-history-navigation=0",
			url,
		)
		if err := chromeCmd.Start(); err == nil {
			launched = true
		}
		if !launched {
			// Chrome not found — try Edge with the same reliable flags
			edgeCmd := exec.Command("cmd", "/c", "start", "", "msedge",
				"--kiosk",
				"--no-first-run",
				"--disable-infobars",
				"--disable-translate",
				"--disable-features=TranslateUI",
				"--overscroll-history-navigation=0",
				url,
			)
			if edgeErr := edgeCmd.Start(); edgeErr != nil {
				return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": edgeErr.Error()})
			}
		}
	} else if runtime.GOOS == "darwin" {
		cmd := exec.Command("open", "-a", "Google Chrome", "--args",
			"--kiosk", "--no-first-run", "--disable-infobars", url)
		if err := cmd.Start(); err != nil {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
		}
	} else {
		cmd := exec.Command("google-chrome",
			"--kiosk", "--no-first-run", "--disable-infobars", url)
		if err := cmd.Start(); err != nil {
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": err.Error()})
		}
	}

	return c.JSON(fiber.Map{"success": true, "message": "CFD launched in Kiosk Mode"})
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
