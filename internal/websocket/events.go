package websocket

import (
	"encoding/json"

	"github.com/officialmsc/rms/internal/models"
)

type EventType string

const (
	EventCFDCartUpdate      EventType = "CFD_CART_UPDATE"
	EventKDSNewSubticket    EventType = "KDS_NEW_SUBTICKET"
	EventOrderStatusChanged EventType = "ORDER_STATUS_CHANGED"
)

type Event struct {
	Type    EventType   `json:"type"`
	Payload interface{} `json:"payload"`
}

func (h *Hub) BroadcastCFDCartUpdate(tableID string, payload interface{}) {
	h.dispatchEvent(EventCFDCartUpdate, payload, func(c *Client) bool {
		return c.Type == ClientCFD && c.TargetID == tableID
	})
}

func (h *Hub) BroadcastKDSNewSubticket(entityID models.EntityID, payload interface{}) {
	h.dispatchEvent(EventKDSNewSubticket, payload, func(c *Client) bool {
		return c.Type == ClientKDS && c.EntityID == entityID
	})
}

func (h *Hub) BroadcastOrderStatusChanged(payload interface{}) {
	h.dispatchEvent(EventOrderStatusChanged, payload, func(c *Client) bool {
		return c.Type == ClientTablet || c.Type == ClientDashboard
	})
}

func (h *Hub) dispatchEvent(t EventType, payload interface{}, filter func(*Client) bool) {
	data, err := json.Marshal(Event{Type: t, Payload: payload})
	if err != nil {
		return
	}
	h.broadcast(data, filter)
}
