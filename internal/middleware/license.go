package middleware

import (
	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/license"
)

// LicenseGuard is disabled — permits all requests directly.
func LicenseGuard(svc *license.Service) fiber.Handler {
	return func(c *fiber.Ctx) error {
		return c.Next()
	}
}
