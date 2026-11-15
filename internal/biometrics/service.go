package biometrics

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

type Event struct {
	Event          string `json:"event"`
	Name           string `json:"name"`
	TemplateBase64 string `json:"template_base64"`
	ID             int    `json:"id"`
	Score          int    `json:"score"`
	Timestamp      string `json:"timestamp"`
}

type Template struct {
	ID             int    `json:"id"`
	Name           string `json:"name"`
	TemplateBase64 string `json:"template_base64"`
}

type Service struct {
	db      database.DB
	exePath string
}

func NewService(db database.DB, projectRoot string) *Service {
	// Robustly locate the executable
	exePathStr := ""
	if envPath := os.Getenv("ZK9500_EXE"); envPath != "" {
		if _, statErr := os.Stat(envPath); statErr == nil {
			exePathStr = envPath
		}
	}

	if exePathStr == "" {
		exeSelf, err := os.Executable()
		var exeDir string
		if err == nil {
			exeDir = filepath.Dir(exeSelf)
		}

		candidates := []string{
			filepath.Join(os.TempDir(), "rms-binaries", "zk9500"),
			filepath.Join(os.TempDir(), "rms_bin", "zk9500"),
			filepath.Join(os.Getenv("APPDATA"), "RMSClient", "binaries", "zk9500"),
			filepath.Join(projectRoot, "zk900-win-test-full", "zk9500-win-test-full"),
			filepath.Join(exeDir, "zk900-win-test-full", "zk9500-win-test-full"),
			filepath.Join(projectRoot, "cmd", "native", "binaries", "zk9500"),
			filepath.Join(projectRoot, "cmd", "client", "binaries", "zk9500"),
			filepath.Join(exeDir, "binaries", "zk9500"),
			filepath.Join(projectRoot, "..", "zk900-win-test-full", "zk9500-win-test-full"),
			filepath.Join(exeDir, "..", "zk900-win-test-full", "zk9500-win-test-full"),
		}

		for _, cand := range candidates {
			testPath := filepath.Join(cand, "zk9500-attendance.exe")
			if _, statErr := os.Stat(testPath); statErr == nil {
				exePathStr = testPath
				break
			}
		}
	}

	if exePathStr == "" {
		// Fallback to the default if not found
		exePathStr = filepath.Join(projectRoot, "zk900-win-test-full", "zk9500-win-test-full", "zk9500-attendance.exe")
	}

	log.Printf("[BIOMETRICS] Using scanner bridge binary: %s", exePathStr)

	return &Service{
		db:      db,
		exePath: exePathStr,
	}
}

// Enroll calls the executable to enroll a new fingerprint and returns the template.
// The EXE does 3 scans × 10s each, so we allow 90s total before giving up.
func (s *Service) Enroll(name string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, s.exePath, "enroll", name)
	// CREATE_NO_WINDOW keeps the console-subsystem scanner CLI from flashing a
	// window over the POS UI on every enrollment.
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
	cmd.Dir = filepath.Dir(s.exePath) // CRITICAL: Run in the directory of the exe so it finds ZKFPSensors/
	
	var stdout bytes.Buffer
	var stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	
	log.Printf("[BIOMETRICS] Calling: %s enroll %s", s.exePath, name)
	if err := cmd.Run(); err != nil {
		stderrStr := stderr.String()
		log.Printf("[BIOMETRICS] EXE stderr: %s", stderrStr)
		if ctx.Err() == context.DeadlineExceeded {
			return "", fmt.Errorf("SCANNER_TIMEOUT: enrollment timed out — no finger detected in 90s")
		}
		// Exit code 1 from the EXE typically means the finger wasn't placed in time
		if exitErr, ok := err.(*exec.ExitError); ok && exitErr.ExitCode() == 1 {
			return "", fmt.Errorf("SCANNER_NO_FINGER: finger not detected — ensure hand is firmly on the ZKTeco sensor")
		}
		return "", fmt.Errorf("enrollment failed (exe error): %w", err)
	}
	
	var ev Event
	jsonBytes, err := extractJSON(stdout.Bytes())
	if err != nil {
		return "", fmt.Errorf("failed to extract JSON from SDK output: %w, raw output: %s", err, string(stdout.Bytes()))
	}
	
	if err := json.Unmarshal(jsonBytes, &ev); err != nil {
		return "", fmt.Errorf("failed to parse enrollment response: %w", err)
	}
	
	if ev.Event != "enrolled" {
		return "", fmt.Errorf("unexpected event: %s", ev.Event)
	}
	
	return ev.TemplateBase64, nil
}

// Identify sends all stored templates to the executable and waits for a match.
func (s *Service) Identify() (*models.StaffEmployee, error) {
	return s.identifyMatching(nil)
}

// IdentifyExcluding performs a live scan and matches it against every enrolled
// template EXCEPT the ones belonging to excludeStaffID.
//
// This is what proves a fingerprint is not already claimed by somebody else:
// the scanner's own matcher is the only authority on "is this the same finger",
// so enrollment asks for one confirming scan and refuses the registration if it
// comes back as another staff member.
func (s *Service) IdentifyExcluding(excludeStaffID string) (*models.StaffEmployee, error) {
	excludeStaffID = strings.TrimSpace(excludeStaffID)
	if excludeStaffID == "" {
		return nil, fmt.Errorf("IdentifyExcluding: staff id is required")
	}
	return s.identifyMatching(func(st models.StaffEmployee) bool {
		return st.ID != excludeStaffID
	})
}

// identifyMatching runs the identify bridge command over the staff whose
// templates pass include (nil = everybody) and resolves the match back to a
// staff record.
func (s *Service) identifyMatching(include func(models.StaffEmployee) bool) (*models.StaffEmployee, error) {
	// 1. Get all staff
	staffList, err := s.db.ListStaff()
	if err != nil {
		return nil, fmt.Errorf("failed to list staff: %w", err)
	}
	
	// 2. Build templates JSON
	var templates []Template
	var candidates []models.StaffEmployee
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
			log.Printf("[BIOMETRICS] Skipping invalid fingerprint template for staff %s (%s)", st.ID, st.Name)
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
		templates = append(templates, Template{
			ID:             slotID,
			Name:           st.Name,
			TemplateBase64: tpl,
		})
		candidates = append(candidates, st)
		slotIDs = append(slotIDs, slotID)
	}
	
	if len(templates) == 0 {
		return nil, fmt.Errorf("no fingerprint templates enrolled in the system")
	}
	
	inputJSON, err := json.Marshal(templates)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal templates: %w", err)
	}
	
	// 3. Call executable
	cmd := exec.Command(s.exePath, "identify", "-")
	// CREATE_NO_WINDOW keeps the console-subsystem scanner CLI from flashing a
	// window over the POS UI on every fingerprint scan.
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
	cmd.Dir = filepath.Dir(s.exePath) // CRITICAL: Run in the directory of the exe so it finds ZKFPSensors/
	
	cmd.Stdin = bytes.NewReader(inputJSON)
	var stdout bytes.Buffer
	var stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	
	log.Printf("[BIOMETRICS] Calling: %s identify -", s.exePath)
	if err := cmd.Run(); err != nil {
		stderrStr := stderr.String()
		log.Printf("[BIOMETRICS] EXE Error output: %s", stderrStr)
		
		if exitError, ok := err.(*exec.ExitError); ok && exitError.ExitCode() == 1 {
			// Check if stderr contains a "[FAIL]" message. If so, it's an error, not a NO_MATCH.
			if strings.Contains(stderrStr, "[FAIL]") {
				return nil, fmt.Errorf("hardware error: %s", strings.TrimSpace(stderrStr))
			}
			
			// Otherwise, it might be a genuine NO_MATCH.
			return nil, fmt.Errorf("NO_MATCH")
		}
		
		return nil, fmt.Errorf("identification failed: %w", err)
	}
	
	// 4. Parse result
	var ev Event
	jsonBytes, err := extractJSON(stdout.Bytes())
	if err != nil {
		return nil, fmt.Errorf("failed to extract JSON from SDK output: %w, raw output: %s", err, string(stdout.Bytes()))
	}
	
	if err := json.Unmarshal(jsonBytes, &ev); err != nil {
		return nil, fmt.Errorf("failed to parse identify response: %w", err)
	}
	
	if ev.Event != "identified" {
		return nil, fmt.Errorf("unexpected event: %s", ev.Event)
	}
	
	// 5. Find matched staff
	for i, st := range candidates {
		if slotIDs[i] == ev.ID || (st.FingerprintID > 0 && st.FingerprintID == ev.ID) {
			return &st, nil
		}
	}
	
	return nil, fmt.Errorf("identified ID %d not found in database", ev.ID)
}

// extractJSON finds the first '{' and the last '}' in the output and extracts
// everything in between. This ignores non-JSON diagnostic logs from ZKTeco DLLs
// even if they are interleaved without newlines.
func extractJSON(out []byte) ([]byte, error) {
	s := string(out)
	start := strings.Index(s, "{")
	end := strings.LastIndex(s, "}")
	if start != -1 && end != -1 && end > start {
		return []byte(s[start : end+1]), nil
	}
	return nil, fmt.Errorf("no JSON object found")
}
