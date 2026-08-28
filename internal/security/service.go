package security

import (
	"errors"
	"strings"

	"github.com/officialmsc/rms/internal/models"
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
	normalized, err := normalizeRole(role)
	if err != nil {
		return "", err
	}
	return string(normalized), nil
}

func normalizeRole(raw string) (models.Role, error) {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "ADMIN", "ADMINISTRATOR", "SUPERADMIN":
		return models.RoleAdmin, nil
	case "MANAGER":
		return models.RoleManager, nil
	case "WAITER":
		return models.RoleWaiter, nil
	case "CHEF", "BARTENDER", "CHEF_BARTENDER":
		return models.RoleChefBartender, nil
	default:
		return "", errors.New("token contains an unsupported role")
	}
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
