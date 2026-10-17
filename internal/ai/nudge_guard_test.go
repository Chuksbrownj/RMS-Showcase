package ai

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/database"
)

// The guard is the last thing between the business number and a WhatsApp ban,
// and it sits on the path the bridge walks immediately before handing a message
// to WhatsApp. These tests pin the parts that matter: which run of messages it
// counts, where it stops, and that it fails shut.

// guardClock gives every transcript row a strictly increasing timestamp, which
// is what "the run of messages at the end" is defined against. Sharing it
// across the file keeps ordering meaningful when rows come from two different
// writers.
var guardClock int64

func newGuardTestApp(t *testing.T) (*fiber.App, database.DB) {
	t.Helper()
	aiTestDBCounter++
	dsn := fmt.Sprintf("file:ai_ng_%d_%s?mode=memory&cache=shared", aiTestDBCounter, t.Name())
	opened, err := database.Open(dsn, "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	h := NewAIHandler(opened)
	app := fiber.New()
	app.Post("/ai/outgoing", h.RecordOutgoing)
	app.Get("/ai/conversations/:phone/guard", h.NudgeGuard)
	return app, opened
}

// say writes one line of transcript the way production does: our own messages go
// through RecordOutgoing, because that is the route the bridge calls after a
// successful send and the route that does the handover and order linking.
func say(t *testing.T, app *fiber.App, db database.DB, phone string, fromMe bool, text string) {
	t.Helper()
	ts := atomic.AddInt64(&guardClock, 1)
	if fromMe {
		resp := postJSON(t, app, "/ai/outgoing", fmt.Sprintf(
			`{"to":%q,"text":%q,"messageId":"out_%d","timestamp":%d,"source":"ai"}`,
			phone, text, ts, ts))
		mustOK(t, resp, "record outgoing")
		return
	}
	if _, err := db.RawDB().Exec(
		`INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp) VALUES (?, ?, 0, ?, ?)`,
		fmt.Sprintf("in_%d", ts), phone, text, ts); err != nil {
		t.Fatalf("insert guest message: %v", err)
	}
}

func ask(t *testing.T, app *fiber.App, phone string) (int, NudgeState) {
	t.Helper()
	resp, err := app.Test(httptest.NewRequest("GET", "/ai/conversations/"+phone+"/guard", nil), 10000)
	if err != nil {
		t.Fatalf("guard: %v", err)
	}
	var st NudgeState
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		t.Fatalf("decode guard response: %v", err)
	}
	return resp.StatusCode, st
}

// A new conversation has nothing outstanding, so the first message must go.
func TestGuardAllowsTheFirstMessage(t *testing.T) {
	app, _ := newGuardTestApp(t)
	code, st := ask(t, app, "2348000000001")
	if code != 200 || !st.Allowed {
		t.Fatalf("first message: HTTP %d allowed=%v, want 200/true", code, st.Allowed)
	}
	if st.Unanswered != 0 {
		t.Errorf("unanswered = %d, want 0", st.Unanswered)
	}
	if st.Limit != MaxConsecutiveOutbound {
		t.Errorf("limit = %d, want %d", st.Limit, MaxConsecutiveOutbound)
	}
}

// The counter is the run of our messages at the END of the transcript.
func TestGuardCountsTheRunAtTheEnd(t *testing.T) {
	app, db := newGuardTestApp(t)
	const p = "2348000000002"
	say(t, app, db, p, true, "one")
	say(t, app, db, p, true, "two")
	say(t, app, db, p, true, "three")

	code, st := ask(t, app, p)
	if code != 200 || !st.Allowed {
		t.Fatalf("after 3 unanswered: HTTP %d allowed=%v, want 200/true", code, st.Allowed)
	}
	if st.Unanswered != 3 {
		t.Errorf("unanswered = %d, want 3", st.Unanswered)
	}
}

// The guest may have four unprompted messages and no more: with three already
// out, the fourth is still permitted; with four already out, the fifth is not.
func TestGuardAllowsExactlyTheLimit(t *testing.T) {
	app, db := newGuardTestApp(t)
	const p = "2348000000003"

	for i := 0; i < MaxConsecutiveOutbound-1; i++ {
		say(t, app, db, p, true, fmt.Sprintf("msg %d", i))
	}
	code, st := ask(t, app, p)
	if code != 200 || !st.Allowed {
		t.Fatalf("with %d out: HTTP %d allowed=%v, want 200/true",
			MaxConsecutiveOutbound-1, code, st.Allowed)
	}

	// That check has now passed and the fourth message may go out.
	say(t, app, db, p, true, "the fourth and last")

	code, st = ask(t, app, p)
	if code != 429 {
		t.Fatalf("with %d out: HTTP %d, want 429", MaxConsecutiveOutbound, code)
	}
	if st.Allowed {
		t.Error("with the limit reached: allowed = true, want false")
	}
	if st.Reason == "" {
		t.Error("with the limit reached: the agent needs to be told why, so it stops trying")
	}
}

// Messages sent BEFORE the guest's last word are answered and must not be
// counted — otherwise a long, resolved conversation would eventually silence
// the assistant for good.
func TestGuardIgnoresAnsweredHistory(t *testing.T) {
	app, db := newGuardTestApp(t)
	const p = "2348000000008"
	for i := 0; i < 40; i++ {
		say(t, app, db, p, true, fmt.Sprintf("old %d", i))
		say(t, app, db, p, false, fmt.Sprintf("reply %d", i))
	}
	code, st := ask(t, app, p)
	if code != 200 || !st.Allowed {
		t.Fatalf("resolved conversation: HTTP %d allowed=%v, want 200/true", code, st.Allowed)
	}
	if st.Unanswered != 0 {
		t.Errorf("unanswered = %d, want 0", st.Unanswered)
	}
}

// A guest writing in is consent to keep talking, and it must restart the count.
func TestGuardResetsWhenTheGuestReplies(t *testing.T) {
	app, db := newGuardTestApp(t)
	const p = "2348000000004"
	for i := 0; i < MaxConsecutiveOutbound+2; i++ {
		say(t, app, db, p, true, fmt.Sprintf("nudge %d", i))
	}
	if code, _ := ask(t, app, p); code != 429 {
		t.Fatalf("before the guest replies: HTTP %d, want 429", code)
	}

	say(t, app, db, p, false, "I am here")

	code, st := ask(t, app, p)
	if code != 200 || !st.Allowed {
		t.Fatalf("after the guest replies: HTTP %d allowed=%v, want 200/true", code, st.Allowed)
	}
	if st.Unanswered != 0 {
		t.Errorf("unanswered = %d, want 0 once the guest has spoken", st.Unanswered)
	}
}

// The count is scoped to one guest. A busy table must not silence the next one.
func TestGuardIsPerConversation(t *testing.T) {
	app, db := newGuardTestApp(t)
	const busy = "2348000000005"
	const quiet = "2348000000006"
	for i := 0; i <= MaxConsecutiveOutbound; i++ {
		say(t, app, db, busy, true, fmt.Sprintf("nudge %d", i))
	}
	if code, _ := ask(t, app, busy); code != 429 {
		t.Fatalf("busy conversation: HTTP %d, want 429", code)
	}
	code, st := ask(t, app, quiet)
	if code != 200 || !st.Allowed {
		t.Errorf("untouched conversation: HTTP %d allowed=%v, want 200/true", code, st.Allowed)
	}
}

// The bridge holds a full JID; the transcript is keyed on the bare number. If
// the parameter is not normalised the count reads as zero and the guard never
// fires, which is the failure mode this pins shut.
func TestGuardAcceptsAJID(t *testing.T) {
	app, db := newGuardTestApp(t)
	const p = "2348000000007"
	for i := 0; i <= MaxConsecutiveOutbound; i++ {
		say(t, app, db, p, true, fmt.Sprintf("nudge %d", i))
	}
	code, st := ask(t, app, p+"@s.whatsapp.net")
	if code != 429 || st.Allowed {
		t.Fatalf("JID form: HTTP %d allowed=%v, want 429/false", code, st.Allowed)
	}
}

// A staff reply is still a message from the business number, so it does not
// hand the assistant a fresh allowance — otherwise a member of staff replying
// once would let the assistant keep talking to a guest who has gone quiet.
func TestGuardDoesNotResetOnAStaffReply(t *testing.T) {
	app, db := newGuardTestApp(t)
	const p = "2348000000009"
	for i := 0; i < MaxConsecutiveOutbound; i++ {
		say(t, app, db, p, true, fmt.Sprintf("msg %d", i))
	}
	// SendMessage is the route the POS uses; it records an is_from_me row with
	// source "staff", exactly as written here.
	ts := atomic.AddInt64(&guardClock, 1)
	if _, err := db.RawDB().Exec(
		`INSERT INTO ai_messages (id, phone, is_from_me, text, timestamp) VALUES (?, ?, 1, ?, ?)`,
		fmt.Sprintf("staff_%d", ts), p, "on my way", ts); err != nil {
		t.Fatalf("insert staff message: %v", err)
	}

	code, st := ask(t, app, p)
	if code != 429 || st.Allowed {
		t.Fatalf("after staff reply: HTTP %d allowed=%v, want 429/false", code, st.Allowed)
	}
}
