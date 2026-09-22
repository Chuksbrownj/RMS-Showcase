package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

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

	out, err := exec.Command("cscript", "//nologo", tmpScript).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func main() {
	configDir, err := os.UserConfigDir()
	if err != nil {
		configDir = os.TempDir()
	}
	
	appConfigDir := filepath.Join(configDir, "RMSClient")
	appConfigPath := filepath.Join(appConfigDir, "tunnel.txt")
	
	url := ""
	
	// Try to read existing URL
	if data, err := os.ReadFile(appConfigPath); err == nil {
		url = strings.TrimSpace(string(data))
	}
	
	// If no URL exists, prompt the user
	if url == "" {
		url = promptURL()
		
		if url != "" {
			// Ensure it has http prefix
			if !strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://") {
				url = "https://" + url
			}
			
			// Save for next time
			os.MkdirAll(appConfigDir, 0755)
			os.WriteFile(appConfigPath, []byte(url), 0644)
		}
	}
	
	if url == "" {
		// User cancelled or entered nothing, just exit
		return
	}
	
	// Launch Chrome or Edge in App mode (chromeless window)
	cmd := exec.Command("cmd", "/c", "start", "chrome", "--app="+url)
	if err := cmd.Run(); err != nil {
		// Fallback to Microsoft Edge
		exec.Command("cmd", "/c", "start", "msedge", "--app="+url).Run()
	}
}
