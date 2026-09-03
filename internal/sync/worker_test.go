package dbsync

import (
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

func TestNewInMemoryLocalStore(t *testing.T) {
	store := NewInMemoryLocalStore()
	pending, err := store.ListPendingSync()
	if err != nil {
		t.Fatalf("ListPendingSync: %v", err)
	}
	if len(pending) != 0 {
		t.Errorf("expected empty, got %d", len(pending))
	}
}

func TestLocalStore_SaveAndGet(t *testing.T) {
	store := NewInMemoryLocalStore()
	order := &models.MasterOrder{OrderID: "ord_001", Status: models.OrderStatusPending}

	if err := store.SaveOrder(order); err != nil {
		t.Fatalf("SaveOrder: %v", err)
	}

	got, err := store.GetOrder("ord_001")
	if err != nil {
		t.Fatalf("GetOrder: %v", err)
	}
	if got.OrderID != "ord_001" {
		t.Errorf("expected ord_001, got %q", got.OrderID)
	}
}

func TestLocalStore_GetNotFound(t *testing.T) {
	store := NewInMemoryLocalStore()
	_, err := store.GetOrder("nonexistent")
	if err == nil {
		t.Fatal("expected error for nonexistent order")
	}
}

func TestLocalStore_ListPendingSync(t *testing.T) {
	store := NewInMemoryLocalStore()

	store.SaveOrder(&models.MasterOrder{OrderID: "a"})
	store.SaveOrder(&models.MasterOrder{OrderID: "b"})
	store.MarkSynced("a")

	pending, _ := store.ListPendingSync()
	if len(pending) != 1 {
		t.Fatalf("expected 1 pending, got %d", len(pending))
	}
	if pending[0].OrderID != "b" {
		t.Errorf("expected 'b', got %q", pending[0].OrderID)
	}
}

func TestNewNoopCloudStore(t *testing.T) {
	cloud := NewNoopCloudStore(true)
	if !cloud.IsOnline() {
		t.Error("expected online")
	}

	cloud2 := NewNoopCloudStore(false)
	if cloud2.IsOnline() {
		t.Error("expected offline")
	}
}

func TestNoopCloud_UpsertOrder(t *testing.T) {
	cloud := NewNoopCloudStore(true)
	err := cloud.UpsertOrder(&models.MasterOrder{OrderID: "test"})
	if err != nil {
		t.Fatalf("UpsertOrder: %v", err)
	}
}

func TestWorker_EnqueueAndProcess(t *testing.T) {
	local := NewInMemoryLocalStore()
	cloud := NewNoopCloudStore(true)
	worker := NewWorker(local, cloud)

	order := &models.MasterOrder{OrderID: "w_001", Status: models.OrderStatusPending}
	worker.Enqueue(order)

	// Give the queue a moment
	// Manually process by running worker briefly
	go worker.Run()

	// Enqueue another and let it be processed
	order2 := &models.MasterOrder{OrderID: "w_002", Status: models.OrderStatusPending}
	worker.Enqueue(order2)

	// Stop the worker
	worker.Stop()
	worker.Wait()

	// Both should be saved locally
	saved, _ := local.GetOrder("w_001")
	if saved == nil {
		t.Error("expected w_001 to be saved")
	}
}

func TestWorker_StopDrainsQueue(t *testing.T) {
	local := NewInMemoryLocalStore()
	cloud := NewNoopCloudStore(false) // offline
	worker := NewWorker(local, cloud)

	go worker.Run()

	// Enqueue several
	for i := 0; i < 5; i++ {
		worker.Enqueue(&models.MasterOrder{OrderID: "drain_" + string(rune('0'+i))})
	}

	worker.Stop()
	worker.Wait()

	// All should be saved to local store
	pending, _ := local.ListPendingSync()
	if len(pending) != 5 {
		t.Errorf("expected 5 pending after drain, got %d", len(pending))
	}
}
