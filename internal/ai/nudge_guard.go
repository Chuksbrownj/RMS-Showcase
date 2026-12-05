package ai

import (
	"fmt"
	"log"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
)

// MaxConsecutiveOutbound is how many messages we may send into a conversation
const MaxConsecutiveOutbound = 4

// NudgeState is what the bridge needs to know before it sends anything.
type NudgeState struct {
	Allowed    bool   `json:"allowed"`
	Unanswered int    `json:"unanswered"`
	Limit      int    `json:"limit"`
	Reason     string `json:"reason,omitempty"`
}

// consecutiveOutbound counts the run of our own messages at the end of the
func consecutiveOutbound(db database.DB, phone string) (int, error) {
	rows, err := db.RawDB().Query(`
		SELECT is_from_me FROM ai_messages
		WHERE phone = ?
		ORDER BY timestamp DESC, rowid DESC
		LIMIT 60`, phone)
	if err != nil {
		return 0, err
	}
	defer rows.Close()

	unanswered := 0
	for rows.Next() {
		var fromMe int
		if err := rows.Scan(&fromMe); err != nil {
			return unanswered, err
		}
		if fromMe == 0 {
			// The guest spoke. Everything before this point is answered.
			break
		}
		unanswered++
	}
	return unanswered, rows.Err()
}

// NudgeGuard is consulted by the bridge before it sends to WhatsApp.
func (h *AIHandler) NudgeGuard(c *fiber.Ctx) error {
	phone := normalizeAIPhone(c.Params("phone"))
	if phone == "" {
		return c.Status(400).JSON(NudgeState{
			Allowed: false, Limit: MaxConsecutiveOutbound,
			Reason: "a phone number is required",
		})
	}

	unanswered, err := consecutiveOutbound(h.db, phone)
	if err != nil {
		log.Printf("[AI] NudgeGuard: lookup failed for %s: %v", phone, err)
		return c.Status(503).JSON(NudgeState{
			Allowed: false, Limit: MaxConsecutiveOutbound,
			Reason: "could not confirm the conversation state; refusing to send",
		})
	}

	if unanswered >= MaxConsecutiveOutbound {
		log.Printf("[AI] NudgeGuard: BLOCKED %s after %d unanswered messages", phone, unanswered)
		return c.Status(429).JSON(NudgeState{
			Allowed:    false,
			Unanswered: unanswered,
			Limit:      MaxConsecutiveOutbound,
			Reason: fmt.Sprintf(
				"This guest has not replied after %d messages. WhatsApp policy does not allow more, so nothing was sent. "+
					"Do not try again in this conversation - wait until they write to you. "+
					"If a staff member needs to reach them, they should message from the POS instead.",
				unanswered),
		})
	}

	return c.JSON(NudgeState{
		Allowed:    true,
		Unanswered: unanswered,
		Limit:      MaxConsecutiveOutbound,
	})
}
