# RMS Improvement & Hardening Roadmap

> **This is the canonical improvement/context file for RMS.**
> Read this before changing the smart client, release pipeline, security
> settings, or live deployment. It records what is done, what is deliberately
> deferred, and exactly what is needed from the owner/administrator to finish
> the remaining work.
>
> Last updated: **2026-10-27**

---

## 1. Status at a glance

| Batch | Scope | State |
|---|---|---|
| **Batch A** | Smart-client shell hardening: production defaults, single instance, loopback auth/CORS, log rotation/redaction, support bundle, WebView2 detection, EXE metadata | **Implemented in source and rebuilt** |
| **Batch B** | Money-safe idempotency, durable financial offline outbox, durable print spool, safe LAN/tunnel failover, failure tests | **Implemented in source and rebuilt; live acceptance tests pending** |
| **Batch C / external** | Code signing, TLS/WSS, signed UI updates, live network/printer deployment, deeper server hardening | **Waiting on external inputs/access** |

Batch A does not change the server’s role: the server remains the only SQLite
writer. `RMS-Client.exe` remains a smart thin client with the UI embedded and a
local loopback proxy. It does not open `rms_local.db`.

---

## 2. What is needed from the owner/administrator (blocking external inputs)

These items cannot be completed from the repository alone. Do not put private
keys, certificate passwords, or production database files in the repository.

### 2.1 Windows code-signing certificate

**Needed for:** signing `RMS-Client.exe`, `RMS-NATIVE.exe`, `rms-server.exe`,
and the Inno Setup installer so Windows SmartScreen/Defender and managed
terminals treat them as trusted.

**Please provide/decide:**

- An OV or EV Windows code-signing certificate (`.pfx`/`.p12`) **or** the
  certificate installed in `Cert:\CurrentUser\My` / `Cert:\LocalMachine\My`.
- Certificate subject and thumbprint.
- Whether the private key is exportable, token/HSM-backed, or only available
  through a signing service.
- Password delivery method for the build (for example a CI secret named
  `RMS_SIGN_CERT_PASSWORD`); never commit it.
- Preferred RFC 3161 timestamp URL (for example
  `http://timestamp.digicert.com`).
- Approval to sign with SHA-256 and timestamp every release.

**When available:** add a signing step after `go build`/Inno Setup and before
publishing the release. Verify with `signtool verify /pa /v <file>`. Current
builds are intentionally unsigned.

### 2.2 TLS / local certificate authority

**Needed for:** protecting Main Station traffic and WebSocket/WSS traffic from
LAN interception on the Restaurant/Bar network.

**Please provide/decide:**

- Whether TLS terminates in the Go server or in a reverse proxy
  (Caddy/Nginx/IIS). Recommendation: terminate at a small local reverse proxy
  unless the server code is explicitly changed for TLS.
- A certificate with SANs for the actual LAN hostname and/or IP, or approval to
  create a local CA and install its root certificate on every EPOS/tablet.
- Certificate/key files, or the CA root and issuing process.
- The final hostname and port (for example `https://rms.local:8443`).
- Confirmation that Android tablets can trust the CA (network-security config
  or managed device profile).
- Whether the loopback UI may remain HTTP. Recommendation: yes, keep
  `127.0.0.1` HTTP because it never leaves the machine; the Main Station hop
  should be HTTPS/WSS.

Current state: the server binds `:8080` over HTTP; the client proxy and the
WebSocket bridge do not enforce TLS. Do not expose port 8080 directly to the
internet.

### 2.3 Signed UI updates

**Needed for:** preventing a compromised server or network from pushing
modified UI JavaScript/HTML to every terminal.

**Please provide/decide:**

- An Ed25519 (recommended) or RSA key pair for UI-bundle signing.
- The public key to embed in the client.
- Where the private key will live (CI secret store or offline release machine);
  it must never be committed or copied to an EPOS.
- Who can publish a UI release and how key rotation/revocation will work.
- Approval for the manifest format: version, SHA-256 of the bundle, build time,
  and detached signature.

Current state: UI hot updates are downloaded and installed, but the bundle is
not cryptographically signed. The client validates archive paths; it does not
yet prove the bundle came from RMS.

### 2.4 Live deployment access and decisions

**Needed for:** turning the tested build into the two-building production
system.

- Physical/remote access to the Airtel router, Restaurant switch, Bar switch,
  and Bar AP for configuration and testing.
- Router/switch/AP models, firmware versions, port counts, and admin access
  (or a technician who can apply the plan).
- Confirmation of the Airtel LAN subnet. The `192.168.10.0/24` plan in this
  document is valid only if the router LAN is `192.168.10.1/24`. If it is
  `192.168.137.1/24`, use `192.168.137.10` for the server and `.137.x` for the
  rest of the plan.
- EPOS Windows versions, WebView2 runtime status, admin rights for installer,
  firewall rules, auto-start, and sleep/power settings.
- Printer models and connection types (USB/Bluetooth/LAN) for Restaurant,
  Bar, and Grill.
- A maintenance window for cutover and a rollback plan.
- Approval that Bar EPOS must stay powered, awake, and online for Bar printing
  because its printer is local to that EPOS and routed through `PROXY`.

### 2.5 Decisions still open

- TLS termination point and final hostname/port.
- Certificate lifecycle owner and renewal reminder.
- Whether to use a fixed WebView2 runtime or the Evergreen runtime.
- Whether the local UI will ever be embedded in another window/iframe
  (`X-Frame-Options: DENY` is currently set on the client UI).
- Retention period for support bundles and rotated logs.

---

## 3. Batch A — completed client hardening

### 3.1 Production mode by default

- `RMS_DEBUG` is now an **explicit opt-in** (`true`, `1`, `yes`, or `on`).
  Default is production mode: WebView2 DevTools and default context menus are
  disabled because `webview2.New(appDebug)` passes `false`.
- Debug mode is logged at startup and reported in the support bundle metadata.
- Do not enable debug mode on a live EPOS except during a supervised support
  session.

### 3.2 Single-instance guard

- A per-session Windows mutex named
  `Local\RMS-Client-SingleInstance-v1` prevents two clients from starting two
  loopback servers and two hardware-proxy loops on the same terminal.
- A second launch shows a clear Windows message and exits.
- `--support-bundle` is intentionally handled before the mutex so diagnostics
  can be collected even while the client is running.

### 3.3 Loopback authentication and CORS lock-down

- A 256-bit random token is generated on every launch with `crypto/rand`.
- The embedded UI receives it as an `HttpOnly`, `SameSite=Strict`,
  `Path=/` cookie named `rms_client_token`. The token is not accessible to
  application JavaScript and is never written to logs or support bundles.
- Requests to `/client-api/*`, `/api/*`, `/media/*`, `/ws`, and the local
  display daemon require the token.
- The client validates all of the following:
  - connection came from a loopback address;
  - `Host` is exactly `127.0.0.1:<port>` or `localhost:<port>`;
  - `Origin` (when present) is exactly the same local origin;
  - `Sec-Fetch-Site` is `same-origin` (or `none` for initial navigation);
    the display daemon permits `same-site` because it uses a different
    loopback port.
- Wildcard CORS headers were removed from the client’s local display daemon.
  Cross-origin preflights are rejected by default.
- The client strips its local token header/cookie before proxying requests and
  the upstream WebSocket to Main Station. Other server cookies are preserved.
- The WebSocket upgrader no longer accepts all origins; it checks the exact
  loopback origin.
- The display daemon also accepts an explicit `token` query parameter for
  controlled diagnostics; normal browser traffic uses the cookie. The fallback
  pole-display fetch now sends credentials.

Security note: a process already running as the same Windows user can still
attack the terminal. Loopback tokens protect against browser-origin/CSRF and
casual local API abuse, not against a fully compromised OS account. OS-level
hardening (standard user, disk encryption, endpoint protection, locked-down
auto-start) remains an operational requirement.

### 3.4 Logging, rotation, and secret redaction

- `rms_client.log` uses size-based rotation: **10 MiB active log + 5 numbered
  backups** (`rms_client.log.1` … `.5`).
- Log writes pass through a redactor that masks:
  - `token`, `access_token`, `refresh_token`, `auth_token`, `client_token`;
  - `api_key`, `secret`, `password`, `passwd`, `pwd`, `pin`, `signature`;
  - bearer tokens, JWT-shaped strings, and local client cookies.
- URLs written to logs/support bundles have sensitive query values redacted.
- The redactor is conservative; false positives are preferred to leaked
  credentials.

### 3.5 One-click support bundle

- The connection modal now has a **Support** button. `Ctrl+Alt+S` also triggers
  it. The endpoint is protected by the same loopback token.
- `RMS-Client.exe --support-bundle` writes a bundle without opening the UI. This
  works when WebView2 or the UI is broken and can run while another client
  instance is open.
- A bundle contains:
  - build/version/commit/build time and Go runtime;
  - WebView2 version and whether the runtime check was reliable;
  - redacted LAN/tunnel configuration;
  - active mode, last check/error, loopback port, and interface inventory;
  - last browser-reported offline queue depth
    (`rms_offline` IndexedDB `pendingOrders`) and transaction queue length;
  - recent tail of each rotated client log, redacted;
  - UI cache file inventory (names/sizes, not contents);
  - a README explaining what is included.
- A bundle explicitly **does not include** `rms_local.db`, `.env`, private keys,
  or the local session token.

### 3.6 WebView2 runtime detection

- The client checks the installed WebView2 Evergreen runtime version before
  creating the window.
- If it is definitely missing, the user sees a clear Windows message with the
  Microsoft download link and instructions for an administrator.
- `RMS_ALLOW_BROWSER_FALLBACK=true` is an explicit emergency/degraded-mode
  opt-in. Without it, the client refuses to start rather than silently using a
  browser.
- If runtime detection itself is unreliable, the client still attempts to
  create WebView2 and shows the same actionable message if creation fails.

### 3.7 Proper EXE version metadata

- `scripts\build_windows.ps1` now:
  - determines `appVersion` from `RMS_VERSION`, a `VERSION` file, or `1.0.0`;
  - derives the build commit with `git rev-parse --short HEAD`;
  - stamps a UTC build time;
  - regenerates `rsrc_windows_amd64.syso` with `go-winres`;
  - passes `main.appVersion`, `main.buildCommit`, and `main.buildTime` through
    `-ldflags`.
- The client EXE now has FileVersion/ProductVersion `1.0.0.0`, ProductName
  `RMS Client`, FileDescription `RMS Client`, CompanyName `RMS`,
  OriginalFilename `RMS-Client.exe`, and copyright metadata.
- The native server resource metadata was corrected at the same time.
- Note: the `FileVersion`/`ProductVersion` string fields inside
  `cmd/client/winres/winres.json` are static. Bump them together with the
  numeric version when the product version changes; the numeric fixed version
  is passed dynamically by the build script.

### 3.8 Files changed in Batch A

- `cmd/client/main.go` — auth wiring, CORS removal, support/telemetry routes,
  log rotation setup, single-instance/WebView2 startup flow, build identity.
- `cmd/client/security.go` — loopback token, cookie, host/origin checks,
  security headers, proxy credential stripping.
- `cmd/client/logging.go` — rotating writer, redaction, redacting writer.
- `cmd/client/support.go` — support-bundle builder.
- `cmd/client/telemetry.go` — last-known UI queue telemetry.
- `cmd/client/bridge_support.go` — support button, telemetry, download action.
- `cmd/client/version.go` — build identity variables and metadata.
- `cmd/client/webview.go` — WebView2 runtime detection/messages.
- `cmd/client/windows.go` — single-instance mutex and native message boxes.
- `cmd/client/*_test.go` — auth, redaction/rotation, support-bundle tests.
- `cmd/client/winres/winres.json`, `cmd/native/winres/winres.json` — correct
  VERSIONINFO format and string metadata.
- `scripts/build_windows.ps1` — version stamping, go-winres generation,
  ldflags, step labels.

### 3.9 Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `RMS_DEBUG` | off | `true` enables WebView2 DevTools/context menus. Never enable in production without supervision. |
| `RMS_ALLOW_BROWSER_FALLBACK` | off | `true` allows external Chrome/Edge fallback when WebView2 is unavailable. Degraded mode. |
| `RMS_VERSION` | `1.0.0` | Optional build-time version override. |
| `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` | set by client if empty | Preserves the autoplay policy argument. |

### 3.10 Verification performed

- `go test ./cmd/client` — passed.
- `go vet ./cmd/client` — passed.
- `go build` for `cmd/client` — passed.
- Extracted and syntax-checked the injected support JavaScript with
  `node --check` — passed.
- `go-winres` generated the client resource object; built test EXE reports the
  expected FileVersion/ProductVersion and product/company metadata.
- Startup delay fixed: the initial Main Station health probe now runs
  asynchronously (`go b.checkConnectionOnce()`), so the loopback UI starts
  immediately even when the LAN/tunnel is unreachable.
- Loopback-auth smoke test passed: unauthenticated `/client-api/status`,
  `/api/v1/health`, and `/display` returned `403`; the UI index returned `200`
  with the support hook; the cookie was `rms_client_token=…; Path=/; HttpOnly;
  SameSite=Strict`; `X-Frame-Options: DENY` and `X-Content-Type-Options:
  nosniff` were present; authenticated status/display returned `200`.
- Support-bundle smoke test passed from both `--support-bundle` and the UI
  endpoint (about 112 KB, with metadata, network, redacted config, telemetry,
  logs, and UI manifest; no database or client token).
- Full `scripts\build_windows.ps1` rebuild — rerun after the auto-discovery and
  refresh changes. Final artifacts: `RMS-Client.exe` 20,688,384 bytes;
  `RMS-NATIVE.exe` 148,207,616; `rms-native-standalone.exe` 148,207,616;
  `rms-server.exe` 26,545,152; `RMS-POS-Android.apk` 25,619,086;
  `RMS-POS-Setup-v1.0.exe` 197,449,559 bytes. Build identity: version `1.0.0`,
  commit `709e0e5`, build time `2026-10-27T12:49:49Z`. The installer was built
  after the APK and includes it via `packaging\RMS-Setup.iss`.
- Discovery verification: `go test ./cmd/client -run TestDiscoverLANByUDP`
  starts a real UDP responder and confirms the client receives its LAN URL and
  tunnel URL. Endpoint normalization and quick-tunnel adoption have unit tests.
- APK verification: the rebuilt APK contains the bounded refresh logic
  (`settleWithin`), 500 ms/15 s WebSocket backoff, and the finite spinner CSS.
- Final local smoke test on the rebuilt `bin\RMS-Client.exe`: unauthenticated
  `/client-api/status` → `403`, UI `/` → `200` with the support hook,
  authenticated `/client-api/status` → `200`; `Set-Cookie` is
  `rms_client_token=…; Path=/; HttpOnly; SameSite=Strict`; `X-Frame-Options:
  DENY` and `X-Content-Type-Options: nosniff` are present.

---

## 4. Batch B — implemented financial core

### 4.1 Durable idempotency for payments and refunds

- `POST /api/v1/transactions` accepts `Idempotency-Key` (header), the legacy
  `X-Idempotency-Key` header, or an `idempotency_key` body field. Keys are
  scoped by operation and workspace and bounded to 200 characters.
- SQLite now commits the transaction row(s) and the replay response in the
  same database transaction (`RecordTransactionIdempotent`,
  `RecordTransactionsIdempotent`). A crash cannot leave money recorded without
  its idempotency record.
- A repeated key replays the original HTTP status/body byte-for-byte. Reusing a
  key with a different request body is rejected with `409`, so one terminal
  cannot silently receive another payment’s receipt.
- An in-memory lock rejects concurrent duplicates while the first request is
  still being processed; the durable SQLite record remains the final authority.
- `INSERT OR REPLACE` was removed from payment inserts. A duplicate transaction
  ID now fails instead of overwriting an existing ledger row. Refund row IDs use
  nanosecond precision to avoid collisions.
- Refunds accept the same key mechanism. Refund item indexes are naturally
  replay-safe (already-refunded items are a no-op), and the response is saved
  after the refund commit.
- Order create/append/update endpoints already used the order idempotency cache;
  the frontend now sends stable keys for payment batches and refunds.
- Older clients that do not send a key still work; they simply do not receive
  durable duplicate protection. All RMS terminals should be updated to the
  current client.

### 4.2 Durable financial offline outbox

- Payment batches are queued as `{payload, idempotencyKey, queuedAt, attempts}`
  with the idempotency key embedded in the payload as well as sent in the
  header. Legacy queue entries are upgraded on read.
- `transactionStore.syncQueue()` drains in order, prevents overlapping drains,
  retries network/5xx/429 failures, treats “already processed” conflicts as
  success, and drops only definitively invalid (4xx) requests.
- The queue is drained on reconnect, on the browser `online` event, and at app
  initialization/reconnect catch-up.
- Refunds get a dedicated `rms_refund_outbox` queue. Only a manager/admin
  session may queue an offline refund; the manager PIN is deliberately **not**
  persisted. The JWT role authorizes replay, and the queued response is retried
  with the same key until the server confirms it.
- Existing order-create/append offline storage (`rms_offline` IndexedDB) remains
  in use and is replayed before the financial queues. Order payloads already
  carry the stable key used by the server-side order idempotency path.
- Remaining non-financial actions (table-state transitions, discounts entered
  through separate flows, and status-only changes) are not yet unified into the
  financial outbox; this is tracked in §5.

### 4.3 Durable print spool

- `RMS-Client.exe` now writes every `PRINTER_JOB_PROXY` payload to
  `%APPDATA%\RMS\print-spool` **before** touching the printer. The JSON entry
  contains the server job ID, printer name, base64 ESC/POS payload, attempts,
  last error, and next retry time.
- Atomic temp-file+rename writes and SHA-256 file names make the spool safe
  against partial writes and path traversal. A redelivered job ID is a no-op.
- The synchronous print attempt removes the entry on success. A failure keeps
  it and schedules a retry with exponential backoff (15 s doubling to 5 min).
  The background loop starts with the client and survives an EPOS restart.
- A shared print lock serializes the synchronous attempt and the background
  retry. The retry re-checks that the spool entry still exists after acquiring
  the lock, so a job printed by the first attempt cannot be printed again by a
  retry that was waiting behind it.
- The server keeps its existing durable `print_jobs` table and now also runs a
  background retry worker for `FAILED_QUEUED` jobs. It retries with a 30-second
  floor, tracks attempts/next-retry time, and stops after 20 automatic attempts
  so a permanently offline printer cannot spin forever. The operator can still
  use the existing Resume/Delete UI.
- The support bundle reports only the spool depth, never payload contents.
- Routing is unchanged: Restaurant printer local to Restaurant EPOS, Bar
  printer local USB to Bar EPOS via `PROXY`, Grill printer Bluetooth or LAN.
  Bar EPOS must remain powered, awake, and online for bar printing.

### 4.4 Safe LAN/tunnel failover

- The health monitor now uses a five-second LAN-recovery debounce. If the
  client is already on the tunnel, it stays on the tunnel until the LAN has been
  healthy for the full window; a genuine LAN failure still fails over to the
  tunnel immediately. This prevents a brief Wi-Fi blip from moving an
  in-flight payment between endpoints.
- The tunnel is only probed when LAN is down or when deciding whether to leave
  an established tunnel, keeping the normal LAN health check under one second.
- The packaged native server (`cmd/native`, the build normally deployed) now
  runs the UDP discovery responder on port `8089`; previously only the legacy
  `cmd/server` binary answered tablets, so a client on the restaurant Wi-Fi had
  to wait for a subnet scan. Its beacon also carries the current peer or
  Cloudflare tunnel URL, refreshed every three seconds.
- Client LAN discovery now sends a direct `RMS_DISCOVER` broadcast and reads
  the unicast reply, preferring the reply's source address (safe on
  multi-NIC servers); the Android wrapper does the same. If UDP is blocked, it
  falls back to loopback, the tunnel host, and a bounded `/24` scan of ports
  `8080` and `8083`. The discovery cooldown is five seconds instead of sixty,
  and the settings modal can force a fresh scan without overwriting the user's
  endpoint fields.
- Bare LAN addresses now default to `http://<host>:8080`; bare private tunnel
  addresses default to port `8083`. A rotating
  `*.trycloudflare.com` tunnel URL is auto-replaced from the beacon, while a
  stable custom tunnel is never overwritten.
- The health loop runs every two seconds and skips overlapping sweeps.
  WebSocket reconnect backoff is now `500 ms → 1 s → 2 s … 15 s` (was
  `2 s → 4 s → … 60 s`), and reconnects immediately on `online` or when the
  app returns to the foreground.
- The global Refresh button now paints cached data immediately, caps store
  synchronization at 2.5 seconds, and always stops its spinner. Previously a
  single hung fetch kept the icon spinning forever and blocked the re-render.
- WebSocket reconnect, ordering of the offline queues, and the visible
  offline banner remain in place. The existing local-token stripping means the
  client’s loopback credential never crosses the LAN/tunnel boundary.
- A formal circuit-breaker state machine and mid-flight request pinning are
  still future work; the current debounce prevents the most damaging flap, and
  idempotency prevents duplicate money effects if a request is retried.

### 4.5 Batch B verification

- `go test ./internal/database` — durable single/batch idempotency, replay,
  duplicate-key rejection, and all-or-nothing batch rollback.
- `go test ./internal/transactions` — end-to-end payment replay, 409 on
  key/body mismatch, existing transaction tests.
- `go test ./cmd/client` — print-spool lifecycle plus existing auth, logging,
  support, and pole-display tests.
- `go test ./internal/printer ./internal/server` — print routing and server
  handlers.
- `TestWipeQueue` was corrected to use an in-memory database. It previously
  opened `../../rms_local.db` and enqueued a destructive wipe command whenever
  the database test package ran; unit tests must never open the live database.
- `go vet` on the changed packages.
- `node --check` on `transactionStore.js`, `refundOutbox.js`,
  `refundManager.js`, `main.js`, and `api.js`.
- Remaining acceptance work: reinstall the APK, exercise rapid taps, verify
  CFD/pole display, and physically test all three print routes plus
  router/link/server/printer failure drills.

---

## 5. Batch C and residual hardening

- **Generic business-action outbox:** extend the financial outbox to table
  state, discounts entered through separate flows, order cancellation/voids, and
  status-only changes. Use one operation ID and explicit `PENDING`/`SENDING`/
  `ACKED`/`FAILED`/`CONFLICT` states. Financial payments and refunds are already
  covered; these remaining actions are not money-critical in the same way but
  should not be silently lost.
- **Circuit breaker / request pinning:** formalize endpoint selection so an
  in-flight request is pinned to the connection that started it, with a
  half-open probe state. The current five-second LAN recovery debounce and
  durable idempotency already prevent the most damaging flap and duplicate
  charge cases.
- **Code signing:** blocked on certificate/private-key access (see §2.1).
- **TLS/WSS + local CA:** blocked on certificate/CA decisions (see §2.2).
- **Signed UI bundles:** blocked on key ownership and manifest approval
  (see §2.3).
- **JWT storage:** the UI currently stores auth tokens in localStorage.
  Move to Windows DPAPI/credential storage or a hardened WebView2 profile in a
  later batch. Do not treat localStorage as secure storage.
- **Native display daemon:** `cmd/native/main.go` still has wildcard CORS on its
  loopback display endpoint. It is outside the `RMS-Client.exe` Batch A scope;
  apply the same token/origin model to native in Batch C.
- **Server-side controls:** rate limiting, audit exports, backup/restore drills,
  dependency/container scanning, and TLS-only listener configuration.
- **WebView2 runtime choice:** decide Evergreen vs fixed-version distribution
  and pin the update process.
- **Observability:** structured metrics for queue depth, failover, print
  failures, and transaction latency; retention/alerting policy.

---

## 6. Live deployment prerequisites

### 6.1 Network and IP plan

Assumption: Airtel LAN is `192.168.10.1/24`. If it is `192.168.137.1/24`,
shift the plan accordingly; do not mix the two.

| Device | Address | Notes |
|---|---|---|
| Airtel router / gateway | `192.168.10.1` | DHCP on; do not double-NAT |
| RMS Main Station server | `192.168.10.10` | TCP `8080` (or future TLS port) |
| Bar AP | `192.168.10.11` | AP mode, DHCP off, LAN-to-LAN |
| Bar EPOS | `192.168.10.20` | Must stay awake/online for bar printing |
| Restaurant LAN printer | `192.168.10.30` | If LAN-connected |
| Bar LAN printer | `192.168.10.31` | If LAN-connected |
| Grill LAN printer | `192.168.10.32` | If LAN-connected |
| Tablets | `192.168.10.100–149` | Reserve DHCP or static |
| DHCP pool | `192.168.10.150–200` | Keep server/printers outside pool |

- Keep the outdoor copper run ≤100 m; use surge protectors at both building
  entries and ground them properly.
- Recommended: a second 5-port Gigabit core switch at Restaurant plus the Bar
  switch. If only one switch exists, use the Airtel LAN ports temporarily as the
  core and keep the 5-port switch at the Bar.
- 5 GHz: channels 36 and 149. 2.4 GHz: 1, 6, 11 at 20 MHz. Disable client
  isolation; keep Bar AP in AP/bridge mode with DHCP off.
- Windows firewall: allow only LAN clients to reach the RMS server port (and
  discovery UDP `8089`). The rebuilt installer creates private/domain-only rules
  for TCP `8080` and UDP `8089` and removes them on uninstall. Do not expose the
  server port to the internet.
- See `docs/rms-network-wiring.svg`, `.png`, and `.pdf` for the complete wired
  diagram, including the ~90 m Restaurant–Bar link.

### 6.2 EPOS and printer checklist

- Install `RMS-Client.exe` on each EPOS; verify WebView2 Evergreen runtime.
- Set the client to auto-start for the POS user.
- Disable sleep/hibernate for the POS user; keep the display awake.
- Set Restaurant printer as the Restaurant EPOS-local route.
- Set Bar printer as the Bar EPOS-local USB route with `PROXY` target Bar EPOS.
- Set Grill printer to Bluetooth or LAN as installed.
- Keep Bar EPOS powered and online; otherwise bar printing stops.
- Print a test receipt from every route, then a real order, then a reprint.
- Test with the router unplugged, the Bar link unplugged, the server paused, and
  each printer powered off.

---

## 7. Definition of done

Batch A is done when:

- [x] `RMS_DEBUG` defaults to off and DevTools/context menus are off.
- [x] A second client launch is blocked with a clear message.
- [x] Local APIs/WS/display reject missing/invalid tokens and foreign origins;
      wildcard client CORS is gone.
- [x] Logs rotate and redact secrets.
- [x] Support bundle is available from the UI, keyboard shortcut, and CLI, and
      contains queue depth without the database or token.
- [x] Missing WebView2 produces an actionable installer message.
- [x] `RMS-Client.exe` has proper file/product version metadata.
- [x] Targeted tests, vet, build, and JS syntax checks pass.
- [x] Startup no longer blocks on the initial Main Station health check.
- [x] Full `bin` artifact rebuild completed after the final source merge; local
      auth/support-bundle smoke tests pass.
- [ ] Live rapid-tap, CFD, printer, router/link/server failure drills.
- [ ] Code signing, TLS/WSS, signed UI, and live deployment (external inputs).

Batch B is done when:

- [x] Repeated payment submissions produce exactly one ledger effect; a
      different body under the same key returns `409`.
- [x] Payment rows and their idempotency response commit atomically.
- [x] Duplicate transaction IDs fail instead of overwriting ledger rows.
- [x] Refunds accept the same durable key mechanism.
- [x] Payment and manager-authorized refund outboxes survive restart and replay
      in order with stable keys; manager PINs are not persisted.
- [x] Client print jobs are spooled before printing and retried after restart;
      the server retries queued print jobs with backoff/cap.
- [x] LAN recovery has a debounce so a tunnel session is not flapped
      unnecessarily.
- [x] Failure tests for idempotency and the print spool pass.
- [x] Full `bin` rebuild completed; the APK contains `apiOrigin`, the
      transaction/refund queue patches, and `refundOutbox.js`; the installer was
      rebuilt after the APK.
- [ ] APK reinstall, rapid-tap/CFD checks, and physical three-printer plus
      router/link/server failure drills.
- [ ] Non-financial action outbox and formal circuit breaker (see §5).

---

## 8. Change log

- **2026-10-27** — Batch A implemented: production mode default, single
  instance, per-launch loopback token + Host/Origin/Sec-Fetch-Site checks,
  wildcard client CORS removed, proxy token stripping, rotating/redacted logs,
  support bundle + telemetry, WebView2 detection, and EXE version metadata.
- **2026-10-27** — Batch B financial core implemented: atomic payment/batch
  idempotency with response replay and 409 conflict detection, duplicate-ID
  overwrite removed, client payment/refund outboxes with stable keys, client
  durable print spool plus server retry worker, and LAN/tunnel failover
  debounce. Added database, handler, and print-spool tests and updated this
  document.
- **2026-10-27** — Smart-client auto-discovery and refresh pass: native server
  now advertises UDP discovery plus tunnel URL, client uses direct UDP beacon
  before tunnel/subnet fallback, endpoint ports are normalized, health checks
  are two-second/non-overlapping, WebSocket backoff is bounded to 15 seconds,
  and the global Refresh action is bounded so the spinner always stops.
- **2026-10-27** — `docs/improvement.md` created as the canonical context and
  external-dependency file; linked from `README.md`.
