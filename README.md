# UJ Kitchen & Bar — Restaurant Management System (RMS Suite)

> [!NOTE]
> **Public Showcase Repository:** This repository is a sanitized public showcase of the project. The complete production repository is **private** (maintained alongside contributors [@xmendevs](https://github.com/xmendevs) and [@ahyammona](https://github.com/ahyammona)), and the system is **already deployed and in active production use**.

A high-performance, offline-first Restaurant & Bar Management System, Point of Sale (POS), Kitchen Display System (KDS), and Multi-Entity Operations Suite built with **Go**, **Vanilla Web Technologies (HTML5/CSS3/JavaScript)**, and native Windows/Android desktop bridges.

> **Hardening roadmap and external dependencies:** see [`docs/improvement.md`](docs/improvement.md) for the canonical Batch A/B/C plan, code-signing and TLS/CA requirements, signed-UI key needs, live deployment prerequisites, and the remaining risk register. Do not lose this file: it is the project’s context anchor.

---

## 🌟 Executive Overview

**RMS Suite** is designed specifically for fast-paced hospitality environments (restaurants, bars, lounges, and grills). The system delivers zero-latency order entry, multi-register synchronization, hardware-grade reliability, and 100% offline continuity.

```
                              ┌──────────────────────────────────────────────┐
                              │           RMS-NATIVE.exe (Host Server)       │
                              │  • Go Fiber Backend     • SQLite Engine      │
                              │  • Native WebView2 GUI  • Hardware Drivers   │
                              │  • WebSocket Hub        • ZK9500 Biometrics  │
                              └───────▲──────────────────────────────▲───────┘
                                      │                              │
                     LAN / Cloudflare │             WebSocket PubSub │
                                      │                              │
          ┌───────────────────────────┴──────┐      ┌────────────────┴──────────────────┐
          │      RMS-Client.exe (Remote PC)   │      │   Customer Facing Display (CFD)   │
          │  • Cashier / Bar Registers       │      │  • Second Monitor HDMI Auto-Launch│
          │  • Native WebView2 Desktop Client │      │  • Smooth Item Auto-Scroll        │
          │  • Local Hardware Proxies        │      │  • Dynamic Bank QR & Transfers    │
          └──────────────────────────────────┘      └───────────────────────────────────┘
                                      │
                                      ▼
                      ┌──────────────────────────────┐
                      │  RMS-POS-Android.apk (Tabs)  │
                      │  • Waitstaff Mobile Ordering │
                      │  • Table-Side Bill Settlement│
                      └──────────────────────────────┘
```

---

## 🏛️ System Architecture

### 1. Host Application (`RMS-NATIVE.exe`)
The central brain of the venue. Runs on the main server/register PC:
- **Embedded Go Backend:** Powered by Fiber HTTP framework and SQLite database (`rms_local.db`).
- **Zero-Console Native GUI:** Launches seamlessly via native Windows WebView2 without showing terminal command windows (`-ldflags="-H windowsgui -s -w"`).
- **ZK9500 Biometrics Engine:** Direct CGO integration with ZKTeco optical fingerprint scanner drivers for biometric clock-in/out and staff enrollment.
- **Hardware Print Server:** Direct ESC/POS byte generation, Windows spooler integration, USB/LAN thermal receipt printer routing, and cash drawer kick trigger.
- **WebSocket Pub/Sub Engine:** Thread-safe real-time hub connecting all client terminals, tablets, KDS screens, and customer displays.
- **WhatsApp AI Sidecar:** Automated end-of-day revenue summaries and managerial alerts sent via headless WhatsApp desktop daemon.

### 2. Remote Register Client (`RMS-Client.exe`)
The dedicated cashier client for additional order counters and bar stations:
- **Zero-Configuration Connectivity:** Connects to the Main Host via Local Area Network (LAN IP) or encrypted Cloudflare / Peer Tunnel link.
- **Hardware Proxying:** Proxies connected thermal printers, ESC/POS kitchen printers, cash drawers, and 8-cell VFD pole displays back to the host.
- **Digital CFD Support:** Supports secondary monitor output and customer bill mirroring.

### 3. Mobile Waitstaff App (`RMS-POS-Android.apk`)
- Native Android handheld app for waiters taking orders directly at customer tables.
- Real-time synchronization with kitchen displays and main register cash drawer.

---

## 🏢 Dual-Workspace Architecture

RMS operates two completely isolated, workspace-scoped business entities within a single unified database:

| Entity | Primary Focus | Catalog & Routing | Bank Details & Branding |
|---|---|---|---|
| **RESTAURANT** | Dining Room, Kitchen, Food & Buffet | Kitchen Display System (`KDS_RESTAURANT`) | Workspace-specific Bank Accounts, Logo & Header |
| **BAR & GRILL** | Bar, Lounge, Cocktails & BBQ Grill | Bar/Grill Display System (`KDS_GRILL`, `KDS_BAR`) | Independent Bank Accounts, Logo & Header |

### Workspace Scoping Guarantees:
- **Independent Menus & Pricing:** Items, categories, and inventory can be shared or segregated per workspace.
- **Isolated Bank Accounts & Scan-to-Pay:** Customers at the restaurant see restaurant account details; bar patrons see dedicated bar bank accounts.
- **Independent Tax & Receipt Policies:** Separate tax inclusion rules, currency formats, and receipt headers/footers.

---

## 🚀 Key Modules & Capabilities

### 1. Point of Sale (POS) & Fast Register (`#/pos`)
- **Visual Product Grid:** Category pill filters, search-as-you-type, high-visibility product cards with real-time stock count badges.
- **Interactive Cart:** Instant line-item quantity toggles, custom item kitchen notes (e.g. *"Extra pepper"*, *"No ice"*), and per-order discount calculations.
- **Order Modes:** Dine-In (table assignment) and Takeout / Walk-In modes.
- **Order Parking:** Park/Hold open carts to serve next customer in line; resume with 1-click.
- **Flexible Checkout Drawer:**
  - **Cash:** Numerical keypad with auto-calculated change returned and cash drawer kick.
  - **Card / POS Terminal:** Electronic settlement with reference tracking.
  - **Bank Transfer & Instant QR:** Live dynamic bank account selector with 1-click copy and auto-generated Scan-to-Pay QR code.
  - **Split Bill Engine:** Custom bill splitting into unequal or equal shares, individual sub-receipt printing, and mixed payment methods.

### 2. Tables & Visual Floor Plan (`#/tables`)
- Interactive restaurant floor plan displaying real-time occupancy status (Available, Occupied, Billing, Reserved).
- Seating occupancy timers alerting staff to long-waiting tables.
- Table merging, transferring orders between tables, and direct floor-plan bill settlement.

### 3. Kitchen Display System (KDS) (`#/kds`)
- Eliminates paper kitchen tickets with paperless, real-time ticket display.
- **Smart Order Splitting:** Master orders are deterministically split into sub-tickets based on item category:
  - Food items route to **Kitchen KDS**.
  - Drinks and barbecue route to **Bar & Grill KDS**.
- Color-coded order age indicators (Green `<10m`, Amber `10-20m`, Red `>20m`).
- Interactive bump workflow: `Pending` → `Preparing` → `Ready` → `Fulfilled`.

### 4. Customer Facing Display (CFD) (`#/cfd`)
- Dedicated dual-screen customer display designed for secondary HDMI/VGA monitors.
- **Promotional Carousel:** High-resolution image slider showcasing food, drinks, and special promotions during idle states.
- **Real-Time Item Mirroring:** Synchronizes instantly with staff cart updates via WebSocket and BroadcastChannel.
- **Auto-Scroll Engine:** Smoothly pans down and rewinds when long orders overflow the screen, ensuring customers see all ordered items.
- **Payment Success Celebration:** Animated confirmation badge with auto-reset countdown bar.

### 5. Staff Management & Biometrics (`#/staff`)
- Role-Based Access Control (RBAC): `SUPERADMIN`, `ADMIN`, `MANAGER`, `CASHIER`, `WAITER`, `CHEF_BARTENDER`.
- **ZK9500 Biometric Attendance:** Optical fingerprint scanning for clock-in and clock-out.
- **SuperAdmin Override:** Instant 1-click attendance override for staff with unreadable fingerprints or forgotten clock-ins (SuperAdmin profile excluded from override list).
- Shift scheduling, hours-worked tracking, and attendance audit logs.

### 6. Cash Drawer Audit & Financial Reporting
- **Master Drawer Architecture:** Pooled workspace cash handling for unified accountability.
- **X-Report (Mid-Shift Audit):** Generates mid-shift financial readouts without closing the cash drawer.
- **Z-Report (End-of-Day Closing):** Enforced end-of-shift reconciliation requiring cash count entry and Manager PIN verification before shift finalization.

### 7. Inventory & Recipe Deduction (`#/inventory`)
- Real-time stock tracking for finished goods and raw kitchen ingredients.
- Automated stock decrementing upon order completion.
- Threshold-based low stock warnings and automated purchase request generation.

---

## 🛠️ Hardware Integration

| Hardware | Interface | Supported Models |
|---|---|---|
| **Receipt Printers** | USB / LAN / COM | Xprinter XP-80, XP-58, Epson TM-T20/T88, standard ESC/POS |
| **Kitchen Printers** | Ethernet (TCP/IP 9100) | Xprinter Network Series, Bixolon, Star Micronics |
| **Biometric Scanners**| USB (CGO / Rust ABI) | ZKTeco ZK9500, ZK4500, Live20R |
| **Cash Drawers** | RJ11 / RJ12 via Printer | Standard 24V pulse drawer kick (`ESC p 0 25 250`) |
| **Pole Displays** | COM / Virtual USB | 8-Cell VFD Customer Pole Displays (`ESC Q A`) |
| **Customer Monitors**| HDMI / VGA / DisplayPort | Any secondary monitor running Chrome or Edge Kiosk |

---

## 💻 Building & Packaging

### Prerequisites
- **Go 1.22+** with CGO enabled (MinGW-w64 on Windows).
- **Rust toolchain** (for `zk9500` biometrics bridge compilation).
- **PowerShell 5.1+** for packaging scripts.

### Build Executables
```powershell
# Build Main Station (RMS-NATIVE.exe)
go build -ldflags="-H windowsgui -s -w" -o bin/RMS-NATIVE.exe ./cmd/native

# Build Remote Client (RMS-Client.exe)
go build -ldflags="-H windowsgui -s -w" -o bin/RMS-Client.exe ./cmd/client
```

### Full Release Packaging
To build both native binaries, bundle the Android APK, apply hidden `.env` configurations, and package the Desktop distribution ZIP:
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\package_release.ps1
```
Output files created:
- `release/RMS-POS-v1.0/`
- `C:\Users\Administrator\Desktop\RMS-POS-Windows-v1.0.zip`

---

## ⚙️ Configuration (`.env`)

RMS uses a hidden `.env` file located in the application directory on the Main Station:

```ini
APP_ENV=production
PORT=8080
DB_PATH=./rms_local.db
JWT_SECRET=your-secure-jwt-secret
HMAC_SECRET=your-secure-hmac-secret

# Peer Tunneling & Remote Access
UJ_TUNNEL_SECRET=your-tunnel-secret
UJ_TUNNEL_TOKEN=your-tunnel-token
UJ_TUNNEL_CONTROL_PORT=7000
UJ_TUNNEL_HTTP_PORT=8083

# Hardware Printers
RMS_PRINTER_RESTAURANT_NAME="Xprinter XP-80"
RMS_PRINTER_BAR_NAME="Xprinter XP-80"
```

---

## 📄 License & Ownership
Copyright © 2026 **UJ Kitchen & Bar**. Developed by **Official MSC**. All rights reserved.
