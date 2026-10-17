package logger

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
)

// RotatingLogWriter is a thread-safe io.WriteCloser that automatically
// rotates log files when they reach maxSize bytes, keeping up to maxBackups archives.
type RotatingLogWriter struct {
	mu         sync.Mutex
	filePath   string
	maxSize    int64
	maxBackups int
	file       *os.File
	currSize   int64
}

// NewRotatingLogWriter creates or opens a rotating log file.
// If the existing file already exceeds maxSize, it rotates immediately.
func NewRotatingLogWriter(filePath string, maxSize int64, maxBackups int) (*RotatingLogWriter, error) {
	if maxSize <= 0 {
		maxSize = 10 * 1024 * 1024 // Default 10MB
	}
	if maxBackups <= 0 {
		maxBackups = 3 // Default 3 backups
	}

	dir := filepath.Dir(filePath)
	if dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0755); err != nil {
			return nil, fmt.Errorf("failed to create log directory: %w", err)
		}
	}

	w := &RotatingLogWriter{
		filePath:   filePath,
		maxSize:    maxSize,
		maxBackups: maxBackups,
	}

	// Check if existing file exceeds maxSize
	if fi, err := os.Stat(filePath); err == nil {
		w.currSize = fi.Size()
		if w.currSize >= w.maxSize {
			if err := w.rotate(); err == nil {
				return w, nil
			}
		}
	}

	if err := w.openCurrent(); err != nil {
		return nil, err
	}

	return w, nil
}

func (w *RotatingLogWriter) openCurrent() error {
	f, err := os.OpenFile(w.filePath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0666)
	if err != nil {
		return err
	}
	w.file = f
	if fi, err := f.Stat(); err == nil {
		w.currSize = fi.Size()
	} else {
		w.currSize = 0
	}
	return nil
}

func (w *RotatingLogWriter) rotate() error {
	if w.file != nil {
		_ = w.file.Close()
		w.file = nil
	}

	// Shift historical archives: .3 -> deleted, .2 -> .3, .1 -> .2, log -> .1
	for i := w.maxBackups - 1; i >= 1; i-- {
		src := fmt.Sprintf("%s.%d", w.filePath, i)
		dst := fmt.Sprintf("%s.%d", w.filePath, i+1)
		if _, err := os.Stat(src); err == nil {
			_ = os.Remove(dst)
			if err := os.Rename(src, dst); err != nil {
				// Copy-and-truncate fallback for archives
				if srcF, oErr := os.Open(src); oErr == nil {
					if dstF, cErr := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0666); cErr == nil {
						_, _ = io.Copy(dstF, srcF)
						_ = dstF.Close()
					}
					_ = srcF.Close()
					_ = os.Remove(src)
				}
			}
		}
	}

	// Rotate base log file to .1
	if _, err := os.Stat(w.filePath); err == nil {
		firstBackup := fmt.Sprintf("%s.1", w.filePath)
		_ = os.Remove(firstBackup)
		if err := os.Rename(w.filePath, firstBackup); err != nil {
			// Windows fallback: if file is held open by another process/handle,
			// copy contents to .1 and truncate active file to 0 bytes.
			if srcF, oErr := os.Open(w.filePath); oErr == nil {
				if dstF, cErr := os.OpenFile(firstBackup, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0666); cErr == nil {
					_, _ = io.Copy(dstF, srcF)
					_ = dstF.Close()
				}
				_ = srcF.Close()
				_ = os.Truncate(w.filePath, 0)
			}
		}
	}

	w.currSize = 0
	return w.openCurrent()
}

// Write writes data to the log file, automatically rotating if size exceeds maxSize.
func (w *RotatingLogWriter) Write(p []byte) (n int, err error) {
	w.mu.Lock()
	defer w.mu.Unlock()

	writeLen := int64(len(p))
	if w.currSize+writeLen > w.maxSize {
		if rotErr := w.rotate(); rotErr != nil {
			if w.file == nil {
				return 0, rotErr
			}
		}
	}

	if w.file == nil {
		if err := w.openCurrent(); err != nil {
			return 0, err
		}
	}

	n, err = w.file.Write(p)
	w.currSize += int64(n)
	return n, err
}

// Close closes the underlying log file.
func (w *RotatingLogWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()

	if w.file != nil {
		err := w.file.Close()
		w.file = nil
		return err
	}
	return nil
}
