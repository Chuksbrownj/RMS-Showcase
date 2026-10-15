package approval

import (
	"encoding/base64"
	"strconv"
	"strings"
	"testing"
	"time"
)

// base64Payload hand-assembles a token for a chosen expiry, so the expiry path
// can be tested without sleeping.
func base64Payload(t *testing.T, managerID, action string, expiresAt time.Time) string {
	t.Helper()
	payload := managerID + "|" + action + "|" + strconv.FormatInt(expiresAt.Unix(), 10)
	return base64.RawURLEncoding.EncodeToString([]byte(payload)) + "." + sign(payload)
}

// A manager approving a void must produce something the void endpoint can accept
// without the PIN being sent a second time — that is the whole point.
func TestMintAndVerify(t *testing.T) {
	tok := Mint("emp_004", "VOID_ORDER")

	mgr, ok := Verify(tok, "VOID_ORDER")
	if !ok {
		t.Fatal("a freshly minted approval must verify")
	}
	if mgr != "emp_004" {
		t.Errorf("manager = %q, want emp_004", mgr)
	}
}

// The action is inside the signed payload so an approval granted to void a bill
// cannot be replayed to open the cash drawer.
func TestApprovalIsBoundToItsAction(t *testing.T) {
	tok := Mint("emp_004", "VOID_ORDER")

	if _, ok := Verify(tok, "DRAWER_OPEN"); ok {
		t.Error("an approval for one action must not authorise another")
	}
	if _, ok := Verify(tok, "DISCOUNT_APPROVAL"); ok {
		t.Error("an approval for one action must not authorise another")
	}
}

// Tampering with any part of the token must invalidate it.
func TestTamperedApprovalRejected(t *testing.T) {
	tok := Mint("emp_004", "VOID_ORDER")
	parts := strings.Split(tok, ".")

	t.Run("forged signature", func(t *testing.T) {
		if _, ok := Verify(parts[0]+".AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "VOID_ORDER"); ok {
			t.Error("a forged signature must not verify")
		}
	})
	t.Run("swapped signature", func(t *testing.T) {
		other := Mint("emp_999", "VOID_ORDER")
		otherParts := strings.Split(other, ".")
		swapped := parts[0] + "." + otherParts[1]
		if _, ok := Verify(swapped, "VOID_ORDER"); ok {
			t.Error("a payload signed for another manager must not verify")
		}
	})
	t.Run("garbage", func(t *testing.T) {
		for _, bad := range []string{"", ".", "a.b", "....", "not-a-token", parts[0], parts[1]} {
			if _, ok := Verify(bad, "VOID_ORDER"); ok {
				t.Errorf("garbage token %q must not verify", bad)
			}
		}
	})
}

// The approval is short-lived: an operator who walks away from an approved
// dialog must not leave a token that still works later.
func TestExpiredApprovalRejected(t *testing.T) {
	// Minted for a time in the past by hand-assembling the same signed format.
	expired := base64Payload(t, "emp_004", "VOID_ORDER", time.Now().Add(-time.Second))
	if _, ok := Verify(expired, "VOID_ORDER"); ok {
		t.Error("an expired approval must not verify")
	}

	current := base64Payload(t, "emp_004", "VOID_ORDER", time.Now().Add(TTL/2))
	if _, ok := Verify(current, "VOID_ORDER"); !ok {
		t.Error("an approval inside the TTL must verify")
	}

	// A correctly-signed token with a long expiry is accepted, and that is not a
	// hole: only Mint signs approvals and Mint always uses TTL, so the only way
	// to produce one is to already hold the signing key. Bound-checking the
	// expiry from above would only guard against a forged token, which the
	// signature already rejects.
	tamperedLongTTL := base64Payload(t, "emp_004", "VOID_ORDER", time.Now().Add(24*time.Hour))
	tamperedLongTTL = strings.Split(tamperedLongTTL, ".")[0] + ".AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	if _, ok := Verify(tamperedLongTTL, "VOID_ORDER"); ok {
		t.Error("a forged token with a long expiry must not verify")
	}
}

// The TTL has to be long enough to survive the round trip between approving and
// the action landing, and short enough not to be a lingering capability.
func TestTTLIsSane(t *testing.T) {
	if TTL < 30*time.Second {
		t.Errorf("TTL %s is too short to survive an approval round trip", TTL)
	}
	if TTL > 10*time.Minute {
		t.Errorf("TTL %s is long enough to be a lingering capability", TTL)
	}
}

// An approval must never be issued for an empty manager: that would authorise
// whoever presented it.
func TestEmptyManagerNotMinted(t *testing.T) {
	tok := Mint("", "VOID_ORDER")
	if _, ok := Verify(tok, "VOID_ORDER"); ok {
		t.Error("an approval with no manager must not verify")
	}
}
