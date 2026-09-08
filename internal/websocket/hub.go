package websocket

import (
	"sync"

	fws "github.com/gofiber/contrib/websocket"

	"github.com/officialmsc/rms/internal/models"
)

type ClientType string

const (
	ClientCFD       ClientType = "CFD"
	ClientKDS       ClientType = "KDS"
	ClientDashboard ClientType = "DASHBOARD"
	ClientTablet    ClientType = "TABLET"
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
	conn         *fws.Conn
	Type         ClientType
	EntityID     models.EntityID
	TargetID     string
	send         chan []byte
	Workspace    *ClientWorkspace
	rawWorkspaceID string // keep for legacy logging only; filtering uses Workspace
}

type Hub struct {
	mu         sync.RWMutex
	clients    map[*Client]struct{}
	register   chan *Client
	unregister chan *Client
	done       chan struct{}
	stopped    chan struct{}
}

func NewHub() *Hub {
	return &Hub{
		clients:    make(map[*Client]struct{}),
		register:   make(chan *Client, 64),
		unregister: make(chan *Client, 64),
		done:       make(chan struct{}),
		stopped:    make(chan struct{}),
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

