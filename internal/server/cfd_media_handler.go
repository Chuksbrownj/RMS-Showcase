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
const maxServedMediaBytes = 512 << 20

// contentTypes maps the media extensions this package accepts to their MIME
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
func mediaStatic(root, mountPrefix string) fiber.Handler {
	mountPrefix = strings.TrimSuffix(mountPrefix, "/")

	return func(c *fiber.Ctx) error {
		rel := strings.TrimPrefix(c.Path(), mountPrefix)
		rel = strings.Trim(rel, "/")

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
		if size > maxServedMediaBytes {
			return c.SendStatus(fiber.StatusRequestEntityTooLarge)
		}

		c.Set(fiber.HeaderContentType, contentType)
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
			return nil
		}

		if partial {
			c.Status(fiber.StatusPartialContent)
			c.Set(fiber.HeaderContentRange, fmt.Sprintf("bytes %d-%d/%d", start, end, size))
			length := end - start + 1
			c.Set(fiber.HeaderContentLength, strconv.FormatInt(length, 10))
			f := mustOpen(full)
			c.Context().SetBodyStream(sectionReadCloser{
				Reader: io.NewSectionReader(f, start, length),
				f:      f,
			}, int(length))
			return nil
		}

		c.Status(fiber.StatusOK)
		c.Set(fiber.HeaderContentLength, strconv.FormatInt(size, 10))
		c.Context().SetBodyStream(mustOpen(full), int(size))
		return nil
	}
}

// sectionReadCloser exposes a byte range of a file and still closes the handle
type sectionReadCloser struct {
	io.Reader
	f *os.File
}

func (s sectionReadCloser) Close() error { return s.f.Close() }

// mustOpen opens a file for streaming. The caller has already stat'd it, so a
func mustOpen(path string) *os.File {
	f, err := os.Open(path)
	if err != nil {
		return os.NewFile(uintptr(0), path)
	}
	return f
}

// parseRange understands the single-range form browsers send for media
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
type CFDMediaHandler struct{}

func NewCFDMediaHandler() *CFDMediaHandler { return &CFDMediaHandler{} }

// mediaWorkspace picks the workspace folder for a request, preferring the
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
func (h *CFDMediaHandler) List(c *fiber.Ctx) error {
	return c.JSON(fiber.Map{
		"files":      cfdmedia.List(mediaWorkspace(c)),
		"rootExists": true,
	})
}

// Delete removes an uploaded file.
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
