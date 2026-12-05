//go:build windows

package main

import (
	"archive/zip"
	"bytes"
	"embed"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/gofiber/fiber/v2"
	"github.com/jchv/go-webview2"
	"github.com/joho/godotenv"
	"golang.org/x/crypto/bcrypt"

	"github.com/officialmsc/rms/internal/ai"
	"github.com/officialmsc/rms/internal/attendance"
	"github.com/officialmsc/rms/internal/biometrics"
	"github.com/officialmsc/rms/internal/cfd"
	"github.com/officialmsc/rms/internal/cloudflared"
	"github.com/officialmsc/rms/internal/config"
	"github.com/officialmsc/rms/internal/cravey"
	"github.com/officialmsc/rms/internal/dashboard"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/diagnostic"
	"github.com/officialmsc/rms/internal/discovery"
	"github.com/officialmsc/rms/internal/license"
	"github.com/officialmsc/rms/internal/logger"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/orders"
	"github.com/officialmsc/rms/internal/poledisplay"
	"github.com/officialmsc/rms/internal/printer"
	"github.com/officialmsc/rms/internal/security"
	"github.com/officialmsc/rms/internal/server"
	"github.com/officialmsc/rms/internal/transactions"
	"github.com/officialmsc/rms/internal/tunnel"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

var embeddedEnv string

// hideWindowAttr detaches a spawned helper from any console. The app itself
// owns the server console window, so any console-subsystem child
// (whatsapp-agent-desktop.exe, node.exe, cloudflared.exe) would otherwise get a
// fresh console window allocated on screen. HideWindow alone is not enough on
// every Windows build, hence CREATE_NO_WINDOW as well.
func hideWindowAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
}

//go:embed binaries/*
var bundledBinaries embed.FS

// whatsappSidecarArchive is the zipped whatsapp_agent\ folder produced by
// scripts\package_release.ps1. It is deliberately optional: a build made without
// the archive simply keeps using whatever folder is deployed next to the exe.
const whatsappSidecarArchive = "binaries/whatsapp_agent.zip"

// whatsappSidecarReady makes sure a usable whatsapp_agent\ folder exists at
// targetDir, unpacking the embedded archive if it does not.
//
// A sidecar is only considered usable when index.js, the agent executable AND
// node_modules are all present. index.js imports express/ws/pino/baileys at
// runtime, so a folder without node_modules starts and then dies immediately —
// which is how the AI goes silent without any error on the POS.
func whatsappSidecarReady(targetDir string) {
	data, err := bundledBinaries.ReadFile(whatsappSidecarArchive)
	if err != nil {
		// No archive in this build. Nothing to install and nothing to compare
		// against, so the deployed folder is all there is.
		if !sidecarUsable(targetDir) {
			log.Printf("[RMS] WhatsApp AI sidecar incomplete at %s and no embedded archive to repair it (sidecar dir: %q)", targetDir, targetDir)
		}
		return
	}
	installWhatsappSidecar(targetDir, data)
}

// sidecarUsable reports whether a folder can actually run the bridge.
func sidecarUsable(dir string) bool {
	if _, err := os.Stat(filepath.Join(dir, "index.js")); err != nil {
		return false
	}
	if _, err := os.Stat(filepath.Join(dir, "node_modules")); err != nil {
		return false
	}
	return true
}

// installWhatsappSidecar unpacks the shipped bridge, and upgrades a folder that
// was deployed by an older build.
//
// The original version of this returned early the moment index.js and
// node_modules both existed. That made the terminal permanently pinned to
// whatever shipped first: rebuilding RMS-NATIVE with a fixed bridge changed
// nothing on a machine that had been installed weeks earlier, and the only
// symptom was a fix that appeared to be deployed and was not. Comparing the
// shipped index.js against the deployed one is a cheap fingerprint of "is this
// the build I am running?", and answering it wrongly in either direction is
// expensive — false "same" and the fix never lands, false "different" and we
// rewrite several thousand files on every start.
//
// auth_info_* is never written, in either mode. It holds the linked WhatsApp
// account, and re-pairing a number by QR code because someone upgraded is not
// an acceptable price for shipping a bug fix.
func installWhatsappSidecar(targetDir string, data []byte) (unpacked, refreshed int) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		log.Printf("[RMS] Embedded WhatsApp AI archive is unreadable: %v", err)
		return 0, 0
	}

	shippedIndex := archiveFile(zr, "index.js")
	upgrade := false
	if sidecarUsable(targetDir) {
		if onDisk, readErr := os.ReadFile(filepath.Join(targetDir, "index.js")); readErr != nil {
			upgrade = true
		} else if shippedIndex != nil && !bytes.Equal(onDisk, shippedIndex) {
			upgrade = true
		}
	}

	if upgrade {
		log.Printf("[RMS] WhatsApp AI sidecar at %s is from an older build - refreshing it", targetDir)
	} else if !sidecarUsable(targetDir) {
		log.Printf("[RMS] WhatsApp AI sidecar missing/incomplete at %s - unpacking the embedded copy", targetDir)
	}

	if err := os.MkdirAll(targetDir, 0777); err != nil {
		log.Printf("[RMS] Could not create WhatsApp AI sidecar dir %s: %v", targetDir, err)
		return 0, 0
	}

	for _, f := range zr.File {
		// Zip-slip guard: an embedded path must never escape targetDir.
		name := filepath.FromSlash(f.Name)
		if name == "" || strings.Contains(name, "..") || filepath.IsAbs(name) {
			continue
		}
		out := filepath.Join(targetDir, name)

		if f.FileInfo().IsDir() {
			_ = os.MkdirAll(out, 0777)
			continue
		}
		// The linked WhatsApp session lives here and is not ours to replace.
		if strings.HasPrefix(filepath.ToSlash(f.Name), "auth_info_") {
			continue
		}
		// Repair mode fills in only what is missing. Upgrade mode replaces what
		// differs, so a dependency a new release added is actually installed.
		if _, statErr := os.Stat(out); statErr == nil && !upgrade {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(out), 0777); err != nil {
			continue
		}
		buf, readErr := readZipFile(f)
		if readErr != nil {
			continue
		}
		if upgrade {
			if existing, err := os.ReadFile(out); err == nil && bytes.Equal(existing, buf) {
				continue
			}
		}
		if os.WriteFile(out, buf, 0777) == nil {
			if upgrade {
				refreshed++
			} else {
				unpacked++
			}
		}
	}

	if !upgrade {
		log.Printf("[RMS] WhatsApp AI sidecar unpacked to %s (%d files)", targetDir, unpacked)
	} else {
		log.Printf("[RMS] WhatsApp AI sidecar refreshed at %s (%d files updated)", targetDir, refreshed)
	}
	if !sidecarUsable(targetDir) {
		log.Printf("[RMS] WhatsApp AI sidecar still incomplete after unpacking - the AI bot will not reply until the full whatsapp_agent folder is deployed")
	}
	return unpacked, refreshed
}

// archiveFile returns the contents of a named file in the archive, or nil.
func archiveFile(zr *zip.Reader, name string) []byte {
	for _, f := range zr.File {
		if f.Name == name {
			if buf, err := readZipFile(f); err == nil {
				return buf
			}
			return nil
		}
	}
	return nil
}

func readZipFile(f *zip.File) ([]byte, error) {
	rc, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	return io.ReadAll(rc)
}

// purgeWebViewCaches deletes WebView2's on-disk HTTP cache, compiled-code cache
// and Service Worker store for this executable's profile. The UI is embedded in
// the binary, so these caches add no value and a stale entry (e.g. an old
// pos.js importing an export that no longer exists) bricks startup even after a
// rebuild. Local Storage / IndexedDB / cookies are intentionally left alone so
// sessions and drafts survive.
func purgeWebViewCaches() {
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

func launchBrowser(url string, quit chan<- os.Signal, isCFD bool) {
	purgeWebViewCaches()
	// Disable WebView2 debug status bar / DevTools by default unless RMS_DEBUG=true
	debug := strings.EqualFold(os.Getenv("RMS_DEBUG"), "true") || os.Getenv("RMS_DEBUG") == "1"
	w := webview2.NewWithOptions(webview2.WebViewOptions{
		Debug: debug,
		WindowOptions: webview2.WindowOptions{
			Title:  "RMS POS System",
			Width:  1200,
			Height: 800,
			IconId: 1,
		},
	})
	if w == nil {
		log.Printf("[RMS] Warning: webview2.New returned nil. Opening in default browser as fallback.")
		exec.Command("cmd", "/c", "start", url).Start()
		// Keep server running so the fallback browser can connect cleanly!
		return
	}
	defer w.Destroy()
	w.SetTitle("RMS POS System")
	// Start with a reasonable size; will be maximized below via Win32 ShowWindow.
	w.SetSize(1200, 800, webview2.HintNone)

	poleDisplayInitJS := `
		window.__RMS_NATIVE_CONTAINER = true;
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
							cache: 'no-store'
						}).catch(function() {});
					} catch(_) {}
				}
				try {
					fetch('/api/v1/display?price=' + encodeURIComponent(pStr), {
						cache: 'no-store'
					}).catch(function() {});
				} catch(_) {}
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
	`

	if !debug {
		// Only lock down the inspector (F12 / Ctrl+Shift+I/J/K / view-source) if
		// debug is explicitly disabled. Copy, cut, paste, Ctrl+C/V/X and text
		// selection are intentionally NOT blocked anywhere in the app. The
		// right-click menu is kept wherever it offers Copy/Paste (editable
		// fields or selected text).
		w.Init(`
			(function() {
				` + poleDisplayInitJS + `
				function rmsEditable(el) {
					var tag = (el && el.tagName) ? el.tagName.toUpperCase() : '';
					return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!(el && el.isContentEditable);
				}
				document.addEventListener('contextmenu', function(e) {
					var sel = '';
					try { sel = String(window.getSelection()); } catch(_) {}
					if (rmsEditable(e.target) || sel.length > 0) return;
					e.preventDefault();
				}, true);
				document.addEventListener('keydown', function(e) {
					var k = e.key;
					var ctrl = e.ctrlKey || e.metaKey;
					if (k === 'F12' || (ctrl && e.shiftKey && (k === 'I' || k === 'i' || k === 'J' || k === 'j' || k === 'K' || k === 'k'))) {
						e.preventDefault(); e.stopPropagation(); return false;
					}
					if (ctrl && !e.shiftKey && (k === 'u' || k === 'U')) {
						e.preventDefault(); e.stopPropagation(); return false;
					}
				}, true);
			})();
		`)
	} else {
		w.Init(`
			(function() {
				` + poleDisplayInitJS + `
			})();
		`)
	}

	priceChan := poledisplay.StartWorker()
	startLocalDisplayServer(priceChan)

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

	w.Navigate(url)

	user32 := syscall.NewLazyDLL("user32.dll")
	shell32 := syscall.NewLazyDLL("shell32.dll")
	setWindowPos := user32.NewProc("SetWindowPos")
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

			if isCFD {
				setWindowPos.Call(uintptr(hwnd), 0, 1366, 0, 1366, 768, 4)
				showWindow.Call(uintptr(hwnd), 3) // SW_MAXIMIZE
			} else {
				// Normal POS mode: maximise the window on the primary monitor immediately.
				// SW_MAXIMIZE = 3 — fills the screen excluding the taskbar.
				showWindow.Call(uintptr(hwnd), 3) // SW_MAXIMIZE = 3
			}
		}
	})

	// webview2.Run() blocks the calling goroutine until the window is closed.
	w.Run()

	// Once the native window closes, we trigger a clean server shutdown
	quit <- syscall.SIGTERM
}

func enableHighDPIAwareness() {
	user32 := syscall.NewLazyDLL("user32.dll")
	if proc := user32.NewProc("SetProcessDpiAwarenessContext"); proc.Find() == nil {
		if r, _, _ := proc.Call(^uintptr(3)); r != 0 {
			return
		}
	}
	shcore := syscall.NewLazyDLL("shcore.dll")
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
	exePath, _ := os.Executable()
	exeName := strings.ToLower(filepath.Base(exePath))

	// Standalone binary or explicit RMS_HIDE_CONSOLE hides the server console window.
	// RMS-NATIVE keeps the server console visible on screen as requested.
	if strings.Contains(exeName, "standalone") || strings.EqualFold(os.Getenv("RMS_HIDE_CONSOLE"), "true") {
		kernel32 := syscall.NewLazyDLL("kernel32.dll")
		user32 := syscall.NewLazyDLL("user32.dll")
		getConsoleWindow := kernel32.NewProc("GetConsoleWindow")
		showWindow := user32.NewProc("ShowWindow")
		if hwnd, _, _ := getConsoleWindow.Call(); hwnd != 0 {
			showWindow.Call(hwnd, 0) // SW_HIDE = 0
		}
	}

	// WebView2 follows Chromium's autoplay policy, which keeps Web Audio muted
	// until the operator clicks. That would swallow the launch chime and the
	// ready beep on an unattended terminal, so allow audio without a gesture.
	// Must be set before the WebView2 environment is created (webview2.New).
	browserArgs := "--autoplay-policy=no-user-gesture-required --use-fake-ui-for-media-stream --enable-features=UseSkiaRenderer --enable-lcd-text --font-render-hinting=medium --disable-features=msEdgeDevTools"
	if strings.EqualFold(os.Getenv("RMS_DEVTOOLS"), "true") || strings.EqualFold(os.Getenv("RMS_AUTO_DEVTOOLS"), "true") {
		browserArgs = "--autoplay-policy=no-user-gesture-required --use-fake-ui-for-media-stream --enable-features=UseSkiaRenderer --enable-lcd-text --font-render-hinting=medium --auto-open-devtools-for-tabs"
	}
	for _, a := range os.Args[1:] {
		if a == "-devtools" || a == "--devtools" {
			browserArgs = "--autoplay-policy=no-user-gesture-required --use-fake-ui-for-media-stream --enable-features=UseSkiaRenderer --enable-lcd-text --font-render-hinting=medium --auto-open-devtools-for-tabs"
			break
		}
	}
	if existing := os.Getenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"); existing != "" {
		if !strings.Contains(existing, "--use-fake-ui-for-media-stream") {
			existing += " --use-fake-ui-for-media-stream"
		}
		if !strings.Contains(existing, "--autoplay-policy") {
			browserArgs = existing + " " + browserArgs
		} else {
			browserArgs = existing
		}
	}
	os.Setenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", browserArgs)

	cfdMode := false
	cfdWorkspace := "RESTAURANT"
	cfdTerminal := ""
	args := os.Args[1:]
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "-cfd" {
			cfdMode = true
			continue
		}
		// -cfd-ws BAR_GRILL — the workspace whose prices/accounts this display shows.
		if arg == "-cfd-ws" && i+1 < len(args) {
			cfdWorkspace = strings.ToUpper(strings.TrimSpace(args[i+1]))
			i++
			continue
		}
		if strings.HasPrefix(strings.ToLower(arg), "-cfd-ws=") {
			cfdWorkspace = strings.ToUpper(strings.TrimSpace(arg[len("-cfd-ws="):]))
			continue
		}
		// -cfd-terminal <id> — pairs this display with the POS that launched it.
		if arg == "-cfd-terminal" && i+1 < len(args) {
			cfdTerminal = strings.TrimSpace(args[i+1])
			i++
			continue
		}
		if strings.HasPrefix(strings.ToLower(arg), "-cfd-terminal=") {
			cfdTerminal = strings.TrimSpace(arg[len("-cfd-terminal="):])
		}
	}
	if cfdWorkspace != "BAR_GRILL" {
		cfdWorkspace = "RESTAURANT"
	}

	// ── Single-instance guard ────────────────────────────────────────────────
	// Acquire a named Windows mutex so that only one RMS POS window (native or
	// client) can run at a time.  CFD uses its own separate mutex so the POS
	// can launch the customer-facing display without blocking itself.
	{
		mutexName := singleInstanceMutexName
		if cfdMode {
			mutexName = cfdSingleInstanceMutexName
		}
		release, acquired, err := acquireSingleInstance(mutexName)
		if err != nil {
			log.Printf("[RMS] Single-instance check error: %v", err)
		}
		if !acquired {
			if !cfdMode {
				focusExistingWindow()
				showNativeInfoBox("RMS is already running",
					"RMS is already running on this system.\n\nOnly one instance of the application can run at a time.\nPlease switch to the open RMS window.")
			}
			os.Exit(0)
		}
		defer release()
	}

	// Anchor every runtime path to the executable's own directory.
	exePath, _ = os.Executable()
	if resolved, rErr := filepath.Abs(exePath); rErr == nil {
		exePath = resolved
	}
	exeDir := filepath.Dir(exePath)

	// 1. Try loading .env from next to the executable
	_ = godotenv.Load(filepath.Join(exeDir, ".env"))
	// 2. Try loading .env from parent directory (e.g. workspace root when running from bin/)
	_ = godotenv.Load(filepath.Join(exeDir, "..", ".env"))
	// 3. Fallback to current working directory .env
	_ = godotenv.Load(".env")
	// 3. Fallback to embeddedEnv if present
	if envMap, err := godotenv.Unmarshal(embeddedEnv); err == nil {
		for k, v := range envMap {
			if os.Getenv(k) == "" {
				os.Setenv(k, v)
			}
		}
	}

	if cfdMode {
		cfdPort := os.Getenv("PORT")
		if cfdPort == "" {
			cfdPort = "8080"
		}
		_, err := launchCFDOnSecondaryMonitor(cfdPort, cfdWorkspace, cfdTerminal)
		if err != nil {
			log.Printf("[CFD] Failed to launch Chrome/Edge: %v", err)
		}
		return
	}

	tempDir := filepath.Join(os.TempDir(), "rms-binaries")
	os.MkdirAll(tempDir, 0777)

	writeIfChanged := func(dst string, data []byte) {
		if st, err := os.Stat(dst); err == nil && !st.IsDir() && st.Size() == int64(len(data)) {
			return
		}
		_ = os.WriteFile(dst, data, 0777)
	}

	if data, err := bundledBinaries.ReadFile("binaries/uj-peer-tunneling.exe"); err == nil {
		ujPath := filepath.Join(tempDir, "uj-peer-tunneling.exe")
		writeIfChanged(ujPath, data)
		os.Setenv("UJ_TUNNEL_EXE", ujPath)
	}

	if data, err := bundledBinaries.ReadFile("binaries/cloudflared.exe"); err == nil {
		cfPath := filepath.Join(tempDir, "cloudflared.exe")
		writeIfChanged(cfPath, data)
		os.Setenv("CLOUDFLARED_EXE", cfPath)
	}

	if data, err := bundledBinaries.ReadFile("binaries/Xprinter.exe"); err == nil {
		xpPath := filepath.Join(tempDir, "Xprinter.exe")
		writeIfChanged(xpPath, data)
		os.Setenv("XPRINTER_EXE_PATH", xpPath)
	}

	// Extract zk9500 biometrics toolkit
	fs.WalkDir(bundledBinaries, "binaries/zk9500", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil // Skip if not found
		}
		rel, _ := filepath.Rel("binaries/zk9500", path)
		outPath := filepath.Join(tempDir, "zk9500", rel)
		if d.IsDir() {
			os.MkdirAll(outPath, 0777)
		} else {
			if data, readErr := bundledBinaries.ReadFile(path); readErr == nil {
				writeIfChanged(outPath, data)
			}
		}
		return nil
	})

	zkPath := filepath.Join(tempDir, "zk9500", "zk9500-attendance.exe")
	if _, err := os.Stat(zkPath); err == nil {
		os.Setenv("ZK9500_EXE", zkPath)
		log.Printf("[RMS] ZK9500 Biometrics bridge located at: %s", zkPath)
	}

	// WhatsApp AI sidecar. It ships as a whatsapp_agent\ folder next to the
	// executable; when that folder is absent (someone copied only the .exe, or
	// the folder was wiped) unpack the copy embedded in binaries\ so the bot
	// still starts and keeps replying to customers instead of failing on a
	// missing index.js.
	whatsappSidecarReady(filepath.Join(exeDir, "whatsapp_agent"))

	absFromExe := func(p string) string {
		if p == "" || filepath.IsAbs(p) {
			return p
		}
		return filepath.Join(exeDir, p)
	}

	// Setup structured JSON logger — log to file only. The app runs windowless,
	// so this file is the ONLY record of what happened; open it in Notepad when
	// troubleshooting. Every startup writes its own path as the first line.
	// Setup structured JSON logger with automatic log rotation (10MB max, retain 3 historical archives).
	// Unbounded log files degrade disk performance on POS hardware.
	const maxLogSize = 10 * 1024 * 1024 // 10MB
	const maxLogBackups = 3

	logPath := absFromExe("rms_server.log")
	rotWriter, err := logger.NewRotatingLogWriter(logPath, maxLogSize, maxLogBackups)
	if err != nil {
		// Read-only install folder (e.g. Program Files) — fall back to the
		// per-user app data folder so errors are never silently discarded.
		if cfgDir, cerr := os.UserConfigDir(); cerr == nil {
			fallback := filepath.Join(cfgDir, "RMS", "rms_server.log")
			if fw, ferr := logger.NewRotatingLogWriter(fallback, maxLogSize, maxLogBackups); ferr == nil {
				rotWriter, logPath = fw, fallback
			}
		}
	}

	var logWriter io.Writer = os.Stdout
	if rotWriter != nil {
		defer rotWriter.Close()
		logWriter = rotWriter
	}

	jsonHandler := slog.NewJSONHandler(logWriter, &slog.HandlerOptions{
		Level: slog.LevelInfo,
	})
	slog.SetDefault(slog.New(jsonHandler))

	// Redirect all existing log.Printf statements into the structured JSON logger
	log.SetOutput(slog.NewLogLogger(jsonHandler, slog.LevelInfo).Writer())
	log.SetFlags(0) // Remove standard log timestamps since slog provides them

	if rotWriter != nil {
		log.Printf("[RMS] Rotating log file initialized: %s (max %d MB, %d backups)", logPath, maxLogSize/(1024*1024), maxLogBackups)
	}

	cfg := config.Load()
	if err := cfg.Validate(); err != nil {
		log.Fatalf("[RMS] Invalid configuration: %v", err)
	}
	if cfg.JWTSecret != "" {
		os.Setenv("JWT_SECRET", cfg.JWTSecret)
	} else {
		os.Setenv("JWT_SECRET", "local-dev-jwt-secret-for-testing-only-2024")
	}

	bridge := security.NewBridge()
	secService := security.NewSecurityService(bridge)

	cfg.DBPath = absFromExe(cfg.DBPath)
	log.Printf("[RMS] Database: %s", cfg.DBPath)

	db, err := database.Open(cfg.DBPath, cfg.DBPassphrase)
	if err != nil {
		log.Fatalf("[RMS] Failed to open database: %v", err)
	}
	defer db.Close()

	// Offline Superadmin PIN recovery: `RMS-NATIVE.exe --reset-superadmin-pin 1234`.
	// Deliberately not reachable over the network: it needs the ability to run
	// this executable on the server PC, with the app closed (the single-instance
	// guard above has already refused to continue if it is running).
	if newPin, ok := resetPinArg(os.Args[1:]); ok {
		os.Exit(runSuperadminPinReset(db, newPin))
	}

	if err := db.StartSyncWorker(cfg.SyncURL, cfg.SyncToken); err != nil {
		log.Printf("[RMS] Sync worker warning: %v", err)
	}

	if err := db.StartBackupScheduler(6*time.Hour, "backups"); err != nil {
		log.Printf("[RMS] Backup scheduler warning: %v", err)
	}

	hub := wshub.NewHub()
	go hub.Run()

	pFormatter := printer.NewFormatter()
	pRouter := printer.NewRouter(pFormatter, db, hub)

	catalog := orders.NewDBCatalog(db)
	if err := catalog.Refresh(); err != nil {
		log.Printf("[RMS] Catalog refresh warning: %v", err)
	}
	orderService := orders.NewOrderService(catalog)
	orderHandler := orders.NewHandler(orderService, secService, hub, pRouter, db)
	inventoryHandler := server.NewInventoryHandler(db, hub)
	txHandler := transactions.NewHandler(db, hub)
	staffHandler := server.NewStaffHandler(db, hub)
	settingsHandler := server.NewSettingsHandler(db, hub)
	wsHandler := wshub.NewHandler(hub, secService)

	// New Biometrics and Attendance
	cwd, _ := os.Getwd() // Assuming we run from project root
	biometricSvc := biometrics.NewService(db, cwd)
	biometricHandler := biometrics.NewHandler(biometricSvc, db)
	attendanceSvc := attendance.NewService(db)
	attendanceHandler := attendance.NewHandler(attendanceSvc, biometricSvc, hub)

	authHandler := server.NewAuthHandler(db, biometricSvc, hub)
	printerHandler := server.NewPrinterHandler(pRouter, db)
	go printerHandler.StartPrintRetryWorker()
	xprinterHandler := server.NewXprinterHandler(pRouter)

	dashboardHandler := dashboard.NewHandler(db)
	dashboardHandler.SetHub(hub)
	licenseSvc, err := license.NewService(db.RawDB())
	if err != nil {
		log.Fatalf("[RMS] Failed to initialize license service: %v", err)
	}
	licenseHandler := license.NewHandler(licenseSvc)
	// Peer tunnel supervisor: keeps uj-peer-tunneling.exe alive for the whole
	// server lifecycle, restarting it whenever it drops.
	backendPort, _ := strconv.Atoi(cfg.Port)
	if backendPort <= 0 {
		backendPort = 8080
	}
	// Claim the backend port up front. This single bind doubles as a safety
	// net: the mutex above already prevents a second instance from reaching
	// this point, so if an orphaned process from a previous crash is holding
	// the port, reclaim it before failing.
	backendAddr := fmt.Sprintf(":%s", cfg.Port)
	backendListener, listenErr := net.Listen("tcp", backendAddr)
	if listenErr != nil {
		log.Printf("[RMS] Backend port %d busy on first bind (%v) — reclaiming orphaned listener...", backendPort, listenErr)
		killProcessesOnPorts(backendPort)
		time.Sleep(400 * time.Millisecond)
		backendListener, listenErr = net.Listen("tcp", backendAddr)
	}
	if listenErr != nil {
		log.Printf("[RMS] Backend port %d is already in use (%v) — cannot start server", backendPort, listenErr)
		showNativeErrorBox("RMS could not start",
			fmt.Sprintf("Port %d is already in use by another application.\n\nPlease free the port and try again.", backendPort))
		os.Exit(1)
	}

	// Clean up any orphaned tunnel/sidecar/bridge processes from a previous run
	// before starting fresh supervisors.
	killOrphanAgentCmd := exec.Command("taskkill", "/F", "/IM", "whatsapp-agent-desktop.exe", "/T")
	killOrphanAgentCmd.SysProcAttr = hideWindowAttr()
	_ = killOrphanAgentCmd.Run()
	killProcessesOnPorts(7000, 8083, 3000, 8788, 8787)

	tunnelSup := tunnel.New(tunnel.ConfigFromEnv(backendPort))
	tunnelSup.Start(log.Default())
	defer tunnelSup.Stop()
	tunnelHandler := server.NewTunnelHandler(tunnelSup)
	notificationHandler := server.NewNotificationHandler(db)
	tableHandler := server.NewTableHandler(db)

	// Cloudflared Quick Tunnel supervisor
	cfSup := cloudflared.NewSupervisor(backendPort)
	cfSup.Start()
	defer cfSup.Stop()

	// Launch the WhatsApp AI agent. It manages the Node/Baileys sidecar, so it
	// must run with the `whatsapp_agent` folder (index.js, node.exe, auth) as its
	// working directory. Prefer the sidecar next to the executable so the active
	// WhatsApp session in bin\whatsapp_agent is always used regardless of cwd.
	sidecarDir := ""
	for _, cand := range []string{
		filepath.Join(exeDir, "whatsapp_agent"),
		filepath.Join(cwd, "whatsapp_agent"),
		filepath.Join(cwd, "..", "whatsapp_agent"),
	} {
		if _, statErr := os.Stat(filepath.Join(cand, "index.js")); statErr == nil {
			sidecarDir = cand
			break
		}
	}

	// The agent binary MUST live inside the sidecar folder, next to index.js and
	// node.exe: it resolves the bridge by looking "next to the app exe" (or in
	// ../baileys-bridge). Running it from bin\ instead makes it log
	// "bridge index.js not found", skip spawning the bridge entirely, and never
	// connect to it — WhatsApp messages then arrive at the bridge and are buffered
	// against an agent that will never answer. So the in-sidecar copy wins, and a
	// copy sitting next to the POS executable is only a source to install from.
	aiPath := ""
	if sidecarDir != "" {
		sidecarAgent := filepath.Join(sidecarDir, "whatsapp-agent-desktop.exe")
		looseAgent := filepath.Join(exeDir, "whatsapp-agent-desktop.exe")

		if _, statErr := os.Stat(sidecarAgent); statErr == nil {
			aiPath = sidecarAgent
		} else if _, statErr := os.Stat(looseAgent); statErr == nil {
			// A newer agent dropped next to the POS exe is still usable — install
			// it into the sidecar so it can find its own bridge.
			if data, readErr := os.ReadFile(looseAgent); readErr == nil {
				if writeErr := os.WriteFile(sidecarAgent, data, 0777); writeErr == nil {
					log.Printf("[RMS] Installed WhatsApp AI agent from %s into %s", looseAgent, sidecarAgent)
					aiPath = sidecarAgent
				} else {
					aiPath = looseAgent
				}
			}
		}
	}

	var aiCmd *exec.Cmd
	if aiPath != "" {
		log.Printf("[RMS] Starting WhatsApp AI agent (%s) [cwd=%s]", aiPath, sidecarDir)
		aiCmd = exec.Command(aiPath)
		aiCmd.SysProcAttr = hideWindowAttr()
		aiCmd.Dir = sidecarDir
		aiCmd.Env = buildAiEnv(sidecarDir, backendPort)
		aiCmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}

		// Setup logging for AI stdout/stderr
		aiLogFile, err := os.OpenFile(logPath, os.O_RDWR|os.O_CREATE|os.O_APPEND, 0666)
		if err == nil {
			aiCmd.Stdout = aiLogFile
			aiCmd.Stderr = aiLogFile
		} else {
			aiCmd.Stdout = os.Stdout
			aiCmd.Stderr = os.Stderr
		}

		if err := aiCmd.Start(); err != nil {
			log.Printf("[RMS] Failed to start WhatsApp AI agent: %v", err)
			aiCmd = nil
		}
	} else {
		log.Printf("[RMS] WhatsApp AI agent not found (sidecar dir: %q)", sidecarDir)
		if sidecarDir != "" {
			// The folder is there but the bridge cannot run: index.js imports
			// express/ws/pino/baileys from node_modules at startup, and without
			// them it dies on the first line. Say so plainly — a silent AI is
			// indistinguishable from a disabled one.
			if _, statErr := os.Stat(filepath.Join(sidecarDir, "node_modules")); statErr != nil {
				log.Printf("[RMS] WhatsApp AI agent EXE missing and node_modules missing in %s — customer messages will NOT be answered", sidecarDir)
			}
		}
	}

	// AI agent watchdog. The prebuilt agent occasionally wedges on provider
	// rate limits: WhatsApp messages keep arriving but no AI reply is ever
	// generated, and it stays silent until restarted. Two detections cover it:
	//   1. death — the agent's HTTP port stops answering
	//   2. wedge — an AI-handled conversation received a message that got no
	//      outgoing reply within the grace period
	// Bouncing only the agent process is safe: the Node bridge owns the
	// WhatsApp link, so the session stays connected through a restart.
	//
	// Bouncing is NOT free, though. The bridge only pushes events to the
	// WebSocket clients connected at that instant (see whatsapp_agent/index.js),
	// so every kill opens a window where arriving customer messages are dropped
	// and never replayed. A watchdog that restarts on a short timer therefore
	// *causes* the silence it is meant to cure. Hence the guard rails below:
	//   - startupGrace: never judge the agent before it has had time to boot,
	//     spawn the bridge and finish the WhatsApp handshake.
	//   - wedgedFor: only treat silence as a wedge if it is sustained, not just
	//     one slow Gemini call.
	//   - escalating backoff: repeated kicks move further apart.
	if aiCmd != nil && aiPath != "" {
		go func() {
			const (
				checkEvery     = 30 * time.Second
				startupGrace   = 3 * time.Minute  // let the agent finish booting
				wedgedFor      = 3 * time.Minute  // silence must predate this to count
				activityWindow = 15 * time.Minute // only RECENT traffic can trip us
				minKickGap     = 5 * time.Minute  // floor between restarts
				hardFailGap    = 90 * time.Second // faster lane for dead agent/bridge
				maxKickGap     = 30 * time.Minute // ceiling once it keeps failing
				agentAPI       = "http://127.0.0.1:3000/api/status"
				bridgeAPI      = "http://127.0.0.1:8788/health"
				agentAPIWait   = 5 * time.Second
				strikesNeeded  = 4 // 4 * 30s = 2 min of continuous silence
			)
			var mu sync.Mutex
			agent := aiCmd
			lastKick := time.Now()
			agentStarted := time.Now()
			kickGap := time.Duration(minKickGap)
			wedgeStrikes := 0
			kickCount := 0

			// The agent is a separate process, so never block the watchdog on
			// it. net/http's default client has NO timeout: a process that
			// accepts the connection but never answers would hang this goroutine
			// forever and silently disable the watchdog for the rest of the
			// session — which is exactly how the AI went mute on 2026-10-02.
			client := &http.Client{Timeout: agentAPIWait}

			// restartAgent bounces the agent, which also respawns the Node bridge.
			// minGap lets a hard failure (process gone / bridge dead) recover quickly on
			// its own tighter schedule, while a *suspected* wedge keeps the long
			// escalating backoff. A dead bridge means no customer message can arrive or
			// be sent, so waiting 5+ minutes for that is not acceptable.
			restartAgent := func(reason string, minGap time.Duration) {
				mu.Lock()
				defer mu.Unlock()
				gap := kickGap
				if minGap > 0 && minGap < gap {
					gap = minGap
				}
				if time.Since(lastKick) < gap {
					return
				}
				log.Printf("[RMS] AI watchdog: restarting WhatsApp AI agent (%s)", reason)
				if agent != nil && agent.Process != nil {
					killProcessTree(agent.Process.Pid)
				}
				killProcessesOnPorts(3000, 8788, 8787)
				time.Sleep(2 * time.Second)
				cmd := exec.Command(aiPath)
				cmd.SysProcAttr = hideWindowAttr()
				cmd.Dir = sidecarDir
				cmd.Env = buildAiEnv(sidecarDir, backendPort)
				cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
				if lf, err := os.OpenFile(logPath, os.O_RDWR|os.O_CREATE|os.O_APPEND, 0666); err == nil {
					cmd.Stdout = lf
					cmd.Stderr = lf
				}
				if err := cmd.Start(); err != nil {
					log.Printf("[RMS] AI watchdog: failed to restart agent: %v", err)
					return
				}
				agent = cmd
				aiCmd = cmd
				lastKick = time.Now()
				agentStarted = time.Now()
				wedgeStrikes = 0
				kickCount++
				// Escalating backoff: the first few kicks stay responsive, then
				// they spread out so a permanently broken agent is not thrashed.
				kickGap = time.Duration(kickCount) * time.Duration(minKickGap)
				if kickGap > time.Duration(maxKickGap) {
					kickGap = time.Duration(maxKickGap)
				}
				log.Printf("[RMS] AI watchdog: agent restarted (pid=%d, kick #%d, next kick not before %s)",
					cmd.Process.Pid, kickCount, kickGap)
			}

			for {
				time.Sleep(checkEvery)

				// 1. Death check — agent API unreachable means the process is gone.
				resp, err := client.Get(agentAPI)
				if err != nil || resp.StatusCode != 200 {
					if resp != nil {
						resp.Body.Close()
					}
					restartAgent(fmt.Sprintf("agent API unreachable: %v", err), hardFailGap)
					continue
				}
				resp.Body.Close()

				// 1b. Bridge check. The Node/Baileys bridge is what actually holds
				// the WhatsApp link, and the agent spawns it as a child. The
				// bridge can die on its own (silent Node exit, a bind conflict on
				// a leftover process, a WhatsApp "conflict" logout). Nothing else
				// restarts it, so the app sits there looking healthy on :8080
				// while no customer message can arrive or be sent. Restarting the
				// agent respawns the bridge, so reuse that path.
				bridgeResp, bErr := client.Get(bridgeAPI)
				if bErr != nil || bridgeResp.StatusCode != 200 {
					if bridgeResp != nil {
						bridgeResp.Body.Close()
					}
					restartAgent(fmt.Sprintf("WhatsApp bridge unreachable: %v", bErr), hardFailGap)
					continue
				}
				bridgeResp.Body.Close()

				// 2. Wedge check. A conversation only counts when its newest inbound
				// message falls INSIDE A BAND: recent enough that we still care
				// (within activityWindow) but old enough that a reply was
				// due (older than wedgedFor).
				//
				// Both bounds matter. Without the lower bound, permanently
				// unanswered junk — status@broadcast, block/spam numbers, chats
				// a human already handled by phone — stays in the result set
				// forever and the watchdog kills a perfectly healthy agent every
				// few minutes, forever. Without the upper bound we would restart
				// the agent for silence that started days ago.
				//
				// Deliberately one self-contained query. The previous version ran
				// a nested QueryRow against the same DB while iterating an open
				// result set, which can block on SQLite and stall this goroutine
				// permanently.
				tooRecent := time.Now().Add(-wedgedFor).Unix()
				tooOld := time.Now().Add(-activityWindow).Unix()
				rows, err := db.RawDB().Query(`
					SELECT c.phone,
					       MAX(CASE WHEN m.is_from_me = 0 THEN m.timestamp END) AS last_in,
					       MAX(CASE WHEN m.is_from_me = 1 THEN m.timestamp END) AS last_out
					FROM ai_conversations c
					JOIN ai_messages m ON m.phone = c.phone
					WHERE c.handling_state = 'AI_HANDLING'
					GROUP BY c.phone
					HAVING last_in IS NOT NULL
					   AND (last_out IS NULL OR last_in > last_out)
					   AND last_in < ?
					   AND last_in > ?`, tooRecent, tooOld)
				if err != nil {
					log.Printf("[RMS] AI watchdog: wedge query failed: %v", err)
					continue
				}
				unanswered := 0
				for rows.Next() {
					unanswered++
				}
				rows.Close()
				if err := rows.Err(); err != nil {
					log.Printf("[RMS] AI watchdog: wedge scan failed: %v", err)
					continue
				}

				if unanswered == 0 {
					wedgeStrikes = 0
					continue
				}

				// Still booting. The agent's first seconds include spawning the
				// bridge and the WhatsApp handshake, and the bridge has no
				// client to deliver to until that finishes. Restarting here
				// just restarts the whole dance.
				if time.Since(agentStarted) < startupGrace {
					continue
				}

				wedgeStrikes++
				if wedgeStrikes < strikesNeeded {
					continue
				}
				restartAgent(fmt.Sprintf("%d conversation(s) unanswered for over %s", unanswered, wedgedFor), 0)
			}
		}()
	}

	diagnostic.RunSuite(db, hub, cfg.DBPath)

	app := fiber.New(fiber.Config{
		// Raised from Fiber's 4 MB default so the CFD media manager can upload
		// promo pictures and clips from the operator's machine (see
		// internal/cfdmedia for the per-type ceilings, which are the real
		// limit). Body size is a per-request memory cost, so this is kept as
		// low as a usable promo clip allows.
		BodyLimit: 64 << 20,
		ErrorHandler: func(c *fiber.Ctx, err error) error {
			code := fiber.StatusInternalServerError
			if e, ok := err.(*fiber.Error); ok {
				code = e.Code
			}
			return c.Status(code).JSON(fiber.Map{"error": err.Error()})
		},
	})

	diagnosticHandler := server.NewDiagnosticHandler(db)
	diagnosticHandler.SetHub(hub)
	aiHandler := ai.NewAIHandler(db, hub)
	craveySvc := cravey.NewService(db, hub, orderHandler)
	orderHandler.SetExternalOrderHook(craveySvc)
	inventoryHandler.SetMenuSyncHook(craveySvc)
	settingsHandler.SetMenuSyncHook(craveySvc)
	craveySvc.Start()
	craveyHandler := cravey.NewHandler(craveySvc)

	middleware.Register(app)
	server.RegisterRoutes(app, secService, orderHandler, wsHandler, authHandler, inventoryHandler, staffHandler, settingsHandler, txHandler, printerHandler, xprinterHandler, dashboardHandler, biometricHandler, attendanceHandler, tunnelHandler, notificationHandler, tableHandler, cfSup, diagnosticHandler, aiHandler, licenseHandler, licenseSvc, craveyHandler)

	if ts := tunnelSup.Status(); ts.AccessURL != "" {
		log.Printf("[TUNNEL] access link: %s", ts.AccessURL)
		log.Printf("[TUNNEL] private tunnel: %s", ts.PrivateTunnel)
	}

	// Advertise this native server over UDP so Windows clients and Android
	// tablets can find it immediately on the restaurant Wi-Fi. Without this,
	// only the legacy cmd/server binary answered discovery, while the packaged
	// native build (the one normally deployed) was invisible until subnet scans
	// eventually found it.
	var discServer *discovery.Server
	discServer = discovery.NewServer(backendPort, "RMS Main Station", "")
	// Advertise every usable route so the APK can pick the fastest one:
	// LAN first, then the token-gated LAN-only uj-peer proxy, then the
	// public Cloudflare Quick Tunnel. The peer host is rewritten per
	// request by the discovery responder to the interface facing the
	// caller, and the token is preserved.
	updateDiscoveryURLs := func() {
		if ts := tunnelSup.Status(); ts.Enabled && ts.AccessURL != "" {
			discServer.SetPeerURL(ts.AccessURL)
		} else {
			discServer.SetPeerURL("")
		}
		discServer.SetCloudflareURL(cfSup.GetURL())
	}
	updateDiscoveryURLs()
	if err := discServer.Start(); err != nil {
		log.Printf("[DISCOVERY] UDP discovery unavailable: %v", err)
	}
	// Quick tunnels get a new hostname after every restart and the peer
	// proxy can be restarted independently. Keep the beacon current
	// (including clearing dead URLs) so clients heal automatically.
	go func() {
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			updateDiscoveryURLs()
		}
	}()

	serverErrors := make(chan error, 1)
	if backendListener != nil {
		go func() {
			log.Printf("[RMS] Starting on %s (env=%s)", backendAddr, cfg.Env)
			if err := app.Listener(backendListener); err != nil {
				serverErrors <- err
			}
		}()
	}

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, os.Interrupt, syscall.SIGTERM)

	// We MUST run the WebView on the main thread for Windows COM requirements.
	// We'll launch a goroutine to wait a tiny bit, then we'll run the webview on the main thread.
	// But since webview.Run() blocks, we just run it after a tiny sleep.
	time.Sleep(500 * time.Millisecond)

	// Start a goroutine to handle shutdown signals from the OS or if the server crashes
	shutdownDone := make(chan struct{})
	go func() {
		select {
		case err := <-serverErrors:
			log.Printf("[RMS] Server startup failed: %v", err)
			close(shutdownDone)
			os.Exit(1)
		case sig := <-quit:
			log.Printf("[RMS] Signal %s — shutting down...", sig)

			if aiCmd != nil && aiCmd.Process != nil {
				killProcessTree(aiCmd.Process.Pid)
			}
			tunnelSup.Stop()
			cfSup.Stop()
			craveySvc.Stop()
			killProcessesOnPorts(8788, 8787, 3000, 7000, 8083)
			if discServer != nil {
				discServer.Stop()
			}

			hub.Stop()
			hub.Wait()
			_ = app.ShutdownWithTimeout(cfg.ShutdownTimeout)
			close(shutdownDone)
			os.Exit(0)
		}
	}()

	// This blocks the main thread until the window is closed
	launchBrowser(fmt.Sprintf("http://localhost:%s/?is_epos=1&cb=%d", cfg.Port, time.Now().UnixNano()), quit, false)

	// Wait for the sidecar & bridge process tree cleanup to complete before main returns.
	select {
	case <-shutdownDone:
	case <-time.After(8 * time.Second):
	}
}

// resetPinArg extracts the new PIN from `--reset-superadmin-pin <pin>`.
func resetPinArg(args []string) (string, bool) {
	for i, a := range args {
		if a == "--reset-superadmin-pin" || a == "-reset-superadmin-pin" {
			if i+1 < len(args) {
				return strings.TrimSpace(args[i+1]), true
			}
			return "", true
		}
		if strings.HasPrefix(a, "--reset-superadmin-pin=") {
			return strings.TrimSpace(strings.TrimPrefix(a, "--reset-superadmin-pin=")), true
		}
	}
	return "", false
}

// runSuperadminPinReset sets a new PIN on every active SUPERADMIN account and
// returns the process exit code. The PIN must be exactly 4 digits and must not
// collide with another active staff member's PIN, since login identifies
// people by PIN alone.
func runSuperadminPinReset(db database.DB, newPin string) int {
	say := func(format string, a ...interface{}) {
		msg := fmt.Sprintf(format, a...)
		fmt.Println(msg)
		log.Print("[RMS] " + msg)
	}
	if len(newPin) != 4 {
		say("PIN reset refused: the PIN must be exactly 4 digits.")
		return 2
	}
	for _, r := range newPin {
		if r < '0' || r > '9' {
			say("PIN reset refused: the PIN must be exactly 4 digits.")
			return 2
		}
	}

	var clash int
	_ = db.RawDB().QueryRow(
		`SELECT COUNT(*) FROM staff WHERE pin_plain = ? AND role != 'SUPERADMIN'`, newPin).Scan(&clash)
	if clash > 0 {
		say("PIN reset refused: another staff member already uses that PIN. Choose a different one.")
		return 3
	}

	hash, err := bcrypt.GenerateFromPassword([]byte(newPin), bcrypt.DefaultCost)
	if err != nil {
		say("PIN reset failed: %v", err)
		return 1
	}
	res, err := db.RawDB().Exec(
		`UPDATE staff SET pin_hash = ?, pin_plain = ?, status = 'active', updated_at = unixepoch() WHERE role = 'SUPERADMIN'`,
		string(hash), newPin)
	if err != nil {
		say("PIN reset failed: %v", err)
		return 1
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		say("PIN reset failed: no SUPERADMIN account exists in this database.")
		return 1
	}
	go db.RecordAuditLog("", "[Local PIN reset]", "", "SUPERADMIN_PIN_RESET",
		`{"module":"System [Staff]","target_entity":"Role: SUPERADMIN","context":"Superadmin PIN reset from the server PC command line"}`, "HIGH")
	time.Sleep(300 * time.Millisecond)
	say("Superadmin PIN reset OK (%d account(s)). Start RMS and log in with the new PIN.", n)
	return 0
}

func buildAiEnv(sidecarDir string, backendPort int) []string {
	env := os.Environ()
	var filtered []string
	pathFound := false
	sep := string(filepath.ListSeparator)

	for _, e := range env {
		if idx := strings.Index(e, "="); idx != -1 {
			k := strings.ToUpper(e[:idx])
			if k == "PATH" {
				val := e[idx+1:]
				filtered = append(filtered, "PATH="+sidecarDir+sep+val)
				pathFound = true
				continue
			}
		}
		filtered = append(filtered, e)
	}

	if !pathFound {
		filtered = append(filtered, "PATH="+sidecarDir)
	}

	filtered = append(filtered, fmt.Sprintf("RESTAURANT_API_URL=http://127.0.0.1:%d", backendPort))
	filtered = append(filtered, "BRIDGE_EXIT_ON_BACKEND_LOSS=1")
	return filtered
}

func killProcessTree(pid int) {
	if pid <= 0 {
		return
	}
	cmd := exec.Command("taskkill", "/F", "/T", "/PID", strconv.Itoa(pid))
	cmd.SysProcAttr = hideWindowAttr()
	_ = cmd.Run()
}

func killProcessesOnPorts(ports ...int) {
	for _, port := range ports {
		cmdStr := fmt.Sprintf("for /f \"tokens=5\" %%a in ('netstat -aon ^| findstr \":%d \" ^| findstr \"LISTENING\"') do taskkill /F /PID %%a", port)
		cmd := exec.Command("cmd", "/C", cmdStr)
		cmd.SysProcAttr = hideWindowAttr()
		_ = cmd.Run()
	}
}
