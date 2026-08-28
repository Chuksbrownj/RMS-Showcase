# cgo/lib

This directory holds the compiled `epos_core` Rust library used by the Go backend's `rust_bridge` build.

## Expected files

| File | Platform | Notes |
|------|----------|-------|
| `libepos_core.so` | Linux | Shared library for the real bridge |
| `libepos_core.dylib` | macOS | Shared library for the real bridge |
| `epos_core.dll` | Windows | Shared library for the real bridge |

## How to produce the library

Build the Rust crate from the repository root:

```bash
cargo build --manifest-path epos_core/Cargo.toml --release

# Linux:
cp epos_core/target/release/libepos_core.so cgo/lib/
# macOS: cp epos_core/target/release/libepos_core.dylib cgo/lib/
# Windows: copy epos_core\target\release\epos_core.dll cgo\lib\
```

## Building the Go server with the real bridge

```bash
CGO_ENABLED=1 go build -tags rust_bridge ./...
```

Without the `rust_bridge` tag, the server builds and runs using development stubs and does not use the Rust database or security implementation.
