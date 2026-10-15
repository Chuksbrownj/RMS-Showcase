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
func DeliverOrderConfirmation(db database.DB, orderID, confirmation string) Delivery {
	phone, reason := resolveGuestForOrder(db)
	if phone == "" {
		log.Printf("[AI] order %s: confirmation NOT auto-sent — %s", orderID, reason)
		return Delivery{Reason: reason}
	}

	if err := sendViaBridge(db, phone, confirmation); err != nil {
		log.Printf("[AI] order %s: confirmation to %s FAILED: %v", orderID, phone, err)
		return Delivery{Phone: phone, Reason: err.Error()}
	}

	log.Printf("[AI] order %s: confirmation delivered to %s by the server", orderID, phone)
	return Delivery{Delivered: true, Phone: phone}
}

// resolveGuestForOrder finds the single conversation whose customer is still
// waiting for a reply.
//
// Exactly one must qualify. Two guests messaging at once is entirely possible,
// and choosing between them would send one guest another's order number and
// total — so that case returns no match and the agent stays responsible.
func resolveGuestForOrder(db database.DB) (string, string) {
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

	payload, _ := json.Marshal(map[string]string{"to": target, "text": text, "source": "agent"})
	bridgeURL := fmt.Sprintf("http://127.0.0.1:8788/sessions/%s/send", bridgeSessionID)

	resp, err := bridgeClient.Post(bridgeURL, "application/json", bytes.NewBuffer(payload))
	if err != nil {
		return fmt.Errorf("bridge unreachable: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("bridge rejected (status %d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	// Record it, so the transcript staff read matches what the guest received.
	var ack struct {
		MessageID string `json:"messageId"`
	}
	_ = json.Unmarshal(body, &ack)
	id := ack.MessageID
	if id == "" {
		id = fmt.Sprintf("msg_%s_%d", phone, time.Now().UnixNano())
	}

	if _, err := db.RawDB().Exec(`
		INSERT OR IGNORE INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES (?, ?, 1, ?, unixepoch())`, id, phone, text); err != nil {
		log.Printf("[AI] could not record the delivered confirmation for %s: %v", phone, err)
	}
	if _, err := db.RawDB().Exec(`
		UPDATE ai_conversations
		SET last_message_text = ?, last_message_at = unixepoch(), updated_at = unixepoch()
		WHERE phone = ?`, truncateForPreview(text), phone); err != nil {
		log.Printf("[AI] could not update the preview for %s: %v", phone, err)
	}

	return nil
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
