package main

import (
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

// A deployed folder that already has its node_modules must be left completely
// alone — re-unpacking on every start would cost seconds and could clobber the
// linked WhatsApp credentials in auth_info_*.
func TestWhatsappSidecarReadyLeavesCompleteFolderAlone(t *testing.T) {
	dir := t.TempDir()
	write := func(rel, content string) {
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0777); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(content), 0777); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	write("index.js", "console.log('mine')")
	if err := os.MkdirAll(filepath.Join(dir, "node_modules"), 0777); err != nil {
		t.Fatalf("mkdir node_modules: %v", err)
	}
	write(filepath.Join("auth_info_default_restaurant_line", "creds.json"), `{"me":"linked"}`)

	whatsappSidecarReady(dir)

	got, err := os.ReadFile(filepath.Join(dir, "index.js"))
	if err != nil {
		t.Fatalf("read index.js: %v", err)
	}
	if string(got) != "console.log('mine')" {
		t.Errorf("a complete sidecar folder must not be overwritten, got %q", string(got))
	}
	if _, err := os.Stat(filepath.Join(dir, "auth_info_default_restaurant_line", "creds.json")); err != nil {
		t.Error("the linked WhatsApp credentials must survive a sidecar check")
	}
}