package server

import (
	"github.com/officialmsc/rms/internal/models"
)

// isManagerRole is the set of roles permitted to authorise an override.
func isManagerRole(role models.Role) bool {
	switch role {
	case models.RoleAdmin, models.RoleManager, models.RoleSuperadmin:
		return true
	}
	return false
}
