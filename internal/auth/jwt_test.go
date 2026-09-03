package auth

import (
	"os"
	"testing"
)

func TestGetJWTSecret_Fallback(t *testing.T) {
	os.Unsetenv("JWT_SECRET")
	got := GetJWTSecret()
	if string(got) != "dev-secret-key" {
		t.Errorf("expected fallback 'dev-secret-key', got %q", string(got))
	}
}

func TestGetJWTSecret_EnvOverride(t *testing.T) {
	os.Setenv("JWT_SECRET", "my-custom-secret")
	defer os.Unsetenv("JWT_SECRET")

	got := GetJWTSecret()
	if string(got) != "my-custom-secret" {
		t.Errorf("expected 'my-custom-secret', got %q", string(got))
	}
}

func TestGetJWTSecret_ReturnsBytes(t *testing.T) {
	got := GetJWTSecret()
	if len(got) == 0 {
		t.Error("GetJWTSecret returned empty bytes")
	}
}
