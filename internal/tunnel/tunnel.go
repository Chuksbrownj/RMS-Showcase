package tunnel

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	defaultControlPort = 7000
	// defaultHTTPPort stays clear of the backend default (8080) and the legacy
	// serve.js LAN proxy (8082).
	defaultHTTPPort = 8083
	// defaultToken is the fixed join token. It is short so staff can type it on
	// tablets, and stable so the access link never changes across restarts.
	// UJ_TUNNEL_TOKEN overrides it when explicitly set.
	defaultToken = "demo-token"
	maxBackoff   = 30 * time.Second
	stableUptime = 60 * time.Second
)

// exeName is the peer-tunnel binary name on the current platform.
var exeName = func() string {
	if runtime.GOOS == "windows" {
		return "uj-peer-tunneling.exe"
	}
	return "uj-peer-tunneling"
}()

// Config describes how the uj-peer-tunneling server should be launched.
type Config struct {
	Enabled        bool
	ExePath        string
	Secret         string
	Token          string
	ControlPort    int
	HttpPort       int
	BackendPort    int
	AllowedDevices []string
}

// ConfigFromEnv builds a Config from the environment. backendPort is the port
// the Go RMS backend itself listens on; the tunnel forwards client requests to
// it. If the tunnel HTTP proxy would collide with the backend port it is moved
// aside automatically.
func ConfigFromEnv(backendPort int) Config {
	cfg := Config{
		Enabled:        getEnvBool("UJ_TUNNEL_ENABLED", true),
		Secret:         getEnv("UJ_TUNNEL_SECRET", ""),
		Token:          getEnv("UJ_TUNNEL_TOKEN", defaultToken),
		ControlPort:    getEnvInt("UJ_TUNNEL_CONTROL_PORT", defaultControlPort),
		HttpPort:       getEnvInt("UJ_TUNNEL_HTTP_PORT", defaultHTTPPort),
		BackendPort:    backendPort,
		AllowedDevices: splitList(getEnv("UJ_TUNNEL_ALLOWED_DEVICES", "tablet1,tablet2")),
	}

	if exe := getEnv("UJ_TUNNEL_EXE", ""); exe != "" {
		cfg.ExePath = exe
	} else if p, err := locateBinary(); err == nil {
		cfg.ExePath = p
	}

	if cfg.ExePath == "" {
		cfg.Enabled = false
	}

	if cfg.HttpPort <= 0 {
		cfg.HttpPort = defaultHTTPPort
	}
	if cfg.HttpPort == backendPort {
		cfg.HttpPort = backendPort + 2
	}
	if cfg.Secret == "" {
		// Prefer the stable HMAC secret so tablets keep their credentials
		// across restarts; only fall back to a generated secret when unset.
		cfg.Secret = getEnv("HMAC_SECRET", randomToken())
	}
	return cfg
}

// Status is a snapshot of the tunnel supervisor for the API/UI.
type Status struct {
	Enabled        bool   `json:"enabled"`
	Running        bool   `json:"running"`
	PID            int    `json:"pid"`
	UptimeSeconds  int64  `json:"uptime_seconds"`
	RestartCount   int64  `json:"restart_count"`
	LastExitCode   int    `json:"last_exit_code"`
	LastError      string `json:"last_error,omitempty"`
	ExePath        string `json:"exe_path"`
	BackendPort    int    `json:"backend_port"`
	ControlPort    int    `json:"control_port"`
	HttpPort       int    `json:"http_port"`
	AccessURL      string `json:"access_url"`
	Token          string `json:"token"`
	PrivateTunnel  string `json:"private_tunnel"`
	LocalAccess    string `json:"local_access"`
	DisabledReason string `json:"disabled_reason,omitempty"`
}

// Supervisor owns the uj-peer-tunneling child process: it starts it, keeps it
// alive with a watch-dog restart loop, and exposes status. Its lifetime is
// intended to mirror the RMS server itself.
type Supervisor struct {
	cfg Config

	mu           sync.RWMutex
	running      bool
	pid          int
	startedAt    time.Time
	restartCount int64
	lastErr      string
	lastExitCode int
	cmd          *exec.Cmd

	stopCh  chan struct{}
	stopped chan struct{}
	wg      sync.WaitGroup

	parent *log.Logger
	winJob *winJob
}

func New(cfg Config) *Supervisor {
	return &Supervisor{
		cfg:     cfg,
		stopCh:  make(chan struct{}),
		stopped: make(chan struct{}),
	}
}

// Start launches the watchdog goroutine. It never blocks and is safe to call
// exactly once. If the binary could not be located the supervisor stays in a
// disabled state (reported via Status).
func (s *Supervisor) Start(parent *log.Logger) {
	s.parent = parent
	if !s.cfg.Enabled {
		s.mu.Lock()
		s.lastErr = fmt.Sprintf("binary not found: %s", exeName)
		s.mu.Unlock()
		if parent != nil {
			parent.Printf("[TUNNEL] disabled — %s not found (set UJ_TUNNEL_EXE)", exeName)
		}
		close(s.stopped)
		return
	}
	if parent == nil {
		parent = log.Default()
		s.parent = parent
	}
	s.winJob = newWinJob(parent)
	s.wg.Add(1)
	go s.runLoop(parent)
}

// Stop kills the child process (if any) and stops the watch-dog loop. Safe to
// call more than once; blocks until the loop has fully exited.
func (s *Supervisor) Stop() {
	select {
	case <-s.stopped:
		return
	default:
	}
	close(s.stopCh)

	s.mu.RLock()
	cmd := s.cmd
	s.mu.RUnlock()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	s.wg.Wait()

	// Closing the job handle terminates any surviving attached child, closing
	// the orphan race on hard kills.
	if s.winJob != nil {
		s.winJob.close()
		s.winJob = nil
	}
}

// Restart force-kills the child; the watch-dog restarts it immediately.
func (s *Supervisor) Restart() {
	s.mu.RLock()
	cmd := s.cmd
	s.mu.RUnlock()
	if cmd != nil && cmd.Process != nil && s.runningState() {
		_ = cmd.Process.Kill()
	}
}

func (s *Supervisor) runningState() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.running
}

func (s *Supervisor) runLoop(parent *log.Logger) {
	defer s.wg.Done()
	defer close(s.stopped)

	backoff := time.Second
	for {
		select {
		case <-s.stopCh:
			return
		default:
		}

		info, err := s.spawn(parent)
		if err != nil {
			s.setLastErr(err.Error())
			parent.Printf("[TUNNEL] start failed: %v", err)
			if !s.stopAwareDelay(&backoff) {
				return
			}
			continue
		}

		exitErr := info.cmd.Wait()
		code := 0
		if info.cmd.ProcessState != nil {
			code = info.cmd.ProcessState.ExitCode()
		}

		s.mu.Lock()
		s.running = false
		s.pid = 0
		s.lastExitCode = code
		if exitErr != nil {
			s.lastErr = exitErr.Error()
		}
		stable := time.Since(s.startedAt) > stableUptime
		s.mu.Unlock()

		select {
		case <-s.stopCh:
			return
		default:
		}

		s.mu.Lock()
		s.restartCount++
		s.mu.Unlock()

		if stable {
			backoff = time.Second
		}
		parent.Printf("[TUNNEL] process exited (code=%d): %v — restarting in %s", code, exitErr, backoff)
		if !s.stopAwareDelay(&backoff) {
			return
		}
	}
}

// spawn launches the binary and records process state.
func (s *Supervisor) spawn(parent *log.Logger) (*procInfo, error) {
	args := []string{
		"server",
		"--control-port", strconv.Itoa(s.cfg.ControlPort),
		"--backend-port", strconv.Itoa(s.cfg.BackendPort),
		"--allowed-devices", strings.Join(s.cfg.AllowedDevices, ","),
		"--http-port", strconv.Itoa(s.cfg.HttpPort),
		"--http-token", s.cfg.Token,
	}
	cmd := exec.Command(s.cfg.ExePath, args...)
	cmd.Env = append(os.Environ(), "UJ_TUNNEL_SECRET="+s.cfg.Secret)
	// CREATE_NO_WINDOW as well as HideWindow: the peer tunnel is a
	// console-subsystem binary and would otherwise get its own console window.
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}

	w := &prefixedWriter{parent: parent, prefix: "[TUNNEL] "}
	cmd.Stdout = w
	cmd.Stderr = w

	if err := cmd.Start(); err != nil {
		return nil, err
	}

	// Tie the child to server.exe's lifetime on Windows: if server.exe dies
	// abruptly, Windows kills the tunnel too (no orphaned port hogs).
	if cmd.Process != nil {
		if err := s.winJob.assign(cmd.Process.Pid); err != nil && s.parent != nil {
			s.parent.Printf("[TUNNEL] job assign failed (%v) — continuing without orphan protection", err)
		}
	}

	s.mu.Lock()
	s.cmd = cmd
	s.pid = cmd.Process.Pid
	s.running = true
	s.startedAt = time.Now()
	s.lastErr = ""
	s.mu.Unlock()

	parent.Printf("[TUNNEL] started %s pid=%d (control :%d, http-proxy :%d -> :%d)",
		filepath.Base(s.cfg.ExePath), cmd.Process.Pid, s.cfg.ControlPort, s.cfg.HttpPort, s.cfg.BackendPort)
	return &procInfo{cmd: cmd}, nil
}

type procInfo struct {
	cmd *exec.Cmd
}

// stopAwareDelay sleeps with exponential backoff, but interrupts if Stop() is
// requested. Returns false when the supervisor is shutting down.
func (s *Supervisor) stopAwareDelay(backoff *time.Duration) bool {
	d := *backoff
	*backoff *= 2
	if *backoff > maxBackoff {
		*backoff = maxBackoff
	}
	select {
	case <-s.stopCh:
		return false
	case <-time.After(d):
		return true
	}
}

func (s *Supervisor) setLastErr(err string) {
	s.mu.Lock()
	s.lastErr = err
	s.mu.Unlock()
}

// Status returns a live snapshot.
func (s *Supervisor) Status() Status {
	s.mu.RLock()
	defer s.mu.RUnlock()

	st := Status{
		Enabled:        s.cfg.Enabled,
		Running:        s.running,
		PID:            s.pid,
		RestartCount:   s.restartCount,
		LastExitCode:   s.lastExitCode,
		LastError:      s.lastErr,
		ExePath:        s.cfg.ExePath,
		BackendPort:    s.cfg.BackendPort,
		ControlPort:    s.cfg.ControlPort,
		HttpPort:       s.cfg.HttpPort,
		DisabledReason: "",
	}
	if s.running && !s.startedAt.IsZero() {
		st.UptimeSeconds = int64(time.Since(s.startedAt).Seconds())
	}
	if !s.cfg.Enabled {
		st.DisabledReason = "binary not found — set UJ_TUNNEL_EXE"
		return st
	}

	ip := localIPAddress()
	st.Token = s.cfg.Token
	st.AccessURL = fmt.Sprintf("http://%s:%d/?token=%s", ip, s.cfg.HttpPort, s.cfg.Token)
	st.PrivateTunnel = fmt.Sprintf("%s:%d (devices: %s)", ip, s.cfg.ControlPort, strings.Join(s.cfg.AllowedDevices, ", "))
	st.LocalAccess = fmt.Sprintf("http://%s:%d", ip, s.cfg.BackendPort)
	return st
}

type prefixedWriter struct {
	parent *log.Logger
	prefix string
}

func (w *prefixedWriter) Write(p []byte) (int, error) {
	for _, line := range strings.Split(strings.TrimRight(string(p), "\r\n"), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		w.parent.Printf("%s%s", w.prefix, line)
	}
	return len(p), nil
}

func locateBinary() (string, error) {
	candidates := []string{}
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), exeName))
	}
	if wd, err := os.Getwd(); err == nil {
		candidates = append(candidates, filepath.Join(wd, exeName))
	}
	if exe, err := os.Executable(); err == nil {
		root := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(root, "uj-peer-tunneling", "target", "release", exeName),
			filepath.Join(root, "..", "uj-peer-tunneling", "target", "release", exeName),
		)
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c, nil
		}
	}
	return "", fmt.Errorf("tunnel binary %s not found", exeName)
}

func localIPAddress() string {
	conn, err := net.Dial("udp", "1.1.1.1:53")
	if err == nil {
		defer conn.Close()
		if addr, ok := conn.LocalAddr().(*net.UDPAddr); ok && addr.IP != nil {
			return addr.IP.String()
		}
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return "127.0.0.1"
	}
	for _, a := range addrs {
		if ipnet, ok := a.(*net.IPNet); ok && !ipnet.IP.IsLoopback() && ipnet.IP.To4() != nil {
			return ipnet.IP.String()
		}
	}
	return "127.0.0.1"
}

func randomToken() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("rnd-%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}

func splitList(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if v := strings.TrimSpace(p); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func getEnv(key, fallback string) string {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		return v
	}
	return fallback
}

func getEnvBool(key string, fallback bool) bool {
	v, ok := os.LookupEnv(key)
	if !ok || v == "" {
		return fallback
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		return fallback
	}
	return b
}

func getEnvInt(key string, fallback int) int {
	v, ok := os.LookupEnv(key)
	if !ok || v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return fallback
	}
	return n
}
