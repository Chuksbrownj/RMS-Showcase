package security

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"

	"github.com/golang-jwt/jwt/v5"
	"github.com/officialmsc/rms/internal/auth"
)

// NewBridge returns a pure-Go security bridge that validates JWTs,
// signs transactions with HMAC-SHA256, and sanitises input.
func NewBridge() Bridge {
	return &goBridge{}
}

type goBridge struct{}

func (b *goBridge) ValidateJWT(tokenString string) (string, bool, error) {
	if tokenString == "" {
		return "", false, nil
	}

	token, err := jwt.Parse(tokenString, func(t *jwt.Token) (interface{}, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
			return nil, jwt.ErrSignatureInvalid
		}
		return auth.GetJWTSecret(), nil
	})
	if err != nil || !token.Valid {
		return "", false, nil
	}

	claims, ok := token.Claims.(jwt.MapClaims)
	if !ok {
		return "", false, nil
	}

	role, _ := claims["role"].(string)
	return strings.ToUpper(strings.TrimSpace(role)), true, nil
}

// SanitizeInput escapes HTML metacharacters and strips control characters,
// matching the behaviour of the former Rust sanitise_input function.
func (b *goBridge) SanitizeInput(input string) (string, error) {
	var bld strings.Builder
	bld.Grow(len(input))
	for _, c := range input {
		switch c {
		case '<':
			bld.WriteString("&lt;")
		case '>':
			bld.WriteString("&gt;")
		case '&':
			bld.WriteString("&amp;")
		case '"':
			bld.WriteString("&quot;")
		case '\'' :
			bld.WriteString("&#x27;")
		default:
			if c < 0x20 && c != '\n' && c != '\r' && c != '\t' {
				bld.WriteRune(' ')
			} else {
				bld.WriteRune(c)
			}
		}
	}
	return bld.String(), nil
}

// SignTransaction produces an HMAC-SHA256 hex signature of the payload,
// using the HMAC_SECRET environment variable (same as the Rust path).
func (b *goBridge) SignTransaction(payload []byte) (string, error) {
	secret := os.Getenv("HMAC_SECRET")
	if secret == "" {
		// No secret configured — return unsigned marker.
		return "unsigned", nil
	}
	h := hmac.New(sha256.New, []byte(secret))
	h.Write(payload)
	return hex.EncodeToString(h.Sum(nil)), nil
}
