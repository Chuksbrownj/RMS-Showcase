package ai

import (
	"fmt"
	"log"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
)

// MaxConsecutiveOutbound is how many messages we may send into a conversation
// with no reply from the guest before we stop.
//
// This is a messaging-policy limit, not a politeness setting. WhatsApp accounts
// get flagged and then banned for messaging a number that is not engaging, and
// a business number is a valuable thing to lose: it is the only channel taking
// orders when the internet drops.
//
// The count is the original message plus up to three follow-ups. After that the
// guest has had four unprompted messages and one more is not a service, it is
// spam — and the only thing that can restart the count is the guest writing in,
// because that is consent to keep talking.
//
// Staff messages do not reset the count. WhatsApp's limit is on messages from
// the business *number*, whoever typed them: a staff member's unanswered
// message is one fewer message the business may send before it is treated as
// spamming the guest. Treating a staff reply as "answered" would be a loophole —
// the assistant would keep talking to a number that has in fact gone quiet.
const MaxConsecutiveOutbound = 4

// NudgeState is what the bridge needs to know before it sends anything.
type NudgeState struct {
	Allowed    bool   `json:"allowed"`
	Unanswered int    `json:"unanswered"`
	Limit      int    `json:"limit"`
	Reason     string `json:"reason,omitempty"`
}

// consecutiveOutbound counts the run of our own messages at the end of the
// transcript, which is exactly "how many have gone out since the guest last
// spoke".
//
// Counting from the transcript rather than a stored counter means the limit
// cannot drift out of step with reality: if a row is deleted, or the assistant
// sends through some other path, the number is still derived from what was
// actually said.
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
//
// It has to live here rather than in the agent: the agent decides WHAT to say,
// and it will happily keep saying it. The enforcement point is the last moment
// before the message leaves the device, and that is code we own.
func (h *AIHandler) NudgeGuard(c *fiber.Ctx) error {
	// The bridge holds a full JID ("21685591875726@s.whatsapp.net", or the
	// "@lid" form newer WhatsApp uses) but the transcript is keyed on the bare
	// number, so the parameter has to be normalised the same way the messages
	// themselves were or the count silently reads as zero and the guard never
	// fires.
	phone := normalizeAIPhone(c.Params("phone"))
	if phone == "" {
		return c.Status(400).JSON(NudgeState{
			Allowed: false, Limit: MaxConsecutiveOutbound,
			Reason: "a phone number is required",
		})
	}

	unanswered, err := consecutiveOutbound(h.db, phone)
	if err != nil {
		// Failing open would be the safe-looking choice and the wrong one:
		// an error here must not become a licence to keep messaging.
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
