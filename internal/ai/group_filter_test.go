package ai

import "testing"

// Group chats are out of scope entirely. The dangerous case is not the group JID
// itself — it is that Baileys reports the *participant* as the sender, and the
// conversation is keyed on the sender. Without this gate a line typed in a group
// is filed into that person's private thread and answered personally about
// something they said in front of a room.
func TestIsWhatsAppGroupJID(t *testing.T) {
	cases := map[string]struct {
		group bool
	}{
		"120363000000000000@g.us":            {true},
		"120363000000000000@G.US":            {true},
		"  120363000000000000@g.us  ":        {true},
		"120363111222333@g.us":               {true},
		"1@newsletter":                       {true},
		"120363000000000000@broadcast":       {true},
		"2348121266163@s.whatsapp.net":       {false},
		"21685591875726@lid":                 {false},
		"2348121266163":                      {false},
		"status@broadcast":                   {false},
		"":                                   {false},
		"2348121266163@s.whatsapp.net@extra": {false},
	}
	for jid, want := range cases {
		if got := isWhatsAppGroupJID(jid); got != want.group {
			t.Errorf("isWhatsAppGroupJID(%q) = %v, want %v", jid, got, want.group)
		}
	}
}

// Status broadcasts must keep their own gate and not be swallowed by the group
// one — they are reported differently and the bridge logs them distinctly.
func TestStatusJIDIsNotTreatedAsGroup(t *testing.T) {
	if !isWhatsAppStatusJID("status@broadcast") {
		t.Error("status@broadcast must still be recognised as a status")
	}
	if isWhatsAppGroupJID("status@broadcast") {
		t.Error("status@broadcast must not be classified as a group")
	}
}
