package ai

import "testing"

// The staff inbox listed chats as "78576628052161" because the digits in front
// of "@lid" were treated as a phone number. They are an opaque identifier.
func TestResolveRealPhone(t *testing.T) {
	cases := []struct {
		name     string
		from     string
		reported string
		want     string
	}{
		{"classic jid is the number", "2348121266163@s.whatsapp.net", "", "2348121266163"},
		{"device suffix stripped", "2348121266163:12@s.whatsapp.net", "", "2348121266163"},
		{"lid with reported number", "78576628052161@lid", "2348121266163@s.whatsapp.net", "2348121266163"},
		{"lid with bare reported digits", "78576628052161@lid", "2348121266163", "2348121266163"},
		{"lid with reported plus number", "78576628052161@lid", "+2348121266163", "2348121266163"},
		{"lid with nothing reported is unknown", "78576628052161@lid", "", ""},
		{"a reported lid is not a number", "78576628052161@lid", "99999999999999@lid", ""},
		{"too short is rejected", "78576628052161@lid", "12345", ""},
		{"too long is rejected", "78576628052161@lid", "1234567890123456", ""},
	}
	for _, tc := range cases {
		if got := resolveRealPhone(tc.from, tc.reported); got != tc.want {
			t.Errorf("%s: resolveRealPhone(%q, %q) = %q, want %q", tc.name, tc.from, tc.reported, got, tc.want)
		}
	}
}

func TestDisplayPhone(t *testing.T) {
	cases := []struct {
		name  string
		real  string
		jid   string
		phone string
		want  string
	}{
		{"known real number wins", "2348121266163", "78576628052161@lid", "78576628052161", "+2348121266163"},
		{"classic jid falls back to its own digits", "", "2348121266163@s.whatsapp.net", "2348121266163", "+2348121266163"},
		{"lid with no real number shows nothing", "", "78576628052161@lid", "78576628052161", ""},
		{"lid digits are never presented as a phone", "", "216986160201849@lid", "216986160201849", ""},
		{"no jid recorded yet uses the key when plausible", "", "", "2348121266163", "+2348121266163"},
	}
	for _, tc := range cases {
		if got := DisplayPhone(tc.real, tc.jid, tc.phone); got != tc.want {
			t.Errorf("%s: DisplayPhone(%q, %q, %q) = %q, want %q", tc.name, tc.real, tc.jid, tc.phone, got, tc.want)
		}
	}
}

