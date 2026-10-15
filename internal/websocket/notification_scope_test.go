package websocket

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

func cfdClient(ws string, global bool) *Client {
	return &Client{
		Type:        ClientCFD,
		send:        make(chan []byte, 4),
		TerminalID:  "register-1",
		Workspace:   &ClientWorkspace{WorkspaceID: models.WorkspaceID(ws), IsGlobal: global},
	}
}

func decodeNotification(t *testing.T, raw []byte) models.Notification {
	t.Helper()
	var ev struct {
		Type    string               `json:"type"`
		Payload models.Notification `json:"payload"`
	}
	if err := json.Unmarshal(raw, &ev); err != nil {
		t.Fatalf("decode event: %v", err)
	}
	return ev.Payload
}

// Restaurant and Bar & Grill are separate venues-in-one: a clock-in or order
// alert from one must never surface in the other's notification bell.
func TestBroadcastNotificationIsWorkspaceScoped(t *testing.T) {
	hub := NewHub()
	go hub.Run()
	defer func() { hub.Stop(); hub.Wait() }()

	restaurant := cfdClient(string(models.WorkspaceRestaurant), false)
	barGrill := cfdClient(string(models.WorkspaceBarGrill), false)
	hub.register <- restaurant
	hub.register <- barGrill
	time.Sleep(10 * time.Millisecond)

	hub.BroadcastNotification(models.Notification{
		ID: "n1", Type: "staff", Message: "Bar & Grill staff clocked in",
		WorkspaceID: string(models.WorkspaceBarGrill), Severity: "INFO",
	}, "")

	select {
	case raw := <-barGrill.send:
		if got := decodeNotification(t, raw); got.ID != "n1" {
			t.Errorf("expected n1, got %q", got.ID)
		}
	default:
		t.Fatal("Bar & Grill client should have received its own workspace's notification")
	}

	select {
	case raw := <-restaurant.send:
		t.Fatalf("Restaurant bell must not receive a Bar & Grill notification, got %q", decodeNotification(t, raw).Message)
	default:
	}
}

func TestBroadcastNotificationUnscopedGoesToGlobalOnly(t *testing.T) {
	hub := NewHub()
	go hub.Run()
	defer func() { hub.Stop(); hub.Wait() }()

	global := cfdClient("", true)
	restaurant := cfdClient(string(models.WorkspaceRestaurant), false)
	hub.register <- global
	hub.register <- restaurant
	time.Sleep(10 * time.Millisecond)

	// A notification with no workspace cannot be attributed to one workspace,
	// so it belongs to the whole-venue (superadmin) view alone.
	hub.BroadcastNotification(models.Notification{
		ID: "n2", Type: "whatsapp", Message: "WhatsApp message", Severity: "INFO",
	}, "")

	select {
	case <-global.send:
	default:
		t.Fatal("global client should receive an unscoped notification")
	}
	select {
	case raw := <-restaurant.send:
		t.Fatalf("a workspace-scoped client must not receive an unscoped notification, got %q", decodeNotification(t, raw).Message)
	default:
	}
}