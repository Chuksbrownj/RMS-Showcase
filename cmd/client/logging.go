package main

import (
	"fmt"
	"io"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
)

var (
	sensitiveJSONRe  = regexp.MustCompile(`(?i)("(?:token|auth_token|access_token|refresh_token|id_token|api_key|apikey|api_secret|secret|password|passwd|pwd|pin|signature|sig|client_token)"\s*:\s*")([^"]*)(")`)
	sensitiveQueryRe = regexp.MustCompile(`(?i)((?:^|[?&;\s])(?:token|auth_token|access_token|refresh_token|id_token|api_key|apikey|api_secret|secret|password|passwd|pwd|pin|signature|sig|client_token)=)([^&\s"'<>]+)`)
	bearerTokenRe    = regexp.MustCompile(`(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}`)
	jwtRe            = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`)
	clientTokenRe    = regexp.MustCompile(`(?i)(rms_client_token=)[^;\s]+`)
)

// redactString removes common credentials from a log line or a support-bundle
// text file. It is deliberately conservative: false positives are preferable
// to leaking a tunnel token or a staff JWT into a support archive.
func redactString(s string) string {
	if s == "" {
		return s
	}
	s = sensitiveJSONRe.ReplaceAllString(s, `${1}REDACTED${3}`)
	s = sensitiveQueryRe.ReplaceAllString(s, `${1}REDACTED`)
	s = bearerTokenRe.ReplaceAllString(s, `${1}REDACTED`)
	s = jwtRe.ReplaceAllString(s, "REDACTED_JWT")
	s = clientTokenRe.ReplaceAllString(s, `${1}REDACTED`)
	return s
}

func redactURLString(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return raw
	}
	redacted := redactString(raw)
	u, err := url.Parse(raw)
	if err != nil {
		return redacted
	}
	if u.User != nil {
		u.User = nil
	}
	if u.RawQuery != "" {
		q := u.Query()
		for key := range q {
			if isSensitiveKey(key) {
				q.Set(key, "REDACTED")
			}
		}
		u.RawQuery = q.Encode()
	}
	return redactString(u.String())
}

func isSensitiveKey(key string) bool {
	k := strings.ToLower(strings.TrimSpace(key))
	switch k {
	case "token", "auth_token", "access_token", "refresh_token", "id_token",
		"api_key", "apikey", "api_secret", "secret", "password", "passwd",
		"pwd", "pin", "signature", "sig", "client_token", "key":
		return true
	}
	return strings.HasSuffix(k, "_token") ||
		strings.HasSuffix(k, "_secret") ||
		strings.HasSuffix(k, "_password") ||
		strings.HasSuffix(k, "_key")
}

type redactingWriter struct {
	dst io.Writer
}

func (w redactingWriter) Write(p []byte) (int, error) {
	if w.dst == nil {
		return len(p), nil
	}
	clean := []byte(redactString(string(p)))
	if _, err := w.dst.Write(clean); err != nil {
		return 0, err
	}
	return len(p), nil
}

// rotatingWriter is a small, dependency-free size-based log rotator. It keeps
// the active log plus a bounded number of numbered backups.
type rotatingWriter struct {
	mu         sync.Mutex
	path       string
	maxSize    int64
	maxBackups int
	file       *os.File
	size       int64
}

func newRotatingWriter(path string, maxSize int64, maxBackups int) (*rotatingWriter, error) {
	if maxSize <= 0 {
		maxSize = 10 << 20
	}
	if maxBackups < 1 {
		maxBackups = 5
	}
	w := &rotatingWriter{
		path:       path,
		maxSize:    maxSize,
		maxBackups: maxBackups,
	}
	if err := w.openLocked(); err != nil {
		return nil, err
	}
	return w, nil
}

func (w *rotatingWriter) openLocked() error {
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return err
	}
	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return err
	}
	w.file = f
	w.size = st.Size()
	return nil
}

func (w *rotatingWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()

	if w.file == nil {
		if err := w.openLocked(); err != nil {
			return 0, err
		}
	}
	if w.size > 0 && w.size+int64(len(p)) > w.maxSize {
		if err := w.rotateLocked(); err != nil {
			return 0, err
		}
	}
	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}

func (w *rotatingWriter) rotateLocked() error {
	if w.file != nil {
		_ = w.file.Close()
		w.file = nil
	}

	_ = os.Remove(fmt.Sprintf("%s.%d", w.path, w.maxBackups))
	for i := w.maxBackups - 1; i >= 1; i-- {
		oldPath := fmt.Sprintf("%s.%d", w.path, i)
		newPath := fmt.Sprintf("%s.%d", w.path, i+1)
		_ = os.Remove(newPath)
		_ = os.Rename(oldPath, newPath)
	}
	renameErr := os.Rename(w.path, w.path+".1")
	if renameErr != nil {
		// Do not lose the current log if another process or antivirus holds
		// the file. Appending is safer than truncating or dropping records.
		return w.openLocked()
	}
	return w.openLocked()
}

func (w *rotatingWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		return nil
	}
	err := w.file.Close()
	w.file = nil
	return err
}
