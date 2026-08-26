package security

import (
	"errors"
	"strings"
)

type SecurityService struct {
	bridge Bridge
}

func NewSecurityService(b Bridge) *SecurityService {
	return &SecurityService{bridge: b}
}

func (s *SecurityService) ValidateAndExtractRole(authHeader string) (string, error) {
	token := strings.TrimPrefix(authHeader, "Bearer ")
	if token == "" || token == authHeader {
		return "", errors.New("missing or malformed bearer token")
	}

	role, valid, err := s.bridge.ValidateJWT(token)
	if err != nil {
		return "", err
	}
	if !valid {
		return "", errors.New("invalid token")
	}
	return role, nil
}

func (s *SecurityService) SanitizePayload(raw []byte) ([]byte, error) {
	sanitized, err := s.bridge.SanitizeInput(string(raw))
	if err != nil {
		return nil, err
	}
	return []byte(sanitized), nil
}

func (s *SecurityService) SignTransaction(payload []byte) (string, error) {
	return s.bridge.SignTransaction(payload)
}
