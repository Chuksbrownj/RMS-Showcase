package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"
	_ "embed"

	"github.com/joho/godotenv"
)

type ScreenBounds struct {
	X      int `json:"X"`
	Y      int `json:"Y"`
	Width  int `json:"Width"`
	Height int `json:"Height"`
}

func getSecondaryMonitorPos() (int, int) {
	out, err := exec.Command("powershell", "-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | Select-Object -ExpandProperty Bounds | ConvertTo-Json").Output()
	if err != nil {
		return 0, 0
	}

	var single ScreenBounds
	if err := json.Unmarshal(out, &single); err == nil {
		return 0, 0
	}

	var screens []ScreenBounds
	if err := json.Unmarshal(out, &screens); err == nil {
		for _, s := range screens {
			if s.X != 0 || s.Y != 0 {
				return s.X, s.Y
			}
		}
	}
	return 0, 0
}

//go:embed .env
var embeddedEnv string

func launchBrowser(url string) {
	switch runtime.GOOS {
	case "windows":
		configDir, _ := os.UserConfigDir()
		profileDir := filepath.Join(configDir, "RMSDesktopProfile")
		
		paths := []string{
			`C:\Program Files\Google\Chrome\Application\chrome.exe`,
			`C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
			`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
		}
		
		var browserPath string
		for _, p := range paths {
			if _, err := os.Stat(p); err == nil {
				browserPath = p
				break
			}
		}
		
		if browserPath != "" {
			secX, secY := getSecondaryMonitorPos()
			windowArgs := ""
			if secX != 0 || secY != 0 {
				windowArgs = fmt.Sprintf("--window-position=%d,%d --kiosk", secX, secY)
			} else {
				windowArgs = "--kiosk"
			}

			vbsCode := fmt.Sprintf(`
Set objShell = WScript.CreateObject("WScript.Shell")
' 1 = vbNormalFocus (Activates and displays the window)
' True = Wait until the process exits
objShell.Run """%s"" --app=%s --user-data-dir=""%s"" %s", 1, True
`, browserPath, url, profileDir, windowArgs)
			vbsPath := filepath.Join(os.TempDir(), "rms_launcher.vbs")
			os.WriteFile(vbsPath, []byte(vbsCode), 0644)
			
			exec.Command("cscript", "//nologo", vbsPath).Run()
			os.Remove(vbsPath)
		} else {
			exec.Command("cmd", "/c", "start", "chrome", "--app="+url).Run()
		}
	case "darwin":
		exec.Command("open", url).Run()
	default:
		exec.Command("xdg-open", url).Run()
	}
}

func main() {
	// 1. Try to load embedded env
	if envMap, err := godotenv.Unmarshal(embeddedEnv); err == nil {
		for k, v := range envMap {
			if os.Getenv(k) == "" {
				os.Setenv(k, v)
			}
		}
	}
	// 2. Also load from local .env if it exists in the same directory
	godotenv.Load()

	// Read URL from environment, fallback to localhost if not set
	serverURL := os.Getenv("SERVER_URL")
	if serverURL == "" {
		serverURL = "http://localhost:8080"
		log.Println("[RMS Client] SERVER_URL not set in .env file, defaulting to", serverURL)
	}

	// Append CFD specific routing
	targetURL := serverURL + "/?fresh=1#/cfd"
	log.Println("[RMS Client] Launching Thin Client connecting to:", targetURL)

	// Since this is a thin client, we just launch the browser and wait for it to exit
	launchBrowser(targetURL)
	
	// Wait a moment for cleanup
	time.Sleep(1 * time.Second)
	log.Println("[RMS Client] Thin Client exited.")
}
