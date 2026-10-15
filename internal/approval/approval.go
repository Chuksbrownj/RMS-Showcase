// Package approval carries short-lived signed authorisations for privileged
// actions (voiding a bill, opening the cash drawer, applying a discount).
//
// It exists as its own package because both the auth handler, which verifies the
// manager, and the order handler, which performs the action, need the same
// signing code — and internal/orders cannot import internal/server.
//
// A manager used to send their PIN twice: once to prove who they were, and again
// with the action itself. That is fragile in a specific, observable way — any
// approval route that does not hold a PIN (the fingerprint flow) authorises
// nothing, and the operator is told the override failed after it visibly
// succeeded. Verifying once and carrying a signed token removes the second
// secret entirely.
package approval

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"strconv"
	"strings"
	"time"

	"github.com/officialmsc/rms/internal/auth"
)

// TTL is deliberately short. An approval authorises one action within a couple
// of minutes of the manager authorising it — the window between tapping
// "approve" and the request landing.
const TTL = 2 * time.Minute

// Mint signs an approval for one manager and one action.
//
// The action is inside the signed payload, so an approval granted to void a bill
// cannot be replayed to open the cash drawer.
func Mint(managerID, action string) string {
	expires := time.Now().Add(TTL).Unix()
	payload := managerID + "|" + action + "|" + strconv.FormatInt(expires, 10)
	return base64.RawURLEncoding.EncodeToString([]byte(payload)) + "." + sign(payload)
}

func sign(payload string) string {
	mac := hmac.New(sha256.New, []byte(auth.GetJWTSecret()))
	mac.Write([]byte(payload))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// Verify checks the signature and expiry, and returns the authorising manager
// provided the approval was granted for this exact action.
//
// A malformed, tampered, expired or mismatched approval all return false with no
// error, because the correct response to all four is the same: ask for the PIN.
func Verify(token, action string) (string, bool) {
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return "", false
	}

	decoded, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", false
	}

	// Constant-time compare, over the same bytes Mint signed — the raw payload,
	// not its base64 form.
	if !hmac.Equal([]byte(parts[1]), []byte(sign(string(decoded)))) {
		return "", false
	}

	fields := strings.Split(string(decoded), "|")
	if len(fields) != 3 || fields[0] == "" {
		return "", false
	}
	expires, err := strconv.ParseInt(fields[2], 10, 64)
	if err != nil {
		return "", false
	}
	if time.Now().Unix() > expires {
		return "", false
	}
	if !strings.EqualFold(fields[1], action) {
		return "", false
	}
	return fields[0], true
}
