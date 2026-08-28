//go:build !rust_bridge

package security

import (
	"encoding/base64"
	"encoding/json"
	"log"
	"os"
	"strings"

	"github.com/officialmsc/rms/internal/models"
)

func NewBridge() Bridge {
	if os.Getenv("APP_ENV") == "production" {
		panic("security: rust_bridge build tag is required in production")
	}
	log.Println("[SECURITY] WARNING: Running with stub security bridge. Do NOT use in production.")
	return &stubBridge{}
}

type stubBridge struct{}

func (s *stubBridge) ValidateJWT(token string) (string, bool, error) {
	// Dev stub — inspect JWT payload or raw token if present
	trimmed := strings.TrimSpace(token)

	// 1. Direct role token check (e.g., "WAITER", "ADMIN", "SUPERADMIN", "MANAGER", "CHEF_BARTENDER")
	switch strings.ToUpper(trimmed) {
	case "WAITER":
		return string(models.RoleWaiter), true, nil
	case "MANAGER":
		return string(models.RoleManager), true, nil
	case "ADMIN", "SUPERADMIN":
		return string(models.RoleAdmin), true, nil
	case "CHEF_BARTENDER", "CHEF", "BARTENDER":
		return string(models.RoleChefBartender), true, nil
	}

	// 2. JWT token format (header.payload.signature)
	parts := strings.Split(trimmed, ".")
	if len(parts) >= 2 {
		payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
		if err != nil {
			payloadBytes, err = base64.StdEncoding.DecodeString(parts[1])
		}
		if err == nil {
			var claims struct {
				Role string `json:"role"`
			}
			if err := json.Unmarshal(payloadBytes, &claims); err == nil && claims.Role != "" {
				roleUpper := strings.ToUpper(strings.TrimSpace(claims.Role))
				switch roleUpper {
				case "WAITER":
					return string(models.RoleWaiter), true, nil
				case "MANAGER":
					return string(models.RoleManager), true, nil
				case "ADMIN", "SUPERADMIN":
					return string(models.RoleAdmin), true, nil
				case "CHEF_BARTENDER", "CHEF", "BARTENDER":
					return string(models.RoleChefBartender), true, nil
				default:
					return roleUpper, true, nil
				}
			}
		}
	}

	// Default fallback in development stub
	return string(models.RoleAdmin), true, nil
}

func (s *stubBridge) SanitizeInput(input string) (string, error) {
	return input, nil
}

func (s *stubBridge) SignTransaction(payload []byte) (string, error) {
	return "stub-sig-not-for-production", nil
}
