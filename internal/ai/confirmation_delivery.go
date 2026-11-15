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
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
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
var reTableDigits = regexp.MustCompile(`(?i)(?:\btable\s*(?:no\.?\s*|#)?|\btbl_[a-z_]*|#)(\d+)\b`)

func normalizePhoneLastDigits(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	d := b.String()
	if len(d) > 10 {
		return d[len(d)-10:]
	}
	return d
}

// canonicalPhoneSet returns all known phone/LID/JID keys that refer to the same
// customer conversation so ownership checks treat aliases of one user as equal
// while blocking cross-customer contamination.
func canonicalPhoneSet(db database.DB, rawPhone string) map[string]bool {
	set := map[string]bool{}
	norm := normalizeAIPhone(rawPhone)
	if norm == "" {
		return set
	}
	set[norm] = true
	if suf := normalizePhoneLastDigits(norm); len(suf) >= 7 {
		set[suf] = true
	}
	if db == nil {
		return set
	}
	var dbPhone, realPhone, jid string
	if err := db.RawDB().QueryRow(`
		SELECT COALESCE(phone, ''), COALESCE(real_phone, ''), COALESCE(jid, '')
		FROM ai_conversations
		WHERE phone = ? OR real_phone = ? OR jid = ? OR jid = ?
		LIMIT 1`,
		norm, norm, norm+"@s.whatsapp.net", norm+"@lid").Scan(&dbPhone, &realPhone, &jid); err == nil {
		for _, v := range []string{dbPhone, realPhone, jid} {
			nv := normalizeAIPhone(v)
			if nv != "" {
				set[nv] = true
				if suf := normalizePhoneLastDigits(nv); len(suf) >= 7 {
					set[suf] = true
				}
			}
		}
	}
	return set
}

// SameConversationPhone reports whether two phone/LID identifiers belong to the
// same WhatsApp customer conversation.
func SameConversationPhone(db database.DB, phoneA, phoneB string) bool {
	na := normalizeAIPhone(phoneA)
	nb := normalizeAIPhone(phoneB)
	if na == "" || nb == "" {
		return false
	}
	if na == nb {
		return true
	}
	sa := canonicalPhoneSet(db, na)
	sb := canonicalPhoneSet(db, nb)
	for k := range sa {
		if sb[k] {
			return true
		}
	}
	return false
}

// LookupOrderOwnerPhone returns the canonical conversation phone that already
// owns orderID, preferring ai_conversation_orders (earliest binding) and falling
// back to ai_conversations pointers.
func LookupOrderOwnerPhone(db database.DB, orderID string) string {
	orderID = strings.TrimSpace(orderID)
	if db == nil || orderID == "" {
		return ""
	}
	var owner string
	_ = db.RawDB().QueryRow(`
		SELECT COALESCE(phone, '')
		FROM ai_conversation_orders
		WHERE order_id = ?
		ORDER BY linked_at ASC, rowid ASC
		LIMIT 1`, orderID).Scan(&owner)
	owner = strings.TrimSpace(owner)
	if owner != "" {
		return owner
	}
	_ = db.RawDB().QueryRow(`
		SELECT COALESCE(phone, '')
		FROM ai_conversations
		WHERE staged_order_id = ? OR linked_order_id = ?
		ORDER BY CASE WHEN staged_order_id = ? THEN 0 ELSE 1 END, updated_at ASC
		LIMIT 1`, orderID, orderID, orderID).Scan(&owner)
	return strings.TrimSpace(owner)
}

// IsOrderOwnedByAnotherPhone returns true (and the owning phone) if orderID is
// already linked to a different customer conversation than phone.
func IsOrderOwnedByAnotherPhone(db database.DB, orderID, phone string) (bool, string) {
	orderID = strings.TrimSpace(orderID)
	if db == nil || orderID == "" {
		return false, ""
	}

	var linkedPhones []string
	if rows, err := db.RawDB().Query(`
		SELECT COALESCE(phone, '')
		FROM ai_conversation_orders
		WHERE order_id = ?
		ORDER BY linked_at ASC, rowid ASC`, orderID); err == nil {
		defer rows.Close()
		for rows.Next() {
			var p string
			if rows.Scan(&p) == nil && strings.TrimSpace(p) != "" {
				linkedPhones = append(linkedPhones, strings.TrimSpace(p))
			}
		}
	}
	if len(linkedPhones) > 0 {
		for _, p := range linkedPhones {
			if strings.TrimSpace(phone) != "" && SameConversationPhone(db, p, phone) {
				return false, ""
			}
		}
		return true, linkedPhones[0]
	}

	if rows, err := db.RawDB().Query(`
		SELECT COALESCE(phone, '')
		FROM ai_conversations
		WHERE staged_order_id = ? OR linked_order_id = ?
		ORDER BY CASE WHEN staged_order_id = ? THEN 0 ELSE 1 END, updated_at ASC`, orderID, orderID, orderID); err == nil {
		defer rows.Close()
		var convPhones []string
		for rows.Next() {
			var p string
			if rows.Scan(&p) == nil && strings.TrimSpace(p) != "" {
				convPhones = append(convPhones, strings.TrimSpace(p))
			}
		}
		if len(convPhones) > 0 {
			if strings.TrimSpace(phone) != "" && SameConversationPhone(db, convPhones[0], phone) {
				return false, ""
			}
			return true, convPhones[0]
		}
	}

	return false, ""
}

// HasAnyRecentConversation reports whether any non-group WhatsApp guest chatted
// within the last 10 minutes.
func HasAnyRecentConversation(db database.DB) bool {
	if db == nil {
		return false
	}
	cutoff := time.Now().Add(-10 * time.Minute).Unix()
	var cnt int
	_ = db.RawDB().QueryRow(`
		SELECT COUNT(*)
		FROM ai_conversations c
		WHERE c.last_message_at >= ?
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@g.us'
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@newsletter'
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@broadcast'
		  AND LOWER(COALESCE(c.phone, '')) != 'status'`, cutoff).Scan(&cnt)
	return cnt > 0
}

type guestCandidate struct {
	phone         string
	realPhone     string
	customerName  string
	lastMessageAt int64
	inboundLower  string
	inboundDigits string
	savedLower    string
	savedDigits   string
	score         int
}

func extractMeaningfulTokens(raw string, minLen int) []string {
	stopWords := map[string]bool{
		"delivery": true, "landmark": true, "street": true, "road": true,
		"avenue": true, "close": true, "estate": true, "phase": true,
		"lagos": true, "abuja": true, "house": true, "plot": true,
		"beside": true, "opposite": true, "near": true, "gate": true,
		"none": true, "saved": true, "address": true, "guest": true,
		"customer": true, "unknown": true, "table": true, "restaurant": true,
		"grill": true, "walkin": true, "walk": true, "takeout": true,
		"with": true, "plate": true, "plates": true, "extra": true,
		"large": true, "small": true, "portion": true, "portions": true,
		"pack": true, "order": true, "drink": true, "piece": true,
		"pieces": true, "bottle": true, "file": true,
	}
	cleaned := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			return r
		}
		return ' '
	}, strings.ToLower(raw))
	seen := map[string]bool{}
	var out []string
	for _, tok := range strings.Fields(cleaned) {
		if len(tok) < minLen || stopWords[tok] || seen[tok] {
			continue
		}
		seen[tok] = true
		out = append(out, tok)
	}
	return out
}

// resolveGuestByOrderClues scores recently active non-group guests against
// order-specific clues (delivery phone/name/street/landmark, dine-in table,
// venue, and item keywords) and ONLY returns a phone when a single customer
// uniquely wins without tying.
func resolveGuestByOrderClues(db database.DB, tableLabel, workspaceID string, items []models.OrderItem) (string, string) {
	if db == nil {
		return "", "no db"
	}
	cutoffConv := time.Now().Add(-10 * time.Minute).Unix()
	rows, err := db.RawDB().Query(`
		SELECT c.phone, COALESCE(c.real_phone, ''), COALESCE(c.customer_name, ''), COALESCE(c.last_message_at, 0)
		FROM ai_conversations c
		WHERE c.last_message_at >= ?
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@g.us'
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@newsletter'
		  AND LOWER(COALESCE(c.jid, '')) NOT LIKE '%@broadcast'
		  AND LOWER(COALESCE(c.phone, '')) != 'status'
		ORDER BY c.last_message_at DESC
		LIMIT 20`, cutoffConv)
	if err != nil {
		return "", "candidate query failed: " + err.Error()
	}

	var candidates []guestCandidate
	for rows.Next() {
		var cand guestCandidate
		if rows.Scan(&cand.phone, &cand.realPhone, &cand.customerName, &cand.lastMessageAt) == nil && cand.phone != "" {
			candidates = append(candidates, cand)
		}
	}
	_ = rows.Close()
	if len(candidates) == 0 {
		return "", "no recent active guest conversation found"
	}

	msgCutoff := time.Now().Add(-15 * time.Minute).Unix()
	for i := range candidates {
		mRows, mErr := db.RawDB().Query(`
			SELECT COALESCE(text, '')
			FROM ai_messages
			WHERE phone = ? AND is_from_me = 0 AND timestamp >= ?
			ORDER BY timestamp DESC, rowid DESC
			LIMIT 12`, candidates[i].phone, msgCutoff)
		var msgs []string
		if mErr == nil {
			for mRows.Next() {
				var txt string
				if mRows.Scan(&txt) == nil && strings.TrimSpace(txt) != "" {
					msgs = append(msgs, strings.ToLower(txt))
				}
			}
			_ = mRows.Close()
		}
		joined := strings.Join(msgs, "\n")
		candidates[i].inboundLower = joined
		candidates[i].inboundDigits = normalizePhoneLastDigitsAll(joined)

		var homeA, offA, othA string
		_ = db.RawDB().QueryRow(`
			SELECT COALESCE(home_address, ''), COALESCE(office_address, ''), COALESCE(other_addresses_json, '')
			FROM ai_customer_profiles WHERE phone = ?`, candidates[i].phone).Scan(&homeA, &offA, &othA)
		saved := strings.ToLower(homeA + " " + offA + " " + othA)
		candidates[i].savedLower = saved
		candidates[i].savedDigits = normalizePhoneLastDigitsAll(saved)
	}

	recName, delPhone, delAddr, delLandmark := extractDeliveryComponents(tableLabel)
	delPhoneSuf := normalizePhoneLastDigits(delPhone)
	nameTokens := extractMeaningfulTokens(recName, 3)
	addrTokens := extractMeaningfulTokens(delAddr+" "+delLandmark, 4)

	var tableNumStr string
	if m := reTableDigits.FindStringSubmatch(tableLabel); len(m) > 1 {
		tableNumStr = strings.TrimLeft(m[1], "0")
		if tableNumStr == "" {
			tableNumStr = "0"
		}
	}

	// Build item token groups (each item counts at most once per candidate).
	var itemTokenGroups [][]string
	for _, it := range items {
		name := strings.TrimSpace(it.Name)
		if name == "" && it.ItemID != "" {
			if inv, err := db.GetInventoryItem(it.ItemID); err == nil && inv != nil {
				name = inv.Name
			}
		}
		if toks := extractMeaningfulTokens(name, 4); len(toks) > 0 {
			itemTokenGroups = append(itemTokenGroups, toks)
		}
	}

	bestIdx := -1
	bestScore := -1
	secondScore := -1

	for i := range candidates {
		c := &candidates[i]
		score := 0

		if len(delPhoneSuf) >= 7 {
			pSuf := normalizePhoneLastDigits(c.phone)
			rpSuf := normalizePhoneLastDigits(c.realPhone)
			if pSuf == delPhoneSuf || (rpSuf != "" && rpSuf == delPhoneSuf) {
				score += 20
			} else if strings.Contains(c.inboundDigits, delPhoneSuf) {
				score += 16
			} else if strings.Contains(c.savedDigits, delPhoneSuf) {
				score += 14
			}
		}

		if len(nameTokens) > 0 {
			cname := strings.ToLower(c.customerName)
			namePts := 0
			for _, tok := range nameTokens {
				if strings.Contains(cname, tok) || strings.Contains(c.inboundLower, tok) {
					namePts += 6
					if namePts >= 10 {
						break
					}
				}
			}
			score += namePts
		}

		if len(addrTokens) > 0 {
			addrPts := 0
			for _, tok := range addrTokens {
				if strings.Contains(c.inboundLower, tok) || strings.Contains(c.savedLower, tok) {
					addrPts += 4
					if addrPts >= 16 {
						break
					}
				}
			}
			score += addrPts
		}

		if tableNumStr != "" {
			padded := tableNumStr
			if len(padded) == 1 {
				padded = "0" + padded
			}
			if strings.Contains(c.inboundLower, "table "+tableNumStr) ||
				strings.Contains(c.inboundLower, "table "+padded) ||
				strings.Contains(c.inboundLower, "table #"+tableNumStr) ||
				strings.Contains(c.inboundLower, "table no "+tableNumStr) ||
				strings.Contains(c.inboundLower, "table no. "+tableNumStr) {
				score += 10
			}
		}

		if workspaceID == string(models.WorkspaceBarGrill) &&
			(strings.Contains(c.inboundLower, "bar") || strings.Contains(c.inboundLower, "grill")) {
			score += 2
		} else if workspaceID == string(models.WorkspaceRestaurant) &&
			strings.Contains(c.inboundLower, "restaurant") {
			score += 2
		}

		for _, grp := range itemTokenGroups {
			for _, tok := range grp {
				if strings.Contains(c.inboundLower, tok) {
					score += 5
					break
				}
			}
		}

		c.score = score
		if score > bestScore {
			secondScore = bestScore
			bestScore = score
			bestIdx = i
		} else if score > secondScore {
			secondScore = score
		}
	}

	if bestScore >= 4 && bestIdx >= 0 {
		if len(candidates) == 1 || bestScore > secondScore {
			return candidates[bestIdx].phone, ""
		}
		return "", fmt.Sprintf("multiple candidates tied on order clues (score %d) — refusing to guess", bestScore)
	}

	return "", "no distinguishing order clues matched"
}

func normalizePhoneLastDigitsAll(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// LinkStagedOrderToGuest associates a staged order with the guest conversation.
func LinkStagedOrderToGuest(db database.DB, orderID string) string {
	if db == nil || strings.TrimSpace(orderID) == "" {
		return ""
	}
	orderID = strings.TrimSpace(orderID)

	// If this order already belongs to a conversation, never re-link or steal it.
	if existingOwner := LookupOrderOwnerPhone(db, orderID); existingOwner != "" {
		return existingOwner
	}

	var ord *models.MasterOrder
	if o, err := db.GetOrder(orderID); err == nil && o != nil {
		ord = o
	}

	var phone, reason string
	if ord != nil {
		phone, reason = resolveGuestByOrderClues(db, ord.TableLabel, string(ord.WorkspaceID), ord.Items)
		if phone == "" && strings.Contains(reason, "tied") {
			log.Printf("[AI] LinkStagedOrderToGuest: ambiguous clues for order %s (%s) — deferring to /ai/outgoing", orderID, reason)
			return ""
		}
	}
	if phone == "" {
		phone, reason = ResolveGuestForOrder(db)
	}
	if phone == "" {
		phone, reason = resolveRecentSingleGuestFallback(db)
	}
	if phone == "" {
		log.Printf("[AI] LinkStagedOrderToGuest: no guest resolved for order %s: %s", orderID, reason)
		return ""
	}
	if owned, other := IsOrderOwnedByAnotherPhone(db, orderID, phone); owned {
		log.Printf("[AI] LinkStagedOrderToGuest: refusing to bind order %s to %s (already owned by %s)", orderID, phone, other)
		return other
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
	phone := LookupOrderOwnerPhone(db, orderID)
	if phone == "" {
		_ = db.RawDB().QueryRow(`
			SELECT phone FROM ai_conversations
			WHERE staged_order_id = ? OR linked_order_id = ?
			ORDER BY CASE WHEN staged_order_id = ? THEN 0 ELSE 1 END, last_message_at DESC
			LIMIT 1`, orderID, orderID, orderID).Scan(&phone)
	}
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
	if owned, owner := IsOrderOwnedByAnotherPhone(db, orderID, phone); owned {
		log.Printf("[AI] EnsureStagedOrderLinked: order %s belongs to %s, not %s", orderID, owner, phone)
		phone = owner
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

// ResolveActiveConversationPhone returns the active customer conversation
// phone ONLY when unambiguous (never guesses across multiple concurrent chats).
func ResolveActiveConversationPhone(db database.DB) string {
	if db == nil {
		return ""
	}
	phone, _ := ResolveGuestForOrder(db)
	if phone != "" {
		return phone
	}
	phone, _ = resolveRecentSingleGuestFallback(db)
	return phone
}

// ResolveActiveConversationPhoneForOrder identifies the active guest using
// order-specific hints (table/delivery details and requested items) before
// falling back to single-guest resolution. Refuses to guess if concurrent chats tie.
func ResolveActiveConversationPhoneForOrder(db database.DB, tableHint string, reqItems []models.OrderItemRequest) string {
	if db == nil {
		return ""
	}
	var hints []models.OrderItem
	for _, it := range reqItems {
		itemID := strings.TrimSpace(it.ItemID)
		if itemID == "" {
			itemID = strings.TrimSpace(it.ItemIDAlt)
		}
		if itemID == "" {
			itemID = strings.TrimSpace(it.ID)
		}
		itemName := strings.TrimSpace(it.Name)
		if itemName == "" && itemID != "" {
			_ = db.RawDB().QueryRow(`SELECT COALESCE(name, '') FROM menu_items WHERE id = ? OR item_id = ? LIMIT 1`, itemID, itemID).Scan(&itemName)
		}
		hints = append(hints, models.OrderItem{ItemID: itemID, Name: itemName})
	}
	if strings.TrimSpace(tableHint) != "" || len(hints) > 0 {
		phone, reason := resolveGuestByOrderClues(db, tableHint, "", hints)
		if phone != "" {
			return phone
		}
		if strings.Contains(reason, "tied") {
			return ""
		}
	}
	return ResolveActiveConversationPhone(db)
}

func DeliverOrderConfirmation(db database.DB, orderID, confirmation string) Delivery {
	orderID = strings.TrimSpace(orderID)
	var phone, reason string
	if orderID != "" {
		phone = LookupOrderOwnerPhone(db, orderID)
	}
	if phone == "" && orderID != "" {
		if ord, err := db.GetOrder(orderID); err == nil && ord != nil {
			phone, reason = resolveGuestByOrderClues(db, ord.TableLabel, string(ord.WorkspaceID), ord.Items)
			if phone == "" && strings.Contains(reason, "tied") {
				log.Printf("[AI] order %s: confirmation NOT auto-sent: %s", orderID, reason)
				return Delivery{Reason: reason}
			}
		}
	}
	if phone == "" {
		phone, reason = ResolveGuestForOrder(db)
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
	var phone, reason string
	if strings.TrimSpace(requestedTable) != "" {
		phone, reason = resolveGuestByOrderClues(db, requestedTable, "", nil)
		if phone == "" && strings.Contains(reason, "tied") {
			return Delivery{Reason: reason}
		}
	}
	if phone == "" {
		phone, reason = ResolveGuestForOrder(db)
	}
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
			"We couldn't find %s at %s. Valid tables: %s. Please check around your table and reply with your table number.",
			label, venueName, validTables,
		)
	} else {
		text = fmt.Sprintf(
			"We couldn't find %s at %s. Please check around your table (or ask for takeout) and reply here.",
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
	canonPhone, target, realPhone := resolveTargetJID(db, phone, false)
	if canonPhone != "" {
		phone = canonPhone
	}
	if target == "" || strings.HasSuffix(target, "@g.us") {
		if realPhone != "" {
			target = realPhone + "@s.whatsapp.net"
		} else {
			target = phone + "@s.whatsapp.net"
		}
	}

	bodyMap := map[string]interface{}{
		"to":     target,
		"text":   text,
		"source": "staff",
	}
	if fallback := buildVerifiedLidFallback(target, realPhone); fallback != "" {
		bodyMap["fallbackTo"] = fallback
	}
	if dedupeAiTurn {
		bodyMap["dedupeAiTurn"] = true
		if orderID != "" {
			bodyMap["orderId"] = orderID
		}
	}
	payload, _ := json.Marshal(bodyMap)
	bridgeURL := fmt.Sprintf("%s/sessions/%s/send", bridgeBaseURL, bridgeSessionID)

	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, bridgeURL, bytes.NewBuffer(payload))
	if err != nil {
		return fmt.Errorf("failed to create bridge request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := bridgeClient.Do(httpReq)
	var deliveryErr error
	var msgID, msgKeyJSON string

	if err != nil {
		deliveryErr = fmt.Errorf("bridge unreachable: %w", err)
	} else {
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		if resp.StatusCode != http.StatusOK {
			deliveryErr = fmt.Errorf("bridge rejected (status %d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
		} else {
			var ack struct {
				MessageID  string `json:"messageId"`
				MsgKeyJSON string `json:"msgKeyJson"`
			}
			_ = json.Unmarshal(body, &ack)
			msgID = ack.MessageID
			msgKeyJSON = ack.MsgKeyJSON
		}
	}

	if msgID == "" {
		msgID = fmt.Sprintf("msg_%s_%d", phone, time.Now().UnixNano())
	}

	// ALWAYS record into ai_messages and update conversation preview so the dashboard transcript
	// and guest view displays what was generated/sent without delay, even if the bridge is offline.
	if _, insErr := db.RawDB().Exec(`
		INSERT OR IGNORE INTO ai_messages (id, phone, is_from_me, text, timestamp, msg_key_json, source_role)
		VALUES (?, ?, 1, ?, unixepoch(), ?, 'ai')`, msgID, phone, text, msgKeyJSON); insErr != nil {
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
