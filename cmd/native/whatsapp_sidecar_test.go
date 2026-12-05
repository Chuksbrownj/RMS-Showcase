//go:build windows

package main

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// The WhatsApp bot only answers customers when its whole sidecar is present.
// index.js imports express / ws / pino / @whiskeysockets/baileys from
// node_modules on the first line, so a folder missing that folder starts and
// dies immediately.
func TestWhatsappSidecarReadyUnpacksEmbeddedCopy(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "whatsapp_agent")

	whatsappSidecarReady(dir)

	// The archive is only built by scripts\package_release.ps1, so a bare
	// `go build`/`go test` legitimately has nothing to unpack.
	if _, err := os.Stat(filepath.Join(dir, "index.js")); os.IsNotExist(err) {
		if _, embedErr := bundledBinaries.ReadFile(whatsappSidecarArchive); embedErr != nil {
			t.Skip("no embedded sidecar archive (run scripts\\package_release.ps1 to stage one)")
		}
		t.Fatal("embedded archive present but index.js was not unpacked")
	}

	for _, required := range []string{
		"index.js",
		"package.json",
		filepath.Join("node_modules", "@whiskeysockets", "baileys"),
		filepath.Join("node_modules", "express"),
		filepath.Join("node_modules", "ws"),
		filepath.Join("node_modules", "pino"),
	} {
		if _, err := os.Stat(filepath.Join(dir, required)); err != nil {
			t.Errorf("unpacked sidecar is missing %s", required)
		}
	}

	if _, err := os.Stat(filepath.Join(dir, "node.exe")); err != nil {
		t.Errorf("unpacked sidecar is missing node.exe (the bridge has no runtime)")
	}
	if _, err := os.Stat(filepath.Join(dir, "whatsapp-agent-desktop.exe")); err != nil {
		t.Errorf("unpacked sidecar is missing whatsapp-agent-desktop.exe")
	}
}

// A sidecar that is already the build we are running must be left completely
// alone. Rewriting several thousand files on every launch would cost seconds
// each start, and the linked WhatsApp credentials in auth_info_* are not ours
// to touch in any mode.
func TestWhatsappSidecarReadyLeavesCompleteFolderAlone(t *testing.T) {
	const creds = `{"me":"linked"}`
	const index = "console.log('mine')"
	shipped := buildSidecarZip(t, map[string]string{
		"index.js":                      index,
		"node_modules/express/index.js": "express",
		"auth_info_default_restaurant_line/creds.json": `{"should":"never be written"}`,
	})
	dir := seedDeployedSidecar(t, map[string]string{
		"index.js":                      index,
		"node_modules/express/index.js": "express",
		"auth_info_default_restaurant_line/creds.json": creds,
	})

	installWhatsappSidecar(dir, shipped)

	got, err := os.ReadFile(filepath.Join(dir, "index.js"))
	if err != nil {
		t.Fatalf("read index.js: %v", err)
	}
	if string(got) != index {
		t.Errorf("an already-current sidecar must not be rewritten, got %q", got)
	}
	after, err := os.ReadFile(filepath.Join(dir, "auth_info_default_restaurant_line", "creds.json"))
	if err != nil {
		t.Fatal("the linked WhatsApp credentials must survive a sidecar check")
	}
	if string(after) != creds {
		t.Errorf("credentials were rewritten: %q", after)
	}
}

// buildSidecarZip makes a stand-in shipped sidecar.
func buildSidecarZip(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("zip create %s: %v", name, err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatalf("zip write %s: %v", name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

func seedDeployedSidecar(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		full := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(full), 0777); err != nil {
			t.Fatalf("mkdir %s: %v", name, err)
		}
		if err := os.WriteFile(full, []byte(content), 0777); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	return dir
}

// The bug this pins: a terminal installed weeks ago had a complete folder, so
// the old code returned early and a rebuilt RMS-NATIVE silently kept running the
// bridge it shipped with. Every bridge fix looked deployed and was not.
func TestInstallWhatsappSidecarUpgradesAStaleFolder(t *testing.T) {
	shipped := buildSidecarZip(t, map[string]string{
		"index.js":                                     "console.log('new bridge')",
		"package.json":                                 `{"name":"bridge"}`,
		"node_modules/express/index.js":                "new express",
		"node_modules/newdep/index.js":                 "a dependency this release added",
		"auth_info_default_restaurant_line/creds.json": `{"should":"never be written"}`,
	})
	dir := seedDeployedSidecar(t, map[string]string{
		"index.js":                      "console.log('old bridge')",
		"package.json":                  `{"name":"bridge"}`,
		"node_modules/express/index.js": "old express",
		"auth_info_default_restaurant_line/creds.json": `{"me":"linked"}`,
	})

	installWhatsappSidecar(dir, shipped)

	for name, want := range map[string]string{
		"index.js":                      "console.log('new bridge')",
		"node_modules/express/index.js": "new express",
	} {
		got, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(name)))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		if string(got) != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	// A release that adds a dependency must actually install it, or the bridge
	// starts and dies on the first import.
	if _, err := os.Stat(filepath.Join(dir, "node_modules", "newdep", "index.js")); err != nil {
		t.Errorf("a dependency added by the new build was not installed: %v", err)
	}
}

// Upgrading must never touch the linked WhatsApp session. Re-pairing a number
// by QR code because a bug fix shipped is not an acceptable trade.
func TestInstallWhatsappSidecarNeverTouchesAuthInfo(t *testing.T) {
	const creds = `{"me":"linked"}`
	shipped := buildSidecarZip(t, map[string]string{
		"index.js":                      "new",
		"node_modules/express/index.js": "express",
		"auth_info_default_restaurant_line/creds.json": `{"should":"never be written"}`,
	})
	dir := seedDeployedSidecar(t, map[string]string{
		"index.js":                      "old",
		"node_modules/express/index.js": "express",
		"auth_info_default_restaurant_line/creds.json": creds,
	})

	installWhatsappSidecar(dir, shipped)

	got, err := os.ReadFile(filepath.Join(dir, "auth_info_default_restaurant_line", "creds.json"))
	if err != nil {
		t.Fatalf("read creds: %v", err)
	}
	if string(got) != creds {
		t.Errorf("credentials were rewritten: %q", got)
	}
}

// The upgrade decision must not fire on every start, or the app rewrites
// several thousand files each launch. An identical folder is left alone.
func TestInstallWhatsappSidecarIsANoOpWhenAlreadyCurrent(t *testing.T) {
	const index = "console.log('current')"
	shipped := buildSidecarZip(t, map[string]string{
		"index.js":                      index,
		"node_modules/express/index.js": "express",
	})
	dir := seedDeployedSidecar(t, map[string]string{
		"index.js":                      index,
		"node_modules/express/index.js": "express",
	})

	if _, refreshed := installWhatsappSidecar(dir, shipped); refreshed != 0 {
		t.Errorf("refreshed %d files on an already-current sidecar, want 0", refreshed)
	}
}

// A folder missing node_modules is repaired rather than treated as a stale
// build, and is filled in without disturbing what is there.
func TestInstallWhatsappSidecarRepairsAnIncompleteFolder(t *testing.T) {
	shipped := buildSidecarZip(t, map[string]string{
		"index.js":                      "shipped",
		"node_modules/express/index.js": "express",
	})
	dir := seedDeployedSidecar(t, map[string]string{"index.js": "shipped"})

	unpacked, refreshed := installWhatsappSidecar(dir, shipped)
	if unpacked != 1 || refreshed != 0 {
		t.Errorf("unpacked=%d refreshed=%d, want 1/0 for a repair", unpacked, refreshed)
	}
	if _, err := os.Stat(filepath.Join(dir, "node_modules", "express", "index.js")); err != nil {
		t.Errorf("node_modules was not repaired: %v", err)
	}
}
