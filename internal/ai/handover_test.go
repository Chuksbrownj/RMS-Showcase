package ai

import "testing"

// The assistant cannot take a payment or carry a tray. The moment it tells a
// guest that a person has to step in, a member of staff is on the hook — and the
// guest is sitting there waiting. The flag exists so that request is visible on
// the dashboard instead of buried in a transcript nobody is watching.
func TestHandoverReasonSpotsAHandOff(t *testing.T) {
	handed := []string{
		"Payment is taken by a member of staff at your table when it arrives.",
		"A member of staff will come to take payment.",
		"Our staff will bring it over shortly.",
		"Please pay at the table.",
		"I'll have someone come to your table.",
		"I can transfer you to someone who can help.",
		"The cashier will settle the bill with you.",
	}
	for _, text := range handed {
		if reason, ok := handoverReason(text); !ok {
			t.Errorf("%q hands over to a person and must be flagged", text)
		} else if reason == "" {
			t.Errorf("%q flagged with no reason", text)
		}
	}
}

// The badge is worthless if it lights up on ordinary replies. Staff would learn
// to ignore it within a day, and then it protects no one.
func TestHandoverReasonIgnoresRoutineReplies(t *testing.T) {
	routine := []string{
		"Here's our menu: Suya N12, Ribs N26.",
		"Are you in the Restaurant or at Bar & Grill?",
		"What table number are you at?",
		"Our team has your order and is working on it now.",
		"Sorry, we are out of that today. Anything else?",
		"Would you like that with rice?",
	}
	for _, text := range routine {
		if reason, ok := handoverReason(text); ok {
			t.Errorf("%q is routine and must not raise a handover (got %q)", text, reason)
		}
	}
}

// A payment hand-off is the case that matters most, so the reason staff see
// should say so rather than the generic wording.
func TestHandoverReasonNamesPayment(t *testing.T) {
	reason, ok := handoverReason("Payment is taken by a member of staff at your table.")
	if !ok {
		t.Fatal("a payment hand-off must be flagged")
	}
	if !contains(reason, "payment") {
		t.Errorf("the reason should name payment so staff know why they are needed, got %q", reason)
	}
}

// Case and punctuation vary wildly in model output; detection must not depend
// on the assistant capitalising neatly.
func TestHandoverReasonIgnoresCase(t *testing.T) {
	for _, text := range []string{
		"MEMBER OF STAFF WILL COME",
		"our staff will settle this",
		"Payment Is Taken By Staff",
	} {
		if _, ok := handoverReason(text); !ok {
			t.Errorf("%q must be flagged regardless of case", text)
		}
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
