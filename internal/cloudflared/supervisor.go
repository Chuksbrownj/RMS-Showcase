package cloudflared

import (
	"bufio"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sync"
	"syscall"
	"time"
)

var (
	tunnelURLRegex = regexp.MustCompile(`(https://[a-zA-Z0-9-]+\.trycloudflare\.com)`)

	runtimeMu  sync.RWMutex
	runtimeURL string
)

// CurrentURL returns the live Quick Tunnel URL discovered by the supervisor.
// Settings and the LAN discovery beacon use this so they never serve a stale URL
// left behind by a previous process.
func CurrentURL() string {
	runtimeMu.RLock()
	defer runtimeMu.RUnlock()
	return runtimeURL
}

func setRuntimeURL(url string) {
	runtimeMu.Lock()
	runtimeURL = url
	runtimeMu.Unlock()
}

type Supervisor struct {
	backendPort int
	mu          sync.RWMutex
	currentURL  string
	cmd         *exec.Cmd
	stopCh      chan struct{}
	stopped     chan struct{}
}

func NewSupervisor(backendPort int) *Supervisor {
	return &Supervisor{
		backendPort: backendPort,
		stopCh:      make(chan struct{}),
		stopped:     make(chan struct{}),
	}
}

func (s *Supervisor) Start() {
	go s.runLoop()
}

func (s *Supervisor) Stop() {
	close(s.stopCh)
	s.mu.RLock()
	cmd := s.cmd
	s.mu.RUnlock()
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	<-s.stopped
}

func (s *Supervisor) GetURL() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.currentURL
}

func (s *Supervisor) runLoop() {
	defer close(s.stopped)

	backoff := 2 * time.Second
	maxBackoff := 30 * time.Second

	exePath := getCloudflaredPath()
	if exePath == "" {
		log.Printf("[CLOUDFLARED] binary not found, Quick Tunnel disabled")
		return
	}

	for {
		select {
		case <-s.stopCh:
			return
		default:
		}

		s.mu.Lock()
		s.currentURL = ""
		s.mu.Unlock()
		setRuntimeURL("")

		args := []string{
			"tunnel",
			"--url",
			fmt.Sprintf("http://localhost:%d", s.backendPort),
		}

		cmd := exec.Command(exePath, args...)
		// CREATE_NO_WINDOW as well as HideWindow: the tunnel is a console-subsystem
		// binary and would otherwise get its own console window on screen.
		cmd.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: 0x08000000, // CREATE_NO_WINDOW
		}

		stderr, err := cmd.StderrPipe()
		if err != nil {
			log.Printf("[CLOUDFLARED] failed to get stderr pipe: %v", err)
			time.Sleep(backoff)
			continue
		}

		s.mu.Lock()
		s.cmd = cmd
		s.mu.Unlock()

		if err := cmd.Start(); err != nil {
			log.Printf("[CLOUDFLARED] start failed: %v", err)
			time.Sleep(backoff)
			continue
		}

		log.Printf("[CLOUDFLARED] started (pid=%d) to tunnel port %d", cmd.Process.Pid, s.backendPort)

		go func() {
			scanner := bufio.NewScanner(stderr)
			for scanner.Scan() {
				line := scanner.Text()
				if matches := tunnelURLRegex.FindStringSubmatch(line); len(matches) > 1 {
					s.mu.Lock()
					s.currentURL = matches[1]
					s.mu.Unlock()
					setRuntimeURL(matches[1])
					log.Printf("[CLOUDFLARED] Quick Tunnel active at: %s", matches[1])
				}
			}
		}()

		err = cmd.Wait()

		wasActive := s.GetURL() != ""
		s.mu.Lock()
		s.cmd = nil
		s.currentURL = ""
		s.mu.Unlock()
		setRuntimeURL("")
		if wasActive {
			// It had established a working tunnel before exiting, so this is a
			// fresh outage rather than a repeated start failure. Retry fast.
			backoff = 2 * time.Second
		}

		select {
		case <-s.stopCh:
			return
		default:
		}

		log.Printf("[CLOUDFLARED] process exited: %v — restarting in %v", err, backoff)
		time.Sleep(backoff)

		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

func getCloudflaredPath() string {
	candidates := []string{}
	if env := os.Getenv("CLOUDFLARED_EXE"); env != "" {
		candidates = append(candidates, env)
	}
	candidates = append(candidates, "cloudflared.exe", "cloudflared")

	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		candidates = append(candidates, filepath.Join(dir, "cloudflared.exe"))
		candidates = append(candidates, filepath.Join(dir, "..", "cloudflared.exe"))
	}
	if wd, err := os.Getwd(); err == nil {
		candidates = append(candidates, filepath.Join(wd, "cloudflared.exe"))
	}

	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && !info.IsDir() {
			return c
		}
	}
	return ""
}
