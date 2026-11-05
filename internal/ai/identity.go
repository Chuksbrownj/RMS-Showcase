package ai

import "strings"

// Newer WhatsApp accounts are addressed by an opaque "@lid" identifier rather
// than by phone number. The digits in front of "@lid" look like a very long
// phone number but are not one, and showing them to staff as if they were is
// how the inbox ended up listing chats as "78576628052161".
//
// The real number only arrives when WhatsApp volunteers it alongside the
// message (the bridge forwards it as phoneNumber). These helpers keep that
// distinction in one place so the rest of the code never has to guess whether a
// run of digits is somebody's phone.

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
// E.164 number (7 to 15 digits).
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
//
// from is the JID the message came from; reported is the number the bridge
// extracted from WhatsApp's own metadata (a bare number or a phone JID). A
// "@s.whatsapp.net" JID already is the phone number. For an "@lid" JID the
// number is only known if the bridge supplied it, and an empty result means
// "not known" — never a guess.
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
// leading "+", or "" when WhatsApp has not revealed it.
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

