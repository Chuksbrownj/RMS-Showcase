package ai

import (
	"strconv"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/database"
)

// seedIncoming records a customer message at a chosen time. That is what makes a
// conversation "waiting for a reply" rather than merely recent, so the
// conversation row has to exist and point at it.
func seedIncoming(t *testing.T, db database.DB, phone string, ts int64, text string) {
	t.Helper()
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at)
		VALUES (?, 'Test Guest', 'AI_HANDLING', ?, ?)
		ON CONFLICT(phone) DO UPDATE SET
			last_message_text = excluded.last_message_text,
			last_message_at  = excluded.last_message_at`,
		phone, text, ts); err != nil {
		t.Fatalf("seed conversation: %v", err)
	}
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES (?, ?, 0, ?, ?)`,
		"seedin_"+phone+"_"+strconv.FormatInt(ts, 10), phone, text, ts); err != nil {
		t.Fatalf("seed inbound: %v", err)
	}
}

// seedAssistantReply leaves a conversation in the state the assistant creates:
// it has spoken last, so nobody is waiting on it.
func seedAssistantReply(t *testing.T, db database.DB, phone string, ts int64) {
	t.Helper()
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_conversations (phone, customer_name, handling_state, last_message_text, last_message_at)
		VALUES (?, 'Test Guest', 'AI_HANDLING', 'Here is our menu.', ?)
		ON CONFLICT(phone) DO UPDATE SET
			last_message_text = excluded.last_message_text,
			last_message_at  = excluded.last_message_at`,
		phone, ts); err != nil {
		t.Fatalf("seed conversation: %v", err)
	}
	if _, err := db.RawDB().Exec(`
		INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp)
		VALUES (?, ?, 1, 'Here is our menu.', ?)`,
		"seedout_"+phone+"_"+strconv.FormatInt(ts, 10), phone, ts); err != nil {
		t.Fatalf("seed outbound: %v", err)
	}
}

// The happy path: one guest, mid-exchange, waiting. This is the case the whole
// delivery exists for.
func TestSingleWaitingGuestIsFound(t *testing.T) {
	_, db := newHandoverTestApp(t)

	phone := "2348000000304"
	seedIncoming(t, db, phone, time.Now().Unix(), "yes go ahead")

	got, reason := ResolveGuestForOrder(db)
	if got != phone {
		t.Errorf("the single waiting guest should be found, got %q (%s)", got, reason)
	}
}

// A thread the assistant has already answered is not waiting. Identifying it as
// one would send a second confirmation into a finished conversation, which reads
// to the customer like a glitch.
func TestAnsweredConversationIsNotAWaitingGuest(t *testing.T) {
	_, db := newHandoverTestApp(t)

	now := time.Now().Unix()
	phone := "2348000000300"
	seedIncoming(t, db, phone, now-10, "what do you have?")
	seedAssistantReply(t, db, phone, now-5)

	got, _ := ResolveGuestForOrder(db)
	if got == phone {
		t.Error("a conversation the assistant already replied to is not waiting for an answer")
	}
}

// With nobody waiting the server must attribute the order to nobody, and say so.
// The alternative — picking the most recent thread regardless — is a guess.
func TestNoWaitingGuestMeansNoGuess(t *testing.T) {
	_, db := newHandoverTestApp(t)

	got, reason := ResolveGuestForOrder(db)
	if got != "" {
		t.Errorf("with no waiting guest the server must not pick one, got %q", got)
	}
	if reason == "" {
		t.Error("the refusal must be explained, or it is invisible in the log")
	}
}

// Two guests waiting at once is not an edge case, it is a busy service. The
// server must not choose: the wrong choice hands a stranger someone else's
// order number and bill.
func TestTwoWaitingGuestsMeansNoGuess(t *testing.T) {
	_, db := newHandoverTestApp(t)

	now := time.Now().Unix()
	seedIncoming(t, db, "2348000000301", now, "go ahead")
	seedIncoming(t, db, "2348000000302", now-1, "go ahead")

	got, reason := ResolveGuestForOrder(db)
	if got != "" {
		t.Errorf("with two guests waiting the server must not choose, got %q", got)
	}
	if reason == "" {
		t.Error("the refusal must be explained, or it is invisible in the log")
	}
}

// A stale thread from hours ago must not claim an order placed now. Without the
// window, the last message in the database wins and an old spam conversation
// would receive somebody's bill.
func TestOldUnansweredThreadIsTooOld(t *testing.T) {
	_, db := newHandoverTestApp(t)

	phone := "2348000000303"
	stale := time.Now().Unix() - int64(ConfirmWindow.Seconds()) - 600
	seedIncoming(t, db, phone, stale, "hello?")

	got, _ := ResolveGuestForOrder(db)
	if got != "" {
		t.Errorf("a thread from hours ago must not claim a new order, got %q", got)
	}
}
