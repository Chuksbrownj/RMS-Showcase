---

# Rust Core Integration Guide for Go Backend

This document explains how to integrate the Rust security & database core (`epos_core`) into the Go backend. The Rust library is compiled as a `cdylib` and accessed via `cgo`.

## 1. Overview

The Rust core handles:
- Local encrypted SQLite database (SQLCipher) with foreign keys and migrations.
- All security‑sensitive logic: input sanitization, JWT verification, HMAC signing, RBAC permission checks.
- Offline‑to‑cloud sync engine (outbox pattern → Supabase).
- CRUD operations with automatic transaction logging to the sync queue.

**Important:** Go must **never** touch the database, passwords, tokens, or transaction signing directly. Always call the Rust FFI.

## 2. Building the Rust Library

From the `epos_core` directory:

```bash
cargo build --release
```

This produces:
- `target/release/libepos_core.so` (Linux) or `libepos_core.dylib` (macOS) / `epos_core.dll` (Windows).

## 3. Linking with cgo

In your Go file that imports the C symbols, add these directives:

```go
/*
#cgo LDFLAGS: -L/path/to/epos_core/target/release -lepos_core -ldl -lpthread -lm
#include "rust_core.h"
*/
import "C"
```

Replace `/path/to/epos_core` with the absolute path to the project root.

**Header file:** The `rust_core.h` file is provided in the project root or `include/`. Copy it into your Go project and include it as shown.

## 4. Initialization

Before calling any other function, call `init_core()` once:

```go
C.init_core()
```

Also set environment variables used by the library:

```bash
export JWT_SECRET="your-jwt-secret"
export HMAC_SECRET="your-hmac-secret"
```

The database passphrase is passed when opening the database (see below), not via environment variable.

## 5. Opening the Database

You need to obtain a `DbHandle*` (opaque pointer) by calling an initialization function. Currently, the FFI does not expose `open_encrypted_db` directly; it is expected that the Go backend will call a function to create/open the database and get the handle. The Rust library provides `init_db` internally. **Add an FFI function** like `open_database_ffi(path, passphrase) -> *mut Db` to expose this if not already present. For now, assume such a function exists:

```go
dbPath := C.CString("/path/to/local.db")
defer C.free(unsafe.Pointer(dbPath))
passphrase := C.CString("your-strong-passphrase")
defer C.free(unsafe.Pointer(passphrase))

db := C.open_database_ffi(dbPath, passphrase)
if db == nil {
    log.Fatal("Failed to open database")
}
// Keep db pointer for later use; do not free it manually.
```

**Note:** The passphrase should come from a secure key store; never hardcode it.

## 6. Available FFI Functions

### 6.1 Security Functions

#### `sanitize_input_ffi`
```c
char* sanitize_input_ffi(const char* raw);
```
Returns a newly allocated C string containing sanitized input. You **must** call `free_string` on the returned pointer.

#### `verify_session_token_ffi`
```c
SessionResult verify_session_token_ffi(const char* token);
```
Returns a `SessionResult` struct. On success, `valid = true`, `user_id` and `role` contain allocated strings; free them with `free_string`. On failure, `valid = false`, `error_message` may be non‑null.

#### `sign_transaction_ffi`
```c
char* sign_transaction_ffi(const char* payload);
```
Returns hex HMAC signature as a C string; free with `free_string`.

#### `check_permission_ffi`
```c
bool check_permission_ffi(int32_t role, int32_t action);
```
Pass role and action as integer enums (see header). Returns true if allowed.

### 6.2 Database CRUD

#### `create_order_ffi`
```c
FFIResult create_order_ffi(DbHandle* db, const char* json_input);
```
`json_input` must be a JSON string with keys `"order"` and `"items"`:
```json
{
  "order": { "id": "uuid", "entity_id": "uuid", ... },
  "items": [ { "id": "uuid", "order_id": "uuid", ... } ]
}
```
Returns `FFIResult`. On success, `success = true`. On error, `error_message` contains details (free with `free_string`).

#### `update_order_status_ffi`
```c
FFIResult update_order_status_ffi(DbHandle* db, const char* order_id, const char* new_status);
```
Updates order status and logs to sync queue.

#### `start_sync_worker_ffi`
```c
FFIResult start_sync_worker_ffi(DbHandle* db, const char* supabase_url, const char* api_key);
```
Starts a background Tokio task that syncs pending rows to Supabase. This function returns immediately.

#### `free_string`
```c
void free_string(char* ptr);
```
Call this to free any string returned by the library.

## 7. Data Structures

### `FFIResult`
```c
typedef struct {
    bool success;
    int32_t error_code;
    char* error_message;
} FFIResult;
```

### `SessionResult`
```c
typedef struct {
    bool valid;
    char* user_id;
    char* role;
    int32_t error_code;
    char* error_message;
} SessionResult;
```

### `DbHandle`
An opaque pointer to the database connection pool. Never dereference or free it in Go.

## 8. Example Go Code

```go
package main

/*
#cgo LDFLAGS: -L/home/user/msc/epos_core/target/release -lepos_core -ldl -lpthread -lm
#include "rust_core.h"
*/
import "C"
import (
    "fmt"
    "unsafe"
)

func main() {
    C.init_core()

    // Open database (example)
    dbPath := C.CString("/tmp/epos.db")
    defer C.free(unsafe.Pointer(dbPath))
    passphrase := C.CString("secret")
    defer C.free(unsafe.Pointer(passphrase))
    db := C.open_database_ffi(dbPath, passphrase)
    if db == nil {
        panic("failed to open db")
    }

    // Sanitize input
    raw := C.CString("<script>alert('xss')</script>")
    defer C.free(unsafe.Pointer(raw))
    sanitized := C.sanitize_input_ffi(raw)
    defer C.free_string(sanitized)
    fmt.Println(C.GoString(sanitized))

    // Create an order
    jsonInput := C.CString(`{"order":{"id":"order-1","entity_id":"entity-1","table_number":5,"status":"open","total_cents":2500,"created_by":"user-1","created_at":1690000000,"updated_at":1690000000},"items":[{"id":"item-1","order_id":"order-1","item_id":"burger","quantity":2,"unit_price_cents":1250,"notes":null,"created_at":1690000000}]}`)
    defer C.free(unsafe.Pointer(jsonInput))
    result := C.create_order_ffi(db, jsonInput)
    if result.success {
        fmt.Println("Order created")
    } else {
        msg := C.GoString(result.error_message)
        C.free_string(result.error_message)
        fmt.Println("Error:", msg)
    }

    // Start sync worker
    supabaseURL := C.CString("https://your-project.supabase.co")
    defer C.free(unsafe.Pointer(supabaseURL))
    apiKey := C.CString("your-anon-key")
    defer C.free(unsafe.Pointer(apiKey))
    syncResult := C.start_sync_worker_ffi(db, supabaseURL, apiKey)
    if !syncResult.success {
        // handle error
    }

    // Keep main running
    select {}
}
```

## 9. Memory Management

- The Rust library allocates memory for strings returned to Go. You must call `C.free_string()` on each returned `char*` after you are done with it.
- Never attempt to `free()` a pointer returned by the library using Go’s `C.free`; always use `free_string`.
- The `DbHandle` pointer is owned by Rust; do not free it. Provide a `close_database_ffi` function if needed (currently not implemented).

## 10. Environment Variables

- `JWT_SECRET`: used for JWT signing/verification.
- `HMAC_SECRET`: used for transaction signing.
- **Database passphrase**: passed explicitly to the `open_database_ffi` function; not via env.

## 11. Error Handling

All fallible FFI functions return either a boolean (`check_permission_ffi`) or a struct (`FFIResult`, `SessionResult`). Check `success`/`valid` and the `error_code`/`error_message` fields. The library does not panic across FFI (panics are caught and converted to error structs).

## 12. Thread Safety

The `DbHandle` is internally protected by a mutex, so it is safe to call from multiple goroutines concurrently. However, avoid long‑running database operations while holding the mutex (the sync worker also uses the same handle).

## 13. Troubleshooting

- **Undefined symbol errors**: ensure `CGO_LDFLAGS` points to the correct directory and library name.
- **Wrong key errors**: verify the database passphrase matches the one used to create the database file.
- **SQLCipher not working**: the library uses `bundled-sqlcipher`, so no system installation is needed.

For further questions, contact the Rust core developer.