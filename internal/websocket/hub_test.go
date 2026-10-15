package websocket

import (
	"sync"
	"testing"
	"time"
)

func TestHubRegisterUnregister(t *testing.T) {
	hub := NewHub()
	go hub.Run()
	defer func() { hub.Stop(); hub.Wait() }()

	client := &Client{Type: ClientTablet, send: make(chan []byte, 4)}
	hub.register <- client

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		hub.unregister <- client
	}()
	wg.Wait()
}

func TestHubConcurrentAccess(t *testing.T) {
	hub := NewHub()
	go hub.Run()
	defer func() { hub.Stop(); hub.Wait() }()

	const n = 50
	var wg sync.WaitGroup
	wg.Add(n)

	for i := 0; i < n; i++ {
		go func() {
			defer wg.Done()
			c := &Client{Type: ClientDashboard, send: make(chan []byte, 4)}
			hub.register <- c
			hub.unregister <- c
		}()
	}
	wg.Wait()
}

func TestBroadcastCFDCartUpdateIsTerminalScoped(t *testing.T) {
	hub := NewHub()
	go hub.Run()
	defer func() { hub.Stop(); hub.Wait() }()

	// The rear pole display bolted to register-1.
	pole := &Client{Type: ClientCFD, TerminalID: "register-1", send: make(chan []byte, 4)}
	// A shared graphical customer display (no terminal_id) still sees the workspace.
	shared := &Client{Type: ClientCFD, send: make(chan []byte, 4)}

	hub.register <- pole
	hub.register <- shared
	time.Sleep(10 * time.Millisecond)

	hub.BroadcastCFDCartUpdate("table-1", map[string]interface{}{
		"terminalId": "register-1",
		"workspace":  "BAR_GRILL",
		"total":      285.60,
	})

	select {
	case <-pole.send:
	case <-time.After(50 * time.Millisecond):
		t.Fatal("pole display did not receive its own register's cart")
	}
	select {
	case <-shared.send:
	default:
		t.Fatal("shared CFD should still receive the cart broadcast")
	}

	// A colleague's tablet cart must not move this register's rear display.
	hub.BroadcastCFDCartUpdate("table-1", map[string]interface{}{
		"terminalId": "tablet-7",
		"workspace":  "BAR_GRILL",
		"total":      12.00,
	})

	select {
	case <-pole.send:
		t.Fatal("pole display must ignore another terminal's cart")
	case <-time.After(50 * time.Millisecond):
	}
}

func TestBroadcastEntityFilter(t *testing.T) {
	hub := NewHub()
	go hub.Run()
	defer func() { hub.Stop(); hub.Wait() }()

	barKDS := &Client{Type: ClientKDS, EntityID: "BAR", send: make(chan []byte, 4)}
	grillKDS := &Client{Type: ClientKDS, EntityID: "GRILL", send: make(chan []byte, 4)}

	hub.register <- barKDS
	hub.register <- grillKDS

	time.Sleep(10 * time.Millisecond)

	hub.BroadcastKDSNewSubticket("BAR", map[string]string{"entity": "BAR"})

	select {
	case msg := <-barKDS.send:
		if len(msg) == 0 {
			t.Fatal("expected non-empty message for BAR KDS")
		}
	case <-time.After(50 * time.Millisecond):
		t.Fatal("BAR KDS did not receive broadcast")
	}

	select {
	case <-grillKDS.send:
		t.Fatal("GRILL KDS should not have received BAR broadcast")
	default:
	}
}
