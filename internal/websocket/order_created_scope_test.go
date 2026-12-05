package websocket

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

// Restaurant and Bar & Grill are separate venues-in-one. An ORDER_CREATED event

func tabletClient(ws string, global bool) *Client {
	return &Client{
		Type:       ClientTablet,
		send:       make(chan []byte, 4),
		TerminalID: "register-1",
		Workspace:  &ClientWorkspace{WorkspaceID: models.WorkspaceID(ws), IsGlobal: global},
	}
}

func decodeOrderCreated(t *testing.T, raw []byte) map[string]interface{} {
	t.Helper()
	var ev struct {
		Type    string                 `json:"type"`
		Payload map[string]interface{} `json:"payload"`
	}
	if err := json.Unmarshal(raw, &ev); err != nil {
		t.Fatalf("decode event: %v", err)
	}
	if ev.Type != string(EventOrderCreated) {
		t.Fatalf("event type = %q, want %s", ev.Type, EventOrderCreated)
	}
	return ev.Payload
}

func TestBroadcastOrderCreatedIsWorkspaceScoped(t *testing.T) {
	hub := NewHub()
	go hub.Run()
	defer func() { hub.Stop(); hub.Wait() }()

	barGrill := tabletClient(string(models.WorkspaceBarGrill), false)
	restaurant := tabletClient(string(models.WorkspaceRestaurant), false)
	hub.register <- barGrill
	hub.register <- restaurant
	time.Sleep(10 * time.Millisecond)

	hub.BroadcastOrderCreated(map[string]interface{}{
		"order_id":     "ABC123",
		"table_label":  "Table 03",
		"workspace_id": string(models.WorkspaceBarGrill),
	})

	select {
	case raw := <-barGrill.send:
		if got := decodeOrderCreated(t, raw); got["order_id"] != "ABC123" {
			t.Errorf("order_id = %v, want ABC123", got["order_id"])
		}
	default:
		t.Fatal("the Bar & Grill terminal owns this bill and must be told about it")
	}

	select {
	case raw := <-restaurant.send:
		t.Fatalf("Restaurant must not receive a Bar & Grill bill, got %v", decodeOrderCreated(t, raw))
	default:
	}
}

// The kitchen has to hear about every new order regardless of side of the
func TestBroadcastOrderCreatedReachesTheKitchen(t *testing.T) {
	hub := NewHub()
	go hub.Run()
	defer func() { hub.Stop(); hub.Wait() }()

	kitchen := &Client{
		Type:      ClientKDS,
		send:      make(chan []byte, 4),
		Workspace: &ClientWorkspace{IsKitchen: true},
	}
	hub.register <- kitchen
	time.Sleep(10 * time.Millisecond)

	hub.BroadcastOrderCreated(map[string]interface{}{
		"order_id":     "ABC123",
		"workspace_id": string(models.WorkspaceRestaurant),
	})

	select {
	case raw := <-kitchen.send:
		if got := decodeOrderCreated(t, raw); got["order_id"] != "ABC123" {
			t.Errorf("order_id = %v", got["order_id"])
		}
	default:
		t.Fatal("the kitchen must receive every new order")
	}
}
