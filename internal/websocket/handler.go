package websocket

import (
	"log"
	"strings"
	"time"

	fws "github.com/gofiber/contrib/websocket"
	"github.com/gofiber/fiber/v2"
	"github.com/golang-jwt/jwt/v5"

	"github.com/officialmsc/rms/internal/auth"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/security"
)

const (
	writeWait  = 10 * time.Second
	pongWait   = 60 * time.Second
	pingPeriod = 30 * time.Second
	maxMsgSize = 65536 // 64KB to comfortably fit full cart payloads and tickets
)

type Handler struct {
	hub *Hub
	sec *security.SecurityService
}

func NewHandler(hub *Hub, sec *security.SecurityService) *Handler {
	return &Handler{hub: hub, sec: sec}
}

func (h *Handler) Upgrade(c *fiber.Ctx) error {
	if !fws.IsWebSocketUpgrade(c) {
		return fiber.ErrUpgradeRequired
	}

	// Authenticate via token query parameter
	token := c.Query("token", "")
	if token == "" {
		return fiber.NewError(fiber.StatusUnauthorized, "missing auth token")
	}

	parsedToken, err := jwt.Parse(token, func(t *jwt.Token) (interface{}, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
			return nil, jwt.ErrSignatureInvalid
		}
		return auth.GetJWTSecret(), nil
	})

	if err != nil || !parsedToken.Valid {
		log.Printf("[WS Upgrade Error] token=%s error=%v", token, err)
		return fiber.NewError(fiber.StatusUnauthorized, "invalid or expired token")
	}

	role := ""
	workspaceID := models.WorkspaceID(c.Query("workspace_id", ""))
	var claims map[string]interface{}
	if parsedToken.Claims != nil {
		if m, ok := parsedToken.Claims.(jwt.MapClaims); ok {
			claims = m
			if r, ok := m["role"].(string); ok {
				roleStr := strings.ToUpper(strings.TrimSpace(r))
				switch roleStr {
				case "ADMIN", "ADMINISTRATOR", "SUPERADMIN":
					role = string(models.RoleAdmin)
				case "MANAGER":
					role = string(models.RoleManager)
				case "WAITER":
					role = string(models.RoleWaiter)
				case "CHEF", "BARTENDER", "CHEF_BARTENDER":
					role = string(models.RoleChefBartender)
				default:
					role = r
				}
			}
			if workspaceID == "" {
				if w, ok := m["workspace_id"].(string); ok && w != "" {
					workspaceID = models.WorkspaceID(w)
				}
			}
		}
	}
	_ = claims
	c.Locals("user_role", role)
	c.Locals("workspace_id", workspaceID)

	return c.Next()
}

func (h *Handler) Handle(c *fws.Conn) {
	client := &Client{
		conn:     c,
		Type:     ClientType(c.Query("type", string(ClientTablet))),
		EntityID: models.EntityID(c.Query("entity", "")),
		TargetID: c.Query("target", ""),
		send:     make(chan []byte, 256),
	}

	// Legacy clients sometimes send ?entity= with BAR/GRILL/KITCHEN/etc.
	// Normalize those to the current workspace categories for realtime
	// filtering where possible.
	if client.EntityID != "" {
		client.EntityID = models.EntityID(normalizeEntityID(string(client.EntityID)))
	}

	h.hub.register <- client
	go client.writePump(h.hub)
	client.readPump(h.hub)
}

// normalizeEntityID maps legacy station tokens to the current workspace
// categories used by the frontend and backend.
func normalizeEntityID(raw string) string {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "BAR", "GRILL", "BAR_GRILL", "BAR AND GRILL", "BAR&GRILL":
		return string(models.EntityGrill)
	case "RESTAURANT", "KITCHEN":
		return string(models.EntityRestaurant)
	case "EXCLUSIVE":
		return string(models.EntityRestaurant) // keep display-only; backend owns classification
	default:
		return strings.ToUpper(strings.TrimSpace(raw))
	}
}

func (c *Client) readPump(hub *Hub) {
	defer func() {
		hub.unregister <- c
		c.conn.Close()
	}()

	c.conn.SetReadLimit(maxMsgSize)
	_ = c.conn.SetReadDeadline(time.Now().Add(pongWait))
	c.conn.SetPongHandler(func(string) error {
		return c.conn.SetReadDeadline(time.Now().Add(pongWait))
	})
	for {
		_, msg, err := c.conn.ReadMessage()
		if err != nil {
			if fws.IsUnexpectedCloseError(err, fws.CloseGoingAway, fws.CloseAbnormalClosure) {
				log.Printf("[WS] read error from %s: %v", c.Type, err)
			}
			break
		}
		hub.HandleClientMessage(c, msg)
	}
}

func (c *Client) writePump(hub *Hub) {
	ticker := time.NewTicker(pingPeriod)
	defer func() {
		ticker.Stop()
		hub.unregister <- c
		c.conn.Close()
	}()

	for {
		select {
		case msg, ok := <-c.send:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if !ok {
				_ = c.conn.WriteMessage(fws.CloseMessage, []byte{})
				return
			}
			if err := c.conn.WriteMessage(fws.TextMessage, msg); err != nil {
				log.Printf("[WS] write error: %v", err)
				return
			}

		case <-ticker.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(fws.PingMessage, nil); err != nil {
				return
			}
		}
	}
}
