package main

import (
	"embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/jchv/go-webview2"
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
	TunnelURL  string `json:"tunnel_url"`
	ClientID   string `json:"client_id"`
	ClientName string `json:"client_name"`
}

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

func promptURL() string {
	vbs := `
Dim url
url = InputBox("Please enter the RMS Tunnel Link (e.g. https://your-tunnel.trycloudflare.com):", "RMS POS Client Setup")
If IsEmpty(url) Then
    WScript.Echo ""
Else
    WScript.Echo url
End If
`
	tmpScript := filepath.Join(os.TempDir(), "rms_prompt.vbs")
	os.WriteFile(tmpScript, []byte(vbs), 0644)
	defer os.Remove(tmpScript)

	out, err := newHiddenCmd("cscript", "//nologo", tmpScript).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func promptName() string {
	vbs := `
Dim name
name = InputBox("Please enter a name for this register/client (e.g. Bar Register 1):", "RMS POS Client Setup")
If IsEmpty(name) Then
    WScript.Echo "Unnamed Client"
Else
    WScript.Echo name
End If
`
	tmpScript := filepath.Join(os.TempDir(), "rms_prompt_name.vbs")
	os.WriteFile(tmpScript, []byte(vbs), 0644)
	defer os.Remove(tmpScript)

	out, err := newHiddenCmd("cscript", "//nologo", tmpScript).Output()
	if err != nil {
		return "Unnamed Client"
	}
	return strings.TrimSpace(string(out))
}

func startProxyWebSocketListener(rawURL string, config ClientConfig) {
	u, err := url.Parse(rawURL)
	if err != nil {
		log.Printf("Invalid URL %s: %v", rawURL, err)
		return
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

	for {
		log.Printf("Connecting proxy to %s...", wsURL)
		c, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			log.Printf("Proxy Dial error: %v", err)
			time.Sleep(5 * time.Second)
			continue
		}

		log.Printf("Proxy WebSocket connected.")

		// Send initial discovery automatically
		sendPrinters(c, config)

		// Periodically rescan and push updates to the server every 10 seconds
		done := make(chan struct{})
		go func(conn *websocket.Conn, done chan struct{}) {
			for {
				select {
				case <-time.After(10 * time.Second):
					sendPrinters(conn, config)
				case <-done:
					return
				}
			}
		}(c, done)

		for {
			_, message, err := c.ReadMessage()
			if err != nil {
				log.Printf("Proxy Read error: %v", err)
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

		time.Sleep(5 * time.Second)
	}
}

func sendPrinters(c *websocket.Conn, config ClientConfig) {
	printersList, err := printer.ListWindowsPrinters()
	if err != nil {
		log.Printf("Failed to list local printers: %v", err)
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
	c.WriteJSON(resp)
}

func handlePrintJob(c *websocket.Conn, payload json.RawMessage) {
	var job struct {
		JobID       string `json:"job_id"`
		PrinterName string `json:"printer_name"`
		DataBase64  string `json:"data_base64"`
	}
	if err := json.Unmarshal(payload, &job); err != nil {
		log.Printf("Invalid proxy print job: %v", err)
		return
	}

	data, err := base64.StdEncoding.DecodeString(job.DataBase64)
	if err != nil {
		log.Printf("Invalid base64 in print job: %v", err)
		return
	}

	log.Printf("Executing print job %s on %s...", job.JobID, job.PrinterName)
	
	if strings.HasPrefix(strings.ToUpper(strings.TrimSpace(job.PrinterName)), "COM") {
		// Bluetooth virtual COM port: bypass Spooler and write directly to ensure it flushes
		portName := strings.TrimSpace(job.PrinterName)
		
		log.Printf("Attempting native copy /b for Bluetooth printing on %s...", portName)
		newHiddenCmd("cmd", "/c", "mode", portName, "BAUD=9600", "PARITY=n", "DATA=8").Run()
		
		tmpBin := filepath.Join(os.TempDir(), "rms_bt_print.bin")
		err = os.WriteFile(tmpBin, data, 0644)
		if err == nil {
			err = newHiddenCmd("cmd", "/c", "copy", "/b", tmpBin, portName).Run()
			os.Remove(tmpBin)
			if err == nil {
				log.Printf("Successfully wrote to %s via native copy /b", job.PrinterName)
			} else {
				log.Printf("Native copy /b failed: %v", err)
			}
		}

		// Fallback to Xprinter Bluetooth.exe if native method fails
		if err != nil {
			log.Println("Native method failed. Falling back to embedded Xprinter.exe...")
			
			// Clean data for Xprinter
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
					out, errCmd := cmd.CombinedOutput()
					if errCmd == nil {
						log.Printf("Successfully wrote to %s via fallback embedded Xprinter.exe", job.PrinterName)
						err = nil // Clear the original error since fallback succeeded
					} else {
						log.Printf("Fallback embedded Xprinter.exe failed: %v\nOutput: %s", errCmd, string(out))
						err = fmt.Errorf("bluetooth print error (all methods failed): %v", errCmd)
					}
					os.Remove(exePath)
				} else {
					log.Printf("Failed to extract embedded Xprinter.exe: %v", errStat)
				}
				os.Remove(tmpFile)
			}
		}
	} else {
		err = printer.PrintViaSpooler(job.PrinterName, data)
		if err != nil {
			log.Printf("Spooler failed for %s, falling back to embedded Xprinter...", job.PrinterName)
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
					out, errCmd := cmd.CombinedOutput()
					if errCmd == nil {
						log.Printf("Successfully wrote to %s via fallback embedded Xprinter.exe", job.PrinterName)
						err = nil
					} else {
						log.Printf("Fallback embedded Xprinter.exe failed: %v\nOutput: %s", errCmd, string(out))
					}
					os.Remove(exePath)
				}
				os.Remove(tmpFile)
			}
		}
	}

	// Send acknowledgment back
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
	c.WriteJSON(ack)
}

// cartOwnerGate decides whether an incoming cart broadcast belongs to THIS
// terminal's rear pole display.
//
// Every POS/tablet tags its cart broadcasts with its own terminalId, and the
// pole display is physically wired to one register, so a cart carrying another
// terminalId must never reach the hardware. Untagged (legacy) payloads are
// honoured only until the first tagged one arrives: from then on the workspace
// clearly tags its carts and an untagged payload is just an unknown sender.
type cartOwnerGate struct {
	terminalID string
	sawTagged  bool
}

func newCartOwnerGate(terminalID string) *cartOwnerGate {
	return &cartOwnerGate{terminalID: strings.TrimSpace(terminalID)}
}

// owns reports whether a payload terminalId may drive this terminal's display.
func (g *cartOwnerGate) owns(payloadTerminalID string) bool {
	payloadTerminalID = strings.TrimSpace(payloadTerminalID)
	if payloadTerminalID == "" {
		return !g.sawTagged
	}
	g.sawTagged = true
	if g.terminalID == "" {
		// No local identity (should not happen): keep the legacy behaviour.
		return true
	}
	return payloadTerminalID == g.terminalID
}

func startCFDWebSocketListener(rawURL string, terminalID string, priceChan chan<- string) {
	u, err := url.Parse(rawURL)
	if err != nil {
		log.Printf("Invalid URL %s: %v", rawURL, err)
		return
	}

	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else {
		u.Scheme = "ws"
	}

	u.Path = "/ws"
	q := u.Query()
	q.Set("type", "CFD")
	// Tell the server which register this display belongs to, so it can stop
	// delivering other terminals' carts in the first place.
	if terminalID = strings.TrimSpace(terminalID); terminalID != "" {
		q.Set("terminal_id", terminalID)
	}
	u.RawQuery = q.Encode()

	wsURL := u.String()

	owner := newCartOwnerGate(terminalID)
	log.Printf("[PoleDisplay] Customer-display stream %s (this terminal only: %s)", wsURL, terminalID)

	for {
		c, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			time.Sleep(5 * time.Second)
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
					Workspace      string                   `json:"workspace"`
					TerminalID     string                   `json:"terminalId"`
					TerminalIDSnak string                   `json:"terminal_id"`
				}
				if err := json.Unmarshal(msg.Payload, &payload); err == nil {
					payloadTerminal := payload.TerminalID
					if strings.TrimSpace(payloadTerminal) == "" {
						payloadTerminal = payload.TerminalIDSnak
					}

					// Cart ownership: another tablet's cart must never move THIS
					// register's rear display.
					if !owner.owns(payloadTerminal) {
						log.Printf("[PoleDisplay] Ignored cart from terminal %q (this terminal is %q)", payloadTerminal, terminalID)
						continue
					}

					var totalVal float64

					switch v := payload.Total.(type) {
					case float64:
						totalVal = v
					case string:
						// Already formatted — send directly
						if v != "" {
							priceChan <- v
						}
						continue
					}

					// If total is absent or zero, compute from items.
					// Mirrors posStore formula: (item.sellingPrice || item.price) * qty
					if totalVal == 0 && len(payload.Items) > 0 {
						for _, item := range payload.Items {
							qty := 1.0
							if q, ok := item["qty"].(float64); ok {
								qty = q
							}
							var unitPrice float64
							// Try nested item object first
							if inner, ok := item["item"].(map[string]interface{}); ok {
								if p, ok := inner["sellingPrice"].(float64); ok && p > 0 {
									unitPrice = p
								} else if p, ok := inner["price"].(float64); ok {
									unitPrice = p
								}
							}
							// Flat fields fallback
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
						priceChan <- formatPrice(totalVal)
					} else if len(payload.Items) == 0 {
						// Cart cleared
						priceChan <- "0.00"
					}
				}
			}
		}
		time.Sleep(5 * time.Second)
	}
}

// isBarGrillWorkspace reports whether a CFD payload workspace tag identifies the
// Bar & Grill workspace. Empty / unknown tags are rejected on purpose.
func isBarGrillWorkspace(ws string) bool {
	n := strings.ToUpper(strings.TrimSpace(ws))
	n = strings.NewReplacer(" ", "", "_", "", "&", "", "-", "").Replace(n)
	return n == "BARGRILL"
}

// formatPrice converts a float64 total into a comma-thousand-separated string
// with 2 decimal places, e.g. 17004.79 → "17,004.79".
// This matches the format the epos_rear_display.exe hardware driver expects.
func formatPrice(amount float64) string {
	// Round to 2 decimal places first
	amount = math.Round(amount*100) / 100
	intPart := int64(amount)
	frac := int64(math.Round((amount-float64(intPart))*100))

	// Format integer part with comma separators
	s := fmt.Sprintf("%d", intPart)
	if intPart < 0 {
		s = s[1:] // strip leading minus for processing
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

func main() {
	// Hide console window immediately so client.exe runs completely clean without any server/terminal window showing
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

	os.MkdirAll(appConfigDir, 0755)

	// Setup structured JSON logger for the client
	var logWriter io.Writer = os.Stdout
	logFile, err := os.OpenFile(filepath.Join(appConfigDir, "rms_client.log"), os.O_RDWR|os.O_CREATE|os.O_APPEND, 0666)
	if err == nil {
		// The log file goes FIRST: io.MultiWriter stops at the first writer that
		// errors, and a shortcut-launched client (no console, -H windowsgui) has
		// no valid stdout handle. With stdout first, every pole/WS line was being
		// dropped before it reached the file the operator uses to troubleshoot.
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
		os.Remove(appConfigPath)
	} else {
		if data, err := os.ReadFile(appConfigPath); err == nil {
			json.Unmarshal(data, &config)
		}
	}

	// Generate ClientID if missing. It doubles as this register's terminal id:
	// one physical PC == one terminal == one rear pole display, and the cart
	// broadcasts it sends are tagged with this exact value.
	if config.ClientID == "" {
		config.ClientID = uuid.NewString()
	}
	terminalID := config.ClientID

	// Bring the pole display up before we touch the network. The worker
	// initialises the rear LED and the loopback daemon the POS UI pushes prices
	// to, so an unreachable server (or the URL prompt below, which blocks) can no
	// longer leave the customer display dead for the whole session.
	priceChan := poledisplay.StartWorker()
	startLocalDisplayServer(priceChan)

	for {
		if config.TunnelURL == "" {
			config.TunnelURL = promptURL()
			if config.TunnelURL != "" {
				if !strings.HasPrefix(config.TunnelURL, "http://") && !strings.HasPrefix(config.TunnelURL, "https://") {
					config.TunnelURL = "https://" + config.TunnelURL
				}
			} else {
				return
			}
		}

		log.Printf("Validating server reachability at %s...", config.TunnelURL)
		client := http.Client{Timeout: 5 * time.Second}
		resp, err := client.Get(config.TunnelURL + "/api/v1/tunnel/status")
		if err == nil {
			resp.Body.Close()
			break
		}

		log.Printf("Failed to reach server: %v", err)
		config.TunnelURL = ""
		vbs := `MsgBox "Failed to reach server. Please check the URL and try again.", 48, "Connection Error"`
		tmpScript := filepath.Join(os.TempDir(), "rms_error.vbs")
		os.WriteFile(tmpScript, []byte(vbs), 0644)
		newHiddenCmd("cscript", "//nologo", tmpScript).Run()
		os.Remove(tmpScript)
	}

	// Prompt for ClientName if missing
	if config.ClientName == "" {
		config.ClientName = promptName()
	}

	os.MkdirAll(appConfigDir, 0755)
	configData, _ := json.MarshalIndent(config, "", "  ")
	os.WriteFile(appConfigPath, configData, 0644)

	go startCFDWebSocketListener(config.TunnelURL, terminalID, priceChan)
	go startProxyWebSocketListener(config.TunnelURL, config)

	// terminal_id pins the WebView's POS identity to this PC. The frontend reads
	// it in getDeviceId(), so the cart broadcasts sent from this register — and
	// the customer display it launches — carry the very id this pole display
	// filters on. Without it the WebView would invent a random id per profile and
	// the display would then ignore its own cart.
	launchQuery := url.Values{}
	launchQuery.Set("is_epos", "1")
	launchQuery.Set("terminal_id", terminalID)

	launchURL := config.TunnelURL
	if strings.Contains(launchURL, "?") {
		launchURL += "&" + launchQuery.Encode()
	} else {
		launchURL += "/?" + launchQuery.Encode()
	}
	log.Printf("[PoleDisplay] POS terminal id for this register: %s", terminalID)

	purgeWebViewCaches()
	// DevTools (F12, Right-Click -> Inspect, Ctrl+Shift+I) is enabled by default
	// so developers can inspect and debug the UI. Can be disabled with RMS_DEBUG=false.
	debug := !strings.EqualFold(os.Getenv("RMS_DEBUG"), "false")
	// WebView2 follows Chromium's autoplay policy, which keeps Web Audio muted
	// until the operator clicks. Set this before the environment is created so
	// the frontend's launch chime and ready beep can play unattended.
	if os.Getenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") == "" {
		os.Setenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--autoplay-policy=no-user-gesture-required")
	}
	w := webview2.New(debug)
	if w != nil {
		defer w.Destroy()
		title := "RMS POS Client"
		if config.ClientName != "" {
			title = fmt.Sprintf("RMS POS Client - %s", config.ClientName)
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
				log.Printf("[PoleDisplay] Direct local POS cart price update: %s", priceStr)
				priceChan <- priceStr
			}
			return nil
		})
		w.Init(`(function() {
			console.log('[RMS-Client] Pole display persistent client hook initialized');
			
			window.__pushLocalPoleDisplay = function(price) {
				if (price === undefined || price === null) return;
				var pStr = String(price).trim();
				if (!pStr) pStr = "0.00";
				
				// 1. Direct in-memory WebView2 binding
				if (typeof window.updatePoleDisplayPrice === 'function') {
					try { window.updatePoleDisplayPrice(pStr); } catch(_) {}
				}
				
				// 2. Direct local loopback HTTP (instant on local PC, zero tunnel)
				for (var port of [18181, 18182]) {
					try {
						fetch('http://127.0.0.1:' + port + '/display?price=' + encodeURIComponent(pStr), {
							mode: 'no-cors',
							cache: 'no-store'
						}).catch(function() {});
					} catch(_) {}
					try {
						var img = new Image();
						img.src = 'http://127.0.0.1:' + port + '/display?price=' + encodeURIComponent(pStr) + '&_t=' + Date.now();
					} catch(_) {}
				}
			};

			// Persistent watcher on the POS cart in the DOM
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

			var scanScheduled = false;
			function scheduleScan() {
				if (scanScheduled) return;
				scanScheduled = true;
				setTimeout(function() {
					scanScheduled = false;
					scanCartTotal();
				}, 200);
			}

			setInterval(scanCartTotal, 500);

			var observerInit = function() {
				var obs = new MutationObserver(scheduleScan);
				obs.observe(document.body, { childList: true, subtree: true });
			};

			if (document.readyState === 'loading') {
				document.addEventListener('DOMContentLoaded', observerInit);
			} else {
				observerInit();
			}
		})();`)
		w.Navigate(launchURL)
		w.Run()
		os.Exit(0)
	}

	// The external-browser fallback renders the same UI, so it needs the same
	// autoplay relaxation or the launch chime stays muted until the first click.
	cmd := newHiddenCmd("cmd", "/c", "start", "chrome", "--app="+launchURL, "--start-fullscreen", "--autoplay-policy=no-user-gesture-required")
	if err := cmd.Run(); err != nil {
		newHiddenCmd("cmd", "/c", "start", "msedge", "--app="+launchURL, "--start-fullscreen", "--autoplay-policy=no-user-gesture-required").Run()
	}

	select {}
}
