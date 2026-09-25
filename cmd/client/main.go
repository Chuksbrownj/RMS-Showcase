package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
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
			exePath := filepath.Join(filepath.Dir(os.Args[0]), "epos_rear_display.exe")
			if _, err := os.Stat(exePath); os.IsNotExist(err) {
				exePath = "epos_rear_display.exe"
			}
			log.Printf("Writing to pole display: %s", price)
			cmd := newHiddenCmd(exePath, price)
			err := cmd.Run()
			if err != nil {
				log.Printf("Pole display writer error: %v", err)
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
					Total interface{} `json:"total"`
				}
				if err := json.Unmarshal(msg.Payload, &payload); err == nil {
					var totalStr string
					switch v := payload.Total.(type) {
					case float64:
						totalStr = fmt.Sprintf("%.2f", v)
					case string:
						totalStr = v
					}

					if totalStr != "" {
						priceChan <- totalStr
					}
				}
			}
		}
		time.Sleep(5 * time.Second)
	}
}

func main() {
	configDir, err := os.UserConfigDir()
	if err != nil {
		configDir = os.TempDir()
	}

	appConfigDir := filepath.Join(configDir, "RMSClient")
	appConfigPath := filepath.Join(appConfigDir, "client_config.json")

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

	cmd := newHiddenCmd("cmd", "/c", "start", "chrome", "--app="+config.TunnelURL, "--start-fullscreen")
	if err := cmd.Run(); err != nil {
		newHiddenCmd("cmd", "/c", "start", "msedge", "--app="+config.TunnelURL, "--start-fullscreen").Run()
	}

	select {}
}
