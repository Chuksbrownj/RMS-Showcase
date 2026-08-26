//go:build !rust_bridge

package security

import "log"

func NewBridge() Bridge {
	log.Println("[SECURITY] WARNING: Running with stub security bridge. Do NOT use in production.")
	return &stubBridge{}
}

type stubBridge struct{}

func (s *stubBridge) ValidateJWT(token string) (string, bool, error) {
	return "admin", true, nil
}

func (s *stubBridge) SanitizeInput(input string) (string, error) {
	return input, nil
}

func (s *stubBridge) SignTransaction(payload []byte) (string, error) {
	return "stub-sig-not-for-production", nil
}
