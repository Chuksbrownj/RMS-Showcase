package security

import (
	"errors"
	"testing"
)

type testBridge struct {
	role  string
	valid bool
	err   error
}

func (b testBridge) ValidateJWT(string) (string, bool, error) { return b.role, b.valid, b.err }
func (testBridge) SanitizeInput(input string) (string, error) { return input, nil }
func (testBridge) SignTransaction([]byte) (string, error)     { return "signature", nil }

func TestValidateAndExtractRoleNormalizesDatabaseRoles(t *testing.T) {
	tests := map[string]string{
		"administrator": "ADMIN",
		"manager":       "MANAGER",
		"waiter":        "WAITER",
		"chef":          "CHEF_BARTENDER",
		"bartender":     "CHEF_BARTENDER",
	}
	for source, want := range tests {
		t.Run(source, func(t *testing.T) {
			service := NewSecurityService(testBridge{role: source, valid: true})
			got, err := service.ValidateAndExtractRole("Bearer token")
			if err != nil || got != want {
				t.Fatalf("ValidateAndExtractRole() = (%q, %v), want (%q, nil)", got, err, want)
			}
		})
	}
}

func TestValidateAndExtractRoleRejectsUnsupportedRole(t *testing.T) {
	service := NewSecurityService(testBridge{role: "owner", valid: true})
	if _, err := service.ValidateAndExtractRole("Bearer token"); err == nil {
		t.Fatal("ValidateAndExtractRole() accepted an unsupported role")
	}
}

func TestValidateAndExtractRoleReturnsBridgeError(t *testing.T) {
	service := NewSecurityService(testBridge{err: errors.New("signature invalid")})
	if _, err := service.ValidateAndExtractRole("Bearer token"); err == nil {
		t.Fatal("ValidateAndExtractRole() did not return bridge error")
	}
}
