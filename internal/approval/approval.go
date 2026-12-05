// Package approval carries short-lived signed authorisations for privileged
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
const TTL = 2 * time.Minute

// Mint signs an approval for one manager and one action.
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
func Verify(token, action string) (string, bool) {
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return "", false
	}

	decoded, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return "", false
	}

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
