---

```markdown
# uj-peer-tunneling

A secure, private tunnel for connecting devices on a local network (LAN) to a central server.  
Designed for restaurant POS systems where a desktop runs the backend and tablets/phones need to access it securely.

---

## What It Does

- **Desktop** runs the server and the backend (Go, Python, etc.) on a local port (e.g., `3000`).
- **Tablets** or **phones** can access that backend in two ways:
  1. **Private tunnel (Option 1):** The device runs a small client that authenticates with a secret and device ID, then exposes the backend locally on that device (e.g., `http://127.0.0.1:8080`).
  2. **HTTP proxy with token (Option 2):** The server also listens on a separate HTTP port (e.g., `8080`) and requires a token in the URL. Any device on the LAN can open a browser to `http://<server-ip>:8080/?token=<secret>` to see the backend.

Only devices that know the secret and are allowed (for Option 1) or have the token (for Option 2) can access the backend.

---

## Architecture

```
Desktop (server)                 Tablet / Phone (client)
+-------------------+            +---------------------+
| Go backend :3000 |<----(pipe)--| local browser :8080 |
+-------------------+            +---------------------+
        ^                                 |
        |                                 |
        +---- control :7000 (private) ----+
        +---- HTTP proxy :8080 (token) ---+
```

- The server listens on two ports:
  - `7000` – private tunnel for authenticated clients.
  - `8080` – HTTP proxy with token (optional, can be disabled).
- The backend runs on `127.0.0.1:3000` on the desktop.
- Clients connect to the desktop’s IP (e.g., `192.168.100.5`).

---

## Prerequisites

- Rust toolchain (stable)
- A backend service running on the desktop (any language) on a known port (e.g., `3000`).

---

## Build

```bash
cargo build --release
```

Binary will be at `target/release/uj-peer-tunneling`.

---

## Configuration

The server and client require a shared secret. Set it as an environment variable:

```bash
export UJ_TUNNEL_SECRET="your-super-secret-key"
```

You can also put it in a `.env` file:

```
UJ_TUNNEL_SECRET=your-super-secret-key
```

If using `.env`, make sure to `source .env` before running, or use `dotenv` (already in dependencies) by adding `dotenv::dotenv().ok();` at the start of `main.rs` (currently not present, so you must source manually or set env).

---

## Running the Server (Desktop)

Start your backend on port `3000` (example with Python for testing):

```bash
python3 -m http.server 3000
```

Then start the tunnel server:

```bash
cargo run -- server \
  --control-port 7000 \
  --backend-port 3000 \
  --allowed-devices "tablet1,tablet2" \
  --http-port 8080 \
  --http-token "web-access-token"
```

Options:
- `--control-port` : port for private tunnel clients (default 7000).
- `--backend-port` : port where your backend is listening (default 3000).
- `--allowed-devices` : comma‑separated list of device IDs that may connect via private tunnel.
- `--http-port` : port for token‑protected HTTP proxy (0 disables it, default 8080).
- `--http-token` : token required in URL for HTTP proxy access.

The server will print:

```
Private tunnel listening on 0.0.0.0:7000
HTTP proxy listening on 0.0.0.0:8080 (token required)
```

---

## Running the Client (Tablet / Phone with Option 1)

On the tablet (or any device that can run the binary), set the same secret and run:

```bash
export UJ_TUNNEL_SECRET="your-super-secret-key"
cargo run -- client \
  --server <server-ip>:7000 \
  --device-id tablet1 \
  --local-port 8080
```

Replace `<server-ip>` with the desktop’s LAN IP (e.g., `192.168.100.5`).

The client will:
- Authenticate with the server.
- Listen locally on `127.0.0.1:8080`.
- Any request to `http://127.0.0.1:8080` on the tablet will be forwarded to the backend.

Open a browser on the tablet to `http://127.0.0.1:8080` – you should see the backend.

---

## Browser Access Without Client (Option 2)

If you don’t want to install/run anything on the device, use the HTTP proxy.

On any device on the same LAN, open a browser to:

```
http://<server-ip>:8080/?token=web-access-token
```

Replace `<server-ip>` with the desktop’s IP and `web-access-token` with the value you passed to `--http-token`.

If the token is correct, the request will be forwarded to the backend on port `3000`.

**Security note:** Token in URL is visible in browser history and logs. For stronger security, we will add HTTPS and better auth later.

---

## Testing with a Go Backend

Create a simple Go file (`main.go`):

```go
package main

import (
    "fmt"
    "net/http"
)

func main() {
    http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
        fmt.Fprintf(w, "Hello from Go backend!")
    })
    http.ListenAndServe(":3000", nil)
}
```

Run it:

```bash
go run main.go
```

Then start the tunnel server and use either access method.

---

## Security Model (Current)

- Private tunnel (Option 1): The client must know the shared secret (`UJ_TUNNEL_SECRET`) and its device ID must be in the server’s allowed list. This is enforced during the handshake.
- HTTP proxy (Option 2): Access is granted only if the request contains the correct `token` query parameter or `Authorization: Bearer <token>` header. The token is checked before forwarding.

**Limitations:**
- Traffic is not encrypted (plain TCP). For production, we need to add TLS.
- Token in URL may be exposed in logs. We recommend using HTTPS with a self‑signed certificate or moving the token to a header (already supported via `Authorization`).

---

## Next Steps

- [ ] Add TLS support (self‑signed or Let’s Encrypt) for both tunnel and HTTP proxy.
- [ ] Implement stronger authentication (e.g., JWT, device certificates).
- [ ] Auto‑start backend on server.
- [ ] Build a simple installer or Docker image.

---

## Troubleshooting

- **Connection refused when accessing HTTP proxy**: Make sure the backend is running on the backend port (e.g., 3000).
- **Server says "UJ_TUNNEL_SECRET not set"**: Export the secret or source `.env`.
- **Client authentication fails**: Check that device ID is in `--allowed-devices` and the secret matches.
- **Phone cannot reach server**: Ensure firewall allows the ports (e.g., `sudo ufw allow 8080/tcp`).

---

## License

MIT (or whatever you choose).
```

---

That's the README. It covers everything your team needs to understand and run the tunnel. You fit adjust any part to match your project naming.