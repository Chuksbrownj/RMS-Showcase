//go:build windows

package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/discovery"
)

func newRouteTestBackend(t *testing.T, lan, peer, cloudflare string) *BackendConnection {
	t.Helper()
	dir := t.TempDir()
	backend := newBackendConnection(ClientConfig{
		LanURL:    lan,
		PeerURL:   peer,
		TunnelURL: cloudflare,
	}, filepath.Join(dir, "client.json"), dir, dir)
	backend.discoverFunc = func(_, _ string, _, _ bool) discoveredEndpoints {
		return discoveredEndpoints{}
	}
	return backend
}

func healthyStation(t *testing.T) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/health" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(server.Close)
	return server
}

func routeSnapshot(backend *BackendConnection) (string, string, bool, string) {
	backend.mu.RLock()
	defer backend.mu.RUnlock()
	return backend.mode, backend.activeRaw, backend.cloudflareAvailable, backend.lastError
}

func TestDiscoverLANByUDP(t *testing.T) {
	srv := discovery.NewServer(8080, "RMS Test Station", "")
	if err := srv.Start(); err != nil {
		t.Skipf("UDP discovery port unavailable: %v", err)
	}
	defer srv.Stop()
	srv.SetPeerURL("http://127.0.0.1:8083/?token=testtoken")
	srv.SetCloudflareURL("https://test.trycloudflare.com")

	found := discoverLANByUDP(2 * time.Second)
	if found.LanURL == "" {
		t.Fatal("discoverLANByUDP did not return a LAN URL")
	}
	if !strings.Contains(found.PeerURL, ":8083") || !strings.Contains(found.PeerURL, "token=testtoken") {
		t.Fatalf("discoverLANByUDP peer URL = %q, want port 8083 and token", found.PeerURL)
	}
	if found.CloudflareURL != "https://test.trycloudflare.com" {
		t.Fatalf("discoverLANByUDP Cloudflare URL = %q", found.CloudflareURL)
	}
}

func TestMigrateClientConfigMovesLegacyPeerTunnel(t *testing.T) {
	cfg := ClientConfig{TunnelURL: "http://192.168.1.5:8083/?token=abc"}
	if !migrateClientConfig(&cfg) {
		t.Fatal("expected legacy peer tunnel to migrate")
	}
	if cfg.PeerURL != "http://192.168.1.5:8083/?token=abc" || cfg.TunnelURL != "" {
		t.Fatalf("unexpected migration result: peer=%q tunnel=%q", cfg.PeerURL, cfg.TunnelURL)
	}
}

func TestMigrateClientConfigKeepsCloudflareTunnel(t *testing.T) {
	cfg := ClientConfig{TunnelURL: "https://example.trycloudflare.com"}
	if migrateClientConfig(&cfg) {
		t.Fatal("Cloudflare tunnel must not be migrated to peer")
	}
	if cfg.PeerURL != "" || cfg.TunnelURL != "https://example.trycloudflare.com" {
		t.Fatalf("unexpected migration result: peer=%q tunnel=%q", cfg.PeerURL, cfg.TunnelURL)
	}
}

func TestRouteSelectionPrefersLANThenPeerThenApprovedCloudflare(t *testing.T) {
	lanServer := healthyStation(t)
	peerServer := healthyStation(t)
	cloudflareServer := healthyStation(t)

	backend := newRouteTestBackend(t, lanServer.URL, peerServer.URL, cloudflareServer.URL)
	backend.cloudflareConsent = true
	backend.checkConnectionOnce()
	mode, raw, _, _ := routeSnapshot(backend)
	if mode != "LAN" || raw != lanServer.URL {
		t.Fatalf("expected LAN route, got mode=%s raw=%s", mode, raw)
	}

	backend = newRouteTestBackend(t, "", peerServer.URL, cloudflareServer.URL)
	backend.cloudflareConsent = true
	backend.checkConnectionOnce()
	mode, raw, _, _ = routeSnapshot(backend)
	if mode != "PEER" || raw != peerServer.URL {
		t.Fatalf("expected peer route when LAN is absent, got mode=%s raw=%s", mode, raw)
	}

	backend = newRouteTestBackend(t, "", "http://127.0.0.1:1", cloudflareServer.URL)
	backend.checkConnectionOnce()
	mode, raw, available, lastError := routeSnapshot(backend)
	if mode != "OFFLINE" || raw != "" {
		t.Fatalf("expected Cloudflare to stay unused without consent, got mode=%s raw=%s", mode, raw)
	}
	if !available || !strings.Contains(lastError, "approval") {
		t.Fatalf("expected Cloudflare available + approval error, got available=%v error=%q", available, lastError)
	}

	backend.mu.Lock()
	backend.cloudflareConsent = true
	backend.mu.Unlock()
	backend.checkConnectionOnce()
	mode, raw, _, _ = routeSnapshot(backend)
	if mode != "TUNNEL" || raw != cloudflareServer.URL {
		t.Fatalf("expected approved Cloudflare route, got mode=%s raw=%s", mode, raw)
	}
}

func TestRefreshDiscoveredRoutesCachesFallbacksWithoutSwitching(t *testing.T) {
	lan := "http://192.168.1.20:8080"
	backend := newRouteTestBackend(t, lan, "", "")
	backend.discoverFunc = func(_, _ string, _, _ bool) discoveredEndpoints {
		return discoveredEndpoints{
			LanURL:        "http://192.168.1.99:8080",
			PeerURL:       "http://192.168.1.30:8083/?token=fresh",
			CloudflareURL: "https://fresh.trycloudflare.com",
		}
	}
	backend.mu.Lock()
	backend.mode = "LAN"
	backend.activeRaw = lan
	backend.mu.Unlock()

	backend.refreshDiscoveredRoutes()

	mode, raw, _, _ := routeSnapshot(backend)
	if mode != "LAN" || raw != lan {
		t.Fatalf("background discovery must not switch the active route: mode=%s raw=%s", mode, raw)
	}
	backend.mu.RLock()
	defer backend.mu.RUnlock()
	if backend.config.LanURL != lan {
		t.Fatalf("healthy LAN endpoint changed: %q", backend.config.LanURL)
	}
	if !strings.Contains(backend.config.PeerURL, "token=fresh") {
		t.Fatalf("peer fallback was not cached: %q", backend.config.PeerURL)
	}
	if backend.config.TunnelURL != "https://fresh.trycloudflare.com" {
		t.Fatalf("Cloudflare fallback was not cached: %q", backend.config.TunnelURL)
	}
}

func TestClientUIModuleCompatibilityGate(t *testing.T) {
	oldSettings := []byte(`<input id="diag-smart-input-lan">`)
	if clientUIModuleCompatible("js/screens/settings.js", oldSettings) {
		t.Fatal("stale settings module without peer/Cloudflare controls must be rejected")
	}
	if uiBundleCompatible(oldSettings) {
		t.Fatal("stale full UI bundle must be rejected")
	}
	newSettings := []byte(`<input id="diag-smart-input-peer"> cloudflare_approved applyNativeConnectionConfig refreshNativeLinks`)
	if !clientUIModuleCompatible("js/screens/settings.js", newSettings) {
		t.Fatal("current settings module must be accepted")
	}
	if !uiBundleCompatible(newSettings) {
		t.Fatal("current full UI bundle must be accepted")
	}
	if !clientUIModuleCompatible("js/main.js", oldSettings) {
		t.Fatal("other UI modules must keep using the cache")
	}
	if len(embeddedUIVersion()) != 16 {
		t.Fatalf("unexpected embedded UI version: %q", embeddedUIVersion())
	}
	if !shouldDownloadUIVersion("old", "", "new") {
		t.Fatal("a newer server UI should be downloaded")
	}
	if shouldDownloadUIVersion("same", "", "same") {
		t.Fatal("the current UI must not be downloaded again")
	}
	if shouldDownloadUIVersion("old", "rejected", "rejected") {
		t.Fatal("a known incompatible UI must not be downloaded again")
	}
}

func TestPrepareUICacheClearsOnlyOnClientUIChange(t *testing.T) {
	dir := t.TempDir()
	cacheDir := filepath.Join(dir, "ui_cache")
	stagingDir := filepath.Join(dir, "ui_staging")
	if err := os.MkdirAll(cacheDir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cacheDir, "old.html"), []byte("old"), 0644); err != nil {
		t.Fatal(err)
	}
	backend := newBackendConnection(ClientConfig{}, filepath.Join(dir, "client.json"), cacheDir, stagingDir)
	backend.prepareUICache()

	if _, err := os.Stat(filepath.Join(cacheDir, "old.html")); !os.IsNotExist(err) {
		t.Fatal("stale cached UI was not cleared")
	}
	backend.mu.RLock()
	version := backend.config.EmbeddedUI
	backend.mu.RUnlock()
	if version != embeddedUIVersion() {
		t.Fatalf("embedded UI version was not persisted: %q", version)
	}

	fresh := filepath.Join(cacheDir, "fresh.html")
	if err := os.WriteFile(fresh, []byte("fresh"), 0644); err != nil {
		t.Fatal(err)
	}
	backend.prepareUICache()
	if _, err := os.Stat(fresh); err != nil {
		t.Fatal("cache must be preserved when the embedded UI has not changed")
	}
}

func TestUpdateConfigStoresCloudflareWithoutImplicitConsent(t *testing.T) {
	dir := t.TempDir()
	backend := newBackendConnection(ClientConfig{}, filepath.Join(dir, "client.json"), dir, dir)
	// Keep the background health check out of this test.
	backend.checkMu.Lock()
	defer backend.checkMu.Unlock()

	backend.UpdateConfig("192.168.1.20", "192.168.1.20:8083/?token=abc", "https://example.trycloudflare.com", "Till 1", false)
	backend.mu.RLock()
	if backend.cloudflareConsent {
		backend.mu.RUnlock()
		t.Fatal("saving a Cloudflare URL must not grant consent")
	}
	if backend.config.TunnelURL != "https://example.trycloudflare.com" {
		backend.mu.RUnlock()
		t.Fatalf("Cloudflare URL not stored: %q", backend.config.TunnelURL)
	}
	if !strings.Contains(backend.config.PeerURL, "token=abc") {
		backend.mu.RUnlock()
		t.Fatalf("peer token was lost: %q", backend.config.PeerURL)
	}
	backend.mu.RUnlock()

	backend.UpdateConfig("192.168.1.20", "192.168.1.20:8083/?token=abc", "https://example.trycloudflare.com", "", true)
	backend.mu.RLock()
	if !backend.cloudflareConsent {
		backend.mu.RUnlock()
		t.Fatal("explicit Cloudflare approval was not stored")
	}
	backend.mu.RUnlock()

	backend.UpdateConfig("", "", "", "", false)
	backend.mu.RLock()
	defer backend.mu.RUnlock()
	if backend.cloudflareConsent || backend.config.TunnelURL != "" {
		t.Fatalf("clearing the tunnel must clear consent: approved=%v tunnel=%q", backend.cloudflareConsent, backend.config.TunnelURL)
	}
}

func TestUpdateConfigMigratesLegacyPeerField(t *testing.T) {
	dir := t.TempDir()
	backend := newBackendConnection(ClientConfig{}, filepath.Join(dir, "client.json"), dir, dir)
	backend.checkMu.Lock()
	defer backend.checkMu.Unlock()

	backend.UpdateConfig("", "", "http://192.168.1.20:8083/?token=legacy", "", false)
	backend.mu.RLock()
	defer backend.mu.RUnlock()
	if backend.config.TunnelURL != "" {
		t.Fatalf("legacy peer URL must not remain the Cloudflare tunnel: %q", backend.config.TunnelURL)
	}
	if !strings.Contains(backend.config.PeerURL, ":8083") || !strings.Contains(backend.config.PeerURL, "token=legacy") {
		t.Fatalf("legacy peer URL was not migrated: %q", backend.config.PeerURL)
	}
}

func TestNormalizeEndpointURLAddsDefaultRMSports(t *testing.T) {
	tests := []struct {
		name   string
		raw    string
		scheme string
		port   int
		want   string
	}{
		{name: "bare lan ip", raw: "192.168.10.10", scheme: "http", port: 8080, want: "http://192.168.10.10:8080"},
		{name: "lan ip without port", raw: "http://192.168.10.10", scheme: "http", port: 8080, want: "http://192.168.10.10:8080"},
		{name: "explicit lan port", raw: "192.168.10.10:9090", scheme: "http", port: 8080, want: "http://192.168.10.10:9090"},
		{name: "bare tunnel ip", raw: "192.168.137.171", scheme: "https", port: 8083, want: "http://192.168.137.171:8083"},
		{name: "public tunnel", raw: "https://example.trycloudflare.com", scheme: "https", port: 8083, want: "https://example.trycloudflare.com"},
		{name: "public http tunnel untouched", raw: "http://example.com", scheme: "https", port: 8083, want: "http://example.com"},
		{name: "https private host keeps 443", raw: "https://192.168.10.10", scheme: "http", port: 8080, want: "https://192.168.10.10"},
		{name: "uppercase scheme", raw: "HTTP://192.168.10.10", scheme: "http", port: 8080, want: "http://192.168.10.10:8080"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := normalizeEndpointURL(tt.raw, tt.scheme, tt.port); got != tt.want {
				t.Fatalf("normalizeEndpointURL(%q) = %q, want %q", tt.raw, got, tt.want)
			}
		})
	}
}

func TestShouldAdoptTunnelURL(t *testing.T) {
	tests := []struct {
		current    string
		discovered string
		want       bool
	}{
		{current: "", discovered: "https://new.trycloudflare.com", want: true},
		{current: "https://old.trycloudflare.com", discovered: "https://new.trycloudflare.com", want: true},
		{current: "https://stable.example.com", discovered: "https://new.trycloudflare.com", want: false},
		{current: "https://new.trycloudflare.com", discovered: "https://new.trycloudflare.com", want: false},
		{current: "", discovered: "", want: false},
	}
	for _, tt := range tests {
		if got := shouldAdoptTunnelURL(tt.current, tt.discovered); got != tt.want {
			t.Fatalf("shouldAdoptTunnelURL(%q, %q) = %v, want %v", tt.current, tt.discovered, got, tt.want)
		}
	}
}

func TestSanitizeClientNameAndMigrateTokenHeader(t *testing.T) {
	if got := sanitizeClientName("http://192.168.137.74:8083/?token=demo-token"); got != "" {
		t.Fatalf("expected token URL in client_name to be stripped, got %q", got)
	}
	if got := sanitizeClientName("Bar Terminal 1"); got != "Bar Terminal 1" {
		t.Fatalf("expected friendly terminal name to be preserved, got %q", got)
	}

	cfg := ClientConfig{
		ClientName: "http://192.168.137.74:8083/?token=demo-token",
	}
	if !migrateClientConfig(&cfg) {
		t.Fatal("expected migrateClientConfig to sanitize URL stored in ClientName")
	}
	if cfg.ClientName != "" {
		t.Fatalf("expected ClientName to be cleared, got %q", cfg.ClientName)
	}
	if cfg.PeerURL != "http://192.168.137.74:8083/?token=demo-token" {
		t.Fatalf("expected PeerURL to adopt token URL, got %q", cfg.PeerURL)
	}
}
