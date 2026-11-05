package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRedactString(t *testing.T) {
	input := `GET http://127.0.0.1:8080/ws?token=tunnel-secret&auth_token=jwt-value&foo=1 ` +
		`Authorization: Bearer abcdefghijklmnopqrstuvwxyz ` +
		`{"password":"hunter2","api_key":"key-123"} ` +
		`Cookie: rms_client_token=local-secret`
	got := redactString(input)

	for _, secret := range []string{"tunnel-secret", "jwt-value", "abcdefghijklmnopqrstuvwxyz", "hunter2", "key-123", "local-secret"} {
		if strings.Contains(got, secret) {
			t.Fatalf("secret %q was not redacted from %q", secret, got)
		}
	}
	if !strings.Contains(got, "REDACTED") {
		t.Fatalf("expected redaction marker in %q", got)
	}
}

func TestRedactURLString(t *testing.T) {
	got := redactURLString("https://user:pass@example.com/ws?token=secret&foo=bar")
	if strings.Contains(got, "secret") || strings.Contains(got, "pass") {
		t.Fatalf("URL credentials were not redacted: %q", got)
	}
	if !strings.Contains(got, "foo=bar") {
		t.Fatalf("non-sensitive query parameter was lost: %q", got)
	}
}

func TestRotatingWriterKeepsBackups(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rms_client.log")
	writer, err := newRotatingWriter(path, 16, 2)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()

	chunk := []byte("0123456789")
	for i := 0; i < 3; i++ {
		if _, err := writer.Write(chunk); err != nil {
			t.Fatal(err)
		}
	}

	if info, err := os.Stat(path); err != nil || info.Size() == 0 {
		t.Fatalf("active log missing or empty: %v", err)
	}
	for _, suffix := range []string{".1", ".2"} {
		if _, err := os.Stat(path + suffix); err != nil {
			t.Fatalf("expected rotated log %s: %v", suffix, err)
		}
	}
	if _, err := os.Stat(path + ".3"); !os.IsNotExist(err) {
		t.Fatalf("unexpected extra backup: %v", err)
	}
}
