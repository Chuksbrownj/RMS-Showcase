package printer

import (
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// DiscoveredPrinter represents a printer found on any transport.
type DiscoveredPrinter struct {
	Name       string `json:"name"`
	Transport  string `json:"transport"` // USB, WiFi, Bluetooth, LAN
	Address    string `json:"address"`   // IP, COM port, or device path
	Port       int    `json:"port,omitempty"`
	IsDefault  bool   `json:"is_default,omitempty"`
	VendorID   string `json:"vendor_id,omitempty"`
	ProductID  string `json:"product_id,omitempty"`
}

// DiscoverAll scans all transports and returns found printers.
func DiscoverAll() []DiscoveredPrinter {
	var mu sync.Mutex
	var printers []DiscoveredPrinter

	var wg sync.WaitGroup

	// 1. USB printers (Windows spooler / Linux /dev/usb/lp0)
	wg.Add(1)
	go func() {
		defer wg.Done()
		usb := discoverUSBPrinters()
		mu.Lock()
		printers = append(printers, usb...)
		mu.Unlock()
	}()

	// 2. Network/WiFi printers (scan local subnet for port 9100)
	wg.Add(1)
	go func() {
		defer wg.Done()
		lan := discoverNetworkPrinters()
		mu.Lock()
		printers = append(printers, lan...)
		mu.Unlock()
	}()

	// 3. Bluetooth printers (Windows paired devices)
	wg.Add(1)
	go func() {
		defer wg.Done()
		bt := discoverBluetoothPrinters()
		mu.Lock()
		printers = append(printers, bt...)
		mu.Unlock()
	}()

	wg.Wait()
	return printers
}

// discoverUSBPrinters finds USB-connected thermal printers.
func discoverUSBPrinters() []DiscoveredPrinter {
	var printers []DiscoveredPrinter

	if runtime.GOOS == "windows" {
		// Use Windows spooler to find USB printers
		names, err := ListWindowsPrinters()
		if err != nil {
			log.Printf("[DISCOVERY] Windows printer list failed: %v", err)
			return printers
		}
		for _, name := range names {
			printers = append(printers, DiscoveredPrinter{
				Name:      name,
				Transport: "USB",
				Address:   name,
			})
		}
	} else {
		// Linux: check common USB printer device paths
		usbPaths := []string{"/dev/usb/lp0", "/dev/usb/lp1", "/dev/usb/lp2"}
		for _, path := range usbPaths {
			if _, err := os.Stat(path); err == nil {
				printers = append(printers, DiscoveredPrinter{
					Name:      fmt.Sprintf("USB Printer (%s)", path),
					Transport: "USB",
					Address:   path,
				})
			}
		}
	}

	return printers
}

// discoverNetworkPrinters scans the local subnet for ESC/POS printers on port 9100.
func discoverNetworkPrinters() []DiscoveredPrinter {
	var printers []DiscoveredPrinter

	// Get local IP to determine subnet
	localIP := getLocalIP()
	if localIP == "" {
		log.Printf("[DISCOVERY] Cannot determine local IP for network scan")
		return printers
	}

	// Parse subnet: e.g., 192.168.1.105 → scan 192.168.1.0/24
	parts := strings.Split(localIP, ".")
	if len(parts) != 4 {
		return printers
	}
	subnet := fmt.Sprintf("%s.%s.%s", parts[0], parts[1], parts[2])

	// Scan common printer ports: 9100 (raw), 631 (IPP), 515 (LPR)
	ports := []int{9100, 631, 515}
	var mu sync.Mutex
	var wg sync.WaitGroup

	// Scan first 50 IPs in subnet (fast scan)
	limit := 50
	for i := 1; i <= limit; i++ {
		ip := fmt.Sprintf("%s.%d", subnet, i)
		if ip == localIP {
			continue // skip self
		}

		for _, port := range ports {
			wg.Add(1)
			go func(ip string, port int) {
				defer wg.Done()
				if isPortOpen(ip, port, 800*time.Millisecond) {
					name := fmt.Sprintf("Network Printer (%s:%d)", ip, port)
					mu.Lock()
					printers = append(printers, DiscoveredPrinter{
						Name:      name,
						Transport: "LAN",
						Address:   ip,
						Port:      port,
					})
					mu.Unlock()
				}
			}(ip, port)
		}
	}
	wg.Wait()

	return printers
}

// discoverBluetoothPrinters finds paired Bluetooth printers.
func discoverBluetoothPrinters() []DiscoveredPrinter {
	var printers []DiscoveredPrinter

	if runtime.GOOS != "windows" {
		return printers
	}

	// Use Windows PowerShell to query paired Bluetooth devices
	cmd := exec.Command("powershell", "-WindowStyle", "Hidden", "-Command",
		`Get-PnpDevice -Class Bluetooth -Status OK | Select-Object -Property FriendlyName, InstanceId | ConvertTo-Json`)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
	out, err := cmd.Output()
	if err != nil {
		log.Printf("[DISCOVERY] Bluetooth scan failed: %v", err)
		return printers
	}

	output := string(out)
	// Simple JSON parsing for device names
	for _, line := range strings.Split(output, "\n") {
		line = strings.TrimSpace(line)
		if strings.Contains(line, "FriendlyName") {
			parts := strings.SplitN(line, ":", 2)
			if len(parts) == 2 {
				name := strings.Trim(strings.TrimSpace(parts[1]), `",`)
				if name != "" && isThermalPrinter(strings.ToLower(name)) {
					printers = append(printers, DiscoveredPrinter{
						Name:      name,
						Transport: "Bluetooth",
						Address:   name,
					})
				}
			}
		}
	}

	// Also check COM ports for Bluetooth serial printers
	comPorts := []string{"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8"}
	for _, port := range comPorts {
		modeCmd := exec.Command("mode", port)
		modeCmd.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: 0x08000000, // CREATE_NO_WINDOW
		}
		if _, err := modeCmd.Output(); err == nil {
			printers = append(printers, DiscoveredPrinter{
				Name:      fmt.Sprintf("Bluetooth Serial (%s)", port),
				Transport: "Bluetooth",
				Address:   port,
			})
		}
	}

	return printers
}

// AutoConfigure tries all transports to find and connect to a printer.
// Returns the best printer found, or error if nothing works.
func AutoConfigure() (*DiscoveredPrinter, error) {
	discovered := DiscoverAll()
	if len(discovered) == 0 {
		return nil, fmt.Errorf("no printers found on any transport (USB, WiFi, Bluetooth, LAN)")
	}

	// Priority: USB > WiFi > Bluetooth > LAN
	for _, transport := range []string{"USB", "WiFi", "Bluetooth", "LAN"} {
		for _, p := range discovered {
			if p.Transport == transport {
				// Test if printer is actually reachable
				if testPrinterReachable(&p) {
					log.Printf("[DISCOVERY] Auto-configured: %s (%s) at %s", p.Name, p.Transport, p.Address)
					return &p, nil
				}
			}
		}
	}

	// If none passed reachability test, return first one anyway
	return &discovered[0], nil
}

// testPrinterReachable checks if a discovered printer is actually reachable.
func testPrinterReachable(p *DiscoveredPrinter) bool {
	switch p.Transport {
	case "USB":
		// USB printers are always reachable if listed
		return true
	case "LAN", "WiFi":
		// Try connecting to the port
		conn, err := net.DialTimeout("tcp", net.JoinHostPort(p.Address, strconv.Itoa(p.Port)), 2*time.Second)
		if err != nil {
			return false
		}
		conn.Close()
		return true
	case "Bluetooth":
		// Bluetooth printers are reachable if paired
		return true
	default:
		return false
	}
}

// getLocalIP returns the first non-loopback IPv4 address.
func getLocalIP() string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return ""
	}
	for _, addr := range addrs {
		if ipNet, ok := addr.(*net.IPNet); ok && !ipNet.IP.IsLoopback() {
			if ipNet.IP.To4() != nil {
				return ipNet.IP.String()
			}
		}
	}
	return ""
}

// isPortOpen checks if a TCP port is open on the given host.
func isPortOpen(host string, port int, timeout time.Duration) bool {
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	conn, err := net.DialTimeout("tcp", addr, timeout)
	if err != nil {
		return false
	}
	conn.Close()
	return true
}

// isThermalPrinter returns true if the printer name looks like a thermal/POS printer.
func isThermalPrinter(name string) bool {
	brands := []string{
		"xprinter", "epson", "star", "citizen", "bixolon", "zebra",
		"tm-", "tsp", "sp-", "pos", "thermal", "receipt", "80mm", "58mm",
		"xp-", "tm-t", "tm-p", "star tsp", "star micronics",
	}
	for _, brand := range brands {
		if strings.Contains(name, brand) {
			return true
		}
	}
	return false
}
