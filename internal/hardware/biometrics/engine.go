package biometrics

import (
	"log"
	"time"

	"github.com/officialmsc/rms/internal/auth"
	"github.com/officialmsc/rms/internal/database"
	wshub "github.com/officialmsc/rms/internal/websocket"
	"go.bug.st/serial"
	"github.com/golang-jwt/jwt/v5"
	"strings"
)

type SystemState string

const (
	StateBooting                SystemState = "Booting"
	StateAwaitingFingerPlacement SystemState = "AwaitingFingerPlacement"
	StateProcessingTemplate     SystemState = "ProcessingTemplate"
	StateAccessGranted          SystemState = "AccessGranted"
	StateAccessDenied           SystemState = "AccessDenied"
)

type Engine struct {
	state   SystemState
	db      database.DB
	wsHub   *wshub.Hub
	portName string
	baudRate int
}

func NewEngine(portName string, baudRate int, db database.DB, hub *wshub.Hub) *Engine {
	return &Engine{
		state:    StateBooting,
		db:       db,
		wsHub:    hub,
		portName: portName,
		baudRate: baudRate,
	}
}

func (e *Engine) updateState(newState SystemState) {
	e.state = newState
	log.Printf("[BIOMETRICS] State ➔ %s", e.state)
}

func (e *Engine) Start() {
	if e.portName == "" || e.portName == "none" {
		log.Println("[BIOMETRICS] Hardware scanner disabled (port not set).")
		return
	}

	mode := &serial.Mode{
		BaudRate: e.baudRate,
	}
	port, err := serial.Open(e.portName, mode)
	if err != nil {
		log.Printf("❌ [BIOMETRICS] Failed to open serial port %s: %v", e.portName, err)
		log.Printf("👉 Hint: Ensure the scanner is plugged in and drivers are installed.")
		return
	}
	defer port.Close()

	// Set timeout so read doesn't block forever
	if err := port.SetReadTimeout(time.Second); err != nil {
		log.Printf("[BIOMETRICS] Error setting read timeout: %v", err)
	}

	e.updateState(StateAwaitingFingerPlacement)
	log.Printf("[BIOMETRICS] Successfully bound to hardware channel: %s", e.portName)
	log.Println("[BIOMETRICS] Scanning hardware bus for finger placement inputs...")

	buf := make([]byte, 32)
	for {
		n, err := port.Read(buf)
		if err != nil {
			// Some platforms return EOF on timeout, just continue
			continue
		}
		if n > 0 {
			e.handleHardwarePacket(buf[:n])
		}
	}
}

func (e *Engine) handleHardwarePacket(packet []byte) {
	e.updateState(StateProcessingTemplate)

	// Standard R503/A608 module confirmation packet signature.
	if len(packet) >= 12 && packet[0] == 0xEF && packet[1] == 0x01 {
		confirmationCode := packet[9]

		switch confirmationCode {
		case 0x00:
			// Match found!
			// Page ID is typically in byte 10 (high) and 11 (low)
			fingerprintID := int(packet[10])<<8 | int(packet[11])
			log.Printf("[BIOMETRICS] Match found! Fingerprint ID: %d", fingerprintID)
			e.updateState(StateAccessGranted)
			e.authenticateUser(fingerprintID)

		case 0x09:
			e.updateState(StateAccessDenied)
			log.Println("[SECURITY] Mismatched finger. Print not found in hardware database.")

		case 0x02:
			log.Println("[SENSOR INFO] Sensor surface is empty or no finger detected.")
			e.updateState(StateAwaitingFingerPlacement)

		default:
			e.updateState(StateAccessDenied)
			log.Printf("[ERROR] Sensor hardware error code: 0x%02X", confirmationCode)
		}
	} else {
		log.Println("[BUS ERROR] Invalid packet header. Ignoring malformed data.")
		e.updateState(StateAwaitingFingerPlacement)
	}
}

func (e *Engine) authenticateUser(fingerprintID int) {
	// Query the database for the user with this fingerprint ID
	authStr, err := e.db.AuthenticateByFingerprint(fingerprintID)
	if err != nil {
		log.Printf("[BIOMETRICS] Failed to authenticate user for fingerprint %d: %v", fingerprintID, err)
		return
	}

	// Create JWT
	parts := strings.SplitN(authStr, ":", 2)
	if len(parts) != 2 {
		log.Printf("[BIOMETRICS] Internal auth error mapping string: %s", authStr)
		return
	}
	userID, role := parts[0], parts[1]

	claims := jwt.MapClaims{
		"sub":  userID,
		"name": "Biometric Login",
		"role": role,
		"exp":  time.Now().Add(12 * time.Hour).Unix(),
	}
	tokenObj := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	token, err := tokenObj.SignedString(auth.GetJWTSecret())
	if err != nil {
		log.Printf("[BIOMETRICS] Failed to create JWT: %v", err)
		return
	}

	// Broadcast success via WebSocket to log the tablet in
	msg := map[string]interface{}{
		"token": token,
	}
	e.wsHub.BroadcastBiometricSuccess(msg)
	log.Printf("[BIOMETRICS] User successfully authenticated via hardware scanner.")
	
	// Reset state
	time.Sleep(1 * time.Second)
	e.updateState(StateAwaitingFingerPlacement)
}
