//go:build windows

package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const supportLogTailBytes int64 = 2 << 20

type supportContext struct {
	backend    *BackendConnection
	telemetry  *telemetryStore
	config     ClientConfig
	configPath string
	logDir     string
	uiCacheDir string
	access     *localAccess
}

type supportMetadata struct {
	GeneratedAt       string    `json:"generated_at"`
	Version           string    `json:"version"`
	Commit            string    `json:"commit"`
	BuildTime         string    `json:"build_time"`
	GoVersion         string    `json:"go_version"`
	OS                string    `json:"os"`
	Arch              string    `json:"arch"`
	Hostname          string    `json:"hostname,omitempty"`
	WebView2Version   string    `json:"webview2_version,omitempty"`
	WebView2Reliable  bool      `json:"webview2_check_reliable"`
	Debug             bool      `json:"debug"`
	ClientID          string    `json:"client_id,omitempty"`
	ClientName        string    `json:"client_name,omitempty"`
	LocalPort         int       `json:"local_port"`
	LogTailBytes      int64     `json:"log_tail_bytes"`
	LogFiles          []string  `json:"log_files,omitempty"`
	PrintSpoolDepth   int       `json:"print_spool_depth"`
	RedactionNotice   string    `json:"redaction_notice"`
	DatabaseIncluded  bool      `json:"database_included"`
	ConfigurationFile string    `json:"configuration_file,omitempty"`
	Build             buildInfo `json:"build"`
}

type supportInterface struct {
	Name       string   `json:"name"`
	Flags      []string `json:"flags,omitempty"`
	Addresses  []string `json:"addresses,omitempty"`
	HardwareID string   `json:"hardware_id,omitempty"`
}

type supportNetwork struct {
	Hostname      string             `json:"hostname,omitempty"`
	LocalPort     int                `json:"local_port"`
	ActiveMode    string             `json:"active_mode,omitempty"`
	ActiveURL     string             `json:"active_url,omitempty"`
	LANURL        string             `json:"lan_url,omitempty"`
	PeerURL       string             `json:"peer_url,omitempty"`
	TunnelURL     string             `json:"tunnel_url,omitempty"` // legacy alias
	CloudflareURL string             `json:"cloudflare_url,omitempty"`
	LastChecked   string             `json:"last_checked,omitempty"`
	LastError     string             `json:"last_error,omitempty"`
	Interfaces    []supportInterface `json:"interfaces,omitempty"`
	WebView2      string             `json:"webview2_version,omitempty"`
	LocalServer   string             `json:"local_server,omitempty"`
	LocalAuthNote string             `json:"local_auth_note,omitempty"`
}

func (s *supportContext) build() ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	cfg := s.currentConfig()
	logNames, err := addLogEntries(zw, s.logDir)
	if err != nil {
		_ = zw.Close()
		return nil, err
	}
	meta := s.metadata(cfg)
	meta.LogFiles = logNames
	if err := addJSONZipEntry(zw, "metadata.json", meta); err != nil {
		_ = zw.Close()
		return nil, err
	}

	redactedConfig := map[string]interface{}{
		"lan_url":        redactURLString(cfg.LanURL),
		"peer_url":       redactURLString(cfg.PeerURL),
		"tunnel_url":     redactURLString(cfg.TunnelURL),
		"cloudflare_url": redactURLString(cfg.TunnelURL),
		"client_id":      cfg.ClientID,
		"client_name":    cfg.ClientName,
		"ui_version":     cfg.UIVersion,
		"note":           "Secrets and local authentication tokens are removed.",
	}
	if err := addJSONZipEntry(zw, "config-redacted.json", redactedConfig); err != nil {
		_ = zw.Close()
		return nil, err
	}

	network := s.networkSnapshot(cfg)
	if err := addJSONZipEntry(zw, "network.json", network); err != nil {
		_ = zw.Close()
		return nil, err
	}

	telemetry, ok := s.telemetry.snapshot()
	telemetryEntry := map[string]interface{}{
		"available": ok,
		"data":      telemetry,
	}
	if !ok {
		telemetryEntry["note"] = "The UI has not reported telemetry yet."
	}
	if err := addJSONZipEntry(zw, "telemetry.json", telemetryEntry); err != nil {
		_ = zw.Close()
		return nil, err
	}

	if err := addUIInventory(zw, s.uiCacheDir); err != nil {
		_ = zw.Close()
		return nil, err
	}

	if err := addTextZipEntry(zw, "README.txt", supportReadme(meta)); err != nil {
		_ = zw.Close()
		return nil, err
	}

	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (s *supportContext) currentConfig() ClientConfig {
	if s == nil {
		return ClientConfig{}
	}
	if s.backend != nil {
		s.backend.mu.RLock()
		defer s.backend.mu.RUnlock()
		return s.backend.config
	}
	return s.config
}

func (s *supportContext) metadata(cfg ClientConfig) supportMetadata {
	hostname, _ := os.Hostname()
	build := currentBuildInfo()
	meta := supportMetadata{
		GeneratedAt:       time.Now().UTC().Format(time.RFC3339),
		Version:           build.Version,
		Commit:            build.Commit,
		BuildTime:         build.BuildTime,
		GoVersion:         build.GoVersion,
		OS:                build.OS,
		Arch:              build.Arch,
		Hostname:          hostname,
		WebView2Version:   webView2RuntimeVersion,
		WebView2Reliable:  webView2RuntimeCheckReliable,
		Debug:             appDebug,
		ClientID:          cfg.ClientID,
		ClientName:        cfg.ClientName,
		LocalPort:         s.localPort(),
		LogTailBytes:      supportLogTailBytes,
		PrintSpoolDepth:   newPrintSpool(filepath.Join(s.logDir, "print-spool")).Depth(),
		RedactionNotice:   "Tokens, passwords, JWTs, and client-loopback credentials are redacted.",
		DatabaseIncluded:  false,
		ConfigurationFile: filepath.Base(s.configPath),
		Build:             build,
	}
	return meta
}

func (s *supportContext) localPort() int {
	if s == nil || s.access == nil {
		return 0
	}
	return s.access.Port()
}

func (s *supportContext) networkSnapshot(cfg ClientConfig) supportNetwork {
	snapshot := supportNetwork{
		LocalPort:     s.localPort(),
		LANURL:        redactURLString(cfg.LanURL),
		PeerURL:       redactURLString(cfg.PeerURL),
		TunnelURL:     redactURLString(cfg.TunnelURL),
		CloudflareURL: redactURLString(cfg.TunnelURL),
		WebView2:      webView2RuntimeVersion,
		LocalServer:   formatPort(s.localPort()),
		LocalAuthNote: "Loopback APIs require the per-launch HttpOnly session token.",
	}
	snapshot.Hostname, _ = os.Hostname()

	if s.backend != nil {
		s.backend.mu.RLock()
		snapshot.ActiveMode = s.backend.mode
		snapshot.ActiveURL = redactURLString(s.backend.activeRaw)
		snapshot.LastError = redactString(s.backend.lastError)
		if !s.backend.lastChecked.IsZero() {
			snapshot.LastChecked = s.backend.lastChecked.UTC().Format(time.RFC3339)
		}
		s.backend.mu.RUnlock()
	}

	ifaces, err := net.Interfaces()
	if err == nil {
		for _, iface := range ifaces {
			entry := supportInterface{
				Name:       iface.Name,
				HardwareID: iface.HardwareAddr.String(),
			}
			entry.Flags = interfaceFlags(iface.Flags)
			addrs, addrErr := iface.Addrs()
			if addrErr == nil {
				for _, addr := range addrs {
					entry.Addresses = append(entry.Addresses, addr.String())
				}
			}
			snapshot.Interfaces = append(snapshot.Interfaces, entry)
		}
	}
	return snapshot
}

func interfaceFlags(flags net.Flags) []string {
	var out []string
	for _, flag := range []struct {
		bit  net.Flags
		name string
	}{
		{net.FlagUp, "up"},
		{net.FlagBroadcast, "broadcast"},
		{net.FlagLoopback, "loopback"},
		{net.FlagPointToPoint, "point_to_point"},
		{net.FlagMulticast, "multicast"},
		{net.FlagRunning, "running"},
	} {
		if flags&flag.bit != 0 {
			out = append(out, flag.name)
		}
	}
	return out
}

func addJSONZipEntry(zw *zip.Writer, name string, value interface{}) error {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return addTextZipEntry(zw, name, string(data))
}

func addTextZipEntry(zw *zip.Writer, name, value string) error {
	header := &zip.FileHeader{Name: name, Method: zip.Deflate}
	header.SetModTime(time.Now().UTC())
	writer, err := zw.CreateHeader(header)
	if err != nil {
		return err
	}
	_, err = io.WriteString(writer, value)
	return err
}

func addLogEntries(zw *zip.Writer, logDir string) ([]string, error) {
	if strings.TrimSpace(logDir) == "" {
		return nil, nil
	}
	entries, err := os.ReadDir(logDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}

	var names []string
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		if strings.HasPrefix(entry.Name(), "rms_client.log") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)

	for _, name := range names {
		path := filepath.Join(logDir, name)
		data, readErr := readFileTail(path, supportLogTailBytes)
		if readErr != nil {
			continue
		}
		if err := addTextZipEntry(zw, "logs/"+name, redactString(string(data))); err != nil {
			return names, err
		}
	}
	return names, nil
}

func addUIInventory(zw *zip.Writer, uiCacheDir string) error {
	if strings.TrimSpace(uiCacheDir) == "" {
		return nil
	}
	type uiFile struct {
		Path string `json:"path"`
		Size int64  `json:"size"`
	}
	var files []uiFile
	root := filepath.Clean(uiCacheDir)
	_ = filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() || len(files) >= 2000 {
			return nil
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			return nil
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil {
			return nil
		}
		files = append(files, uiFile{Path: filepath.ToSlash(rel), Size: info.Size()})
		return nil
	})
	return addJSONZipEntry(zw, "ui-cache-manifest.json", map[string]interface{}{
		"directory": root,
		"count":     len(files),
		"files":     files,
	})
}

func readFileTail(path string, maxBytes int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if info.Size() > maxBytes && maxBytes > 0 {
		if _, err := f.Seek(info.Size()-maxBytes, io.SeekStart); err != nil {
			return nil, err
		}
	}
	return io.ReadAll(f)
}

func supportReadme(meta supportMetadata) string {
	return fmt.Sprintf(`RMS Client support bundle
=========================

Generated: %s UTC
Client:    %s (%s)
Build:     %s
Commit:    %s
WebView2:  %s

This archive contains:
  - metadata.json           Version, build, host, and redaction notes
  - config-redacted.json    LAN/tunnel configuration with credentials removed
  - network.json            Active mode, loopback port, and interface inventory
  - telemetry.json          Last browser-reported offline/transaction queue depth
  - logs/                   Recent client logs (tail of each rotated file)
  - ui-cache-manifest.json  Files currently cached for the embedded UI
  - README.txt              This file

No SQLite database is included. No local loopback token is included.
Tokens, passwords, JWTs, and sensitive query parameters are redacted.

Send the whole archive to RMS support. Do not add database files or .env files
unless support specifically asks for them.
`, meta.GeneratedAt, meta.ClientName, meta.ClientID, meta.Version, meta.Commit, meta.WebView2Version)
}

func supportBundleFilename() string {
	return "rms-client-support-" + time.Now().UTC().Format("20060102-150405") + ".zip"
}
