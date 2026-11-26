package websocket

import (
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	f "github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/models"
)

var (
	proxyToastMu    sync.Mutex
	proxyToastCount = make(map[string]int)
)

type EventType string

const (
	EventCFDCartUpdate        EventType = "CFD_CART_UPDATE"
	EventKDSNewSubticket      EventType = "KDS_NEW_SUBTICKET"
	EventOrderStatusChanged   EventType = "ORDER_STATUS_CHANGED"
	EventInventoryUpdated     EventType = "INVENTORY_UPDATED"
	EventSettingsUpdated      EventType = "SETTINGS_UPDATED"
	EventStaffUpdated         EventType = "STAFF_UPDATED"
	EventBiometricSuccess     EventType = "AUTH_BIOMETRIC_SUCCESS"
	EventTransactionRecorded  EventType = "TRANSACTION_RECORDED"
	EventOrderCreated         EventType = "ORDER_CREATED"
	EventSubTicketUpdated     EventType = "SUBTICKET_UPDATED"
	EventSystemNotification   EventType = "SYSTEM_NOTIFICATION"
	EventPrintJobQueued        EventType = "PRINT_JOB_QUEUED"
	EventPrinterDiscover       EventType = "PRINTER_DISCOVER_REQUEST"
	EventPrinterDiscoverResp   EventType = "PRINTER_DISCOVER_RESPONSE"
	EventPrinterProxyJob       EventType = "PRINTER_JOB_PROXY"
	EventUserClockedOut        EventType = "USER_CLOCKED_OUT"
	EventShiftFloatUpdated     EventType = "SHIFT_FLOAT_UPDATED"
	EventShiftReset            EventType = "SHIFT_RESET"
	EventWhatsAppMessage       EventType = "WHATSAPP_MESSAGE"
	EventWhatsAppCall          EventType = "WHATSAPP_CALL"
	EventCraveyOrdersUpdated   EventType = "CRAVEY_ORDERS_UPDATED"
)

type Event struct {
	Type    EventType   `json:"type"`
	Payload interface{} `json:"payload"`
}

func (h *Hub) BroadcastCFDCartUpdate(tableID string, payload interface{}) {
	h.dispatchEvent(EventCFDCartUpdate, payload, func(c *Client) bool {
		if c.Type != ClientCFD && c.Type != ClientTablet && c.Type != ClientDashboard {
			return false
		}
		// Cart ownership comes before every workspace/table rule. A hardware pole
		// display is not a shared screen: it is wired to ONE register (rms-client
		// declares ?terminal_id=), so it must only ever show that register's cart.
		// Otherwise a colleague's tablet in the same workspace keeps overwriting
		// the amount the customer reads. Browser CFDs declare no terminal_id and
		// keep the shared-display behaviour below.
		if c.Type == ClientCFD && c.TerminalID != "" {
			return payloadTerminalIDOfPayload(payload) == c.TerminalID
		}
		if c.Workspace == nil {
			// Legacy client without workspace context: allow by table affinity only.
			return c.TargetID == tableID || c.TargetID == "" || tableID == ""
		}
		if !c.Workspace.CanAccessWorkspace(c.Workspace.WorkspaceID) && c.Workspace.WorkspaceID == "" {
			return false
		}
		// A customer display shows the whole workspace, so it must receive carts
		// from EVERY table — that is the point of a shared display when several
		// servers are collecting orders at once. It stays workspace-scoped: the
		// Restaurant/Bar-Grill check above rejects the wrong workspace, and the
		// client separates carts per session. Tablet/dashboard clients keep their
		// tighter table affinity.
		if c.Type == ClientCFD {
			wsID := c.Workspace.WorkspaceID
			if wsID == "" || c.Workspace.IsGlobal {
				return true
			}
			return payloadWorkspaceOfPayload(payload) == wsID
		}
		return c.TargetID == tableID || c.TargetID == "" || tableID == ""
	})
}

func (h *Hub) BroadcastKDSNewSubticket(entityID models.EntityID, payload interface{}) {
	h.dispatchEvent(EventKDSNewSubticket, payload, func(c *Client) bool {
		if c.Type != ClientKDS && c.Type != ClientDashboard {
			return false
		}
		// KDS only sees tickets for their specific entity (e.g. BAR sees BAR, GRILL sees GRILL), or all if no entity is set.
		if c.Type == ClientKDS {
			return c.EntityID == entityID || c.EntityID == ""
		}
		// Kitchen-first delivery: any Kitchen staff sees new subtickets.
		if wsCtx := c.Workspace; wsCtx != nil && wsCtx.IsKitchen {
			return true
		}
		// Dashboard clients see subtickets that belong to their workspace (or global).
		// The kitchen serves every workspace, so kitchen sub-tickets are always
		// delivered regardless of which workspace this terminal is scoped to.
		if wsCtx := c.Workspace; wsCtx != nil {
			if wsCtx.IsGlobal || wsCtx.IsKitchen {
				return true
			}
			if entityID == models.EntityKitchen {
				return true
			}
			return wsCtx.WorkspaceID == workspaceForEntity(entityID)
		}
		return c.EntityID == entityID || c.EntityID == ""
	})
}

func (h *Hub) BroadcastOrderStatusChanged(payload interface{}) {
	h.dispatchEvent(EventOrderStatusChanged, payload, func(c *Client) bool {
		if wsCtx := c.Workspace; wsCtx != nil {
			if wsCtx.IsKitchen {
				return true // Kitchen sees status changes for fulfillment tracking
			}
			if wsCtx.IsGlobal {
				return true
			}
			// Workspace-scoped clients only see their own workspace orders.
			if orderWorkspaceOfPayload(payload) == wsCtx.WorkspaceID {
				return true
			}
			return false
		}
		return c.Type == ClientTablet || c.Type == ClientDashboard || c.Type == ClientCFD || c.Type == ClientKDS
	})
}

func (h *Hub) BroadcastInventoryUpdated(payload interface{}) {
	h.dispatchEvent(EventInventoryUpdated, payload, func(c *Client) bool {
		return true // Broadcast to all connected clients (Native, Smart Client, Tablets, CFD, KDS)
	})
}

func (h *Hub) BroadcastNotification(notification models.Notification, requiredRole string) {
	// Task 3: Bell notifications should ONLY be for orders in a workspace.
	// Other notifications (e.g. staff activities) belong in audit logs.
	if strings.ToLower(strings.TrimSpace(notification.Type)) != "order" {
		return
	}

	msg := Event{
		Type:    EventSystemNotification,
		Payload: notification,
	}

	h.mu.RLock()
	defer h.mu.RUnlock()

	msgBytes, err := json.Marshal(msg)
	if err != nil {
		log.Printf("[WSHUB] Failed to marshal notification: %v", err)
		return
	}

	for client := range h.clients {
		if client.Workspace == nil {
			continue // Unauthenticated clients shouldn't receive generic notifications
		}

		// Filter by Workspace.
		// Strict isolation: a notification reaches a workspace-scoped client only
		// when it carries that exact workspace. Bar & Grill shouldn't see notification
		// from Restaurant.
		targetWS := strings.ToUpper(strings.TrimSpace(notification.WorkspaceID))
		clientWS := strings.ToUpper(strings.TrimSpace(string(client.Workspace.WorkspaceID)))

		if clientWS != "" && targetWS != "" && clientWS != targetWS {
			continue // Workspace mismatch: Bar & Grill never sees Restaurant notifications
		}

		if !client.Workspace.IsGlobal {
			if targetWS == "" || clientWS != targetWS {
				continue // Unscoped notification, or another workspace
			}
		}

		// Filter by Role if required
		if requiredRole != "" {
			if requiredRole == "MANAGEMENT" && client.Workspace.Role != models.RoleManager && client.Workspace.Role != models.RoleSuperadmin && client.Workspace.Role != models.RoleAdmin {
				continue // Role mismatch
			}
		}

		select {
		case client.send <- msgBytes:
		default:
			close(client.send)
			delete(h.clients, client)
		}
	}
}

// BroadcastSettingsUpdated sends a settings update to clients that should see it.
// For global settings (workspace_scope == ""), all admins/managers/tablets receive it.
// For workspace-scoped settings, only the matching workspace clients receive it.
func (h *Hub) BroadcastSettingsUpdated(payload interface{}) {
	h.dispatchEvent(EventSettingsUpdated, payload, func(c *Client) bool {
		if wsCtx := c.Workspace; wsCtx != nil {
			if wsCtx.IsGlobal {
				return true // Global admins always get settings updates
			}
			// Check the workspace_scope field injected by the settings handler.
			// If it's empty, this is a global settings update → send to all.
			// If it's non-empty, only send to the matching workspace clients.
			scopeWS := settingsWorkspaceOfPayload(payload)
			if scopeWS == "" {
				// Global settings change — all workspace clients should update
				return true
			}
			return scopeWS == wsCtx.WorkspaceID
		}
		return c.Type == ClientTablet || c.Type == ClientDashboard || c.Type == ClientCFD || c.Type == ClientKDS
	})
}

func (h *Hub) BroadcastStaffUpdated(payload interface{}) {
	h.dispatchEvent(EventStaffUpdated, payload, func(c *Client) bool {
		if wsCtx := c.Workspace; wsCtx != nil {
			if wsCtx.IsGlobal {
				return true
			}
			return staffWorkspaceOfPayload(payload) == wsCtx.WorkspaceID
		}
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
		if wsCtx := c.Workspace; wsCtx != nil {
			if wsCtx.IsGlobal {
				return true
			}
			// Transactions are workspace-scoped; Kitchen never receives them.
			return transactionWorkspaceOfPayload(payload) == wsCtx.WorkspaceID
		}
		return c.Type == ClientTablet || c.Type == ClientDashboard
	})
}

func (h *Hub) BroadcastOrderCreated(payload interface{}) {
	h.dispatchEvent(EventOrderCreated, payload, func(c *Client) bool {
		if wsCtx := c.Workspace; wsCtx != nil {
			if wsCtx.IsKitchen {
				return true // Kitchen must see new orders for fulfillment
			}
			if wsCtx.IsGlobal {
				return true
			}
			return orderWorkspaceOfPayload(payload) == wsCtx.WorkspaceID
		}
		return c.Type == ClientTablet || c.Type == ClientDashboard || c.Type == ClientCFD || c.Type == ClientKDS
	})
}

func (h *Hub) BroadcastSubTicketUpdated(payload interface{}) {
	h.dispatchEvent(EventSubTicketUpdated, payload, func(c *Client) bool {
		if wsCtx := c.Workspace; wsCtx != nil {
			if wsCtx.IsKitchen {
				return true // Kitchen must see subticket updates
			}
			if wsCtx.IsGlobal {
				return true
			}
			// Subticket may be exclusive/originating from a workspace.
			return subticketWorkspaceOfPayload(payload) == wsCtx.WorkspaceID
		}
		return c.Type == ClientTablet || c.Type == ClientDashboard || c.Type == ClientKDS
	})
}

func (h *Hub) BroadcastOrderUpdated(orderID string, eventSuffix string) {
	h.dispatchEvent(EventOrderStatusChanged, f.Map{"order_id": orderID, "event": eventSuffix}, func(c *Client) bool {
		if wsCtx := c.Workspace; wsCtx != nil {
			if wsCtx.IsKitchen {
				return true
			}
			if wsCtx.IsGlobal {
				return true
			}
			// Workspace-scoped clients: BroadcastOrderUpdated carries no workspace payload,
			// so we cannot confirm a match — exclude to prevent cross-workspace leakage.
			// The client will get a more specific update via BroadcastOrderCreated/BroadcastSubTicketUpdated.
			return false
		}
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

	case "CLIENT_WORKSPACE_SWITCH", "SET_WORKSPACE":
		var p struct {
			WorkspaceID string `json:"workspace_id"`
			Token       string `json:"token"`
		}
		if len(in.Payload) > 0 {
			_ = json.Unmarshal(in.Payload, &p)
		}
		if p.WorkspaceID == "" {
			var rawMap map[string]interface{}
			_ = json.Unmarshal(raw, &rawMap)
			if payload, ok := rawMap["payload"].(map[string]interface{}); ok {
				if ws, ok := payload["workspace_id"].(string); ok {
					p.WorkspaceID = ws
				}
			}
		}
		targetWs := strings.ToUpper(strings.TrimSpace(p.WorkspaceID))
		if c.Workspace != nil {
			c.Workspace.WorkspaceID = models.WorkspaceID(targetWs)
			if targetWs == "" || targetWs == "ALL" {
				if c.Workspace.Role == models.RoleAdmin || c.Workspace.Role == models.RoleManager {
					c.Workspace.IsGlobal = true
				}
			} else {
				if c.Workspace.Role != models.RoleAdmin {
					c.Workspace.IsGlobal = false
				}
			}
		}
		ack, _ := json.Marshal(map[string]interface{}{
			"type": "CLIENT_WORKSPACE_SWITCH_ACK",
			"payload": map[string]interface{}{
				"workspace_id": targetWs,
				"status":       "ok",
			},
		})
		select {
		case c.send <- ack:
		default:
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

	case string(EventOrderCreated):
		var payloadData interface{}
		if len(in.Payload) > 0 {
			_ = json.Unmarshal(in.Payload, &payloadData)
		}
		h.BroadcastOrderCreated(payloadData)

	case string(EventSubTicketUpdated):
		var payloadData interface{}
		if len(in.Payload) > 0 {
			_ = json.Unmarshal(in.Payload, &payloadData)
		}
		h.BroadcastSubTicketUpdated(payloadData)

	case string(EventPrinterDiscoverResp):
		var payloadData interface{}
		if len(in.Payload) > 0 {
			_ = json.Unmarshal(in.Payload, &payloadData)
		}
		if c.TargetID != "" {
			log.Printf("[WS Proxy] Registering proxy printers for TargetID: %s, Payload: %v", c.TargetID, string(in.Payload))
			h.RegisterProxyPrinters(c.TargetID, payloadData)

			var pd map[string]interface{}
			_ = json.Unmarshal(in.Payload, &pd)
			clientName, _ := pd["client_name"].(string)
			printers, _ := pd["printers"].([]interface{})

			proxyToastMu.Lock()
			count := proxyToastCount[c.TargetID]
			if count < 2 {
				proxyToastCount[c.TargetID] = count + 1
				proxyToastMu.Unlock()
				// Broadcast toast notification
				h.BroadcastNotification(models.Notification{
					ID:        "proxy_" + c.TargetID + fmt.Sprintf("_%d", count),
					Type:      "hardware",
					Message:   fmt.Sprintf("Hardware Proxy Connected: %s (%d printers)", clientName, len(printers)),
					TargetID:  c.TargetID,
					Severity:  "INFO",
					CreatedAt: time.Now().Format(time.RFC3339),
				}, string(models.RoleAdmin))
			} else {
				proxyToastMu.Unlock()
			}
		} else {
			log.Printf("[WS Proxy] TargetID is empty for EventPrinterDiscoverResp")
		}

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

// workspace helpers for broadcast filtering

func workspaceForEntity(entityID models.EntityID) models.WorkspaceID {
	switch entityID {
	case models.EntityBar, models.EntityGrill:
		return models.WorkspaceBarGrill
	case models.EntityRestaurant, models.EntityKitchen:
		return models.WorkspaceRestaurant
	default:
		return ""
	}
}

func orderWorkspaceOfPayload(payload interface{}) models.WorkspaceID {
	if payload == nil {
		return ""
	}
	if m, ok := payload.(f.Map); ok {
		for _, key := range []string{"workspace_id", "workspace", "origin_workspace"} {
			if w, ok := m[key].(string); ok && strings.TrimSpace(w) != "" {
				return models.WorkspaceID(strings.ToUpper(strings.TrimSpace(w)))
			}
		}
	}
	if m, ok := payload.(map[string]interface{}); ok {
		for _, key := range []string{"workspace_id", "workspace", "origin_workspace"} {
			if w, ok := m[key].(string); ok && strings.TrimSpace(w) != "" {
				return models.WorkspaceID(strings.ToUpper(strings.TrimSpace(w)))
			}
		}
	}
	return ""
}

// payloadWorkspaceOfPayload resolves the originating workspace of a CFD cart
// broadcast. The frontend tags cart payloads with `workspace`; older clients used
// `workspace_id`, so both are accepted. An untagged payload is treated as
// unscoped ("") and reaches every display.
func payloadWorkspaceOfPayload(payload interface{}) models.WorkspaceID {
	if m, ok := payload.(map[string]interface{}); ok {
		for _, key := range []string{"workspace", "workspace_id"} {
			if w, ok := m[key].(string); ok && strings.TrimSpace(w) != "" {
				return models.WorkspaceID(strings.ToUpper(strings.TrimSpace(w)))
			}
		}
	}
	return ""
}

// payloadTerminalIDOfPayload resolves the POS terminal that owns a cart
// broadcast. The frontend tags cart payloads with `terminalId` (and mirrors it
// as `terminal_id`); both spellings are accepted.
func payloadTerminalIDOfPayload(payload interface{}) string {
	if m, ok := payload.(map[string]interface{}); ok {
		for _, key := range []string{"terminalId", "terminal_id"} {
			if t, ok := m[key].(string); ok && strings.TrimSpace(t) != "" {
				return strings.TrimSpace(t)
			}
		}
	}
	return ""
}

func inventoryWorkspaceOfPayload(payload interface{}) models.WorkspaceID {
	if payload == nil {
		return ""
	}
	switch v := payload.(type) {
	case models.InventoryRecord:
		if v.WorkspaceID != "" {
			return models.WorkspaceID(v.WorkspaceID)
		}
		if v.EntityID != "" {
			return workspaceForEntity(models.EntityID(v.EntityID))
		}
	case *models.InventoryRecord:
		if v != nil {
			if v.WorkspaceID != "" {
				return models.WorkspaceID(v.WorkspaceID)
			}
			if v.EntityID != "" {
				return workspaceForEntity(models.EntityID(v.EntityID))
			}
		}
	case map[string]interface{}:
		// Direct workspace_id field (explicit)
		if w, ok := v["workspace_id"].(string); ok && w != "" {
			return models.WorkspaceID(w)
		}
		// Derive workspace from entity_id (inventory items use this)
		if e, ok := v["entity_id"].(string); ok && e != "" {
			ws := workspaceForEntity(models.EntityID(e))
			if ws != "" {
				return ws
			}
		}
		// Inventory items may carry workspace_id under item-level keys.
		if items, ok := v["items"].([]interface{}); ok && len(items) > 0 {
			if first, ok := items[0].(map[string]interface{}); ok {
				if w, ok := first["workspace_id"].(string); ok && w != "" {
					return models.WorkspaceID(w)
				}
				if e, ok := first["entity_id"].(string); ok && e != "" {
					ws := workspaceForEntity(models.EntityID(e))
					if ws != "" {
						return ws
					}
				}
			}
		}
	}
	return ""
}

func settingsWorkspaceOfPayload(payload interface{}) models.WorkspaceID {
	if payload == nil {
		return ""
	}
	if m, ok := payload.(map[string]interface{}); ok {
		if w, ok := m["workspace_id"].(string); ok && w != "" {
			return models.WorkspaceID(w)
		}
	}
	return ""
}

func staffWorkspaceOfPayload(payload interface{}) models.WorkspaceID {
	if payload == nil {
		return ""
	}
	if m, ok := payload.(map[string]interface{}); ok {
		if w, ok := m["workspace_id"].(string); ok && w != "" {
			return models.WorkspaceID(w)
		}
	}
	return ""
}

func transactionWorkspaceOfPayload(payload interface{}) models.WorkspaceID {
	if payload == nil {
		return ""
	}
	if tx, ok := payload.(models.Transaction); ok {
		return models.WorkspaceID(strings.ToUpper(strings.TrimSpace(tx.WorkspaceID)))
	}
	if tx, ok := payload.(*models.Transaction); ok && tx != nil {
		return models.WorkspaceID(strings.ToUpper(strings.TrimSpace(tx.WorkspaceID)))
	}
	if m, ok := payload.(f.Map); ok {
		for _, key := range []string{"workspace_id", "workspace", "WorkspaceID"} {
			if w, ok := m[key].(string); ok && strings.TrimSpace(w) != "" {
				return models.WorkspaceID(strings.ToUpper(strings.TrimSpace(w)))
			}
		}
	}
	if m, ok := payload.(map[string]interface{}); ok {
		for _, key := range []string{"workspace_id", "workspace", "WorkspaceID"} {
			if w, ok := m[key].(string); ok && strings.TrimSpace(w) != "" {
				return models.WorkspaceID(strings.ToUpper(strings.TrimSpace(w)))
			}
		}
	}
	return ""
}

func subticketWorkspaceOfPayload(payload interface{}) models.WorkspaceID {
	if payload == nil {
		return ""
	}
	if m, ok := payload.(f.Map); ok {
		for _, key := range []string{"origin_workspace", "workspace_id", "workspace"} {
			if w, ok := m[key].(string); ok && strings.TrimSpace(w) != "" {
				return models.WorkspaceID(strings.ToUpper(strings.TrimSpace(w)))
			}
		}
	}
	if m, ok := payload.(map[string]interface{}); ok {
		for _, key := range []string{"origin_workspace", "workspace_id", "workspace"} {
			if w, ok := m[key].(string); ok && strings.TrimSpace(w) != "" {
				return models.WorkspaceID(strings.ToUpper(strings.TrimSpace(w)))
			}
		}
	}
	return ""
}


func (h *Hub) BroadcastPrintJobQueued(payload interface{}) {
	h.dispatchEvent(EventPrintJobQueued, payload, func(c *Client) bool {
		return c.Type == ClientDashboard || c.Type == ClientTablet
	})
}

// BroadcastTableUpdated notifies clients when a table's status changes
func (h *Hub) BroadcastTableUpdated(payload interface{}) {
	b, err := json.Marshal(struct {
		Type    string      `json:"type"`
		Payload interface{} `json:"payload"`
	}{
		Type:    "TABLE_UPDATED",
		Payload: payload,
	})
	if err != nil {
		log.Printf("Error marshaling table updated broadcast: %v", err)
		return
	}
	h.broadcast(b, func(c *Client) bool {
		if wsCtx := c.Workspace; wsCtx != nil {
			if wsCtx.IsGlobal {
				return true
			}
			var wsStr string
			if m, ok := payload.(f.Map); ok {
				if w, ok := m["workspace_id"].(string); ok {
					wsStr = w
				}
			} else if m, ok := payload.(map[string]interface{}); ok {
				if w, ok := m["workspace_id"].(string); ok {
					wsStr = w
				}
			}
			if wsStr != "" {
				return models.WorkspaceID(strings.ToUpper(strings.TrimSpace(wsStr))) == wsCtx.WorkspaceID
			}
		}
		return c.Type == ClientTablet || c.Type == ClientDashboard
	})
}

func (h *Hub) BroadcastUserClockedOut(userID string) {
	h.dispatchEvent(EventUserClockedOut, f.Map{"user_id": userID}, func(c *Client) bool {
		return true // Broadcast to all connected clients
	})
}

func (h *Hub) BroadcastForceLogout(userID string, reason string) {
	h.dispatchEvent("FORCE_LOGOUT", f.Map{"user_id": userID, "reason": reason}, func(c *Client) bool {
		return true // Broadcast to all connected clients
	})
}

func (h *Hub) BroadcastShiftFloatUpdated(payload interface{}) {
	h.dispatchEvent(EventShiftFloatUpdated, payload, func(c *Client) bool {
		return true // Broadcast to all connected clients (Native, Smart Client, Tablets)
	})
}

func (h *Hub) BroadcastShiftReset(payload interface{}) {
	h.dispatchEvent(EventShiftReset, payload, func(c *Client) bool {
		return true
	})
}

func canReceiveWhatsAppEvents(c *Client) bool {
	if c == nil {
		return false
	}
	if wsCtx := c.Workspace; wsCtx != nil {
		switch wsCtx.Role {
		case models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant:
			return true
		default:
			return false
		}
	}
	return c.Type == ClientDashboard || c.Type == ClientTablet
}

// BroadcastWhatsAppMessage pushes incoming/updated WhatsApp messages to AI Hub UIs immediately.
func (h *Hub) BroadcastWhatsAppMessage(payload interface{}) {
	h.dispatchEvent(EventWhatsAppMessage, payload, canReceiveWhatsAppEvents)
}

// BroadcastWhatsAppCall pushes real-time WhatsApp call offer/status alerts to AI Hub UIs.
func (h *Hub) BroadcastWhatsAppCall(payload interface{}) {
	h.dispatchEvent(EventWhatsAppCall, payload, canReceiveWhatsAppEvents)
}

// BroadcastCraveyUpdated pushes Cravey order/menu/payment state changes to POS & management terminals.
func (h *Hub) BroadcastCraveyUpdated(payload interface{}) {
	targetWS := string(orderWorkspaceOfPayload(payload))
	h.dispatchEvent(EventCraveyOrdersUpdated, payload, func(c *Client) bool {
		if c == nil || c.Type == ClientCFD || c.Type == ClientKDS {
			return false
		}
		if wsCtx := c.Workspace; wsCtx != nil {
			if wsCtx.IsGlobal {
				return true
			}
			if targetWS != "" {
				return strings.EqualFold(string(wsCtx.WorkspaceID), targetWS)
			}
			return true
		}
		return c.Type == ClientDashboard || c.Type == ClientTablet
	})
}


