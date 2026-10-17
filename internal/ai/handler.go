package ai

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

// bridgeBaseURL is a var, not a const, purely so tests can point it at a stub
// bridge. The read-receipt and send paths are the two places where a mistake
// means a customer is told the wrong thing, and neither can be exercised
// without a socket to talk to.
var bridgeBaseURL = "http://127.0.0.1:8788"

const bridgeSessionID = "default_restaurant_line"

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

	// The assistant quotes the order number in its confirmation — we put it
	// there — so the transcript is where the order can be recovered from.
	//
	// The order request itself carries no phone number, so there is no other way
	// to tie a WhatsApp order to the guest who placed it. Without this, staff
	// looking at a chat can see that an order was mentioned but not what was
	// ordered, what it came to, or whether it was paid — which is the whole
	// reason to open the transcript.
	h.linkOrdersInMessage(phone, req.Text)

	// Did the assistant just hand this guest to a person?
	if reason, handed := handoverReason(req.Text); handed {
		h.raiseHandover(phone, reason)
	}

	return c.JSON(fiber.Map{"ok": true, "recorded": true})
}

// orderIDPattern finds candidates in the assistant's own wording. Every hit is
// then checked against the orders table, so a false positive costs a query and
// nothing else.
var orderIDPattern = regexp.MustCompile(`\b[A-Z0-9]{6}\b`)

// linkOrdersInMessage records any real order whose number appears in text.
//
// It is idempotent: the assistant quotes the same order number more than once
// (the confirmation, then "any questions about YOEZJM?"), and re-recording must
// not duplicate the guest's history.
func (h *AIHandler) linkOrdersInMessage(phone, text string) {
	if strings.TrimSpace(text) == "" {
		return
	}

	seen := map[string]bool{}
	for _, candidate := range orderIDPattern.FindAllString(strings.ToUpper(text), -1) {
		if seen[candidate] {
			continue
		}
		seen[candidate] = true

		var orderID, workspace, status string
		var total float64
		err := h.db.RawDB().QueryRow(`
			SELECT order_id, COALESCE(workspace_id, ''), COALESCE(status, ''), COALESCE(total, 0)
			FROM orders WHERE order_id = ?`, candidate).
			Scan(&orderID, &workspace, &status, &total)
		if err != nil {
			continue // not an order number, just six capitals
		}

		if _, err := h.db.RawDB().Exec(`
			INSERT OR IGNORE INTO ai_conversation_orders
				(phone, order_id, workspace_id, total, status, linked_at)
			VALUES (?, ?, ?, ?, ?, ?)`,
			phone, orderID, workspace, total, status, time.Now().Unix()); err != nil {
			log.Printf("[AI] linkOrdersInMessage: %s -> %s: %v", phone, orderID, err)
			continue
		}

		// Keep the conversation's denormalised pointer in step, for the
		// dashboard and for anything already reading linked_order_id.
		if _, err := h.db.RawDB().Exec(`
			UPDATE ai_conversations
			SET linked_order_id = ?, updated_at = unixepoch()
			WHERE phone = ?`, orderID, phone); err != nil {
			log.Printf("[AI] linkOrdersInMessage pointer update %s: %v", phone, err)
		}

		log.Printf("[AI] conversation %s linked to order %s (%s, %s, %.2f)",
			phone, orderID, workspace, status, total)
	}
}

// handoverPhrases are the ways an assistant says "a human has to do this now".
//
// The assistant cannot take a payment, cannot carry a tray and cannot resolve a
// complaint. When it tells a guest that, a member of staff is now on the hook —
// and until something is done about it the guest is sitting there waiting. The
// phrase list is the only signal available: the agent is a compiled binary we
// cannot change to raise a flag itself, so its own wording is what we read.
//
// These are deliberately about a PERSON acting, not about the kitchen working.
// "Our team is working on it" is routine; "a member of staff will come to your
// table" is a request for someone to walk over.
var handoverPhrases = []string{
	"take payment",
	"payment is taken",
	"payment will be taken",
	"payment taken by",
	"member of staff",
	"staff member",
	"our staff",
	"staff will",
	"cashier",
	"pay at the table",
	"come to your table",
	"i'll have someone",
	"i will have someone",
	"transfer you",
	"speak to someone",
	"human colleague",
}

// handoverReason reports whether text hands the conversation to a person, and
// what they are being asked to do.
func handoverReason(text string) (string, bool) {
	t := strings.ToLower(text)
	for _, p := range handoverPhrases {
		if strings.Contains(t, p) {
			if strings.Contains(t, "payment") || strings.Contains(t, "pay ") {
				return "Assistant asked a staff member to take payment", true
			}
			return "Assistant asked for a staff member", true
		}
	}
	return "", false
}

// raiseHandover flags a conversation as needing a person and pushes a
// notification, so the request is seen even if nobody has the screen open.
//
// An upsert, not an update: a handover can be raised for a guest the transcript
// has never recorded — someone walks in, is upset, and needs a manager — and an
// UPDATE that matches no row would silently drop it.
func (h *AIHandler) raiseHandover(phone, reason string) {
	now := time.Now().Unix()
	if _, err := h.db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, needs_handover, handover_reason, handover_at)
		VALUES (?, '', 'AI_HANDLING', '', ?, 1, ?, ?)
		ON CONFLICT(phone) DO UPDATE SET
			needs_handover = 1,
			handover_reason = excluded.handover_reason,
			handover_at = excluded.handover_at,
			updated_at = unixepoch()`,
		phone, now, reason, now); err != nil {
		log.Printf("[AI] raiseHandover failed for %s: %v", phone, err)
		return
	}
	log.Printf("[AI] HANDOVER RAISED for %s — %s", phone, reason)

	if h.hub != nil {
		h.hub.BroadcastNotification(models.Notification{
			ID:            fmt.Sprintf("wa_handover_%d", time.Now().UnixNano()),
			Type:          "whatsapp",
			Message:       fmt.Sprintf("WhatsApp: %s needs a staff member — %s", phone, reason),
			TargetID:      phone,
			ActionContext: "view_ai",
			Severity:      "WARNING",
		}, "")
	}
}

// ClearHandover is staff saying "I have got this one".
func (h *AIHandler) ClearHandover(c *fiber.Ctx) error {
	phone := strings.TrimPrefix(strings.Split(c.Params("phone"), ":")[0], "+")

	if _, err := h.db.RawDB().Exec(`
		UPDATE ai_conversations
		SET needs_handover = 0,
		    handover_reason = '',
		    handover_at = 0,
		    updated_at = unixepoch()
		WHERE phone = ?`, phone); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": err.Error()})
	}
	log.Printf("[AI] handover acknowledged for %s", phone)
	return c.JSON(fiber.Map{"ok": true, "phone": phone, "needs_handover": false})
}

// RaiseHandover lets the assistant (or any client) flag a conversation
// explicitly, for cases the wording cannot reveal — a guest in distress, a
// complaint, a table that needs looking at.
func (h *AIHandler) RaiseHandover(c *fiber.Ctx) error {
	phone := strings.TrimPrefix(strings.Split(c.Params("phone"), ":")[0], "+")

	var req struct {
		Reason string `json:"reason"`
	}
	_ = c.BodyParser(&req)
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		reason = "Assistant asked for a staff member"
	}

	h.raiseHandover(phone, reason)
	return c.JSON(fiber.Map{"ok": true, "phone": phone, "needs_handover": true, "handover_reason": reason})
}

// Intercept incoming messages from Baileys bridge
func (h *AIHandler) HandleIncomingMessage(c *fiber.Ctx) error {
	var req models.AIIncomingRequest
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid payload"})
	}

	// Status/story updates are not customer conversations. The bridge already
	// drops them; this is the second gate, because a status that slips through
	// would create a phantom conversation and make the AI reply to nobody.
	if isWhatsAppStatusJID(req.From) {
		log.Printf("[AI] ignored WhatsApp status update from %s", req.From)
		return c.JSON(fiber.Map{"handling": "IGNORED_STATUS", "reason": "status_update"})
	}

	// Group chats are not customer conversations and must not be recorded, let
	// alone answered. The bridge drops them first; this is the gate that holds
	// even if it is bypassed.
	if isWhatsAppGroupJID(req.From) {
		log.Printf("[AI] ignored WhatsApp group message from %s", req.From)
		return c.JSON(fiber.Map{"handling": "IGNORED_GROUP", "reason": "group_chat"})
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
	// Anything waiting on a person sorts to the top of the list. The whole point
	// of raising the flag is that it gets seen, and a request buried under a
	// screenful of quiet conversations is not seen.
	rows, err := h.db.RawDB().Query(`
		SELECT
			phone,
			COALESCE(customer_name, ''),
			COALESCE(handling_state, 'AI_HANDLING'),
			COALESCE(workspace_id, ''),
			COALESCE(linked_order_id, ''),
			COALESCE(last_message_text, ''),
			COALESCE(last_message_at, 0),
			COALESCE(jid, ''),
			COALESCE(needs_handover, 0),
			COALESCE(handover_reason, ''),
			COALESCE(handover_at, 0)
		FROM ai_conversations
		WHERE LOWER(COALESCE(jid, '')) NOT LIKE '%@g.us'
		  AND LOWER(COALESCE(jid, '')) NOT LIKE '%@newsletter'
		  AND NOT (
			length(phone) >= 15
			AND phone GLOB '120363*'
			AND phone NOT GLOB '*[^0-9]*'
		  )
		ORDER BY needs_handover DESC, last_message_at DESC`)
	if err != nil {
		log.Printf("[AI] GetConversations query error: %v", err)
		return c.Status(500).JSON(fiber.Map{"error": err.Error()})
	}
	defer rows.Close()

	convos := make([]models.AIConversation, 0)
	for rows.Next() {
		var conv models.AIConversation
		var handover int
		if err := rows.Scan(&conv.Phone, &conv.CustomerName, &conv.HandlingState, &conv.WorkspaceID, &conv.LinkedOrderID, &conv.LastMessageText, &conv.LastMessageAt, &conv.JID, &handover, &conv.HandoverReason, &conv.HandoverAt); err != nil {
			log.Printf("[AI] GetConversations scan error: %v", err)
			continue
		}
		conv.NeedsHandover = handover != 0
		convos = append(convos, conv)
	}

	// Attach what each guest has ordered. One extra query for the whole page
	// rather than one per row — this list is polled every three seconds.
	attachOrderHistory(h.db, convos)

	return c.JSON(convos)
}

// AIConversationOrder lives in models — it is part of the conversation payload
// the dashboard reads.
func attachOrderHistory(db database.DB, convos []models.AIConversation) {
	if len(convos) == 0 {
		return
	}

	phones := make([]string, 0, len(convos))
	for _, c := range convos {
		phones = append(phones, c.Phone)
	}

	placeholders := make([]string, len(phones))
	for i := range phones {
		placeholders[i] = "?"
	}

	rows, err := db.RawDB().Query(`
		SELECT phone, order_id, COALESCE(workspace_id,''), COALESCE(total,0), COALESCE(status,''), COALESCE(linked_at,0)
		FROM ai_conversation_orders
		WHERE phone IN (`+strings.Join(placeholders, ",")+`)
		ORDER BY linked_at DESC`, toAny(phones)...)
	if err != nil {
		log.Printf("[AI] attachOrderHistory: %v", err)
		return
	}
	defer rows.Close()

	byPhone := map[string][]models.AIConversationOrder{}
	for rows.Next() {
		var phone string
		var o models.AIConversationOrder
		if err := rows.Scan(&phone, &o.OrderID, &o.WorkspaceID, &o.Total, &o.Status, &o.LinkedAt); err != nil {
			continue
		}
		byPhone[phone] = append(byPhone[phone], o)
	}

	for i := range convos {
		convos[i].Orders = byPhone[convos[i].Phone]
	}
}

func toAny(ss []string) []any {
	out := make([]any, len(ss))
	for i, s := range ss {
		out[i] = s
	}
	return out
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

	// A person taking the chat IS the answer to a handover request. Leaving the
	// flag lit after someone has taken over would train staff to ignore it.
	if req.State == "STAFF_HANDLING" || req.State == "RESOLVED" {
		if _, err := h.db.RawDB().Exec(`
			UPDATE ai_conversations
			SET needs_handover = 0, handover_reason = '', handover_at = 0
			WHERE phone = ?`, phone); err != nil {
			log.Printf("[AI] clearing handover on takeover for %s: %v", phone, err)
		}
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

// isWhatsAppStatusJID reports whether a JID identifies a Status/story broadcast
// rather than a person. Contacts posting a status must never open a
// conversation, reach the AI, or be answered as if they were a customer.
func isWhatsAppStatusJID(jid string) bool {
	j := strings.ToLower(strings.TrimSpace(jid))
	return j == "status@broadcast" || strings.HasPrefix(j, "status@")
}

// isWhatsAppGroupJID reports whether a JID identifies a group rather than a
// person.
//
// Group traffic is out of scope entirely. This gate exists because Baileys
// reports a group's *participant* as the sender, and this handler keys
// conversations on the sender: a line typed in a group chat would otherwise be
// filed into that person's private thread and answered personally about
// something they said in front of a room. Group JIDs end in "@g.us"; broadcast
// lists and channel posts are group-like and are refused too.
func isWhatsAppGroupJID(jid string) bool {
	j := strings.ToLower(strings.TrimSpace(jid))
	if j == "" {
		return false
	}
	if strings.HasSuffix(j, "@g.us") || strings.HasSuffix(j, "@newsletter") {
		return true
	}
	// A broadcast list reaches many people at once. Status broadcasts are
	// handled by their own gate and are not a group conversation.
	return strings.HasSuffix(j, "@broadcast") && !strings.HasPrefix(j, "status@")
}

// DeleteMessage removes a single message from a conversation transcript.
//
// This is a local delete in the POS transcript only. WhatsApp's own "delete for
// everyone" is a separate protocol and is not attempted — the message stays on
// the customer's phone, which is stated plainly in the response so staff are
// never misled into thinking it was retracted from the customer.
func (h *AIHandler) DeleteMessage(c *fiber.Ctx) error {
	phone := normalizeAIPhone(c.Params("phone"))
	messageID := strings.TrimSpace(c.Params("messageID"))
	if phone == "" || messageID == "" {
		return c.Status(400).JSON(fiber.Map{"error": "phone and message id are required"})
	}

	// Scope the delete to the conversation so one phone's id cannot remove a row
	// that happens to share an id in another transcript.
	res, err := h.db.RawDB().Exec(`DELETE FROM ai_messages WHERE id = ? AND phone = ?`, messageID, phone)
	if err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to delete the message"})
	}
	deleted, _ := res.RowsAffected()
	if deleted == 0 {
		return c.Status(404).JSON(fiber.Map{"error": "message not found"})
	}

	// Keep the conversation's preview honest: it must show the newest surviving
	// message, not the one that was just deleted.
	if err := h.refreshConversationPreview(phone); err != nil {
		log.Printf("[AI] DeleteMessage: could not refresh preview for %s: %v", phone, err)
	}

	log.Printf("[AI] message %s deleted from transcript for %s", messageID, phone)
	return c.JSON(fiber.Map{
		"ok":                   true,
		"deleted":              deleted,
		"deleted_for_everyone": false,
		"note":                 "Removed from the POS transcript only; the message remains on the customer's phone.",
	})
}

// ClearConversation wipes an entire transcript (messages + conversation row).
func (h *AIHandler) ClearConversation(c *fiber.Ctx) error {
	phone := normalizeAIPhone(c.Params("phone"))
	if phone == "" {
		return c.Status(400).JSON(fiber.Map{"error": "phone is required"})
	}

	if _, err := h.db.RawDB().Exec(`DELETE FROM ai_messages WHERE phone = ?`, phone); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to clear the conversation"})
	}
	if _, err := h.db.RawDB().Exec(`DELETE FROM ai_conversations WHERE phone = ?`, phone); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to clear the conversation"})
	}

	log.Printf("[AI] conversation %s cleared", phone)
	return c.JSON(fiber.Map{"ok": true})
}

// refreshConversationPreview re-points the conversation preview at the newest
// surviving message, or drops the conversation once the transcript is empty.
func (h *AIHandler) refreshConversationPreview(phone string) error {
	var text string
	var ts int64
	err := h.db.RawDB().QueryRow(`
		SELECT text, timestamp FROM ai_messages
		WHERE phone = ?
		ORDER BY timestamp DESC, rowid DESC
		LIMIT 1`, phone).Scan(&text, &ts)
	if err == sql.ErrNoRows {
		_, delErr := h.db.RawDB().Exec(`DELETE FROM ai_conversations WHERE phone = ?`, phone)
		return delErr
	}
	if err != nil {
		return err
	}
	_, err = h.db.RawDB().Exec(`
		UPDATE ai_conversations
		SET last_message_text = ?, last_message_at = ?, updated_at = unixepoch()
		WHERE phone = ?`,
		text, ts, phone)
	return err
}

// normalizeAIPhone strips the WhatsApp JID decoration from a route parameter.
func normalizeAIPhone(raw string) string {
	phone := strings.Split(raw, "@")[0]
	phone = strings.Split(phone, ":")[0]
	return strings.TrimPrefix(strings.TrimSpace(phone), "+")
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
