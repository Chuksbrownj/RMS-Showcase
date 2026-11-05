package main

import (
	"errors"
	"testing"
)

func TestPrintSpoolDurableLifecycle(t *testing.T) {
	spool := newPrintSpool(t.TempDir())
	job := spooledPrintJob{
		JobID:       "job-1",
		PrinterName: "Bar Printer",
		DataBase64:  "G0A=",
	}

	if err := spool.Enqueue(job); err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	if err := spool.Enqueue(job); err != nil {
		t.Fatalf("duplicate enqueue should be idempotent: %v", err)
	}

	jobs, err := spool.List()
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(jobs) != 1 || jobs[0].JobID != job.JobID {
		t.Fatalf("expected one spooled job, got %+v", jobs)
	}

	// A new client instance must see the same durable entry.
	restarted := newPrintSpool(spool.dir)
	jobs, err = restarted.List()
	if err != nil || len(jobs) != 1 || jobs[0].JobID != job.JobID {
		t.Fatalf("spool did not survive restart: jobs=%+v err=%v", jobs, err)
	}

	if err := restarted.Fail(job.JobID, errors.New("printer offline")); err != nil {
		t.Fatalf("fail: %v", err)
	}
	jobs, _ = restarted.List()
	if jobs[0].Attempts != 1 || jobs[0].NextAttemptAt == 0 {
		t.Fatalf("expected retry metadata, got %+v", jobs[0])
	}

	if err := restarted.Remove(job.JobID); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if depth := restarted.Depth(); depth != 0 {
		t.Fatalf("expected empty spool, got depth %d", depth)
	}

	called := false
	err = restarted.ExecuteIfPresent(job, func(spooledPrintJob) error {
		called = true
		return nil
	})
	if !errors.Is(err, errSpoolEntryGone) || called {
		t.Fatalf("removed job should not print again: err=%v called=%v", err, called)
	}
}
