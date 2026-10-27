// Package cfdmedia stores the pictures and videos that the Customer Facing
// Display (CFD) carousel plays.
//
// Why this exists: the carousel used to hold nothing but web URLs. That made the
// customer-facing display useless without an internet connection — and worse, a
// URL that stops resolving leaves a blank screen in front of the guests. Media
// now lives on the machine that owns the display and is served by the app
// itself, so the carousel works with the network cable pulled out.
//
// Layout on disk:
//
//	<app dir>/media/cfd/<workspace>/<stored name>
//
// The stored name is generated, never taken from the client, so a hostile
// filename cannot escape the media root or overwrite an unrelated file.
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
//
// These are not arbitrary: Fiber buffers a request body in memory, so the
// ceiling doubles as the worst-case RAM cost of one upload. 20 MB covers a 4K
// promo still with room to spare, and 56 MB is roughly a minute of 1080p —
// enough for a looping clip. Longer promos should be re-encoded or trimmed
// rather than raised, because raising this raises the memory every concurrent
// upload can cost the whole POS.
const (
	MaxImageBytes = 20 << 20 // 20 MB
	MaxVideoBytes = 56 << 20 // 56 MB
)

// ErrUnsupportedType is returned for a file that is neither a recognised image
// nor a recognised video.
var ErrUnsupportedType = errors.New("unsupported media type")

// ErrTooLarge is returned when the upload exceeds the ceiling for its kind.
var ErrTooLarge = errors.New("file too large")

// File is one stored carousel asset.
type File struct {
	// URL is what gets saved into the CFD settings blob and handed to the
	// display, e.g. "/media/cfd/RESTAURANT/20261014-091500-suya.jpg".
	URL string `json:"url"`
	// Name is the stored filename; also the delete key.
	Name string `json:"name"`
	// OriginalName is what the user's file was called, shown back in settings
	// so they can recognise it.
	OriginalName string `json:"originalName"`
	// Type is "image" or "video" — this is what tells the player which element
	// to render.
	Type string `json:"type"`
	// SizeBytes and UploadedAt are for the settings list only.
	SizeBytes   int64  `json:"sizeBytes"`
	UploadedAt  string `json:"uploadedAt"`
	WorkspaceID string `json:"workspaceId,omitempty"`
}

// imageExts and videoExts are the formats a customer-facing display can
// actually show. Anything outside these lists is rejected rather than stored,
// because a file the display cannot decode is a blank slide in front of guests.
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
//
// SetRoot exists so the HTTP handlers and the static file mount agree on one
// root. They are wired up separately in RegisterRoutes, and when each resolved
// the directory independently the handler wrote files the mount could not find —
// uploads reported success and the display showed 404. Tests use it too, so a
// test run cannot litter the real media folder.
var rootOverride string

// SetRoot pins the media directory. Passing "" restores automatic resolution.
func SetRoot(dir string) { rootOverride = dir }

// Root is the directory holding every uploaded asset.
//
// It is resolved next to the executable, matching how the rest of the app finds
// its sidecars and drivers, so a build copied to another machine (or run from a
// USB stick) carries its own media with it. If the exe directory is not
// writable — a Program Files install, say — fall back to the working directory
// so uploads still succeed rather than failing with a bare permission error.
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
// single path segment. Empty becomes "GLOBAL".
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
// only part taken from the client, and only after it has been checked against
// the allowlist by Classify.
//
// The random suffix is not decoration. A drag-and-drop of ten files lands in a
// single request, so the second-resolution timestamp alone collides for every
// file after the first, and the O_EXCL create in Save would refuse them all.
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
		// crypto/rand does not fail on any supported platform; if it somehow
		// does, the timestamp plus O_EXCL retry still keeps us correct.
		return fmt.Sprintf("%s-%s-%d%s", time.Now().Format("20060102-150405-000000"), slug, time.Now().UnixNano(), ext)
	}
	return fmt.Sprintf("%s-%s-%s%s",
		time.Now().Format("20060102-150405"), slug, hex.EncodeToString(entropy[:]), ext)
}

// Save writes an uploaded reader to disk for the given workspace and returns the
// resulting File.
//
// srcName is used only for its extension (to pick image vs video and to keep
// the file recognisable); the name on disk is generated.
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

		// Copy one byte past the ceiling: if the stream overruns we know the
		// declared size lied, and we delete rather than keep a truncated file.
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
//
// Unreadable files are skipped rather than failing the whole listing: one
// corrupt upload must not hide the rest of the manager's library.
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

	// ReadDir is already sorted by filename, and stored names begin with a
	// timestamp, so this is newest first.
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out
}

// Delete removes a stored file. The name is sanitised to a bare filename first,
// so a caller cannot pass "../../important.db".
//
// Returns false when there was nothing to delete, which the HTTP layer reports
// as 404 rather than pretending it succeeded.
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
// so the display can drop references to media the operator has deleted.
func Exists(workspace, name string) bool {
	if name == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(WorkspaceDir(workspace), filepath.Base(name)))
	return err == nil
}
