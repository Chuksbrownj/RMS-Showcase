package ai

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/officialmsc/rms/internal/database"
)

var (
	parenDigitsPattern = regexp.MustCompile(`\(\s*([+\d][\d\s-]{5,20}\d)\s*\)`)
	multiSpacePattern  = regexp.MustCompile(`[ \t]{2,}`)
)

func digitsOnly(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// LookupConversationIdentity looks up a conversation row in ai_conversations
// matching phone, real_phone, or jid and returns the stored key, real phone
// digits, jid, and staff-safe display phone (with leading "+" when known).
func LookupConversationIdentity(db database.DB, convPhoneOrJID string) (convPhone, realDigits, jid, displayPhone string) {
	raw := strings.TrimSpace(convPhoneOrJID)
	if raw == "" {
		return "", "", "", ""
	}
	lowerRaw := strings.ToLower(raw)
	norm := normalizeAIPhone(raw)

	if db != nil && db.RawDB() != nil {
		var dbPhone, dbReal, dbJID string
		err := db.RawDB().QueryRow(`
			SELECT COALESCE(phone, ''), COALESCE(real_phone, ''), COALESCE(jid, '')
			FROM ai_conversations
			WHERE phone = ? OR real_phone = ? OR jid = ? OR jid = ? OR jid = ?
			LIMIT 1`,
			norm, norm, raw, norm+"@lid", norm+"@s.whatsapp.net",
		).Scan(&dbPhone, &dbReal, &dbJID)
		if err == nil {
			realDigits = cleanPhoneDigits(dbReal)
			if realDigits != "" {
				displayPhone = "+" + realDigits
			} else if !isLIDJID(dbJID) && len(cleanPhoneDigits(dbPhone)) <= 13 {
				displayPhone = DisplayPhone(dbReal, dbJID, dbPhone)
			}
			return strings.TrimSpace(dbPhone), realDigits, strings.TrimSpace(dbJID), displayPhone
		}
	}

	if strings.Contains(lowerRaw, "@lid") {
		return norm, "", raw, ""
	}
	d := digitsOnly(norm)
	if len(d) > 13 {
		// Unlinked bare 14+ digit identifiers in WA storage are @lid tokens.
		return norm, "", "", ""
	}
	if clean := cleanPhoneDigits(d); clean != "" {
		return norm, "", "", "+" + clean
	}
	return norm, "", "", ""
}

// ResolveConversationDisplayPhone returns the safe human phone number (e.g.
// "+2348076179660") for a conversation, or "" when the chat is keyed by an
// @lid whose real number has not yet been revealed.
func ResolveConversationDisplayPhone(db database.DB, convPhoneOrJID string) string {
	_, _, _, disp := LookupConversationIdentity(db, convPhoneOrJID)
	return disp
}

// IsLIDPhoneCandidate reports whether digitsOrPhone is a WhatsApp @lid opaque
// identifier rather than a real customer phone number, and returns the
// conversation's real display phone ("+<digits>") if known.
func IsLIDPhoneCandidate(db database.DB, digitsOrPhone string, convPhoneHint string) (bool, string) {
	d := digitsOnly(digitsOrPhone)
	if len(d) < 7 {
		return false, ""
	}

	if strings.TrimSpace(convPhoneHint) != "" {
		dbPhone, realDigits, jid, disp := LookupConversationIdentity(db, convPhoneHint)
		hintDigits := digitsOnly(convPhoneHint)
		lidBare := jidDigits(jid)
		matchesHint := d == digitsOnly(dbPhone) || (hintDigits != "" && d == hintDigits) || (lidBare != "" && d == lidBare)
		if matchesHint {
			if realDigits != "" && d == realDigits {
				return false, ""
			}
			if isLIDJID(jid) || (realDigits != "" && realDigits != d) || len(d) > 13 {
				return true, disp
			}
		}
	}

	if db != nil && db.RawDB() != nil {
		var dbPhone, dbReal, dbJID string
		err := db.RawDB().QueryRow(`
			SELECT COALESCE(phone, ''), COALESCE(real_phone, ''), COALESCE(jid, '')
			FROM ai_conversations
			WHERE phone = ? OR jid = ? OR jid LIKE ?
			LIMIT 1`,
			d, d+"@lid", d+":%@lid",
		).Scan(&dbPhone, &dbReal, &dbJID)
		if err == nil {
			realDigits := cleanPhoneDigits(dbReal)
			if realDigits != "" && d == realDigits {
				return false, ""
			}
			if isLIDJID(dbJID) || (realDigits != "" && realDigits != d) || (realDigits == "" && len(d) > 13) {
				disp := ""
				if realDigits != "" {
					disp = "+" + realDigits
				}
				return true, disp
			}
			if strings.HasSuffix(strings.ToLower(dbJID), "@s.whatsapp.net") {
				return false, ""
			}
		}
	}

	if len(d) > 13 {
		return true, ResolveConversationDisplayPhone(db, convPhoneHint)
	}
	return false, ""
}

// SanitizeDeliveryText replaces any parenthesized WhatsApp @lid identifier in
// delivery strings/notes with the customer's real display phone, or strips the
// fake @lid digits if no real phone is known yet.
func SanitizeDeliveryText(db database.DB, convPhoneHint string, raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || !strings.Contains(s, "(") {
		return raw
	}

	convDisp := ResolveConversationDisplayPhone(db, convPhoneHint)
	changed := false
	strippedEmpty := false

	out := parenDigitsPattern.ReplaceAllStringFunc(raw, func(match string) string {
		isLID, repl := IsLIDPhoneCandidate(db, match, convPhoneHint)
		if !isLID {
			return match
		}
		changed = true
		if repl == "" {
			repl = convDisp
		}
		if repl != "" {
			return "(" + repl + ")"
		}
		strippedEmpty = true
		return ""
	})

	if !changed {
		return raw
	}
	if strippedEmpty {
		out = multiSpacePattern.ReplaceAllString(out, " ")
		out = strings.ReplaceAll(out, "Delivery: - ", "Delivery: ")
		out = strings.ReplaceAll(out, "Delivery Address: - ", "Delivery Address: ")
		out = strings.TrimSpace(out)
		out = strings.TrimPrefix(out, "- ")
	}
	return out
}

// SanitizeDeliveryLabel sanitizes a delivery order TableLabel, replacing/stripping
// any @lid phone and, when the customer's real WhatsApp phone is known and the
// header contains only their name without a phone, inserting the real phone.
func SanitizeDeliveryLabel(db database.DB, convPhoneHint string, label string) string {
	cleaned := SanitizeDeliveryText(db, convPhoneHint, label)
	if strings.TrimSpace(convPhoneHint) == "" {
		return cleaned
	}
	lower := strings.ToLower(strings.TrimSpace(cleaned))
	if !strings.HasPrefix(lower, "delivery:") {
		return cleaned
	}
	name, pNum, addr, landmark := extractDeliveryComponents(cleaned)
	if pNum == "" && name != "" && extractDeliveryRecipientName(cleaned) != "" {
		if convDisp := ResolveConversationDisplayPhone(db, convPhoneHint); convDisp != "" {
			return buildCanonicalDeliveryString(name, convDisp, addr, landmark)
		}
	}
	return cleaned
}

// SanitizePhoneInput rejects/replaces an incoming phone string that is actually
// a WhatsApp @lid identifier rather than a real telephone number.
func SanitizePhoneInput(db database.DB, convPhoneHint, rawPhone string) string {
	trimmed := strings.TrimSpace(rawPhone)
	if trimmed == "" {
		return ""
	}
	if isLID, repl := IsLIDPhoneCandidate(db, trimmed, convPhoneHint); isLID {
		if repl != "" {
			return repl
		}
		return ResolveConversationDisplayPhone(db, convPhoneHint)
	}
	return trimmed
}

func formatCustomerPhonePromptLine(db database.DB, convPhone string) string {
	disp := ResolveConversationDisplayPhone(db, convPhone)
	if disp != "" {
		return fmt.Sprintf("- Phone: %s", disp)
	}
	return "- Phone: Not shared on WhatsApp yet (NEVER invent or use internal chat IDs; ask the customer for an active delivery phone number if needed)"
}
