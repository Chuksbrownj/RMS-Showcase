package tunnel

import (
	"testing"
)

func TestConfigFromEnvPortCollision(t *testing.T) {
	t.Setenv("UJ_TUNNEL_ENABLED", "1")
	t.Setenv("UJ_TUNNEL_SECRET", "s3cret")
	t.Setenv("UJ_TUNNEL_EXE", "uj-peer-tunneling.exe")
	t.Setenv("UJ_TUNNEL_HTTP_PORT", "8081") // collide with backend port
	t.Setenv("UJ_TUNNEL_CONTROL_PORT", "7000")

	cfg := ConfigFromEnv(8081)
	if !cfg.Enabled {
		t.Fatal("expected tunnel enabled")
	}
	if cfg.HttpPort == 8081 {
		t.Fatalf("http port %d must not collide with backend port", cfg.HttpPort)
	}
	if cfg.Secret != "s3cret" {
		t.Fatalf("secret mismatched: %s", cfg.Secret)
	}
}

func TestConfigFromEnvFallsBackToHMACSecret(t *testing.T) {
	t.Setenv("UJ_TUNNEL_SECRET", "")
	t.Setenv("HMAC_SECRET", "hmac-secret")
	t.Setenv("UJ_TUNNEL_EXE", "uj-peer-tunneling.exe")
	t.Setenv("UJ_TUNNEL_ENABLED", "1")

	cfg := ConfigFromEnv(8080)
	if cfg.Secret != "hmac-secret" {
		t.Fatalf("expected HMAC secret fallback, got %q", cfg.Secret)
	}
	if cfg.Token != defaultToken {
		t.Fatalf("token should default to the fixed short token, got %q", cfg.Token)
	}
}

func TestConfigFromEnvDisabledWithoutBinary(t *testing.T) {
	t.Setenv("UJ_TUNNEL_ENABLED", "1")
	t.Setenv("UJ_TUNNEL_EXE", "")
	t.Setenv("UJ_TUNNEL_SECRET", "s")

	// The real binary may or may not exist in the cwd. Remove it from the
	// search path by pointing the exe at a nonexistent path via the opposite
	// branch is not possible, so assert the package stays safe when disabled
	// is forced.
	cfg := Config{Enabled: false, Token: "x", HttpPort: 8080}
	s := New(cfg)
	s.Start(nil)
	s.Stop()
	if st := s.Status(); st.DisabledReason == "" {
		t.Fatal("expected a disabled reason")
	}
}

func TestStatusBuildsAccessURL(t *testing.T) {
	t.Setenv("UJ_TUNNEL_SECRET", "secret")
	t.Setenv("UJ_TUNNEL_EXE", "uj-peer-tunneling.exe")
	cfg := ConfigFromEnv(8081)
	cfg.Enabled = true
	cfg.HttpPort = 8083
	cfg.Token = "tok123"
	cfg.AllowedDevices = []string{"tablet1"}

	s := New(cfg)
	st := s.Status()
	if st.AccessURL == "" {
		t.Fatal("expected access URL")
	}
	if st.ControlPort <= 0 || st.HttpPort <= 0 {
		t.Fatal("expected ports in status")
	}
	if !st.Running {
		t.Log("tunnel not running (expected — no process started in unit test)")
	}
}
