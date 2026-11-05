package main

import (
	"sync"
	"time"
)

type clientTelemetry struct {
	QueueDepth            int    `json:"queue_depth"`
	TransactionQueueDepth int    `json:"transaction_queue_depth"`
	Online                bool   `json:"online"`
	Visibility            string `json:"visibility,omitempty"`
	Page                  string `json:"page,omitempty"`
	UIVersion             string `json:"ui_version,omitempty"`
	CapturedAt            string `json:"captured_at,omitempty"`
	ReceivedAt            string `json:"received_at,omitempty"`
}

type telemetryStore struct {
	mu   sync.RWMutex
	last clientTelemetry
	has  bool
}

func (s *telemetryStore) set(t clientTelemetry) {
	if s == nil {
		return
	}
	if t.QueueDepth < 0 {
		t.QueueDepth = 0
	}
	if t.TransactionQueueDepth < 0 {
		t.TransactionQueueDepth = 0
	}
	if t.CapturedAt == "" {
		t.CapturedAt = time.Now().UTC().Format(time.RFC3339)
	}
	t.ReceivedAt = time.Now().UTC().Format(time.RFC3339)

	s.mu.Lock()
	s.last = t
	s.has = true
	s.mu.Unlock()
}

func (s *telemetryStore) snapshot() (clientTelemetry, bool) {
	if s == nil {
		return clientTelemetry{}, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.last, s.has
}
