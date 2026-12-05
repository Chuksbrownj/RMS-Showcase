package ai

import "strings"

// Newer WhatsApp accounts are addressed by an opaque "@lid" identifier rather

// jidDigits returns the user part of a JID with any device suffix removed.
func jidDigits(jid string) string {
	user := strings.Split(strings.TrimSpace(jid), "@")[0]
	user = strings.Split(user, ":")[0]
	return strings.TrimPrefix(user, "+")
}

// isLIDJID reports whether a JID is one of WhatsApp's opaque identifiers.
func isLIDJID(jid string) bool {
	return strings.HasSuffix(strings.ToLower(strings.TrimSpace(jid)), "@lid")
}

// cleanPhoneDigits keeps only digits and rejects anything that cannot be an
func cleanPhoneDigits(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	d := b.String()
	if len(d) < 7 || len(d) > 15 {
		return ""
	}
	return d
}

// resolveRealPhone works out the customer's actual phone number.
func resolveRealPhone(from, reported string) string {
	if !isLIDJID(from) {
		if d := cleanPhoneDigits(jidDigits(from)); d != "" {
			return d
		}
	}
	if strings.Contains(reported, "@") && isLIDJID(reported) {
		// A LID passed off as a number is exactly the mistake being avoided.
		return ""
	}
	return cleanPhoneDigits(jidDigits(reported))
}

// DisplayPhone is the number to show staff for a conversation, formatted with a
func DisplayPhone(realPhone, jid, phone string) string {
	if d := cleanPhoneDigits(realPhone); d != "" {
		return "+" + d
	}
	if !isLIDJID(jid) {
		if d := cleanPhoneDigits(phone); d != "" {
			return "+" + d
		}
	}
	return ""
}

