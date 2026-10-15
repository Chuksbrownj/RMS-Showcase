package cfdmedia

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// withTempRoot points Root() at a temp dir for the duration of a test.
func withTempRoot(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	SetRoot(dir)
	t.Cleanup(func() { SetRoot("") })
	return dir
}

// A picture dropped from the operator's machine must land on disk and come back
// with a URL the display can actually fetch.
func TestSaveImageRoundTrip(t *testing.T) {
	withTempRoot(t)

	got, err := Save("RESTAURANT", "Summer Promo.PNG", 5, strings.NewReader("PNGDATA"))
	if err != nil {
		t.Fatalf("save: %v", err)
	}
	if got.Type != "image" {
		t.Errorf("expected image, got %q", got.Type)
	}
	if got.OriginalName != "Summer Promo.PNG" {
		t.Errorf("original name lost: %q", got.OriginalName)
	}
	if !strings.HasPrefix(got.URL, "/media/cfd/RESTAURANT/") {
		t.Errorf("unexpected url %q", got.URL)
	}
	if !strings.HasSuffix(got.URL, ".png") {
		t.Errorf("extension must be preserved (lowercased), got %q", got.URL)
	}

	// The bytes must be on disk, in the right place, verbatim.
	full := filepath.Join(WorkspaceDir("RESTAURANT"), got.Name)
	raw, err := os.ReadFile(full)
	if err != nil {
		t.Fatalf("stored file unreadable: %v", err)
	}
	if string(raw) != "PNGDATA" {
		t.Errorf("stored bytes = %q, want PNGDATA", raw)
	}
}

// Videos are the other half of the requirement — they must be stored and
// reported as "video" so the player renders a <video> element.
func TestSaveVideoClassified(t *testing.T) {
	withTempRoot(t)

	got, err := Save("BAR", "clip.mp4", 4, strings.NewReader("MP4D"))
	if err != nil {
		t.Fatalf("save: %v", err)
	}
	if got.Type != "video" {
		t.Errorf("expected video, got %q", got.Type)
	}
}

// A file the customer display could never decode must be refused, not stored.
// A blank slide in front of guests is worse than no entry at all.
func TestSaveRejectsUnsupportedType(t *testing.T) {
	withTempRoot(t)

	for _, name := range []string{"notes.txt", "menu.pdf", "script.exe", "noext"} {
		if _, err := Save("RESTAURANT", name, 3, strings.NewReader("abc")); err == nil {
			t.Errorf("%s should have been rejected", name)
		}
	}
}

// The declared size must be honoured — an oversized upload must not be written.
func TestSaveRejectsOversizeVideo(t *testing.T) {
	withTempRoot(t)

	huge := &bytes.Reader{}
	_ = huge
	_, err := Save("RESTAURANT", "big.mp4", MaxVideoBytes+1, strings.NewReader("x"))
	if err == nil {
		t.Fatal("an oversized video must be rejected")
	}
	if !strings.Contains(err.Error(), "too large") {
		t.Errorf("unexpected error: %v", err)
	}
}

// A client that under-reports its size must still be cut off. This is the case
// a size header check alone would wave through.
func TestSaveEnforcesLimitOnStream(t *testing.T) {
	withTempRoot(t)

	// Declare a tiny size but stream past the image ceiling.
	stream := io.LimitReader(zeroReader{}, MaxImageBytes+1024)
	_, err := Save("RESTAURANT", "sneaky.jpg", 10, stream)
	if err == nil {
		t.Fatal("a stream over the ceiling must be rejected even when the declared size is small")
	}
	// Nothing may be left behind.
	entries, _ := os.ReadDir(WorkspaceDir("RESTAURANT"))
	if len(entries) != 0 {
		t.Errorf("rejected upload left %d file(s) behind", len(entries))
	}
}

type zeroReader struct{}

func (zeroReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 0
	}
	return len(p), nil
}

// Two uploads with the same original name must not collide — the second would
// otherwise silently replace the first and break an existing carousel entry.
func TestSaveDoesNotOverwrite(t *testing.T) {
	withTempRoot(t)

	a, err := Save("RESTAURANT", "promo.jpg", 2, strings.NewReader("AAA"))
	if err != nil {
		t.Fatalf("first save: %v", err)
	}
	b, err := Save("RESTAURANT", "promo.jpg", 3, strings.NewReader("BBB"))
	if err != nil {
		t.Fatalf("second save: %v", err)
	}
	if a.Name == b.Name {
		t.Fatalf("second upload reused the filename %q — it overwrote the first", a.Name)
	}

	raw, _ := os.ReadFile(filepath.Join(WorkspaceDir("RESTAURANT"), a.Name))
	if string(raw) != "AAA" {
		t.Errorf("first upload was clobbered: %q", raw)
	}
}

// Workspace folders must stay separate, or the Restaurant's promo could appear
// on the Bar & Grill display.
func TestListIsWorkspaceScoped(t *testing.T) {
	withTempRoot(t)

	if _, err := Save("RESTAURANT", "r.jpg", 1, strings.NewReader("R")); err != nil {
		t.Fatal(err)
	}
	if _, err := Save("BAR", "b.jpg", 1, strings.NewReader("B")); err != nil {
		t.Fatal(err)
	}

	rest := List("RESTAURANT")
	if len(rest) != 1 || rest[0].Type != "image" {
		t.Fatalf("RESTAURANT listing = %+v", rest)
	}
	if strings.Contains(rest[0].Name, "-b-") {
		t.Errorf("BAR's file leaked into RESTAURANT: %q", rest[0].Name)
	}
	if len(List("BAR")) != 1 {
		t.Errorf("BAR listing should hold exactly its own file")
	}
}

// Deleting must remove the bytes, and a traversal attempt must not escape the
// media root.
func TestDelete(t *testing.T) {
	root := withTempRoot(t)

	f, err := Save("RESTAURANT", "gone.jpg", 2, strings.NewReader("XX"))
	if err != nil {
		t.Fatal(err)
	}
	if !Delete("RESTAURANT", f.Name) {
		t.Fatal("delete reported failure for a file it just wrote")
	}
	if _, err := os.Stat(filepath.Join(WorkspaceDir("RESTAURANT"), f.Name)); !os.IsNotExist(err) {
		t.Error("file still on disk after delete")
	}

	// Path traversal must not reach outside the media root.
	victim := filepath.Join(root, "victim.txt")
	if err := os.WriteFile(victim, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if Delete("RESTAURANT", "../victim.txt") {
		t.Error("traversal delete must be refused")
	}
	if _, err := os.Stat(victim); err != nil {
		t.Error("traversal delete removed a file outside the media root")
	}

	// Deleting something that was never there is a miss, not a silent success.
	if Delete("RESTAURANT", "never-existed.jpg") {
		t.Error("deleting a missing file must report false")
	}
}

// List must ignore junk that is not displayable media rather than failing or
// offering it to the operator.
func TestListSkipsNonMedia(t *testing.T) {
	withTempRoot(t)

	if _, err := Save("RESTAURANT", "ok.jpg", 2, strings.NewReader("OK")); err != nil {
		t.Fatal(err)
	}
	dir := WorkspaceDir("RESTAURANT")
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "subdir.jpg"), 0o755); err != nil {
		t.Fatal(err)
	}

	got := List("RESTAURANT")
	if len(got) != 1 {
		t.Fatalf("expected only the real image, got %+v", got)
	}
}

// Classify is the gate for everything, so pin its answers.
func TestClassify(t *testing.T) {
	cases := map[string]struct {
		kind string
		ok   bool
	}{
		".jpg": {"image", true}, ".JPEG": {"image", true}, ".png": {"image", true},
		".webp": {"image", true}, ".gif": {"image", true},
		".mp4": {"video", true}, ".webm": {"video", true}, ".mov": {"video", true},
		".txt": {"", false}, ".pdf": {"", false}, "": {"", false},
	}
	for ext, want := range cases {
		kind, ok := Classify(ext)
		if ok != want.ok || kind != want.kind {
			t.Errorf("Classify(%q) = %q,%v want %q,%v", ext, kind, ok, want.kind, want.ok)
		}
	}
}

// An empty or hostile workspace must not escape the media root or produce an
// empty path segment.
func TestWorkspaceDirIsSafe(t *testing.T) {
	root := withTempRoot(t)

	for _, ws := range []string{"", "  ", "../../etc", `..\..\windows`, "RESTAURANT"} {
		dir := WorkspaceDir(ws)
		if !strings.HasPrefix(dir, root) {
			t.Errorf("workspace %q escaped the media root: %q", ws, dir)
		}
	}
	if got := sanitizeSegment("../../etc"); got != "etc" {
		t.Errorf("sanitizeSegment = %q, want %q", got, "etc")
	}
	if got := sanitizeSegment(""); got != "GLOBAL" {
		t.Errorf("empty workspace must become GLOBAL, got %q", got)
	}
}

// URLFor and the URL Save returns must agree, or "delete" would not line up
// with "list" for any name containing odd characters.
func TestURLForMatchesSave(t *testing.T) {
	withTempRoot(t)

	got, err := Save("bar grill", "my clip.webm", 3, strings.NewReader("WEB"))
	if err != nil {
		t.Fatal(err)
	}
	if want := URLFor("bar grill", got.Name); got.URL != want {
		t.Errorf("Save URL %q != URLFor %q", got.URL, want)
	}
	if strings.Contains(got.URL, " ") {
		t.Errorf("URL contains a space: %q", got.URL)
	}
}

// Exists is what lets the display drop entries whose file the operator deleted
// outside the app.
func TestExists(t *testing.T) {
	withTempRoot(t)

	f, err := Save("RESTAURANT", "here.jpg", 1, strings.NewReader("H"))
	if err != nil {
		t.Fatal(err)
	}
	if !Exists("RESTAURANT", f.Name) {
		t.Error("Exists must find a stored file")
	}
	if Exists("RESTAURANT", "nope.jpg") {
		t.Error("Exists must not invent files")
	}
	if Exists("RESTAURANT", "") {
		t.Error("Exists(\"\") must be false")
	}
}
