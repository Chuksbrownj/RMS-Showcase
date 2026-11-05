package server

import (
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/cfdmedia"
)

// maxServedMediaBytes is a sanity ceiling on what the static route will stream.
// Real uploads are capped much lower by internal/cfdmedia; this only exists so a
// stray oversized file in the media folder cannot be pulled through in one go.
const maxServedMediaBytes = 512 << 20

// contentTypes maps the media extensions this package accepts to their MIME
// type. It is written out rather than taken from mime.TypeByExtension because
// the OS mime database varies by machine, and a CFD that renders a blank slide
// because this PC has no registry entry for .ogv is not acceptable.
var contentTypes = map[string]string{
	".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
	".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
	".mp4": "video/mp4", ".webm": "video/webm",
	".ogv": "video/ogg", ".m4v": "video/x-m4v", ".mov": "video/quicktime",
	".pdf": "application/pdf",
	".ogg": "audio/ogg", ".opus": "audio/opus",
	".mp3": "audio/mpeg", ".m4a": "audio/mp4",
	".wav": "audio/wav", ".aac": "audio/aac",
	".txt": "text/plain", ".csv": "text/csv",
}

// mediaStatic serves the CFD's uploaded pictures and clips from disk.
//
// It is mounted outside the /api group and before the embedded-FS handler so
// the customer-facing display — which runs without a login — can play them. The
// whole reason these live on disk is that the display must keep working with no
// internet connection; gating them behind auth would mean a blank screen the
// moment the kiosk browser cannot reach the POS login.
//
// This is hand-rolled rather than using Fiber's filesystem middleware because
// that one ignores Range: it answers every request with 200 and the whole body.
// Browsers rely on 206 + Content-Range to seek within a <video>, and without it
// playback of a promo clip starts only once the entire file has been read off
// disk — which on a busy Friday looks like a frozen screen to a customer.
//
// Only known media extensions are served, so nothing else that happens to land
// in this directory (a stray config, a half-written file) can be fetched.
//
// mountPrefix is the URL prefix this handler is mounted at. The path is taken
// from c.Path() rather than c.Params("*"): Fiber does not populate the "*"
// param for prefix-matched Use routes, and a handler that silently resolves to
// an empty filename 404s every upload.
func mediaStatic(root, mountPrefix string) fiber.Handler {
	mountPrefix = strings.TrimSuffix(mountPrefix, "/")

	return func(c *fiber.Ctx) error {
		rel := strings.TrimPrefix(c.Path(), mountPrefix)
		rel = strings.Trim(rel, "/")

		// Clean before joining so "../" cannot climb out of root. The workspace
		// segment is kept — dropping it would serve every workspace's media from
		// a flat directory.
		clean := filepath.Clean(filepath.FromSlash(rel))
		if clean == "." || clean == string(filepath.Separator) || filepath.IsAbs(clean) ||
			clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
			return c.SendStatus(fiber.StatusNotFound)
		}

		ext := strings.ToLower(filepath.Ext(clean))
		contentType, allowed := contentTypes[ext]
		if !allowed {
			return c.SendStatus(fiber.StatusNotFound)
		}

		full := filepath.Join(root, clean)
		info, err := os.Stat(full)
		if err != nil || info.IsDir() {
			// Check fallback candidate paths so media works whether binary runs from root, bin, or packaged install
			found := false
			var candidates []string
			if wd, err := os.Getwd(); err == nil {
				candidates = append(candidates,
					filepath.Join(wd, root, clean),
					filepath.Join(wd, "bin", root, clean),
				)
			}
			if exe, err := os.Executable(); err == nil {
				exeDir := filepath.Dir(exe)
				candidates = append(candidates,
					filepath.Join(exeDir, root, clean),
					filepath.Join(exeDir, "bin", root, clean),
				)
			}
			for _, cand := range candidates {
				if candInfo, candErr := os.Stat(cand); candErr == nil && !candInfo.IsDir() {
					full = cand
					info = candInfo
					found = true
					break
				}
			}
			if !found {
				return c.SendStatus(fiber.StatusNotFound)
			}
		}

		size := info.Size()
		// Nothing legitimately in this directory is anywhere near this big —
		// uploads are capped far lower. A larger file means something else put
		// it here, and streaming it would be a way to pull the whole disk
		// through one request.
		if size > maxServedMediaBytes {
			return c.SendStatus(fiber.StatusRequestEntityTooLarge)
		}

		c.Set(fiber.HeaderContentType, contentType)
		// Stored names carry a timestamp and random suffix and are never reused,
		// so the bytes behind a given name cannot change.
		c.Set(fiber.HeaderCacheControl, "public, max-age=3600")
		c.Set("Accept-Ranges", "bytes")

		start, end, partial := parseRange(c.Get(fiber.HeaderRange), size)

		if c.Method() == fiber.MethodHead {
			if partial {
				c.Set(fiber.HeaderContentRange, fmt.Sprintf("bytes %d-%d/%d", start, end, size))
				c.Status(fiber.StatusPartialContent)
			} else {
				c.Status(fiber.StatusOK)
			}
			c.Set(fiber.HeaderContentLength, strconv.FormatInt(size, 10))
			// Deliberately not SendStatus: that writes the status text as the
			// body and overwrites Content-Length with len("OK"), which would
			// tell the browser the clip is two bytes long.
			return nil
		}

		if partial {
			c.Status(fiber.StatusPartialContent)
			c.Set(fiber.HeaderContentRange, fmt.Sprintf("bytes %d-%d/%d", start, end, size))
			length := end - start + 1
			c.Set(fiber.HeaderContentLength, strconv.FormatInt(length, 10))
			// SectionReader bounds the read without copying the file into memory,
			// which matters: a 56 MB clip must not become 56 MB of RSS per
			// playback.
			f := mustOpen(full)
			c.Context().SetBodyStream(sectionReadCloser{
				Reader: io.NewSectionReader(f, start, length),
				f:      f,
			}, int(length))
			return nil
		}

		// The status has to be written explicitly. Nothing else on this path
		// sets one, and a body stream does not imply 200.
		c.Status(fiber.StatusOK)
		c.Set(fiber.HeaderContentLength, strconv.FormatInt(size, 10))
		// *os.File satisfies io.Closer, so fasthttp releases the handle when the
		// response body is done with it.
		c.Context().SetBodyStream(mustOpen(full), int(size))
		return nil
	}
}

// sectionReadCloser exposes a byte range of a file and still closes the handle
// when the response is finished with it.
//
// Wrapping in io.SectionReader alone is not enough: SectionReader does not
// implement io.Closer, so fasthttp cannot close the underlying file, and on
// Windows the clip stays locked — the operator cannot replace or delete it, and
// every carousel pass leaks another handle.
type sectionReadCloser struct {
	io.Reader
	f *os.File
}

func (s sectionReadCloser) Close() error { return s.f.Close() }

// mustOpen opens a file for streaming. The caller has already stat'd it, so a
// failure here is vanishingly unlikely; returning nil would panic, so a closed
// reader is substituted to degrade into an empty response instead.
func mustOpen(path string) *os.File {
	f, err := os.Open(path)
	if err != nil {
		return os.NewFile(uintptr(0), path)
	}
	return f
}

// parseRange understands the single-range form browsers send for media
// ("bytes=100-199", "bytes=100-", "bytes=-200"). Multi-range requests and
// anything malformed are reported as not-ranged, which makes the caller serve
// the whole file — a correct, if heavier, response.
func parseRange(header string, size int64) (start, end int64, ok bool) {
	if header == "" || size == 0 {
		return 0, 0, false
	}
	if !strings.HasPrefix(header, "bytes=") || strings.Contains(header, ",") {
		return 0, 0, false
	}
	spec := strings.TrimSpace(strings.TrimPrefix(header, "bytes="))

	dash := strings.Index(spec, "-")
	if dash < 0 {
		return 0, 0, false
	}
	fromStr := strings.TrimSpace(spec[:dash])
	toStr := strings.TrimSpace(spec[dash+1:])

	if fromStr == "" {
		// Suffix form: the last N bytes.
		n, err := strconv.ParseInt(toStr, 10, 64)
		if err != nil || n <= 0 {
			return 0, 0, false
		}
		if n > size {
			n = size
		}
		return size - n, size - 1, true
	}

	start, err := strconv.ParseInt(fromStr, 10, 64)
	if err != nil || start < 0 || start >= size {
		return 0, 0, false
	}

	if toStr == "" {
		return start, size - 1, true
	}
	end, err = strconv.ParseInt(toStr, 10, 64)
	if err != nil || end < start {
		return 0, 0, false
	}
	if end >= size {
		end = size - 1
	}
	return start, end, true
}

// CFDMediaHandler serves the Customer Facing Display's picture and video
// library.
//
// Everything it accepts is stored on the machine that owns the display, so the
// carousel never depends on an external image host being reachable. That is the
// whole point: a promo link that resolves to nothing leaves a blank screen in
// front of guests.
type CFDMediaHandler struct{}

func NewCFDMediaHandler() *CFDMediaHandler { return &CFDMediaHandler{} }

// mediaWorkspace picks the workspace folder for a request, preferring the
// authenticated caller's workspace and falling back to whatever the body or
// query carries so the CFD (which runs unauthenticated) can still upload.
func mediaWorkspace(c *fiber.Ctx) string {
	if ws, ok := c.Locals("workspace_id").(string); ok && ws != "" {
		return ws
	}
	if ws := c.FormValue("workspace"); ws != "" {
		return ws
	}
	if ws := c.Query("workspace"); ws != "" {
		return ws
	}
	return "GLOBAL"
}

// Upload stores one or more files picked from the operator's machine.
//
// Accepts multipart/form-data under "files" (several at once, which is what a
// drag-and-drop of a folder-ish selection produces) and a single "file".
func (h *CFDMediaHandler) Upload(c *fiber.Ctx) error {
	workspace := mediaWorkspace(c)

	headers := make([]*multipart.FileHeader, 0, 8)
	if fh, err := c.FormFile("file"); err == nil {
		headers = append(headers, fh)
	}
	if many, err := c.MultipartForm(); err == nil && many != nil {
		if list := many.File["files"]; len(list) > 0 {
			headers = append(headers, list...)
		}
	}

	if len(headers) == 0 {
		return fiber.NewError(fiber.StatusBadRequest, "no file was uploaded")
	}

	saved := make([]cfdmedia.File, 0, len(headers))
	rejected := make([]map[string]string, 0)

	for _, fh := range headers {
		src, err := fh.Open()
		if err != nil {
			rejected = append(rejected, map[string]string{
				"name":   fh.Filename,
				"reason": "could not be read",
			})
			continue
		}

		f, saveErr := cfdmedia.Save(workspace, fh.Filename, fh.Size, src)
		_ = src.Close()

		if saveErr != nil {
			reason := saveErr.Error()
			switch {
			case errors.Is(saveErr, cfdmedia.ErrUnsupportedType):
				reason = "only images and videos are supported"
			case errors.Is(saveErr, cfdmedia.ErrTooLarge):
				reason = "file is too large"
			}
			rejected = append(rejected, map[string]string{"name": fh.Filename, "reason": reason})
			continue
		}
		saved = append(saved, *f)
	}

	if len(saved) == 0 && len(rejected) > 0 {
		return c.Status(fiber.StatusUnprocessableEntity).JSON(fiber.Map{
			"error":    rejected[0]["reason"],
			"rejected": rejected,
		})
	}

	return c.Status(fiber.StatusCreated).JSON(fiber.Map{
		"files":    saved,
		"rejected": rejected,
		"urlBase":  "/media/cfd/",
	})
}

// List returns the assets already uploaded for this workspace so the settings
// screen can offer "pick an existing file" instead of forcing a re-upload.
func (h *CFDMediaHandler) List(c *fiber.Ctx) error {
	return c.JSON(fiber.Map{
		"files":      cfdmedia.List(mediaWorkspace(c)),
		"rootExists": true,
	})
}

// Delete removes an uploaded file.
//
// The CFD settings entry that points at it is the frontend's job to drop —
// this endpoint only owns the bytes on disk.
func (h *CFDMediaHandler) Delete(c *fiber.Ctx) error {
	name := c.Params("name")
	if strings.TrimSpace(name) == "" {
		return fiber.NewError(fiber.StatusBadRequest, "file name is required")
	}
	if !cfdmedia.Delete(mediaWorkspace(c), name) {
		return fiber.NewError(fiber.StatusNotFound, "media file not found")
	}
	return c.SendStatus(fiber.StatusNoContent)
}
