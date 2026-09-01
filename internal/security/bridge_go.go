//go:build !rust_bridge

package security

import (
	"strings"

	"github.com/golang-jwt/jwt/v5"
	"github.com/officialmsc/rms/internal/auth"
)

// NewBridge returns a pure-Go security bridge that validates JWTs
// using the same HMAC secret as the auth middleware.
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

func (b *goBridge) SanitizeInput(input string) (string, error) {
	// Basic sanitization — trim whitespace, no further processing needed for pure-Go path
	return strings.TrimSpace(input), nil
}

func (b *goBridge) SignTransaction(payload []byte) (string, error) {
	// Not implemented for pure-Go path
	return "unsigned", nil
}
