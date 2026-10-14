package cfd

import (
	"fmt"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
	"unsafe"
)

// ─── Win32 monitor enumeration ──────────────────────────────────────────────

type winRect struct {
	Left, Top, Right, Bottom int32
}

type winMonitorInfo struct {
	CbSize    uint32
	RcMonitor winRect
	RcWork    winRect
	DwFlags   uint32
}

const monitorInfoFPrimary = 0x00000001

type MonitorBounds struct {
	X, Y, W, H int
	Primary    bool
}

// EnumMonitors returns every attached display via EnumDisplayMonitors.
func EnumMonitors() []MonitorBounds {
	user32 := syscall.NewLazyDLL("user32.dll")
	enumDisplayMonitors := user32.NewProc("EnumDisplayMonitors")
	getMonitorInfo := user32.NewProc("GetMonitorInfoW")

	var monitors []MonitorBounds
	cb := syscall.NewCallback(func(hMonitor, hdc, lprc, lparam uintptr) uintptr {
		var mi winMonitorInfo
		mi.CbSize = uint32(unsafe.Sizeof(mi))
		if r, _, _ := getMonitorInfo.Call(hMonitor, uintptr(unsafe.Pointer(&mi))); r != 0 {
			monitors = append(monitors, MonitorBounds{
				X:       int(mi.RcMonitor.Left),
				Y:       int(mi.RcMonitor.Top),
				W:       int(mi.RcMonitor.Right - mi.RcMonitor.Left),
				H:       int(mi.RcMonitor.Bottom - mi.RcMonitor.Top),
				Primary: mi.DwFlags&monitorInfoFPrimary != 0,
			})
		}
		return 1 // continue enumeration
	})
	enumDisplayMonitors.Call(0, 0, cb, 0)
	return monitors
}

// FindSecondaryMonitor returns the first non-primary monitor.
func FindSecondaryMonitor() (MonitorBounds, bool) {
	for _, m := range EnumMonitors() {
		if !m.Primary {
			return m, true
		}
	}
	return MonitorBounds{}, false
}

// ─── Browser discovery ──────────────────────────────────────────────────────

func FindCFDBrowser() (string, error) {
	// 1. Prioritize Google Chrome first
	var chromeCandidates []string
	if p, err := exec.LookPath("chrome.exe"); err == nil {
		chromeCandidates = append(chromeCandidates, p)
	}
	for _, env := range []string{"ProgramFiles", "ProgramFiles(x86)", "LocalAppData"} {
		base := os.Getenv(env)
		if base == "" {
			continue
		}
		chromeCandidates = append(chromeCandidates, filepath.Join(base, "Google", "Chrome", "Application", "chrome.exe"))
	}
	chromeCandidates = append(chromeCandidates,
		`C:\Program Files\Google\Chrome\Application\chrome.exe`,
		`C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
	)

	for _, c := range chromeCandidates {
		if _, err := os.Stat(c); err == nil {
			log.Printf("[CFD] Selected Google Chrome for Customer Display: %s", c)
			return c, nil
		}
	}

	// 2. Fallback to Microsoft Edge only if Google Chrome is not installed
	log.Printf("[CFD] Google Chrome not found on system; falling back to Microsoft Edge...")
	var edgeCandidates []string
	if p, err := exec.LookPath("msedge.exe"); err == nil {
		edgeCandidates = append(edgeCandidates, p)
	}
	for _, env := range []string{"ProgramFiles", "ProgramFiles(x86)", "LocalAppData"} {
		base := os.Getenv(env)
		if base == "" {
			continue
		}
		edgeCandidates = append(edgeCandidates, filepath.Join(base, "Microsoft", "Edge", "Application", "msedge.exe"))
	}
	edgeCandidates = append(edgeCandidates,
		`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
		`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
	)

	for _, c := range edgeCandidates {
		if _, err := os.Stat(c); err == nil {
			log.Printf("[CFD] Selected Microsoft Edge for Customer Display: %s", c)
			return c, nil
		}
	}

	return "", fmt.Errorf("neither Google Chrome nor Microsoft Edge was found on system")
}

// ─── CFD Launcher ───────────────────────────────────────────────────────────

var (
	cfdMu  sync.Mutex
	cfdPID int
)

// LaunchBrowserKiosk opens any target CFD URL in a dedicated, borderless Chrome/Edge kiosk
// window directly positioned on the secondary customer monitor.
func LaunchBrowserKiosk(targetURL string) error {
	cfdMu.Lock()
	defer cfdMu.Unlock()

	// Terminate prior CFD browser process tree if running
	if cfdPID > 0 {
		_ = exec.Command("taskkill", "/F", "/T", "/PID", fmt.Sprint(cfdPID)).Run()
		cfdPID = 0
	}

	browser, err := FindCFDBrowser()
	if err != nil {
		return err
	}

	// Use a fixed dedicated profile directory so Chrome reuses the dedicated CFD instance
	profileDir := filepath.Join(os.TempDir(), "rms-cfd-profile")
	if err := os.MkdirAll(profileDir, 0o755); err != nil {
		return fmt.Errorf("cannot create CFD profile dir: %w", err)
	}

	args := []string{
		"--user-data-dir=" + profileDir,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-session-crashed-bubble",
		"--new-window",
	}

	sec, hasSecondary := FindSecondaryMonitor()
	if hasSecondary {
		args = append(args,
			fmt.Sprintf("--window-position=%d,%d", sec.X, sec.Y),
			fmt.Sprintf("--window-size=%d,%d", sec.W, sec.H),
		)
		log.Printf("[CFD] Secondary monitor detected at (%d,%d) %dx%d", sec.X, sec.Y, sec.W, sec.H)
	} else {
		log.Printf("[CFD] No secondary monitor detected — opening CFD on primary display")
	}

	args = append(args, "--kiosk", targetURL)

	cmd := exec.Command(browser, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: false}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to start %s: %w", filepath.Base(browser), err)
	}
	cfdPID = cmd.Process.Pid
	go func() { _ = cmd.Wait() }()

	log.Printf("[CFD] Launched %s (pid %d): %s", filepath.Base(browser), cfdPID, targetURL)
	return nil
}

// LaunchNativeCFD formats the host URL and launches CFD on the secondary monitor.
func LaunchNativeCFD(port string, workspace string, terminalID string) (string, error) {
	if workspace != "BAR_GRILL" {
		workspace = "RESTAURANT"
	}
	cfdURL := fmt.Sprintf("http://localhost:%s/?fresh=1&cfd=1&workspace=%s&terminalId=%s#/cfd", port, workspace, url.QueryEscape(terminalID))
	err := LaunchBrowserKiosk(cfdURL)
	return cfdURL, err
}
