//go:build windows

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	errNoLocalScanner      = errors.New("no local ZKTeco USB scanner detected")
	errNoTemplatesEnrolled = errors.New("no fingerprint templates enrolled in the system")
	errNoMatch             = errors.New("NO_MATCH")

	clientScannerMu   sync.Mutex
	templateCacheMu   sync.Mutex
	templateCacheMem  []clientStaffTemplate
	templateCacheInit bool

	driverInstallMu        sync.Mutex
	driverInstallAttempted bool
)

func isZKTecoKernelDriverInstalled() bool {
	sysRoot := os.Getenv("SystemRoot")
	if sysRoot == "" {
		sysRoot = `C:\Windows`
	}
	_, err := os.Stat(filepath.Join(sysRoot, "System32", "drivers", "libusb0.sys"))
	return err == nil
}

// isLocalZKTecoUSBConnected checks whether a ZKTeco USB device (Vendor ID 1B55)
// is physically plugged into a USB port on this client machine, even if the
// libusb0.sys driver has not yet bound to it.
func isLocalZKTecoUSBConnected() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "pnputil.exe", "/enum-devices", "/connected")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000,
	}
	out, err := cmd.CombinedOutput()
	if err != nil && len(out) == 0 {
		return false
	}
	upper := strings.ToUpper(string(out))
	return strings.Contains(upper, "VID_1B55") || strings.Contains(upper, "ZKTECO") || strings.Contains(upper, "ZK9500")
}

// ensureClientZKTecoDriverInstalled installs the bundled signed ZKTeco USB
// kernel driver (zkusbdevices.inf / libusb0.sys) and System32 SDK runtime DLLs
// if libusb0.sys is missing on this EPOS client PC.
func ensureClientZKTecoDriverInstalled(zkExePath string, allowUACPrompt bool) {
	if isZKTecoKernelDriverInstalled() {
		return
	}

	driverInstallMu.Lock()
	defer driverInstallMu.Unlock()

	if isZKTecoKernelDriverInstalled() {
		return
	}

	zkDir := filepath.Dir(zkExePath)
	infPath := filepath.Join(zkDir, "driver", "zkusbdevices.inf")
	batPath := filepath.Join(zkDir, "driver", "Install-ZKTeco-USB-Driver.bat")

	if _, err := os.Stat(infPath); err == nil {
		// Try direct silent install first (succeeds without prompt if running as Administrator)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		pnpCmd := exec.CommandContext(ctx, "pnputil.exe", "/add-driver", infPath, "/install")
		pnpCmd.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: 0x08000000,
		}
		_ = pnpCmd.Run()
		cancel()
	}

	if isZKTecoKernelDriverInstalled() {
		return
	}

	if !allowUACPrompt && !isLocalZKTecoUSBConnected() {
		return
	}
	if driverInstallAttempted {
		return
	}
	driverInstallAttempted = true

	if _, err := os.Stat(batPath); err == nil {
		log.Printf("[ClientBiometrics] ZKTeco USB driver (libusb0.sys) missing on client PC; launching bundled driver installer: %s", batPath)
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		psArg := fmt.Sprintf("Start-Process -FilePath '%s' -ArgumentList '--silent' -Verb RunAs -WindowStyle Hidden -Wait", strings.ReplaceAll(batPath, "'", "''"))
		elevCmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psArg)
		elevCmd.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: 0x08000000,
		}
		_ = elevCmd.Run()
	}
}

func buildZKCommandEnv(exePath string) []string {
	zkDir := filepath.Dir(exePath)
	sensorsDir := filepath.Join(zkDir, "ZKFPSensors")
	env := os.Environ()
	pathPrefix := zkDir + string(os.PathListSeparator) + sensorsDir + string(os.PathListSeparator)
	foundPath := false
	for i, kv := range env {
		if len(kv) >= 5 && strings.EqualFold(kv[:5], "PATH=") {
			env[i] = "PATH=" + pathPrefix + kv[5:]
			foundPath = true
			break
		}
	}
	if !foundPath {
		env = append(env, "PATH="+pathPrefix)
	}
	return env
}

type clientStaffTemplate struct {
	ID                  string `json:"id"`
	Name                string `json:"name"`
	Role                string `json:"role"`
	Status              string `json:"status"`
	FingerprintID       int    `json:"fingerprintId"`
	FingerprintTemplate string `json:"fingerprint_template"`
}

type zkBridgeEvent struct {
	Event          string `json:"event"`
	Name           string `json:"name"`
	TemplateBase64 string `json:"template_base64"`
	ID             int    `json:"id"`
	Score          int    `json:"score"`
	Timestamp      string `json:"timestamp"`
}

type zkBridgeTemplate struct {
	ID             int    `json:"id"`
	Name           string `json:"name"`
	TemplateBase64 string `json:"template_base64"`
}

func clientTemplateCachePath() string {
	configDir, err := os.UserConfigDir()
	if err != nil || configDir == "" {
		configDir = os.Getenv("APPDATA")
	}
	if configDir == "" {
		configDir = os.TempDir()
	}
	dir := filepath.Join(configDir, "RMSClient")
	_ = os.MkdirAll(dir, 0755)
	return filepath.Join(dir, "biometric_templates_cache.json")
}

func loadLocalTemplateCache() []clientStaffTemplate {
	templateCacheMu.Lock()
	defer templateCacheMu.Unlock()

	if !templateCacheInit {
		templateCacheInit = true
		if raw, err := os.ReadFile(clientTemplateCachePath()); err == nil && len(raw) > 0 {
			var list []clientStaffTemplate
			if json.Unmarshal(raw, &list) == nil {
				templateCacheMem = list
			}
		}
	}
	out := make([]clientStaffTemplate, len(templateCacheMem))
	copy(out, templateCacheMem)
	return out
}

func saveLocalTemplateCache(list []clientStaffTemplate) {
	templateCacheMu.Lock()
	defer templateCacheMu.Unlock()

	templateCacheInit = true
	templateCacheMem = make([]clientStaffTemplate, len(list))
	copy(templateCacheMem, list)

	if data, err := json.MarshalIndent(templateCacheMem, "", "  "); err == nil {
		_ = os.WriteFile(clientTemplateCachePath(), data, 0644)
	}
}

func upsertLocalTemplateCache(entry clientStaffTemplate) {
	if strings.TrimSpace(entry.ID) == "" {
		return
	}
	list := loadLocalTemplateCache()
	found := false
	for i := range list {
		if list[i].ID == entry.ID {
			if entry.Name != "" {
				list[i].Name = entry.Name
			}
			if entry.Role != "" {
				list[i].Role = entry.Role
			}
			if entry.Status != "" {
				list[i].Status = entry.Status
			}
			list[i].FingerprintID = entry.FingerprintID
			list[i].FingerprintTemplate = strings.TrimSpace(entry.FingerprintTemplate)
			found = true
			break
		}
	}
	if !found {
		if entry.Status == "" {
			entry.Status = "active"
		}
		list = append(list, entry)
	}
	saveLocalTemplateCache(list)
}

func clearLocalTemplateCache(staffID string) {
	staffID = strings.TrimSpace(staffID)
	if staffID == "" {
		return
	}
	list := loadLocalTemplateCache()
	changed := false
	for i := range list {
		if list[i].ID == staffID {
			list[i].FingerprintID = 0
			list[i].FingerprintTemplate = ""
			changed = true
		}
	}
	if changed {
		saveLocalTemplateCache(list)
	}
}

func mergeStaffTemplates(remote []clientStaffTemplate, cached []clientStaffTemplate) []clientStaffTemplate {
	if len(remote) == 0 {
		return cached
	}
	byID := make(map[string]clientStaffTemplate, len(cached))
	for _, c := range cached {
		if strings.TrimSpace(c.ID) != "" {
			byID[c.ID] = c
		}
	}

	merged := make([]clientStaffTemplate, 0, len(remote)+len(cached))
	seen := make(map[string]bool, len(remote))
	for _, r := range remote {
		seen[r.ID] = true
		if strings.TrimSpace(r.FingerprintTemplate) == "" {
			if c, ok := byID[r.ID]; ok && strings.TrimSpace(c.FingerprintTemplate) != "" {
				r.FingerprintTemplate = c.FingerprintTemplate
				if r.FingerprintID <= 0 {
					r.FingerprintID = c.FingerprintID
				}
			}
		}
		merged = append(merged, r)
	}
	for _, c := range cached {
		if !seen[c.ID] && strings.TrimSpace(c.FingerprintTemplate) != "" && !strings.EqualFold(c.Status, "deleted") {
			merged = append(merged, c)
		}
	}
	return merged
}

func locateClientZK9500Exe() string {
	find := func() string {
		if envPath := strings.TrimSpace(os.Getenv("ZK9500_EXE")); envPath != "" {
			if _, err := os.Stat(envPath); err == nil {
				dllPath := filepath.Join(filepath.Dir(envPath), "libzkfp.dll")
				if _, dErr := os.Stat(dllPath); dErr == nil {
					return envPath
				}
			}
		}

		exeSelf, _ := os.Executable()
		exeDir := filepath.Dir(exeSelf)
		cwd, _ := os.Getwd()

		candidates := []string{
			filepath.Join(os.Getenv("APPDATA"), "RMSClient", "binaries", "zk9500", "zk9500-attendance.exe"),
			filepath.Join(exeDir, "binaries", "zk9500", "zk9500-attendance.exe"),
			filepath.Join(exeDir, "zk9500", "zk9500-attendance.exe"),
			filepath.Join(os.TempDir(), "rms-binaries", "zk9500", "zk9500-attendance.exe"),
			filepath.Join(cwd, "cmd", "client", "binaries", "zk9500", "zk9500-attendance.exe"),
			filepath.Join(cwd, "cmd", "native", "binaries", "zk9500", "zk9500-attendance.exe"),
		}

		for _, cand := range candidates {
			if _, err := os.Stat(cand); err == nil {
				dllPath := filepath.Join(filepath.Dir(cand), "libzkfp.dll")
				if _, dErr := os.Stat(dllPath); dErr == nil {
					return cand
				}
			}
		}
		return ""
	}

	if p := find(); p != "" {
		return p
	}
	extractEmbeddedBinaries()
	return find()
}

// killStaleZKProcesses ensures no previous zk9500-attendance.exe process is
// still holding an exclusive USB handle to the ZKTeco sensor before a new scan.
func killStaleZKProcesses() {
	killCmd := exec.Command("taskkill", "/F", "/IM", "zk9500-attendance.exe")
	killCmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
	if err := killCmd.Run(); err == nil {
		time.Sleep(150 * time.Millisecond)
	}
}

func isScannerHardwareAbsent(stderrStr string) bool {
	lower := strings.ToLower(stderrStr)
	return strings.Contains(lower, "could not open fingerprint device") ||
		strings.Contains(lower, "no fingerprint sensor") ||
		strings.Contains(lower, "device count is 0") ||
		strings.Contains(lower, "zkfpm_open") ||
		strings.Contains(lower, "zkfpm_init") ||
		strings.Contains(lower, "init failed") ||
		strings.Contains(lower, "open device failed")
}

func extractClientZKJSON(out []byte) ([]byte, error) {
	s := string(out)
	start := strings.Index(s, "{")
	end := strings.LastIndex(s, "}")
	if start != -1 && end != -1 && end > start {
		return []byte(s[start : end+1]), nil
	}
	return nil, fmt.Errorf("no JSON object found")
}

func clientZKEnroll(exePath, staffName string) (string, error) {
	clientScannerMu.Lock()
	defer clientScannerMu.Unlock()

	ensureClientZKTecoDriverInstalled(exePath, true)
	killStaleZKProcesses()

	if strings.TrimSpace(staffName) == "" {
		staffName = "Staff"
	}

	runOnce := func() ([]byte, string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()

		cmd := exec.CommandContext(ctx, exePath, "enroll", staffName)
		cmd.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: 0x08000000, // CREATE_NO_WINDOW
		}
		cmd.Dir = filepath.Dir(exePath)
		cmd.Env = buildZKCommandEnv(exePath)

		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr

		log.Printf("[ClientBiometrics] Calling local scanner: %s enroll %s", exePath, staffName)
		err := cmd.Run()
		if err != nil && ctx.Err() == context.DeadlineExceeded {
			return nil, stderr.String(), context.DeadlineExceeded
		}
		return stdout.Bytes(), stderr.String(), err
	}

	stdoutBytes, stderrStr, err := runOnce()
	if err != nil && isScannerHardwareAbsent(stderrStr) && isLocalZKTecoUSBConnected() {
		log.Printf("[ClientBiometrics] ZKTeco USB device (VID_1B55) is connected locally on client, but SDK open failed (%s); ensuring driver & retrying...", strings.TrimSpace(stderrStr))
		driverInstallMu.Lock()
		driverInstallAttempted = false
		driverInstallMu.Unlock()
		ensureClientZKTecoDriverInstalled(exePath, true)
		killStaleZKProcesses()
		time.Sleep(500 * time.Millisecond)
		stdoutBytes, stderrStr, err = runOnce()
	}

	if err != nil {
		log.Printf("[ClientBiometrics] Enroll stderr: %s", stderrStr)
		if isScannerHardwareAbsent(stderrStr) {
			if isLocalZKTecoUSBConnected() {
				return "", fmt.Errorf("ZKTeco USB scanner is plugged into this Client PC, but the Windows USB driver (libusb0.sys) is not active. Please run Install-ZKTeco-USB-Driver.bat as Administrator and replug the USB scanner.")
			}
			return "", fmt.Errorf("%w: %s", errNoLocalScanner, strings.TrimSpace(stderrStr))
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return "", fmt.Errorf("SCANNER_TIMEOUT: enrollment timed out — no finger detected in 90s")
		}
		if exitErr, ok := err.(*exec.ExitError); ok && exitErr.ExitCode() == 1 {
			return "", fmt.Errorf("SCANNER_NO_FINGER: finger not detected — ensure hand is firmly on the ZKTeco sensor")
		}
		return "", fmt.Errorf("enrollment failed (exe error): %w (%s)", err, strings.TrimSpace(stderrStr))
	}

	jsonBytes, err := extractClientZKJSON(stdoutBytes)
	if err != nil {
		return "", fmt.Errorf("failed to extract JSON from SDK output: %w", err)
	}
	var ev zkBridgeEvent
	if err := json.Unmarshal(jsonBytes, &ev); err != nil {
		return "", fmt.Errorf("failed to parse enrollment response: %w", err)
	}
	if ev.Event != "enrolled" || strings.TrimSpace(ev.TemplateBase64) == "" {
		return "", fmt.Errorf("unexpected enrollment event: %s", ev.Event)
	}
	return strings.TrimSpace(ev.TemplateBase64), nil
}

func clientZKIdentifyMatching(exePath string, staffList []clientStaffTemplate, include func(clientStaffTemplate) bool) (*clientStaffTemplate, error) {
	clientScannerMu.Lock()
	defer clientScannerMu.Unlock()

	var templates []zkBridgeTemplate
	var candidates []clientStaffTemplate
	var slotIDs []int

	usedSlots := make(map[int]bool, len(staffList))
	for _, st := range staffList {
		if st.FingerprintID > 0 {
			usedSlots[st.FingerprintID] = true
		}
	}
	nextFallbackSlot := 10000

	for _, st := range staffList {
		tpl := strings.TrimSpace(st.FingerprintTemplate)
		if tpl == "" || strings.EqualFold(st.Status, "deleted") {
			continue
		}
		if decoded, decErr := base64.StdEncoding.DecodeString(tpl); decErr != nil || len(decoded) == 0 {
			log.Printf("[ClientBiometrics] Skipping invalid fingerprint template for staff %s (%s)", st.ID, st.Name)
			continue
		}
		if include != nil && !include(st) {
			continue
		}
		slotID := st.FingerprintID
		if slotID <= 0 {
			for usedSlots[nextFallbackSlot] {
				nextFallbackSlot++
			}
			slotID = nextFallbackSlot
			usedSlots[slotID] = true
		}
		templates = append(templates, zkBridgeTemplate{
			ID:             slotID,
			Name:           st.Name,
			TemplateBase64: tpl,
		})
		candidates = append(candidates, st)
		slotIDs = append(slotIDs, slotID)
	}

	if len(templates) == 0 {
		return nil, errNoTemplatesEnrolled
	}

	inputJSON, err := json.Marshal(templates)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal templates: %w", err)
	}

	ensureClientZKTecoDriverInstalled(exePath, true)
	killStaleZKProcesses()

	runOnce := func() ([]byte, string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()

		cmd := exec.CommandContext(ctx, exePath, "identify", "-")
		cmd.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: 0x08000000, // CREATE_NO_WINDOW
		}
		cmd.Dir = filepath.Dir(exePath)
		cmd.Env = buildZKCommandEnv(exePath)
		cmd.Stdin = bytes.NewReader(inputJSON)

		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr

		log.Printf("[ClientBiometrics] Calling local scanner: %s identify - (%d templates)", exePath, len(templates))
		err := cmd.Run()
		if err != nil && ctx.Err() == context.DeadlineExceeded {
			return nil, stderr.String(), context.DeadlineExceeded
		}
		return stdout.Bytes(), stderr.String(), err
	}

	stdoutBytes, stderrStr, err := runOnce()
	if err != nil && isScannerHardwareAbsent(stderrStr) && isLocalZKTecoUSBConnected() {
		log.Printf("[ClientBiometrics] ZKTeco USB device (VID_1B55) is connected locally on client, but SDK open failed (%s); ensuring driver & retrying...", strings.TrimSpace(stderrStr))
		driverInstallMu.Lock()
		driverInstallAttempted = false
		driverInstallMu.Unlock()
		ensureClientZKTecoDriverInstalled(exePath, true)
		killStaleZKProcesses()
		time.Sleep(500 * time.Millisecond)
		stdoutBytes, stderrStr, err = runOnce()
	}

	if err != nil {
		log.Printf("[ClientBiometrics] Identify stderr: %s", stderrStr)
		if isScannerHardwareAbsent(stderrStr) {
			if isLocalZKTecoUSBConnected() {
				return nil, fmt.Errorf("ZKTeco USB scanner is plugged into this Client PC, but the Windows USB driver (libusb0.sys) is not active. Please run Install-ZKTeco-USB-Driver.bat as Administrator and replug the USB scanner.")
			}
			return nil, fmt.Errorf("%w: %s", errNoLocalScanner, strings.TrimSpace(stderrStr))
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, fmt.Errorf("Scanner timed out waiting for a fingerprint. Ensure the ZKTeco device is connected and try again.")
		}
		if exitErr, ok := err.(*exec.ExitError); ok && exitErr.ExitCode() == 1 {
			if strings.Contains(stderrStr, "[FAIL]") {
				parts := strings.SplitN(stderrStr, "[FAIL]", 2)
				if len(parts) > 1 {
					return nil, fmt.Errorf("%s", strings.TrimSpace(parts[1]))
				}
				return nil, fmt.Errorf("%s", strings.TrimSpace(stderrStr))
			}
			return nil, errNoMatch
		}
		return nil, fmt.Errorf("identification failed: %w", err)
	}

	jsonBytes, err := extractClientZKJSON(stdoutBytes)
	if err != nil {
		return nil, fmt.Errorf("failed to extract JSON from SDK output: %w", err)
	}
	var ev zkBridgeEvent
	if err := json.Unmarshal(jsonBytes, &ev); err != nil {
		return nil, fmt.Errorf("failed to parse identify response: %w", err)
	}
	if ev.Event != "identified" {
		return nil, errNoMatch
	}

	for i, st := range candidates {
		if slotIDs[i] == ev.ID || (st.FingerprintID > 0 && st.FingerprintID == ev.ID) {
			matched := st
			return &matched, nil
		}
	}
	return nil, errNoMatch
}

// inMemoryZKMatchDuplicate checks whether a newly enrolled templateBase64
// matches any other staff member's stored fingerprint template in memory using
// libzkfp.dll's DB cache (without opening the USB scanner or requiring a 4th scan).
func inMemoryZKMatchDuplicate(dllDir string, newTemplateB64 string, staffList []clientStaffTemplate, excludeStaffID string) *clientStaffTemplate {
	defer func() {
		_ = recover()
	}()

	newBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(newTemplateB64))
	if err != nil || len(newBytes) == 0 {
		return nil
	}

	dllPath := filepath.Join(dllDir, "libzkfp.dll")
	if _, statErr := os.Stat(dllPath); statErr != nil {
		return nil
	}

	// Ensure Windows searches dllDir for libzkfp.dll's dependent DLLs (ZKFPCap.dll, fpslib.dll)
	kernel32 := syscall.NewLazyDLL("kernel32.dll")
	setDllDir := kernel32.NewProc("SetDllDirectoryW")
	if err := setDllDir.Find(); err == nil {
		if dirUTF16, uErr := syscall.UTF16PtrFromString(dllDir); uErr == nil {
			_, _, _ = setDllDir.Call(uintptr(unsafe.Pointer(dirUTF16)))
			defer setDllDir.Call(0)
		}
	}

	dll := syscall.NewLazyDLL(dllPath)
	dbInit := dll.NewProc("ZKFPM_DBInit")
	dbFree := dll.NewProc("ZKFPM_DBFree")
	dbAdd := dll.NewProc("ZKFPM_DBAdd")
	dbIdentify := dll.NewProc("ZKFPM_DBIdentify")

	if err := dbInit.Find(); err != nil {
		return nil
	}
	hDB, _, _ := dbInit.Call()
	if hDB == 0 {
		return nil
	}
	defer dbFree.Call(hDB)

	bySlot := make(map[uint32]clientStaffTemplate)
	var nextSlot uint32 = 1
	added := 0

	for _, st := range staffList {
		if st.ID == excludeStaffID || strings.EqualFold(st.Status, "deleted") {
			continue
		}
		tplStr := strings.TrimSpace(st.FingerprintTemplate)
		if tplStr == "" {
			continue
		}
		tplBytes, decErr := base64.StdEncoding.DecodeString(tplStr)
		if decErr != nil || len(tplBytes) == 0 {
			continue
		}
		slot := nextSlot
		nextSlot++
		rc, _, _ := dbAdd.Call(
			hDB,
			uintptr(slot),
			uintptr(unsafe.Pointer(&tplBytes[0])),
			uintptr(uint32(len(tplBytes))),
		)
		if int32(rc) == 0 {
			bySlot[slot] = st
			added++
		}
	}

	if added == 0 {
		return nil
	}

	var matchedFID uint32
	var score uint32
	rc, _, _ := dbIdentify.Call(
		hDB,
		uintptr(unsafe.Pointer(&newBytes[0])),
		uintptr(uint32(len(newBytes))),
		uintptr(unsafe.Pointer(&matchedFID)),
		uintptr(unsafe.Pointer(&score)),
	)
	if int32(rc) == 0 {
		if matched, ok := bySlot[matchedFID]; ok {
			return &matched
		}
	}
	return nil
}

func clientFingerprintOwner(staffList []clientStaffTemplate, excludeStaffID, template string) (clientStaffTemplate, bool) {
	template = strings.TrimSpace(template)
	if template == "" {
		return clientStaffTemplate{}, false
	}
	for _, other := range staffList {
		if other.ID == excludeStaffID || strings.EqualFold(other.Status, "deleted") {
			continue
		}
		if strings.TrimSpace(other.FingerprintTemplate) == template {
			return other, true
		}
	}
	return clientStaffTemplate{}, false
}

func clientNextFingerprintID(staffList []clientStaffTemplate, excludeStaffID string) int {
	used := make(map[int]bool, len(staffList))
	for _, st := range staffList {
		if st.ID == excludeStaffID || st.FingerprintID <= 0 {
			continue
		}
		used[st.FingerprintID] = true
	}
	for id := 1; id <= 9999; id++ {
		if !used[id] {
			return id
		}
	}
	return 9999
}

func buildBackendURLWithToken(targetURL *url.URL, apiPath string) string {
	u := *targetURL
	u.Path = apiPath
	return u.String()
}

func candidateBackendURLs(backend *BackendConnection) []*url.URL {
	targetURL, _, _ := backend.GetActiveURL()
	if targetURL == nil {
		return nil
	}
	urls := []*url.URL{targetURL}
	// If connected via uj-peer on port 8083 on LAN, also add direct port 8080 as a fallback
	if targetURL.Port() == "8083" && isLocalEndpointHost(targetURL.Hostname()) {
		direct := *targetURL
		direct.Host = net.JoinHostPort(targetURL.Hostname(), "8080")
		direct.RawQuery = ""
		urls = append(urls, &direct)
	}
	return urls
}

func copySafeClientHeaders(dst *http.Request, origReq *http.Request) {
	if origReq == nil {
		return
	}
	for _, hName := range []string{"Authorization", "Cookie", "X-Workspace-ID", "User-Agent"} {
		if v := origReq.Header.Get(hName); v != "" {
			dst.Header.Set(hName, v)
		}
	}
	stripLocalAuthHeaders(dst.Header)
}

func fetchRemoteStaffTemplates(backend *BackendConnection, origReq *http.Request) ([]clientStaffTemplate, bool, error) {
	cached := loadLocalTemplateCache()
	baseURLs := candidateBackendURLs(backend)
	if len(baseURLs) == 0 {
		if len(cached) > 0 {
			return cached, true, nil
		}
		return nil, false, fmt.Errorf("Main Station is offline")
	}

	client := &http.Client{Timeout: 15 * time.Second}
	authHeader := ""
	if origReq != nil {
		authHeader = origReq.Header.Get("Authorization")
	}

	tryDecodeStaff := func(baseURL *url.URL, apiPath string) ([]clientStaffTemplate, bool) {
		endpoint := buildBackendURLWithToken(baseURL, apiPath)
		req, err := http.NewRequest(http.MethodGet, endpoint, nil)
		if err != nil {
			return nil, false
		}
		copySafeClientHeaders(req, origReq)
		req.Header.Set("Accept", "application/json")

		resp, err := client.Do(req)
		if err != nil {
			return nil, false
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return nil, false
		}
		bodyBytes, err := io.ReadAll(resp.Body)
		if err != nil || len(bodyBytes) == 0 {
			return nil, false
		}
		var wrapper struct {
			Staff []clientStaffTemplate `json:"staff"`
		}
		if json.Unmarshal(bodyBytes, &wrapper) == nil && wrapper.Staff != nil {
			return wrapper.Staff, true
		}
		var direct []clientStaffTemplate
		if json.Unmarshal(bodyBytes, &direct) == nil && direct != nil {
			return direct, true
		}
		return nil, false
	}

	for _, baseURL := range baseURLs {
		// 1. Primary endpoint (unfiltered across all workspaces): GET /api/v1/biometrics/templates
		if list, ok := tryDecodeStaff(baseURL, "/api/v1/biometrics/templates"); ok {
			merged := mergeStaffTemplates(list, cached)
			saveLocalTemplateCache(merged)
			return merged, true, nil
		}

		// 2. Public roster fallback (unfiltered across all workspaces): GET /api/v1/auth/staff-roster
		if list, ok := tryDecodeStaff(baseURL, "/api/v1/auth/staff-roster"); ok {
			merged := mergeStaffTemplates(list, cached)
			saveLocalTemplateCache(merged)
			return merged, true, nil
		}

		// 3. Authenticated fallback: GET /api/v1/staff (workspace-scoped when operator is logged in)
		if authHeader != "" {
			if list, ok := tryDecodeStaff(baseURL, "/api/v1/staff"); ok {
				merged := mergeStaffTemplates(list, cached)
				saveLocalTemplateCache(merged)
				return merged, true, nil
			}
		}
	}

	if len(cached) > 0 {
		return cached, true, nil
	}

	return nil, false, fmt.Errorf("could not fetch staff biometric templates from Main Station")
}

func forwardBiometricJSONToBackend(origReq *http.Request, backend *BackendConnection, method string, apiPath string, bodyPayload interface{}) (*http.Response, []byte, error) {
	baseURLs := candidateBackendURLs(backend)
	if len(baseURLs) == 0 {
		return nil, nil, fmt.Errorf("Main Station is offline")
	}

	var bodyBytes []byte
	var err error
	if bodyPayload != nil {
		bodyBytes, err = json.Marshal(bodyPayload)
		if err != nil {
			return nil, nil, err
		}
	}

	timeout := 45 * time.Second
	if strings.HasPrefix(apiPath, "/api/v1/biometrics/enroll/") {
		timeout = 100 * time.Second
	}
	client := &http.Client{Timeout: timeout}
	var lastResp *http.Response
	var lastBytes []byte
	var lastErr error

	for _, baseURL := range baseURLs {
		destURL := buildBackendURLWithToken(baseURL, apiPath)
		var bodyReader io.Reader
		if len(bodyBytes) > 0 {
			bodyReader = bytes.NewReader(bodyBytes)
		}
		req, reqErr := http.NewRequest(method, destURL, bodyReader)
		if reqErr != nil {
			lastErr = reqErr
			continue
		}
		copySafeClientHeaders(req, origReq)
		if len(bodyBytes) > 0 {
			req.Header.Set("Content-Type", "application/json")
			req.ContentLength = int64(len(bodyBytes))
		}
		req.Header.Set("Accept", "application/json")

		resp, doErr := client.Do(req)
		if doErr != nil {
			lastErr = doErr
			continue
		}
		respBytes, _ := io.ReadAll(resp.Body)
		resp.Body.Close()

		lastResp = resp
		lastBytes = respBytes
		lastErr = nil
		if resp.StatusCode < 500 {
			return resp, respBytes, nil
		}
	}

	return lastResp, lastBytes, lastErr
}

func writeBiometricRelayResponse(w http.ResponseWriter, resp *http.Response, body []byte) {
	for k, vs := range resp.Header {
		lower := strings.ToLower(k)
		if lower == "content-length" || lower == "transfer-encoding" || lower == "content-encoding" || lower == "connection" {
			continue
		}
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(body)
}

// handleClientBiometricRequest intercepts biometric enrollment, identification,
// timeclock, and login requests on RMS-Client when a ZKTeco USB scanner is
// connected to the client PC. If no local USB scanner is connected to the
// client PC, it returns false so the reverse proxy forwards the request to the
// Main Station's scanner.
func handleClientBiometricRequest(w http.ResponseWriter, r *http.Request, backend *BackendConnection) bool {
	path := r.URL.Path

	// Always serve GET /api/v1/biometrics/templates with merged remote + local cache
	// so biometricStore.syncFromBackend() on RMS-Client is always accurate.
	if r.Method == http.MethodGet && path == "/api/v1/biometrics/templates" {
		staffList, _, err := fetchRemoteStaffTemplates(backend, r)
		if err != nil {
			return false
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"staff": staffList,
		})
		return true
	}

	// Handle fingerprint removal: clear local cache and forward DELETE to Main Station
	if r.Method == http.MethodDelete && strings.HasPrefix(path, "/api/v1/biometrics/enroll/") {
		staffID := strings.TrimSpace(strings.TrimPrefix(path, "/api/v1/biometrics/enroll/"))
		clearLocalTemplateCache(staffID)
		resp, respBytes, err := forwardBiometricJSONToBackend(r, backend, http.MethodDelete, path, nil)
		if err == nil && resp != nil && resp.StatusCode < 400 {
			writeBiometricRelayResponse(w, resp, respBytes)
			return true
		}
		// Fallback to PUT /api/v1/staff/:id
		zero := 0
		putResp, _, putErr := forwardBiometricJSONToBackend(r, backend, http.MethodPut, "/api/v1/staff/"+staffID, map[string]interface{}{
			"fingerprintId":        zero,
			"fingerprint_template": "",
		})
		if putErr == nil && putResp != nil && putResp.StatusCode < 400 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{"message": "Fingerprint removed"})
			return true
		}
		if resp != nil {
			writeBiometricRelayResponse(w, resp, respBytes)
			return true
		}
		return false
	}

	if r.Method != http.MethodPost {
		return false
	}

	isEnroll := strings.HasPrefix(path, "/api/v1/biometrics/enroll/")
	isIdentify := path == "/api/v1/biometrics/identify"
	isClockInBio := path == "/api/v1/time/clock-in-biometric"
	isLoginBio := path == "/api/v1/auth/login/biometric"

	if !isEnroll && !isIdentify && !isClockInBio && !isLoginBio {
		return false
	}

	zkExe := locateClientZK9500Exe()
	if zkExe == "" {
		log.Printf("[ClientBiometrics] zk9500-attendance.exe not found locally; forwarding %s to Main Station", path)
		return false
	}

	if isEnroll {
		staffID := strings.TrimSpace(strings.TrimPrefix(path, "/api/v1/biometrics/enroll/"))
		if staffID == "" {
			writeJSONError(w, http.StatusBadRequest, "User ID required")
			return true
		}

		staffList, hasTemplates, _ := fetchRemoteStaffTemplates(backend, r)

		var targetUser *clientStaffTemplate
		for i := range staffList {
			if staffList[i].ID == staffID {
				targetUser = &staffList[i]
				break
			}
		}
		if targetUser == nil {
			targetUser = &clientStaffTemplate{
				ID:     staffID,
				Name:   staffID,
				Status: "active",
			}
		}

		templateBase64, enrollErr := clientZKEnroll(zkExe, targetUser.Name)
		if enrollErr != nil {
			if errors.Is(enrollErr, errNoLocalScanner) {
				log.Printf("[ClientBiometrics] No local USB scanner on client (%v); forwarding enrollment to Main Station", enrollErr)
				return false
			}
			errStr := enrollErr.Error()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			if strings.Contains(errStr, "SCANNER_NO_FINGER") {
				_ = json.NewEncoder(w).Encode(map[string]interface{}{
					"error": "Finger not detected. Please place your finger firmly on the ZKTeco scanner and hold still for 2–3 seconds.",
					"code":  "SCANNER_NO_FINGER",
				})
				return true
			}
			if strings.Contains(errStr, "SCANNER_TIMEOUT") {
				_ = json.NewEncoder(w).Encode(map[string]interface{}{
					"error": "Scanner timed out waiting for a fingerprint. Ensure the ZKTeco device is connected and try again.",
					"code":  "SCANNER_TIMEOUT",
				})
				return true
			}
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"error":   "ZKTeco hardware bridge unreachable. Ensure the scanner is connected and the device driver is running.",
				"details": errStr,
			})
			return true
		}

		if hasTemplates {
			if owner, taken := clientFingerprintOwner(staffList, staffID, templateBase64); taken {
				writeJSONError(w, http.StatusConflict, fmt.Sprintf(
					"This fingerprint is already registered to %s. Every staff member must use a different finger — a shared fingerprint lets anyone clock in as that person.",
					strings.TrimSpace(owner.Name),
				))
				return true
			}

			if match := inMemoryZKMatchDuplicate(filepath.Dir(zkExe), templateBase64, staffList, staffID); match != nil {
				writeJSONError(w, http.StatusConflict, fmt.Sprintf(
					"This fingerprint is already registered to %s. Every staff member must use a different finger — a shared fingerprint lets anyone clock in as that person.",
					strings.TrimSpace(match.Name),
				))
				return true
			}
		}

		slotID := targetUser.FingerprintID
		if slotID <= 0 {
			slotID = clientNextFingerprintID(staffList, staffID)
		}

		// Save immediately in local persistent cache so identify/login/clock-in works right away
		upsertLocalTemplateCache(clientStaffTemplate{
			ID:                  staffID,
			Name:                targetUser.Name,
			Role:                targetUser.Role,
			Status:              "active",
			FingerprintID:       slotID,
			FingerprintTemplate: templateBase64,
		})

		resp, respBytes, fwdErr := forwardBiometricJSONToBackend(r, backend, http.MethodPost, path, map[string]interface{}{
			"template_base64":     templateBase64,
			"client_verified_dup": true,
		})
		if fwdErr == nil && resp != nil && resp.StatusCode == http.StatusOK {
			var enrolledResp struct {
				FingerprintID int `json:"fingerprint_id"`
			}
			if json.Unmarshal(respBytes, &enrolledResp) == nil && enrolledResp.FingerprintID > 0 {
				upsertLocalTemplateCache(clientStaffTemplate{
					ID:                  staffID,
					Name:                targetUser.Name,
					Role:                targetUser.Role,
					Status:              "active",
					FingerprintID:       enrolledResp.FingerprintID,
					FingerprintTemplate: templateBase64,
				})
			}
			writeBiometricRelayResponse(w, resp, respBytes)
			return true
		}

		// Fallback if Main Station is running an older server build that tried to open its own scanner on /biometrics/enroll/:id
		putResp, _, putErr := forwardBiometricJSONToBackend(r, backend, http.MethodPut, "/api/v1/staff/"+staffID, map[string]interface{}{
			"fingerprint_template": templateBase64,
			"fingerprintId":        slotID,
		})
		if putErr == nil && putResp != nil && putResp.StatusCode == http.StatusOK {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"message":        "Enrolled successfully",
				"fingerprint_id": slotID,
			})
			return true
		}

		if resp != nil {
			writeBiometricRelayResponse(w, resp, respBytes)
			return true
		}
		writeJSONError(w, http.StatusServiceUnavailable, "Main Station not reachable")
		return true
	}

	// Identify / ClockInBiometric / LoginBiometric
	staffList, _, err := fetchRemoteStaffTemplates(backend, r)
	if err != nil {
		log.Printf("[ClientBiometrics] Could not fetch staff templates (%v); attempting scan with local cache", err)
		staffList = loadLocalTemplateCache()
	}

	matchedStaff, idErr := clientZKIdentifyMatching(zkExe, staffList, nil)
	if idErr != nil {
		if errors.Is(idErr, errNoLocalScanner) {
			log.Printf("[ClientBiometrics] No local USB scanner on client (%v); forwarding %s to Main Station", idErr, path)
			return false
		}
		if errors.Is(idErr, errNoMatch) {
			writeJSONError(w, http.StatusUnauthorized, "Fingerprint not recognized")
			return true
		}
		if errors.Is(idErr, errNoTemplatesEnrolled) {
			writeJSONError(w, http.StatusServiceUnavailable, "No fingerprint templates enrolled in the system")
			return true
		}
		writeJSONError(w, http.StatusServiceUnavailable, idErr.Error())
		return true
	}

	resp, respBytes, fwdErr := forwardBiometricJSONToBackend(r, backend, http.MethodPost, path, map[string]interface{}{
		"staff_id":       matchedStaff.ID,
		"fingerprint_id": matchedStaff.FingerprintID,
	})
	if fwdErr != nil || resp == nil {
		if isIdentify {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"message": "Identified successfully",
				"staff":   matchedStaff,
			})
			return true
		}
		writeJSONError(w, http.StatusServiceUnavailable, "Main Station not reachable")
		return true
	}

	// If Main Station is an older build that tried to open its own hardware scanner on /api/v1/biometrics/identify
	if isIdentify && resp.StatusCode == http.StatusServiceUnavailable {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"message": "Identified successfully",
			"staff":   matchedStaff,
		})
		return true
	}

	writeBiometricRelayResponse(w, resp, respBytes)
	return true
}
