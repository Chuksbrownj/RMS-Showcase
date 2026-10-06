package server

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/valyala/fasthttp"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/middleware"
)

type DiagnosticHandler struct {
	db database.DB
}

func NewDiagnosticHandler(db database.DB) *DiagnosticHandler {
	return &DiagnosticHandler{db: db}
}

type factoryResetRequest struct {
	Pin         string `json:"pin"`
	WorkspaceID string `json:"workspace_id"`
}

func (h *DiagnosticHandler) FactoryReset(c *fiber.Ctx) error {
	scope := middleware.GetScope(c)
	if scope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Unauthorized"})
	}

	var req factoryResetRequest
	if err := json.Unmarshal(c.Body(), &req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request payload: " + err.Error()})
	}

	wsUpper := strings.ToUpper(strings.TrimSpace(req.WorkspaceID))
	if wsUpper == "" || wsUpper == "ALL" {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{
			"error": "workspace_id is required and must be a specific workspace (e.g. RESTAURANT or BAR_GRILL). Global wipes are not permitted.",
		})
	}

	c.Set("Content-Type", "application/x-ndjson")
	c.Set("Transfer-Encoding", "chunked")

	// Pre-extract context values since the stream writer runs detached from c.Locals context
	var syncURLStr, syncTokenStr string
	if val := c.Locals("sync_url"); val != nil {
		syncURLStr = val.(string)
	}
	if val := c.Locals("sync_token"); val != nil {
		syncTokenStr = val.(string)
	}

	c.Context().SetBodyStreamWriter(fasthttp.StreamWriter(func(w *bufio.Writer) {
		sendEvent := func(status, message string) {
			b, _ := json.Marshal(map[string]string{"status": status, "message": message})
			w.Write(b)
			w.WriteByte('\n')
			w.Flush()
			time.Sleep(500 * time.Millisecond) // Artificial delay for UI readability
		}

		sendEvent("progress", "Validating PIN...")
		manager, err := h.db.AuthenticateManagerByPin(req.Pin)
		if err != nil {
			sendEvent("error", "Invalid PIN provided")
			return
		}

		h.db.PauseSyncWorker()
		defer h.db.ResumeSyncWorker()

		sendEvent("progress", "Wiping data from Cloudflare (Cloud)...")
		if syncURLStr != "" {
			cloudWipeURL := fmt.Sprintf("%s/sync/wipe_workspace_data", strings.TrimRight(syncURLStr, "/"))
			cloudBody := fmt.Sprintf(`{"workspace_id": "%s"}`, wsUpper)

			cloudReq, err := http.NewRequest("POST", cloudWipeURL, strings.NewReader(cloudBody))
			if err != nil {
				log.Printf("[DANGER] Failed to build cloud wipe request: %v", err)
				sendEvent("error", "Failed to build cloud wipe request")
				return
			}
			cloudReq.Header.Set("Content-Type", "application/json")
			if syncTokenStr != "" {
				cloudReq.Header.Set("Authorization", fmt.Sprintf("Bearer %s", syncTokenStr))
			}

			client := &http.Client{}
			cloudResp, err := client.Do(cloudReq)
			if err != nil {
				log.Printf("[DANGER] Cloud wipe network error: %v", err)
				sendEvent("error", "Failed to clear cloud data. Local wipe aborted to prevent data repopulation.")
				return
			}
			defer cloudResp.Body.Close()
			respBody, _ := io.ReadAll(cloudResp.Body)

			if cloudResp.StatusCode < 200 || cloudResp.StatusCode >= 300 {
				log.Printf("[DANGER] Cloud wipe rejected (status %d): %s", cloudResp.StatusCode, string(respBody))
				sendEvent("error", fmt.Sprintf("Failed to clear cloud data (status %d). Local wipe aborted.", cloudResp.StatusCode))
				return
			}
			log.Printf("[DANGER] Cloud wipe confirmed for workspace %s", wsUpper)
		} else {
			syncPayload := fmt.Sprintf(`{"command": "WIPE_WORKSPACE_DATA", "workspace_id": "%s"}`, wsUpper)
			if err := h.db.EnqueueSyncOperation("wipe_workspace_data", "INSERT", syncPayload); err != nil {
				log.Printf("[DANGER] Failed to enqueue cloud wipe: %v", err)
				sendEvent("error", "Failed to queue cloud wipe")
				return
			}
		}

		sendEvent("progress", "Wiping local database...")
		if err := h.db.WipeWorkspaceData(wsUpper); err != nil {
			log.Printf("[DANGER] Failed to wipe local workspace data for %s: %v", wsUpper, err)
			sendEvent("error", "Failed to wipe local database")
			return
		}

		log.Printf("[DANGER] %s performed a scoped workspace wipe for workspace: %s", manager.Name, wsUpper)
		sendEvent("complete", "Wipe complete.")
	}))

	return nil
}

func (h *DiagnosticHandler) PurgeGhosts(c *fiber.Ctx) error {
	scope := middleware.GetScope(c)
	if scope == nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Unauthorized"})
	}

	var req factoryResetRequest
	if err := json.Unmarshal(c.Body(), &req); err != nil {
		return c.Status(fiber.StatusBadRequest).JSON(fiber.Map{"error": "Invalid request payload: " + err.Error()})
	}

	// Verify PIN
	manager, err := h.db.AuthenticateManagerByPin(req.Pin)
	if err != nil {
		return c.Status(fiber.StatusUnauthorized).JSON(fiber.Map{"error": "Invalid PIN provided"})
	}

	h.db.PauseSyncWorker()
	defer h.db.ResumeSyncWorker()

	// 1. Send sync deletion command so Cloudflare D1 mirrors this locally
	// We'll queue a specific command that the cloud can interpret, or fallback to standard delete
	syncPayload := `{"command": "PURGE_GHOST_DATA"}`
	if err := h.db.EnqueueSyncOperation("system", "DELETE", syncPayload); err != nil {
		log.Printf("[DANGER] Failed to enqueue ghost purge sync: %v", err)
	}

	// 2. Perform local hard delete
	if err := h.db.PurgeGhostData(); err != nil {
		log.Printf("[DANGER] Failed to purge local ghost data: %v", err)
		return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{"error": "Failed to purge local database"})
	}

	log.Printf("[DANGER] %s performed a hard purge of all ghost data", manager.Name)
	return c.JSON(fiber.Map{
		"status":  "ok",
		"message": "Ghost records successfully purged from local cache and queued for cloud deletion.",
	})
}
