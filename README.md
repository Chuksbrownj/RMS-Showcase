# RMS Backend (Restaurant Management System)

A high-performance, offline-first Go backend for venue ePOS, kitchen display systems (KDS), and real-time order routing across Bar, Grill, and Restaurant entities.

---

## Key Features

- **Centralized Order Routing**: Accepts master orders and deterministically splits them into entity-specific sub-tickets (`BAR`, `GRILL`, `RESTAURANT`).
- **Rust CGO Security Bridge**: Delegates memory-safe JWT authentication, input sanitization (SQLi/XSS prevention), and transaction signing to a native Rust core (`librms_security`).
- **Real-Time WebSocket Hub (Pub/Sub)**: Concurrent, thread-safe pub/sub engine serving live updates to Customer Display Screens (CFD), Kitchen Display Systems (KDS), and Waitstaff Tablets.
- **Offline-First Synchronization**: Queues local order state and asynchronously syncs to the cloud DB with timestamp-based conflict resolution.
- **Hardware Integration & Inventory**: ESC/POS thermal printing formatting and automated inventory deduction with low-stock purchase request generation.

---

## Directory Structure

```text
RMS/
├── cmd/
│   └── server/          # Main application entrypoint & graceful shutdown handling
├── cgo/
│   ├── include/         # C-ABI headers for Rust bridge (rms_security.h)
│   └── lib/             # Compiled Rust binary libraries (.so / .dll / .dylib)
├── internal/
│   ├── config/          # Environment configuration
│   ├── inventory/       # Stock tracking & purchase request management
│   ├── middleware/      # Fiber HTTP middleware (CORS, Auth, RBAC, Recovery)
│   ├── models/          # Core domain models (Orders, SubTickets, Users, Roles)
│   ├── orders/          # Order service, billing calculation, & HTTP handlers
│   ├── printer/         # ESC/POS byte formatting & network/USB router
│   ├── security/        # CGO bridge interface & security service
│   ├── server/          # HTTP router setup & health check endpoints
│   ├── sync/            # Local & cloud synchronization background worker
│   └── websocket/       # Real-time WebSocket Hub, event routing & pumps
├── go.mod
└── go.sum
```

---

## API Endpoints

### HTTP (`/api/v1`)

| Method | Endpoint | Allowed Roles | Description |
|---|---|---|---|
| `GET` | `/health` | Public | Server health status |
| `POST` | `/api/v1/orders` | `ADMIN`, `MANAGER`, `WAITER` | Submit master order & route sub-tickets |
| `GET` | `/api/v1/orders` | `ADMIN`, `MANAGER` | List order history |
| `PATCH` | `/api/v1/orders/:orderID/subtickets/:subTicketID/status` | `ADMIN`, `MANAGER`, `CHEF_BARTENDER` | Update sub-ticket fulfillment status |

### WebSockets

- **Endpoint**: `/ws`
- **Events**:
  - `CFD_CART_UPDATE`: Target-filtered cart updates for customer displays.
  - `KDS_NEW_SUBTICKET`: Entity-filtered notifications sent directly to kitchen/bar terminals.
  - `ORDER_STATUS_CHANGED`: Real-time updates for waitstaff tablets and management dashboards.

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | Server listening port |
| `SHUTDOWN_TIMEOUT_SECONDS` | `10` | Timeout for draining in-flight requests on shutdown |
| `APP_ENV` | `development` | Application environment (`development`, `staging`, `production`) |
| `RUST_BRIDGE_ENABLED` | `false` | Enable live CGO integration with `librms_security.so` |

---

## Running the Server

```bash
# Build the binary
go build -o bin/rms-server ./cmd/server

# Run the server
./bin/rms-server
```
