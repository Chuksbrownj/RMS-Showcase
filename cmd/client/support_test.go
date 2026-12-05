//go:build windows

package main

import (
	"archive/zip"
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSupportBundleRedactsSecretsAndExcludesDatabase(t *testing.T) {
	dir := t.TempDir()
	configPath := filepath.Join(dir, "client_config.json")
	logPath := filepath.Join(dir, "rms_client.log")
	uiDir := filepath.Join(dir, "ui_cache")
	if err := os.MkdirAll(uiDir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(logPath, []byte("token=super-secret\nAuthorization: Bearer abcdefghijklmnop\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(uiDir, "index.html"), []byte("<html></html>"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "rms_local.db"), []byte("not-a-real-db"), 0600); err != nil {
		t.Fatal(err)
	}

	telemetry := &telemetryStore{}
	telemetry.set(clientTelemetry{QueueDepth: 3, TransactionQueueDepth: 1, Online: false})

	ctx := &supportContext{
		telemetry:  telemetry,
		config:     ClientConfig{LanURL: "http://192.168.10.10:8080", PeerURL: "http://192.168.10.10:8083/?token=peer-secret", TunnelURL: "https://example.trycloudflare.com/?token=super-secret", ClientID: "client-1", ClientName: "Bar EPOS"},
		configPath: configPath,
		logDir:     dir,
		uiCacheDir: uiDir,
	}
	data, err := ctx.build()
	if err != nil {
		t.Fatal(err)
	}

	entries := readZipEntries(t, data)
	for _, required := range []string{"metadata.json", "config-redacted.json", "network.json", "telemetry.json", "logs/rms_client.log", "ui-cache-manifest.json", "README.txt"} {
		if _, ok := entries[required]; !ok {
			t.Fatalf("support bundle missing %s", required)
		}
	}
	if _, ok := entries["rms_local.db"]; ok {
		t.Fatal("support bundle must not include the SQLite database")
	}
	if strings.Contains(entries["config-redacted.json"], "super-secret") || strings.Contains(entries["config-redacted.json"], "peer-secret") {
		t.Fatal("peer/tunnel token was not redacted from config")
	}
	if strings.Contains(entries["network.json"], "super-secret") || strings.Contains(entries["network.json"], "peer-secret") {
		t.Fatal("peer/tunnel token was not redacted from network diagnostics")
	}
	if strings.Contains(entries["logs/rms_client.log"], "super-secret") || strings.Contains(entries["logs/rms_client.log"], "abcdefghijklmnop") {
		t.Fatal("log credentials were not redacted")
	}
	if !strings.Contains(entries["telemetry.json"], `"queue_depth": 3`) {
		t.Fatal("queue depth was not included in telemetry")
	}
}

func readZipEntries(t *testing.T, data []byte) map[string]string {
	t.Helper()
	reader, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	out := make(map[string]string, len(reader.File))
	for _, file := range reader.File {
		rc, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		content, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatal(err)
		}
		out[file.Name] = string(content)
	}
	return out
}
