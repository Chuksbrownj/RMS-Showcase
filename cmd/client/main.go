package main

import (
	"archive/zip"
	"bytes"
	"embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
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
		if baseDriver == nil && len(data) > 0 {
			baseDriver = data
		}

		_ = os.WriteFile(filepath.Join(tempDir, name), data, 0777)
		if clientBinDir != "" {
			_ = os.WriteFile(filepath.Join(clientBinDir, name), data, 0777)
		}
		adj := filepath.Join(exeDir, name)
		if _, statErr := os.Stat(adj); os.IsNotExist(statErr) {
			_ = os.WriteFile(adj, data, 0777)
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
			_ = os.WriteFile(filepath.Join(tempDir, alias), baseDriver, 0777)
			if clientBinDir != "" {
				_ = os.WriteFile(filepath.Join(clientBinDir, alias), baseDriver, 0777)
			}
			adj := filepath.Join(exeDir, alias)
			if _, statErr := os.Stat(adj); os.IsNotExist(statErr) {
				_ = os.WriteFile(adj, baseDriver, 0777)
			}
		}
	}
	log.Printf("[PoleDisplay] Embedded hardware drivers extracted to %s and %s", tempDir, clientBinDir)
}

func startLocalDisplayServer(priceChan chan<- string) {
	mux := http.NewServeMux()
	mux.HandleFunc("/display", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "*")
		w.Header().Set("Access-Control-Allow-Private-Network", "true")

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusOK)
			return
		}

		price := r.URL.Query().Get("price")
		if price == "" && r.Method == http.MethodPost {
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

	for _, port := range []string{"18181", "18182", "18183"} {
		listener, err := net.Listen("tcp", "127.0.0.1:"+port)
		if err == nil {
			log.Printf("[PoleDisplay] Local instant display daemon listening on http://127.0.0.1:%s/display", port)
			go func(l net.Listener) {
				_ = http.Serve(l, mux)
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
	TunnelURL  string `json:"tunnel_url"`
	ClientID   string `json:"client_id"`
	ClientName string `json:"client_name"`
	UIVersion  string `json:"ui_version"`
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
	activeURL    *url.URL
	activeRaw    string
	mode         string // "LAN", "TUNNEL", "OFFLINE"
	lastError    string
	lastChecked  time.Time
	config       ClientConfig
	configPath   string
	uiCacheDir   string
	uiStagingDir string
	versionCheck atomic.Bool
	isCartActive atomic.Bool
}

func newBackendConnection(cfg ClientConfig, configPath, cacheDir, stagingDir string) *BackendConnection {
	return &BackendConnection{
		config:       cfg,
		configPath:   configPath,
		uiCacheDir:   cacheDir,
		uiStagingDir: stagingDir,
		mode:         "OFFLINE",
	}
}

func (b *BackendConnection) GetActiveURL() (*url.URL, string, string) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.activeURL, b.activeRaw, b.mode
}

func (b *BackendConnection) UpdateConfig(lanURL, tunnelURL, name string) {
	b.mu.Lock()
	if lanURL != "" {
		if !strings.HasPrefix(lanURL, "http://") && !strings.HasPrefix(lanURL, "https://") {
			lanURL = "http://" + lanURL
		}
		b.config.LanURL = strings.TrimRight(lanURL, "/")
	} else {
		b.config.LanURL = ""
	}

	if tunnelURL != "" {
		if !strings.HasPrefix(tunnelURL, "http://") && !strings.HasPrefix(tunnelURL, "https://") {
			tunnelURL = "https://" + tunnelURL
		}
		b.config.TunnelURL = strings.TrimRight(tunnelURL, "/")
	} else {
		b.config.TunnelURL = ""
	}

	if name != "" {
		b.config.ClientName = name
	}
	cfgCopy := b.config
	b.mu.Unlock()

	data, _ := json.MarshalIndent(cfgCopy, "", "  ")
	_ = os.WriteFile(b.configPath, data, 0644)
	b.checkConnectionOnce()
}

func checkEndpoint(targetURL string, timeout time.Duration) bool {
	if targetURL == "" {
		return false
	}
	c := http.Client{Timeout: timeout}
	resp, err := c.Get(targetURL + "/api/v1/health")
	if err == nil && resp.StatusCode == http.StatusOK {
		resp.Body.Close()
		return true
	}
	// Fallback check on /api/v1/tunnel/status or root in case /health was filtered
	resp2, err2 := c.Get(targetURL + "/api/v1/tunnel/status")
	if err2 == nil {
		resp2.Body.Close()
		return true
	}
	return false
}

func (b *BackendConnection) checkConnectionOnce() {
	b.mu.RLock()
	lan := b.config.LanURL
	tunnel := b.config.TunnelURL
	prevRaw := b.activeRaw
	b.mu.RUnlock()

	newMode := "OFFLINE"
	newRaw := ""
	var newURL *url.URL

	// 1. Prioritize LAN (Fastest ping, 0 tunnel latency)
	if lan != "" && checkEndpoint(lan, 1400*time.Millisecond) {
		if u, err := url.Parse(lan); err == nil {
			newMode = "LAN"
			newRaw = lan
			newURL = u
		}
	}

	// 2. Fall back to Tunnel if LAN unreachable
	if newMode == "OFFLINE" && tunnel != "" && checkEndpoint(tunnel, 3500*time.Millisecond) {
		if u, err := url.Parse(tunnel); err == nil {
			newMode = "TUNNEL"
			newRaw = tunnel
			newURL = u
		}
	}

	b.mu.Lock()
	b.mode = newMode
	b.activeRaw = newRaw
	b.activeURL = newURL
	b.lastChecked = time.Now()
	b.mu.Unlock()

	if newRaw != prevRaw {
		if newMode != "OFFLINE" {
			log.Printf("[SmartClient] Main Station connection established: mode=%s, endpoint=%s", newMode, newRaw)
			go b.syncUIVersionInBackground(newRaw)
		} else {
			log.Printf("[SmartClient] Main Station offline (checked LAN=%q, Tunnel=%q)", lan, tunnel)
		}
	}
}

func (b *BackendConnection) StartHealthMonitor(stopCh <-chan struct{}) {
	b.checkConnectionOnce()
	ticker := time.NewTicker(3500 * time.Millisecond)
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
	resp, err := client.Get(serverRaw + "/api/v1/ui/version")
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
	b.mu.RUnlock()

	if currentVer != "" && currentVer == verResp.Version {
		// UI is fully up to date
		return
	}

	log.Printf("[SmartClient] Newer UI detected on server (server=%s, client=%s). Downloading bundle...", verResp.Version, currentVer)

	// Download zip bundle
	bundleResp, err := client.Get(serverRaw + "/api/v1/ui/bundle")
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
	cfgCopy := b.config
	b.mu.Unlock()

	cfgData, _ := json.MarshalIndent(cfgCopy, "", "  ")
	_ = os.WriteFile(b.configPath, cfgData, 0644)
	log.Printf("[SmartClient] UI seamlessly upgraded to version %s on local disk", verResp.Version)
}

// ─────────────────────────────────────────────────────────────────────────────
// Embedded Smart Client Web Server
// ─────────────────────────────────────────────────────────────────────────────

func startSmartClientServer(backend *BackendConnection, terminalID string) (int, error) {
	mux := http.NewServeMux()

	// Reverse Proxy for /api/*, /ws, /media/*
	proxy := &httputil.ReverseProxy{
		Director: func(req *http.Request) {
			targetURL, _, _ := backend.GetActiveURL()
			if targetURL != nil {
				req.URL.Scheme = targetURL.Scheme
				req.URL.Host = targetURL.Host
				req.Host = targetURL.Host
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

	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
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
		proxy.ServeHTTP(w, r)
	})

	mux.HandleFunc("/media/", func(w http.ResponseWriter, r *http.Request) {
		targetURL, _, _ := backend.GetActiveURL()
		if targetURL == nil {
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	})

	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		targetURL, _, _ := backend.GetActiveURL()
		if targetURL == nil {
			http.Error(w, "Main Station offline", http.StatusServiceUnavailable)
			return
		}
		proxy.ServeHTTP(w, r)
	})

	// Client Internal Management Endpoints
	mux.HandleFunc("/client-api/status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		backend.mu.RLock()
		defer backend.mu.RUnlock()
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"connected":   backend.mode != "OFFLINE",
			"mode":        backend.mode,
			"active_url":  backend.activeRaw,
			"lan_url":     backend.config.LanURL,
			"tunnel_url":  backend.config.TunnelURL,
			"client_name": backend.config.ClientName,
			"client_id":   backend.config.ClientID,
			"ui_version":  backend.config.UIVersion,
		})
	})

	mux.HandleFunc("/client-api/config", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var payload struct {
			LanURL     string `json:"lan_url"`
			TunnelURL  string `json:"tunnel_url"`
			ClientName string `json:"client_name"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			http.Error(w, "Invalid json", http.StatusBadRequest)
			return
		}
		backend.UpdateConfig(payload.LanURL, payload.TunnelURL, payload.ClientName)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{"status": "ok"})
	})

	mux.HandleFunc("/client-api/recheck", func(w http.ResponseWriter, r *http.Request) {
		go backend.checkConnectionOnce()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{"status": "checking"})
	})

	// Static Asset Serving (ui_cache overrides embedded frontend.FS)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		reqPath := strings.TrimPrefix(r.URL.Path, "/")
		if reqPath == "" || reqPath == "index.html" {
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
	var pill = document.createElement('div');
	pill.id = 'rms-smart-client-pill';
	pill.style.cssText = 'position:fixed; top:8px; right:70px; z-index:999999; display:flex; align-items:center; gap:6px; padding:4px 12px; border-radius:20px; font-family:sans-serif; font-size:11px; font-weight:700; cursor:pointer; box-shadow:0 2px 8px rgba(0,0,0,0.25); transition:all 0.3s; user-select:none; background:#1e293b; color:#94a3b8; border:1px solid #334155;';
	pill.innerHTML = '<span id="rms-smart-dot" style="width:8px; height:8px; border-radius:50%; background:#f59e0b;"></span><span id="rms-smart-text">Connecting...</span>';
	document.body.appendChild(pill);

	var modal = document.createElement('div');
	modal.id = 'rms-smart-client-modal';
	modal.style.cssText = 'display:none; position:fixed; inset:0; z-index:1000000; background:rgba(0,0,0,0.6); align-items:center; justify-content:center; font-family:sans-serif;';
	modal.innerHTML = '<div style="background:#0f172a; color:#f8fafc; border:1px solid #334155; border-radius:16px; width:480px; max-width:92vw; padding:24px; box-shadow:0 12px 32px rgba(0,0,0,0.5);">' +
		'<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">' +
			'<h3 style="margin:0; font-size:16px; font-weight:800; display:flex; align-items:center; gap:8px;">⚡ RMS Smart Client Station</h3>' +
			'<button id="rms-smart-close" style="background:transparent; border:none; color:#94a3b8; font-size:18px; cursor:pointer;">✕</button>' +
		'</div>' +
		'<div style="font-size:12px; color:#94a3b8; margin-bottom:16px;">Embedded offline UI loaded locally. Real-time orders and printers synchronize with the central Main Station.</div>' +
		'<div style="margin-bottom:12px;">' +
			'<label style="display:block; font-size:11px; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#cbd5e1;">LAN Address (Fast Local Wi-Fi / Ethernet)</label>' +
			'<input id="rms-input-lan" placeholder="e.g. http://192.168.1.50:8080" style="width:100%; box-sizing:border-box; padding:8px 12px; background:#1e293b; border:1px solid #475569; border-radius:8px; color:#fff; font-size:13px;" />' +
		'</div>' +
		'<div style="margin-bottom:12px;">' +
			'<label style="display:block; font-size:11px; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#cbd5e1;">Cloudflare Tunnel Link (Remote / Fallback)</label>' +
			'<input id="rms-input-tunnel" placeholder="e.g. https://xxxx.trycloudflare.com" style="width:100%; box-sizing:border-box; padding:8px 12px; background:#1e293b; border:1px solid #475569; border-radius:8px; color:#fff; font-size:13px;" />' +
		'</div>' +
		'<div style="margin-bottom:16px;">' +
			'<label style="display:block; font-size:11px; font-weight:700; text-transform:uppercase; margin-bottom:4px; color:#cbd5e1;">Terminal / Register Name</label>' +
			'<input id="rms-input-name" placeholder="e.g. Bar Register 1" style="width:100%; box-sizing:border-box; padding:8px 12px; background:#1e293b; border:1px solid #475569; border-radius:8px; color:#fff; font-size:13px;" />' +
		'</div>' +
		'<div style="display:flex; justify-content:space-between; align-items:center; margin-top:20px;">' +
			'<button id="rms-smart-recheck" style="padding:8px 16px; border-radius:8px; border:1px solid #475569; background:#334155; color:#fff; font-weight:700; font-size:12px; cursor:pointer;">🔄 Test Connection</button>' +
			'<button id="rms-smart-save" style="padding:8px 20px; border-radius:8px; border:none; background:#22c55e; color:#052e16; font-weight:800; font-size:12px; cursor:pointer;">Save & Connect</button>' +
		'</div>' +
	'</div>';
	document.body.appendChild(modal);

	function updateStatus() {
		fetch('/client-api/status')
			.then(function(r) { return r.json(); })
			.then(function(data) {
				var dot = document.getElementById('rms-smart-dot');
				var txt = document.getElementById('rms-smart-text');
				if (!dot || !txt) return;
				if (data.mode === 'LAN') {
					dot.style.background = '#22c55e';
					txt.textContent = 'Main Station (LAN)';
					pill.style.borderColor = '#166534';
				} else if (data.mode === 'TUNNEL') {
					dot.style.background = '#38bdf8';
					txt.textContent = 'Main Station (Tunnel)';
					pill.style.borderColor = '#075985';
				} else {
					dot.style.background = '#ef4444';
					txt.textContent = 'Station Offline (Click)';
					pill.style.borderColor = '#991b1b';
					if (!data.lan_url && !data.tunnel_url && modal.style.display !== 'flex') {
						openModal(data);
					}
				}
			}).catch(function() {});
	}

	function openModal(data) {
		modal.style.display = 'flex';
		if (data) {
			document.getElementById('rms-input-lan').value = data.lan_url || '';
			document.getElementById('rms-input-tunnel').value = data.tunnel_url || '';
			document.getElementById('rms-input-name').value = data.client_name || '';
		} else {
			fetch('/client-api/status').then(function(r){return r.json();}).then(function(d){
				document.getElementById('rms-input-lan').value = d.lan_url || '';
				document.getElementById('rms-input-tunnel').value = d.tunnel_url || '';
				document.getElementById('rms-input-name').value = d.client_name || '';
			});
		}
	}

	pill.onclick = function() { openModal(); };
	document.getElementById('rms-smart-close').onclick = function() { modal.style.display = 'none'; };
	document.getElementById('rms-smart-recheck').onclick = function() {
		fetch('/client-api/recheck').then(function(){ setTimeout(updateStatus, 800); });
	};
	document.getElementById('rms-smart-save').onclick = function() {
		var lan = document.getElementById('rms-input-lan').value.trim();
		var tunnel = document.getElementById('rms-input-tunnel').value.trim();
		var name = document.getElementById('rms-input-name').value.trim();
		fetch('/client-api/config', {
			method: 'POST',
			headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({lan_url: lan, tunnel_url: tunnel, client_name: name})
		}).then(function() {
			modal.style.display = 'none';
			setTimeout(updateStatus, 1000);
		});
	};

	setInterval(updateStatus, 3000);
	setTimeout(updateStatus, 500);
})();
</script>`
			if strings.Contains(htmlStr, "</body>") {
				htmlStr = strings.Replace(htmlStr, "</body>", bridgeScript+"</body>", 1)
			} else {
				htmlStr += bridgeScript
			}

			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
			_, _ = w.Write([]byte(htmlStr))
			return
		}

		// Try disk cache first
		cachePath := filepath.Join(backend.uiCacheDir, filepath.FromSlash(reqPath))
		if data, err := os.ReadFile(cachePath); err == nil {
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
			log.Printf("[SmartClient] Local high-speed embedded UI server listening on http://127.0.0.1:%d", p)
			go func() {
				_ = http.Serve(l, mux)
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
	log.Printf("[SmartClient] Local high-speed embedded UI server listening on http://127.0.0.1:%d", p)
	go func() {
		_ = http.Serve(l, mux)
	}()
	return p, nil
}

// ─────────────────────────────────────────────────────────────────────────────
// Hardware Proxy & Pole Display Listeners
// ─────────────────────────────────────────────────────────────────────────────

func startProxyWebSocketListener(backend *BackendConnection, config ClientConfig) {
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
		sendPrinters(c, config)

		done := make(chan struct{})
		go func(conn *websocket.Conn, done chan struct{}) {
			ticker := time.NewTicker(10 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ticker.C:
					sendPrinters(conn, config)
				case <-done:
					return
				}
			}
		}(c, done)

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
				sendPrinters(c, config)
			} else if msg.Type == "PRINTER_JOB_PROXY" {
				handlePrintJob(c, msg.Payload)
			}
		}

		time.Sleep(3 * time.Second)
	}
}

func sendPrinters(c *websocket.Conn, config ClientConfig) {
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

func handlePrintJob(c *websocket.Conn, payload json.RawMessage) {
	var job struct {
		JobID       string `json:"job_id"`
		PrinterName string `json:"printer_name"`
		DataBase64  string `json:"data_base64"`
	}
	if err := json.Unmarshal(payload, &job); err != nil {
		return
	}

	data, err := base64.StdEncoding.DecodeString(job.DataBase64)
	if err != nil {
		return
	}

	log.Printf("[PrinterProxy] Executing print job %s on %s...", job.JobID, job.PrinterName)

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
	} else {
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
	if g.terminalID == "" {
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
	frac := int64(math.Round((amount-float64(intPart))*100))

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

func main() {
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

	var logWriter io.Writer = os.Stdout
	logFile, err := os.OpenFile(filepath.Join(appConfigDir, "rms_client.log"), os.O_RDWR|os.O_CREATE|os.O_APPEND, 0666)
	if err == nil {
		logWriter = io.MultiWriter(logFile, os.Stdout)
	}
	jsonHandler := slog.NewJSONHandler(logWriter, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	})
	slog.SetDefault(slog.New(jsonHandler))
	log.SetOutput(slog.NewLogLogger(jsonHandler, slog.LevelInfo).Writer())
	log.SetFlags(0)

	var config ClientConfig
	resetServer := false
	for _, arg := range os.Args[1:] {
		if arg == "--reset-server" {
			resetServer = true
			break
		}
	}

	if resetServer {
		_ = os.Remove(appConfigPath)
	} else {
		if data, err := os.ReadFile(appConfigPath); err == nil {
			_ = json.Unmarshal(data, &config)
		}
	}

	if config.ClientID == "" {
		config.ClientID = uuid.NewString()
		cfgData, _ := json.MarshalIndent(config, "", "  ")
		_ = os.WriteFile(appConfigPath, cfgData, 0644)
	}
	terminalID := config.ClientID

	// Start Pole Display daemons immediately
	priceChan := poledisplay.StartWorker()
	startLocalDisplayServer(priceChan)

	// Initialize Dual-Backend Connection Manager (LAN first, Tunnel fallback)
	backend := newBackendConnection(config, appConfigPath, uiCacheDir, uiStagingDir)
	stopHealth := make(chan struct{})
	backend.StartHealthMonitor(stopHealth)

	// Start Embedded Smart Client Web Server
	localPort, err := startSmartClientServer(backend, terminalID)
	if err != nil {
		log.Fatalf("[SmartClient] Failed to start local server: %v", err)
	}

	// Start background hardware proxy listeners (dynamically follow active backend)
	go startCFDWebSocketListener(backend, terminalID, priceChan)
	go startProxyWebSocketListener(backend, config)

	// Launch URL points to local high-speed embedded server: ZERO NETWORK LATENCY
	launchQuery := url.Values{}
	launchQuery.Set("is_epos", "1")
	launchQuery.Set("terminal_id", terminalID)
	launchURL := fmt.Sprintf("http://127.0.0.1:%d/?%s", localPort, launchQuery.Encode())

	purgeWebViewCaches()
	debug := !strings.EqualFold(os.Getenv("RMS_DEBUG"), "false")
	if os.Getenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") == "" {
		_ = os.Setenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--autoplay-policy=no-user-gesture-required")
	}

	w := webview2.New(debug)
	if w != nil {
		defer w.Destroy()
		title := "RMS POS Smart Client"
		if config.ClientName != "" {
			title = fmt.Sprintf("RMS POS Smart Client - %s", config.ClientName)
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
			window.__pushLocalPoleDisplay = function(price) {
				if (price === undefined || price === null) return;
				var pStr = String(price).trim();
				if (!pStr) pStr = "0.00";
				if (typeof window.updatePoleDisplayPrice === 'function') {
					try { window.updatePoleDisplayPrice(pStr); } catch(_) {}
				}
				for (var port of [18181, 18182]) {
					try {
						fetch('http://127.0.0.1:' + port + '/display?price=' + encodeURIComponent(pStr), {
							mode: 'no-cors',
							cache: 'no-store'
						}).catch(function() {});
					} catch(_) {}
				}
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
		w.Run()
		os.Exit(0)
	}

	// External browser fallback
	cmd := newHiddenCmd("cmd", "/c", "start", "chrome", "--app="+launchURL, "--start-fullscreen", "--autoplay-policy=no-user-gesture-required")
	if err := cmd.Run(); err != nil {
		_ = newHiddenCmd("cmd", "/c", "start", "msedge", "--app="+launchURL, "--start-fullscreen", "--autoplay-policy=no-user-gesture-required").Run()
	}

	select {}
}
