# UJ Kitchen & Bar — Restaurant Management System (RMS Suite)

> [!NOTE]
> **Public Showcase Repository:** This repository is a sanitized public showcase of the project. The complete production repository is **private** (maintained alongside contributors [@xmendevs](https://github.com/xmendevs) and [@ahyammona](https://github.com/ahyammona)), and the system is **already deployed and in active production use**.

An offline-first Restaurant & Bar Management System, Point of Sale (POS), Kitchen Display System (KDS), and Multi-Entity Operations Suite built with **Go**, **SQLite / Cloudflare D1**, **Vanilla Web Technologies (HTML5/CSS3/JS)**, **Rust**, and **.NET Android (C#)**.

---

## System Architecture

```
                         ┌──────────────────────────────────────────────┐
                         │         RMS-NATIVE (Main Host Station)       │
                         │  • Go Fiber HTTP + WebSocket Hub             │
                         │  • SQLite (optional AES-256-GCM at rest)     │
                         │  • Embedded WebView2 GUI & Hardware Drivers  │
                         └───────▲──────────────────────────────▲───────┘
                                 │                              │
             LAN / Peer Tunnel   │             WebSocket PubSub │
             / Cloudflare Tunnel │                              │
       ┌─────────────────────────┴────┐        ┌────────────────┴──────────────────┐
       │   RMS-Client (Remote Till)   │        │   Customer Facing Display (CFD)   │
       │  • WebView2 Desktop Client   │        │  • Secondary Monitor Kiosk Launch │
       │  • Local Printer/VFD Proxies │        │  • Real-Time Cart + QR / Transfer │
       └──────────────────────────────┘        └───────────────────────────────────┘
                                 │
                                 ▼
                 ┌──────────────────────────────┐
                 │  RMSWrapper (Android Tablet) │
                 │  • Waitstaff Table Ordering  │
                 │  • Auto-Discovery + Offline  │
                 └──────────────────────────────┘
```

### Core Components
| Layer | Stack & Location | Role |
|---|---|---|
| **Backend & API** | Go 1.25, Fiber, SQLite (`internal/`, `cmd/server/`, `cmd/native/`) | Offline-first POS, KDS routing, inventory, RBAC, X/Z-reports, and hardware bridges |
| **Frontend SPA** | Embedded Vanilla HTML5 / CSS3 / JS (`frontend/`) | POS (`#/pos`), Tables (`#/tables`), KDS (`#/kds`), CFD (`#/cfd`), Inventory, Staff, Analytics |
| **Remote Client** | Go + WebView2 (`cmd/client/`) | Remote bar/register terminal with LAN/tunnel auto-discovery and hardware proxying |
| **Mobile Wrapper** | C# / .NET Android (`RMSWrapper/`) | Handheld tablet app with multicast/tunnel discovery and local asset caching |
| **Peer Tunneling** | Rust (`uj-peer-tunneling/`) | Authenticated LAN/remote HTTP & control tunnel supervised by the host |
| **Biometrics** | Rust / CGO (`zk900-win-test-full/`, `internal/hardware/biometrics/`) | ZKTeco ZK9500 fingerprint enrollment and clock-in verification |
| **Cloud Sync & AI** | Cloudflare Worker (`cloudflare/`), Node.js (`whatsapp_agent/`) | D1 incremental sync and WhatsApp order/assistant bridge |

---

## Key Capabilities

- **Dual-Workspace Isolation:** Runs `RESTAURANT` and `BAR_GRILL` in a single unified database with scoped menus, pricing, inventory, bank transfer details, KDS queues, and financial reports.
- **POS & Split-Bill Checkout:** Fast category/search product grid, order parking, dine-in/takeout modes, cash/card/bank-transfer + QR settlement, and unequal/equal bill splitting.
- **Paperless KDS & Thermal Printing:** Deterministic routing between Kitchen and Bar/Grill displays, plus ESC/POS USB/LAN/Bluetooth/Windows Spooler receipt printing and cash drawer kick.
- **Customer Facing Display (CFD) & Pole Display:** Secondary HDMI monitor kiosk mirroring live carts with promotional carousel and 8-cell VFD serial pole display support (`internal/poledisplay`).
- **Workforce, Biometrics & Audits:** RBAC (`SUPERADMIN` through `WAITER`), ZKTeco fingerprint attendance with manager/superadmin override, Master Drawer pooling, and PIN-verified Z-Reports.

---

## Local Setup & Verification

### Prerequisites
- **Go 1.25+**
- **Rust toolchain** (optional, for `uj-peer-tunneling` / `zk900-win-test-full`)
- **Node.js 18+** (optional, for `whatsapp_agent` bridge)

### Configuration
Copy the template and replace placeholders before running locally (never commit `.env`):
```bash
cp .env.example .env
```

Key environment variables (see [`.env.example`](.env.example)):
- `APP_ENV`, `PORT`, `DB_PATH`, `DB_PASSPHRASE`
- `JWT_SECRET`, `HMAC_SECRET`, `RMS_LICENSE_SIGNING_KEY`
- `UJ_TUNNEL_SECRET`, `UJ_TUNNEL_TOKEN`, `UJ_TUNNEL_CONTROL_PORT`, `UJ_TUNNEL_HTTP_PORT`
- `SYNC_URL`, `SYNC_TOKEN` (optional Cloudflare D1 sync)

### Run Tests & Cross-Platform Builds
```bash
# Run tests on Linux/macOS
go test ./...

# Cross-compile Windows executables
GOOS=windows go build -o bin/RMS-NATIVE.exe ./cmd/native
GOOS=windows go build -o bin/RMS-Client.exe ./cmd/client
GOOS=windows go build -o bin/rms-server.exe ./cmd/server
```

---

## Documentation
- [`docs/improvement.md`](docs/improvement.md) — Hardening roadmap, security controls, and deployment notes
- [`docs/UJ_Kitchen_User_Guide.md`](docs/UJ_Kitchen_User_Guide.md) — Operations & staff training guide
- [`docs/PRINTERWORKS.md`](docs/PRINTERWORKS.md) — ESC/POS and Windows Spooler printing architecture

---

## License & Ownership
Copyright © 2026 **UJ Kitchen & Bar** · Developed by **Official MSC** (`Chuksbrownj`, `xmendevs`, `ahyammona`). All rights reserved.
