package main

import (
	"fmt"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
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

type monitorBounds struct {
	X, Y, W, H int
	Primary    bool
}

// enumMonitors returns every attached display via EnumDisplayMonitors.
func enumMonitors() []monitorBounds {
	user32 := syscall.NewLazyDLL("user32.dll")
	enumDisplayMonitors := user32.NewProc("EnumDisplayMonitors")
	getMonitorInfo := user32.NewProc("GetMonitorInfoW")

	var monitors []monitorBounds
	cb := syscall.NewCallback(func(hMonitor, hdc, lprc, lparam uintptr) uintptr {
		var mi winMonitorInfo
		mi.CbSize = uint32(unsafe.Sizeof(mi))
		if r, _, _ := getMonitorInfo.Call(hMonitor, uintptr(unsafe.Pointer(&mi))); r != 0 {
			monitors = append(monitors, monitorBounds{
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

// findSecondaryMonitor returns the first non-primary monitor (X != 0 / index 1).
func findSecondaryMonitor() (monitorBounds, bool) {
	for _, m := range enumMonitors() {
		if !m.Primary {
			return m, true
		}
	}
	return monitorBounds{}, false
}

// ─── Browser discovery ──────────────────────────────────────────────────────

func findCFDBrowser() (string, error) {
	var candidates []string
	for _, env := range []string{"ProgramFiles", "ProgramFiles(x86)", "LocalAppData"} {
		base := os.Getenv(env)
		if base == "" {
			continue
		}
		candidates = append(candidates,
			filepath.Join(base, "Google", "Chrome", "Application", "chrome.exe"),
			filepath.Join(base, "Microsoft", "Edge", "Application", "msedge.exe"),
		)
	}
	for _, name := range []string{"chrome.exe", "msedge.exe"} {
		if p, err := exec.LookPath(name); err == nil {
			candidates = append([]string{p}, candidates...)
		}
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c, nil
		}
	}
	return "", fmt.Errorf("neither Chrome nor Edge was found")
}

// ─── CFD launcher ───────────────────────────────────────────────────────────

var (
	cfdMu  sync.Mutex
	cfdPID int
)

// launchCFDOnSecondaryMonitor opens the graphical customer display (/#/cfd) in a
// borderless kiosk window directly on the secondary monitor.
//
// A dedicated, freshly created --user-data-dir is used on every launch so that
// Chromium starts a brand-new browser process that honours --window-position and
// --kiosk even if another Chrome/Edge instance is already running (otherwise the
// request is forwarded to the existing instance, which ignores those flags and
// opens the window on the cashier's primary screen).
func launchCFDOnSecondaryMonitor(port string, workspace string, terminalID string) (string, error) {
	if workspace != "BAR_GRILL" {
		workspace = "RESTAURANT"
	}
	cfdMu.Lock()
	defer cfdMu.Unlock()

	browser, err := findCFDBrowser()
	if err != nil {
		return "", err
	}

	// Close a previously launched CFD window so relaunching always repositions it.
	profileDir := filepath.Join(os.TempDir(), "rms-cfd-profile")
	if cfdPID != 0 {
		kill := exec.Command("taskkill", "/F", "/T", "/PID", strconv.Itoa(cfdPID))
		kill.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		_ = kill.Run()
		cfdPID = 0
	}
	_ = os.RemoveAll(profileDir)
	if err := os.MkdirAll(profileDir, 0o755); err != nil {
		return "", fmt.Errorf("cannot create CFD profile dir: %w", err)
	}

	// terminalID pairs this display with the POS that launched it: the CFD ignores
	// every broadcast not carrying this value, so a colleague's cart on another
	// device cannot overwrite this screen.
	cfdURL := fmt.Sprintf("http://localhost:%s/?fresh=1&workspace=%s&terminalId=%s#/cfd", port, workspace, url.QueryEscape(terminalID))

	args := []string{
		"--user-data-dir=" + profileDir,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-session-crashed-bubble",
		"--new-window",
	}

	sec, hasSecondary := findSecondaryMonitor()
	if hasSecondary {
		// Land safely inside the secondary monitor, then let kiosk fullscreen it.
		args = append(args,
			fmt.Sprintf("--window-position=%d,%d", sec.X, sec.Y),
			fmt.Sprintf("--window-size=%d,%d", sec.W, sec.H),
			"--kiosk",
		)
		log.Printf("[CFD] Secondary monitor detected at (%d,%d) %dx%d", sec.X, sec.Y, sec.W, sec.H)
	} else {
		// Single-monitor setup: never take over the cashier screen with a kiosk window.
		log.Printf("[CFD] No secondary monitor detected — opening CFD as a normal window on the primary display")
	}
	args = append(args, "--app="+cfdURL)

	cmd := exec.Command(browser, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: false}
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("failed to start %s: %w", filepath.Base(browser), err)
	}
	cfdPID = cmd.Process.Pid
	go func() { _ = cmd.Wait() }()

	log.Printf("[CFD] Launched %s (pid %d): %s", filepath.Base(browser), cfdPID, cfdURL)
	return cfdURL, nil
}
