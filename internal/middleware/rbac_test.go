package middleware

import (
	"net/http/httptest"
	"testing"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/models"
)

func newTestApp() *fiber.App {
	return fiber.New(fiber.Config{
		ErrorHandler: func(c *fiber.Ctx, err error) error {
			code := fiber.StatusInternalServerError
			if e, ok := err.(*fiber.Error); ok {
				code = e.Code
			}
			return c.Status(code).JSON(fiber.Map{"error": err.Error()})
		},
	})
}

// okHandler is the terminal handler that returns 200 OK.
func okHandler(c *fiber.Ctx) error {
	return c.JSON(fiber.Map{"status": "ok"})
}

func TestRequireRole_Allowed(t *testing.T) {
	app := newTestApp()

	setRole := func(role string) fiber.Handler {
		return func(c *fiber.Ctx) error {
			c.Locals("user_role", role)
			return c.Next()
		}
	}

	app.Get("/test", setRole(string(models.RoleAdmin)), RequireRole(models.RoleAdmin, models.RoleManager), okHandler)

	req := httptest.NewRequest("GET", "/test", nil)
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	if resp.StatusCode != fiber.StatusOK {
		t.Errorf("expected 200, got %d", resp.StatusCode)
	}
}

func TestRequireRole_Forbidden(t *testing.T) {
	app := newTestApp()

	setRole := func(role string) fiber.Handler {
		return func(c *fiber.Ctx) error {
			c.Locals("user_role", role)
			return c.Next()
		}
	}

	app.Get("/test", setRole(string(models.RoleWaiter)), RequireRole(models.RoleAdmin), okHandler)

	req := httptest.NewRequest("GET", "/test", nil)
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	if resp.StatusCode != fiber.StatusForbidden {
		t.Errorf("expected 403, got %d", resp.StatusCode)
	}
}

func TestRequireRole_Unauthorized(t *testing.T) {
	app := newTestApp()
	app.Get("/test", RequireRole(models.RoleAdmin), okHandler)

	req := httptest.NewRequest("GET", "/test", nil)
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	if resp.StatusCode != fiber.StatusUnauthorized {
		t.Errorf("expected 401, got %d", resp.StatusCode)
	}
}

func TestRequireRole_MultipleRoles(t *testing.T) {
	app := newTestApp()

	setRole := func(role string) fiber.Handler {
		return func(c *fiber.Ctx) error {
			c.Locals("user_role", role)
			return c.Next()
		}
	}

	app.Get("/test", setRole(string(models.RoleManager)), RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter), okHandler)

	req := httptest.NewRequest("GET", "/test", nil)
	resp, err := app.Test(req, -1)
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	if resp.StatusCode != fiber.StatusOK {
		t.Errorf("expected 200, got %d", resp.StatusCode)
	}
}
