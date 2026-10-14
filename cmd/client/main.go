package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
	_ "embed"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/officialmsc/rms/internal/printer"
)

func newHiddenCmd(name string, arg ...string) *exec.Cmd {
	cmd := exec.Command(name, arg...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd
}

func newHiddenCmdContext(ctx context.Context, name string, arg ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, arg...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd
}

func killLingeringDrivers() {
	cmd := newHiddenCmd("taskkill", "/F", "/T", "/IM", "epos-rear-display.exe", "/IM", "epos_rear_display.exe", "/IM", "Display.exe", "/IM", "Epos_Display.exe")
	_ = cmd.Run()
}

//go:embed Xprinter.exe
var xprinterExe []byte

type ClientConfig struct {
	TunnelURL  string `json:"tunnel_url"`
	ClientID   string `json:"client_id"`
	ClientName string `json:"client_name"`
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

func findBrowser() string {
	for _, env := range []string{"ProgramFiles", "ProgramFiles(x86)", "LocalAppData"} {
		base := os.Getenv(env)
		if base == "" {
			continue
		}
		for _, sub := range []string{
			filepath.Join("Google", "Chrome", "Application", "chrome.exe"),
			filepath.Join("Microsoft", "Edge", "Application", "msedge.exe"),
		} {
			p := filepath.Join(base, sub)
			if _, err := os.Stat(p); err == nil {
				return p
			}
		}
	}
	for _, name := range []string{"chrome.exe", "msedge.exe"} {
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
	}
	return ""
}

func launchBrowserClient(targetURL string) {
	browser := findBrowser()
	if browser != "" {
		// Chromium keeps Web Audio muted until the first click; without this switch
		// the frontend's launch chime and ready beep never sound on a fresh window.
		cmd := exec.Command(browser,
			"--app="+targetURL,
			"--start-fullscreen",
			"--autoplay-policy=no-user-gesture-required",
		)
		if err := cmd.Start(); err == nil {
			log.Printf("Successfully launched browser %s with URL: %s", filepath.Base(browser), targetURL)
			return
		}
	}
	exec.Command("rundll32", "url.dll,FileProtocolHandler", targetURL).Start()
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
	if q.Get("token") == "" {
		q.Set("token", "demo-token")
	}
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

func isExplicitFalse(v interface{}) bool {
	if v == nil {
		return false
	}
	if b, ok := v.(bool); ok {
		return !b
	}
	if s, ok := v.(string); ok {
		return s == "0" || strings.ToLower(s) == "false"
	}
	if f, ok := v.(float64); ok {
		return f == 0
	}
	return false
}

func isExplicitTrue(v interface{}) bool {
	if v == nil {
		return false
	}
	if b, ok := v.(bool); ok {
		return b
	}
	if s, ok := v.(string); ok {
		return s == "1" || strings.ToLower(s) == "true"
	}
	if f, ok := v.(float64); ok {
		return f > 0
	}
	return false
}

func parsePrice(v interface{}) float64 {
	if v == nil {
		return 0
	}
	switch val := v.(type) {
	case float64:
		return val
	case float32:
		return float64(val)
	case int:
		return float64(val)
	case int64:
		return float64(val)
	case json.Number:
		f, _ := val.Float64()
		return f
	case string:
		var clean strings.Builder
		for _, r := range val {
			if (r >= '0' && r <= '9') || r == '.' || r == '-' {
				clean.WriteRune(r)
			}
		}
		if f, err := strconv.ParseFloat(clean.String(), 64); err == nil {
			return f
		}
	}
	return 0
}

func startCFDWebSocketListener(config ClientConfig, priceChan chan<- string) {
	u, err := url.Parse(config.TunnelURL)
	if err != nil {
		log.Printf("[CFD WebSocket] Invalid URL %s: %v", config.TunnelURL, err)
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
	if q.Get("token") == "" {
		q.Set("token", "demo-token")
	}
	if config.ClientID != "" {
		q.Set("terminal_id", config.ClientID)
	}
	u.RawQuery = q.Encode()

	wsURL := u.String()

	for {
		log.Printf("[CFD WebSocket] Connecting to %s...", wsURL)
		c, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
		if err != nil {
			log.Printf("[CFD WebSocket] Dial error to %s: %v (retrying in 5s)", wsURL, err)
			time.Sleep(5 * time.Second)
			continue
		}

		log.Printf("[CFD WebSocket] Connected successfully.")

		for {
			_, message, err := c.ReadMessage()
			if err != nil {
				log.Printf("[CFD WebSocket] Disconnected: %v", err)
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

			switch msg.Type {
			case "CLEAR_CART", "CFD_PAYMENT_SUCCESS", "PAYMENT_COMPLETED", "CHECKOUT_COMPLETE":
				var payload struct {
					Workspace string      `json:"workspace"`
					IsTablet  interface{} `json:"is_tablet"`
					IsTABLET  interface{} `json:"isTablet"`
				}
				if err := json.Unmarshal(msg.Payload, &payload); err == nil {
					if payload.Workspace != "" && !isBarGrillWorkspace(payload.Workspace) {
						continue
					}
					if isExplicitTrue(payload.IsTablet) || isExplicitTrue(payload.IsTABLET) {
						continue
					}
				}
				log.Printf("[PoleDisplay] Cart cleared / settled (%s) — updating pole display to 0.00", msg.Type)
				priceChan <- "0.00"

			case "CFD_CART_UPDATE", "CART_UPDATED", "CART_UPDATE":
				var payload struct {
					Total      interface{}              `json:"total"`
					Subtotal   interface{}              `json:"subtotal"`
					Items      []map[string]interface{} `json:"items"`
					Workspace  string                   `json:"workspace"`
					TerminalID string                   `json:"terminalId"`
					TerminalId string                   `json:"terminal_id"`
					IsEpos     interface{}              `json:"is_epos"`
					IsEPOS     interface{}              `json:"isEpos"`
					IsTablet   interface{}              `json:"is_tablet"`
					IsTABLET   interface{}              `json:"isTablet"`
				}
				if err := json.Unmarshal(msg.Payload, &payload); err == nil {
					// 1. Workspace check: Pole display is strictly for the Bar & Grill counter!
					// Reject carts from other workspaces (e.g. Restaurant carts).
					if payload.Workspace != "" && !isBarGrillWorkspace(payload.Workspace) {
						log.Printf("[PoleDisplay] Ignoring %s from workspace %q (pole display is BAR_GRILL only)", msg.Type, payload.Workspace)
						continue
					}

					// 2. Reject if explicitly marked as tablet
					if isExplicitTrue(payload.IsTablet) || isExplicitTrue(payload.IsTABLET) {
						log.Printf("[PoleDisplay] Ignoring %s: sender is tablet", msg.Type)
						continue
					}

					senderTerminal := strings.TrimSpace(payload.TerminalID)
					if senderTerminal == "" {
						senderTerminal = strings.TrimSpace(payload.TerminalId)
					}

					totalVal := parsePrice(payload.Total)
					if totalVal == 0 && payload.Subtotal != nil {
						totalVal = parsePrice(payload.Subtotal)
					}

					// If total is absent or zero, dynamically compute from items
					if totalVal == 0 && len(payload.Items) > 0 {
						for _, item := range payload.Items {
							qty := 1.0
							if q := parsePrice(item["qty"]); q > 0 {
								qty = q
							}
							var unitPrice float64
							// Try nested item object first
							if inner, ok := item["item"].(map[string]interface{}); ok {
								if p := parsePrice(inner["sellingPrice"]); p > 0 {
									unitPrice = p
								} else if p := parsePrice(inner["price"]); p > 0 {
									unitPrice = p
								}
							}
							// Flat fields fallback
							if unitPrice == 0 {
								if p := parsePrice(item["unit_price"]); p > 0 {
									unitPrice = p
								} else if p := parsePrice(item["price"]); p > 0 {
									unitPrice = p
								}
							}
							totalVal += unitPrice * qty
						}
					}

					log.Printf("[PoleDisplay] Accepted cart update from terminal %q (workspace=%s): totalVal=%.2f, items=%d", senderTerminal, payload.Workspace, totalVal, len(payload.Items))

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

func main() {
	// Console window suppressed at link-time via -H windowsgui.

	// Release COM2 if any previous driver instance was left hanging
	killLingeringDrivers()

	configDir, err := os.UserConfigDir()
	if err != nil {
		configDir = os.TempDir()
	}

	appConfigDir := filepath.Join(configDir, "RMSClient")
	appConfigPath := filepath.Join(appConfigDir, "client_config.json")

	os.MkdirAll(appConfigDir, 0755)

	// Setup structured JSON logger for the client — file only, no console
	var logWriter io.Writer = io.Discard
	logFile, err := os.OpenFile(filepath.Join(appConfigDir, "rms_client.log"), os.O_RDWR|os.O_CREATE|os.O_APPEND, 0666)
	if err == nil {
		logWriter = logFile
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

	// Generate ClientID if missing
	if config.ClientID == "" {
		config.ClientID = uuid.NewString()
	}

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

		// Validate reachability directly against the tunnel URL
		statusURL := config.TunnelURL
		log.Printf("Validating server reachability at %s...", statusURL)
		client := http.Client{Timeout: 5 * time.Second}
		resp, err := client.Get(statusURL)
		// If reachability returned 403 Forbidden, the token is missing! Auto-attach default token demo-token
		if err == nil && resp.StatusCode == http.StatusForbidden {
			resp.Body.Close()
			if u, errP := url.Parse(config.TunnelURL); errP == nil && u.Query().Get("token") == "" {
				q := u.Query()
				q.Set("token", "demo-token")
				u.RawQuery = q.Encode()
				config.TunnelURL = u.String()
				statusURL = config.TunnelURL
				log.Printf("Re-checking with default token at %s...", statusURL)
				resp, err = client.Get(statusURL)
			}
		}
		// Any HTTP response from the server (200, 302, 401, etc.) confirms the server is alive
		if err == nil && resp.StatusCode < 500 {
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

	priceChan := startKioskWorker()
	go startCFDWebSocketListener(config, priceChan)
	go startProxyWebSocketListener(config.TunnelURL, config)

	launchURL := config.TunnelURL
	uLaunch, errLaunch := url.Parse(launchURL)
	if errLaunch == nil {
		q := uLaunch.Query()
		q.Set("is_epos", "1")
		q.Set("terminal_id", config.ClientID)
		uLaunch.RawQuery = q.Encode()
		launchURL = uLaunch.String()
	} else {
		sep := "?"
		if strings.Contains(launchURL, "?") {
			sep = "&"
		}
		launchURL += sep + "is_epos=1&terminal_id=" + config.ClientID
	}

	launchBrowserClient(launchURL)

	select {}
}
