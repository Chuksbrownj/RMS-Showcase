package server

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/cfdmedia"
)

// newMediaTestApp wires the CFD media routes exactly as RegisterRoutes does,
// including the unauthenticated /media static mount the CFD display relies on.
func newMediaTestApp(t *testing.T) *fiber.App {
	t.Helper()

	// Pin the media root so the upload handlers and the static mount share one
	// directory, and so a test run cannot write into the real media folder.
	root := t.TempDir()
	cfdmedia.SetRoot(root)
	t.Cleanup(func() { cfdmedia.SetRoot("") })

	app := fiber.New(fiber.Config{
		ErrorHandler: func(c *fiber.Ctx, err error) error {
			code := fiber.StatusInternalServerError
			if e, ok := err.(*fiber.Error); ok {
				code = e.Code
			}
			return c.Status(code).JSON(fiber.Map{"error": err.Error()})
		},
	})

	h := NewCFDMediaHandler()
	api := app.Group("/api/v1")
	api.Get("/cfd/media", h.List)
	api.Post("/cfd/media", h.Upload)
	api.Delete("/cfd/media/:name", h.Delete)

	// The mount prefix must match cfdmedia.Root(), which already ends in
	// "media/cfd" — same wiring as RegisterRoutes, including explicit GET/HEAD
	// routes rather than app.Use.
	const mount = "/media/cfd"
	h2 := mediaStatic(cfdmedia.Root(), mount)
	app.Get(mount+"/*", h2)
	app.Head(mount+"/*", h2)
	return app
}

// multipartBody builds a multipart/form-data body from name -> filename pairs.
func multipartBody(t *testing.T, field string, files map[string]string) (io.Reader, string) {
	t.Helper()
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	for filename, content := range files {
		fw, err := w.CreateFormFile(field, filename)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fw.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return &buf, w.FormDataContentType()
}

func TestCFDMediaUploadThenServe(t *testing.T) {
	app := newMediaTestApp(t)

	body, ct := multipartBody(t, "files", map[string]string{
		"Summer Promo.png": "PNGBYTES",
		"grill promo.mp4":  "MP4BYTES",
	})
	req := httptest.NewRequest("POST", "/api/v1/cfd/media?workspace=RESTAURANT", body)
	req.Header.Set("Content-Type", ct)

	res, err := app.Test(req, 10_000_000)
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	if res.StatusCode != fiber.StatusCreated {
		t.Fatalf("status = %d, want 201", res.StatusCode)
	}

	var out struct {
		Files []struct {
			URL  string `json:"url"`
			Name string `json:"name"`
			Type string `json:"type"`
		} `json:"files"`
		Rejected []map[string]string `json:"rejected"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(out.Files) != 2 {
		t.Fatalf("expected 2 stored files, got %d (rejected=%v)", len(out.Files), out.Rejected)
	}

	byType := map[string]string{}
	for _, f := range out.Files {
		byType[f.Type] = f.URL
		if f.Name == "" {
			t.Error("stored file must report its name so it can be deleted")
		}
	}
	if byType["image"] == "" || byType["video"] == "" {
		t.Fatalf("expected one image and one video, got %v", byType)
	}

	// The stored bytes must be fetchable from the URL the handler handed back —
	// this is exactly what the CFD does at launch, and it is served with no
	// auth token, because the kiosk display has no login.
	for url, want := range map[string]string{
		byType["image"]: "PNGBYTES",
		byType["video"]: "MP4BYTES",
	} {
		res, err := app.Test(httptest.NewRequest("GET", url, nil), 10_000_000)
		if err != nil {
			t.Fatalf("GET %s: %v", url, err)
		}
		if res.StatusCode != fiber.StatusOK {
			t.Fatalf("GET %s status = %d", url, res.StatusCode)
		}
		got, _ := io.ReadAll(res.Body)
		if string(got) != want {
			t.Errorf("GET %s = %q, want %q", url, got, want)
		}
	}

	// And the bytes really are under the media root.
	if _, err := os.Stat(filepath.Join(cfdmedia.Root(), "RESTAURANT")); err != nil {
		t.Errorf("expected a workspace folder under the media root: %v", err)
	}
}

// Regression: with app.Use the router keeps looking for another matching route
// after a "use" handler returns, finds none, and raises Cannot GET — whose
// error handler stamped 404 onto a response that already had the right headers,
// the right bytes and no auth. The display would show nothing and the operator
// would see a healthy upload.
//
// This asserts the status explicitly because the body and headers were correct
// while the status was not: a body-bytes-only assertion passes this bug.
func TestCFDMediaServesHTTP200(t *testing.T) {
	app := newMediaTestApp(t)

	body, ct := multipartBody(t, "files", map[string]string{"pic.png": "PNG"})
	req := httptest.NewRequest("POST", "/api/v1/cfd/media?workspace=RESTAURANT", body)
	req.Header.Set("Content-Type", ct)
	res, err := app.Test(req, 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	var out struct {
		Files []struct{ URL string } `json:"files"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}

	got, err := app.Test(httptest.NewRequest("GET", out.Files[0].URL, nil), 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	defer got.Body.Close()

	if got.StatusCode != fiber.StatusOK {
		t.Fatalf("status = %d, want 200 (a 404 here means the router fell through)", got.StatusCode)
	}
}

// HEAD must report the size without sending the body — browsers use it to probe
// a clip before committing to it.
func TestCFDMediaHeadRequest(t *testing.T) {
	app := newMediaTestApp(t)

	body, ct := multipartBody(t, "files", map[string]string{"pic.png": "0123456789"})
	req := httptest.NewRequest("POST", "/api/v1/cfd/media?workspace=RESTAURANT", body)
	req.Header.Set("Content-Type", ct)
	res, err := app.Test(req, 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	var out struct {
		Files []struct{ URL string } `json:"files"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}

	head, err := app.Test(httptest.NewRequest("HEAD", out.Files[0].URL, nil), 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	defer head.Body.Close()

	if head.StatusCode != fiber.StatusOK {
		t.Fatalf("HEAD status = %d, want 200", head.StatusCode)
	}
	if head.Header.Get("Content-Length") != "10" {
		t.Errorf("HEAD Content-Length = %q, want 10", head.Header.Get("Content-Length"))
	}
}

// Video needs HTTP Range or the browser cannot seek or reliably start it.
func TestCFDMediaServesVideoRange(t *testing.T) {
	app := newMediaTestApp(t)

	payload := bytes.Repeat([]byte("v"), 4096)
	body, ct := multipartBody(t, "files", map[string]string{"clip.mp4": string(payload)})
	req := httptest.NewRequest("POST", "/api/v1/cfd/media?workspace=BAR", body)
	req.Header.Set("Content-Type", ct)
	res, err := app.Test(req, 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	var out struct {
		Files []struct{ URL string } `json:"files"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if len(out.Files) == 0 {
		t.Fatal("nothing stored")
	}

	// Ask for bytes 100-199.
	rng := httptest.NewRequest("GET", out.Files[0].URL, nil)
	rng.Header.Set("Range", "bytes=100-199")
	rngRes, err := app.Test(rng, 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	if rngRes.StatusCode != fiber.StatusPartialContent && rngRes.StatusCode != fiber.StatusOK {
		t.Fatalf("range request status = %d", rngRes.StatusCode)
	}
	if rngRes.Header.Get("Content-Range") == "" {
		t.Error("video must be served with Content-Range so playback can seek")
	}
}

// A file the display could not decode must be refused with a 422 the settings
// screen can show verbatim.
func TestCFDMediaRejectsUnsupportedType(t *testing.T) {
	app := newMediaTestApp(t)

	body, ct := multipartBody(t, "files", map[string]string{"handbook.pdf": "PDF"})
	req := httptest.NewRequest("POST", "/api/v1/cfd/media?workspace=RESTAURANT", body)
	req.Header.Set("Content-Type", ct)

	res, err := app.Test(req, 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != fiber.StatusUnprocessableEntity {
		t.Fatalf("status = %d, want 422", res.StatusCode)
	}
}

// One bad file in a drag-and-drop must not lose the good ones.
func TestCFDMediaPartialSuccess(t *testing.T) {
	app := newMediaTestApp(t)

	body, ct := multipartBody(t, "files", map[string]string{
		"good.jpg": "JPG",
		"bad.txt":  "TXT",
	})
	req := httptest.NewRequest("POST", "/api/v1/cfd/media?workspace=RESTAURANT", body)
	req.Header.Set("Content-Type", ct)

	res, err := app.Test(req, 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != fiber.StatusCreated {
		t.Fatalf("status = %d, want 201 (the good file still saved)", res.StatusCode)
	}
	var out struct {
		Files    []struct{ Name string } `json:"files"`
		Rejected []map[string]string     `json:"rejected"`
	}
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if len(out.Files) != 1 {
		t.Errorf("expected the .jpg to be saved, got %d files", len(out.Files))
	}
	if len(out.Rejected) != 1 || out.Rejected[0]["name"] != "bad.txt" {
		t.Errorf("the .txt must be reported back as rejected, got %v", out.Rejected)
	}
}

// The single "file" field is what a plain file-picker sends.
func TestCFDMediaSingleFileField(t *testing.T) {
	app := newMediaTestApp(t)

	body, ct := multipartBody(t, "file", map[string]string{"one.png": "PNG"})
	req := httptest.NewRequest("POST", "/api/v1/cfd/media?workspace=RESTAURANT", body)
	req.Header.Set("Content-Type", ct)

	res, err := app.Test(req, 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != fiber.StatusCreated {
		t.Fatalf("status = %d, want 201", res.StatusCode)
	}
}

// List is what powers "pick something already uploaded".
func TestCFDMediaListAndDelete(t *testing.T) {
	app := newMediaTestApp(t)

	body, ct := multipartBody(t, "files", map[string]string{"promo.jpg": "JPG"})
	req := httptest.NewRequest("POST", "/api/v1/cfd/media?workspace=RESTAURANT", body)
	req.Header.Set("Content-Type", ct)
	if res, err := app.Test(req, 10_000_000); err != nil || res.StatusCode != fiber.StatusCreated {
		t.Fatalf("upload failed: %v", err)
	}

	res, err := app.Test(httptest.NewRequest("GET", "/api/v1/cfd/media?workspace=RESTAURANT", nil), 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	var listed struct {
		Files []struct {
			URL  string `json:"url"`
			Name string `json:"name"`
		} `json:"files"`
	}
	if err := json.NewDecoder(res.Body).Decode(&listed); err != nil {
		t.Fatal(err)
	}
	if len(listed.Files) != 1 {
		t.Fatalf("list returned %d files, want 1", len(listed.Files))
	}

	// Delete, then the file must be gone from both the API and the disk.
	del := httptest.NewRequest("DELETE", "/api/v1/cfd/media/"+listed.Files[0].Name+"?workspace=RESTAURANT", nil)
	delRes, err := app.Test(del, 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	if delRes.StatusCode != fiber.StatusNoContent {
		t.Fatalf("delete status = %d", delRes.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(cfdmedia.Root(), "RESTAURANT", listed.Files[0].Name)); !os.IsNotExist(err) {
		t.Error("file still on disk after delete")
	}

	// Deleting again is a 404, not a fake success.
	again, _ := app.Test(httptest.NewRequest("DELETE", "/api/v1/cfd/media/"+listed.Files[0].Name+"?workspace=RESTAURANT", nil), 10_000_000)
	if again.StatusCode != fiber.StatusNotFound {
		t.Errorf("second delete status = %d, want 404", again.StatusCode)
	}
}

// A traversal attempt through the delete route must not reach outside the
// media root.
func TestCFDMediaDeleteRejectsTraversal(t *testing.T) {
	app := newMediaTestApp(t)

	victim := filepath.Join(cfdmedia.Root(), "victim.txt")
	if err := os.WriteFile(victim, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := app.Test(httptest.NewRequest("DELETE", "/api/v1/cfd/media/..%2Fvictim.txt?workspace=RESTAURANT", nil), 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode == fiber.StatusNoContent {
		t.Error("traversal delete must not report success")
	}
	if _, err := os.Stat(victim); err != nil {
		t.Error("traversal delete removed a file outside the media root")
	}
}

// Restaurant and Bar & Grill are separate businesses on separate screens. A
// promo uploaded in one must never surface in the other's library, and one
// workspace must not be able to delete the other's files.
func TestCFDMediaWorkspaceIsolation(t *testing.T) {
	app := newMediaTestApp(t)

	uploadAs := func(ws, filename string) string {
		body, ct := multipartBody(t, "files", map[string]string{filename: "DATA-" + ws})
		req := httptest.NewRequest("POST", "/api/v1/cfd/media?workspace="+ws, body)
		req.Header.Set("Content-Type", ct)
		res, err := app.Test(req, 10_000_000)
		if err != nil {
			t.Fatalf("%s upload: %v", ws, err)
		}
		var out struct {
			Files []struct{ Name, URL, WorkspaceID string } `json:"files"`
		}
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		if len(out.Files) != 1 {
			t.Fatalf("%s upload stored %d files", ws, len(out.Files))
		}
		if !strings.Contains(out.Files[0].URL, "/"+ws+"/") {
			t.Errorf("%s url %q is not namespaced by workspace", ws, out.Files[0].URL)
		}
		return out.Files[0].Name
	}

	restName := uploadAs("RESTAURANT", "restaurant.png")
	barName := uploadAs("BAR_GRILL", "bargrill.png")

	listNames := func(ws string) []string {
		res, err := app.Test(httptest.NewRequest("GET", "/api/v1/cfd/media?workspace="+ws, nil), 10_000_000)
		if err != nil {
			t.Fatal(err)
		}
		var out struct {
			Files []struct{ Name string } `json:"files"`
		}
		if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return func() []string {
			var n []string
			for _, f := range out.Files {
				n = append(n, f.Name)
			}
			return n
		}()
	}

	restList, barList := listNames("RESTAURANT"), listNames("BAR_GRILL")
	if !contains(restList, restName) || contains(restList, barName) {
		t.Errorf("RESTAURANT library = %v, want only its own file", restList)
	}
	if !contains(barList, barName) || contains(barList, restName) {
		t.Errorf("BAR_GRILL library = %v, want only its own file", barList)
	}

	// Deleting across workspaces must fail and must not destroy the file.
	del, err := app.Test(httptest.NewRequest("DELETE", "/api/v1/cfd/media/"+restName+"?workspace=BAR_GRILL", nil), 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	if del.StatusCode == fiber.StatusNoContent {
		t.Error("BAR_GRILL must not be able to delete a RESTAURANT file")
	}
	if _, statErr := os.Stat(filepath.Join(cfdmedia.WorkspaceDir("RESTAURANT"), restName)); statErr != nil {
		t.Error("the RESTAURANT file was destroyed by a BAR_GRILL delete")
	}
}

func contains(list []string, want string) bool {
	for _, s := range list {
		if s == want {
			return true
		}
	}
	return false
}

// An empty POST must say so rather than 500.
func TestCFDMediaUploadWithNoFile(t *testing.T) {
	app := newMediaTestApp(t)

	req := httptest.NewRequest("POST", "/api/v1/cfd/media?workspace=RESTAURANT", bytes.NewReader(nil))
	req.Header.Set("Content-Type", "multipart/form-data; boundary=x")

	res, err := app.Test(req, 10_000_000)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != fiber.StatusBadRequest {
		t.Fatalf("status = %d, want 400", res.StatusCode)
	}
}
