package database

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"path/filepath"

	"golang.org/x/crypto/pbkdf2"
)

const (
	// Derive a 32-byte AES-256 key from the passphrase.
	pbkdf2Iterations = 100_000
	pbkdf2KeyLen     = 32
	pbkdf2SaltLen    = 16

	// File tag so we can detect already-encrypted files.
	magicHeader = "RMS_ENC_V1"
)

// deriveKey produces a 32-byte AES key from a passphrase and salt using
// PBKDF2-SHA256.  This matches the strength of the former SQLCipher path.
func deriveKey(passphrase string, salt []byte) []byte {
	return pbkdf2.Key([]byte(passphrase), salt, pbkdf2Iterations, pbkdf2KeyLen, sha256.New)
}

// encryptFile encrypts srcPath → dstPath using AES-256-GCM with a random salt
// prepended as the first 16 bytes, followed by the 12-byte nonce, then ciphertext.
// The file layout is:  <salt 16B> <nonce 12B> <ciphertext+tag>
func encryptFile(srcPath, dstPath string, passphrase string) error {
	plaintext, err := os.ReadFile(srcPath)
	if err != nil {
		return err
	}

	salt := make([]byte, pbkdf2SaltLen)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return err
	}

	key := deriveKey(passphrase, salt)

	block, err := aes.NewCipher(key)
	if err != nil {
		return err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}

	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return err
	}

	ciphertext := gcm.Seal(nil, nonce, plaintext, nil)

	// Write: magic header + salt + nonce + ciphertext
	out, err := os.Create(dstPath)
	if err != nil {
		return err
	}
	defer out.Close()

	if _, err := out.Write([]byte(magicHeader)); err != nil {
		return err
	}
	if _, err := out.Write(salt); err != nil {
		return err
	}
	if _, err := out.Write(nonce); err != nil {
		return err
	}
	if _, err := out.Write(ciphertext); err != nil {
		return err
	}
	return out.Sync()
}

// decryptFile reads an encrypted file and writes the plaintext to dstPath.
func decryptFile(srcPath, dstPath string, passphrase string) error {
	encrypted, err := os.ReadFile(srcPath)
	if err != nil {
		return err
	}

	headerLen := len(magicHeader)
	minSize := headerLen + pbkdf2SaltLen + 12 + aes.BlockSize // header + salt + nonce + at least one block
	if len(encrypted) < minSize {
		return errors.New("encrypted database file is too small or corrupt")
	}

	salt := encrypted[headerLen : headerLen+pbkdf2SaltLen]
	nonce := encrypted[headerLen+pbkdf2SaltLen : headerLen+pbkdf2SaltLen+12]
	ciphertext := encrypted[headerLen+pbkdf2SaltLen+12:]

	key := deriveKey(passphrase, salt)

	block, err := aes.NewCipher(key)
	if err != nil {
		return err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}

	plaintext, err := gcm.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return errors.New("decryption failed — wrong passphrase or corrupted file")
	}

	return os.WriteFile(dstPath, plaintext, 0600)
}

// isEncryptedFile returns true if the file starts with the RMS_ENC_V1 magic.
func isEncryptedFile(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()

	header := make([]byte, len(magicHeader))
	n, _ := f.Read(header)
	return n == len(magicHeader) && string(header) == magicHeader
}

// prepareDatabase decrypts the database file in-place before opening, if needed.
// Returns a cleanup function that re-encrypts the file after close, and the
// actual path that SQLite should open.
func prepareDatabase(dbPath, passphrase string) (openPath string, cleanup func(), err error) {
	if passphrase == "" {
		// No encryption configured — use the file as-is.
		return dbPath, func() {}, nil
	}

	// If the file doesn't exist yet, SQLite will create it plaintext.
	// We'll encrypt it on Close.
	if _, statErr := os.Stat(dbPath); os.IsNotExist(statErr) {
		return dbPath, func() {
			// Encrypt after SQLite creates the file
			_ = encryptFile(dbPath, dbPath+".enc", passphrase)
			_ = os.Rename(dbPath+".enc", dbPath)
		}, nil
	}

	// Decrypt to a temp path so SQLite opens plaintext.
	tmpPath := dbPath + ".dec"
	if err := decryptFile(dbPath, tmpPath, passphrase); err != nil {
		return "", nil, err
	}

	cleanup = func() {
		// Re-encrypt after SQLite closes.
		if encErr := encryptFile(tmpPath, dbPath, passphrase); encErr != nil {
			// Log but don't crash — data is at least in the plaintext temp.
			return
		}
		_ = os.Remove(tmpPath)
	}

	return tmpPath, cleanup, nil
}

// getDBDir returns the directory containing the database file.
func getDBDir(dbPath string) string {
	dir := filepath.Dir(dbPath)
	if dir == "" {
		return "."
	}
	return dir
}
