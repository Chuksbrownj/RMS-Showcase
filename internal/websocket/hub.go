package websocket

import (
	"encoding/json"
	"fmt"
	"sync"

	fws "github.com/gofiber/contrib/websocket"

	"github.com/officialmsc/rms/internal/models"
)

type ClientType string

const (
	ClientCFD         ClientType = "CFD"
	ClientKDS         ClientType = "KDS"
	ClientDashboard   ClientType = "DASHBOARD"
	ClientTablet      ClientType = "TABLET"
	ClientTunnelProxy ClientType = "PROXY"
)

// ClientWorkspace represents the effective workspace context for a WebSocket client.
// It is derived from the authenticated JWT and is trustable for broadcast filtering.
type ClientWorkspace struct {
	WorkspaceID models.WorkspaceID
	Role        models.Role

	// IsGlobal indicates the user is a global admin/manager without an explicit workspace scope.
	IsGlobal bool

	// IsKitchen indicates the client is authenticated as Kitchen staff (fulfillment only).
	IsKitchen bool
}

func (w *ClientWorkspace) CanAccessWorkspace(workspaceID models.WorkspaceID) bool {
	if w.IsGlobal || w.IsKitchen {
		return true
	}
	return w.WorkspaceID == workspaceID
}

type Client struct {
	conn     *fws.Conn
	Type     ClientType
	EntityID models.EntityID
	TargetID string
	// TerminalID is the POS terminal this client physically belongs to. It is
	// declared as ?terminal_id= on the socket and matched against the
	// `terminalId` carried by every cart broadcast, so a hardware customer
	// display (the rms-client rear pole display) only ever renders the cart of
	// the register it is bolted to and never another tablet's cart.
	// Empty means "unscoped" and keeps the historical workspace-wide delivery.
	TerminalID     string
	send           chan []byte
	Workspace      *ClientWorkspace
	rawWorkspaceID string // keep for legacy logging only; filtering uses Workspace
}

type Hub struct {
	mu            sync.RWMutex
	clients       map[*Client]struct{}
	register      chan *Client
	unregister    chan *Client
	done          chan struct{}
	stopped       chan struct{}
	proxyPrinters map[string]interface{}
}

func NewHub() *Hub {
	return &Hub{
		clients:       make(map[*Client]struct{}),
		register:      make(chan *Client, 64),
		unregister:    make(chan *Client, 64),
		done:          make(chan struct{}),
		stopped:       make(chan struct{}),
		proxyPrinters: make(map[string]interface{}),
	}
}

func (h *Hub) Run() {
	defer close(h.stopped)

	for {
		select {
		case c := <-h.register:
			h.mu.Lock()
			h.clients[c] = struct{}{}
			h.mu.Unlock()

		case c := <-h.unregister:
			h.mu.Lock()
			if _, ok := h.clients[c]; ok {
				if c.Type == ClientTunnelProxy && c.TargetID != "" {
					if h.proxyPrinters != nil {
						delete(h.proxyPrinters, c.TargetID)
					}
				}
				delete(h.clients, c)
				close(c.send)
			}
			h.mu.Unlock()

		case <-h.done:
			h.mu.Lock()
			for c := range h.clients {
				close(c.send)
			}
			h.clients = make(map[*Client]struct{})
			h.mu.Unlock()
			return
		}
	}
}

func (h *Hub) Stop() {
	close(h.done)
}

func (h *Hub) Wait() {
	<-h.stopped
}

func (h *Hub) broadcast(payload []byte, filter func(*Client) bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients {
		if filter(c) {
			select {
			case c.send <- payload:
			default:
				go func(cl *Client) { h.unregister <- cl }(c)
			}
		}
	}
}

func (h *Hub) SendToClient(clientID string, messageType EventType, payload interface{}) error {
	h.mu.RLock()
	defer h.mu.RUnlock()

	var target *Client
	for c := range h.clients {
		if c.Type == ClientTunnelProxy && c.TargetID == clientID {
			target = c
			break
		}
	}

	if target == nil {
		return fmt.Errorf("client %s is not connected", clientID)
	}

	data, err := json.Marshal(Event{Type: messageType, Payload: payload})
	if err != nil {
		return err
	}

	select {
	case target.send <- data:
		return nil
	default:
		go func() { h.unregister <- target }()
		return fmt.Errorf("client %s connection dropped", clientID)
	}
}

func (h *Hub) BroadcastToProxies(messageType EventType, payload interface{}) {
	h.dispatchEvent(messageType, payload, func(c *Client) bool {
		return c.Type == ClientTunnelProxy
	})
}
