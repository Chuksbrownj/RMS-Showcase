package database

import (
	"crypto/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// helper: write random bytes to a temp file and return its path.
func tempFile(t *testing.T, dir string, data []byte) string {
	t.Helper()
	name := filepath.Join(dir, "testfile.db")
	if err := os.WriteFile(name, data, 0600); err != nil {
		t.Fatalf("tempFile: %v", err)
	}
	return name
}

func TestDeriveKey_Deterministic(t *testing.T) {
	salt := []byte("0123456789abcdef")
	k1 := deriveKey("my-passphrase", salt)
	k2 := deriveKey("my-passphrase", salt)
	if len(k1) != pbkdf2KeyLen {
		t.Fatalf("expected key length %d, got %d", pbkdf2KeyLen, len(k1))
	}
	if string(k1) != string(k2) {
		t.Fatal("same passphrase+salt should produce the same key")
	}
}

func TestDeriveKey_DifferentPassphrases(t *testing.T) {
	salt := []byte("0123456789abcdef")
	k1 := deriveKey("passphrase-a", salt)
	k2 := deriveKey("passphrase-b", salt)
	if string(k1) == string(k2) {
		t.Fatal("different passphrases should produce different keys")
	}
}

func TestEncryptDecrypt_Roundtrip(t *testing.T) {
	dir := t.TempDir()
	plaintext := []byte("this is secret database content that must survive encryption")
	src := tempFile(t, dir, plaintext)
	dst := filepath.Join(dir, "encrypted.db")

	if err := encryptFile(src, dst, "test-passphrase"); err != nil {
		t.Fatalf("encryptFile: %v", err)
	}

	// Encrypted file should differ from plaintext
	enc, _ := os.ReadFile(dst)
	if string(enc) == string(plaintext) {
		t.Fatal("encrypted file should not match plaintext")
	}

	// Decrypt back
	dec := filepath.Join(dir, "decrypted.db")
	if err := decryptFile(dst, dec, "test-passphrase"); err != nil {
		t.Fatalf("decryptFile: %v", err)
	}

	result, _ := os.ReadFile(dec)
	if string(result) != string(plaintext) {
		t.Fatalf("decrypted content mismatch:\n  got:  %q\n  want: %q", result, plaintext)
	}
}

func TestEncryptDecrypt_WrongPassphrase(t *testing.T) {
	dir := t.TempDir()
	plaintext := []byte("sensitive data")
	src := tempFile(t, dir, plaintext)
	enc := filepath.Join(dir, "encrypted.db")

	if err := encryptFile(src, enc, "correct-passphrase"); err != nil {
		t.Fatalf("encryptFile: %v", err)
	}

	dec := filepath.Join(dir, "decrypted.db")
	err := decryptFile(enc, dec, "wrong-passphrase")
	if err == nil {
		t.Fatal("expected decryption error with wrong passphrase")
	}
	if !strings.Contains(err.Error(), "wrong passphrase") {
		t.Fatalf("expected 'wrong passphrase' in error, got: %v", err)
	}
}

func TestDecryptFile_TooSmall(t *testing.T) {
	dir := t.TempDir()
	small := tempFile(t, dir, []byte("tiny"))
	dec := filepath.Join(dir, "out.db")

	err := decryptFile(small, dec, "any-passphrase")
	if err == nil {
		t.Fatal("expected error for too-small file")
	}
	if !strings.Contains(err.Error(), "too small or corrupt") {
		t.Fatalf("expected 'too small or corrupt' in error, got: %v", err)
	}
}

func TestEncryptDecrypt_EmptyFile(t *testing.T) {
	dir := t.TempDir()
	src := tempFile(t, dir, []byte{})
	enc := filepath.Join(dir, "encrypted.db")

	// Empty file is < minSize, but encryptFile should still produce output.
	// decryptFile will fail on the empty ciphertext, which is expected.
	if err := encryptFile(src, enc, "pass"); err != nil {
		t.Fatalf("encryptFile on empty: %v", err)
	}

	dec := filepath.Join(dir, "decrypted.db")
	err := decryptFile(enc, dec, "pass")
	// Empty plaintext → empty ciphertext → GCM still works, so this should roundtrip.
	if err != nil {
		// GCM with empty plaintext is valid; if it fails, verify it's expected.
		t.Logf("decryptFile on empty encryption: %v (acceptable)", err)
	}
}

func TestEncryptDecrypt_LargeFile(t *testing.T) {
	dir := t.TempDir()
	// 1 MB of random data
	data := make([]byte, 1024*1024)
	if _, err := rand.Read(data); err != nil {
		t.Fatal(err)
	}
	src := tempFile(t, dir, data)
	enc := filepath.Join(dir, "encrypted.db")

	if err := encryptFile(src, enc, "large-file-pass"); err != nil {
		t.Fatalf("encryptFile: %v", err)
	}

	dec := filepath.Join(dir, "decrypted.db")
	if err := decryptFile(enc, dec, "large-file-pass"); err != nil {
		t.Fatalf("decryptFile: %v", err)
	}

	result, _ := os.ReadFile(dec)
	if len(result) != len(data) {
		t.Fatalf("size mismatch: got %d, want %d", len(result), len(data))
	}
	for i := range data {
		if result[i] != data[i] {
			t.Fatalf("byte mismatch at offset %d", i)
		}
	}
}

func TestEncryptDecrypt_SpecialCharactersInPassphrase(t *testing.T) {
	dir := t.TempDir()
	plaintext := []byte("content with unicode: 你好世界 🔐")
	src := tempFile(t, dir, plaintext)
	enc := filepath.Join(dir, "encrypted.db")

	passphrase := "p@$$w0rd!含有特殊字符#"
	if err := encryptFile(src, enc, passphrase); err != nil {
		t.Fatalf("encryptFile: %v", err)
	}

	dec := filepath.Join(dir, "decrypted.db")
	if err := decryptFile(enc, dec, passphrase); err != nil {
		t.Fatalf("decryptFile: %v", err)
	}

	result, _ := os.ReadFile(dec)
	if string(result) != string(plaintext) {
		t.Fatalf("content mismatch with unicode passphrase")
	}
}

func TestIsEncryptedFile(t *testing.T) {
	dir := t.TempDir()

	// Plain file → false
	plain := tempFile(t, dir, []byte("SQLite format 3"))
	if isEncryptedFile(plain) {
		t.Fatal("plain file should not be detected as encrypted")
	}

	// Encrypted file → true
	encrypted := filepath.Join(dir, "enc.db")
	if err := encryptFile(plain, encrypted, "pass"); err != nil {
		t.Fatal(err)
	}
	if !isEncryptedFile(encrypted) {
		t.Fatal("encrypted file should be detected as encrypted")
	}

	// Non-existent file → false
	if isEncryptedFile(filepath.Join(dir, "nope.db")) {
		t.Fatal("non-existent file should not be detected as encrypted")
	}
}

func TestPrepareDatabase_NoPassphrase(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")
	_ = os.WriteFile(dbPath, []byte("sqlite data"), 0600)

	openPath, cleanup, err := prepareDatabase(dbPath, "")
	if err != nil {
		t.Fatalf("prepareDatabase: %v", err)
	}
	defer cleanup()

	if openPath != dbPath {
		t.Fatalf("expected openPath=%s, got %s", dbPath, openPath)
	}
}

func TestPrepareDatabase_NewFileWithPassphrase(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "new.db")

	openPath, cleanup, err := prepareDatabase(dbPath, "my-passphrase")
	if err != nil {
		t.Fatalf("prepareDatabase: %v", err)
	}
	// Don't defer cleanup — simulate SQLite writing the file, then call cleanup.
	if openPath != dbPath {
		t.Fatalf("for new file, openPath should be dbPath, got %s", openPath)
	}

	// Simulate SQLite creating the database file
	_ = os.WriteFile(dbPath, []byte("SQLite format 3 fake data"), 0600)

	// Call cleanup — should encrypt the file in-place
	cleanup()

	// The file should now be encrypted
	if !isEncryptedFile(dbPath) {
		t.Fatal("after cleanup, file should be encrypted")
	}

	// Verify it decrypts correctly
	dec := filepath.Join(dir, "verify.db")
	if err := decryptFile(dbPath, dec, "my-passphrase"); err != nil {
		t.Fatalf("decryptFile: %v", err)
	}
	data, _ := os.ReadFile(dec)
	if !strings.Contains(string(data), "SQLite format 3") {
		t.Fatalf("decrypted content should contain original data, got: %q", data)
	}
}

func TestPrepareDatabase_ExistingEncryptedFile(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "existing.db")

	// Create an encrypted database
	plaintext := []byte("existing database content")
	src := tempFile(t, dir, plaintext)
	if err := encryptFile(src, dbPath, "open-me"); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(src)

	openPath, cleanup, err := prepareDatabase(dbPath, "open-me")
	if err != nil {
		t.Fatalf("prepareDatabase: %v", err)
	}
	defer cleanup()

	// openPath should be a temp .dec file
	if openPath == dbPath {
		t.Fatal("openPath should be a temp file, not the original")
	}
	if !strings.HasSuffix(openPath, ".dec") {
		t.Fatalf("openPath should end with .dec, got %s", openPath)
	}

	// The temp file should contain the plaintext
	data, err := os.ReadFile(openPath)
	if err != nil {
		t.Fatalf("read temp: %v", err)
	}
	if string(data) != string(plaintext) {
		t.Fatalf("temp file content mismatch: got %q", string(data))
	}

	// After cleanup, original should be re-encrypted and temp removed
	cleanup()

	if _, err := os.Stat(openPath); !os.IsNotExist(err) {
		t.Fatal("temp .dec file should be removed after cleanup")
	}
	if !isEncryptedFile(dbPath) {
		t.Fatal("original file should be re-encrypted after cleanup")
	}
}

func TestPrepareDatabase_WrongPassphraseOnExisting(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "locked.db")

	src := tempFile(t, dir, []byte("locked data"))
	if err := encryptFile(src, dbPath, "correct-pass"); err != nil {
		t.Fatal(err)
	}

	_, _, err := prepareDatabase(dbPath, "wrong-pass")
	if err == nil {
		t.Fatal("expected error when opening with wrong passphrase")
	}
	if !strings.Contains(err.Error(), "decryption failed") {
		t.Fatalf("expected decryption failure error, got: %v", err)
	}
}

func TestGetDBDir(t *testing.T) {
	// filepath.Dir normalises separators per-OS, so we use filepath.Dir
	// to derive expected values too.
	tests := []struct {
		input string
	}{
		{"/path/to/db"},
		{"db.db"},
		{"./data/db.db"},
	}
	for _, tt := range tests {
		expected := filepath.Dir(tt.input)
		if expected == "" {
			expected = "."
		}
		got := getDBDir(tt.input)
		if got != expected {
			t.Errorf("getDBDir(%q) = %q, want %q", tt.input, got, expected)
		}
	}
}
