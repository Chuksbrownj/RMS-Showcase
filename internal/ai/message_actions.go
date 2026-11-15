package ai

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

var msgActionsMu sync.Mutex

type bridgeKey struct {
	RemoteJid   string `json:"remoteJid"`
	FromMe      bool   `json:"fromMe"`
	ID          string `json:"id"`
	Participant string `json:"participant,omitempty"`
}

// resolveTargetJID picks the outgoing WhatsApp JID for a phone thread.
// When preferRealForMedia is true and the account uses @lid, prefer @s.whatsapp.net
// using stored real_phone when known.
func resolveTargetJID(db database.DB, phone string, preferRealForMedia bool) (canonPhone, targetJID, realPhone string) {
	canonPhone = normalizeAIPhone(phone)
	if canonPhone == "" {
		canonPhone = strings.TrimSpace(phone)
	}
	var dbPhone, jid, rp string
	_ = db.RawDB().QueryRow(`
		SELECT phone, COALESCE(jid, ''), COALESCE(real_phone, '')
		FROM ai_conversations
		WHERE phone = ? OR real_phone = ? OR jid = ? OR jid = ?
		ORDER BY updated_at DESC LIMIT 1`,
		canonPhone, canonPhone, canonPhone+"@s.whatsapp.net", canonPhone+"@lid",
	).Scan(&dbPhone, &jid, &rp)

	if dbPhone != "" {
		canonPhone = dbPhone
	}
	realPhone = rp
	if jid == "" {
		if lJID, err := lookupJID(db, canonPhone); err == nil && lJID != "" {
			jid = lJID
		}
	}
	if jid == "" {
		clean := cleanPhoneDigits(canonPhone)
		if rp != "" {
			clean = cleanPhoneDigits(rp)
		}
		if clean != "" {
			jid = clean + "@s.whatsapp.net"
		}
	}
	targetJID = jid
	if preferRealForMedia && isLIDJID(targetJID) && rp != "" {
		if clean := cleanPhoneDigits(rp); clean != "" {
			lidBare := cleanPhoneDigits(strings.Split(targetJID, "@")[0])
			if clean != lidBare {
				targetJID = clean + "@s.whatsapp.net"
			}
		}
	}
	return canonPhone, targetJID, realPhone
}

// buildVerifiedLidFallback returns a verified @s.whatsapp.net fallback JID only
// when targetJID is an @lid address and realPhone holds distinct phone digits.
func buildVerifiedLidFallback(targetJID, realPhone string) string {
	if !isLIDJID(targetJID) {
		return ""
	}
	cleanReal := cleanPhoneDigits(realPhone)
	if len(cleanReal) < 7 || len(cleanReal) > 15 {
		return ""
	}
	lidBare := cleanPhoneDigits(strings.Split(targetJID, "@")[0])
	if cleanReal == lidBare {
		return ""
	}
	return cleanReal + "@s.whatsapp.net"
}

func postBridgeJSON(path string, payload interface{}) (int, []byte, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequest("POST", bridgeBaseURL+path, bytes.NewReader(raw))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := bridgeClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(resp.Body)
	return resp.StatusCode, buf.Bytes(), nil
}

func buildMessageKey(db database.DB, canonPhone, msgID string) (map[string]interface{}, bool, string) {
	var msgKeyJSON, text, mediaURL string
	var isFromMe bool
	_ = db.RawDB().QueryRow(`
		SELECT COALESCE(msg_key_json, ''), is_from_me, COALESCE(text, ''), COALESCE(media_url, '')
		FROM ai_messages
		WHERE id = ? AND phone = ?`,
		msgID, canonPhone,
	).Scan(&msgKeyJSON, &isFromMe, &text, &mediaURL)

	if msgKeyJSON != "" {
		var parsed map[string]interface{}
		if err := json.Unmarshal([]byte(msgKeyJSON), &parsed); err == nil && parsed["id"] != nil {
			if parsed["remoteJid"] == nil || parsed["remoteJid"] == "" {
				_, targetJID, _ := resolveTargetJID(db, canonPhone, false)
				parsed["remoteJid"] = targetJID
			}
			return parsed, isFromMe, text
		}
	}

	_, targetJID, _ := resolveTargetJID(db, canonPhone, false)
	return map[string]interface{}{
		"remoteJid": targetJID,
		"fromMe":    isFromMe,
		"id":        msgID,
	}, isFromMe, text
}

func (h *AIHandler) broadcastMessageUpdate(action string, payload fiber.Map) {
	if h.hub == nil {
		return
	}
	payload["action"] = action
	payload["timestamp"] = time.Now().Unix()
	h.hub.BroadcastWhatsAppMessage(payload)
}

func updateReactionsMap(existingJSON, reactor, emoji string) (string, map[string]string) {
	reactions := map[string]string{}
	if strings.TrimSpace(existingJSON) != "" {
		_ = json.Unmarshal([]byte(existingJSON), &reactions)
	}
	if reactor == "" {
		reactor = "me"
	}
	emoji = strings.TrimSpace(emoji)
	if emoji == "" {
		delete(reactions, reactor)
	} else if reactions[reactor] == emoji {
		// Clicking the same reaction toggles it off like WhatsApp.
		delete(reactions, reactor)
	} else {
		reactions[reactor] = emoji
	}
	if len(reactions) == 0 {
		return "", reactions
	}
	raw, err := json.Marshal(reactions)
	if err != nil {
		return existingJSON, reactions
	}
	return string(raw), reactions
}

// ReactMessage adds, updates, or toggles off a reaction emoji on a message and syncs to WhatsApp.
func (h *AIHandler) ReactMessage(c *fiber.Ctx) error {
	canonPhone, targetJID, _ := resolveTargetJID(h.db, c.Params("phone"), false)
	msgID := strings.TrimSpace(c.Params("messageID"))
	if canonPhone == "" || msgID == "" {
		return c.Status(400).JSON(fiber.Map{"error": "phone and messageID required"})
	}

	var req struct {
		Emoji  string `json:"emoji"`
		Remove bool   `json:"remove"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid request body"})
	}

	msgActionsMu.Lock()
	var existing string
	err := h.db.RawDB().QueryRow(`SELECT COALESCE(reactions_json, '') FROM ai_messages WHERE id = ? AND phone = ?`, msgID, canonPhone).Scan(&existing)
	if err != nil {
		msgActionsMu.Unlock()
		return c.Status(404).JSON(fiber.Map{"error": "message not found"})
	}

	targetEmoji := strings.TrimSpace(req.Emoji)
	if req.Remove {
		targetEmoji = ""
	}
	nextJSON, reactionsMap := updateReactionsMap(existing, "me", targetEmoji)
	sentEmoji := reactionsMap["me"] // empty if toggled off or removed

	if _, err := h.db.RawDB().Exec(`UPDATE ai_messages SET reactions_json = ? WHERE id = ? AND phone = ?`, nextJSON, msgID, canonPhone); err != nil {
		msgActionsMu.Unlock()
		return c.Status(500).JSON(fiber.Map{"error": "failed to update reaction"})
	}
	msgActionsMu.Unlock()

	// Forward native WhatsApp reaction best-effort to bridge
	if targetJID != "" {
		keyMap, _, _ := buildMessageKey(h.db, canonPhone, msgID)
		_, _, _ = postBridgeJSON("/sessions/"+bridgeSessionID+"/react", map[string]interface{}{
			"to":    targetJID,
			"key":   keyMap,
			"emoji": sentEmoji,
		})
	}

	h.broadcastMessageUpdate("reaction", fiber.Map{
		"phone":          canonPhone,
		"message_id":     msgID,
		"reactions_json": nextJSON,
	})

	return c.JSON(fiber.Map{
		"status":         "ok",
		"phone":          canonPhone,
		"message_id":     msgID,
		"reactions_json": nextJSON,
		"reactions":      reactionsMap,
	})
}

// StarMessage toggles or sets the starred status on a message in the local database.
func (h *AIHandler) StarMessage(c *fiber.Ctx) error {
	canonPhone, _, _ := resolveTargetJID(h.db, c.Params("phone"), false)
	msgID := strings.TrimSpace(c.Params("messageID"))
	if canonPhone == "" || msgID == "" {
		return c.Status(400).JSON(fiber.Map{"error": "phone and messageID required"})
	}

	var req struct {
		Starred *bool `json:"starred"`
	}
	_ = c.BodyParser(&req)

	var current bool
	if err := h.db.RawDB().QueryRow(`SELECT COALESCE(is_starred, 0) FROM ai_messages WHERE id = ? AND phone = ?`, msgID, canonPhone).Scan(&current); err != nil {
		return c.Status(404).JSON(fiber.Map{"error": "message not found"})
	}
	next := !current
	if req.Starred != nil {
		next = *req.Starred
	}
	val := 0
	if next {
		val = 1
	}
	if _, err := h.db.RawDB().Exec(`UPDATE ai_messages SET is_starred = ? WHERE id = ? AND phone = ?`, val, msgID, canonPhone); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to update star status"})
	}

	h.broadcastMessageUpdate("star", fiber.Map{
		"phone":      canonPhone,
		"message_id": msgID,
		"is_starred": next,
	})

	return c.JSON(fiber.Map{"status": "ok", "message_id": msgID, "is_starred": next})
}

// PinMessage toggles or sets the pinned status on a message within a chat.
func (h *AIHandler) PinMessage(c *fiber.Ctx) error {
	canonPhone, _, _ := resolveTargetJID(h.db, c.Params("phone"), false)
	msgID := strings.TrimSpace(c.Params("messageID"))
	if canonPhone == "" || msgID == "" {
		return c.Status(400).JSON(fiber.Map{"error": "phone and messageID required"})
	}

	var req struct {
		Pinned *bool `json:"pinned"`
	}
	_ = c.BodyParser(&req)

	var current bool
	if err := h.db.RawDB().QueryRow(`SELECT COALESCE(is_pinned, 0) FROM ai_messages WHERE id = ? AND phone = ?`, msgID, canonPhone).Scan(&current); err != nil {
		return c.Status(404).JSON(fiber.Map{"error": "message not found"})
	}
	next := !current
	if req.Pinned != nil {
		next = *req.Pinned
	}
	val := 0
	if next {
		val = 1
	}
	if _, err := h.db.RawDB().Exec(`UPDATE ai_messages SET is_pinned = ? WHERE id = ? AND phone = ?`, val, msgID, canonPhone); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to update pin status"})
	}

	h.broadcastMessageUpdate("pin", fiber.Map{
		"phone":      canonPhone,
		"message_id": msgID,
		"is_pinned":  next,
	})

	return c.JSON(fiber.Map{"status": "ok", "message_id": msgID, "is_pinned": next})
}

// EditMessage edits an outgoing text message on both WhatsApp (when supported) and the POS transcript.
func (h *AIHandler) EditMessage(c *fiber.Ctx) error {
	canonPhone, targetJID, _ := resolveTargetJID(h.db, c.Params("phone"), false)
	msgID := strings.TrimSpace(c.Params("messageID"))
	if canonPhone == "" || msgID == "" {
		return c.Status(400).JSON(fiber.Map{"error": "phone and messageID required"})
	}

	var req struct {
		Text string `json:"text"`
	}
	if err := c.BodyParser(&req); err != nil || strings.TrimSpace(req.Text) == "" {
		return c.Status(400).JSON(fiber.Map{"error": "updated message text is required"})
	}
	newText := strings.TrimSpace(req.Text)

	var isFromMe, deletedEverywhere bool
	err := h.db.RawDB().QueryRow(`SELECT is_from_me, COALESCE(deleted_for_everyone, 0) FROM ai_messages WHERE id = ? AND phone = ?`, msgID, canonPhone).Scan(&isFromMe, &deletedEverywhere)
	if err != nil {
		return c.Status(404).JSON(fiber.Map{"error": "message not found"})
	}
	if !isFromMe {
		return c.Status(400).JSON(fiber.Map{"error": "only outgoing messages can be edited"})
	}
	if deletedEverywhere {
		return c.Status(400).JSON(fiber.Map{"error": "cannot edit a deleted message"})
	}

	if targetJID != "" {
		keyMap, _, _ := buildMessageKey(h.db, canonPhone, msgID)
		_, _, _ = postBridgeJSON("/sessions/"+bridgeSessionID+"/edit-message", map[string]interface{}{
			"to":   targetJID,
			"key":  keyMap,
			"text": newText,
		})
	}

	if _, err := h.db.RawDB().Exec(`UPDATE ai_messages SET text = ?, is_edited = 1 WHERE id = ? AND phone = ?`, newText, msgID, canonPhone); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to update message text"})
	}
	_ = h.refreshConversationPreview(canonPhone)

	h.broadcastMessageUpdate("edit", fiber.Map{
		"phone":      canonPhone,
		"message_id": msgID,
		"text":       newText,
		"is_edited":  true,
	})

	return c.JSON(fiber.Map{
		"status":     "ok",
		"message_id": msgID,
		"text":       newText,
		"is_edited":  true,
	})
}

func loadLocalMediaByURL(mediaURL string) *models.AIMedia {
	u := strings.TrimSpace(mediaURL)
	if u == "" {
		return nil
	}
	var diskPath string
	switch {
	case strings.HasPrefix(u, "/media/receipts/"):
		name := filepath.Base(strings.TrimPrefix(u, "/media/receipts/"))
		diskPath = filepath.Join("media", "receipts", name)
		if _, err := os.Stat(diskPath); err != nil {
			if exe, eerr := os.Executable(); eerr == nil {
				alt := filepath.Join(filepath.Dir(exe), "media", "receipts", name)
				if _, aerr := os.Stat(alt); aerr == nil {
					diskPath = alt
				}
			}
		}
	case strings.HasPrefix(u, "/media/menu/"):
		rel := strings.TrimPrefix(u, "/media/menu/")
		parts := strings.SplitN(rel, "/", 2)
		if len(parts) == 2 {
			diskPath = filepath.Join(workspaceFlyerDir(parts[0]), filepath.Base(parts[1]))
		}
	default:
		return nil
	}
	raw, err := os.ReadFile(diskPath)
	if err != nil {
		return nil
	}
	mimeType := http.DetectContentType(raw)
	ext := strings.ToLower(filepath.Ext(diskPath))
	switch ext {
	case ".jpg", ".jpeg":
		mimeType = "image/jpeg"
	case ".png":
		mimeType = "image/png"
	case ".webp":
		mimeType = "image/webp"
	case ".ogg", ".opus":
		mimeType = "audio/ogg"
	case ".pdf":
		mimeType = "application/pdf"
	}
	media := &models.AIMedia{
		MimeType: mimeType,
		Base64:   base64.StdEncoding.EncodeToString(raw),
		Filename: filepath.Base(diskPath),
	}
	if compressed, changed := compressMediaForBridge(media); changed && compressed != nil {
		media = compressed
	}
	return media
}

// ForwardMessages forwards one or more messages from a chat to one or more destination customer chats.
func (h *AIHandler) ForwardMessages(c *fiber.Ctx) error {
	var req struct {
		SourcePhone string   `json:"source_phone"`
		MessageIDs  []string `json:"message_ids"`
		Targets     []string `json:"targets"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid request body"})
	}
	if len(req.MessageIDs) == 0 || len(req.Targets) == 0 {
		return c.Status(400).JSON(fiber.Map{"error": "message_ids and targets are required"})
	}

	srcCanon, _, _ := resolveTargetJID(h.db, req.SourcePhone, false)
	type forwardSrc struct {
		ID       string
		Text     string
		MediaURL string
	}
	srcMsgs := make([]forwardSrc, 0, len(req.MessageIDs))
	for _, mid := range req.MessageIDs {
		var text, mediaURL string
		var deleted bool
		err := h.db.RawDB().QueryRow(`
			SELECT COALESCE(text, ''), COALESCE(media_url, ''), COALESCE(deleted_for_everyone, 0)
			FROM ai_messages
			WHERE id = ? AND (? = '' OR phone = ?)`,
			mid, srcCanon, srcCanon,
		).Scan(&text, &mediaURL, &deleted)
		if err != nil || deleted {
			continue
		}
		if strings.TrimSpace(text) == "" && strings.TrimSpace(mediaURL) == "" {
			continue
		}
		srcMsgs = append(srcMsgs, forwardSrc{ID: mid, Text: text, MediaURL: mediaURL})
	}
	if len(srcMsgs) == 0 {
		return c.Status(404).JSON(fiber.Map{"error": "no forwardable messages found"})
	}

	sentCount := 0
	for _, rawTarget := range req.Targets {
		destCanon, destJID, _ := resolveTargetJID(h.db, rawTarget, false)
		if destJID == "" {
			continue
		}
		for _, m := range srcMsgs {
			media := loadLocalMediaByURL(m.MediaURL)
			sendDest := destJID
			if media != nil {
				_, mediaJID, _ := resolveTargetJID(h.db, rawTarget, true)
				if mediaJID != "" {
					sendDest = mediaJID
				}
			}
			payload := map[string]interface{}{
				"to":        sendDest,
				"text":      m.Text,
				"source":    "staff",
				"forwarded": true,
			}
			if media != nil {
				payload["media"] = media
			}
			status, respBody, err := postBridgeJSON("/sessions/"+bridgeSessionID+"/send", payload)
			if err != nil || status >= 400 {
				continue
			}
			var sendResp struct {
				MessageID  string `json:"messageId"`
				MsgKeyJSON string `json:"msgKeyJson"`
			}
			_ = json.Unmarshal(respBody, &sendResp)
			newID := strings.TrimSpace(sendResp.MessageID)
			if newID == "" {
				newID = fmt.Sprintf("fwd_%s_%d", destCanon, time.Now().UnixNano())
			}
			if _, insErr := h.db.RawDB().Exec(`
				INSERT OR IGNORE INTO ai_messages (id, phone, is_from_me, text, timestamp, media_url, msg_key_json, source_role)
				VALUES (?, ?, 1, ?, unixepoch(), ?, ?, 'staff')`,
				newID, destCanon, m.Text, m.MediaURL, sendResp.MsgKeyJSON,
			); insErr == nil {
				sentCount++
				preview := truncateForPreview(m.Text)
				if preview == "" && m.MediaURL != "" {
					preview = "[Media]"
				}
				_, _ = h.db.RawDB().Exec(`
					UPDATE ai_conversations SET last_message_text = ?, last_message_at = unixepoch(), updated_at = unixepoch() WHERE phone = ?`,
					preview, destCanon,
				)
				h.broadcastMessageUpdate("new", fiber.Map{
					"phone":       destCanon,
					"message_id":  newID,
					"is_from_me":  true,
					"text":        m.Text,
					"media_url":   m.MediaURL,
					"source_role": "staff",
				})
			}
		}
	}

	return c.JSON(fiber.Map{
		"status": "ok",
		"sent":   sentCount,
	})
}

// HandleMessageEvent receives phone/WhatsApp-Web synced message lifecycle events
// (reaction, revoke/delete-for-everyone, edit) from the Baileys bridge.
func (h *AIHandler) HandleMessageEvent(c *fiber.Ctx) error {
	var req struct {
		Type       string `json:"type"` // "reaction" | "revoke" | "edit"
		From       string `json:"from"`
		Phone      string `json:"phoneNumber"`
		MessageID  string `json:"messageId"`
		Emoji      string `json:"emoji"`
		Reactor    string `json:"reactor"`
		Text       string `json:"text"`
		FromMe     bool   `json:"fromMe"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid message event payload"})
	}
	rawLookup := req.Phone
	if rawLookup == "" {
		rawLookup = req.From
	}
	canonPhone, _, _ := resolveTargetJID(h.db, rawLookup, false)
	msgID := strings.TrimSpace(req.MessageID)
	if msgID == "" {
		return c.Status(400).JSON(fiber.Map{"error": "messageId required"})
	}

	switch strings.ToLower(strings.TrimSpace(req.Type)) {
	case "reaction":
		reactor := strings.TrimSpace(req.Reactor)
		if reactor == "" {
			if req.FromMe {
				reactor = "me"
			} else {
				reactor = "customer"
			}
		}
		msgActionsMu.Lock()
		var existing string
		err := h.db.RawDB().QueryRow(`SELECT COALESCE(reactions_json, '') FROM ai_messages WHERE id = ?`, msgID).Scan(&existing)
		if err != nil {
			msgActionsMu.Unlock()
			return c.JSON(fiber.Map{"status": "ignored"})
		}
		reactions := map[string]string{}
		if existing != "" {
			_ = json.Unmarshal([]byte(existing), &reactions)
		}
		if strings.TrimSpace(req.Emoji) == "" {
			delete(reactions, reactor)
		} else {
			reactions[reactor] = strings.TrimSpace(req.Emoji)
		}
		nextJSON := ""
		if len(reactions) > 0 {
			if raw, merr := json.Marshal(reactions); merr == nil {
				nextJSON = string(raw)
			}
		}
		_, _ = h.db.RawDB().Exec(`UPDATE ai_messages SET reactions_json = ? WHERE id = ?`, nextJSON, msgID)
		msgActionsMu.Unlock()

		h.broadcastMessageUpdate("reaction", fiber.Map{
			"phone":          canonPhone,
			"message_id":     msgID,
			"reactions_json": nextJSON,
		})
	case "revoke", "delete_for_everyone":
		var msgIsFromMe bool
		err := h.db.RawDB().QueryRow(`SELECT is_from_me FROM ai_messages WHERE id = ?`, msgID).Scan(&msgIsFromMe)
		if err != nil {
			return c.JSON(fiber.Map{"status": "ignored"})
		}
		tombstone := "🚫 This message was deleted"
		if msgIsFromMe {
			tombstone = "🚫 You deleted this message"
		}
		_, _ = h.db.RawDB().Exec(`UPDATE ai_messages SET text = ?, media_url = '', deleted_for_everyone = 1 WHERE id = ?`, tombstone, msgID)
		if canonPhone != "" {
			_ = h.refreshConversationPreview(canonPhone)
		}
		h.broadcastMessageUpdate("revoke", fiber.Map{
			"phone":                canonPhone,
			"message_id":           msgID,
			"text":                 tombstone,
			"deleted_for_everyone": true,
		})
	case "edit":
		newText := strings.TrimSpace(req.Text)
		if newText == "" {
			return c.JSON(fiber.Map{"status": "ignored"})
		}
		res, err := h.db.RawDB().Exec(`UPDATE ai_messages SET text = ?, is_edited = 1 WHERE id = ? AND COALESCE(deleted_for_everyone, 0) = 0`, newText, msgID)
		if err == nil {
			if aff, _ := res.RowsAffected(); aff > 0 {
				if canonPhone != "" {
					_ = h.refreshConversationPreview(canonPhone)
				}
				h.broadcastMessageUpdate("edit", fiber.Map{
					"phone":      canonPhone,
					"message_id": msgID,
					"text":       newText,
					"is_edited":  true,
				})
			}
		}
	}

	return c.JSON(fiber.Map{"status": "ok"})
}

// HandleCallEvent receives real-time incoming/missed/rejected WhatsApp call events from Baileys.
func (h *AIHandler) HandleCallEvent(c *fiber.Ctx) error {
	var req struct {
		CallID      string `json:"callId"`
		From        string `json:"from"`
		PhoneNumber string `json:"phoneNumber"`
		Name        string `json:"name"`
		Status      string `json:"status"` // "offer" | "ringing" | "timeout" | "reject" | "terminate"
		IsVideo     bool   `json:"isVideo"`
		IsGroup     bool   `json:"isGroup"`
		Timestamp   int64  `json:"timestamp"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid call event payload"})
	}
	if req.IsGroup {
		return c.JSON(fiber.Map{"status": "ignored_group"})
	}

	canonPhone, _, realPhone := resolveTargetJID(h.db, req.From, false)
	if req.PhoneNumber != "" && realPhone == "" {
		realPhone = normalizeAIPhone(req.PhoneNumber)
	}
	if realPhone == "" {
		realPhone = canonPhone
	}

	// Ensure conversation name lookup
	var dbName string
	_ = h.db.RawDB().QueryRow(`SELECT COALESCE(customer_name, '') FROM ai_conversations WHERE phone = ?`, canonPhone).Scan(&dbName)
	displayName := strings.TrimSpace(req.Name)
	if displayName == "" || displayName == "Guest" {
		if dbName != "" {
			displayName = dbName
		} else {
			displayName = realPhone
		}
	}
	displayPhone := DisplayPhone(realPhone, req.From, canonPhone)

	ts := req.Timestamp
	if ts <= 0 {
		ts = time.Now().Unix()
	}

	callKind := "Voice call"
	if req.IsVideo {
		callKind = "Video call"
	}

	status := strings.ToLower(strings.TrimSpace(req.Status))
	if h.hub != nil {
		h.hub.BroadcastWhatsAppCall(fiber.Map{
			"call_id":       req.CallID,
			"from":          req.From,
			"phone":         canonPhone,
			"real_phone":    realPhone,
			"display_phone": displayPhone,
			"name":          displayName,
			"status":        status,
			"is_video":      req.IsVideo,
			"timestamp":     ts,
		})
	}

	// Persist terminal call notices (missed / declined) into the chat transcript.
	if status == "timeout" || status == "reject" {
		msgText := fmt.Sprintf("📵 Missed %s", strings.ToLower(callKind))
		if status == "reject" {
			msgText = fmt.Sprintf("📵 Declined %s", strings.ToLower(callKind))
		}
		noticeID := fmt.Sprintf("call_%s_%s", req.CallID, status)
		if canonPhone != "" {
			_, _ = h.db.RawDB().Exec(`
				INSERT OR IGNORE INTO ai_messages (id, phone, is_from_me, text, timestamp, source_role)
				VALUES (?, ?, 0, ?, ?, 'system')`,
				noticeID, canonPhone, msgText, ts,
			)
			h.broadcastMessageUpdate("new", fiber.Map{
				"phone":       canonPhone,
				"message_id":  noticeID,
				"is_from_me":  false,
				"text":        msgText,
				"source_role": "system",
				"timestamp":   ts,
			})
		}
	}

	return c.JSON(fiber.Map{"status": "ok"})
}

// RejectCall asks the WhatsApp bridge to decline a ringing incoming call and optionally texts the caller.
func (h *AIHandler) RejectCall(c *fiber.Ctx) error {
	var req struct {
		CallID    string `json:"call_id"`
		From      string `json:"from"`
		Phone     string `json:"phone"`
		AutoReply string `json:"auto_reply"`
	}
	if err := c.BodyParser(&req); err != nil || strings.TrimSpace(req.CallID) == "" || strings.TrimSpace(req.From) == "" {
		return c.Status(400).JSON(fiber.Map{"error": "call_id and from are required"})
	}

	status, body, err := postBridgeJSON("/sessions/"+bridgeSessionID+"/reject-call", map[string]interface{}{
		"callId": req.CallID,
		"from":   req.From,
	})
	if err != nil {
		return c.Status(502).JSON(fiber.Map{"error": fmt.Sprintf("bridge unreachable: %v", err)})
	}
	if status >= 400 {
		return c.Status(status).JSON(fiber.Map{"error": fmt.Sprintf("bridge declined error: %s", string(body))})
	}

	canonPhone, _, _ := resolveTargetJID(h.db, req.Phone, false)
	if canonPhone == "" {
		canonPhone, _, _ = resolveTargetJID(h.db, req.From, false)
	}
	if h.hub != nil {
		h.hub.BroadcastWhatsAppCall(fiber.Map{
			"call_id": req.CallID,
			"from":    req.From,
			"phone":   canonPhone,
			"status":  "reject",
		})
	}

	if reply := strings.TrimSpace(req.AutoReply); reply != "" && canonPhone != "" {
		_ = SendViaBridge(h.db, canonPhone, reply)
	}
	return c.JSON(fiber.Map{"status": "ok", "call_id": req.CallID})
}
