package websocket

import (
	"encoding/json"
	"log"
	"time"

	f "github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/models"
)

type EventType string

const (
	EventCFDCartUpdate      EventType = "CFD_CART_UPDATE"
	EventKDSNewSubticket    EventType = "KDS_NEW_SUBTICKET"
	EventOrderStatusChanged EventType = "ORDER_STATUS_CHANGED"
	EventInventoryUpdated   EventType = "INVENTORY_UPDATED"
	EventSettingsUpdated    EventType = "SETTINGS_UPDATED"
	EventStaffUpdated       EventType = "STAFF_UPDATED"
	EventBiometricSuccess   EventType = "AUTH_BIOMETRIC_SUCCESS"
	EventTransactionRecorded EventType = "TRANSACTION_RECORDED"
)

type Event struct {
	Type    EventType   `json:"type"`
	Payload interface{} `json:"payload"`
}

func (h *Hub) BroadcastCFDCartUpdate(tableID string, payload interface{}) {
	h.dispatchEvent(EventCFDCartUpdate, payload, func(c *Client) bool {
		return c.Type == ClientCFD && (c.TargetID == tableID || c.TargetID == "" || tableID == "")
	})
}

func (h *Hub) BroadcastKDSNewSubticket(entityID models.EntityID, payload interface{}) {
	h.dispatchEvent(EventKDSNewSubticket, payload, func(c *Client) bool {
		return (c.Type == ClientKDS || c.Type == ClientDashboard) && (c.EntityID == entityID || c.EntityID == "")
	})
}

func (h *Hub) BroadcastOrderStatusChanged(payload interface{}) {
	h.dispatchEvent(EventOrderStatusChanged, payload, func(c *Client) bool {
		return c.Type == ClientTablet || c.Type == ClientDashboard || c.Type == ClientCFD || c.Type == ClientKDS
	})
}

func (h *Hub) BroadcastInventoryUpdated(payload interface{}) {
	h.dispatchEvent(EventInventoryUpdated, payload, func(c *Client) bool {
		return c.Type == ClientTablet || c.Type == ClientDashboard || c.Type == ClientCFD
	})
}

func (h *Hub) BroadcastSettingsUpdated(payload interface{}) {
	h.dispatchEvent(EventSettingsUpdated, payload, func(c *Client) bool {
		return c.Type == ClientTablet || c.Type == ClientDashboard || c.Type == ClientCFD || c.Type == ClientKDS
	})
}

func (h *Hub) BroadcastStaffUpdated(payload interface{}) {
	h.dispatchEvent(EventStaffUpdated, payload, func(c *Client) bool {
		return c.Type == ClientTablet || c.Type == ClientDashboard
	})
}

func (h *Hub) BroadcastBiometricSuccess(payload interface{}) {
	h.dispatchEvent(EventBiometricSuccess, payload, func(c *Client) bool {
		return c.Type == ClientTablet // usually tablets have scanners
	})
}

func (h *Hub) BroadcastTransactionRecorded(payload interface{}) {
	h.dispatchEvent(EventTransactionRecorded, payload, func(c *Client) bool {
		return c.Type == ClientTablet || c.Type == ClientDashboard
	})
}

func (h *Hub) BroadcastOrderUpdated(orderID string, eventSuffix string) {
	h.dispatchEvent(EventOrderStatusChanged, f.Map{"order_id": orderID, "event": eventSuffix}, func(c *Client) bool {
		return c.Type == ClientTablet || c.Type == ClientDashboard || c.Type == ClientCFD || c.Type == ClientKDS
	})
}

type InboundMessage struct {
	Type      string          `json:"type"`
	Timestamp int64           `json:"timestamp,omitempty"`
	TableID   string          `json:"table_id,omitempty"`
	Payload   json.RawMessage `json:"payload,omitempty"`
}

func (h *Hub) HandleClientMessage(c *Client, raw []byte) {
	var in InboundMessage
	if err := json.Unmarshal(raw, &in); err != nil {
		log.Printf("[WS] unmarshal error from client (%s): %v", c.Type, err)
		return
	}

	switch in.Type {
	case "__ping":
		ts := in.Timestamp
		if ts == 0 && len(in.Payload) > 0 {
			var p struct {
				Timestamp int64 `json:"timestamp"`
			}
			_ = json.Unmarshal(in.Payload, &p)
			ts = p.Timestamp
		}
		if ts == 0 {
			ts = time.Now().UnixMilli()
		}

		// Reply directly to the sender with round-trip timestamp for latency calculation
		pongMsg, err := json.Marshal(map[string]interface{}{
			"type": "__pong",
			"timestamp": ts,
			"payload": map[string]interface{}{
				"timestamp":   ts,
				"server_time": time.Now().UnixMilli(),
			},
		})
		if err == nil {
			select {
			case c.send <- pongMsg:
			default:
			}
		}

	case string(EventCFDCartUpdate):
		var payloadData interface{}
		if len(in.Payload) > 0 {
			_ = json.Unmarshal(in.Payload, &payloadData)
		} else {
			var rawMap map[string]interface{}
			_ = json.Unmarshal(raw, &rawMap)
			payloadData = rawMap
		}
		tableID := in.TableID
		if m, ok := payloadData.(map[string]interface{}); ok {
			if t, ok := m["tableId"].(string); ok && t != "" {
				tableID = t
			} else if t, ok := m["table_id"].(string); ok && t != "" {
				tableID = t
			}
		}
		if tableID == "" {
			tableID = c.TargetID
		}
		h.BroadcastCFDCartUpdate(tableID, payloadData)

	case string(EventOrderStatusChanged):
		var payloadData interface{}
		if len(in.Payload) > 0 {
			_ = json.Unmarshal(in.Payload, &payloadData)
		}
		h.BroadcastOrderStatusChanged(payloadData)

	case string(EventKDSNewSubticket):
		var payloadData interface{}
		if len(in.Payload) > 0 {
			_ = json.Unmarshal(in.Payload, &payloadData)
		}
		var entity models.EntityID
		if m, ok := payloadData.(map[string]interface{}); ok {
			if e, ok := m["entityId"].(string); ok {
				entity = models.EntityID(e)
			} else if e, ok := m["entity_id"].(string); ok {
				entity = models.EntityID(e)
			}
		}
		h.BroadcastKDSNewSubticket(entity, payloadData)

	default:
		if in.Type != "" {
			var payloadData interface{}
			if len(in.Payload) > 0 {
				_ = json.Unmarshal(in.Payload, &payloadData)
			}
			h.dispatchEvent(EventType(in.Type), payloadData, func(cl *Client) bool {
				return cl != c
			})
		}
	}
}

func (h *Hub) dispatchEvent(t EventType, payload interface{}, filter func(*Client) bool) {
	data, err := json.Marshal(Event{Type: t, Payload: payload})
	if err != nil {
		return
	}
	h.broadcast(data, filter)
}

