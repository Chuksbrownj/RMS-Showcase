# cgo/lib

This directory was previously used for native libraries. It is now empty.

## Status: DEPRECATED

All Rust and CGO dependencies have been removed. The server uses a **pure-Go SQLite** implementation (`modernc.org/sqlite`) with AES-256-GCM file-level encryption and pure-Go security functions (HMAC-SHA256 signing, JWT validation, HTML input sanitization).
