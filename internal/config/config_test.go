package config

import (
	"strings"
	"testing"
	"time"
)

func TestLoadReadsShutdownTimeout(t *testing.T) {
	t.Setenv("SHUTDOWN_TIMEOUT_SECONDS", "17")
	if got := Load().ShutdownTimeout; got != 17*time.Second {
		t.Fatalf("ShutdownTimeout = %s, want 17s", got)
	}
}

func TestValidateRejectsIncompleteSyncConfiguration(t *testing.T) {
	cfg := &Config{Env: "development", SyncURL: "https://sync.example"}
	if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "SYNC_URL") {
		t.Fatalf("Validate() error = %v, want incomplete sync configuration error", err)
	}
}

func TestValidateRequiresProductionSecrets(t *testing.T) {
	cfg := &Config{Env: "production", DBPassphrase: "db", JWTSecret: "jwt", HMACSecret: "hmac"}
	if err := cfg.Validate(); err != nil {
		t.Fatalf("Validate() error = %v, want nil", err)
	}
	cfg.JWTSecret = ""
	if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "JWT_SECRET") {
		t.Fatalf("Validate() error = %v, want JWT_SECRET error", err)
	}
}
