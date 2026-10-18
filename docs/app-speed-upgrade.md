# App Speed Upgrade Plan & Architecture Guide
## Low-Spec EPOS & Android APK Performance Optimization

> [!IMPORTANT]
> **Strict Operational Constraint**:
> Everything regarding **printers, receipts, print spoolers, and ticket routing is left ALONE and UNTOUCHED**. All thermal printing, ESC/POS, network printers, kitchen KOTs, and receipt dialogs remain exactly as currently configured to ensure continuous 100% reliable printing.

---

## 1. Objectives & Hardware Targets
1. **Low-Grade EPOS Hardware**: Intel Celeron / Atom quad-core (1.1–2.0 GHz), 2GB–4GB RAM, slow eMMC / SATA flash storage, Windows 10/11 IoT / POSReady.
2. **Low-End Android APK Terminals**: MediaTek / Rockchip quad-core ARM, 1GB–2GB RAM, Android 8.1–13 WebView.
3. **Target Metrics**:
   - POS tap-to-cart latency: **< 1ms (instantaneous)**.
   - Cold app boot time: **< 1.5s (single cycle, zero double-reloads)**.
   - Database queries (Dashboard, Z-Reports, active orders): **< 5ms** ($O(\log N)$ index lookups).
   - Menu scrolling: **Locked 60 FPS** on cheap capacitive touchscreens.
   - Zero functional regression across POS, tables, carts, taxes, and offline sync.

---

## 2. The 5 Active Optimization Pillars

### Pillar 1: Pure-Go SQLite In-Memory Acceleration & Composite Indexes
* **File**: `internal/database/db_sqlite.go`
* **Changes**:
  1. **Tuned PRAGMAs**:
     - `PRAGMA cache_size = -64000;` (Allocates 64MB RAM cache in memory instead of the default 2MB).
     - `PRAGMA temp_store = MEMORY;` (Keeps sorting, temporary tables, and index joins in RAM, eliminating slow eMMC flash disk thrashing).
     - `PRAGMA mmap_size = 268435456;` (Enables 256MB memory-mapped I/O to bypass kernel read context switches).
  2. **Composite B-Tree Indexes**:
     - `CREATE INDEX IF NOT EXISTS idx_tx_ws_time ON transactions(workspace_id, timestamp);`
     - `CREATE INDEX IF NOT EXISTS idx_tx_order_id ON transactions(order_id);`
     - `CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at);`
     - `CREATE INDEX IF NOT EXISTS idx_inventory_entity ON inventory(entity_id);`
     - `CREATE INDEX IF NOT EXISTS idx_notifications_ws ON notifications(workspace_id, created_at);`
* **Effect**:
  - Eliminates full table scans on large transaction histories.
  - Dashboard metrics and sales history aggregate in microseconds.

---

### Pillar 2: POS Surgical DOM Updates (Zero Tap Lag)
* **File**: `frontend/js/screens/pos.js`
* **Changes**:
  - Stop calling full `renderGrid(screenPos)` whenever cart items are added, incremented, or decremented.
  - Implement surgical card mutation: target the clicked item's DOM card (`[data-id="${item.id}"]`), updating its quantity counter, active class, and button disabled state in 0.1ms without touching any other cards.
  - Retain full `renderGrid()` strictly for category changes, search queries, and workspace switches.
* **Effect**:
  - Tapping items is 100% instant with zero frame drops or input stutter.
  - Menu never re-parses HTML strings or reloads images during checkout.

---

### Pillar 3: Boot Cycle De-Duplication & Prioritized Hydration
* **Files**: `frontend/index.html`, `frontend/js/main.js`
* **Changes**:
  - Remove the inline cache-clearing and forced reload script (`window.location.search = ...`) from `index.html`.
  - Service Worker updates are handled transparently via standard `skipWaiting()` without forcing a double page reload.
  - 2-Tier Store Hydration in `main.js`:
    - **Tier 1 (Instant)**: `settingsStore`, `staffStore`, and `inventoryStore` hydrate immediately to render the active screen.
    - **Tier 2 (Deferred Background)**: `auditLogStore` and `biometricStore` sync 500ms later during idle time.
* **Effect**:
  - Eliminates the white screen double-flash on boot.
  - Boot time is cut in half.

---

### Pillar 4: Web Audio Singleton & GPU Compositor Smoothing
* **Files**: `frontend/js/screens/pos.js`, `frontend/css/layout.css`, `frontend/css/components.css`
* **Changes**:
  - Create a single, shared `AudioContext` singleton for scan beeps and feedback sounds instead of `new AudioContext()` on every scan.
  - Promote POS catalog and cart containers to dedicated GPU compositor layers via `transform: translateZ(0)` and `will-change: transform`.
  - Provide solid alpha fallbacks (`rgba(18, 18, 18, 0.94)`) for GPU-heavy `backdrop-filter: blur()` effects on low-end hardware.
* **Effect**:
  - Prevents audio hardware context exhaustion crashes on Android.
  - Provides silky-smooth 60 FPS scrolling on cheap touchscreens.

---

### Pillar 5: Android APK WebView Tuning
* **File**: `RMSWrapper/MainActivity.cs`
* **Changes**:
  - Hardware layer acceleration (`SetLayerType(LayerType.Hardware, null)`).
  - DOM storage and HTML5 Database enabled.
  - Cache mode set to `CacheModes.Normal` and removed `_webView.ClearCache(true)`.
* **Effect**:
  - Android APK loads from local storage in < 1.5s after initial download.
  - Touch responsiveness matches native Android applications.

---

## 3. Strict Boundary Checklist: Printers & Receipts
- [x] No modifications to `internal/server/printer.go` or printer status logic.
- [x] No modifications to `internal/printer/router.go`, `spooler_windows.go`, or ESC/POS formatters.
- [x] No modifications to KOT ticket generation, kitchen sub-tickets, or grill routing.
- [x] Receipt modals, Bluetooth printing, and USB spooler commands remain completely untouched.
