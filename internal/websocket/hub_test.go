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
