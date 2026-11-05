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
	"time"

	"github.com/officialmsc/rms/internal/database"
)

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
	phone, reason := ResolveGuestForOrder(db)
	if phone == "" {
		phone, reason = resolveRecentSingleGuestFallback(db)
	}
	if phone == "" {
		log.Printf("[AI] LinkStagedOrderToGuest: no guest resolved for order %s: %s", orderID, reason)
		return ""
	}
	var workspace string
	var total float64
	_ = db.RawDB().QueryRow(`SELECT COALESCE(workspace_id, ''), COALESCE(total, 0) FROM orders WHERE order_id = ?`, orderID).Scan(&workspace, &total)

	_, err := db.RawDB().Exec(`
		UPDATE ai_conversations
		SET staged_order_id = ?,
		    linked_order_id = ?,
		    order_stage = 'AWAITING_CHARGES',
		    workspace_id = CASE WHEN COALESCE(workspace_id, '') = '' AND ? != '' THEN ? ELSE workspace_id END,
		    updated_at = unixepoch()
		WHERE phone = ?`, orderID, orderID, workspace, workspace, phone)
	if err != nil {
		log.Printf("[AI] LinkStagedOrderToGuest: update error for %s: %v", phone, err)
		return ""
	}
	_, _ = db.RawDB().Exec(`
		INSERT OR IGNORE INTO ai_conversation_orders
			(phone, order_id, workspace_id, total, status, linked_at)
		VALUES (?, ?, ?, ?, 'AI_STAGED', unixepoch())`,
		phone, orderID, workspace, total)
	log.Printf("[AI] linked staged order %s to conversation %s (order_stage=AWAITING_CHARGES)", orderID, phone)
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

func DeliverOrderConfirmation(db database.DB, orderID, confirmation string) Delivery {
	phone, reason := ResolveGuestForOrder(db)
	if phone == "" {
		log.Printf("[AI] order %s: confirmation NOT auto-sent: %s", orderID, reason)
		return Delivery{Reason: reason}
	}

	if err := sendViaBridge(db, phone, confirmation); err != nil {
		log.Printf("[AI] order %s: confirmation to %s FAILED: %v", orderID, phone, err)
		return Delivery{Phone: phone, Reason: err.Error()}
	}

	log.Printf("[AI] order %s: confirmation delivered to %s by the server", orderID, phone)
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
	target := phone + "@s.whatsapp.net"
	if jid, err := lookupJID(db, phone); err == nil && jid != "" && !strings.HasSuffix(jid, "@g.us") {
		// Reply to the exact JID the guest wrote from. Contacts on newer
		// WhatsApp accounts use an @lid address, and the digits-only one is not
		// deliverable for them — the reply would vanish silently.
		target = jid
	}

	payload, _ := json.Marshal(map[string]string{"to": target, "text": text, "source": "staff"})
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
