package ai

import (
	"bytes"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/google/uuid"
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
var bridgeClient = &http.Client{Timeout: 50 * time.Second}

type OrderBridge interface {
	DispatchAIOrderToKitchen(order *models.MasterOrder)
	AnnounceOrderChanged(order *models.MasterOrder, reason string)
	GetPaymentLines(workspaceID string) []string
}

type AIHandler struct {
	db database.DB
	// Optional: lets a WhatsApp connect/disconnect push straight to open UIs.
	hub         *wshub.Hub
	orderBridge OrderBridge
}

func (h *AIHandler) SetOrderBridge(ob OrderBridge) {
	h.orderBridge = ob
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
		// If the order is AI_STAGED and staged_order_id was not yet linked
		// (e.g. multiple concurrent chats prevented ResolveGuestForOrder from guessing),
		// attach staged_order_id and order_stage here where the recipient phone is exact.
		if status == string(models.OrderStatusStaged) {
			if _, err := h.db.RawDB().Exec(`
				UPDATE ai_conversations
				SET linked_order_id = ?,
				    staged_order_id = CASE WHEN COALESCE(staged_order_id, '') = '' THEN ? ELSE staged_order_id END,
				    order_stage = CASE WHEN COALESCE(staged_order_id, '') = '' OR COALESCE(order_stage, '') = '' OR order_stage = 'CONFIRMED' THEN 'AWAITING_CHARGES' ELSE order_stage END,
				    workspace_id = CASE WHEN COALESCE(workspace_id, '') = '' AND ? != '' THEN ? ELSE workspace_id END,
				    updated_at = unixepoch()
				WHERE phone = ?`, orderID, orderID, workspace, workspace, phone); err != nil {
				log.Printf("[AI] linkOrdersInMessage staged pointer update %s: %v", phone, err)
			}
		} else {
			if _, err := h.db.RawDB().Exec(`
				UPDATE ai_conversations
				SET linked_order_id = ?, updated_at = unixepoch()
				WHERE phone = ?`, orderID, phone); err != nil {
				log.Printf("[AI] linkOrdersInMessage pointer update %s: %v", phone, err)
			}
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
	realPhone := resolveRealPhone(req.From, req.PhoneNumber)
	if realPhone == "" && req.Text != "" {
		re := regexp.MustCompile(`(?:\+?234|0)[789][01]\d{8}`)
		if m := re.FindString(req.Text); m != "" {
			d := cleanPhoneDigits(m)
			if strings.HasPrefix(d, "0") && len(d) == 11 {
				d = "234" + d[1:]
			}
			if len(d) >= 10 && len(d) <= 15 {
				realPhone = d
			}
		}
	}

	// Get or create conversation matching by phone, real_phone, or jid so that
	// LID and direct phone messages map to the exact same conversation thread.
	var canonicalPhone, state string
	err := h.db.RawDB().QueryRow(`
		SELECT phone, handling_state FROM ai_conversations 
		WHERE phone = ? 
		   OR (real_phone != '' AND (real_phone = ? OR real_phone = ?))
		   OR (jid != '' AND (jid = ? OR jid = ?))
		ORDER BY CASE WHEN phone = ? THEN 0 ELSE 1 END
		LIMIT 1`,
		phone, phone, realPhone, req.From, strings.Split(req.From, ":")[0]+"@s.whatsapp.net", phone).Scan(&canonicalPhone, &state)
	if err == nil && canonicalPhone != "" {
		phone = canonicalPhone
	}
	if err == sql.ErrNoRows {
		state = "AI_HANDLING"
		if _, insErr := h.db.RawDB().Exec(`
			INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at, jid, real_phone)
			VALUES (?, ?, ?, ?, ?, ?, ?)`,
			phone, custName, state, req.Text, req.Timestamp, req.From, realPhone); insErr != nil {
			log.Printf("[AI] HandleIncomingMessage: failed to create conversation for %s: %v", phone, insErr)
		}
	} else if err == nil {
		// real_phone is only ever overwritten with a number we actually know, so a
		// later message that arrives without the metadata cannot erase it.
		if _, updErr := h.db.RawDB().Exec(`
			UPDATE ai_conversations 
			SET last_message_text = ?, 
			    last_message_at = ?, 
			    updated_at = unixepoch(), 
			    jid = ?,
			    real_phone = CASE WHEN ? != '' THEN ? ELSE COALESCE(real_phone, '') END,
			    customer_name = CASE WHEN (customer_name = '' OR customer_name = phone) AND ? != '' THEN ? ELSE customer_name END
			WHERE phone = ?`,
			req.Text, req.Timestamp, req.From, realPhone, realPhone, custName, custName, phone); updErr != nil {
			log.Printf("[AI] HandleIncomingMessage: failed to update conversation %s: %v", phone, updErr)
		}
	} else {
		log.Printf("[AI] HandleIncomingMessage: state lookup failed for %s: %v", phone, err)
	}

	var mediaURL string
	if req.Media != nil && req.Media.Base64 != "" {
		mediaURL = saveIncomingReceipt(req.Media)
	}

	// Check if this conversation is awaiting payment receipt
	var stagedOrderID, orderStage string
	_ = h.db.RawDB().QueryRow("SELECT staged_order_id, order_stage FROM ai_conversations WHERE phone = ?", phone).Scan(&stagedOrderID, &orderStage)
	if mediaURL != "" && stagedOrderID != "" && (orderStage == "AWAITING_PAYMENT" || orderStage == "AWAITING_CHARGES" || orderStage == "") {
		_, _ = h.db.RawDB().Exec("UPDATE ai_conversations SET order_stage = 'PAYMENT_SUBMITTED', receipt_url = ?, updated_at = unixepoch() WHERE phone = ?", mediaURL, phone)
		state = "STAFF_HANDLING" // Bridge will not forward to AI agent
	}

	// Insert message
	if _, insErr := h.db.RawDB().Exec(`
		INSERT OR IGNORE INTO ai_messages (id, phone, is_from_me, text, timestamp, media_url)
		VALUES (?, ?, 0, ?, ?, ?)`,
		req.MessageID, phone, req.Text, req.Timestamp, mediaURL); insErr != nil {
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
			COALESCE(handover_at, 0),
			COALESCE(real_phone, ''),
			COALESCE(staged_order_id, ''),
			COALESCE(order_stage, ''),
			COALESCE(receipt_url, '')
		FROM ai_conversations
		WHERE LOWER(COALESCE(jid, '')) NOT LIKE '%@g.us'
		  AND LOWER(COALESCE(jid, '')) NOT LIKE '%@newsletter'
		  AND LOWER(COALESCE(jid, '')) NOT LIKE '%@broadcast'
		  AND LOWER(COALESCE(phone, '')) != 'status'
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
		if err := rows.Scan(&conv.Phone, &conv.CustomerName, &conv.HandlingState, &conv.WorkspaceID, &conv.LinkedOrderID, &conv.LastMessageText, &conv.LastMessageAt, &conv.JID, &handover, &conv.HandoverReason, &conv.HandoverAt, &conv.RealPhone, &conv.StagedOrderID, &conv.OrderStage, &conv.ReceiptURL); err != nil {
			log.Printf("[AI] GetConversations scan error: %v", err)
			continue
		}
		conv.NeedsHandover = handover != 0
		conv.DisplayPhone = DisplayPhone(conv.RealPhone, conv.JID, conv.Phone)
		if conv.StagedOrderID != "" && conv.OrderStage != "" {
			if stg, err := h.db.GetOrder(conv.StagedOrderID); err == nil && stg != nil {
				// A confirmed delivery order stays attached so the chat can
				// show the one-click Delivered action. Every other confirmed
				// order has already merged into the normal paid/collection
				// flow, so its staging panel is no longer needed.
				if conv.OrderStage != "CONFIRMED" ||
					(stg.OrderType == "DELIVERY" && stg.Status != models.OrderStatusFulfilled) {
					conv.StagedOrder = stg
				}
			}
		}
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

	var realPhone, jid string
	_ = h.db.RawDB().QueryRow("SELECT COALESCE(real_phone, ''), COALESCE(jid, '') FROM ai_conversations WHERE phone = ? OR real_phone = ? OR jid = ?", phone, phone, phone).Scan(&realPhone, &jid)

	lidPhone := ""
	if jid != "" {
		lidPhone = strings.Split(jid, "@")[0]
		lidPhone = strings.Split(lidPhone, ":")[0]
	}

	rows, err := h.db.RawDB().Query(`
		SELECT 
			id, 
			phone, 
			is_from_me, 
			COALESCE(text, ''), 
			COALESCE(timestamp, 0),
			COALESCE(media_url, '')
		FROM ai_messages 
		WHERE phone = ? OR phone = ? OR phone = ? OR (phone != '' AND (phone = ? OR phone = ? OR phone = ?))
		ORDER BY timestamp ASC`, phone, "+"+phone, phone+"@s.whatsapp.net", realPhone, "+"+realPhone, lidPhone)
	if err != nil {
		log.Printf("[AI] GetMessages query error: %v", err)
		return c.Status(500).JSON(fiber.Map{"error": err.Error()})
	}
	defer rows.Close()

	msgs := make([]models.AIMessage, 0)
	for rows.Next() {
		var m models.AIMessage
		if err := rows.Scan(&m.ID, &m.Phone, &m.IsFromMe, &m.Text, &m.Timestamp, &m.MediaURL); err != nil {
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
		Text  string          `json:"text"`
		Media *models.AIMedia `json:"media,omitempty"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid payload"})
	}
	if strings.TrimSpace(req.Text) == "" && (req.Media == nil || req.Media.Base64 == "") {
		return c.Status(400).JSON(fiber.Map{"error": "message text or media is required"})
	}

	var mediaURL string
	if req.Media != nil && req.Media.Base64 != "" {
		originalLen := len(req.Media.Base64)
		if compressed, changed := compressMediaForBridge(req.Media); changed {
			req.Media = compressed
			log.Printf("[AI] SendMessage: compressed outgoing image for %s from %d to %d base64 bytes",
				phone, originalLen, len(req.Media.Base64))
		}
		mediaURL = saveIncomingReceipt(req.Media)
	}

	// Route the reply to the JID the customer actually writes from. Contacts
	// on newer WhatsApp accounts send from an @lid JID, and the digits-only
	// @s.whatsapp.net address is NOT deliverable for them — replies silently
	// vanish. The exact incoming JID is stored by HandleIncomingMessage.
	var jid, realPhone string
	jidErr := h.db.RawDB().QueryRow("SELECT jid, real_phone FROM ai_conversations WHERE phone = ?", phone).Scan(&jid, &realPhone)
	if jidErr != nil && jidErr != sql.ErrNoRows {
		log.Printf("[AI] SendMessage: could not resolve jid for %s: %v", phone, jidErr)
	}
	target := strings.TrimSpace(jid)
	// If sending media to an @lid recipient, route via their real phone number if known.
	// WhatsApp's media servers often fail on @lid encryption from the bridge,
	// while standard phone @s.whatsapp.net delivers media reliably.
	if req.Media != nil && req.Media.Base64 != "" && strings.HasSuffix(strings.ToLower(target), "@lid") && realPhone != "" {
		target = realPhone + "@s.whatsapp.net"
	}
	// Never broadcast into a group: conversations keyed by participant digits
	// must go to the individual, so a stale group JID falls back to direct.
	if target == "" || strings.HasSuffix(target, "@g.us") {
		if target != "" {
			log.Printf("[AI] SendMessage: %s has stale group jid %q; falling back to direct", phone, target)
		}
		if realPhone != "" {
			target = realPhone + "@s.whatsapp.net"
		} else {
			target = phone + "@s.whatsapp.net"
		}
	}

	// Dispatch to bridge FIRST and only record on success. The previous order
	// (write the row, then discard the bridge response) meant a staff message
	// showed as sent in the dashboard even when the bridge was down or the
	// session was disconnected, and the customer never received it.
	// `source: staff` makes the bridge's send-report a no-op so the message
	// isn't recorded twice.
	payload := map[string]interface{}{"to": target, "text": req.Text, "source": "staff"}
	if req.Media != nil && req.Media.Base64 != "" {
		payload["media"] = req.Media
	}
	payloadBytes, _ := json.Marshal(payload)

	bridgeURL := fmt.Sprintf("%s/sessions/%s/send", bridgeBaseURL, bridgeSessionID)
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

	msgText := req.Text
	if msgText == "" && mediaURL != "" {
		mime := strings.ToLower(req.Media.MimeType)
		if strings.HasPrefix(mime, "image/") {
			msgText = "[Photo]"
		} else if strings.HasPrefix(mime, "audio/") {
			msgText = "[Voice Note]"
		} else {
			msgText = "[Document]"
		}
	}

	if _, err := h.db.RawDB().Exec(`
		INSERT OR IGNORE INTO ai_messages (id, phone, is_from_me, text, timestamp, media_url)
		VALUES (?, ?, 1, ?, unixepoch(), ?)`,
		id, phone, msgText, mediaURL); err != nil {
		log.Printf("[AI] SendMessage: delivered to %s but failed to record transcript row: %v", target, err)
	}

	if _, err := h.db.RawDB().Exec(`
		UPDATE ai_conversations SET last_message_text = ?, last_message_at = unixepoch(), updated_at = unixepoch() WHERE phone = ?`,
		msgText, phone); err != nil {
		log.Printf("[AI] SendMessage: delivered to %s but failed to update conversation: %v", target, err)
	}

	return c.JSON(fiber.Map{"ok": true, "messageId": id, "delivered_to": target, "media_url": mediaURL})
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

// ClearConversation wipes the message transcript and resets the conversation
// state back to AI_HANDLING so the AI agent resumes answering the customer.
//
// The conversation row is intentionally kept (not deleted) so the jid and
// customer_name survive, and so the bridge always gets a definitive
// handling_state from the server. Deleting the row caused a race where the
// customer's next message could arrive before HandleIncomingMessage had
// re-created the row, leaving some customers in a permanent STAFF_HANDLING
// limbo after staff cleared the chat.
func (h *AIHandler) ClearConversation(c *fiber.Ctx) error {
	phone := normalizeAIPhone(c.Params("phone"))
	if phone == "" {
		return c.Status(400).JSON(fiber.Map{"error": "phone is required"})
	}

	if _, err := h.db.RawDB().Exec(`DELETE FROM ai_messages WHERE phone = ?`, phone); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to clear the conversation"})
	}

	// Reset the conversation to AI_HANDLING so the next customer message is
	// forwarded to the AI agent. Clear handover flags and preview text.
	if _, err := h.db.RawDB().Exec(`
		UPDATE ai_conversations
		SET handling_state    = 'AI_HANDLING',
		    needs_handover    = 0,
		    handover_reason   = '',
		    handover_at       = 0,
		    last_message_text = '',
		    last_message_at   = 0,
		    linked_order_id   = NULL,
		    updated_at        = unixepoch()
		WHERE phone = ?`, phone); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to reset conversation state"})
	}

	log.Printf("[AI] conversation %s cleared and reset to AI_HANDLING", phone)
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

// AddStagedOrderCharges adds staff-configured extra charges and optional item updates to a staged order and sends the final bill to the customer.
func (h *AIHandler) AddStagedOrderCharges(c *fiber.Ctx) error {
	phone := normalizeAIPhone(c.Params("phone"))
	var req struct {
		ExtraCharges []models.ExtraCharge `json:"extra_charges"`
		Items        []models.OrderItem   `json:"items,omitempty"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid payload"})
	}

	var stagedOrderID, orderStage, wsID string
	err := h.db.RawDB().QueryRow("SELECT staged_order_id, order_stage, workspace_id FROM ai_conversations WHERE phone = ?", phone).Scan(&stagedOrderID, &orderStage, &wsID)
	if err != nil || stagedOrderID == "" {
		return c.Status(404).JSON(fiber.Map{"error": "no staged order found for this conversation"})
	}

	order, err := h.db.GetOrder(stagedOrderID)
	if err != nil || order == nil {
		return c.Status(404).JSON(fiber.Map{"error": "staged order not found in database"})
	}
	if order.Status != models.OrderStatusStaged {
		return c.Status(409).JSON(fiber.Map{"error": "payment is already confirmed for this order"})
	}

	subtotal := order.Subtotal
	if len(req.Items) > 0 {
		subtotal = 0
		for _, it := range req.Items {
			subtotal += it.UnitPrice * float64(it.Quantity)
		}
		subtotal = math.Round(subtotal*100) / 100
	}
	extraTotal := extraChargesTotal(req.ExtraCharges, subtotal)

	if len(req.Items) > 0 {
		taxRate := 0.0
		if order.Subtotal > 0 && order.Tax > 0 {
			taxRate = order.Tax / order.Subtotal
		}
		newTax := math.Round((subtotal*taxRate)*100) / 100
		newTotal := subtotal + newTax + extraTotal
		if err := h.db.UpdateOrderItemsAndCharges(stagedOrderID, req.Items, subtotal, newTax, req.ExtraCharges, extraTotal, newTotal); err != nil {
			return c.Status(500).JSON(fiber.Map{"error": "failed to update order items and charges: " + err.Error()})
		}
		order.Items = req.Items
		order.Subtotal = subtotal
		order.Tax = newTax
		order.ExtraCharges = req.ExtraCharges
		order.ExtraChargesTotal = extraTotal
		order.Total = newTotal
	} else {
		newTotal := order.Subtotal + order.Tax + extraTotal
		if err := h.db.UpdateOrderExtraCharges(stagedOrderID, req.ExtraCharges, extraTotal, newTotal); err != nil {
			return c.Status(500).JSON(fiber.Map{"error": "failed to update order charges: " + err.Error()})
		}
		order.ExtraCharges = req.ExtraCharges
		order.ExtraChargesTotal = extraTotal
		order.Total = newTotal
	}

	// The bill (and therefore the amount the customer must transfer) has
	// changed, so any receipt already uploaded is for the old total. Clear it
	// rather than leaving staff able to confirm the wrong amount.
	_, err = h.db.RawDB().Exec("UPDATE ai_conversations SET order_stage = 'AWAITING_PAYMENT', receipt_url = '', updated_at = unixepoch() WHERE phone = ?", phone)
	if err != nil {
		log.Printf("[AI] failed to update order_stage to AWAITING_PAYMENT for %s: %v", phone, err)
	}

	var paymentLines []string
	if h.orderBridge != nil {
		paymentLines = h.orderBridge.GetPaymentLines(string(order.WorkspaceID))
	}

	billText := formatFinalBillMessage(order, paymentLines)

	deliveryErr := sendViaBridge(h.db, phone, billText)
	delivered := (deliveryErr == nil)
	var warnMsg string
	if deliveryErr != nil {
		log.Printf("[AI] AddStagedOrderCharges: sendViaBridge warning for %s: %v", phone, deliveryErr)
		warnMsg = fmt.Sprintf("Bill generated, but WhatsApp delivery failed (%v). Ensure WhatsApp is connected or use Copy Bill.", deliveryErr)
	}

	if h.hub != nil {
		h.hub.BroadcastNotification(models.Notification{
			ID:            fmt.Sprintf("stg_%d", time.Now().UnixNano()),
			Type:          "ai_order_update",
			Message:       fmt.Sprintf("Bill generated for order #%s", order.OrderID),
			TargetID:      phone,
			ActionContext: "view_ai",
			WorkspaceID:   string(order.WorkspaceID),
			Severity:      "INFO",
		}, "")
	}

	return c.JSON(fiber.Map{
		"ok":          true,
		"delivered":   delivered,
		"warning":     warnMsg,
		"bill_text":   billText,
		"order_id":    stagedOrderID,
		"order_stage": "AWAITING_PAYMENT",
		"total":       order.Total,
	})
}

// ResendStagedBill resends the formatted final bill to the customer via WhatsApp.
func (h *AIHandler) ResendStagedBill(c *fiber.Ctx) error {
	phone := normalizeAIPhone(c.Params("phone"))

	var stagedOrderID, wsID string
	err := h.db.RawDB().QueryRow("SELECT staged_order_id, workspace_id FROM ai_conversations WHERE phone = ?", phone).Scan(&stagedOrderID, &wsID)
	if err != nil || stagedOrderID == "" {
		return c.Status(404).JSON(fiber.Map{"error": "no staged order found for this conversation"})
	}

	order, err := h.db.GetOrder(stagedOrderID)
	if err != nil || order == nil {
		return c.Status(404).JSON(fiber.Map{"error": "staged order not found in database"})
	}
	if order.Status != models.OrderStatusStaged {
		return c.Status(409).JSON(fiber.Map{"error": "payment is already confirmed for this order"})
	}

	var paymentLines []string
	if h.orderBridge != nil {
		paymentLines = h.orderBridge.GetPaymentLines(string(order.WorkspaceID))
	}

	billText := formatFinalBillMessage(order, paymentLines)

	deliveryErr := sendViaBridge(h.db, phone, billText)
	delivered := (deliveryErr == nil)
	var warnMsg string
	if deliveryErr != nil {
		log.Printf("[AI] ResendStagedBill: sendViaBridge warning for %s: %v", phone, deliveryErr)
		warnMsg = fmt.Sprintf("WhatsApp delivery failed (%v). Ensure WhatsApp is connected.", deliveryErr)
	}

	return c.JSON(fiber.Map{
		"ok":        true,
		"delivered": delivered,
		"warning":   warnMsg,
		"bill_text": billText,
	})
}

// ConfirmStagedOrderPayment records the payment, releases the order to the
// kitchen or dispatch queue, and sends the customer the approved confirmation.
//
// This is the only point at which an AI order becomes real work for the
// kitchen. The order has been staged since it was created, so a payment that
// has not been confirmed cannot reach the KDS, the printer or the active bill
// list.
func (h *AIHandler) ConfirmStagedOrderPayment(c *fiber.Ctx) error {
	phone := normalizeAIPhone(c.Params("phone"))

	var stagedOrderID, orderStage, wsID string
	err := h.db.RawDB().QueryRow("SELECT staged_order_id, order_stage, workspace_id FROM ai_conversations WHERE phone = ?", phone).Scan(&stagedOrderID, &orderStage, &wsID)
	if err != nil || stagedOrderID == "" {
		return c.Status(404).JSON(fiber.Map{"error": "no staged order found for this conversation"})
	}

	order, err := h.db.GetOrder(stagedOrderID)
	if err != nil || order == nil {
		return c.Status(404).JSON(fiber.Map{"error": "staged order not found in database"})
	}

	if order.Status != models.OrderStatusStaged {
		if orderStage == "CONFIRMED" || order.Status == models.OrderStatusPending ||
			order.Status == models.OrderStatusProcessing || order.Status == models.OrderStatusFulfilled {
			return c.JSON(fiber.Map{
				"ok":                true,
				"already_confirmed": true,
				"order_id":          order.OrderID,
				"order_number":      order.OrderNumber,
				"order_stage":       "CONFIRMED",
				"order_type":        order.OrderType,
			})
		}
		return c.Status(409).JSON(fiber.Map{"error": "this order cannot be confirmed in its current state"})
	}

	var req struct {
		PaymentMethod string `json:"payment_method"`
	}
	if len(c.Body()) > 0 {
		_ = c.BodyParser(&req)
	}

	// Record the money before releasing the order. If this fails, nothing has
	// reached the kitchen and staff can safely retry; the transaction id is
	// derived from the order id so a retry cannot double-charge.
	if err := h.recordStagedPayment(order, strings.TrimSpace(req.PaymentMethod)); err != nil {
		log.Printf("[AI] ConfirmStagedOrderPayment: could not record payment for %s: %v", order.OrderID, err)
		return c.Status(500).JSON(fiber.Map{"error": "payment could not be recorded: " + err.Error()})
	}

	order.Status = models.OrderStatusPending
	if err := h.db.UpdateOrderStatus(stagedOrderID, models.OrderStatusPending); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to update order status: " + err.Error()})
	}

	if h.orderBridge != nil {
		h.orderBridge.DispatchAIOrderToKitchen(order)
		h.orderBridge.AnnounceOrderChanged(order, "created")
	}

	// Delivery keeps staged_order_id so the chat can offer the one-click
	// Delivered action after dispatch. Dine-in and walk-in merge into the
	// normal paid/collection flow and no longer need the staging pointer.
	if order.OrderType == "DELIVERY" {
		_, _ = h.db.RawDB().Exec("UPDATE ai_conversations SET order_stage = 'CONFIRMED', receipt_url = '', linked_order_id = ?, updated_at = unixepoch() WHERE phone = ?", stagedOrderID, phone)
	} else {
		_, _ = h.db.RawDB().Exec("UPDATE ai_conversations SET order_stage = 'CONFIRMED', staged_order_id = '', receipt_url = '', linked_order_id = ?, updated_at = unixepoch() WHERE phone = ?", stagedOrderID, phone)
	}

	_, _ = h.db.RawDB().Exec(`
		INSERT OR REPLACE INTO ai_conversation_orders (phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, ?, ?, ?, ?, unixepoch())`,
		phone, stagedOrderID, string(order.WorkspaceID), order.Total, string(models.OrderStatusPending))

	confText := stagedConfirmationMessage(order)
	if err := sendViaBridge(h.db, phone, confText); err != nil {
		// sendViaBridge always writes the transcript row, even when the
		// bridge is down, so staff can still copy the message. Do not insert
		// a second row here: that produced duplicate bubbles on retry.
		log.Printf("[AI] ConfirmStagedOrderPayment: sendViaBridge warning for %s: %v", phone, err)
	}

	if h.hub != nil {
		h.hub.BroadcastNotification(models.Notification{
			ID:            fmt.Sprintf("conf_%d", time.Now().UnixNano()),
			Type:          "order",
			Message:       fmt.Sprintf("Payment confirmed for WhatsApp order #%s", order.OrderID),
			TargetID:      order.OrderID,
			ActionContext: "view_pending_order",
			WorkspaceID:   string(order.WorkspaceID),
			Severity:      "INFO",
		}, "")
	}

	return c.JSON(fiber.Map{
		"ok":           true,
		"order_id":     stagedOrderID,
		"order_number": order.OrderNumber,
		"order_stage":  "CONFIRMED",
		"order_type":   order.OrderType,
	})
}

// RejectStagedOrderPayment notifies the customer that their payment could not be confirmed and prompts them to check or retry.
func (h *AIHandler) RejectStagedOrderPayment(c *fiber.Ctx) error {
	phone := normalizeAIPhone(c.Params("phone"))

	var stagedOrderID, wsID, orderStage string
	err := h.db.RawDB().QueryRow("SELECT staged_order_id, workspace_id, order_stage FROM ai_conversations WHERE phone = ?", phone).Scan(&stagedOrderID, &wsID, &orderStage)
	if err != nil || stagedOrderID == "" {
		return c.Status(404).JSON(fiber.Map{"error": "no staged order found for this conversation"})
	}
	if orderStage == "CONFIRMED" {
		return c.Status(409).JSON(fiber.Map{"error": "payment is already confirmed for this order"})
	}

	_, _ = h.db.RawDB().Exec("UPDATE ai_conversations SET order_stage = 'AWAITING_PAYMENT', receipt_url = '', updated_at = unixepoch() WHERE phone = ?", phone)

	rejectText := "*PAYMENT NOT CONFIRMED*\n\nWe could not confirm your transfer payment at this moment. Please check the transaction details with your bank or retry sending a clear screenshot of your payment receipt.\n\n_If you prefer to pay with Cash or ATM Card, please locate an on-site staff member at the counter._"
	if err := sendViaBridge(h.db, phone, rejectText); err != nil {
		log.Printf("[AI] RejectStagedOrderPayment: sendViaBridge warning for %s: %v", phone, err)
		msgID := fmt.Sprintf("msg_%s_%d", phone, time.Now().UnixNano())
		_, _ = h.db.RawDB().Exec(`
			INSERT OR IGNORE INTO ai_messages (id, phone, is_from_me, text, timestamp)
			VALUES (?, ?, 1, ?, unixepoch())`, msgID, phone, rejectText)
		_, _ = h.db.RawDB().Exec(`
			UPDATE ai_conversations
			SET last_message_text = ?, last_message_at = unixepoch(), updated_at = unixepoch()
			WHERE phone = ?`, truncateForPreview(rejectText), phone)
	}

	return c.JSON(fiber.Map{
		"ok":          true,
		"order_id":    stagedOrderID,
		"order_stage": "AWAITING_PAYMENT",
	})
}

func saveIncomingReceipt(media *models.AIMedia) string {
	if media == nil || media.Base64 == "" {
		return ""
	}
	data, err := base64.StdEncoding.DecodeString(media.Base64)
	if err != nil {
		log.Printf("[AI] saveIncomingReceipt base64 decode error: %v", err)
		return ""
	}
	dir := "media/receipts"
	_ = os.MkdirAll(dir, 0755)

	ext := ".jpg"
	mime := strings.ToLower(media.MimeType)
	if strings.Contains(mime, "png") {
		ext = ".png"
	} else if strings.Contains(mime, "webp") {
		ext = ".webp"
	} else if strings.Contains(mime, "pdf") {
		ext = ".pdf"
	} else if strings.Contains(mime, "ogg") || strings.Contains(mime, "opus") {
		ext = ".ogg"
	} else if strings.Contains(mime, "mp3") || strings.Contains(mime, "mpeg") {
		ext = ".mp3"
	} else if strings.Contains(mime, "mp4") || strings.Contains(mime, "m4a") {
		ext = ".m4a"
	} else if strings.Contains(mime, "wav") {
		ext = ".wav"
	} else if strings.Contains(mime, "webm") {
		ext = ".webm"
	}
	// The mime type is authoritative. The bridge used to label every voice note
	// as .ogg even when it was WebM; taking the filename extension over the mime
	// type kept that lie alive and made the saved file unplayable.
	if (mime == "" || mime == "application/octet-stream") && media.Filename != "" {
		if fileExt := filepath.Ext(media.Filename); fileExt != "" {
			ext = strings.ToLower(fileExt)
		}
	}
	prefix := "receipt"
	if strings.HasPrefix(mime, "audio/") {
		prefix = "audio"
	} else if strings.Contains(mime, "pdf") || strings.Contains(mime, "document") {
		prefix = "doc"
	}
	filename := fmt.Sprintf("%s_%d_%s%s", prefix, time.Now().UnixMilli(), uuid.NewString()[:8], ext)
	filePath := filepath.Join(dir, filename)
	if err := os.WriteFile(filePath, data, 0644); err != nil {
		log.Printf("[AI] saveIncomingReceipt write error: %v", err)
		return ""
	}
	return "/media/receipts/" + filename
}

func formatFinalBillMessage(order *models.MasterOrder, paymentLines []string) string {
	var b strings.Builder
	b.WriteString("*UJ KITCHEN AND BAR - ORDER BILL*\n")
	b.WriteString("--------------------------------\n")
	if order.OrderType == "DELIVERY" {
		addr := deliveryAddressFromOrder(order)
		b.WriteString(fmt.Sprintf("Delivery Address: %s\n", addr))
	} else if strings.TrimSpace(order.TableLabel) != "" {
		b.WriteString(fmt.Sprintf("Table: %s\n", order.TableLabel))
	} else {
		b.WriteString(fmt.Sprintf("Order: %s\n", order.OrderType))
	}
	b.WriteString("--------------------------------\n")
	b.WriteString("Items Ordered:\n")
	for _, it := range order.Items {
		itemTotal := it.UnitPrice * float64(it.Quantity)
		b.WriteString(fmt.Sprintf("• %dx %s - ₦%s\n", it.Quantity, it.Name, formatNaira(itemTotal)))
	}
	b.WriteString("--------------------------------\n")
	b.WriteString(fmt.Sprintf("Subtotal: ₦%s\n", formatNaira(order.Subtotal)))
	if order.Tax > 0 {
		taxPct := 0
		if order.Subtotal > 0 {
			taxPct = int(math.Round((order.Tax / order.Subtotal) * 100))
		}
		if taxPct > 0 {
			b.WriteString(fmt.Sprintf("Tax (%d%%): ₦%s\n", taxPct, formatNaira(order.Tax)))
		} else {
			b.WriteString(fmt.Sprintf("Tax: ₦%s\n", formatNaira(order.Tax)))
		}
	}
	for _, ch := range order.ExtraCharges {
		amount := extraChargeAmount(ch, order.Subtotal)
		label := ch.Name
		if strings.EqualFold(strings.TrimSpace(ch.Type), "percent") ||
			strings.EqualFold(strings.TrimSpace(ch.Type), "percentage") {
			label = fmt.Sprintf("%s (%g%%)", ch.Name, ch.Amount)
		}
		b.WriteString(fmt.Sprintf("%s: ₦%s\n", label, formatNaira(amount)))
	}
	b.WriteString("--------------------------------\n")
	b.WriteString(fmt.Sprintf("*TOTAL AMOUNT TO PAY: ₦%s*\n", formatNaira(order.Total)))
	b.WriteString("--------------------------------\n\n")

	if len(paymentLines) > 0 {
		b.WriteString("*BANK PAYMENT DETAILS:*\n")
		for _, line := range paymentLines {
			b.WriteString(line + "\n")
		}
		b.WriteString("\n")
	}

	b.WriteString(fmt.Sprintf("📸 *Please make a transfer of ₦%s and reply with your payment receipt screenshot here.*\n\n", formatNaira(order.Total)))
	if order.OrderType == "DELIVERY" {
		b.WriteString("_Your order will not be prepared or dispatched until payment is confirmed. Cash on delivery is not available._")
	} else {
		b.WriteString("_Your order will not be sent to the kitchen until payment is confirmed. If you prefer to pay with Cash or ATM Card, please pay at the counter._")
	}

	return b.String()
}

func formatNaira(amount float64) string {
	parts := strings.Split(fmt.Sprintf("%.2f", amount), ".")
	intPart := parts[0]
	decPart := parts[1]

	var res []string
	for i := len(intPart); i > 0; i -= 3 {
		start := i - 3
		if start < 0 {
			start = 0
		}
		res = append([]string{intPart[start:i]}, res...)
	}
	formatted := strings.Join(res, ",")
	if decPart == "00" {
		return formatted
	}
	return formatted + "." + decPart
}
