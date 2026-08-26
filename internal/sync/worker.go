package dbsync

import (
	"log"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

type JobType string

const (
	JobOrder JobType = "ORDER"
)

type SyncJob struct {
	Type  JobType
	Order *models.MasterOrder
}

type Worker struct {
	queue   chan SyncJob
	local   LocalStore
	cloud   CloudStore
	done    chan struct{}
	stopped chan struct{}
}

func NewWorker(local LocalStore, cloud CloudStore) *Worker {
	return &Worker{
		queue:   make(chan SyncJob, 256),
		local:   local,
		cloud:   cloud,
		done:    make(chan struct{}),
		stopped: make(chan struct{}),
	}
}

func (w *Worker) Enqueue(order *models.MasterOrder) {
	select {
	case w.queue <- SyncJob{Type: JobOrder, Order: order}:
	default:
		log.Printf("[SYNC] queue full, saving %s to local only", order.OrderID)
		_ = w.local.SaveOrder(order)
	}
}

func (w *Worker) Run() {
	defer close(w.stopped)

	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case job := <-w.queue:
			w.processJob(job)

		case <-ticker.C:
			w.flushPending()

		case <-w.done:
			w.drainQueue()
			return
		}
	}
}

func (w *Worker) Stop() {
	close(w.done)
}

func (w *Worker) Wait() {
	<-w.stopped
}

func (w *Worker) processJob(job SyncJob) {
	if err := w.local.SaveOrder(job.Order); err != nil {
		log.Printf("[SYNC] local save failed: %v", err)
		return
	}

	if !w.cloud.IsOnline() {
		return
	}

	if err := w.cloud.UpsertOrder(job.Order); err != nil {
		log.Printf("[SYNC] cloud upsert failed for %s: %v", job.Order.OrderID, err)
		return
	}
	_ = w.local.MarkSynced(job.Order.OrderID)
}

func (w *Worker) flushPending() {
	if !w.cloud.IsOnline() {
		return
	}

	pending, err := w.local.ListPendingSync()
	if err != nil || len(pending) == 0 {
		return
	}

	log.Printf("[SYNC] flushing %d pending orders to cloud", len(pending))
	for _, order := range pending {
		if err := w.cloud.UpsertOrder(order); err != nil {
			log.Printf("[SYNC] flush failed for %s: %v", order.OrderID, err)
			continue
		}
		_ = w.local.MarkSynced(order.OrderID)
	}
}

func (w *Worker) drainQueue() {
	for {
		select {
		case job := <-w.queue:
			_ = w.local.SaveOrder(job.Order)
		default:
			return
		}
	}
}
