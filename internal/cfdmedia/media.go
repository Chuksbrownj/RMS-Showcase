// Package cfdmedia stores the pictures and videos that the Customer Facing
package cfdmedia

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Size ceilings.
const (
	MaxImageBytes = 20 << 20 // 20 MB
	MaxVideoBytes = 56 << 20 // 56 MB
)

// ErrUnsupportedType is returned for a file that is neither a recognised image
var ErrUnsupportedType = errors.New("unsupported media type")

// ErrTooLarge is returned when the upload exceeds the ceiling for its kind.
var ErrTooLarge = errors.New("file too large")

// File is one stored carousel asset.
type File struct {
	URL string `json:"url"`
	// Name is the stored filename; also the delete key.
	Name string `json:"name"`
	OriginalName string `json:"originalName"`
	Type string `json:"type"`
	// SizeBytes and UploadedAt are for the settings list only.
	SizeBytes   int64  `json:"sizeBytes"`
	UploadedAt  string `json:"uploadedAt"`
	WorkspaceID string `json:"workspaceId,omitempty"`
}

// imageExts and videoExts are the formats a customer-facing display can
var imageExts = map[string]bool{
	".jpg": true, ".jpeg": true, ".png": true, ".gif": true,
	".webp": true, ".bmp": true,
}

var videoExts = map[string]bool{
	".mp4": true, ".webm": true, ".ogv": true, ".m4v": true, ".mov": true,
}

// Classify reports whether ext is a supported media kind, and which kind.
func Classify(ext string) (kind string, ok bool) {
	ext = strings.ToLower(ext)
	switch {
	case imageExts[ext]:
		return "image", true
	case videoExts[ext]:
		return "video", true
	}
	return "", false
}

// MaxBytesFor returns the size ceiling for a kind.
func MaxBytesFor(kind string) int64 {
	if kind == "video" {
		return MaxVideoBytes
	}
	return MaxImageBytes
}

// rootOverride forces Root() to a specific directory.
var rootOverride string

// SetRoot pins the media directory. Passing "" restores automatic resolution.
func SetRoot(dir string) { rootOverride = dir }

// Root is the directory holding every uploaded asset.
func Root() string {
	if rootOverride != "" {
		_ = os.MkdirAll(rootOverride, 0o755)
		return rootOverride
	}

	base := ""
	if exe, err := os.Executable(); err == nil {
		base = filepath.Dir(exe)
	}
	if base == "" {
		if wd, err := os.Getwd(); err == nil {
			base = wd
		}
	}

	// 1. If an existing media/cfd folder already exists in base or bin, use it
	if info, err := os.Stat(filepath.Join(base, "media", "cfd")); err == nil && info.IsDir() {
		return filepath.Join(base, "media", "cfd")
	}
	if info, err := os.Stat(filepath.Join(base, "bin", "media", "cfd")); err == nil && info.IsDir() {
		return filepath.Join(base, "bin", "media", "cfd")
	}
	if wd, err := os.Getwd(); err == nil {
		if info, err := os.Stat(filepath.Join(wd, "bin", "media", "cfd")); err == nil && info.IsDir() {
			return filepath.Join(wd, "bin", "media", "cfd")
		}
		if info, err := os.Stat(filepath.Join(wd, "media", "cfd")); err == nil && info.IsDir() {
			return filepath.Join(wd, "media", "cfd")
		}
	}

	candidate := filepath.Join(base, "media", "cfd")
	if err := os.MkdirAll(candidate, 0o755); err == nil {
		return candidate
	}
	fallback := filepath.Join("media", "cfd")
	_ = os.MkdirAll(fallback, 0o755)
	return fallback
}

// WorkspaceDir is the directory for one workspace's uploads.
func WorkspaceDir(workspace string) string {
	return filepath.Join(Root(), sanitizeSegment(workspace))
}

// sanitizeSegment reduces an arbitrary string to something safe to use as a
func sanitizeSegment(s string) string {
	s = strings.TrimSpace(s)
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == '_' || r == '-':
			b.WriteRune(r)
		}
	}
	out := b.String()
	if out == "" {
		return "GLOBAL"
	}
	if len(out) > 40 {
		out = out[:40]
	}
	return out
}

// storedName builds a collision-proof, sortable filename. The extension is the
func storedName(original, ext string) string {
	base := strings.TrimSuffix(original, filepath.Ext(original))
	var b strings.Builder
	for _, r := range base {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == '_' || r == '-':
			b.WriteRune(r)
		case r == ' ':
			b.WriteRune('-')
		}
	}
	slug := b.String()
	if slug == "" {
		slug = "media"
	}
	if len(slug) > 40 {
		slug = slug[:40]
	}

	var entropy [3]byte
	if _, err := rand.Read(entropy[:]); err != nil {
		return fmt.Sprintf("%s-%s-%d%s", time.Now().Format("20060102-150405-000000"), slug, time.Now().UnixNano(), ext)
	}
	return fmt.Sprintf("%s-%s-%s%s",
		time.Now().Format("20060102-150405"), slug, hex.EncodeToString(entropy[:]), ext)
}

// Save writes an uploaded reader to disk for the given workspace and returns the
func Save(workspace, srcName string, size int64, src io.Reader) (*File, error) {
	ext := strings.ToLower(filepath.Ext(srcName))
	kind, ok := Classify(ext)
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrUnsupportedType, ext)
	}
	if max := MaxBytesFor(kind); size > max {
		return nil, fmt.Errorf("%w: %s is %d bytes, limit is %d", ErrTooLarge, ext, size, max)
	}

	dir := WorkspaceDir(workspace)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("create media dir: %w", err)
	}

	// Generate up front; on the astronomically unlikely name collision, retry.
	for attempt := 0; attempt < 5; attempt++ {
		name := storedName(srcName, ext)
		full := filepath.Join(dir, name)

		// O_EXCL so two concurrent uploads can never share a filename.
		f, err := os.OpenFile(full, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if err != nil {
			if os.IsExist(err) {
				continue
			}
			return nil, fmt.Errorf("create file: %w", err)
		}

		limited := io.LimitReader(src, MaxBytesFor(kind)+1)
		written, copyErr := io.Copy(f, limited)
		closeErr := f.Close()

		if copyErr != nil {
			_ = os.Remove(full)
			return nil, fmt.Errorf("write file: %w", copyErr)
		}
		if closeErr != nil {
			_ = os.Remove(full)
			return nil, fmt.Errorf("close file: %w", closeErr)
		}
		if written > MaxBytesFor(kind) {
			_ = os.Remove(full)
			return nil, fmt.Errorf("%w: exceeds %d bytes", ErrTooLarge, MaxBytesFor(kind))
		}

		kindOut, _ := Classify(ext)
		return &File{
			URL:          "/media/cfd/" + sanitizeSegment(workspace) + "/" + name,
			Name:         name,
			OriginalName: srcName,
			Type:         kindOut,
			SizeBytes:    written,
			UploadedAt:   time.Now().UTC().Format(time.RFC3339),
			WorkspaceID:  sanitizeSegment(workspace),
		}, nil
	}
	return nil, errors.New("could not allocate a unique filename")
}

// URLFor is the public URL of a stored file name within a workspace.
func URLFor(workspace, name string) string {
	return "/media/cfd/" + sanitizeSegment(workspace) + "/" + name
}

// List returns every stored asset for a workspace, newest first.
func List(workspace string) []File {
	dir := WorkspaceDir(workspace)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return []File{}
	}

	out := make([]File, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		kind, ok := Classify(filepath.Ext(name))
		if !ok {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		out = append(out, File{
			URL:         URLFor(workspace, name),
			Name:        name,
			Type:        kind,
			SizeBytes:   info.Size(),
			UploadedAt:  info.ModTime().UTC().Format(time.RFC3339),
			WorkspaceID: sanitizeSegment(workspace),
		})
	}

	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out
}

// Delete removes a stored file. The name is sanitised to a bare filename first,
func Delete(workspace, name string) bool {
	name = filepath.Base(strings.ReplaceAll(name, "\\", "/"))
	if name == "." || name == ".." || name == "" {
		return false
	}
	if _, ok := Classify(filepath.Ext(name)); !ok {
		return false
	}
	err := os.Remove(filepath.Join(WorkspaceDir(workspace), name))
	return err == nil
}

// Exists reports whether a stored file is present, used when loading settings
func Exists(workspace, name string) bool {
	if name == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(WorkspaceDir(workspace), filepath.Base(name)))
	return err == nil
}
