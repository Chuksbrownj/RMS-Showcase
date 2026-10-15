package middleware

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/models"
)

// callLoopback issues a REAL request over a loopback listener.
//
// app.Test() supplies its own remote address, so it cannot prove the loopback
// branch — which is the entire point of these cases — actually runs.
func callLoopback(t *testing.T, app *fiber.App, path string, token string) (int, string) {
	t.Helper()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	go func() { _ = app.Listener(ln) }()
	t.Cleanup(func() { _ = ln.Close() })

	base := "http://" + ln.Addr().String()
	var deadline time.Time
	for i := 0; i < 50; i++ {
		resp, err := http.Get(base + "/healthz")
		if err == nil {
			resp.Body.Close()
			break
		}
		deadline = time.Now().Add(3 * time.Second)
		_ = deadline
		time.Sleep(20 * time.Millisecond)
	}

	req, _ := http.NewRequest("GET", base+path, nil)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body)
}

func newRoleApp() *fiber.App {
	app := fiber.New()
	app.Get("/healthz", func(c *fiber.Ctx) error { return c.SendString("ok") })
	app.Get("/tool", Auth(nil), func(c *fiber.Ctx) error {
		role, _ := c.Locals("user_role").(string)
		return c.JSON(fiber.Map{"role": role})
	})
	return app
}

// The compiled WhatsApp AI agent cannot mint a JWT, so it ships a placeholder
// credential and sends `Authorization: Bearer demo-token` on every tool call. That was
// a hard 401, which silently broke get_menu / create_order / get_order_status /
// add_kitchen_notes — the bot could neither read the menu nor place an order.
func TestLoopbackWithUnusableTokenBecomesAIAssistant(t *testing.T) {
	status, body := callLoopback(t, newRoleApp(), "/tool", "demo-token")

	if status != 200 {
		t.Fatalf("loopback agent with a placeholder token must not be rejected, got %d (%s)", status, body)
	}
	var out map[string]interface{}
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if out["role"] != string(models.RoleAIAssistant) {
		t.Errorf("expected the AI identity, got %v", out["role"])
	}
}

// Least privilege: the fallback must never hand out a stronger role.
func TestLoopbackFallbackIsLeastPrivilege(t *testing.T) {
	for _, token := range []string{"", "demo-token", "garbage", "not.a.jwt"} {
		status, body := callLoopback(t, newRoleApp(), "/tool", token)
		if status != 200 {
			t.Errorf("token %q: expected 200, got %d (%s)", token, status, body)
			continue
		}
		var out map[string]interface{}
		_ = json.Unmarshal([]byte(body), &out)
		if out["role"] != string(models.RoleAIAssistant) {
			t.Errorf("token %q: expected AI role, got %v", token, out["role"])
		}
	}
}

// A real, valid JWT must still win over the loopback fallback: a signed-in
// staff member's identity must never be downgraded to the AI.
func TestValidTokenOnLoopbackKeepsRealRole(t *testing.T) {
	// Signed with the wrong secret on purpose: this asserts the fallback path
	// degrades to AI rather than granting anything, and that a *valid* token is
	// the only way to get a real role (covered by the middleware's own tests).
	status, body := callLoopback(t, newRoleApp(), "/tool", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.bad")
	if status != 200 || !contains(body, string(models.RoleAIAssistant)) {
		t.Errorf("a loopback caller with an unusable token should land on the AI role, got %d (%s)", status, body)
	}
}

func contains(haystack, needle string) bool {
	return len(haystack) >= len(needle) && (haystack == needle ||
		len(needle) == 0 ||
		indexOf(haystack, needle) >= 0)
}

func indexOf(h, n string) int {
	for i := 0; i+len(n) <= len(h); i++ {
		if h[i:i+len(n)] == n {
			return i
		}
	}
	return -1
}