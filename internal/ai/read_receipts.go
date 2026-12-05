package ai

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"

	"github.com/gofiber/fiber/v2"
)

// MarkConversationRead sends WhatsApp's read receipt for the newest message a
func (h *AIHandler) MarkConversationRead(c *fiber.Ctx) error {
	phone := normalizeAIPhone(c.Params("phone"))
	if phone == "" {
		return c.Status(400).JSON(fiber.Map{"error": "phone is required"})
	}

	res, clrErr := h.db.RawDB().Exec(`
		UPDATE ai_conversations
		SET unread_count = 0
		WHERE (phone = ? OR real_phone = ?) AND COALESCE(unread_count, 0) > 0`, phone, phone)
	if clrErr == nil {
		if affected, _ := res.RowsAffected(); affected > 0 && h.hub != nil {
			h.broadcastMessageUpdate("read", fiber.Map{
				"phone":        phone,
				"unread_count": 0,
			})
		}
	}

	var messageID, jid string
	err := h.db.RawDB().QueryRow(`
		SELECT m.id, COALESCE(cv.jid, '')
		FROM ai_messages m
		LEFT JOIN ai_conversations cv ON cv.phone = m.phone
		WHERE m.phone = ? AND m.is_from_me = 0
		ORDER BY m.timestamp DESC, m.rowid DESC
		LIMIT 1`, phone).Scan(&messageID, &jid)
	if errors.Is(err, sql.ErrNoRows) {
		return c.JSON(fiber.Map{"ok": true, "marked": false, "reason": "nothing from the guest to mark read"})
	}
	if err != nil {
		log.Printf("[AI] MarkConversationRead: lookup failed for %s: %v", phone, err)
		return c.Status(500).JSON(fiber.Map{"error": "could not read the conversation"})
	}

	remoteJid := jid
	if !strings.Contains(remoteJid, "@") {
		remoteJid = phone + "@s.whatsapp.net"
	}

	body, _ := json.Marshal(map[string]string{
		"remoteJid": remoteJid,
		"messageId": messageID,
	})
	url := bridgeBaseURL + "/sessions/" + bridgeSessionID + "/read"
	resp, err := bridgeClient.Post(url, "application/json", bytes.NewBuffer(body))
	if err != nil {
		log.Printf("[AI] MarkConversationRead: BRIDGE UNREACHABLE for %s -> %s: %v", phone, remoteJid, err)
		return c.Status(502).JSON(fiber.Map{
			"error":   "WhatsApp bridge unreachable - no read receipt was sent",
			"details": err.Error(),
		})
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		detail, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		log.Printf("[AI] MarkConversationRead: bridge refused for %s (status %d): %s",
			phone, resp.StatusCode, string(detail))
		return c.Status(502).JSON(fiber.Map{
			"error":   "WhatsApp bridge refused the read receipt - it was NOT sent",
			"details": string(detail),
		})
	}

	log.Printf("[AI] read receipt sent for %s (%s)", phone, messageID)
	return c.JSON(fiber.Map{"ok": true, "marked": true, "messageId": messageID})
}
