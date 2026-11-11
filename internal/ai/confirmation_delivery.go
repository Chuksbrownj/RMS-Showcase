package ai

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/officialmsc/rms/internal/database"
)

var recentTableGuidance sync.Map

// ConfirmWindow is how long a customer's unanswered message stays eligible for
// order attribution.
//
// A WhatsApp order carries no phone number, so the only link between a chat and
// an order is which conversation was mid-exchange when the order landed. That
// window has to be short, or an order placed now would be attributed to whoever
// messaged this morning.
const ConfirmWindow = 5 * time.Minute

// Delivery describes what happened when the server delivered an order
// confirmation on the agent's behalf.
type Delivery struct {
	Delivered bool
	Phone     string
	Reason    string
}

// DeliverOrderConfirmation sends the confirmation to the guest directly.
//
// Why the server does this at all: the assistant's confirmation reaches the
// customer only if the agent binary forwards it. Observed repeatedly — the order
// lands in the POS, the agent never posts /ai/outgoing, and the guest is told
// nothing at all while their food is being cooked. The confirmation is already
// written, formatted and correct; the last mile should not depend on a compiled
// agent having an unbroken day.
//
// Attribution is deliberately conservative. If the guest cannot be identified
// with certainty, nothing is sent: telling a stranger their order number and
// bill is worse than a silence we can see in the log.
// LinkStagedOrderToGuest associates a staged order with the guest conversation.
func LinkStagedOrderToGuest(db database.DB, orderID string) string {
	if db == nil || strings.TrimSpace(orderID) == "" {
		return ""
	}
	phone, reason := ResolveGuestForOrder(db)
	if phone == "" {
		phone, reason = resolveRecentSingleGuestFallback(db)
	}
	if phone == "" {
		phone, reason = resolveMostRecentActiveGuestFallback(db)
	}
	if phone == "" {
		log.Printf("[AI] LinkStagedOrderToGuest: no guest resolved for order %s: %s", orderID, reason)
		return ""
	}
	var workspace, tableLabel string
	var total float64
	_ = db.RawDB().QueryRow(`SELECT COALESCE(workspace_id, ''), COALESCE(total, 0), COALESCE(table_label, '') FROM orders WHERE order_id = ?`, orderID).Scan(&workspace, &total, &tableLabel)
	parsedName := extractDeliveryRecipientName(tableLabel)

	_, err := db.RawDB().Exec(`
		UPDATE ai_conversations
		SET staged_order_id = ?,
		    linked_order_id = ?,
		    order_stage = 'AWAITING_CHARGES',
		    receipt_url = '',
		    workspace_id = CASE WHEN COALESCE(workspace_id, '') = '' AND ? != '' THEN ? ELSE workspace_id END,
		    customer_name = CASE WHEN ? != '' AND COALESCE(TRIM(customer_name), '') IN ('', 'Guest', 'Customer', 'Unknown') THEN ? ELSE customer_name END,
		    updated_at = unixepoch()
		WHERE phone = ?`, orderID, orderID, workspace, workspace, parsedName, parsedName, phone)
	if err != nil {
		log.Printf("[AI] LinkStagedOrderToGuest: update error for %s: %v", phone, err)
		return ""
	}
	_, _ = db.RawDB().Exec(`
		INSERT OR REPLACE INTO ai_conversation_orders
			(phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, ?, ?, ?, 'AI_STAGED', unixepoch())`,
		phone, orderID, workspace, total)
	log.Printf("[AI] linked staged order %s to conversation %s (order_stage=AWAITING_CHARGES)", orderID, phone)
	return phone
}

// EnsureStagedOrderLinked guarantees that an AI_STAGED order is linked to its
// owning guest conversation as staged_order_id with an active staging state so
// the staff payment confirmation modal is always visible in the AI Assistant UI.
func EnsureStagedOrderLinked(db database.DB, orderID string, billChanged bool) string {
	if db == nil || strings.TrimSpace(orderID) == "" {
		return ""
	}
	var phone string
	_ = db.RawDB().QueryRow(`
		SELECT phone FROM ai_conversations
		WHERE staged_order_id = ? OR linked_order_id = ?
		ORDER BY CASE WHEN staged_order_id = ? THEN 0 ELSE 1 END, last_message_at DESC
		LIMIT 1`, orderID, orderID, orderID).Scan(&phone)
	if phone == "" {
		_ = db.RawDB().QueryRow(`
			SELECT phone FROM ai_conversation_orders
			WHERE order_id = ?
			ORDER BY linked_at DESC
			LIMIT 1`, orderID).Scan(&phone)
	}
	if phone == "" {
		return LinkStagedOrderToGuest(db, orderID)
	}

	var workspace string
	var total float64
	_ = db.RawDB().QueryRow(`SELECT COALESCE(workspace_id, ''), COALESCE(total, 0) FROM orders WHERE order_id = ?`, orderID).Scan(&workspace, &total)

	if billChanged {
		_, _ = db.RawDB().Exec(`
			UPDATE ai_conversations
			SET staged_order_id = ?,
			    linked_order_id = ?,
			    order_stage = 'AWAITING_CHARGES',
			    receipt_url = '',
			    workspace_id = CASE WHEN COALESCE(workspace_id, '') = '' AND ? != '' THEN ? ELSE workspace_id END,
			    updated_at = unixepoch()
			WHERE phone = ?`, orderID, orderID, workspace, workspace, phone)
	} else {
		_, _ = db.RawDB().Exec(`
			UPDATE ai_conversations
			SET order_stage = CASE WHEN COALESCE(staged_order_id, '') != ? OR COALESCE(order_stage, '') IN ('', 'CONFIRMED') THEN 'AWAITING_CHARGES' ELSE order_stage END,
			    staged_order_id = ?,
			    linked_order_id = ?,
			    workspace_id = CASE WHEN COALESCE(workspace_id, '') = '' AND ? != '' THEN ? ELSE workspace_id END,
			    updated_at = unixepoch()
			WHERE phone = ?`, orderID, orderID, orderID, workspace, workspace, phone)
	}
	_, _ = db.RawDB().Exec(`
		INSERT OR REPLACE INTO ai_conversation_orders
			(phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, ?, ?, ?, 'AI_STAGED', unixepoch())`,
		phone, orderID, workspace, total)
	return phone
}

// resolveRecentSingleGuestFallback finds the guest conversation when only one
// non-group customer conversation has been active within the last 2 minutes,
// covering the case where the AI agent emitted an intermediate message right
// before calling create_order.
func resolveRecentSingleGuestFallback(db database.DB) (string, string) {
	cutoff := time.Now().Add(-2 * time.Minute).Unix()
	rows, err := db.RawDB().Query(`
		SELECT c.phone
		FROM ai_conversations c
		WHERE c.last_message_at >= ?
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@g.us'
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@newsletter'
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@broadcast'
		  AND LOWER(COALESCE(c.phone, '')) != 'status'
		ORDER BY c.last_message_at DESC`, cutoff)
	if err != nil {
		return "", "fallback lookup failed: " + err.Error()
	}
	defer rows.Close()

	var candidates []string
	for rows.Next() {
		var phone string
		if err := rows.Scan(&phone); err != nil {
			continue
		}
		candidates = append(candidates, phone)
	}
	if len(candidates) == 1 {
		return candidates[0], ""
	}
	return "", fmt.Sprintf("fallback found %d recent conversations", len(candidates))
}

// resolveMostRecentActiveGuestFallback selects the most recently active non-group
// AI_HANDLING conversation within the last 10 minutes (preferring one with an
// unanswered inbound message first) so a newly created staged order is never
// left unlinked when multiple chats had recent activity.
func resolveMostRecentActiveGuestFallback(db database.DB) (string, string) {
	cutoff := time.Now().Add(-10 * time.Minute).Unix()
	var phone string
	err := db.RawDB().QueryRow(`
		SELECT c.phone
		FROM ai_conversations c
		WHERE c.last_message_at >= ?
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@g.us'
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@newsletter'
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@broadcast'
		  AND LOWER(COALESCE(c.phone, '')) != 'status'
		ORDER BY
		  CASE WHEN COALESCE(c.handling_state, 'AI_HANDLING') = 'AI_HANDLING' THEN 0 ELSE 1 END,
		  CASE WHEN NOT EXISTS (
		      SELECT 1 FROM ai_messages m
		      WHERE m.phone = c.phone
		        AND m.is_from_me = 1
		        AND m.timestamp >= c.last_message_at
		  ) THEN 0 ELSE 1 END,
		  c.last_message_at DESC
		LIMIT 1`, cutoff).Scan(&phone)
	if err != nil || phone == "" {
		return "", "no recent active guest conversation found"
	}
	return phone, ""
}

// ResolveActiveConversationPhone returns the active customer conversation
// phone so order placement can inspect recent chat context and conversation links.
func ResolveActiveConversationPhone(db database.DB) string {
	if db == nil {
		return ""
	}
	phone, _ := ResolveGuestForOrder(db)
	if phone != "" {
		return phone
	}
	phone, _ = resolveRecentSingleGuestFallback(db)
	if phone != "" {
		return phone
	}
	phone, _ = resolveMostRecentActiveGuestFallback(db)
	return phone
}

func DeliverOrderConfirmation(db database.DB, orderID, confirmation string) Delivery {
	phone, reason := ResolveGuestForOrder(db)
	if phone == "" && orderID != "" {
		_ = db.RawDB().QueryRow("SELECT phone FROM ai_conversations WHERE staged_order_id = ? LIMIT 1", orderID).Scan(&phone)
	}
	if phone == "" {
		log.Printf("[AI] order %s: confirmation NOT auto-sent: %s", orderID, reason)
		return Delivery{Reason: reason}
	}

	if err := sendViaBridgeOpts(db, phone, confirmation, true, orderID); err != nil {
		log.Printf("[AI] order %s: confirmation to %s FAILED: %v", orderID, phone, err)
		return Delivery{Phone: phone, Reason: err.Error()}
	}

	log.Printf("[AI] order %s: confirmation delivered to %s by the server", orderID, phone)
	return Delivery{Delivered: true, Phone: phone}
}

// DeliverTableGuidance notifies the active waiting customer when the table number
// they entered does not exist in the requested venue, listing the valid table
// numbers and suggesting they check around their table for the right number.
// Because the prebuilt Rust agent's HTTP client drops 400 response bodies, sending
// this directly (and arming same-turn deduplication) prevents the AI from blaming
// a "system error" or retrying the bad table number.
func DeliverTableGuidance(db database.DB, requestedTable, venueName, validTables string) Delivery {
	if db == nil {
		return Delivery{Reason: "no db"}
	}
	phone, reason := ResolveGuestForOrder(db)
	if phone == "" {
		return Delivery{Reason: reason}
	}

	cleanAsked := strings.TrimSpace(requestedTable)
	if cleanAsked == "" {
		cleanAsked = "that table"
	}
	cooldownKey := phone + "|" + strings.ToLower(cleanAsked) + "|" + strings.ToLower(venueName)
	now := time.Now()
	if prev, ok := recentTableGuidance.Load(cooldownKey); ok {
		if prevAt, valid := prev.(time.Time); valid && now.Sub(prevAt) < 25*time.Second {
			return Delivery{Delivered: true, Phone: phone, Reason: "deduped_table_guidance"}
		}
	}
	recentTableGuidance.Store(cooldownKey, now)

	label := cleanAsked
	if !strings.HasPrefix(strings.ToLower(label), "table") {
		label = "Table " + label
	}
	var text string
	if strings.TrimSpace(validTables) != "" {
		text = fmt.Sprintf(
			"We couldn't find %s at %s. Available table numbers at %s are: %s.\n\nPlease check around your table for the right table number in case you're unsure, and reply with it so we can place your order.",
			label, venueName, venueName, validTables,
		)
	} else {
		text = fmt.Sprintf(
			"We couldn't find %s at %s. Please check around your table for the right table number (or let us know if you would like a walk-in/takeout order) and reply here so we can place your order.",
			label, venueName,
		)
	}

	if err := sendViaBridgeOpts(db, phone, text, true, "table_guidance"); err != nil {
		log.Printf("[AI] table guidance (%s) to %s FAILED: %v", cleanAsked, phone, err)
		return Delivery{Phone: phone, Reason: err.Error()}
	}
	log.Printf("[AI] table guidance (%s -> %s) delivered to %s", cleanAsked, validTables, phone)
	return Delivery{Delivered: true, Phone: phone}
}

func ResolveGuestForOrder(db database.DB) (string, string) {
	cutoff := time.Now().Add(-ConfirmWindow).Unix()

	rows, err := db.RawDB().Query(`
		SELECT c.phone
		FROM ai_conversations c
		WHERE c.last_message_at >= ?
		  AND NOT EXISTS (
			SELECT 1 FROM ai_messages m
			WHERE m.phone = c.phone
			  AND m.is_from_me = 1
			  AND m.timestamp >= c.last_message_at
		  )
		ORDER BY c.last_message_at DESC`, cutoff)
	if err != nil {
		return "", "lookup failed: " + err.Error()
	}
	defer rows.Close()

	var candidates []string
	for rows.Next() {
		var phone string
		if err := rows.Scan(&phone); err != nil {
			continue
		}
		candidates = append(candidates, phone)
	}

	switch len(candidates) {
	case 0:
		return "", "no unanswered guest in the last " + ConfirmWindow.String()
	case 1:
		return candidates[0], ""
	default:
		return "", fmt.Sprintf("%d guests are waiting for a reply (%s) — refusing to guess",
			len(candidates), strings.Join(candidates, ", "))
	}
}

// sendViaBridge pushes text to WhatsApp through the local bridge, and records
// the transcript entry so the dashboard shows what the guest was told.
func sendViaBridge(db database.DB, phone, text string) error {
	return sendViaBridgeOpts(db, phone, text, false, "")
}

// SendViaBridge exports sendViaBridge for callers outside package ai.
func SendViaBridge(db database.DB, phone, text string) error {
	return sendViaBridge(db, phone, text)
}

func sendViaBridgeOpts(db database.DB, phone, text string, dedupeAiTurn bool, orderID string) error {
	target := phone + "@s.whatsapp.net"
	if jid, err := lookupJID(db, phone); err == nil && jid != "" && !strings.HasSuffix(jid, "@g.us") {
		// Reply to the exact JID the guest wrote from. Contacts on newer
		// WhatsApp accounts use an @lid address, and the digits-only one is not
		// deliverable for them — the reply would vanish silently.
		target = jid
	}

	bodyMap := map[string]interface{}{
		"to":     target,
		"text":   text,
		"source": "staff",
	}
	if dedupeAiTurn {
		bodyMap["dedupeAiTurn"] = true
		if orderID != "" {
			bodyMap["orderId"] = orderID
		}
	}
	payload, _ := json.Marshal(bodyMap)
	bridgeURL := fmt.Sprintf("%s/sessions/%s/send", bridgeBaseURL, bridgeSessionID)

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, bridgeURL, bytes.NewBuffer(payload))
	if err != nil {
		return fmt.Errorf("failed to create bridge request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := bridgeClient.Do(httpReq)
	var deliveryErr error
	var msgID string

	if err != nil {
		deliveryErr = fmt.Errorf("bridge unreachable: %w", err)
	} else {
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		if resp.StatusCode != http.StatusOK {
			deliveryErr = fmt.Errorf("bridge rejected (status %d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
		} else {
			var ack struct {
				MessageID string `json:"messageId"`
			}
			_ = json.Unmarshal(body, &ack)
			msgID = ack.MessageID
		}
	}

	if msgID == "" {
		msgID = fmt.Sprintf("msg_%s_%d", phone, time.Now().UnixNano())
	}

	// ALWAYS record into ai_messages and update conversation preview so the dashboard transcript
	// and guest view displays what was generated/sent without delay, even if the bridge is offline.
	if _, insErr := db.RawDB().Exec(`
		INSERT OR IGNORE INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES (?, ?, 1, ?, unixepoch())`, msgID, phone, text); insErr != nil {
		log.Printf("[AI] could not record bill/message for %s: %v", phone, insErr)
	}
	if _, updErr := db.RawDB().Exec(`
		UPDATE ai_conversations
		SET last_message_text = ?, last_message_at = unixepoch(), updated_at = unixepoch()
		WHERE phone = ?`, truncateForPreview(text), phone); updErr != nil {
		log.Printf("[AI] could not update preview for %s: %v", phone, updErr)
	}

	return deliveryErr
}

func lookupJID(db database.DB, phone string) (string, error) {
	var jid string
	err := db.RawDB().QueryRow("SELECT jid FROM ai_conversations WHERE phone = ?", phone).Scan(&jid)
	if err == sql.ErrNoRows {
		return "", nil
	}
	return jid, err
}

// truncateForPreview keeps the conversation list to one readable line.
func truncateForPreview(text string) string {
	line := strings.SplitN(strings.TrimSpace(text), "\n", 2)[0]
	const max = 120
	if len(line) > max {
		return line[:max] + "…"
	}
	return line
}
