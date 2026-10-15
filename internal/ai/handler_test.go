package ai

import "testing"

func TestIsWhatsAppStatusJID(t *testing.T) {
	status := []string{
		"status@broadcast",
		"STATUS@BROADCAST",
		"status@broadcast:1",
	}
	for _, jid := range status {
		if !isWhatsAppStatusJID(jid) {
			t.Errorf("%q is a status broadcast and must be filtered", jid)
		}
	}

	people := []string{
		"2348121266163@s.whatsapp.net",
		"2348121266163@lid",
		"120363000000000000@g.us",
		"21685591875726@lid",
		"",
	}
	for _, jid := range people {
		if isWhatsAppStatusJID(jid) {
			t.Errorf("%q is a real conversation and must NOT be filtered", jid)
		}
	}
}

func TestNormalizeAIPhone(t *testing.T) {
	cases := map[string]string{
		"+2348121266163":               "2348121266163",
		"2348121266163":                "2348121266163",
		"2348121266163@s.whatsapp.net": "2348121266163",
		"2348121266163@lid":            "2348121266163",
		"21685591875726@lid:12":        "21685591875726",
	}
	for in, want := range cases {
		if got := normalizeAIPhone(in); got != want {
			t.Errorf("normalizeAIPhone(%q)=%q, want %q", in, got, want)
		}
	}
}
