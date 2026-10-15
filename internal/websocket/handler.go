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

	// Authenticate via token query parameter and derive a trustworthy
	// workspace context from the JWT claims (never from URL query params alone).
	clientType := c.Query("type", "")
	if clientType == "CFD" || clientType == "PROXY" {
		log.Printf("[WS Upgrade] Allowing bypass for clientType: %s", clientType)
		wsCtx := &ClientWorkspace{IsGlobal: true, Role: models.RoleWaiter}

		// A customer display is unauthenticated (it lives in an isolated browser
		// profile), so it cannot carry a JWT. It does, however, declare WHICH
		// workspace it is displaying via ?ws=RESTAURANT|BAR_GRILL. Honour that so a
		// Restaurant screen never shows Bar & Grill prices — without it the
		// multi-session cart fan-out below would leak across workspaces.
		if clientType == "CFD" {
			requested := strings.ToUpper(strings.TrimSpace(c.Query("ws", "")))
			if requested == "" {
				requested = strings.ToUpper(strings.TrimSpace(c.Query("workspace_id", "")))
			}
			if models.IsValidWorkspace(models.WorkspaceID(requested)) {
				wsCtx.WorkspaceID = models.WorkspaceID(requested)
				wsCtx.IsGlobal = false
			}
		}

		c.Locals("ws_workspace_ctx", wsCtx)
		c.Locals("user_role", string(wsCtx.Role))
		c.Locals("workspace_id", string(wsCtx.WorkspaceID))
		return c.Next()
	}

	token := c.Query("auth_token", "")
	if token == "" {
		token = c.Query("token", "")
	}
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

	wsCtx := &ClientWorkspace{}
	if parsedToken.Claims != nil {
		if m, ok := parsedToken.Claims.(jwt.MapClaims); ok {
			roleStr := ""
			if r, ok := m["role"].(string); ok {
				roleStr = strings.ToUpper(strings.TrimSpace(r))
			}
			switch roleStr {
			case "ADMIN", "ADMINISTRATOR", "SUPERADMIN":
				wsCtx.Role = models.RoleAdmin
			case "MANAGER":
				wsCtx.Role = models.RoleManager
			case "WAITER":
				wsCtx.Role = models.RoleWaiter
			case "CHEF", "BARTENDER", "CHEF_BARTENDER":
				wsCtx.Role = models.RoleChefBartender
			case "KITCHEN_STAFF":
				wsCtx.Role = models.RoleKitchenStaff
				wsCtx.IsKitchen = true
			case "RESTAURANT_STAFF":
				wsCtx.Role = models.RoleRestaurantStaff
			case "BAR_GRILL_STAFF":
				wsCtx.Role = models.RoleBarGrillStaff
			default:
				wsCtx.Role = models.Role(roleStr)
			}

			// Workspace is authoritative from the JWT only.
			// This prevents clients from spoofing their workspace via query parameters.
			if w, ok := m["workspace_id"].(string); ok && strings.TrimSpace(w) != "" {
				wsCtx.WorkspaceID = models.WorkspaceID(strings.TrimSpace(w))
			}
		}
	}

	// Derive workspace context flags.
	switch wsCtx.Role {
	case models.RoleAdmin, models.RoleManager:
		if wsCtx.WorkspaceID == "" {
			wsCtx.IsGlobal = true
		} else if !models.IsValidWorkspace(wsCtx.WorkspaceID) {
			log.Printf("[WS Upgrade] invalid workspace_id in token: %s", wsCtx.WorkspaceID)
			return fiber.NewError(fiber.StatusForbidden, "invalid workspace_id in token")
		}
	case models.RoleKitchenStaff:
		wsCtx.IsKitchen = true
	case models.RoleRestaurantStaff:
		if wsCtx.WorkspaceID == "" {
			wsCtx.WorkspaceID = models.WorkspaceRestaurant
		}
	case models.RoleBarGrillStaff:
		if wsCtx.WorkspaceID == "" {
			wsCtx.WorkspaceID = models.WorkspaceBarGrill
		}
	default:
		if wsCtx.WorkspaceID == "" {
			wsCtx.IsGlobal = true
		} else if !models.IsValidWorkspace(wsCtx.WorkspaceID) {
			log.Printf("[WS Upgrade] invalid workspace_id in token for legacy role: %s", wsCtx.WorkspaceID)
			return fiber.NewError(fiber.StatusForbidden, "invalid workspace_id in token")
		}
	}

	c.Locals("ws_workspace_ctx", wsCtx)
	c.Locals("user_role", string(wsCtx.Role))
	c.Locals("workspace_id", string(wsCtx.WorkspaceID))

	return c.Next()
}

func (h *Handler) Handle(c *fws.Conn) {
	wsCtxH := c.Locals("ws_workspace_ctx")
	var wsCtx *ClientWorkspace
	if wsCtxH != nil {
		if w, ok := wsCtxH.(*ClientWorkspace); ok {
			wsCtx = w
		}
	}

	client := &Client{
		conn:       c,
		Type:       ClientType(c.Query("type", string(ClientTablet))),
		EntityID:   models.EntityID(c.Query("entity", "")),
		TargetID:   c.Query("target", ""),
		TerminalID: strings.TrimSpace(c.Query("terminal_id", "")),
		send:       make(chan []byte, 256),
		Workspace:  wsCtx,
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
	case "EXCLUSIVE", "STANDARD":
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
