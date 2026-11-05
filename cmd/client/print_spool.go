package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

var errSpoolEntryGone = errors.New("print spool entry no longer exists")

// spooledPrintJob is a print job that survived a client restart. It is a
// hardware-delivery queue only: the server remains the source of truth for
// orders, payments, and business state.
type spooledPrintJob struct {
	JobID         string `json:"job_id"`
	PrinterName   string `json:"printer_name"`
	DataBase64    string `json:"data_base64"`
	CreatedAt     int64  `json:"created_at"`
	UpdatedAt     int64  `json:"updated_at"`
	Attempts      int    `json:"attempts"`
	LastError     string `json:"last_error,omitempty"`
	NextAttemptAt int64  `json:"next_attempt_at,omitempty"`
}

type printSpool struct {
	dir    string
	mu     sync.Mutex
	execMu sync.Mutex
}

func newPrintSpool(dir string) *printSpool {
	return &printSpool{dir: dir}
}

func (s *printSpool) pathFor(jobID string) string {
	sum := sha256.Sum256([]byte(jobID))
	return filepath.Join(s.dir, "job_"+hex.EncodeToString(sum[:16])+".json")
}

func (s *printSpool) Enqueue(job spooledPrintJob) error {
	if strings.TrimSpace(job.JobID) == "" {
		return fmt.Errorf("print spool: job id is required")
	}
	if s.dir == "" {
		return fmt.Errorf("print spool: directory is not configured")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if err := os.MkdirAll(s.dir, 0700); err != nil {
		return err
	}
	target := s.pathFor(job.JobID)
	if _, err := os.Stat(target); err == nil {
		return nil // already spooled; a redelivery must not duplicate it
	}

	now := time.Now().Unix()
	if job.CreatedAt == 0 {
		job.CreatedAt = now
	}
	// Give the synchronous print attempt time to finish before the background
	// retry loop can pick the same job up. A crash still leaves it durable.
	job.NextAttemptAt = now + 60
	job.UpdatedAt = now

	data, err := json.Marshal(job)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(s.dir, ".job-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		os.Remove(tmpName)
		return err
	}
	log.Printf("[PrinterProxy] Spooled print job %s for %s", job.JobID, job.PrinterName)
	return nil
}

func (s *printSpool) load(jobID string) (spooledPrintJob, error) {
	var job spooledPrintJob
	data, err := os.ReadFile(s.pathFor(jobID))
	if err != nil {
		return job, err
	}
	err = json.Unmarshal(data, &job)
	return job, err
}

func (s *printSpool) write(job spooledPrintJob) error {
	if err := os.MkdirAll(s.dir, 0700); err != nil {
		return err
	}
	job.UpdatedAt = time.Now().Unix()
	data, err := json.Marshal(job)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(s.dir, ".job-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, s.pathFor(job.JobID)); err != nil {
		os.Remove(tmpName)
		return err
	}
	return nil
}

func (s *printSpool) Remove(jobID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	err := os.Remove(s.pathFor(jobID))
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

// Execute serializes printer access so the synchronous attempt and the
// background retry loop can never print the same job at the same time.
func (s *printSpool) Execute(job spooledPrintJob, execute func(spooledPrintJob) error) error {
	s.execMu.Lock()
	defer s.execMu.Unlock()
	return execute(job)
}

// ExecuteIfPresent is the background-retry variant: after waiting for the
// print lock it re-checks that the entry still exists, because a synchronous
// attempt may have completed and removed it while the retry was waiting.
func (s *printSpool) ExecuteIfPresent(job spooledPrintJob, execute func(spooledPrintJob) error) error {
	s.execMu.Lock()
	defer s.execMu.Unlock()
	if _, err := os.Stat(s.pathFor(job.JobID)); err != nil {
		if os.IsNotExist(err) {
			return errSpoolEntryGone
		}
		return err
	}
	return execute(job)
}

// Fail records a failed attempt with exponential backoff. The payload stays on
// disk until a printer accepts it, so a power cut or crash cannot lose a bill.
func (s *printSpool) Fail(jobID string, printErr error) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	job, err := s.load(jobID)
	if err != nil {
		return err
	}
	job.Attempts++
	job.LastError = "print failed"
	if printErr != nil {
		job.LastError = printErr.Error()
	}
	delay := 15 * (1 << minInt(job.Attempts, 5))
	if delay > 300 {
		delay = 300
	}
	job.NextAttemptAt = time.Now().Add(time.Duration(delay) * time.Second).Unix()
	return s.write(job)
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func (s *printSpool) List() ([]spooledPrintJob, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.listLocked()
}

func (s *printSpool) listLocked() ([]spooledPrintJob, error) {
	if s.dir == "" {
		return nil, nil
	}
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}

	jobs := make([]spooledPrintJob, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(s.dir, entry.Name()))
		if err != nil {
			continue
		}
		var job spooledPrintJob
		if json.Unmarshal(data, &job) != nil || job.JobID == "" {
			continue
		}
		jobs = append(jobs, job)
	}
	sort.Slice(jobs, func(i, j int) bool { return jobs[i].CreatedAt < jobs[j].CreatedAt })
	return jobs, nil
}

// Depth reports pending spool entries without exposing payloads (safe for
// diagnostics/support bundles).
func (s *printSpool) Depth() int {
	jobs, err := s.List()
	if err != nil {
		return 0
	}
	return len(jobs)
}

// Run retries due jobs in the background. A successful retry removes the file;
// a failed one stays queued with a longer backoff.
func (s *printSpool) Run(stop <-chan struct{}, execute func(spooledPrintJob) error) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			jobs, err := s.List()
			if err != nil {
				log.Printf("[PrinterProxy] Spool scan failed: %v", err)
				continue
			}
			now := time.Now().Unix()
			for _, job := range jobs {
				if job.NextAttemptAt > now {
					continue
				}
				err := s.ExecuteIfPresent(job, execute)
				if err == nil {
					_ = s.Remove(job.JobID)
					log.Printf("[PrinterProxy] Spool retry succeeded for %s", job.JobID)
				} else if errors.Is(err, errSpoolEntryGone) {
					continue
				} else {
					_ = s.Fail(job.JobID, err)
					log.Printf("[PrinterProxy] Spool retry failed for %s: %v", job.JobID, err)
				}
			}
		}
	}
}
