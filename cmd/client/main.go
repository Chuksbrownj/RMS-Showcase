package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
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

func startKioskWorker() chan<- string {
	priceChan := make(chan string, 100)
	go func() {
		for price := range priceChan {
			for len(priceChan) > 0 {
				price = <-priceChan
			}

			// Resolve the display exe — try all expected names per README guidance.
			// The POS system may invoke it as Epos_Display, Display, or epos_rear_display.
			exeDir := filepath.Dir(os.Args[0])
			candidates := []string{
				filepath.Join(exeDir, "Epos_Display.exe"),
				filepath.Join(exeDir, "Display.exe"),
				filepath.Join(exeDir, "epos_rear_display.exe"),
				"Epos_Display.exe",
				"Display.exe",
				"epos_rear_display.exe",
			}
			exePath := ""
			for _, candidate := range candidates {
				if _, err := os.Stat(candidate); err == nil {
					exePath = candidate
					break
				}
			}
			if exePath == "" {
				log.Printf("[PoleDisplay] No display exe found (tried Epos_Display.exe, Display.exe, epos_rear_display.exe) — skipping price update: %s", price)
				continue
			}

			// Pad to the full 8-digit window and terminate the ESC Q A entry with CR so no
			// digits of the previous value can remain on the display.
			arg := padPoleDisplay(price)
			log.Printf("[PoleDisplay] Writing price to pole display (%s): %q", filepath.Base(exePath), arg)
			cmd := newHiddenCmd(exePath, arg)
			if err := cmd.Run(); err != nil {
				log.Printf("[PoleDisplay] Pole display writer error: %v", err)
			}
		}
	}()
	return priceChan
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

func startCFDWebSocketListener(rawURL string, priceChan chan<- string) {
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
	u.RawQuery = q.Encode()

	wsURL := u.String()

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
					Total     interface{}              `json:"total"`
					Items     []map[string]interface{} `json:"items"`
					Workspace string                   `json:"workspace"`
				}
				if err := json.Unmarshal(msg.Payload, &payload); err == nil {
					// Pole display is exclusively for the Bar & Grill workspace.
					// STRICT guard: only events explicitly tagged BAR_GRILL are accepted.
					// Untagged events and other workspaces never reach the physical rear display.
					if !isBarGrillWorkspace(payload.Workspace) {
						log.Printf("[PoleDisplay] Ignoring CFD_CART_UPDATE from workspace %q (pole display is BAR_GRILL only)", payload.Workspace)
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

// poleDisplayCells is the number of digit cells on the rear LED (decimal points
// are lit on an existing cell and do not occupy one).
const poleDisplayCells = 8

// padPoleDisplay formats a price for the rear LED: thousands separators removed,
// left-padded with spaces so the string fills all 8 digit cells (e.g. "285.60" ->
// "   285.60"), and terminated with CR to close the ESC Q A entry. Every cell is
// rewritten, so digits of the previous value cannot bleed through.
func padPoleDisplay(price string) string {
	s := strings.ReplaceAll(strings.TrimSpace(price), ",", "")
	cells := len(strings.ReplaceAll(s, ".", ""))
	if cells < poleDisplayCells {
		s = strings.Repeat(" ", poleDisplayCells-cells) + s
	}
	return s + "\r"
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
		logWriter = io.MultiWriter(os.Stdout, logFile)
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

	priceChan := startKioskWorker()
	go startCFDWebSocketListener(config.TunnelURL, priceChan)
	go startProxyWebSocketListener(config.TunnelURL, config)

	launchURL := config.TunnelURL
	if strings.Contains(launchURL, "?") {
		launchURL += "&is_epos=1"
	} else {
		launchURL += "/?is_epos=1"
	}

	cmd := newHiddenCmd("cmd", "/c", "start", "chrome", "--app="+launchURL, "--start-fullscreen")
	if err := cmd.Run(); err != nil {
		newHiddenCmd("cmd", "/c", "start", "msedge", "--app="+launchURL, "--start-fullscreen").Run()
	}

	select {}
}
