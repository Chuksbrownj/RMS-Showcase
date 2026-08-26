# cgo/lib

This directory holds the **compiled Rust security library**.

## Expected files

| File | Platform | Notes |
|------|----------|-------|
| `librms_security.so` | Linux | Shared library for production |
| `librms_security.dylib` | macOS | For development on Mac |
| `rms_security.dll` | Windows | For development on Windows |

## How to produce the library

Once the Rust security crate is built (separate repo/workspace):

```bash
# From the Rust crate root:
cargo build --release

# Copy the output here:
cp target/release/librms_security.so /path/to/RMS/cgo/lib/
```

## Building the Go server with the real bridge

```bash
# From the RMS repo root:
go build -tags rust_bridge ./...
```

Without the `rust_bridge` tag, the server builds and runs using the development stub.
