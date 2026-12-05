//go:build windows

package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"log/slog"
	"math"
	"mime"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/jchv/go-webview2"
	"github.com/officialmsc/rms/frontend"
	"github.com/officialmsc/rms/internal/cfd"
	"github.com/officialmsc/rms/internal/poledisplay"
	"github.com/officialmsc/rms/internal/printer"
)

//go:embed binaries/*
var bundledBinaries embed.FS

func writeFileIfChanged(dst string, data []byte, perm os.FileMode) {
	if st, err := os.Stat(dst); err == nil && !st.IsDir() && st.Size() == int64(len(data)) {
		return
	}
	_ = os.WriteFile(dst, data, perm)
}

func extractEmbeddedBinaries() {
	tempDir := filepath.Join(os.TempDir(), "rms-binaries")
	_ = os.MkdirAll(tempDir, 0777)

	appDataDir := os.Getenv("APPDATA")
	var clientBinDir string
	if appDataDir != "" {
		clientBinDir = filepath.Join(appDataDir, "RMSClient", "binaries")
		_ = os.MkdirAll(clientBinDir, 0777)
	}

	exePath, _ := os.Executable()
	exeDir := filepath.Dir(exePath)

	entries, err := bundledBinaries.ReadDir("binaries")
	if err != nil {
		log.Printf("[PoleDisplay] Error reading bundledBinaries: %v", err)
		return
	}

	var baseDriver []byte
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		data, err := bundledBinaries.ReadFile("binaries/" + name)
		if err != nil {
			continue
		}
		if baseDriver == nil && len(data) > 0 && strings.Contains(strings.ToLower(name), "display") {
			baseDriver = data
		}

		writeFileIfChanged(filepath.Join(tempDir, name), data, 0777)
		if clientBinDir != "" {
			writeFileIfChanged(filepath.Join(clientBinDir, name), data, 0777)
		}
		adj := filepath.Join(exeDir, name)
		if _, statErr := os.Stat(adj); os.IsNotExist(statErr) {
			_ = os.WriteFile(adj, data, 0777)
		}
	}

	// Extract zk9500 biometrics toolkit for local client fingerprint enrollment & timeclock
	exeZKDir := filepath.Join(exeDir, "binaries", "zk9500")
	_ = fs.WalkDir(bundledBinaries, "binaries/zk9500", func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		rel := strings.TrimPrefix(strings.TrimPrefix(path, "binaries/zk9500"), "/")
		relOS := filepath.FromSlash(rel)
		outTemp := filepath.Join(tempDir, "zk9500", relOS)
		outExe := filepath.Join(exeZKDir, relOS)
		var outAppData string
		if clientBinDir != "" {
			outAppData = filepath.Join(clientBinDir, "zk9500", relOS)
		}
		if d.IsDir() {
			_ = os.MkdirAll(outTemp, 0777)
			_ = os.MkdirAll(outExe, 0777)
			if outAppData != "" {
				_ = os.MkdirAll(outAppData, 0777)
			}
		} else {
			if data, readErr := bundledBinaries.ReadFile(path); readErr == nil {
				writeFileIfChanged(outTemp, data, 0777)
				writeFileIfChanged(outExe, data, 0777)
				if outAppData != "" {
					writeFileIfChanged(outAppData, data, 0777)
				}
			}
		}
		return nil
	})
	zkCandidates := []string{}
	if clientBinDir != "" {
		zkCandidates = append(zkCandidates, filepath.Join(clientBinDir, "zk9500", "zk9500-attendance.exe"))
	}
	zkCandidates = append(zkCandidates,
		filepath.Join(exeZKDir, "zk9500-attendance.exe"),
		filepath.Join(tempDir, "zk9500", "zk9500-attendance.exe"),
	)
	for _, zkPath := range zkCandidates {
		if _, statErr := os.Stat(zkPath); statErr == nil {
			_ = os.Setenv("ZK9500_EXE", zkPath)
			log.Printf("[ClientBiometrics] ZK9500 Biometrics bridge located at: %s", zkPath)
			go ensureClientZKTecoDriverInstalled(zkPath, false)
			break
		}
	}
	if batData, readErr := bundledBinaries.ReadFile("binaries/zk9500/driver/Install-ZKTeco-USB-Driver.bat"); readErr == nil && len(batData) > 0 {
		writeFileIfChanged(filepath.Join(exeDir, "Install-ZKTeco-USB-Driver.bat"), batData, 0777)
		if clientBinDir != "" {
			writeFileIfChanged(filepath.Join(clientBinDir, "Install-ZKTeco-USB-Driver.bat"), batData, 0777)
		}
	}

	// Ensure all standard alias names exist in all locations
	driverAliases := []string{
		"display.exe",
		"Display.exe",
		"epos_display.exe",
		"Epos_Display.exe",
		"epos_rare_display.exe",
		"epos_rear_display.exe",
	}

	if len(baseDriver) > 0 {
		for _, alias := range driverAliases {
			writeFileIfChanged(filepath.Join(tempDir, alias), baseDriver, 0777)
			if clientBinDir != "" {
				writeFileIfChanged(filepath.Join(clientBinDir, alias), baseDriver, 0777)
			}
			adj := filepath.Join(exeDir, alias)
			if _, statErr := os.Stat(adj); os.IsNotExist(statErr) {
				_ = os.WriteFile(adj, baseDriver, 0777)
			}
		}
	}
	log.Printf("[PoleDisplay] Embedded hardware drivers extracted to %s and %s", tempDir, clientBinDir)
}

func startLocalDisplayServer(priceChan chan<- string, access *localAccess) {
	mux := http.NewServeMux()
	mux.HandleFunc("/display", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}

		price := r.URL.Query().Get("price")
		if price == "" && r.Method == http.MethodPost {
			r.Body = http.MaxBytesReader(w, r.Body, 4<<10)
			body, _ := io.ReadAll(r.Body)
			var payload struct {
				Price string `json:"price"`
			}
			if err := json.Unmarshal(body, &payload); err == nil && payload.Price != "" {
				price = payload.Price
			} else {
				price = strings.TrimSpace(string(body))
			}
		}

		price = strings.TrimSpace(price)
		if len(price) > 128 {
			writeJSONError(w, http.StatusBadRequest, "price is too long")
			return
		}
		if price != "" {
			log.Printf("[PoleDisplay] Local loopback display trigger: %s", price)
			priceChan <- price
		}

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})

	mux.HandleFunc("/api/display", func(w http.ResponseWriter, r *http.Request) {
		r.URL.Path = "/display"
		mux.ServeHTTP(w, r)
	})

	protectedMux := access.protectDisplay(mux)
	for _, port := range []string{"18181", "18182", "18183"} {
		listener, err := net.Listen("tcp", "127.0.0.1:"+port)
		if err == nil {
			access.setPort(listener.Addr().(*net.TCPAddr).Port)
			log.Printf("[PoleDisplay] Local instant display daemon listening on http://127.0.0.1:%d/display", access.Port())
			go func(l net.Listener) {
				_ = http.Serve(l, securityHeaders(protectedMux))
			}(listener)
			return
		}
	}
	log.Printf("[PoleDisplay] Warning: could not bind local display daemon on ports 18181-18183")
}

func newHiddenCmd(name string, arg ...string) *exec.Cmd {
	cmd := exec.Command(name, arg...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd
}

var xprinterExe []byte

type ClientConfig struct {
	LanURL     string `json:"lan_url"`
	PeerURL    string `json:"peer_url,omitempty"`
	TunnelURL  string `json:"tunnel_url"` // Cloudflare Quick Tunnel / public fallback
	ClientID   string `json:"client_id"`
	ClientName string `json:"client_name"`
	UIVersion  string `json:"ui_version"`
	// EmbeddedUI tracks the bundled UI so a client update clears an older
	// server/UI cache before the first page load.
	EmbeddedUI string `json:"embedded_ui_version,omitempty"`
	// RejectedUI remembers an old Main Station bundle that lacked the route
	// controls, so the client does not re-download it on every launch.
	RejectedUI string `json:"rejected_ui_version,omitempty"`
}

func purgeWebViewCaches() {
	if !strings.EqualFold(os.Getenv("RMS_PURGE_CACHE"), "true") {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	appData := os.Getenv("APPDATA")
	if appData == "" {
		return
	}
	profile := filepath.Join(appData, filepath.Base(exe), "EBWebView", "Default")
	for _, sub := range []string{
		"Cache",
		"Code Cache",
		"GPUCache",
		"Service Worker",
		filepath.Join("Network", "Cache"),
	} {
		p := filepath.Join(profile, sub)
		if _, statErr := os.Stat(p); statErr != nil {
			continue
		}
		if rmErr := os.RemoveAll(p); rmErr != nil {
			log.Printf("[RMS] WebView cache purge: could not remove %s: %v", p, rmErr)
		} else {
			log.Printf("[RMS] WebView cache purged: %s", p)
		}
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Connection Manager (Dual Backend: LAN First, Tunnel as Fallback)
// ─────────────────────────────────────────────────────────────────────────────

type BackendConnection struct {
	mu           sync.RWMutex
	checkMu      sync.Mutex
	refreshOnce  sync.Once
	activeURL    *url.URL
	activeRaw    string
	mode         string // "LAN", "PEER", "TUNNEL", "OFFLINE"
	lastError    string
	lastChecked  time.Time
	config       ClientConfig
	configPath   string
	uiCacheDir   string
	uiStagingDir string
	// discoverFunc is replaceable in tests so route selection can be verified
	// without real UDP broadcasts or subnet scans.
	discoverFunc func(peerURL, tunnelURL string, force, deepScan bool) discoveredEndpoints
	versionCheck atomic.Bool
	isCartActive atomic.Bool
	// lanHealthySince debounces local recovery while running on a remote route.
	// It prevents a brief Wi-Fi blip from moving an in-flight payment between
	// endpoints more than once.
	lanHealthySince time.Time
	// cloudflareConsent is deliberately in-memory: after every app launch the
	// client must ask before using the slower internet tunnel. Saving a URL for
	// later use does not grant consent; only an explicit approval does.
	cloudflareConsent   bool
	cloudflareAvailable bool
}

func newBackendConnection(cfg ClientConfig, configPath, cacheDir, stagingDir string) *BackendConnection {
	return &BackendConnection{
		config:       cfg,
		configPath:   configPath,
		uiCacheDir:   cacheDir,
		uiStagingDir: stagingDir,
		discoverFunc: autoDiscoverEndpoints,
		mode:         "OFFLINE",
	}
}

func (b *BackendConnection) discover(peerURL, tunnelURL string, force, deepScan bool) discoveredEndpoints {
	if b.discoverFunc != nil {
		return b.discoverFunc(peerURL, tunnelURL, force, deepScan)
	}
	return autoDiscoverEndpoints(peerURL, tunnelURL, force, deepScan)
}

var (
	embeddedUIVersionOnce  sync.Once
	embeddedUIVersionValue string
)

// embeddedUIVersion hashes the UI bundled into this client binary. It matches
// the Main Station's hash algorithm, so a newer client never trusts an older
// server UI that lacks the native route controls.
func embeddedUIVersion() string {
	embeddedUIVersionOnce.Do(func() {
		h := sha256.New()
		_ = fs.WalkDir(frontend.FS, ".", func(path string, d fs.DirEntry, err error) error {
			if err == nil && !d.IsDir() {
				if data, readErr := frontend.FS.ReadFile(path); readErr == nil {
					h.Write(data)
				}
			}
			return nil
		})
		embeddedUIVersionValue = fmt.Sprintf("%x", h.Sum(nil))[:16]
	})
	return embeddedUIVersionValue
}

func uiBundleCompatible(settings []byte) bool {
	text := string(settings)
	return strings.Contains(text, "diag-smart-input-peer") &&
		strings.Contains(text, "cloudflare_approved") &&
		strings.Contains(text, "applyNativeConnectionConfig") &&
		strings.Contains(text, "refreshNativeLinks")
}

func shouldDownloadUIVersion(current, rejected, server string) bool {
	if server == "" || server == current || server == rejected {
		return false
	}
	return true
}

// clientUIModuleCompatible rejects a stale OTA settings or inventory module
// that would hide route controls or lack the autocomplete keydown guard.
func clientUIModuleCompatible(path string, data []byte) bool {
	switch path {
	case "js/screens/settings.js":
		return uiBundleCompatible(data)
	case "js/screens/inventory.js":
		return strings.Contains(string(data), "typeof e.key !== 'string'")
	case "js/screens/staff.js":
		return strings.Contains(string(data), "salaryViewMode")
	case "js/biometricStore.js":
		return !strings.Contains(string(data), "bio_emp_001_seed")
	case "css/layout.css":
		return !strings.Contains(string(data), "transform: scale(0.8)")
	default:
		return true
	}
}

// prepareUICache clears disk-cached UI from an older client build. Without this
// a new client can keep serving an old settings/navigation bundle even though
// its own embedded UI is current.
func (b *BackendConnection) prepareUICache() {
	version := embeddedUIVersion()
	b.mu.Lock()
	if b.config.EmbeddedUI == version {
		b.mu.Unlock()
		return
	}
	b.config.EmbeddedUI = version
	b.config.UIVersion = version
	b.config.RejectedUI = ""
	cfgCopy := b.config
	b.mu.Unlock()

	if err := os.RemoveAll(b.uiCacheDir); err != nil {
		log.Printf("[SmartClient] Could not clear stale UI cache: %v", err)
	}
	_ = os.RemoveAll(b.uiStagingDir)
	_ = os.MkdirAll(b.uiCacheDir, 0755)
	if data, err := json.MarshalIndent(cfgCopy, "", "  "); err == nil {
		_ = os.WriteFile(b.configPath, data, 0644)
	}
	log.Printf("[SmartClient] Embedded UI %s is current; cleared older cached UI", version)
}

func (b *BackendConnection) GetActiveURL() (*url.URL, string, string) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.activeURL, b.activeRaw, b.mode
}

func normalizeEndpointURL(raw string, defaultScheme string, defaultPort int) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	lowerRaw := strings.ToLower(raw)
	if !strings.HasPrefix(lowerRaw, "http://") && !strings.HasPrefix(lowerRaw, "https://") {
		if strings.HasPrefix(raw, "192.168.") || strings.HasPrefix(raw, "127.") || strings.HasPrefix(lowerRaw, "localhost") || strings.HasPrefix(raw, "10.") || strings.HasPrefix(raw, "172.") {
			raw = "http://" + raw
		} else {
			raw = defaultScheme + "://" + raw
		}
	}
	u, err := url.Parse(raw)
	if err != nil {
		return strings.TrimRight(raw, "/")
	}
	// A bare private/local address such as "192.168.10.10" should mean the
	// RMS port, not HTTP port 80. The connection modal deliberately remains,
	// but users should not have to remember :8080 or :8083.
	if defaultPort > 0 && u.Port() == "" && strings.EqualFold(u.Scheme, "http") && isLocalEndpointHost(u.Hostname()) {
		u.Host = net.JoinHostPort(u.Hostname(), fmt.Sprintf("%d", defaultPort))
	}
	return strings.TrimRight(u.String(), "/")
}

func isLocalEndpointHost(host string) bool {
	host = strings.TrimSpace(strings.ToLower(host))
	if host == "" {
		return false
	}
	if host == "localhost" || strings.HasSuffix(host, ".local") || !strings.Contains(host, ".") {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast()
	}
	return false
}

// isPeerEndpointURL recognises the token-gated uj-peer proxy. It listens on
// 8083 over plain HTTP inside the LAN, unlike the HTTPS Cloudflare fallback.
func isPeerEndpointURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return false
	}
	if strings.EqualFold(u.Scheme, "https") {
		return false
	}
	return u.Query().Get("token") != "" || u.Port() == "8083"
}

// isEndpointLikeName returns true when a register/terminal name actually
// contains a server URL, IP:port, or ?token=... query string (for example when
// a user accidentally pastes a connection link into the Terminal Name field).
func isEndpointLikeName(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	lower := strings.ToLower(s)
	if strings.Contains(lower, "http://") ||
		strings.Contains(lower, "https://") ||
		strings.Contains(lower, "token=") ||
		strings.Contains(lower, "?token") ||
		strings.Contains(lower, "/?") ||
		strings.Contains(lower, ".trycloudflare.com") ||
		strings.Contains(lower, ":8080") ||
		strings.Contains(lower, ":8083") ||
		strings.Contains(lower, "192.168.") ||
		strings.Contains(lower, "127.0.0.1") ||
		strings.Contains(lower, "localhost:") {
		return true
	}
	if u, err := url.Parse(s); err == nil && (u.Scheme != "" || u.Host != "" || u.RawQuery != "") {
		return true
	}
	return false
}

// sanitizeClientName ensures a URL or token address is never stored as a
// register name or displayed in the window title bar.
func sanitizeClientName(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || isEndpointLikeName(s) {
		return ""
	}
	return s
}

// migrateClientConfig upgrades client_config.json files written before the
// peer route existed. Older builds stored the peer URL in tunnel_url; treating
// it as Cloudflare made the client skip it or label it incorrectly. It also
// migrates and clears any URL/token accidentally saved in client_name.
func migrateClientConfig(cfg *ClientConfig) bool {
	if cfg == nil {
		return false
	}
	changed := false
	if strings.TrimSpace(cfg.PeerURL) == "" && isPeerEndpointURL(cfg.TunnelURL) {
		cfg.PeerURL = cfg.TunnelURL
		cfg.TunnelURL = ""
		changed = true
	}
	if isEndpointLikeName(cfg.ClientName) {
		rawName := strings.TrimSpace(cfg.ClientName)
		if strings.TrimSpace(cfg.PeerURL) == "" && isPeerEndpointURL(rawName) {
			cfg.PeerURL = normalizeEndpointURL(rawName, "http", 8083)
		} else if strings.TrimSpace(cfg.TunnelURL) == "" && strings.HasPrefix(strings.ToLower(rawName), "https://") {
			cfg.TunnelURL = normalizeEndpointURL(rawName, "https", 8083)
		} else if strings.TrimSpace(cfg.LanURL) == "" && strings.HasPrefix(strings.ToLower(rawName), "http://") {
			cfg.LanURL = normalizeEndpointURL(rawName, "http", 8080)
		}
		cfg.ClientName = ""
		changed = true
	}
	return changed
}

func buildEndpointURL(rawURL string, subpath string) string {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return ""
	}
	if !strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "https://") {
		rawURL = "http://" + rawURL
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return strings.TrimRight(rawURL, "/") + "/" + strings.TrimPrefix(subpath, "/")
	}

	basePath := strings.TrimRight(u.Path, "/")
	cleanSub := "/" + strings.TrimPrefix(subpath, "/")
	u.Path = basePath + cleanSub

	return u.String()
}

func pingEndpoint(rawURL string, timeout time.Duration) (bool, int64, string) {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return false, 0, "URL is empty"
	}
	targetHealth := buildEndpointURL(rawURL, "/api/v1/health")
	if targetHealth == "" {
		return false, 0, "Invalid URL format"
	}

	start := time.Now()
	c := http.Client{Timeout: timeout}

	resp, err := c.Get(targetHealth)
	elapsed := time.Since(start).Milliseconds()
	if err == nil {
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			return true, elapsed, ""
		}
	}

	// Fallback check on /api/v1/tunnel/status or root in case /health was filtered
	targetTunnel := buildEndpointURL(rawURL, "/api/v1/tunnel/status")
	resp2, err2 := c.Get(targetTunnel)
	elapsed2 := time.Since(start).Milliseconds()
	if err2 == nil {
		defer resp2.Body.Close()
		if resp2.StatusCode == http.StatusOK || resp2.StatusCode == http.StatusUnauthorized {
			return true, elapsed2, ""
		}
		return false, elapsed2, fmt.Sprintf("HTTP %d", resp2.StatusCode)
	}

	if err != nil {
		errStr := err.Error()
		if strings.Contains(errStr, "Client.Timeout") || strings.Contains(errStr, "deadline exceeded") {
			return false, elapsed, "Connection timed out"
		}
		if strings.Contains(errStr, "connect: connection refused") || strings.Contains(errStr, "No connection could be made") {
			return false, elapsed, "Connection refused (Station offline)"
		}
		return false, elapsed, errStr
	}

	return false, elapsed, fmt.Sprintf("HTTP %d", resp.StatusCode)
}

// checkEndpointFast is the LAN health probe. It uses a single short request so
// a wrong saved IP cannot delay discovery or tunnel fallback by several
// seconds. The detailed pingEndpoint result is still used by the settings UI.
func checkEndpointFast(targetURL string, timeout time.Duration) bool {
	targetHealth := buildEndpointURL(targetURL, "/api/v1/health")
	if targetHealth == "" {
		return false
	}
	client := http.Client{Timeout: timeout}
	resp, err := client.Get(targetHealth)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

const rmsDiscoveryPort = 8089

type lanBeacon struct {
	Service       string `json:"service"`
	Name          string `json:"name"`
	IP            string `json:"ip"`
	Port          int    `json:"port"`
	LanURL        string `json:"lan_url,omitempty"`
	PeerURL       string `json:"peer_url,omitempty"`
	CloudflareURL string `json:"cloudflare_url,omitempty"`
	TunnelURL     string `json:"tunnel_url,omitempty"` // legacy alias for Cloudflare
	Version       string `json:"version,omitempty"`
}

type discoveredEndpoints struct {
	LanURL        string
	PeerURL       string
	CloudflareURL string
}

func (d discoveredEndpoints) found() bool {
	return d.LanURL != "" || d.PeerURL != "" || d.CloudflareURL != ""
}

func isVirtualNetworkInterface(name string) bool {
	name = strings.ToLower(name)
	for _, token := range []string{
		"vethernet", "vmware", "virtualbox", "hyper-v", "docker", "wsl",
		"hamachi", "tailscale", "zerotier", "wireguard", "openvpn", "tap-",
		"tun", "npcap", "loopback",
	} {
		if strings.Contains(name, token) {
			return true
		}
	}
	return false
}

func discoveryBroadcastTargets() []string {
	targets := []string{
		fmt.Sprintf("127.0.0.1:%d", rmsDiscoveryPort),
		fmt.Sprintf("255.255.255.255:%d", rmsDiscoveryPort),
	}
	seen := map[string]bool{}
	for _, t := range targets {
		seen[t] = true
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return targets
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 || isVirtualNetworkInterface(iface.Name) {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipnet, ok := addr.(*net.IPNet)
			if !ok || ipnet.IP.To4() == nil || len(ipnet.Mask) != net.IPv4len {
				continue
			}
			ip := ipnet.IP.To4()
			broadcast := make(net.IP, net.IPv4len)
			for i := range broadcast {
				broadcast[i] = ip[i] | ^ipnet.Mask[i]
			}
			target := fmt.Sprintf("%s:%d", broadcast.String(), rmsDiscoveryPort)
			if !seen[target] {
				seen[target] = true
				targets = append(targets, target)
			}
		}
	}
	return targets
}

// discoverLANByUDP asks the Main Station's discovery responder for its current
// LAN, uj-peer and Cloudflare links. The server answers unicast to this
// ephemeral UDP socket, so no inbound client port or firewall rule is required.
func discoverLANByUDP(timeout time.Duration) discoveredEndpoints {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
	if err != nil {
		return discoveredEndpoints{}
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(timeout))

	request := []byte("RMS_DISCOVER")
	for _, rawTarget := range discoveryBroadcastTargets() {
		target, err := net.ResolveUDPAddr("udp4", rawTarget)
		if err != nil {
			continue
		}
		_, _ = conn.WriteToUDP(request, target)
	}

	buf := make([]byte, 4096)
	for {
		n, source, readErr := conn.ReadFromUDP(buf)
		if readErr != nil {
			return discoveredEndpoints{}
		}
		var beacon lanBeacon
		if json.Unmarshal(buf[:n], &beacon) != nil {
			continue
		}
		if beacon.Service != "" && beacon.Service != "rms_station" {
			continue
		}
		// Prefer the packet source address: the server may have several NICs,
		// and the source chosen by the OS is guaranteed to be routable back to
		// this client. The beacon's advertised IP is only a fallback.
		ip := ""
		if source != nil {
			ip = source.IP.String()
		}
		if ip == "" || ip == "0.0.0.0" {
			ip = strings.TrimSpace(beacon.IP)
		}
		if net.ParseIP(ip) == nil {
			continue
		}
		port := beacon.Port
		if port <= 0 || port > 65535 {
			port = 8080
		}

		lanURL := strings.TrimSpace(beacon.LanURL)
		if lanURL == "" {
			// Compatibility with older servers that only advertised ip/port.
			lanURL = fmt.Sprintf("http://%s:%d", ip, port)
		}
		peerURL := retargetPeerURL(beacon.PeerURL, ip)
		cloudflareURL := strings.TrimSpace(beacon.CloudflareURL)
		if cloudflareURL == "" {
			// Legacy servers used tunnel_url for the Cloudflare link.
			cloudflareURL = strings.TrimSpace(beacon.TunnelURL)
		}

		return discoveredEndpoints{
			LanURL:        lanURL,
			PeerURL:       peerURL,
			CloudflareURL: cloudflareURL,
		}
	}
}

// retargetPeerURL fixes a peer link that a server saved as 127.0.0.1. The
// token and port must be preserved because the peer proxy authenticates the
// first request with ?token=.
func retargetPeerURL(raw, host string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || host == "" {
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return raw
	}
	hostname := strings.ToLower(u.Hostname())
	if hostname != "" && hostname != "127.0.0.1" && hostname != "localhost" {
		return raw
	}
	if port := u.Port(); port != "" {
		u.Host = net.JoinHostPort(host, port)
	} else {
		u.Host = host
	}
	return u.String()
}

var (
	lastAutoDiscoverMu sync.Mutex
	lastAutoDiscover   time.Time
)

const autoDiscoverCooldown = 5 * time.Second

// autoDiscoverEndpoints scans UDP discovery, loopback, the known peer/tunnel
// host, and finally the local /24. A five-second cooldown prevents the health
// loop from flooding Wi-Fi while still allowing a server that was just started
// to be found quickly. UI actions pass force=true.
func autoDiscoverEndpoints(peerURL, tunnelURL string, force bool, deepScan bool) discoveredEndpoints {
	lastAutoDiscoverMu.Lock()
	if !force && !lastAutoDiscover.IsZero() && time.Since(lastAutoDiscover) < autoDiscoverCooldown {
		lastAutoDiscoverMu.Unlock()
		return discoveredEndpoints{}
	}
	lastAutoDiscover = time.Now()
	lastAutoDiscoverMu.Unlock()

	if discovered := discoverLANByUDP(800 * time.Millisecond); discovered.found() {
		return discovered
	}

	// Older servers do not have the UDP responder. Try the local machine first.
	for _, cand := range []string{"http://127.0.0.1:8080", "http://localhost:8080"} {
		if checkEndpointFast(cand, 300*time.Millisecond) {
			return discoveredEndpoints{LanURL: cand}
		}
	}

	// These extra probes are for explicit Auto-Detect. The health loop already
	// probes the saved peer/Cloudflare links directly after discovery, and
	// repeating them here would make failover slower.
	if !deepScan {
		return discoveredEndpoints{}
	}

	// A saved peer/tunnel URL that points at a private address is also a useful
	// hint when the LAN address changed but the old host is still reachable.
	if peerURL != "" && checkEndpointFast(peerURL, 500*time.Millisecond) {
		return discoveredEndpoints{PeerURL: peerURL}
	}
	if tunnelURL != "" {
		if u, err := url.Parse(tunnelURL); err == nil {
			host := u.Hostname()
			if host != "" && host != "127.0.0.1" && host != "localhost" && isLocalEndpointHost(host) {
				for _, port := range []string{"8080", "8083"} {
					candidate := fmt.Sprintf("http://%s:%s", host, port)
					if !checkEndpointFast(candidate, 400*time.Millisecond) {
						continue
					}
					if port == "8083" {
						return discoveredEndpoints{PeerURL: candidate}
					}
					return discoveredEndpoints{LanURL: candidate}
				}
			}
		}
	}

	// Last resort: bounded probe of the HTTP RMS port on every private /24.
	// The peer proxy is token-gated, so it is discovered through UDP rather than
	// guessed without a token.
	ifaces, err := net.Interfaces()
	if err != nil {
		return discoveredEndpoints{}
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 || isVirtualNetworkInterface(iface.Name) {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipnet, ok := addr.(*net.IPNet)
			if !ok || ipnet.IP.To4() == nil {
				continue
			}
			ipv4 := ipnet.IP.To4()
			if !ipv4.IsPrivate() {
				continue
			}
			base := fmt.Sprintf("%d.%d.%d", ipv4[0], ipv4[1], ipv4[2])
			foundCh := make(chan string, 1)
			jobs := make(chan string, 254)
			var wg sync.WaitGroup
			for w := 0; w < 64; w++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for target := range jobs {
						if checkEndpointFast(target, 300*time.Millisecond) {
							select {
							case foundCh <- target:
							default:
							}
							return
						}
					}
				}()
			}
			for i := 1; i <= 254; i++ {
				jobs <- fmt.Sprintf("http://%s.%d:8080", base, i)
			}
			close(jobs)
			select {
			case found := <-foundCh:
				return discoveredEndpoints{LanURL: found}
			case <-time.After(2500 * time.Millisecond):
			}
		}
	}

	return discoveredEndpoints{}
}

func (b *BackendConnection) UpdateConfig(lanURL, peerURL, tunnelURL, name string, cloudflareApproved bool) {
	b.mu.Lock()
	lanURL = strings.TrimSpace(lanURL)
	peerURL = strings.TrimSpace(peerURL)
	tunnelURL = strings.TrimSpace(tunnelURL)
	name = strings.TrimSpace(name)

	// Backwards compatibility: the old UI had a single "tunnel" field. If the
	// user pasted a token-gated 8083 peer link there, route it to PeerURL.
	if peerURL == "" && isPeerEndpointURL(tunnelURL) {
		peerURL = tunnelURL
		tunnelURL = ""
	}

	// If a connection URL or token link was pasted into the Terminal Name field,
	// route it to the appropriate endpoint field if empty and never store it as ClientName.
	if isEndpointLikeName(name) {
		if peerURL == "" && isPeerEndpointURL(name) {
			peerURL = name
		} else if tunnelURL == "" && strings.HasPrefix(strings.ToLower(name), "https://") {
			tunnelURL = name
		} else if lanURL == "" && strings.HasPrefix(strings.ToLower(name), "http://") {
			lanURL = name
		}
		name = ""
	}

	if lanURL != "" {
		b.config.LanURL = normalizeEndpointURL(lanURL, "http", 8080)
	} else {
		b.config.LanURL = ""
	}

	if peerURL != "" {
		b.config.PeerURL = normalizeEndpointURL(peerURL, "http", 8083)
	} else {
		b.config.PeerURL = ""
	}

	if tunnelURL != "" {
		b.config.TunnelURL = normalizeEndpointURL(tunnelURL, "https", 8083)
		// Storing a Cloudflare URL is not consent to use it. The UI passes
		// true only after the user confirms, or when consent already exists.
		b.cloudflareConsent = cloudflareApproved
	} else {
		b.config.TunnelURL = ""
		b.cloudflareConsent = false
	}

	b.config.ClientName = sanitizeClientName(name)
	cfgCopy := b.config
	b.mu.Unlock()

	data, _ := json.MarshalIndent(cfgCopy, "", "  ")
	_ = os.WriteFile(b.configPath, data, 0644)
	// A fresh user-supplied endpoint must be tested immediately; do not let an
	// old failed scan suppress discovery for the next 60 seconds.
	lastAutoDiscoverMu.Lock()
	lastAutoDiscover = time.Time{}
	lastAutoDiscoverMu.Unlock()
	go b.checkConnectionOnce()
}

// ApproveCloudflare records the user's explicit consent to use the slower
// internet tunnel for this app session, then re-runs the route selection.
func (b *BackendConnection) ApproveCloudflare() {
	b.mu.Lock()
	b.cloudflareConsent = true
	b.mu.Unlock()
	go b.checkConnectionOnce()
}

// shouldAdoptTunnelURL replaces an empty tunnel or a rotating quick-tunnel
// address. A stable custom tunnel typed by the user is never overwritten.
func shouldAdoptTunnelURL(current, discovered string) bool {
	current = strings.TrimSpace(current)
	discovered = strings.TrimSpace(discovered)
	if discovered == "" || current == discovered {
		return false
	}
	if current == "" {
		return true
	}
	return strings.Contains(strings.ToLower(current), ".trycloudflare.com")
}

// adoptDiscoveredEndpoints persists auto-discovered endpoints without
// clobbering a stable custom Cloudflare tunnel. It returns the effective
// LAN/peer/Cloudflare set.
func (b *BackendConnection) adoptDiscoveredEndpoints(found discoveredEndpoints) discoveredEndpoints {
	b.mu.Lock()
	changed := false
	if found.LanURL != "" && b.config.LanURL != found.LanURL {
		b.config.LanURL = found.LanURL
		changed = true
	}
	if found.PeerURL != "" && b.config.PeerURL != found.PeerURL {
		b.config.PeerURL = found.PeerURL
		changed = true
	}
	if shouldAdoptTunnelURL(b.config.TunnelURL, found.CloudflareURL) {
		b.config.TunnelURL = found.CloudflareURL
		changed = true
	}
	cfgCopy := b.config
	b.mu.Unlock()

	if changed {
		data, _ := json.MarshalIndent(cfgCopy, "", "  ")
		_ = os.WriteFile(b.configPath, data, 0644)
		log.Printf("[SmartClient] Auto-adopted live Main Station endpoints (LAN=%q, Peer=%q, Cloudflare=%q)",
			cfgCopy.LanURL, redactURLString(cfgCopy.PeerURL), redactURLString(cfgCopy.TunnelURL))
	}
	return discoveredEndpoints{
		LanURL:        cfgCopy.LanURL,
		PeerURL:       cfgCopy.PeerURL,
		CloudflareURL: cfgCopy.TunnelURL,
	}
}

func (b *BackendConnection) checkConnectionOnce() {
	// A full offline sweep can take several seconds. Do not pile up overlapping
	// health checks on the same client; TryLock also keeps the UI path from
	// waiting behind a slow probe.
	if !b.checkMu.TryLock() {
		return
	}
	refreshRoutes := false
	defer func() {
		b.checkMu.Unlock()
		if refreshRoutes {
			// Learn the current peer/Cloudflare links even while LAN is healthy.
			// This runs after the route is published and never changes it, so
			// the first paint and LAN latency are unaffected.
			b.refreshOnce.Do(func() { go b.refreshDiscoveredRoutes() })
		}
	}()

	b.mu.RLock()
	lan := b.config.LanURL
	peer := b.config.PeerURL
	cloudflare := b.config.TunnelURL
	prevRaw := b.activeRaw
	prevMode := b.mode
	lanHealthySince := b.lanHealthySince
	cloudflareConsent := b.cloudflareConsent
	b.mu.RUnlock()

	newMode := "OFFLINE"
	newRaw := ""
	var newURL *url.URL
	cloudflareAvailable := false
	lastError := ""

	// LAN is local Wi-Fi/LAN: 900 ms is generous even for a busy tablet. If it
	// answers, the common case finishes without touching peer or Cloudflare.
	lanOK := lan != "" && checkEndpointFast(lan, 900*time.Millisecond)

	// UDP discovery is the fastest path when the saved LAN IP is stale. It also
	// carries the live peer and quick-tunnel links, so a relocated server heals
	// automatically. The expensive /24 sweep is reserved for Auto-Detect.
	if !lanOK {
		found := b.discover(peer, cloudflare, false, false)
		if found.found() {
			adopted := b.adoptDiscoveredEndpoints(found)
			lan, peer, cloudflare = adopted.LanURL, adopted.PeerURL, adopted.CloudflareURL
			// A beacon response comes from the live server, so its advertised
			// LAN URL is authoritative and does not need a second health probe.
			lanOK = found.LanURL != ""
			if lanOK {
				log.Printf("[SmartClient] UDP discovery found Main Station: %s", lan)
			}
		}
	}

	if lanOK && prevMode != "PEER" && prevMode != "TUNNEL" {
		newMode = "LAN"
		newRaw = lan
		lanHealthySince = time.Now()
	} else if lanOK {
		// Do not flap a working remote route the instant Wi-Fi reappears. The
		// short debounce lets in-flight payments finish before moving back.
		remoteOK := false
		switch prevMode {
		case "PEER":
			remoteOK = peer != "" && checkEndpointFast(peer, 1500*time.Millisecond)
		case "TUNNEL":
			remoteOK = cloudflare != "" && checkEndpointFast(cloudflare, 2500*time.Millisecond)
			if remoteOK {
				cloudflareAvailable = true
			}
		}
		if remoteOK {
			if lanHealthySince.IsZero() {
				lanHealthySince = time.Now()
			}
			if time.Since(lanHealthySince) < 5*time.Second {
				newMode = prevMode
				if prevMode == "PEER" {
					newRaw = peer
				} else {
					newRaw = cloudflare
				}
			} else {
				newMode = "LAN"
				newRaw = lan
				lanHealthySince = time.Now()
			}
		} else {
			newMode = "LAN"
			newRaw = lan
			lanHealthySince = time.Now()
		}
	} else {
		// LAN is genuinely down: reset the recovery timer and probe the two
		// remote routes concurrently so peer failover is not delayed by the
		// Cloudflare timeout (or vice versa).
		lanHealthySince = time.Time{}
		peerOK, cloudflareOK := false, false
		var probeWG sync.WaitGroup
		if peer != "" {
			probeWG.Add(1)
			go func() {
				defer probeWG.Done()
				peerOK = checkEndpointFast(peer, 1500*time.Millisecond)
			}()
		}
		if cloudflare != "" {
			probeWG.Add(1)
			go func() {
				defer probeWG.Done()
				cloudflareOK = checkEndpointFast(cloudflare, 2500*time.Millisecond)
			}()
		}
		probeWG.Wait()

		if cloudflareOK {
			cloudflareAvailable = true
		}
		switch {
		case peerOK:
			newMode = "PEER"
			newRaw = peer
		case cloudflareOK && cloudflareConsent:
			newMode = "TUNNEL"
			newRaw = cloudflare
		case cloudflareOK:
			lastError = "Cloudflare tunnel is available. Waiting for user approval."
		default:
			lastError = "Main Station unreachable on LAN, peer, and Cloudflare."
		}
	}

	if newRaw != "" {
		if u, err := url.Parse(newRaw); err == nil && (u.Scheme == "http" || u.Scheme == "https") {
			newURL = u
		} else {
			newMode, newRaw = "OFFLINE", ""
			lastError = "The selected Main Station address is invalid."
		}
	}
	if newMode == "OFFLINE" && lastError == "" {
		lastError = "Main Station unreachable on LAN, peer, and Cloudflare."
	}

	b.mu.Lock()
	b.mode = newMode
	b.activeRaw = newRaw
	b.activeURL = newURL
	b.lanHealthySince = lanHealthySince
	b.cloudflareAvailable = cloudflareAvailable
	b.lastError = lastError
	b.lastChecked = time.Now()
	b.mu.Unlock()

	if newMode == "LAN" {
		refreshRoutes = true
	}

	if newRaw != prevRaw {
		if newMode != "OFFLINE" {
			log.Printf("[SmartClient] Main Station connection established: mode=%s, endpoint=%s", newMode, redactURLString(newRaw))
			go b.syncUIVersionInBackground(newRaw)
		} else {
			log.Printf("[SmartClient] Main Station offline (LAN=%q, Peer=%q, Cloudflare=%q)",
				lan, redactURLString(peer), redactURLString(cloudflare))
		}
	}
}

// refreshDiscoveredRoutes updates cached peer/Cloudflare links after a LAN
// connection is already live. It deliberately does not change the active route:
// route changes only happen through the normal health/failover path.
func (b *BackendConnection) refreshDiscoveredRoutes() {
	if !b.checkMu.TryLock() {
		return
	}
	defer b.checkMu.Unlock()

	b.mu.RLock()
	peer, cloudflare := b.config.PeerURL, b.config.TunnelURL
	b.mu.RUnlock()

	found := b.discover(peer, cloudflare, false, false)
	// Keep the currently working LAN endpoint active. Only cache the remote
	// fallbacks here; a LAN address change is handled by the failover path.
	found.LanURL = ""
	if found.found() {
		b.adoptDiscoveredEndpoints(found)
	}
}

func (b *BackendConnection) StartHealthMonitor(stopCh <-chan struct{}) {
	// The first health check can include LAN discovery and tunnel timeouts.
	// Never block the local UI server startup on it: the UI can render its
	// offline state immediately and recover as soon as discovery completes.
	go b.checkConnectionOnce()
	ticker := time.NewTicker(2 * time.Second)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				b.checkConnectionOnce()
			case <-stopCh:
				return
			}
		}
	}()
}

// ─────────────────────────────────────────────────────────────────────────────
// Version Check & Background UI Hot-Update
// ─────────────────────────────────────────────────────────────────────────────

func (b *BackendConnection) syncUIVersionInBackground(serverRaw string) {
	if b.versionCheck.Swap(true) {
		return // already checking
	}
	defer b.versionCheck.Store(false)

	client := http.Client{Timeout: 5 * time.Second}
	verURL := buildEndpointURL(serverRaw, "/api/v1/ui/version")
	resp, err := client.Get(verURL)
	if err != nil || resp.StatusCode != http.StatusOK {
		return
	}
	defer resp.Body.Close()

	var verResp struct {
		Version string `json:"version"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&verResp); err != nil || verResp.Version == "" {
		return
	}

	b.mu.RLock()
	currentVer := b.config.UIVersion
	rejectedVer := b.config.RejectedUI
	b.mu.RUnlock()

	if !shouldDownloadUIVersion(currentVer, rejectedVer, verResp.Version) {
		// UI is either current or this server version was already rejected.
		return
	}

	log.Printf("[SmartClient] Newer UI detected on server (server=%s, client=%s). Downloading bundle...", verResp.Version, currentVer)

	// Download zip bundle
	bundleURL := buildEndpointURL(serverRaw, "/api/v1/ui/bundle")
	bundleResp, err := client.Get(bundleURL)
	if err != nil || bundleResp.StatusCode != http.StatusOK {
		log.Printf("[SmartClient] UI bundle download failed: %v", err)
		return
	}
	defer bundleResp.Body.Close()

	bundleData, err := io.ReadAll(bundleResp.Body)
	if err != nil {
		log.Printf("[SmartClient] UI bundle read error: %v", err)
		return
	}

	zr, err := zip.NewReader(bytes.NewReader(bundleData), int64(len(bundleData)))
	if err != nil {
		log.Printf("[SmartClient] UI bundle zip unpack error: %v", err)
		return
	}

	// Unpack to staging first
	_ = os.RemoveAll(b.uiStagingDir)
	_ = os.MkdirAll(b.uiStagingDir, 0755)

	for _, f := range zr.File {
		cleanName := filepath.Clean(filepath.FromSlash(f.Name))
		if strings.HasPrefix(cleanName, "..") {
			continue
		}
		target := filepath.Join(b.uiStagingDir, cleanName)
		if f.FileInfo().IsDir() {
			_ = os.MkdirAll(target, 0755)
			continue
		}
		_ = os.MkdirAll(filepath.Dir(target), 0755)
		rc, err := f.Open()
		if err != nil {
			continue
		}
		out, err := os.Create(target)
		if err == nil {
			_, _ = io.Copy(out, rc)
			out.Close()
		}
		rc.Close()
	}

	// Reject a bundle from an older Main Station. It must not replace the
	// route controls in this client with a UI that predates them, or replace
	// inventory.js with a version lacking the autocomplete keydown guard.
	settingsData, settingsErr := os.ReadFile(filepath.Join(b.uiStagingDir, "js", "screens", "settings.js"))
	invData, invErr := os.ReadFile(filepath.Join(b.uiStagingDir, "js", "screens", "inventory.js"))
	if settingsErr != nil || !uiBundleCompatible(settingsData) || invErr != nil || !clientUIModuleCompatible("js/screens/inventory.js", invData) {
		log.Printf("[SmartClient] UI bundle rejected: it predates required client UI guards")
		_ = os.RemoveAll(b.uiStagingDir)
		b.mu.Lock()
		b.config.RejectedUI = verResp.Version
		cfgCopy := b.config
		b.mu.Unlock()
		if cfgData, err := json.MarshalIndent(cfgCopy, "", "  "); err == nil {
			_ = os.WriteFile(b.configPath, cfgData, 0644)
		}
		return
	}

	// Swap in at a quiet moment (when no cart items are actively changing)
	for i := 0; i < 30; i++ {
		if !b.isCartActive.Load() {
			break
		}
		time.Sleep(1 * time.Second)
	}

	// Copy staging files to uiCacheDir
	_ = os.MkdirAll(b.uiCacheDir, 0755)
	_ = filepath.Walk(b.uiStagingDir, func(path string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(b.uiStagingDir, path)
		if err != nil {
			return nil
		}
		dest := filepath.Join(b.uiCacheDir, rel)
		_ = os.MkdirAll(filepath.Dir(dest), 0755)
		data, err := os.ReadFile(path)
		if err == nil {
			_ = os.WriteFile(dest, data, 0644)
		}
		return nil
	})

	_ = os.RemoveAll(b.uiStagingDir)

	b.mu.Lock()
	b.config.UIVersion = verResp.Version
	b.config.RejectedUI = ""
	cfgCopy := b.config
	b.mu.Unlock()

	cfgData, _ := json.MarshalIndent(cfgCopy, "", "  ")
	_ = os.WriteFile(b.configPath, cfgData, 0644)
	log.Printf("[SmartClient] UI seamlessly upgraded to version %s on local disk", verResp.Version)
}

// ─────────────────────────────────────────────────────────────────────────────
// Embedded Smart Client Web Server
// ─────────────────────────────────────────────────────────────────────────────

func startSmartClientServer(backend *BackendConnection, terminalID, localToken string) (int, error) {
	mux := http.NewServeMux()
	access := newLocalAccess(localToken)
	telemetry := &telemetryStore{}
	support := &supportContext{
		backend:    backend,
		telemetry:  telemetry,
		configPath: backend.configPath,
		logDir:     filepath.Dir(backend.configPath),
		uiCacheDir: backend.uiCacheDir,
		access:     access,
	}

	proxyTransport := http.DefaultTransport.(*http.Transport).Clone()
	proxyTransport.ResponseHeaderTimeout = 100 * time.Second

	// Reverse Proxy for /api/*, /ws, /media/*
	proxy := &httputil.ReverseProxy{
		Transport: proxyTransport,
		Director: func(req *http.Request) {
			stripLocalAuthHeaders(req.Header)
			targetURL, _, _ := backend.GetActiveURL()
			if targetURL != nil {
				req.URL.Scheme = targetURL.Scheme
				req.URL.Host = targetURL.Host
				req.Host = targetURL.Host

				// Merge query parameters if targetURL has tokens (e.g. ?token=demo-token)
				if targetURL.RawQuery != "" {
					targetVals, err := url.ParseQuery(targetURL.RawQuery)
					if err == nil {
						origVals := req.URL.Query()
						for k, vs := range targetVals {
							if _, exists := origVals[k]; !exists {
								for _, v := range vs {
									origVals.Add(k, v)
								}
							}
						}
						req.URL.RawQuery = origVals.Encode()
					}
				}
			}
		},
		ErrorHandler: func(w http.ResponseWriter, req *http.Request, err error) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"error":   "Main Station not reachable",
				"offline": true,
				"detail":  err.Error(),
			})
		},
	}

	mux.HandleFunc("/api/", access.protectFunc(func(w http.ResponseWriter, r *http.Request) {
		targetURL, _, _ := backend.GetActiveURL()
		if targetURL == nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"error":   "Main Station is currently offline",
				"offline": true,
			})
			return
		}
		if handleClientBiometricRequest(w, r, backend) {
			return
		}
		proxy.ServeHTTP(w, r)
	}))

	mux.HandleFunc("/media/", access.protectFunc(func(w http.ResponseWriter, r *http.Request) {
		targetURL, _, _ := backend.GetActiveURL()
		if targetURL == nil {
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	}))

	var clientWsUpgrader = websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool {
			return access.originAllowed(r.Header.Get("Origin"))
		},
		ReadBufferSize:  65536,
		WriteBufferSize: 65536,
	}

	mux.HandleFunc("/ws", access.protectFunc(func(w http.ResponseWriter, r *http.Request) {
		targetURL, rawURL, mode := backend.GetActiveURL()
		if targetURL == nil || rawURL == "" {
			http.Error(w, "Main Station offline", http.StatusServiceUnavailable)
			return
		}

		// Upgrade client connection from Webview
		clientConn, err := clientWsUpgrader.Upgrade(w, r, nil)
		if err != nil {
			log.Printf("[SmartClientWS] Client upgrade failed: %v", err)
			return
		}
		defer clientConn.Close()

		// Parse active backend URL
		u, err := url.Parse(rawURL)
		if err != nil {
			log.Printf("[SmartClientWS] Invalid active URL %s: %v", rawURL, err)
			return
		}

		if u.Scheme == "https" {
			u.Scheme = "wss"
		} else {
			u.Scheme = "ws"
		}

		u.Path = "/ws"

		// Merge query parameters:
		// Start with target query params (e.g. ?token=demo-token for peer tunnel or cloudflare)
		q := u.Query()
		// Overlay client's query parameters (auth_token, type, workspace_id, etc.)
		for k, vs := range r.URL.Query() {
			for _, v := range vs {
				q.Set(k, v)
			}
		}
		u.RawQuery = q.Encode()
		backendWSURL := u.String()

		dialHeaders := http.Header{}
		for _, h := range []string{"Authorization", "Cookie", "User-Agent", "Accept-Language"} {
			if val := r.Header.Get(h); val != "" {
				dialHeaders.Set(h, val)
			}
		}
		// Always set Origin to match target server to satisfy strict server origin checks
		targetOrigin := fmt.Sprintf("%s://%s", targetURL.Scheme, targetURL.Host)
		dialHeaders.Set("Origin", targetOrigin)
		stripLocalAuthHeaders(dialHeaders)

		dialer := *websocket.DefaultDialer
		dialer.HandshakeTimeout = 7 * time.Second

		backendConn, resp, err := dialer.Dial(backendWSURL, dialHeaders)
		if err != nil {
			status := "unknown"
			if resp != nil {
				status = resp.Status
			}
			log.Printf("[SmartClientWS] Dial to %s failed (status=%s): %v", redactURLString(backendWSURL), status, err)
			_ = clientConn.WriteControl(websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseInternalServerErr, "Backend station WS unavailable"),
				time.Now().Add(2*time.Second))
			return
		}
		defer backendConn.Close()

		log.Printf("[SmartClientWS] Proxy stream established (mode=%s): %s", mode, redactURLString(backendWSURL))

		errCh := make(chan struct{}, 2)

		// Client -> Backend
		go func() {
			defer func() { errCh <- struct{}{} }()
			for {
				msgType, msg, err := clientConn.ReadMessage()
				if err != nil {
					return
				}
				if err := backendConn.WriteMessage(msgType, msg); err != nil {
					return
				}
			}
		}()

		// Backend -> Client
		go func() {
			defer func() { errCh <- struct{}{} }()
			for {
				msgType, msg, err := backendConn.ReadMessage()
				if err != nil {
					return
				}
				if err := clientConn.WriteMessage(msgType, msg); err != nil {
					return
				}
			}
		}()

		<-errCh
		log.Printf("[SmartClientWS] Proxy stream closed cleanly")
	}))

	// Client Internal Management Endpoints
	mux.HandleFunc("/client-api/status", access.protectFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		backend.mu.RLock()
		defer backend.mu.RUnlock()
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"connected":            backend.mode != "OFFLINE",
			"mode":                 backend.mode,
			"active_url":           backend.activeRaw,
			"lan_url":              backend.config.LanURL,
			"peer_url":             backend.config.PeerURL,
			"tunnel_url":           backend.config.TunnelURL,
			"cloudflare_url":       backend.config.TunnelURL,
			"cloudflare_available": backend.cloudflareAvailable,
			"cloudflare_approved":  backend.cloudflareConsent,
			"last_error":           backend.lastError,
			"client_name":          sanitizeClientName(backend.config.ClientName),
			"client_id":            backend.config.ClientID,
			"ui_version":           backend.config.UIVersion,
		})
	}))

	mux.HandleFunc("/client-api/test", access.protectFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
		var payload struct {
			LanURL    string `json:"lan_url"`
			PeerURL   string `json:"peer_url"`
			TunnelURL string `json:"tunnel_url"`
		}
		_ = json.NewDecoder(r.Body).Decode(&payload)

		lan := normalizeEndpointURL(strings.TrimSpace(payload.LanURL), "http", 8080)
		peer := normalizeEndpointURL(strings.TrimSpace(payload.PeerURL), "http", 8083)
		tunnel := normalizeEndpointURL(strings.TrimSpace(payload.TunnelURL), "https", 8083)

		backend.mu.RLock()
		if lan == "" {
			lan = backend.config.LanURL
		}
		if peer == "" {
			peer = backend.config.PeerURL
		}
		if tunnel == "" {
			tunnel = backend.config.TunnelURL
		}
		cloudflareApproved := backend.cloudflareConsent
		backend.mu.RUnlock()

		type EndpointResult struct {
			URL       string `json:"url"`
			OK        bool   `json:"ok"`
			LatencyMs int64  `json:"latency_ms"`
			Error     string `json:"error"`
		}

		var lanRes, peerRes, tunnelRes EndpointResult
		var wg sync.WaitGroup

		if lan != "" {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ok, lat, errStr := pingEndpoint(lan, 2500*time.Millisecond)
				lanRes = EndpointResult{URL: lan, OK: ok, LatencyMs: lat, Error: errStr}
			}()
		} else {
			lanRes = EndpointResult{URL: "", OK: false, Error: "No LAN address entered"}
		}

		if peer != "" {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ok, lat, errStr := pingEndpoint(peer, 2500*time.Millisecond)
				peerRes = EndpointResult{URL: peer, OK: ok, LatencyMs: lat, Error: errStr}
			}()
		} else {
			peerRes = EndpointResult{URL: "", OK: false, Error: "No uj-peer address entered"}
		}

		if tunnel != "" {
			wg.Add(1)
			go func() {
				defer wg.Done()
				ok, lat, errStr := pingEndpoint(tunnel, 4500*time.Millisecond)
				tunnelRes = EndpointResult{URL: tunnel, OK: ok, LatencyMs: lat, Error: errStr}
			}()
		} else {
			tunnelRes = EndpointResult{URL: "", OK: false, Error: "No Cloudflare tunnel address entered"}
		}

		wg.Wait()

		lanSuggestion := ""
		peerSuggestion := ""
		tunnelSuggestion := ""
		if !lanRes.OK {
			found := autoDiscoverEndpoints(peer, tunnel, true, true)
			if found.LanURL != "" && found.LanURL != lan {
				lanSuggestion = found.LanURL
			}
			if found.PeerURL != "" && found.PeerURL != peer {
				peerSuggestion = found.PeerURL
			}
			if found.CloudflareURL != "" && found.CloudflareURL != tunnel {
				tunnelSuggestion = found.CloudflareURL
			}
		}

		recMode := "OFFLINE"
		if lanRes.OK {
			recMode = "LAN"
		} else if peerRes.OK {
			recMode = "PEER"
		} else if tunnelRes.OK {
			recMode = "TUNNEL"
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"lan":                              lanRes,
			"peer":                             peerRes,
			"tunnel":                           tunnelRes,
			"lan_suggestion":                   lanSuggestion,
			"peer_suggestion":                  peerSuggestion,
			"tunnel_suggestion":                tunnelSuggestion,
			"recommended_mode":                 recMode,
			"cloudflare_requires_confirmation": tunnelRes.OK && !cloudflareApproved,
		})
	}))

	mux.HandleFunc("/client-api/discover", access.protectFunc(func(w http.ResponseWriter, r *http.Request) {
		backend.mu.RLock()
		peer := backend.config.PeerURL
		tunnel := backend.config.TunnelURL
		backend.mu.RUnlock()
		found := autoDiscoverEndpoints(peer, tunnel, true, true)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"found":          found.found(),
			"url":            found.LanURL,
			"lan_url":        found.LanURL,
			"peer_url":       found.PeerURL,
			"cloudflare_url": found.CloudflareURL,
			"tunnel_url":     found.CloudflareURL,
		})
	}))

	mux.HandleFunc("/client-api/config", access.protectFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
		var payload struct {
			LanURL             string `json:"lan_url"`
			PeerURL            string `json:"peer_url"`
			TunnelURL          string `json:"tunnel_url"`
			ClientName         string `json:"client_name"`
			CloudflareApproved bool   `json:"cloudflare_approved"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			http.Error(w, "Invalid json", http.StatusBadRequest)
			return
		}
		backend.UpdateConfig(payload.LanURL, payload.PeerURL, payload.TunnelURL, payload.ClientName, payload.CloudflareApproved)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{"status": "ok"})
	}))

	mux.HandleFunc("/client-api/consent-cloudflare", access.protectFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		backend.ApproveCloudflare()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{"status": "ok", "cloudflare_approved": true})
	}))

	mux.HandleFunc("/client-api/recheck", access.protectFunc(func(w http.ResponseWriter, r *http.Request) {
		go backend.checkConnectionOnce()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{"status": "checking"})
	}))

	mux.HandleFunc("/client-api/telemetry", access.protectFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
		var payload clientTelemetry
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			http.Error(w, "Invalid json", http.StatusBadRequest)
			return
		}
		if payload.QueueDepth > 1000000 || payload.TransactionQueueDepth > 1000000 {
			http.Error(w, "Telemetry value out of range", http.StatusBadRequest)
			return
		}
		backend.mu.RLock()
		payload.UIVersion = backend.config.UIVersion
		backend.mu.RUnlock()
		telemetry.set(payload)
		w.WriteHeader(http.StatusNoContent)
	}))

	mux.HandleFunc("/client-api/support-bundle", access.protectFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		data, err := support.build()
		if err != nil {
			log.Printf("[SupportBundle] Build failed: %v", err)
			http.Error(w, "Could not build support bundle", http.StatusInternalServerError)
			return
		}
		filename := supportBundleFilename()
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", filename))
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
		if r.Method == http.MethodHead {
			return
		}
		_, _ = w.Write(data)
	}))

	// Static Asset Serving (ui_cache overrides embedded frontend.FS)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		reqPath := strings.TrimPrefix(r.URL.Path, "/")
		if reqPath == "" || reqPath == "index.html" {
			// The loopback APIs and WebSocket require this per-launch token.
			// It is HttpOnly so application JavaScript cannot read it.
			access.setCookie(w)

			// Serve modified index.html with injected client overlay bridge
			var htmlBytes []byte
			cacheIndex := filepath.Join(backend.uiCacheDir, "index.html")
			if data, err := os.ReadFile(cacheIndex); err == nil {
				htmlBytes = data
			} else if data, err := frontend.FS.ReadFile("index.html"); err == nil {
				htmlBytes = data
			} else {
				http.NotFound(w, r)
				return
			}

			htmlStr := string(htmlBytes)
			bridgeScript := `<script>
// RMS Smart Client Auto-Bridge & Connection Pill
(function() {
	var isInitialCfd = window.location.search.indexOf('cfd') !== -1 || 
	                   window.location.hash.indexOf('cfd') !== -1 ||
	                   window.location.pathname.indexOf('cfd') !== -1;
	if (isInitialCfd) {
		return; // Never inject or display station pill on Customer Facing Display (CFD)
	}

	var pill = document.createElement('div');
	pill.id = 'rms-smart-client-pill';
	pill.style.cssText = 'position:fixed; top:8px; right:70px; z-index:999999; display:flex; align-items:center; gap:6px; padding:4px 12px; border-radius:20px; font-family:sans-serif; font-size:11px; font-weight:700; cursor:pointer; box-shadow:0 2px 8px rgba(0,0,0,0.25); transition:all 0.3s; user-select:none; background:#1e293b; color:#94a3b8; border:1px solid #334155;';
	pill.innerHTML = '<span id="rms-smart-dot" style="width:8px; height:8px; border-radius:50%; background:#f59e0b;"></span><span id="rms-smart-text">Connecting...</span>';
	document.body.appendChild(pill);

	var modal = document.createElement('div');
	modal.id = 'rms-smart-client-modal';
	modal.style.cssText = 'display:none; position:fixed; inset:0; z-index:1000000; background:rgba(0,0,0,0.65); backdrop-filter:blur(3px); align-items:center; justify-content:center; font-family:sans-serif;';
	modal.innerHTML = '<div style="background:#0f172a; color:#f8fafc; border:1px solid #334155; border-radius:16px; width:480px; max-width:92vw; padding:24px; box-shadow:0 12px 32px rgba(0,0,0,0.5);">' +
		'<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">' +
			'<h3 style="margin:0; font-size:16px; font-weight:800; display:flex; align-items:center; gap:8px;">⚡ RMS Smart Client Station</h3>' +
			'<button id="rms-smart-close" style="background:transparent; border:none; color:#94a3b8; font-size:18px; cursor:pointer; padding:4px;">✕</button>' +
		'</div>' +
		'<div style="font-size:12px; color:#94a3b8; margin-bottom:16px; line-height:1.4;">Embedded offline UI loaded locally. Real-time orders and printers synchronize with the central Main Station.</div>' +
		'<div style="margin-bottom:12px;">' +
			'<label style="display:block; font-size:11px; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#cbd5e1;">1. LAN Address (Fast Local Wi-Fi / Ethernet)</label>' +
			'<input id="rms-input-lan" placeholder="e.g. http://192.168.137.171:8080" style="width:100%; box-sizing:border-box; padding:8px 12px; background:#1e293b; border:1px solid #475569; border-radius:8px; color:#fff; font-size:13px; outline:none;" />' +
		'</div>' +
		'<div style="margin-bottom:12px;">' +
			'<label style="display:block; font-size:11px; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#cbd5e1;">2. uj-peer Link (LAN-only, keep ?token=)</label>' +
			'<input id="rms-input-peer" placeholder="e.g. http://192.168.137.171:8083/?token=demo-token" style="width:100%; box-sizing:border-box; padding:8px 12px; background:#1e293b; border:1px solid #475569; border-radius:8px; color:#fff; font-size:13px; outline:none;" />' +
		'</div>' +
		'<div style="margin-bottom:12px;">' +
			'<label style="display:block; font-size:11px; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#cbd5e1;">3. Cloudflare Tunnel (Internet Fallback)</label>' +
			'<input id="rms-input-tunnel" placeholder="e.g. https://xxxx.trycloudflare.com" style="width:100%; box-sizing:border-box; padding:8px 12px; background:#1e293b; border:1px solid #475569; border-radius:8px; color:#fff; font-size:13px; outline:none;" />' +
		'</div>' +
		'<div style="margin-bottom:14px;">' +
			'<label style="display:block; font-size:11px; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#cbd5e1;">Terminal / Register Name</label>' +
			'<input id="rms-input-name" placeholder="e.g. client 1" style="width:100%; box-sizing:border-box; padding:8px 12px; background:#1e293b; border:1px solid #475569; border-radius:8px; color:#fff; font-size:13px; outline:none;" />' +
		'</div>' +
		'<div id="rms-smart-results" style="display:none; margin-bottom:16px; padding:12px; border-radius:8px; background:#1e293b; border:1px solid #334155; font-size:12px;"></div>' +
		'<div style="display:flex; justify-content:space-between; align-items:center; margin-top:16px; gap:8px;">' +
			'<div style="display:flex; gap:8px;">' +
				'<button id="rms-smart-detect" type="button" style="padding:10px 12px; border-radius:8px; border:1px solid #475569; background:#1e293b; color:#cbd5e1; font-weight:700; font-size:12px; cursor:pointer; display:flex; align-items:center; gap:5px; transition:all 0.2s;" title="Scan local network for Main Station">🔍 Auto-Detect</button>' +
				'<button id="rms-smart-recheck" type="button" style="padding:10px 14px; border-radius:8px; border:1px solid #475569; background:#334155; color:#fff; font-weight:700; font-size:12px; cursor:pointer; display:flex; align-items:center; gap:5px; transition:all 0.2s;">🔄 Test</button>' +
				'<button id="rms-smart-support" type="button" style="padding:10px 12px; border-radius:8px; border:1px solid #475569; background:#1e293b; color:#cbd5e1; font-weight:700; font-size:12px; cursor:pointer; display:flex; align-items:center; gap:5px; transition:all 0.2s;" title="Download logs and diagnostics (Ctrl+Alt+S)">🧰 Support</button>' +
			'</div>' +
			'<button id="rms-smart-save" type="button" style="padding:10px 20px; border-radius:8px; border:none; background:#22c55e; color:#052e16; font-weight:800; font-size:13px; cursor:pointer; display:flex; align-items:center; gap:6px; transition:all 0.2s;">Save & Connect</button>' +
		'</div>' +
	'</div>';
	document.body.appendChild(modal);

	// Cloudflare is never selected automatically. This prompt is only shown
	// when LAN and uj-peer are down but the internet tunnel answered.
	var cfModal = document.createElement('div');
	cfModal.id = 'rms-smart-cloudflare-modal';
	cfModal.style.cssText = 'display:none; position:fixed; inset:0; z-index:1000001; background:rgba(0,0,0,0.72); backdrop-filter:blur(3px); align-items:center; justify-content:center; font-family:sans-serif;';
	cfModal.innerHTML = '<div style="background:#0f172a; color:#f8fafc; border:1px solid #92400e; border-radius:16px; width:420px; max-width:92vw; padding:24px; box-shadow:0 12px 32px rgba(0,0,0,0.6);">' +
		'<h3 style="margin:0 0 10px; font-size:16px; font-weight:800;">Use Cloudflare tunnel?</h3>' +
		'<div style="font-size:12px; color:#cbd5e1; line-height:1.5; margin-bottom:18px;">LAN and uj-peer are not reachable. Cloudflare works over the internet and can be slower, so it is never selected automatically.</div>' +
		'<div id="rms-cf-url" style="font-family:monospace; font-size:11px; color:#fbbf24; word-break:break-all; margin-bottom:18px;"></div>' +
		'<div style="display:flex; justify-content:flex-end; gap:10px;">' +
			'<button id="rms-cf-no" type="button" style="padding:9px 14px; border-radius:8px; border:1px solid #475569; background:#1e293b; color:#cbd5e1; font-weight:700; font-size:12px; cursor:pointer;">Not now</button>' +
			'<button id="rms-cf-yes" type="button" style="padding:9px 16px; border-radius:8px; border:none; background:#f59e0b; color:#451a03; font-weight:800; font-size:12px; cursor:pointer;">Use Cloudflare</button>' +
		'</div>' +
	'</div>';
	document.body.appendChild(cfModal);

	var isBusy = false;
	var autoOpenedModal = false;
	var cloudflarePromptedFor = '';
	var lastCloudflareApproved = false;

	function setBusy(busy) {
		isBusy = busy;
		var bDetect = document.getElementById('rms-smart-detect');
		var bTest = document.getElementById('rms-smart-recheck');
		var bSave = document.getElementById('rms-smart-save');
		if (bDetect) bDetect.disabled = busy;
		if (bTest) bTest.disabled = busy;
		if (bSave) bSave.disabled = busy;
	}

	function updateStatus() {
		fetch('/client-api/status')
			.then(function(r) { return r.json(); })
			.then(function(data) {
				lastCloudflareApproved = !!data.cloudflare_approved;
				var dot = document.getElementById('rms-smart-dot');
				var txt = document.getElementById('rms-smart-text');
				if (!dot || !txt) return;
				if (data.mode === 'LAN') {
					dot.style.background = '#22c55e';
					txt.textContent = 'Main Station (LAN)';
					pill.style.borderColor = '#166534';
				} else if (data.mode === 'PEER') {
					dot.style.background = '#a78bfa';
					txt.textContent = 'Main Station (uj-peer)';
					pill.style.borderColor = '#5b21b6';
				} else if (data.mode === 'TUNNEL') {
					dot.style.background = '#38bdf8';
					txt.textContent = 'Main Station (Cloudflare)';
					pill.style.borderColor = '#075985';
				} else {
					dot.style.background = '#ef4444';
					txt.textContent = 'Station Offline (Click)';
					pill.style.borderColor = '#991b1b';
					if (!data.lan_url && !data.peer_url && !data.tunnel_url && modal.style.display !== 'flex') {
						autoOpenedModal = true;
						openModal(data);
					}
					if (data.cloudflare_available && !data.cloudflare_approved && data.cloudflare_url &&
						cloudflarePromptedFor !== data.cloudflare_url && !isBusy) {
						cloudflarePromptedFor = data.cloudflare_url;
						showCloudflarePrompt(data.cloudflare_url);
					}
				}
				// If discovery found the station after the first-launch modal
				// opened, get out of the user's way. A modal the user opened
				// manually stays open for editing.
				if (autoOpenedModal && data.mode !== 'OFFLINE' && modal.style.display === 'flex') {
					autoOpenedModal = false;
					modal.style.display = 'none';
				}
			}).catch(function() {});
	}

	function openModal(data) {
		modal.style.display = 'flex';
		var resBox = document.getElementById('rms-smart-results');
		if (resBox) resBox.style.display = 'none';
		if (data) {
			document.getElementById('rms-input-lan').value = data.lan_url || '';
			document.getElementById('rms-input-peer').value = data.peer_url || '';
			document.getElementById('rms-input-tunnel').value = data.cloudflare_url || data.tunnel_url || '';
			document.getElementById('rms-input-name').value = data.client_name || '';
		} else {
			fetch('/client-api/status').then(function(r){return r.json();}).then(function(d){
				document.getElementById('rms-input-lan').value = d.lan_url || '';
				document.getElementById('rms-input-peer').value = d.peer_url || '';
				document.getElementById('rms-input-tunnel').value = d.cloudflare_url || d.tunnel_url || '';
				document.getElementById('rms-input-name').value = d.client_name || '';
			}).catch(function(){});
		}
	}

	function showCloudflarePrompt(url) {
		var urlEl = document.getElementById('rms-cf-url');
		if (urlEl) urlEl.textContent = url;
		cfModal.style.display = 'flex';
	}
	document.getElementById('rms-cf-yes').onclick = function() {
		var btn = document.getElementById('rms-cf-yes');
		if (btn) { btn.disabled = true; btn.textContent = 'Connecting...'; }
		fetch('/client-api/consent-cloudflare', { method: 'POST' })
			.then(function(r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
			.then(function() {
				cfModal.style.display = 'none';
				updateStatus();
			})
			.catch(function(err) {
				var urlEl = document.getElementById('rms-cf-url');
				if (urlEl) urlEl.textContent = 'Could not approve Cloudflare: ' + (err.message || 'failed');
			})
			.finally(function() {
				if (btn) { btn.disabled = false; btn.textContent = 'Use Cloudflare'; }
			});
	};
	document.getElementById('rms-cf-no').onclick = function() {
		cfModal.style.display = 'none';
		autoOpenedModal = false;
		openModal();
	};

	pill.onclick = function() { autoOpenedModal = false; openModal(); };
	document.getElementById('rms-smart-close').onclick = function() { autoOpenedModal = false; modal.style.display = 'none'; };

	document.getElementById('rms-smart-detect').onclick = function() {
		if (isBusy) return;
		var resBox = document.getElementById('rms-smart-results');
		var btn = document.getElementById('rms-smart-detect');
		setBusy(true);
		btn.innerHTML = '🔍 Scanning...';
		resBox.style.display = 'block';
		resBox.innerHTML = '<div style="color:#38bdf8; font-weight:600;">🔍 Scanning Wi-Fi/LAN for RMS Main Station...</div>';
		fetch('/client-api/discover')
			.then(function(r) { return r.json(); })
			.then(function(data) {
				setBusy(false);
				btn.innerHTML = '🔍 Auto-Detect';
				var lanFound = data.lan_url || data.url || '';
				var peerFound = data.peer_url || '';
				var cfFound = data.cloudflare_url || data.tunnel_url || '';
				if (lanFound) document.getElementById('rms-input-lan').value = lanFound;
				if (peerFound) document.getElementById('rms-input-peer').value = peerFound;
				if (cfFound) document.getElementById('rms-input-tunnel').value = cfFound;
				if (lanFound || peerFound) {
					var routeMsg = lanFound ? 'LAN at ' + lanFound : 'uj-peer at ' + peerFound;
					resBox.innerHTML = '<div style="color:#22c55e; font-weight:700;">✓ Found Main Station via ' + routeMsg + '. Testing connection...</div>';
					setTimeout(function() { document.getElementById('rms-smart-recheck').click(); }, 300);
				} else if (cfFound) {
					resBox.innerHTML = '<div style="color:#fbbf24; font-weight:700;">⚠ Only the Cloudflare tunnel was found. It is not selected automatically. Click "Save &amp; Connect" to approve it.</div>';
				} else {
					resBox.innerHTML = '<div style="color:#f87171; font-weight:600;">✗ No station detected. Check that Main Station is running and this device is on the same Wi-Fi/LAN.</div>';
				}
			}).catch(function(err) {
				setBusy(false);
				btn.innerHTML = '🔍 Auto-Detect';
				resBox.innerHTML = '<div style="color:#ef4444;">Scan error: ' + (err.message || 'Failed') + '</div>';
			});
	};

	document.getElementById('rms-smart-recheck').onclick = function() {
		if (isBusy) return;
		var lan = document.getElementById('rms-input-lan').value.trim();
		var peer = document.getElementById('rms-input-peer').value.trim();
		var tunnel = document.getElementById('rms-input-tunnel').value.trim();
		var resBox = document.getElementById('rms-smart-results');
		var btn = document.getElementById('rms-smart-recheck');

		setBusy(true);
		btn.innerHTML = '⏳ Testing...';
		resBox.style.display = 'block';
		resBox.innerHTML = '<div style="color:#38bdf8; font-weight:600; display:flex; align-items:center; gap:8px;">⏳ Testing LAN, uj-peer, and Cloudflare concurrently...</div>';

		fetch('/client-api/test', {
			method: 'POST',
			headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({lan_url: lan, peer_url: peer, tunnel_url: tunnel})
		}).then(function(r) { return r.json(); })
		.then(function(data) {
			setBusy(false);
			btn.innerHTML = '🔄 Test';

			var html = '';
			if (data.lan && data.lan.url) {
				if (data.lan.ok) {
					html += '<div style="display:flex; justify-content:space-between; align-items:center; padding:6px 10px; border-radius:6px; background:rgba(34,197,94,0.15); border:1px solid rgba(34,197,94,0.3); color:#4ade80; margin-bottom:6px;">' +
						'<span><b>✓ LAN Station Online</b> (' + data.lan.url + ')</span><span style="font-weight:700;">' + data.lan.latency_ms + ' ms</span></div>';
				} else {
					html += '<div style="display:flex; justify-content:space-between; align-items:center; padding:6px 10px; border-radius:6px; background:rgba(239,68,68,0.15); border:1px solid rgba(239,68,68,0.3); color:#f87171; margin-bottom:6px;">' +
						'<span><b>✗ LAN Station Offline</b></span><span style="font-size:11px; max-width:210px; text-align:right; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="' + (data.lan.error || '') + '">' + (data.lan.error || 'Failed') + '</span></div>';
				}
			}

			if (data.peer && data.peer.url) {
				if (data.peer.ok) {
					html += '<div style="display:flex; justify-content:space-between; align-items:center; padding:6px 10px; border-radius:6px; background:rgba(167,139,250,0.15); border:1px solid rgba(167,139,250,0.3); color:#c4b5fd; margin-bottom:6px;">' +
						'<span><b>✓ uj-peer Online</b></span><span style="font-weight:700;">' + data.peer.latency_ms + ' ms</span></div>';
				} else {
					html += '<div style="display:flex; justify-content:space-between; align-items:center; padding:6px 10px; border-radius:6px; background:rgba(239,68,68,0.15); border:1px solid rgba(239,68,68,0.3); color:#f87171; margin-bottom:6px;">' +
						'<span><b>✗ uj-peer Offline</b></span><span style="font-size:11px; max-width:210px; text-align:right; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="' + (data.peer.error || '') + '">' + (data.peer.error || 'Failed') + '</span></div>';
				}
			}
			if (data.tunnel && data.tunnel.url) {
				if (data.tunnel.ok) {
					var cfNote = data.cloudflare_requires_confirmation ? ' — approval required' : '';
					html += '<div style="display:flex; justify-content:space-between; align-items:center; padding:6px 10px; border-radius:6px; background:rgba(56,189,248,0.15); border:1px solid rgba(56,189,248,0.3); color:#38bdf8; margin-bottom:6px;">' +
						'<span><b>✓ Cloudflare Online</b>' + cfNote + '</span><span style="font-weight:700;">' + data.tunnel.latency_ms + ' ms</span></div>';
				} else {
					html += '<div style="display:flex; justify-content:space-between; align-items:center; padding:6px 10px; border-radius:6px; background:rgba(239,68,68,0.15); border:1px solid rgba(239,68,68,0.3); color:#f87171; margin-bottom:6px;">' +
						'<span><b>✗ Cloudflare Offline</b></span><span style="font-size:11px; max-width:210px; text-align:right; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="' + (data.tunnel.error || '') + '">' + (data.tunnel.error || 'Failed') + '</span></div>';
				}
			}

			if (data.lan_suggestion) {
				html += '<div style="display:flex; justify-content:space-between; align-items:center; padding:8px 10px; border-radius:6px; background:rgba(234,179,8,0.15); border:1px solid rgba(234,179,8,0.3); color:#fde047; margin-top:8px; font-size:11px;">' +
					'<span>💡 Live LAN found at <b>' + data.lan_suggestion + '</b></span>' +
					'<button type="button" id="rms-btn-apply-lan" style="padding:4px 10px; border-radius:4px; border:none; background:#eab308; color:#422006; font-weight:800; cursor:pointer;">Use This</button></div>';
			}
			if (data.peer_suggestion) {
				html += '<div style="display:flex; justify-content:space-between; align-items:center; padding:8px 10px; border-radius:6px; background:rgba(167,139,250,0.15); border:1px solid rgba(167,139,250,0.3); color:#c4b5fd; margin-top:8px; font-size:11px;">' +
					'<span>💡 Live uj-peer found. Paste it in the peer field.</span>' +
					'<button type="button" id="rms-btn-apply-peer" style="padding:4px 10px; border-radius:4px; border:none; background:#a78bfa; color:#2e1065; font-weight:800; cursor:pointer;">Use This</button></div>';
			}

			if (data.recommended_mode === 'LAN') {
				html += '<div style="font-size:11px; color:#22c55e; margin-top:6px; font-weight:700;">✓ Ready to connect via high-speed LAN! Click "Save & Connect".</div>';
			} else if (data.recommended_mode === 'PEER') {
				html += '<div style="font-size:11px; color:#c4b5fd; margin-top:6px; font-weight:700;">✓ LAN is down but uj-peer is online. Click "Save & Connect" to use it next.</div>';
			} else if (data.recommended_mode === 'TUNNEL') {
				html += '<div style="font-size:11px; color:#38bdf8; margin-top:6px; font-weight:700;">✓ Cloudflare is online. It is not used until you approve it with "Save & Connect".</div>';
			} else {
				html += '<div style="font-size:11px; color:#f87171; margin-top:6px; font-weight:700;">⚠ All routes unreachable. Check network, ports, and peer token.</div>';
			}

			resBox.innerHTML = html;

			var lanSugBtn = document.getElementById('rms-btn-apply-lan');
			if (lanSugBtn && data.lan_suggestion) {
				lanSugBtn.onclick = function() {
					document.getElementById('rms-input-lan').value = data.lan_suggestion;
					document.getElementById('rms-smart-recheck').click();
				};
			}
			var peerSugBtn = document.getElementById('rms-btn-apply-peer');
			if (peerSugBtn && data.peer_suggestion) {
				peerSugBtn.onclick = function() {
					document.getElementById('rms-input-peer').value = data.peer_suggestion;
					document.getElementById('rms-smart-recheck').click();
				};
			}
		}).catch(function(err) {
			setBusy(false);
			btn.innerHTML = '🔄 Test';
			resBox.innerHTML = '<div style="color:#ef4444; font-weight:600;">Test error: ' + (err.message || 'Check inputs') + '</div>';
		});
	};

	document.getElementById('rms-smart-save').onclick = function() {
		if (isBusy) return;
		var lan = document.getElementById('rms-input-lan').value.trim();
		var peer = document.getElementById('rms-input-peer').value.trim();
		var tunnel = document.getElementById('rms-input-tunnel').value.trim();
		var name = document.getElementById('rms-input-name').value.trim();
		var resBox = document.getElementById('rms-smart-results');
		var btn = document.getElementById('rms-smart-save');

		var approved = lastCloudflareApproved;
		if (!lan && !peer && tunnel && !approved) {
			approved = window.confirm('Cloudflare works over the internet and can be slower. Use it as the Main Station connection?');
			if (!approved) return;
		}

		setBusy(true);
		btn.innerHTML = '⏳ Saving...';
		resBox.style.display = 'block';
		resBox.innerHTML = '<div style="color:#22c55e; font-weight:700;">✓ Saving connection and linking with Main Station...</div>';

		fetch('/client-api/config', {
			method: 'POST',
			headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({lan_url: lan, peer_url: peer, tunnel_url: tunnel, client_name: name, cloudflare_approved: tunnel ? approved : false})
		}).then(function(r) { return r.json(); })
		.then(function() {
			btn.innerHTML = '✓ Saved!';
			setTimeout(function() {
				modal.style.display = 'none';
				window.location.reload();
			}, 500);
		}).catch(function(err) {
			setBusy(false);
			btn.innerHTML = 'Save & Connect';
			resBox.innerHTML = '<div style="color:#ef4444; font-weight:600;">Save error: ' + (err.message || 'Failed') + '</div>';
		});
	};

	function updateVisibility() {
		var isCfd = window.location.search.indexOf('cfd') !== -1 ||
		            window.location.hash.indexOf('cfd') !== -1 ||
		            window.location.pathname.indexOf('cfd') !== -1 ||
		            document.body.getAttribute('data-route') === 'cfd' ||
		            (document.getElementById('screen-cfd') && document.getElementById('screen-cfd').classList.contains('screen--active'));
		if (isCfd) {
			pill.style.display = 'none';
			modal.style.display = 'none';
			return;
		}

		var loginEl = document.getElementById('screen-login');
		var isLoginPage = loginEl && loginEl.classList.contains('screen--active');
		var token = localStorage.getItem('token') || localStorage.getItem('rms_auth_token');
		// When staff is logged in and not on the login screen, hide the floating pill
		// so it never obstructs the staff member's username or avatar in the top header.
		if (token && !isLoginPage) {
			pill.style.display = 'none';
		} else {
			pill.style.display = 'flex';
		}
	}

	window.openSmartClientModal = function() { autoOpenedModal = false; openModal(); };

	setInterval(updateVisibility, 400);
	window.addEventListener('hashchange', updateVisibility);
	setTimeout(updateVisibility, 100);

	setInterval(updateStatus, 1500);
	setTimeout(updateStatus, 400);
})();
</script>`
			if strings.Contains(htmlStr, "</body>") {
				htmlStr = strings.Replace(htmlStr, "</body>", bridgeScript+supportBridgeScript+"</body>", 1)
			} else {
				htmlStr += bridgeScript + supportBridgeScript
			}

			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
			_, _ = w.Write([]byte(htmlStr))
			return
		}

		// Try disk cache first, but refuse a cached settings module that predates
		// the LAN/peer/Cloudflare controls. This keeps a new client usable when
		// it connects to a Main Station that has not been updated yet.
		cachePath := filepath.Join(backend.uiCacheDir, filepath.FromSlash(reqPath))
		if data, err := os.ReadFile(cachePath); err == nil && clientUIModuleCompatible(reqPath, data) {
			ctype := mime.TypeByExtension(filepath.Ext(reqPath))
			if ctype == "" {
				ctype = "application/octet-stream"
			}
			w.Header().Set("Content-Type", ctype)
			w.Header().Set("Cache-Control", "no-cache")
			_, _ = w.Write(data)
			return
		}

		// Fallback to embedded filesystem
		data, err := frontend.FS.ReadFile(reqPath)
		if err == nil {
			ctype := mime.TypeByExtension(filepath.Ext(reqPath))
			if ctype == "" {
				ctype = "application/octet-stream"
			}
			w.Header().Set("Content-Type", ctype)
			w.Header().Set("Cache-Control", "public, max-age=3600")
			_, _ = w.Write(data)
			return
		}

		http.NotFound(w, r)
	})

	// Bind to an available port, trying 18180 first
	for _, port := range []string{"18180", "18184", "18185"} {
		l, err := net.Listen("tcp", "127.0.0.1:"+port)
		if err == nil {
			p := l.Addr().(*net.TCPAddr).Port
			access.setPort(p)
			log.Printf("[SmartClient] Local high-speed embedded UI server listening on http://127.0.0.1:%d", p)
			go func() {
				_ = http.Serve(l, securityHeaders(mux))
			}()
			return p, nil
		}
	}

	// Dynamic fallback
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	p := l.Addr().(*net.TCPAddr).Port
	access.setPort(p)
	log.Printf("[SmartClient] Local high-speed embedded UI server listening on http://127.0.0.1:%d", p)
	go func() {
		_ = http.Serve(l, securityHeaders(mux))
	}()
	return p, nil
}

// ─────────────────────────────────────────────────────────────────────────────
// Hardware Proxy & Pole Display Listeners
// ─────────────────────────────────────────────────────────────────────────────

func startProxyWebSocketListener(backend *BackendConnection, config ClientConfig, spool *printSpool) {
	for {
		targetURL, rawURL, _ := backend.GetActiveURL()
		if targetURL == nil || rawURL == "" {
			time.Sleep(2 * time.Second)
			continue
		}

		u, err := url.Parse(rawURL)
		if err != nil {
			time.Sleep(3 * time.Second)
			continue
		}

		if u.Scheme == "https" {
			u.Scheme = "wss"
		} else {
			u.Scheme = "ws"
		}

		u.Path = "/ws"
		q := u.Query()
		q.Set("type", "PROXY")
		q.Set("target", config.ClientID)
		u.RawQuery = q.Encode()

		wsURL := u.String()
		log.Printf("[PrinterProxy] Connecting proxy to %s...", wsURL)
		c, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			time.Sleep(4 * time.Second)
			continue
		}

		log.Printf("[PrinterProxy] Connected to %s", wsURL)
		safeConn := &safeWSConn{conn: c}
		sendPrinters(safeConn, config)

		done := make(chan struct{})
		go func(conn *safeWSConn, done chan struct{}) {
			ticker := time.NewTicker(30 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ticker.C:
					sendPrinters(conn, config)
				case <-done:
					return
				}
			}
		}(safeConn, done)

		for {
			_, message, err := c.ReadMessage()
			if err != nil {
				close(done)
				c.Close()
				break
			}

			var msg struct {
				Type    string          `json:"type"`
				Payload json.RawMessage `json:"payload"`
			}
			if err := json.Unmarshal(message, &msg); err != nil {
				continue
			}

			if msg.Type == "PRINTER_DISCOVER_REQUEST" {
				sendPrinters(safeConn, config)
			} else if msg.Type == "PRINTER_JOB_PROXY" {
				handlePrintJob(safeConn, msg.Payload, spool)
			}
		}

		time.Sleep(3 * time.Second)
	}
}

type safeWSConn struct {
	conn *websocket.Conn
	mu   sync.Mutex
}

func (s *safeWSConn) WriteJSON(v interface{}) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.conn.WriteJSON(v)
}

func sendPrinters(c *safeWSConn, config ClientConfig) {
	printersList, err := printer.ListWindowsPrinters()
	if err != nil {
		printersList = []string{}
	}

	resp := map[string]interface{}{
		"type": "PRINTER_DISCOVER_RESPONSE",
		"payload": map[string]interface{}{
			"client_id":   config.ClientID,
			"client_name": config.ClientName,
			"printers":    printersList,
		},
	}
	_ = c.WriteJSON(resp)
}

func handlePrintJob(c *safeWSConn, payload json.RawMessage, spool *printSpool) {
	var job spooledPrintJob
	if err := json.Unmarshal(payload, &job); err != nil {
		return
	}
	if job.JobID == "" {
		return
	}

	// Persist before touching the printer. If the App crashes or the printer
	// hangs, the job is still on disk and will be retried.
	if spool != nil {
		if err := spool.Enqueue(job); err != nil {
			log.Printf("[PrinterProxy] Could not spool job %s: %v", job.JobID, err)
		}
	}

	log.Printf("[PrinterProxy] Executing print job %s on %s...", job.JobID, job.PrinterName)
	var err error
	if spool != nil {
		err = spool.Execute(job, executePrintJob)
	} else {
		err = executePrintJob(job)
	}
	if err == nil {
		if spool != nil {
			if removeErr := spool.Remove(job.JobID); removeErr != nil {
				log.Printf("[PrinterProxy] Printed %s but could not remove spool entry: %v", job.JobID, removeErr)
			}
		}
	} else if spool != nil {
		_ = spool.Fail(job.JobID, err)
	}

	ack := map[string]interface{}{
		"type": "PRINTER_JOB_ACK",
		"payload": map[string]interface{}{
			"job_id":  job.JobID,
			"success": err == nil,
			"error": func() string {
				if err != nil {
					return err.Error()
				}
				return ""
			}(),
		},
	}
	_ = c.WriteJSON(ack)
}

func executePrintJob(job spooledPrintJob) error {
	data, err := base64.StdEncoding.DecodeString(job.DataBase64)
	if err != nil {
		return err
	}

	if strings.HasPrefix(strings.ToUpper(strings.TrimSpace(job.PrinterName)), "COM") {
		portName := strings.TrimSpace(job.PrinterName)
		newHiddenCmd("cmd", "/c", "mode", portName, "BAUD=9600", "PARITY=n", "DATA=8").Run()

		tmpBin := filepath.Join(os.TempDir(), "rms_bt_print.bin")
		err = os.WriteFile(tmpBin, data, 0644)
		if err == nil {
			err = newHiddenCmd("cmd", "/c", "copy", "/b", tmpBin, portName).Run()
			os.Remove(tmpBin)
		}

		if err != nil {
			cleanData := make([]byte, 0, len(data))
			for _, b := range data {
				if b >= 32 || b == '\n' || b == '\r' {
					cleanData = append(cleanData, b)
				}
			}

			tmpFile := filepath.Join(os.TempDir(), "rms_bt_print.txt")
			if writeErr := os.WriteFile(tmpFile, cleanData, 0644); writeErr == nil {
				exePath := filepath.Join(os.TempDir(), "Xprinter_Embedded.exe")
				if errStat := os.WriteFile(exePath, xprinterExe, 0755); errStat == nil {
					cmd := newHiddenCmd(exePath, portName, "--file", tmpFile)
					_, errCmd := cmd.CombinedOutput()
					if errCmd == nil {
						err = nil
					}
					os.Remove(exePath)
				}
				os.Remove(tmpFile)
			}
		}
		return err
	}

	err = printer.PrintViaSpooler(job.PrinterName, data)
	if err != nil {
		cleanData := make([]byte, 0, len(data))
		for _, b := range data {
			if b >= 32 || b == '\n' || b == '\r' {
				cleanData = append(cleanData, b)
			}
		}

		tmpFile := filepath.Join(os.TempDir(), "rms_usb_print.txt")
		if writeErr := os.WriteFile(tmpFile, cleanData, 0644); writeErr == nil {
			exePath := filepath.Join(os.TempDir(), "Xprinter_Embedded.exe")
			if errStat := os.WriteFile(exePath, xprinterExe, 0755); errStat == nil {
				cmd := newHiddenCmd(exePath, job.PrinterName, "--file", tmpFile)
				_, errCmd := cmd.CombinedOutput()
				if errCmd == nil {
					err = nil
				}
				os.Remove(exePath)
			}
			os.Remove(tmpFile)
		}
	}
	return err
}

type cartOwnerGate struct {
	terminalID string
	sawTagged  bool
}

func newCartOwnerGate(terminalID string) *cartOwnerGate {
	return &cartOwnerGate{terminalID: strings.TrimSpace(terminalID)}
}

func (g *cartOwnerGate) owns(payloadTerminalID string) bool {
	payloadTerminalID = strings.TrimSpace(payloadTerminalID)
	if payloadTerminalID == "" {
		return !g.sawTagged
	}
	g.sawTagged = true
	if g.terminalID == "" || strings.HasPrefix(g.terminalID, "RMS-CLIENT") {
		return true
	}
	return payloadTerminalID == g.terminalID
}

func startCFDWebSocketListener(backend *BackendConnection, terminalID string, priceChan chan<- string) {
	for {
		targetURL, rawURL, _ := backend.GetActiveURL()
		if targetURL == nil || rawURL == "" {
			time.Sleep(2 * time.Second)
			continue
		}

		u, err := url.Parse(rawURL)
		if err != nil {
			time.Sleep(3 * time.Second)
			continue
		}

		if u.Scheme == "https" {
			u.Scheme = "wss"
		} else {
			u.Scheme = "ws"
		}

		u.Path = "/ws"
		q := u.Query()
		q.Set("type", "CFD")
		if terminalID = strings.TrimSpace(terminalID); terminalID != "" {
			q.Set("terminal_id", terminalID)
		}
		u.RawQuery = q.Encode()

		wsURL := u.String()
		owner := newCartOwnerGate(terminalID)

		c, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			time.Sleep(4 * time.Second)
			continue
		}

		for {
			_, message, err := c.ReadMessage()
			if err != nil {
				c.Close()
				break
			}

			var msg struct {
				Type    string          `json:"type"`
				Payload json.RawMessage `json:"payload"`
			}
			if err := json.Unmarshal(message, &msg); err != nil {
				continue
			}

			if msg.Type == "CFD_CART_UPDATE" {
				var payload struct {
					Total          interface{}              `json:"total"`
					Items          []map[string]interface{} `json:"items"`
					TerminalID     string                   `json:"terminalId"`
					TerminalIDSnak string                   `json:"terminal_id"`
				}
				if err := json.Unmarshal(msg.Payload, &payload); err == nil {
					payloadTerminal := payload.TerminalID
					if strings.TrimSpace(payloadTerminal) == "" {
						payloadTerminal = payload.TerminalIDSnak
					}

					if !owner.owns(payloadTerminal) {
						continue
					}

					var totalVal float64
					switch v := payload.Total.(type) {
					case float64:
						totalVal = v
					case string:
						if v != "" {
							priceChan <- v
						}
						continue
					}

					if totalVal == 0 && len(payload.Items) > 0 {
						for _, item := range payload.Items {
							qty := 1.0
							if q, ok := item["qty"].(float64); ok {
								qty = q
							}
							var unitPrice float64
							if inner, ok := item["item"].(map[string]interface{}); ok {
								if p, ok := inner["sellingPrice"].(float64); ok && p > 0 {
									unitPrice = p
								} else if p, ok := inner["price"].(float64); ok {
									unitPrice = p
								}
							}
							if unitPrice == 0 {
								if p, ok := item["unit_price"].(float64); ok {
									unitPrice = p
								} else if p, ok := item["price"].(float64); ok {
									unitPrice = p
								}
							}
							totalVal += unitPrice * qty
						}
					}

					if totalVal > 0 {
						backend.isCartActive.Store(true)
						priceChan <- formatPrice(totalVal)
					} else if len(payload.Items) == 0 {
						backend.isCartActive.Store(false)
						priceChan <- "0.00"
					}
				}
			}
		}

		time.Sleep(3 * time.Second)
	}
}

func formatPrice(amount float64) string {
	amount = math.Round(amount*100) / 100
	intPart := int64(amount)
	frac := int64(math.Round((amount - float64(intPart)) * 100))

	s := fmt.Sprintf("%d", intPart)
	if intPart < 0 {
		s = s[1:]
	}
	var result []byte
	for i, c := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			result = append(result, ',')
		}
		result = append(result, byte(c))
	}
	formatted := string(result)
	if intPart < 0 {
		formatted = "-" + formatted
	}
	return fmt.Sprintf("%s.%02d", formatted, frac)
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Application Entrypoint
// ─────────────────────────────────────────────────────────────────────────────

// enableHighDPIAwareness activates Per-Monitor V2 DPI awareness so Windows
// never bitmap-stretches the WebView2 surface at 125%/150%/175%/200% display
// scaling and fonts/vectors render at 1:1 physical pixels at any zoom level.
func enableHighDPIAwareness() {
	user32 := syscall.NewLazyDLL("user32.dll")
	// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4 (^uintptr(3))
	if proc := user32.NewProc("SetProcessDpiAwarenessContext"); proc.Find() == nil {
		if r, _, _ := proc.Call(^uintptr(3)); r != 0 {
			return
		}
	}
	shcore := syscall.NewLazyDLL("shcore.dll")
	// PROCESS_PER_MONITOR_DPI_AWARE = 2
	if proc := shcore.NewProc("SetProcessDpiAwareness"); proc.Find() == nil {
		if r, _, _ := proc.Call(2); r == 0 {
			return
		}
	}
	if proc := user32.NewProc("SetProcessDPIAware"); proc.Find() == nil {
		_, _, _ = proc.Call()
	}
}

func main() {
	enableHighDPIAwareness()
	kernel32 := syscall.NewLazyDLL("kernel32.dll")
	user32 := syscall.NewLazyDLL("user32.dll")
	getConsoleWindow := kernel32.NewProc("GetConsoleWindow")
	showWindow := user32.NewProc("ShowWindow")
	if hwnd, _, _ := getConsoleWindow.Call(); hwnd != 0 {
		showWindow.Call(hwnd, 0) // SW_HIDE = 0
	}

	extractEmbeddedBinaries()

	configDir, err := os.UserConfigDir()
	if err != nil {
		configDir = os.TempDir()
	}

	appConfigDir := filepath.Join(configDir, "RMSClient")
	appConfigPath := filepath.Join(appConfigDir, "client_config.json")
	uiCacheDir := filepath.Join(appConfigDir, "ui_cache")
	uiStagingDir := filepath.Join(appConfigDir, "ui_staging")

	_ = os.MkdirAll(appConfigDir, 0755)
	_ = os.MkdirAll(uiCacheDir, 0755)

	// Parse command-line modes before starting any long-lived component.
	supportBundleMode := false
	resetServer := false
	for _, arg := range os.Args[1:] {
		switch arg {
		case "--support-bundle":
			supportBundleMode = true
		case "--reset-server":
			resetServer = true
		}
	}

	var logDestinations []io.Writer
	logPath := filepath.Join(appConfigDir, "rms_client.log")
	if rotatingLog, logErr := newRotatingWriter(logPath, 10<<20, 5); logErr == nil {
		defer rotatingLog.Close()
		logDestinations = append(logDestinations, rotatingLog)
	} else {
		fmt.Fprintf(os.Stderr, "RMS log rotation unavailable: %v\n", logErr)
	}
	logDestinations = append(logDestinations, os.Stdout)
	logWriter := redactingWriter{dst: io.MultiWriter(logDestinations...)}
	jsonHandler := slog.NewJSONHandler(logWriter, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	})
	slog.SetDefault(slog.New(jsonHandler))
	log.SetOutput(slog.NewLogLogger(jsonHandler, slog.LevelInfo).Writer())
	log.SetFlags(0)

	appDebug = envBool("RMS_DEBUG")
	allowBrowserFallback := envBool("RMS_ALLOW_BROWSER_FALLBACK")
	webView2RuntimeVersion, webView2RuntimeCheckReliable = detectWebView2Runtime()
	log.Printf("[RMS] Starting RMS Client %s (commit=%s, built=%s, debug=%s, webview2=%q)",
		versionLabel(), buildCommit, buildTime, boolLabel(appDebug), webView2RuntimeVersion)

	var config ClientConfig
	if resetServer {
		_ = os.Remove(appConfigPath)
	} else {
		if data, err := os.ReadFile(appConfigPath); err == nil {
			_ = json.Unmarshal(data, &config)
		}
	}

	if migrateClientConfig(&config) {
		cfgData, _ := json.MarshalIndent(config, "", "  ")
		_ = os.WriteFile(appConfigPath, cfgData, 0600)
		log.Printf("[SmartClient] Migrated legacy peer/tunnel configuration")
	}

	if config.ClientID == "" {
		config.ClientID = uuid.NewString()
		cfgData, _ := json.MarshalIndent(config, "", "  ")
		_ = os.WriteFile(appConfigPath, cfgData, 0600)
	}
	terminalID := config.ClientID

	// A support bundle must also work when another client is running, so it is
	// handled before the single-instance mutex is acquired.
	if supportBundleMode {
		ctx := &supportContext{
			config:     config,
			telemetry:  &telemetryStore{},
			configPath: appConfigPath,
			logDir:     appConfigDir,
			uiCacheDir: uiCacheDir,
		}
		data, buildErr := ctx.build()
		if buildErr != nil {
			log.Printf("[SupportBundle] Build failed: %v", buildErr)
			showErrorBox("RMS support bundle failed", buildErr.Error())
			return
		}
		outPath := filepath.Join(appConfigDir, supportBundleFilename())
		if writeErr := os.WriteFile(outPath, data, 0600); writeErr != nil {
			log.Printf("[SupportBundle] Write failed: %v", writeErr)
			showErrorBox("RMS support bundle failed", writeErr.Error())
			return
		}
		showInfoBox("RMS support bundle created", "Saved to:\n\n"+outPath+"\n\nSend this zip file to RMS support.")
		return
	}

	release, acquired, acquireErr := acquireSingleInstance()
	if acquireErr != nil {
		log.Printf("[RMS] Single-instance check failed: %v", acquireErr)
		showErrorBox("RMS Client could not start", "The single-instance check failed.\n\n"+acquireErr.Error())
		return
	}
	if !acquired {
		focusExistingWindow()
		showInfoBox("RMS is already running", "RMS is already running on this system.\n\nOnly one instance of the application can run at a time.\nPlease switch to the open RMS window.")
		return
	}
	defer release()

	// Fail early with an actionable message when WebView2 is definitely absent.
	webView2WarningShown := false
	if webView2RuntimeCheckReliable && webView2RuntimeVersion == "" {
		log.Printf("[RMS] WebView2 runtime is not installed")
		showErrorBox(webView2MissingTitle(), webView2MissingMessage())
		webView2WarningShown = true
		if !allowBrowserFallback {
			return
		}
	}

	localToken, tokenErr := newLocalAccessToken()
	if tokenErr != nil {
		log.Printf("[RMS] Could not generate local session token: %v", tokenErr)
		showErrorBox("RMS Client could not start", "The local session token could not be generated.")
		return
	}

	// Start Pole Display daemons immediately
	priceChan := poledisplay.StartWorker()
	displayAccess := newLocalAccess(localToken)
	startLocalDisplayServer(priceChan, displayAccess)

	// Initialize route manager: LAN first, LAN-only uj-peer second, and
	// Cloudflare only after explicit user approval.
	backend := newBackendConnection(config, appConfigPath, uiCacheDir, uiStagingDir)
	backend.prepareUICache()
	stopHealth := make(chan struct{})
	backend.StartHealthMonitor(stopHealth)

	// Start Embedded Smart Client Web Server
	localPort, err := startSmartClientServer(backend, terminalID, localToken)
	if err != nil {
		log.Printf("[SmartClient] Failed to start local server: %v", err)
		showErrorBox("RMS Client could not start", "The local UI server could not start.\n\n"+err.Error())
		return
	}

	// Durable local print spool. The server remains the business source of
	// truth; this only prevents a hardware failure or restart from losing a
	// receipt that has already been accepted by the server.
	printSpool := newPrintSpool(filepath.Join(filepath.Dir(appConfigPath), "print-spool"))
	go printSpool.Run(make(chan struct{}), func(job spooledPrintJob) error {
		return executePrintJob(job)
	})

	// Start background hardware proxy listeners (dynamically follow active backend)
	go startCFDWebSocketListener(backend, terminalID, priceChan)
	go startProxyWebSocketListener(backend, config, printSpool)

	// Launch URL points to local high-speed embedded server: ZERO NETWORK LATENCY
	launchQuery := url.Values{}
	launchQuery.Set("is_epos", "1")
	launchQuery.Set("terminal_id", terminalID)
	launchURL := fmt.Sprintf("http://127.0.0.1:%d/?%s", localPort, launchQuery.Encode())

	purgeWebViewCaches()
	crispArgs := "--autoplay-policy=no-user-gesture-required --use-fake-ui-for-media-stream --enable-features=UseSkiaRenderer --enable-lcd-text --font-render-hinting=medium"
	if existing := os.Getenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"); existing == "" {
		_ = os.Setenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", crispArgs)
	} else if !strings.Contains(existing, "--use-fake-ui-for-media-stream") {
		_ = os.Setenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", existing+" "+crispArgs)
	}

	var w webview2.WebView
	if !webView2RuntimeCheckReliable || webView2RuntimeVersion != "" {
		w = webview2.NewWithOptions(webview2.WebViewOptions{
			Debug: appDebug,
			WindowOptions: webview2.WindowOptions{
				IconId: 1,
			},
		})
		if w == nil && !webView2WarningShown {
			log.Printf("[RMS] WebView2 controller creation failed")
			showErrorBox(webView2MissingTitle(), webView2MissingMessage())
			webView2WarningShown = true
		}
	}
	if w == nil && !allowBrowserFallback {
		log.Printf("[RMS] WebView2 unavailable and browser fallback is disabled")
		return
	}
	if w != nil {
		defer w.Destroy()
		title := "RMS POS Smart Client"
		if cleanName := sanitizeClientName(config.ClientName); cleanName != "" {
			title = fmt.Sprintf("RMS POS Smart Client - %s", cleanName)
		}
		w.SetTitle(title)
		w.SetSize(1200, 800, webview2.HintNone)

		_ = w.Bind("launchClientCFD", func(cfdTargetURL string) error {
			return cfd.LaunchBrowserKiosk(cfdTargetURL)
		})
		_ = w.Bind("updatePoleDisplayPrice", func(raw interface{}) error {
			var priceStr string
			switch v := raw.(type) {
			case string:
				priceStr = v
			case float64:
				priceStr = fmt.Sprintf("%.2f", v)
			case int:
				priceStr = fmt.Sprintf("%d.00", v)
			default:
				priceStr = fmt.Sprintf("%v", raw)
			}
			priceStr = strings.TrimSpace(priceStr)
			if priceStr != "" {
				priceChan <- priceStr
			}
			return nil
		})

		w.Init(`(function() {
			console.log('[RMS-Client] Smart Client local bridge active');
			var __lastPolePrice = null;
			window.__pushLocalPoleDisplay = function(price) {
				if (price === undefined || price === null) return;
				var pStr = String(price).trim();
				if (!pStr) pStr = "0.00";
				// Every cart render and the 500ms total scanner call this function;
				// suppress repeats so one change means one hardware write.
				if (pStr === __lastPolePrice) return;

				var sent = false;
				if (typeof window.updatePoleDisplayPrice === 'function') {
					try { window.updatePoleDisplayPrice(pStr); sent = true; } catch(_) {}
				}
				if (!sent) {
					// Fallback for shell builds without the native bridge.
					for (var port of [18181, 18182]) {
						try {
							fetch('http://127.0.0.1:' + port + '/display?price=' + encodeURIComponent(pStr), {
								mode: 'no-cors',
								cache: 'no-store',
								credentials: 'include'
							}).catch(function() {});
						} catch(_) {}
					}
				}
				__lastPolePrice = pStr;
			};

			var lastObservedTotal = null;
			function scanCartTotal() {
				try {
					var totalEl = document.querySelector('.pos-total-highlight__val');
					if (totalEl) {
						var text = totalEl.textContent || totalEl.innerText || '';
						var match = text.match(/[\d,]+(?:\.\d+)?/);
						if (match) {
							var cleanPrice = match[0].replace(/,/g, '');
							if (cleanPrice !== lastObservedTotal) {
								lastObservedTotal = cleanPrice;
								window.__pushLocalPoleDisplay(cleanPrice);
							}
							return;
						}
					}
					var emptyEl = document.querySelector('.empty-state');
					var cartList = document.querySelector('#pos-cart-list');
					if (cartList && (emptyEl || cartList.children.length === 0)) {
						if (lastObservedTotal !== "0.00" && lastObservedTotal !== null) {
							lastObservedTotal = "0.00";
							window.__pushLocalPoleDisplay("0.00");
						}
					}
				} catch(_) {}
			}

			setInterval(scanCartTotal, 500);
			if (document.readyState === 'loading') {
				document.addEventListener('DOMContentLoaded', scanCartTotal);
			}
		})();`)

		w.Navigate(launchURL)

		user32 := syscall.NewLazyDLL("user32.dll")
		shell32 := syscall.NewLazyDLL("shell32.dll")
		showWindow := user32.NewProc("ShowWindow")
		sendMessage := user32.NewProc("SendMessageW")
		extractIcon := shell32.NewProc("ExtractIconW")
		w.Dispatch(func() {
			hwnd := w.Window()
			if hwnd != nil {
				exePath, _ := os.Executable()
				exeUTF16, _ := syscall.UTF16PtrFromString(exePath)
				if hIcon, _, _ := extractIcon.Call(0, uintptr(unsafe.Pointer(exeUTF16)), 0); hIcon > 1 {
					const wmSetIcon = 0x0080
					sendMessage.Call(uintptr(hwnd), wmSetIcon, 1, hIcon) // ICON_BIG
					sendMessage.Call(uintptr(hwnd), wmSetIcon, 0, hIcon) // ICON_SMALL
				}
				showWindow.Call(uintptr(hwnd), 3) // SW_MAXIMIZE = 3
			}
		})

		w.Run()
		return
	}

	// External browser fallback
	log.Printf("[RMS] WebView2 unavailable; using external browser fallback")
	if !webView2WarningShown {
		showWarningBox("RMS Client - Browser Fallback", "WebView2 is unavailable, so RMS is opening in a browser window.\n\nInstall Microsoft Edge WebView2 Runtime for the full smart-client experience.")
	}
	cmd := newHiddenCmd("cmd", "/c", "start", "chrome", "--app="+launchURL, "--start-fullscreen", "--autoplay-policy=no-user-gesture-required")
	if err := cmd.Run(); err != nil {
		_ = newHiddenCmd("cmd", "/c", "start", "msedge", "--app="+launchURL, "--start-fullscreen", "--autoplay-policy=no-user-gesture-required").Run()
	}

	select {}
}
