package logger

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestRotatingLogWriter(t *testing.T) {
	tempDir, err := os.MkdirTemp("", "rms_log_test_*")
	if err != nil {
		t.Fatalf("failed to create temp dir: %v", err)
	}
	defer os.RemoveAll(tempDir)

	logPath := filepath.Join(tempDir, "test.log")
	maxSize := int64(100) // 100 bytes
	maxBackups := 3

	w, err := NewRotatingLogWriter(logPath, maxSize, maxBackups)
	if err != nil {
		t.Fatalf("failed to create rotating log writer: %v", err)
	}
	defer w.Close()

	// Write 50 bytes
	chunk1 := []byte("12345678901234567890123456789012345678901234567890")
	if n, err := w.Write(chunk1); err != nil || n != len(chunk1) {
		t.Fatalf("failed to write chunk1: %v", err)
	}

	// File should not have rotated yet
	if _, err := os.Stat(logPath + ".1"); !os.IsNotExist(err) {
		t.Fatalf("expected test.log.1 to not exist yet")
	}

	// Write another 60 bytes (total 110 > 100) -> should trigger rotation
	chunk2 := []byte("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ12345678")
	if n, err := w.Write(chunk2); err != nil || n != len(chunk2) {
		t.Fatalf("failed to write chunk2: %v", err)
	}

	// test.log.1 should now exist
	if _, err := os.Stat(logPath + ".1"); os.IsNotExist(err) {
		t.Fatalf("expected test.log.1 to exist after rotation")
	}

	// Trigger more rotations
	for i := 2; i <= 5; i++ {
		largeChunk := []byte(fmt.Sprintf("iteration_%d_123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890", i))
		if _, err := w.Write(largeChunk); err != nil {
			t.Fatalf("failed to write in loop: %v", err)
		}
	}

	// Backups should exist up to maxBackups (3)
	for i := 1; i <= maxBackups; i++ {
		p := fmt.Sprintf("%s.%d", logPath, i)
		if _, err := os.Stat(p); os.IsNotExist(err) {
			t.Errorf("expected backup %s to exist", p)
		}
	}

	// test.log.4 should NOT exist because maxBackups is 3
	if _, err := os.Stat(logPath + ".4"); !os.IsNotExist(err) {
		t.Errorf("expected test.log.4 to NOT exist (retained max 3)")
	}
}

func TestRotatingLogWriter_StartupRotation(t *testing.T) {
	tempDir, err := os.MkdirTemp("", "rms_startup_log_test_*")
	if err != nil {
		t.Fatalf("failed to create temp dir: %v", err)
	}
	defer os.RemoveAll(tempDir)

	logPath := filepath.Join(tempDir, "startup.log")
	// Pre-create an oversized file
	oversizedData := make([]byte, 500)
	if err := os.WriteFile(logPath, oversizedData, 0666); err != nil {
		t.Fatalf("failed to write oversized file: %v", err)
	}

	maxSize := int64(100) // 100 bytes limit
	w, err := NewRotatingLogWriter(logPath, maxSize, 3)
	if err != nil {
		t.Fatalf("failed to create writer: %v", err)
	}
	defer w.Close()

	// Verify startup.log.1 exists with the old 500 bytes
	fi1, err := os.Stat(logPath + ".1")
	if err != nil {
		t.Fatalf("expected startup.log.1 to exist after startup rotation: %v", err)
	}
	if fi1.Size() != 500 {
		t.Errorf("expected startup.log.1 size 500, got %d", fi1.Size())
	}

	// Verify the active log is new/empty (or contains only what we now write)
	if _, err := w.Write([]byte("fresh log line")); err != nil {
		t.Fatalf("failed to write to fresh log: %v", err)
	}

	fiCurrent, err := os.Stat(logPath)
	if err != nil {
		t.Fatalf("failed to stat current log: %v", err)
	}
	if fiCurrent.Size() != int64(len("fresh log line")) {
		t.Errorf("expected current log size %d, got %d", len("fresh log line"), fiCurrent.Size())
	}
}
