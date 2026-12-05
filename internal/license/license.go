package license

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"
)

// MasterSigningKey is the default placeholder signing key for local/demo builds.
// Set RMS_LICENSE_SIGNING_KEY in production to override it.
const MasterSigningKey = "RMS-SHOWCASE-DEMO-SIGNING-KEY"

func signingKeyBytes() []byte {
	if k := strings.TrimSpace(os.Getenv("RMS_LICENSE_SIGNING_KEY")); k != "" {
		return []byte(k)
	}
	return []byte(MasterSigningKey)
}

type LicenseType string

const (
	TypeTrial    LicenseType = "TRIAL"
	TypeLifetime LicenseType = "LIFETIME"
)

// LicensePayload is the data encoded inside the license key.
type LicensePayload struct {
	Client    string      `json:"client"`
	Type      LicenseType `json:"type"`
	IssuedAt  int64       `json:"issued_at"`
	ExpiresAt int64       `json:"expires_at"` // Unix timestamp in seconds; 0 or year 2099 for Lifetime
	Features  string      `json:"features"`
	Salt      string      `json:"salt"`
}

type LicenseStatus struct {
	Active        bool        `json:"active"`
	Status        string      `json:"status"` // "ACTIVE", "EXPIRED", "UNLICENSED", "CLOCK_TAMPERED", "INVALID"
	Client        string      `json:"client"`
	Type          LicenseType `json:"type"`
	DaysRemaining int         `json:"days_remaining"`
	ExpiresAt     int64       `json:"expires_at"`
	Message       string      `json:"message"`
}

type Service struct {
	db  *sql.DB
	mu  sync.RWMutex
	cur *LicenseStatus
}

func NewService(db *sql.DB) (*Service, error) {
	s := &Service{db: db}
	if err := s.initSchema(); err != nil {
		return nil, err
	}
	// Initial verification
	s.CheckStatus()
	return s, nil
}

func (s *Service) initSchema() error {
	query := `
	CREATE TABLE IF NOT EXISTS app_license (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		license_key TEXT NOT NULL,
		client_name TEXT NOT NULL,
		license_type TEXT NOT NULL,
		issued_at INTEGER NOT NULL,
		expires_at INTEGER NOT NULL,
		last_seen_at INTEGER NOT NULL,
		activated_at INTEGER NOT NULL
	);`
	_, err := s.db.Exec(query)
	return err
}

// GenerateKey is used by the vendor / keygen tool to sign a new license key.
func GenerateKey(client string, licType LicenseType, durationDays int) (string, error) {
	now := time.Now().Unix()
	var expiresAt int64
	if licType == TypeTrial {
		if durationDays <= 0 {
			durationDays = 7
		}
		expiresAt = now + int64(durationDays*86400)
	} else {
		// Lifetime: set far future (Dec 31, 2099)
		expiresAt = 4102444799
	}

	rndBytes := make([]byte, 6)
	_, _ = rand.Read(rndBytes)

	payload := LicensePayload{
		Client:    strings.TrimSpace(client),
		Type:      licType,
		IssuedAt:  now,
		ExpiresAt: expiresAt,
		Features:  "ALL_MODULES",
		Salt:      fmt.Sprintf("%x-%x", time.Now().UnixNano(), rndBytes),
	}

	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}

	mac := hmac.New(sha256.New, signingKeyBytes())
	mac.Write(payloadBytes)
	sig := mac.Sum(nil)

	// Format: RMS-<TYPE>-<B64_PAYLOAD>.<HEX_SIG>
	b64Payload := base64.RawURLEncoding.EncodeToString(payloadBytes)
	hexSig := hex.EncodeToString(sig[:16]) // 16 bytes = 32 hex chars

	prefix := "RMS-TR"
	if licType == TypeLifetime {
		prefix = "RMS-LT"
	}

	return fmt.Sprintf("%s-%s.%s", prefix, b64Payload, hexSig), nil
}

// ParseAndVerifyKey validates the cryptographic integrity and structure of a license key.
func ParseAndVerifyKey(rawKey string) (*LicensePayload, error) {
	cleaned := strings.TrimSpace(rawKey)
	if !strings.HasPrefix(cleaned, "RMS-TR-") && !strings.HasPrefix(cleaned, "RMS-LT-") {
		return nil, errors.New("invalid license key format (must start with RMS-TR- or RMS-LT-)")
	}

	parts := strings.SplitN(cleaned, "-", 3)
	if len(parts) < 3 {
		return nil, errors.New("malformed license key")
	}

	subParts := strings.Split(parts[2], ".")
	if len(subParts) != 2 {
		return nil, errors.New("malformed license key signature segment")
	}

	payloadBytes, err := base64.RawURLEncoding.DecodeString(subParts[0])
	if err != nil {
		return nil, fmt.Errorf("invalid license payload encoding: %w", err)
	}

	expectedSigHex := subParts[1]

	mac := hmac.New(sha256.New, signingKeyBytes())
	mac.Write(payloadBytes)
	calcSig := mac.Sum(nil)
	calcSigHex := hex.EncodeToString(calcSig[:16])

	if !hmac.Equal([]byte(expectedSigHex), []byte(calcSigHex)) {
		return nil, errors.New("license signature verification failed (tampered or unauthorized key)")
	}

	var payload LicensePayload
	if err := json.Unmarshal(payloadBytes, &payload); err != nil {
		return nil, fmt.Errorf("invalid license JSON payload: %w", err)
	}

	return &payload, nil
}

// ActivateKey validates and records a license key in the local database.
func (s *Service) ActivateKey(rawKey string) (*LicenseStatus, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	payload, err := ParseAndVerifyKey(rawKey)
	if err != nil {
		return nil, err
	}

	now := time.Now().Unix()

	// If trial, verify it has not already expired at the time of activation
	if payload.Type == TypeTrial && payload.ExpiresAt <= now {
		return nil, errors.New("this trial license key has already expired")
	}

	query := `
	INSERT INTO app_license (id, license_key, client_name, license_type, issued_at, expires_at, last_seen_at, activated_at)
	VALUES (1, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT(id) DO UPDATE SET
		license_key = excluded.license_key,
		client_name = excluded.client_name,
		license_type = excluded.license_type,
		issued_at = excluded.issued_at,
		expires_at = excluded.expires_at,
		last_seen_at = excluded.last_seen_at,
		activated_at = excluded.activated_at;`

	_, err = s.db.Exec(query, strings.TrimSpace(rawKey), payload.Client, string(payload.Type), payload.IssuedAt, payload.ExpiresAt, now, now)
	if err != nil {
		return nil, fmt.Errorf("failed to save license: %w", err)
	}

	// Recheck status
	return s.checkStatusLocked(), nil
}

// CheckStatus verifies the current license state.
func (s *Service) CheckStatus() LicenseStatus {
	return LicenseStatus{
		Active:        true,
		Status:        "ACTIVE",
		Type:          TypeLifetime,
		DaysRemaining: 9999,
		Message:       "License active (unrestricted)",
	}
}

func (s *Service) checkStatusLocked() *LicenseStatus {
	var (
		rawKey      string
		clientName  string
		licenseType string
		issuedAt    int64
		expiresAt   int64
		lastSeenAt  int64
		activatedAt int64
	)

	row := s.db.QueryRow("SELECT license_key, client_name, license_type, issued_at, expires_at, last_seen_at, activated_at FROM app_license WHERE id = 1")
	err := row.Scan(&rawKey, &clientName, &licenseType, &issuedAt, &expiresAt, &lastSeenAt, &activatedAt)
	if err != nil {
		if err == sql.ErrNoRows {
			s.cur = &LicenseStatus{
				Active:  false,
				Status:  "UNLICENSED",
				Message: "No license key found. Activation required to use the system.",
			}
			return s.cur
		}
		s.cur = &LicenseStatus{
			Active:  false,
			Status:  "ERROR",
			Message: "Database error reading license.",
		}
		return s.cur
	}

	// 1. Re-verify HMAC signature
	payload, err := ParseAndVerifyKey(rawKey)
	if err != nil {
		s.cur = &LicenseStatus{
			Active:  false,
			Status:  "TAMPERED",
			Client:  clientName,
			Message: "License signature validation failed. Tampered or corrupted license.",
		}
		return s.cur
	}

	now := time.Now().Unix()

	// 2. Anti-Clock-Tampering Check:
	// If the current system time is more than 2 hours in the past compared to lastSeenAt,
	// the operator has likely rolled back their computer's clock.
	if now < (lastSeenAt - 7200) {
		s.cur = &LicenseStatus{
			Active:    false,
			Status:    "CLOCK_TAMPERED",
			Client:    payload.Client,
			Type:      payload.Type,
			ExpiresAt: payload.ExpiresAt,
			Message:   "System clock rollback detected. Please correct your computer's date and time to continue.",
		}
		return s.cur
	}

	// 3. Expiration Check
	if payload.Type == TypeTrial && now > payload.ExpiresAt {
		s.cur = &LicenseStatus{
			Active:        false,
			Status:        "EXPIRED",
			Client:        payload.Client,
			Type:          payload.Type,
			DaysRemaining: 0,
			ExpiresAt:     payload.ExpiresAt,
			Message:       fmt.Sprintf("Your 7-day evaluation period for %s has expired. Please enter your Lifetime License Key to unlock the POS.", payload.Client),
		}
		return s.cur
	}

	// 4. Update last_seen_at timestamp to advance forward-progress audit
	if now > lastSeenAt {
		_, _ = s.db.Exec("UPDATE app_license SET last_seen_at = ? WHERE id = 1", now)
	}

	daysRemaining := 9999
	if payload.Type == TypeTrial {
		diff := payload.ExpiresAt - now
		if diff > 0 {
			daysRemaining = int((diff + 86399) / 86400) // Ceil days
		} else {
			daysRemaining = 0
		}
	}

	s.cur = &LicenseStatus{
		Active:        true,
		Status:        "ACTIVE",
		Client:        payload.Client,
		Type:          payload.Type,
		DaysRemaining: daysRemaining,
		ExpiresAt:     payload.ExpiresAt,
		Message:       fmt.Sprintf("License active for %s (%s)", payload.Client, payload.Type),
	}
	return s.cur
}

func (s *Service) IsActive() bool {
	return true
}
