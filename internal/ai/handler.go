package ai

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

const (
	bridgeBaseURL   = "http://127.0.0.1:8788"
	bridgeSessionID = "default_restaurant_line"
)

// bridgeClient always has a timeout. The default http.Client would hang
// forever if the bridge accepted the connection and then stalled, which is how
// the AI watchdog silently died on 2026-10-02.
var bridgeClient = &http.Client{Timeout: 15 * time.Second}

type AIHandler struct {
	db database.DB
	// Optional: lets a WhatsApp connect/disconnect push straight to open UIs.
	hub *wshub.Hub
}

func NewAIHandler(db database.DB, hubs ...*wshub.Hub) *AIHandler {
	h := &AIHandler{db: db}
	if len(hubs) > 0 {
		h.hub = hubs[0]
	}
	return h
}

// RecordOutgoing records a message that was sent out through the WhatsApp
// bridge (AI reply or agent-initiated send) so the dashboard transcript shows
// everything. Called by the bridge after a successful send.
func (h *AIHandler) RecordOutgoing(c *fiber.Ctx) error {
	var req models.AIOutgoingRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid payload"})
	}

	phone := strings.Split(req.To, "@")[0]
	phone = strings.Split(phone, ":")[0]
	phone = strings.TrimPrefix(phone, "+")

	// Skip echoes of messages the dashboard itself sent — those were already
	// recorded by SendMessage with source "staff".
	if req.Source == "staff" {
		return c.JSON(fiber.Map{"ok": true, "recorded": false})
	}

	id := req.MessageID
	if id == "" {
		id = fmt.Sprintf("out_%s_%d", phone, time.Now().UnixNano())
	}
	_, _ = h.db.RawDB().Exec(`
		INSERT OR IGNORE INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES (?, ?, 1, ?, ?)`,
		id, phone, req.Text, req.Timestamp)

	// Ensure conversation exists and update latest message
	_, _ = h.db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, jid)
		VALUES (?, '', 'AI_HANDLING', ?, ?, ?)
		ON CONFLICT(phone) DO UPDATE SET
			last_message_text = excluded.last_message_text,
			last_message_at = excluded.last_message_at,
			updated_at = unixepoch()`,
		phone, req.Text, req.Timestamp, req.To)

	log.Printf("[AI] outgoing (source=%s) recorded for %s", req.Source, phone)

	return c.JSON(fiber.Map{"ok": true, "recorded": true})
}

// Intercept incoming messages from Baileys bridge
func (h *AIHandler) HandleIncomingMessage(c *fiber.Ctx) error {
	var req models.AIIncomingRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid payload"})
	}

	phone := strings.Split(req.From, "@")[0]
	phone = strings.Split(phone, ":")[0]
	phone = strings.TrimPrefix(phone, "+")

	custName := strings.TrimSpace(req.Name)

	// Get or create conversation
	var state string
	err := h.db.RawDB().QueryRow("SELECT handling_state FROM ai_conversations WHERE phone = ?", phone).Scan(&state)
	if err == sql.ErrNoRows {
		state = "AI_HANDLING"
		if _, insErr := h.db.RawDB().Exec(`
			INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, jid)
			VALUES (?, ?, ?, ?, ?, ?)`,
			phone, custName, state, req.Text, req.Timestamp, req.From); insErr != nil {
			log.Printf("[AI] HandleIncomingMessage: failed to create conversation for %s: %v", phone, insErr)
		}
	} else if err == nil {
		if _, updErr := h.db.RawDB().Exec(`
			UPDATE ai_conversations 
			SET last_message_text = ?, 
			    last_message_at = ?, 
			    updated_at = unixepoch(), 
			    jid = ?,
			    customer_name = CASE WHEN (customer_name = '' OR customer_name = phone) AND ? != '' THEN ? ELSE customer_name END
			WHERE phone = ?`,
			req.Text, req.Timestamp, req.From, custName, custName, phone); updErr != nil {
			log.Printf("[AI] HandleIncomingMessage: failed to update conversation %s: %v", phone, updErr)
		}
	} else {
		log.Printf("[AI] HandleIncomingMessage: state lookup failed for %s: %v", phone, err)
	}

	// Insert message
	if _, insErr := h.db.RawDB().Exec(`
		INSERT OR IGNORE INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES (?, ?, 0, ?, ?)`,
		req.MessageID, phone, req.Text, req.Timestamp); insErr != nil {
		log.Printf("[AI] HandleIncomingMessage: failed to store message %s from %s: %v", req.MessageID, phone, insErr)
	}

	log.Printf("[AI] incoming from %s (state=%s, id=%s)", phone, state, req.MessageID)

	if h.hub != nil {
		h.hub.BroadcastNotification(models.Notification{
			ID:            fmt.Sprintf("wa_%d", time.Now().UnixNano()),
			Type:          "whatsapp",
			Message:       fmt.Sprintf("WhatsApp message from %s: %s", phone, req.Text),
			TargetID:      phone,
			ActionContext: "view_ai",
			Severity:      "INFO",
		}, "")
	}

	return c.JSON(fiber.Map{"handling": state})
}

func (h *AIHandler) GetConversations(c *fiber.Ctx) error {
	rows, err := h.db.RawDB().Query(`
		SELECT 
			phone, 
			COALESCE(customer_name, ''), 
			COALESCE(handling_state, 'AI_HANDLING'), 
			COALESCE(workspace_id, ''), 
			COALESCE(linked_order_id, ''), 
			COALESCE(last_message_text, ''), 
			COALESCE(last_message_at, 0),
			COALESCE(jid, '')
		FROM ai_conversations 
		ORDER BY last_message_at DESC`)
	if err != nil {
		log.Printf("[AI] GetConversations query error: %v", err)
		return c.Status(500).JSON(fiber.Map{"error": err.Error()})
	}
	defer rows.Close()

	convos := make([]models.AIConversation, 0)
	for rows.Next() {
		var conv models.AIConversation
		if err := rows.Scan(&conv.Phone, &conv.CustomerName, &conv.HandlingState, &conv.WorkspaceID, &conv.LinkedOrderID, &conv.LastMessageText, &conv.LastMessageAt, &conv.JID); err != nil {
			log.Printf("[AI] GetConversations scan error: %v", err)
			continue
		}
		convos = append(convos, conv)
	}
	return c.JSON(convos)
}

func (h *AIHandler) GetMessages(c *fiber.Ctx) error {
	phone := strings.Split(c.Params("phone"), ":")[0]
	phone = strings.TrimPrefix(phone, "+")

	rows, err := h.db.RawDB().Query(`
		SELECT 
			id, 
			phone, 
			is_from_me, 
			COALESCE(text, ''), 
			COALESCE(timestamp, 0) 
		FROM ai_messages 
		WHERE phone = ? OR phone = ? OR phone = ?
		ORDER BY timestamp ASC`, phone, "+"+phone, phone+"@s.whatsapp.net")
	if err != nil {
		log.Printf("[AI] GetMessages query error: %v", err)
		return c.Status(500).JSON(fiber.Map{"error": err.Error()})
	}
	defer rows.Close()

	msgs := make([]models.AIMessage, 0)
	for rows.Next() {
		var m models.AIMessage
		if err := rows.Scan(&m.ID, &m.Phone, &m.IsFromMe, &m.Text, &m.Timestamp); err != nil {
			log.Printf("[AI] GetMessages scan error: %v", err)
			continue
		}
		msgs = append(msgs, m)
	}
	return c.JSON(msgs)
}

func (h *AIHandler) SetHandlingState(c *fiber.Ctx) error {
	phone := strings.Split(c.Params("phone"), ":")[0]
	phone = strings.TrimPrefix(phone, "+")

	var req struct {
		State string `json:"state"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid payload"})
	}

	if req.State != "AI_HANDLING" && req.State != "STAFF_HANDLING" && req.State != "RESOLVED" {
		return c.Status(400).JSON(fiber.Map{"error": "invalid state"})
	}

	_, err := h.db.RawDB().Exec("UPDATE ai_conversations SET handling_state = ?, updated_at = unixepoch() WHERE phone = ?", req.State, phone)
	if err != nil {
		return c.Status(500).JSON(fiber.Map{"error": err.Error()})
	}

	return c.JSON(fiber.Map{"ok": true, "state": req.State})
}

func (h *AIHandler) SendMessage(c *fiber.Ctx) error {
	phone := strings.Split(c.Params("phone"), ":")[0]
	phone = strings.TrimPrefix(phone, "+")
	var req struct {
		Text string `json:"text"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid payload"})
	}
	if strings.TrimSpace(req.Text) == "" {
		return c.Status(400).JSON(fiber.Map{"error": "message text is required"})
	}

	// Route the reply to the JID the customer actually writes from. Contacts
	// on newer WhatsApp accounts send from an @lid JID, and the digits-only
	// @s.whatsapp.net address is NOT deliverable for them — replies silently
	// vanish. The exact incoming JID is stored by HandleIncomingMessage.
	var jid string
	jidErr := h.db.RawDB().QueryRow("SELECT jid FROM ai_conversations WHERE phone = ?", phone).Scan(&jid)
	if jidErr != nil && jidErr != sql.ErrNoRows {
		log.Printf("[AI] SendMessage: could not resolve jid for %s: %v", phone, jidErr)
	}
	target := strings.TrimSpace(jid)
	// Never broadcast into a group: conversations keyed by participant digits
	// must go to the individual, so a stale group JID falls back to direct.
	if target == "" || strings.HasSuffix(target, "@g.us") {
		if target != "" {
			log.Printf("[AI] SendMessage: %s has stale group jid %q; falling back to direct", phone, target)
		}
		target = phone + "@s.whatsapp.net"
	}

	// Dispatch to bridge FIRST and only record on success. The previous order
	// (write the row, then discard the bridge response) meant a staff message
	// showed as sent in the dashboard even when the bridge was down or the
	// session was disconnected, and the customer never received it.
	// `source: staff` makes the bridge's send-report a no-op so the message
	// isn't recorded twice.
	payload := map[string]string{"to": target, "text": req.Text, "source": "staff"}
	payloadBytes, _ := json.Marshal(payload)

	bridgeURL := fmt.Sprintf("http://127.0.0.1:8788/sessions/%s/send", bridgeSessionID)
	resp, err := bridgeClient.Post(bridgeURL, "application/json", bytes.NewBuffer(payloadBytes))
	if err != nil {
		log.Printf("[AI] SendMessage: BRIDGE UNREACHABLE for %s -> %s: %v", phone, target, err)
		return c.Status(502).JSON(fiber.Map{
			"error":   "WhatsApp bridge unreachable — message was NOT sent",
			"details": err.Error(),
		})
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		log.Printf("[AI] SendMessage: BRIDGE REJECTED send for %s -> %s (status %d): %s", phone, target, resp.StatusCode, string(body))
		return c.Status(502).JSON(fiber.Map{
			"error":   fmt.Sprintf("WhatsApp bridge rejected the message (status %d) — it was NOT sent", resp.StatusCode),
			"details": string(body),
		})
	}

	// Prefer the real WhatsApp message id so the transcript links up.
	var ack struct {
		OK        bool   `json:"ok"`
		MessageID string `json:"messageId"`
	}
	_ = json.Unmarshal(body, &ack)
	id := ack.MessageID
	if id == "" {
		id = fmt.Sprintf("msg_%s_%d", phone, time.Now().UnixNano())
	}

	if _, err := h.db.RawDB().Exec(`
		INSERT OR IGNORE INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES (?, ?, 1, ?, unixepoch())`,
		id, phone, req.Text); err != nil {
		log.Printf("[AI] SendMessage: delivered to %s but failed to record transcript row: %v", target, err)
	}

	if _, err := h.db.RawDB().Exec(`
		UPDATE ai_conversations SET last_message_text = ?, last_message_at = unixepoch(), updated_at = unixepoch() WHERE phone = ?`,
		req.Text, phone); err != nil {
		log.Printf("[AI] SendMessage: delivered to %s but failed to update conversation: %v", target, err)
	}

	return c.JSON(fiber.Map{"ok": true, "messageId": id, "delivered_to": target})
}

// BridgeLog receives diagnostics forwarded by the Node/Baileys bridge. The AI
// agent binary is prebuilt and keeps its errors to itself, so the bridge is
// our only window into why the AI went quiet; this lands it in rms_server.log.
func (h *AIHandler) BridgeLog(c *fiber.Ctx) error {
	var req struct {
		Component string `json:"component"`
		Level     string `json:"level"`
		Message   string `json:"message"`
		Error     string `json:"error"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid payload"})
	}

	component := req.Component
	if component == "" {
		component = "whatsapp_bridge"
	}

	switch req.Level {
	case "error":
		log.Printf("[AI][%s] %s | %s", component, req.Message, req.Error)
	case "warn":
		log.Printf("[AI][%s] WARN %s | %s", component, req.Message, req.Error)
	default:
		log.Printf("[AI][%s] %s", component, req.Message)
	}
	return c.JSON(fiber.Map{"ok": true})
}

// GetSessionStatus never fails the request. If the bridge is down we report
// that as a normal state ("bridge_unreachable") with HTTP 200 instead of a
// 500: this endpoint is polled every few seconds by the UI, and a hard error
// here just produces an endless stream of console errors while telling the
// user nothing useful.
func (h *AIHandler) GetSessionStatus(c *fiber.Ctx) error {
	id := c.Params("id")

	unreachable := func(reason string) error {
		log.Printf("[AI] GetSessionStatus: bridge unreachable for %s: %s", id, reason)
		return c.JSON([]interface{}{
			map[string]interface{}{
				"business_id": id,
				"status":      "bridge_unreachable",
				"qr_text":     nil,
				"phoneNumber": nil,
				"detail":      "The WhatsApp bridge is restarting. This usually clears within a minute.",
			},
		})
	}

	resp, err := bridgeClient.Get(fmt.Sprintf("%s/sessions/%s/status", bridgeBaseURL, id))
	if err != nil {
		return unreachable(err.Error())
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return unreachable(fmt.Sprintf("status %d: %s", resp.StatusCode, string(body)))
	}

	var data map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		return unreachable("invalid bridge response: " + err.Error())
	}

	// Format to match what frontend expects (an array of status objects)
	statusStr, _ := data["status"].(string)
	if statusStr == "closed" {
		statusStr = "close"
	}
	if statusStr == "unstable" {
		// The bridge gave up reconnecting — the saved login is almost certainly
		// dead (WhatsApp 401). Say so plainly so the UI can prompt a re-link
		// instead of leaving staff staring at a blank panel.
		statusStr = "needs_relink"
	}

	return c.JSON([]interface{}{
		map[string]interface{}{
			"business_id":      id,
			"status":           statusStr,
			"qr_text":          data["qr_text"],
			"phoneNumber":      data["phoneNumber"],
			"manuallyDisabled": data["manuallyDisabled"],
			"needsRelink":      data["needsRelink"],
			"recentDrops":      data["recentDrops"],
		},
	})
}

func (h *AIHandler) StartSession(c *fiber.Ctx) error {
	id := c.Params("id")
	// clear=1 marks this as a deliberate human "Connect" so the bridge cancels
	// any earlier manual disconnect. The AI agent calls the same endpoint
	// without it, and is therefore never allowed to undo a disconnect.
	resp, err := bridgeClient.Post(fmt.Sprintf("%s/sessions/%s/start?clear=1", bridgeBaseURL, id), "application/json", nil)
	if err != nil {
		// 503 + a human-readable reason: the UI shows this verbatim and backs
		// off, instead of logging a raw 500 every few seconds.
		log.Printf("[AI] StartSession: bridge unreachable for %s: %v", id, err)
		return c.Status(503).JSON(fiber.Map{
			"status": "bridge_unreachable",
			"error":  "The WhatsApp bridge is restarting. Please try again in a moment.",
		})
	}
	defer resp.Body.Close()

	var data map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		log.Printf("[AI] StartSession: invalid bridge response for %s: %v", id, err)
		return c.Status(500).JSON(fiber.Map{"error": "invalid bridge response"})
	}

	log.Printf("[AI] StartSession: %s -> %v", id, data["status"])
	return c.JSON(data)
}

// LogoutSession disconnects the WhatsApp number on request — used when the
// restaurant changes number. The bridge unlinks the device, deletes the saved
// credentials and drops a marker so auto-start does not reconnect the old
// number on the next launch; the next explicit Connect shows a fresh QR.
func (h *AIHandler) LogoutSession(c *fiber.Ctx) error {
	id := c.Params("id")

	resp, err := bridgeClient.Post(fmt.Sprintf("%s/sessions/%s/logout", bridgeBaseURL, id), "application/json", nil)
	if err != nil {
		log.Printf("[AI] LogoutSession: BRIDGE UNREACHABLE for %s: %v", id, err)
		return c.Status(502).JSON(fiber.Map{
			"error":   "WhatsApp bridge unreachable — the number was NOT disconnected",
			"details": err.Error(),
		})
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		log.Printf("[AI] LogoutSession: bridge rejected disconnect for %s (status %d): %s", id, resp.StatusCode, string(body))
		return c.Status(502).JSON(fiber.Map{
			"error":   fmt.Sprintf("WhatsApp bridge rejected the disconnect (status %d)", resp.StatusCode),
			"details": string(body),
		})
	}

	var ack struct {
		OK               bool   `json:"ok"`
		PreviousPhone    string `json:"previousPhone"`
		ManuallyDisabled bool   `json:"manuallyDisabled"`
	}
	_ = json.Unmarshal(body, &ack)

	log.Printf("[AI] LogoutSession: %s DISCONNECTED by user (was %q); auto-start disabled until reconnected",
		id, ack.PreviousPhone)

	// Tell any connected UI straight away so the button state updates without
	// the user having to refresh.
	if h.hub != nil {
		h.hub.BroadcastSettingsUpdated(fiber.Map{
			"whatsapp_connected":       false,
			"whatsapp_session":         id,
			"whatsapp_manuallyDisable": ack.ManuallyDisabled,
		})
	}

	return c.JSON(fiber.Map{
		"ok":               true,
		"disconnected":     true,
		"previousPhone":    ack.PreviousPhone,
		"manuallyDisabled": ack.ManuallyDisabled,
	})
}
