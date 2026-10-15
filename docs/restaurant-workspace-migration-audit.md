# Restaurant Workspace Migration — Phase 1 Audit

---

## 1. Executive Summary

The RMS (Restaurant Management System) is a monolithic application combining **Restaurant**, **Bar**, and **Grill** operations into one flat data model. The goal is to refactor this into **two independent business workspaces** (Restaurant, Bar & Grill) with a **shared Kitchen** for Exclusive items.

**Key Finding:** There is currently **zero workspace concept** anywhere in the system — not in the database schema, Go models, API routes, JWT claims, WebSocket events, or frontend stores. Everything operates on a single global dataset.

The current `EntityID` concept (BAR, GRILL, RESTAURANT) serves as a **fulfillment station** for sub-ticket routing, NOT as a workspace boundary. Orders freely mix items from all entities within a single order.

This audit covers all 11 critical workflows traced end-to-end, identifies every place the system assumes "Restaurant + Bar + Grill = one operation," and proposes a migration strategy.

---

## 2. Current Architecture

### 2.1 Tech Stack

| Layer | Technology | Notes |
|-------|-----------|-------|
| Backend | Go 1.x + Fiber v2 | Single binary, pure-Go SQLite |
| Database | SQLite via `modernc.org/sqlite` | WAL mode, AES-256-GCM encryption at rest |
| Frontend | Vanilla JS (ES modules) | Hash-based SPA router, no framework |
| Real-time | WebSocket (gofiber/contrib) | Hub + Client pattern, typed events |
| Auth | JWT (HS256) via `golang-jwt/jwt/v5` | 12-hour expiry, PIN-based login |
| Biometrics | External Rust engine | FFI bridge via `rust_biometrics_mock` |
| Deployment | Single binary + static files | Cloudflare Tunnel for remote access |

### 2.2 Project Structure

```
cmd/server/main.go                  — Entry point, dependency wiring
internal/
  config/                           — Environment config (DB path, port, sync, JWT)
  auth/jwt.go                       — JWT secret retrieval
  security/                         — Payload sanitization (XSS/injection)
  middleware/
    middleware.go                    — CORS, logger, recovery, request ID
    auth.go                         — JWT validation, role extraction
    rbac.go                         — RequireRole() handler
  models/
    order.go                        — MasterOrder, OrderItem, SubTicket, InventoryRecord, StaffEmployee
    transaction.go                  — Transaction, TransactionItem, RefundRequest
    user.go                         — User, Role, Permissions
  database/
    db.go                           — DB interface (all query methods)
    db_sqlite.go                    — SQLite implementation, schema, seed data
    db_encrypt.go                   — AES-256-GCM encryption
  server/
    router.go                       — All HTTP route registration
    auth.go                         — Login, fingerprint scan, public roster
    inventory.go                    — Inventory CRUD handler
    staff_handler.go                — Staff CRUD handler
    settings.go                     — Settings get/update handler
    printer.go                      — Receipt/kitchen printing
    xprinter.go                     — Xprinter CLI integration
  orders/
    catalog.go                      — In-memory price catalog (fallback)
    db_catalog.go                   — DB-backed price catalog (primary)
    service.go                      — Order creation, item resolution, sub-ticket splitting
    handler.go                      — HTTP handlers: Create, Append, List, Cancel, Print, Status
  transactions/handler.go           — Transaction CRUD, batch payments, refunds
  websocket/
    events.go                       — WebSocket hub, event dispatch, client message handling
  printer/                          — Receipt formatting, printer routing
  hardware/biometrics/              — Fingerprint engine
  sync/                             — D1 cloud sync worker
  diagnostic/                       — System health checks
  inventory/                        — (unused/legacy)
frontend/
  index.html                        — Single page shell (sidebar, header, screens, toasts)
  css/                              — Stylesheets
  js/
    main.js                         — App bootstrap, global UI, sidebar, printer status
    auth.js                         — JWT storage, role guards, login
    router.js                       — Hash-based SPA router with RBAC
    api.js                          — HTTP client for all API calls
    ws.js                           — WebSocket client
    posStore.js                     — POS cart, open tabs, held orders, table drafts
    inventoryStore.js               — Inventory items cache + CRUD
    transactionStore.js             — Transactions cache + filtering
    kdsStore.js                     — Kitchen display state
    staffStore.js                   — Employees, roles, permissions, roster, clock-in
    dashboardStore.js               — Dashboard aggregations
    settingsStore.js                — Business settings
    tableStore.js                   — Table layout and state
    formatCurrency.js               — Currency formatting
    escpos.js                       — ESC/POS Web Serial printer
    receiptPrinter.js               — Receipt printing logic
    errorBoundary.js                — Global error handling
    themeStore.js                   — Dark/light mode
    biometricStore.js               — Biometric device state
    constants.js                    — Shared constants
    screens/
      login.js                      — Login screen
      pos.js                        — POS screen (cart, menu, payment)
      kds.js                        — Kitchen Display System
      dashboard.js                  — Analytics dashboard
      inventory.js                  — Inventory management
      staff.js                      — Staff management
      tables.js                     — Table layout/map
      settings.js                   — System settings
      transactions.js               — Transaction ledger
      cfd.js                        — Customer-facing display
    components/
      refundManager.js              — Refund workflow
    utils/
      categoryHelper.js             — Item category resolution
      auditLogStore.js              — Audit logging
      dashboardMetrics.js           — Revenue/expense calculations
      helpers.js                    — General utilities
      themeTokens.js                — Role-based color tokens
```

---

## 3. Current Database / Data Model

### 3.1 Schema (SQLite Tables)

```sql
-- Staff members
CREATE TABLE staff (
    id                     TEXT PRIMARY KEY,
    name                   TEXT NOT NULL,
    role                   TEXT NOT NULL DEFAULT 'WAITER',
    pin_hash               TEXT NOT NULL,
    pin_plain              TEXT DEFAULT '',
    email                  TEXT DEFAULT '',
    phone                  TEXT DEFAULT '',
    pay_type               TEXT DEFAULT 'hourly',
    hourly_wage            REAL DEFAULT 0,
    start_date             TEXT DEFAULT '',
    date_of_birth          TEXT DEFAULT '',
    address                TEXT DEFAULT '',
    emergency_contact_name TEXT DEFAULT '',
    emergency_contact_phone TEXT DEFAULT '',
    avatar                 TEXT DEFAULT '',
    status                 TEXT DEFAULT 'active',
    fingerprint_id         INTEGER DEFAULT 0,
    created_at             DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Inventory items (products + raw ingredients)
CREATE TABLE inventory (
    item_id             TEXT PRIMARY KEY,
    entity_id           TEXT NOT NULL DEFAULT 'RESTAURANT',  -- BAR | GRILL | RESTAURANT
    name                TEXT NOT NULL,
    quantity            REAL DEFAULT 0 CHECK (quantity >= 0),
    unit                TEXT DEFAULT '',
    low_stock_threshold REAL DEFAULT 0,
    sku                 TEXT DEFAULT '',
    cost_price_cents    INTEGER DEFAULT 0,
    selling_price_cents INTEGER DEFAULT 0,
    image               TEXT DEFAULT '',
    is_raw_ingredient   INTEGER DEFAULT 0,
    recipe_json         TEXT DEFAULT ''
);

-- Orders
CREATE TABLE orders (
    order_id         TEXT PRIMARY KEY,
    source           TEXT DEFAULT 'ON_SITE_POS',
    table_id         TEXT DEFAULT '',
    subtotal         REAL DEFAULT 0,
    tax              REAL DEFAULT 0,
    total            REAL DEFAULT 0,
    status           TEXT DEFAULT 'PENDING',
    items_json       TEXT DEFAULT '[]',      -- JSON array of OrderItem
    sub_tickets_json TEXT DEFAULT '[]',       -- JSON array of SubTicket
    server_notes     TEXT DEFAULT '',
    created_at       DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Transactions (payments)
CREATE TABLE transactions (
    id              TEXT PRIMARY KEY,
    order_id        TEXT NOT NULL,
    payer_label     TEXT DEFAULT '',
    payer_index     INTEGER DEFAULT 0,
    timestamp       INTEGER NOT NULL,
    items_json      TEXT NOT NULL,
    subtotal        REAL NOT NULL,
    tax             REAL NOT NULL,
    total           REAL NOT NULL,
    amount_paid     REAL NOT NULL DEFAULT 0.0,
    calculated_tip  REAL NOT NULL DEFAULT 0.0,
    payment_method  TEXT NOT NULL,
    order_type      TEXT NOT NULL,
    table_name      TEXT NOT NULL,
    receipt_printed INTEGER NOT NULL DEFAULT 0,
    waiter          TEXT NOT NULL,
    server_staff_id TEXT NOT NULL,
    server_role     TEXT NOT NULL,
    status          TEXT DEFAULT '',
    refunded_amount REAL DEFAULT 0.0,
    refund_logs     TEXT DEFAULT ''
);

-- Settings (key-value)
CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
);

-- Shift roster
CREATE TABLE roster (
    id          TEXT PRIMARY KEY,
    staff_id    TEXT NOT NULL,
    shift_date  TEXT NOT NULL,
    shift_start TEXT NOT NULL,
    shift_end   TEXT NOT NULL,
    role        TEXT DEFAULT '',
    status      TEXT DEFAULT 'scheduled'
);

-- D1 cloud sync queue
CREATE TABLE sync_queue (
    id          TEXT PRIMARY KEY,
    table_name  TEXT NOT NULL,
    operation   TEXT NOT NULL CHECK (operation IN ('INSERT','UPDATE','DELETE')),
    payload     TEXT NOT NULL,
    synced      INTEGER NOT NULL DEFAULT 0,
    retry_count INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);
```

### 3.2 Key Relationships

```
orders ────── items_json (embedded JSON array of OrderItem)
orders ────── sub_tickets_json (embedded JSON array of SubTicket)
OrderItem ──── entity_id (BAR | GRILL | RESTAURANT) — fulfillment station
SubTicket ──── entity_id (BAR | GRILL | RESTAURANT) — which station handles it
SubTicket ──── parent_order_id → orders.order_id
transactions ── order_id → orders.order_id
inventory ──── entity_id (BAR | GRILL | RESTAURANT) — item category/station
staff ─────── role (ADMIN | MANAGER | WAITER | CHEF_BARTENDER)
roster ────── staff_id → staff.id
settings ──── key-value pairs (rms_pos_data, rms_tables_data, business_name, etc.)
```

### 3.3 Go Models (Key Types)

```go
// EntityID — currently serves as fulfillment station AND product category
type EntityID string
const (
    EntityBar        EntityID = "BAR"
    EntityGrill      EntityID = "GRILL"
    EntityRestaurant EntityID = "RESTAURANT"
)

// OrderItem — has EntityID for fulfillment routing
type OrderItem struct {
    ItemID    string   `json:"item_id"`
    EntityID  EntityID `json:"entity_id"`
    Name      string   `json:"name"`
    UnitPrice float64  `json:"unit_price"`
    Quantity  int      `json:"quantity"`
    Notes     string   `json:"notes,omitempty"`
}

// SubTicket — split from order by EntityID
type SubTicket struct {
    SubTicketID   string          `json:"sub_ticket_id"`
    ParentOrderID string          `json:"parent_order_id"`
    EntityID      EntityID        `json:"entity_id"`
    Items         []OrderItem     `json:"items"`
    Status        SubTicketStatus `json:"status"`
    CreatedAt     time.Time       `json:"created_at"`
}

// MasterOrder — no workspace field
type MasterOrder struct {
    OrderID    string      `json:"order_id"`
    Source     OrderSource `json:"source"`
    TableID    string      `json:"table_id,omitempty"`
    Items      []OrderItem `json:"items"`
    SubTickets []SubTicket `json:"sub_tickets"`
    Subtotal   float64     `json:"subtotal"`
    Tax        float64     `json:"tax"`
    Total      float64     `json:"total"`
    Status     OrderStatus `json:"status"`
    ServerNotes string     `json:"server_notes,omitempty"`
    CreatedAt  time.Time   `json:"created_at"`
}
```

### 3.4 Seed Data Analysis

**Staff (8 members):**
- 1 SUPERADMIN (emp_004, PIN 0000)
- 1 MANAGER (emp_003, PIN 9999)
- 2 CHEF_BARTENDER (emp_002 PIN 5678, emp_007 PIN 4567)
- 4 WAITER (emp_001 PIN 1234, emp_9775600 PIN 6381, emp_6786900 PIN 2847, emp_5855200 PIN 5192, emp_3226300 PIN 1235, emp_005 PIN 2345, emp_006 PIN 3456, emp_008 PIN 6789 — inactive)

**Inventory (16 items):**
| Item ID | Name | entity_id | Type |
|---------|------|-----------|------|
| raw_patty_01 | Prime Beef Patty (180g) | GRILL | Raw ingredient |
| raw_bun_01 | Artisan Brioche Buns | GRILL | Raw ingredient |
| raw_gin_01 | Artisanal Dry Gin | BAR | Raw ingredient |
| raw_tonic_01 | Premium Tonic Water | BAR | Raw ingredient |
| item_burger_01 | Signature Midnight Burger | GRILL | Menu item |
| item_gintonic_01 | Midnight G&T Cocktail | BAR | Menu item |
| beer_pint_01 | Craft IPA (Pint) | BAR | Menu item |
| cocktail_01 | Midnight Negroni | BAR | Menu item |
| soft_drink_01 | San Pellegrino Sparkling | BAR | Menu item |
| wine_01 | Reserve Pinot Noir | BAR | Menu item |
| burger_classic | Truffle Angus Burger | GRILL | Menu item |
| grilled_ribs | Smoked Bourbon Ribs | GRILL | Menu item |
| grill_salad | Charred Caesar Salad | GRILL | Menu item |
| steak_250g | Dry-Aged Tomahawk (250g) | RESTAURANT | Menu item |
| pasta_bolognese | Wild Mushroom Tagliatelle | RESTAURANT | Menu item |
| dessert_01 | Dark Chocolate Fondant | RESTAURANT | Menu item |

**Settings (seeded):**
- `business_name`: "Midnight Kitchen & Lounge"
- `currency_code`: "USD"
- `currency_symbol`: "$"
- `tax_rate`: "8.5"
- `rms_tables_data`: JSON blob with zones (Main Dining, Bar, Patio) and 10 tables
- `rms_pos_data`: JSON blob with order number, table, open tabs

---

## 4. Current RBAC Model

### 4.1 Roles (Backend)

```go
type Role string
const (
    RoleAdmin         Role = "ADMIN"
    RoleManager       Role = "MANAGER"
    RoleWaiter        Role = "WAITER"
    RoleChefBartender Role = "CHEF_BARTENDER"
)
```

### 4.2 Role Permissions (Backend)

```go
var RolePermissions = map[Role]Permissions{
    RoleAdmin: {
        CanManageSystem: true, CanManageRBAC: true,
        CanViewAllOrders: true, CanOverridePrice: true,
        CanManageInventory: true, CanViewReports: true,
        CanEntryOrders: true,
        EntityAccess: []EntityID{EntityBar, EntityGrill, EntityRestaurant},
    },
    RoleManager: {
        CanViewAllOrders: true, CanOverridePrice: true,
        CanManageInventory: true, CanViewReports: true,
        CanEntryOrders: true,
        EntityAccess: []EntityID{EntityBar, EntityGrill, EntityRestaurant},
    },
    RoleWaiter: {
        CanEntryOrders: true, CanViewOwnTables: true,
        EntityAccess: []EntityID{EntityBar, EntityGrill, EntityRestaurant},
    },
    RoleChefBartender: {
        CanFulfillOrders: true,
    },
}
```

### 4.3 Frontend Roles

```js
const Roles = {
    SUPERADMIN:     'SUPERADMIN',
    MANAGER:        'MANAGER',
    WAITER:         'WAITER',
    CHEF_BARTENDER: 'CHEF_BARTENDER',
};
```

### 4.4 Frontend Permission Map (staffStore)

```js
const SEED_PERMISSIONS = {
    SUPERADMIN: { /* all true */ },
    MANAGER:    { 'View Dashboard': true, 'Manage Staff': true, 'Manage Inventory': true, 'View Reports': true, 'Enter Orders': true, 'Override Prices': true },
    WAITER:     { 'Enter Orders': true, 'View Own Tables': true },
    CHEF_BARTENDER: { 'Fulfill Orders': true },
};
```

### 4.5 Auth Flow

1. Frontend POSTs `{username, pin}` to `/api/v1/auth/login`
2. Backend calls `db.AuthenticateByPin(username, pin)` → returns `"userID:ROLE"` or JWT
3. Backend checks shift schedule (skip for SUPERADMIN)
4. Backend generates JWT with `{sub, name, role, exp}`
5. Frontend stores JWT, decodes role, applies permission checks
6. `middleware.Auth()` extracts role from JWT → sets `c.Locals("user_role")`
7. `middleware.RequireRole()` checks if role is in allowed list

### 4.6 What's Missing for Workspace Isolation

- No `workspace_id` in JWT claims
- No workspace context extraction middleware
- No workspace-scoped role checking
- `EntityAccess` in Permissions is per-entity (BAR/GRILL/RESTAURANT), not per-workspace
- Frontend has no concept of which workspace the user is operating in
- No workspace assignment on staff records

---

## 5. Current Order Lifecycle (End-to-End Trace)

### 5.1 Workflow 1: Login → Authenticated User → Role → Permissions → UI

```
1. User opens app → hash = "login" → mountLogin()
2. User enters PIN → auth.js login() → POST /api/v1/auth/login
3. Backend: AuthenticateByPin → role check → shift validation → JWT generated
4. Frontend: setToken(token) → decode JWT → getRole() → staffStore.hasPermission()
5. Router: navigate(defaultScreenForRole(role)) → mounts appropriate screen
6. Sidebar: updateSidebarPermissions() → shows/hides nav links based on permissions
```

### 5.2 Workflow 2: POS → Product Selection → Order Creation → Database

```
1. POS screen mounts → reads inventoryStore.getAll() → renders ALL items
2. User taps item → posStore.addToCart(item) → stock check against inventoryStore
3. User hits "Send Order" → POST /api/v1/orders with {source, table_id, items[]}
4. Backend: orderService.CreateOrder(req) → resolveItems() → getUnitPrice()
5. orderService.splitIntoSubTickets() → groups items by EntityID → creates SubTickets
6. handler.reserveOrderStock() → db.DeductInventoryBatch() → atomic stock deduction
7. db.PersistOrder() → INSERT into orders table (items_json, sub_tickets_json as JSON)
8. hub.BroadcastKDSNewSubticket() → sends SubTicket to KDS clients by EntityID
9. printer.PrintSubTicket() → kitchen receipt print
```

**Key observation:** The POS renders ALL inventory items regardless. There is no workspace filtering. An order can freely mix RESTAURANT, BAR, and GRILL items in a single order.

### 5.3 Workflow 3: Send Order → KDS Routing

```
1. orderHandler.CreateOrder() calls hub.BroadcastKDSNewSubticket(entityID, subTicket)
2. WebSocket hub: BroadcastKDSNewSubticket filters clients by:
   - c.Type == ClientKDS || c.Type == ClientDashboard
   - c.EntityID == entityID || c.EntityID == "" (all entities)
3. Frontend kdsStore.ingestSubTicket(st) → adds to pending queue
4. KDS screen renders ticket with station badge (BAR/GRILL/KITCHEN)
5. Station filter: user can filter by ALL/KITCHEN/BAR/GRILL
```

**Key observation:** KDS routes by EntityID (fulfillment station), not by workspace. There is no concept of "this ticket came from Restaurant vs Bar & Grill."

### 5.4 Workflow 4: Order Completion → Settlement/Payment → Transaction

```
1. POS: user selects payment method → calculate total
2. POST /api/v1/transactions with transaction object(s)
3. Backend: txHandler.CreateTransaction() → db.RecordTransaction()
4. Transaction includes: order_id, items, total, payment_method, waiter, server_staff_id
5. Frontend: posStore.completeSettlement() → clears open tab
6. Dashboard: transactionStore aggregates for KPIs
```

**Key observation:** Transaction has no workspace field. All transactions are in one global pool.

### 5.5 Workflow 5: Inventory Deduction Caused by Sale

```
1. orderHandler.reserveOrderStock(items) → db.DeductInventoryBatch(deductions)
2. SQLite transaction: UPDATE inventory SET quantity = quantity - ? WHERE quantity >= ?
3. If any item fails → whole batch rolled back → 409 Conflict to frontend
4. On success: hub.BroadcastInventoryUpdated() → other terminals refresh stock
5. posStore/front-end: inventoryStore.depleteOrder() for local cache sync
```

### 5.6 Workflow 6: Dashboard Metrics

```
1. dashboard.js subscribes to transactionStore, inventoryStore, staffStore
2. getFilteredTransactions() → date filter (today/week/month/custom)
3. calculateCategoryMetrics() → category filter (BAR/GRILL/RESTAURANT)
4. KPIs: Revenue, Orders, Avg Order, Low Stock
5. Charts: Sales by Category (doughnut), Hourly Traffic (bar), Revenue vs Expenses (line)
6. Reports: Inventory Telemetry, Labor Efficiency, Menu Profitability, Action Plan
```

**Key observation:** Dashboard shows global metrics. Category filter exists (BAR/GRILL/RESTAURANT) but there is no workspace filter. No way to see "Restaurant only" or "Bar & Grill only" performance.

### 5.7 Workflow 7: Staff Creation and Permissions

```
1. Staff screen → staffStore.getEmployees() → renders employee list
2. Create: staffStore.addEmployee() → POST /api/v1/staff → db.CreateStaff()
3. Permissions: staffStore.hasPermission(role, permissionKey) → checks rolePermissions map
4. Frontend SIDEBAR_ROUTE_PERMS maps routes to permission keys
5. Settings: roles + rolePermissions stored in settings["rms_roles_data"]
```

### 5.8 Workflow 8: Table Creation/Assignment

```
1. Tables stored in settings["rms_tables_data"] as JSON blob
2. tableStore loads from settings → renders visual floor map
3. Zones: Main Dining, Bar, Patio (hardcoded in seed)
4. Tables have: id, tableNumber, zoneId, seats, shape, status, waiter, guestCount
5. Table click → opens POS with that table context
```

**Key observation:** Tables have no workspace assignment. Zones (Main Dining, Bar, Patio) are organizational but not workspace-bound.

### 5.9 Workflow 9: Settings Resolution

```
1. settingsStore.syncFromBackend() → GET /api/v1/settings → key-value map
2. Keys: business_name, currency_code, tax_rate, rms_pos_data, rms_tables_data, etc.
3. POS state (openTabs, drafts, order number) stored in settings["rms_pos_data"]
4. Roster data stored in settings["rms_roster_data"]
5. Roles/permissions stored in settings["rms_roles_data"]
```

**Key observation:** Settings are global. There is no per-workspace settings partition.

### 5.10 Workflow 10: CFD/Order Display

```
1. CFD screen mounts → subscribes to BroadcastChannel "rms_cfd_sync"
2. POS broadcasts cart updates via BroadcastChannel
3. CFD displays live cart for the selected table
4. Payment success → CFD clears/celebrates
```

### 5.11 Workflow 11: Kitchen/Exclusive Item Handling

```
Current state: No "Exclusive" concept exists.
- Items are classified as BAR, GRILL, or RESTAURANT via entity_id
- SubTickets are created per entity_id
- There is no Kitchen entity — KITCHEN is only used as a station filter label in KDS UI
- The KDS station filter shows: ALL, Kitchen, Bar, Grill
- "Kitchen" in KDS UI is resolved by categoryHelper.js resolveItemCategory()
```

---

## 6. Current KDS Lifecycle

```
1. Order created → splitIntoSubTickets() groups items by EntityID
2. Each SubTicket is broadcast via WebSocket to KDS clients
3. KDS screen renders Kanban: Pending → Preparing → Ready
4. Station filter: ALL | KITCHEN | BAR | GRILL
5. Kitchen staff: Start Preparing → Mark Ready → Clear/Served
6. Status updates: PATCH /api/v1/orders/:id/subtickets/:id/status
7. Rejection: Kitchen can reject → sends CFD_KITCHEN_REJECT via WebSocket → POS notified
```

**Key observations:**
- KDS has no concept of which workspace (Restaurant vs Bar & Grill) originated the order
- Station filter is by entity_id, not workspace
- Kitchen staff sees ALL sub-tickets regardless of origin
- Rejection notifies POS globally, not workspace-scoped

---

## 7. Current Transaction / Settlement Lifecycle

```
1. POS calculates total (subtotal + tax)
2. Split payment supported: multiple Transaction objects per order
3. Transaction records: order_id, items, total, payment_method, waiter, server_staff_id
4. Refund: POST /api/v1/transactions/:id/refund → partial refund supported
5. Dashboard aggregates: revenue, order count, avg order value
6. Transaction ledger: date filtering, category filtering
```

**Key observations:**
- No workspace_id on transactions
- No way to see per-workspace revenue
- Settlement ownership is implicit (whoever created the order)
- Refunds are global, not workspace-scoped

---

## 8. Current Inventory Lifecycle

```
1. Inventory items: product items + raw ingredients
2. entity_id classifies items (BAR, GRILL, RESTAURANT)
3. Composite items: recipe_json links to raw ingredients
4. Stock deduction: atomic batch deduction on order creation
5. Low stock alerts: items below low_stock_threshold
6. Inventory screen: CRUD operations, restocking
7. Dashboard: inventory telemetry (critical items, out of stock)
```

**Key observations:**
- No workspace_id on inventory items
- entity_id (BAR/GRILL/RESTAURANT) is the only classification
- No "Exclusive" product group concept
- Raw ingredients are entity-specific (e.g., raw_patty_01 is GRILL)

---

## 9. Current Frontend Architecture

### 9.1 State Management

Each module has its own store class with:
- Local state (localStorage persistence)
- Backend sync (REST API)
- WebSocket real-time updates
- Subscriber pattern (subscribe/notify)

| Store | Data | Syncs Via |
|-------|------|-----------|
| posStore | Cart, open tabs, held orders, order number | Settings API + localStorage |
| inventoryStore | All items | Inventory API + WebSocket INVENTORY_UPDATED |
| transactionStore | All transactions | Transactions API + WebSocket TRANSACTION_RECORDED |
| kdsStore | Pending/preparing/ready/fulfilled tickets | Orders API + WebSocket KDS_NEW_SUBTICKET |
| staffStore | Employees, roles, permissions, roster | Staff API + Settings API + WebSocket |
| dashboardStore | Aggregated metrics | Calculated from other stores |
| settingsStore | Business config | Settings API + WebSocket SETTINGS_UPDATED |
| tableStore | Table layout | Settings API |

### 9.2 API Client

All API calls go through `api.js`:
- `buildHeaders()` adds `Authorization: Bearer <token>`
- `request()` handles errors and 401 interception
- No workspace header or query parameter is sent

### 9.3 Routing

Hash-based SPA router:
- `#/login`, `#/pos`, `#/kds`, `#/dashboard`, `#/inventory`, `#/staff`, `#/tables`, `#/settings`, `#/transactions`, `#/cfd`
- RBAC gate: `staffStore.hasPermission(role, requiredPerm)`
- No workspace-based routing

---

## 10. Current Backend Architecture

### 10.1 Route Registration

```
/health                        — GET  (public)
/                              — Static frontend
/ws                            — WebSocket upgrade

/api/v1/auth/login             — POST (public)
/api/v1/auth/mock-scan         — POST (public)
/api/v1/auth/staff-roster      — GET  (public)

/api/v1/orders                 — POST (ADMIN, MANAGER, WAITER)
/api/v1/orders/:orderID        — PUT  (ADMIN, MANAGER, WAITER)
/api/v1/orders                 — GET  (ADMIN, MANAGER)
/api/v1/orders/:orderID/cancel — PUT  (ADMIN, MANAGER, WAITER)
/api/v1/orders/:orderID/subtickets/:subTicketID/status — PATCH (ADMIN, MANAGER, CHEF_BARTENDER)
/api/v1/orders/:orderID/notes  — PATCH (ADMIN, MANAGER, WAITER)

/api/v1/kitchen/print          — POST (ADMIN, MANAGER, WAITER)

/api/v1/inventory              — GET  (ADMIN, MANAGER)
/api/v1/inventory/:itemID      — PUT  (ADMIN, MANAGER)
/api/v1/inventory/:itemID      — DELETE (ADMIN, MANAGER)

/api/v1/transactions           — POST (ADMIN, MANAGER, WAITER)
/api/v1/transactions           — GET  (ADMIN, MANAGER)
/api/v1/transactions/:id/refund — POST (ADMIN, MANAGER)

/api/v1/staff                  — GET/POST/PUT/DELETE (ADMIN, MANAGER)

/api/v1/settings               — GET/PUT (no role check!)

/api/v1/print/*                — Various printer endpoints
```

### 10.2 Middleware Stack

```
RequestID → Logger → Recovery → CORS → Auth (JWT) → RequireRole
```

### 10.3 Key Services

- **OrderService**: Creates orders, resolves prices from catalog, splits into sub-tickets
- **DBCatalog**: Caches inventory items, provides price lookups
- **SecurityService**: Payload sanitization
- **Hub (WebSocket)**: Broadcasts events to typed clients (TABLET, KDS, DASHBOARD, CFD)

---

## 11. Current Module Dependencies

```
main.js
  ├── auth.js (login, JWT, roles)
  ├── router.js (routing, RBAC)
  ├── api.js (HTTP client)
  ├── ws.js (WebSocket)
  ├── posStore.js → inventoryStore, settingsStore
  ├── inventoryStore → api.js, ws.js
  ├── transactionStore → api.js, ws.js
  ├── kdsStore → api.js
  ├── staffStore → api.js, ws.js, auditLogStore
  ├── dashboardStore → calculated from other stores
  ├── settingsStore → api.js, ws.js
  ├── tableStore → settingsStore
  ├── screens/pos.js → posStore, inventoryStore, staffStore, transactionStore, settingsStore
  ├── screens/kds.js → kdsStore, transactionStore, posStore, staffStore
  ├── screens/dashboard.js → transactionStore, inventoryStore, staffStore, dashboardStore
  ├── screens/inventory.js → inventoryStore
  ├── screens/staff.js → staffStore
  ├── screens/tables.js → tableStore, posStore
  ├── screens/settings.js → settingsStore, staffStore, inventoryStore, transactionStore, tableStore, posStore
  └── screens/transactions.js → transactionStore
```

---

## 12. Current Bar/Grill/Restaurant/Kitchen Assumptions

### 12.1 Every Place the System Assumes "One Operation"

| Location | Assumption | Risk Level |
|----------|-----------|------------|
| `inventory.entity_id` | Items belong to BAR, GRILL, or RESTAURANT — no workspace | 🔴 High |
| `inventory` table | Single flat table for all items across all operations | 🔴 High |
| `orders` table | Single flat table — no workspace partitioning | 🔴 High |
| `orders` model | MasterOrder has no workspace_id field | 🔴 High |
| `OrderItem.EntityID` | Serves as both product category AND fulfillment station | 🔴 High |
| `SubTicket.EntityID` | Routes to fulfillment station, no workspace origin | 🟡 Medium |
| `transactions` table | All payments in one table, no workspace_id | 🔴 High |
| `settings` table | Global key-value — no per-workspace settings | 🟡 Medium |
| `settings.rms_pos_data` | Single POS state for entire system | 🟡 Medium |
| `settings.rms_tables_data` | Single table layout — no workspace partitioning | 🟡 Medium |
| `staff` table | No workspace assignment on employees | 🟡 Medium |
| `roster` table | No workspace context on shifts | 🟡 Medium |
| `posStore.js` | `inventoryStore.getAll()` — no workspace filter | 🔴 High |
| `pos.js` | Renders all menu items regardless of context | 🔴 High |
| `inventoryStore.js` | `getByEntity()` only filters by BAR/GRILL/RESTAURANT | 🟡 Medium |
| `dashboard.js` | Aggregates all transactions globally | 🟡 Medium |
| `transactions.js` | Lists all transactions globally | 🟡 Medium |
| `kds.js` | Shows all tickets regardless of workspace origin | 🟡 Medium |
| `kdsStore.js` | No workspace context on tickets | 🟡 Medium |
| `staffStore.js` | All employees visible to all contexts | 🟡 Medium |
| `auth.js` | Roles have no workspace scope | 🔴 High |
| `main.js` | Bootstrap hydrates all stores globally | 🟡 Medium |
| `api.js` | No workspace header on requests | 🟡 Medium |
| Backend `router.go` | All routes are global — no workspace scoping | 🔴 High |
| Backend `middleware/auth.go` | JWT has no workspace claim | 🔴 High |
| Backend `middleware/rbac.go` | Role check only — no workspace check | 🔴 High |
| Backend `orders/service.go` | CreateOrder has no workspace parameter | 🔴 High |
| Backend `orders/handler.go` | No workspace context in handlers | 🔴 High |
| Backend `db_sqlite.go` | All queries are global — no workspace filter | 🔴 High |
| WebSocket `events.go` | Events broadcast globally — no workspace filtering | 🟡 Medium |
| CFD screen | Displays cart globally | 🟢 Low |
| Tables screen | No workspace partitioning on tables | 🟡 Medium |

### 12.2 Every Place "Kitchen" Means Something Different

| Current Usage | New Definition | Gap |
|--------------|----------------|-----|
| KDS station filter "Kitchen" (UI label) | Kitchen is a fulfillment station for Exclusive items | Partial overlap |
| `resolveItemCategory()` maps to "KITCHEN" | Kitchen prepares Exclusive items from both workspaces | Needs Exclusive product group |
| SubTickets grouped by EntityID (no KITCHEN entity) | KITCHEN needs to be a real EntityID for Exclusive items | Need to add EntityKitchen |
| KDS shows all tickets to all kitchen staff | Kitchen sees Exclusive items from both Restaurant and Bar & Grill | Works, but needs workspace origin |
| No Kitchen role | Kitchen Staff role (distinct from CHEF_BARTENDER) | Need new role |

---

## 13. Gaps Against New Requirements

### 13.1 Workspace Isolation

| Requirement | Current | Gap |
|------------|---------|-----|
| Two independent workspaces | None | No workspace concept anywhere |
| Backend API isolation | Global routes | No workspace-scoped queries |
| DB-level isolation | Single tables | No workspace_id columns |
| Frontend workspace context | None | No workspace selector |
| Security enforcement at API layer | Role-only | No workspace boundary |

### 13.2 Product Classification

| Requirement | Current | Gap |
|------------|---------|-----|
| Restaurant items | entity_id = RESTAURANT | No workspace tag |
| Bar & Grill items | entity_id = BAR or GRILL | Two entities, need merge into one workspace |
| Exclusive items | No concept | Need new product_group field |
| Kitchen fulfillment | No Kitchen entity | Need EntityKitchen |

### 13.3 Order Origin & Settlement

| Requirement | Current | Gap |
|------------|---------|-----|
| Order owns a workspace | No workspace on order | Need workspace_id |
| Exclusive items route to Kitchen | No Exclusive concept | Need product_group → KITCHEN routing |
| Settlement stays with origin | Implicit | Need explicit workspace on transaction |
| KDS shows originating workspace | Not tracked | Need origin_workspace on SubTicket |

### 13.4 Roles & Access

| Requirement | Current | Gap |
|------------|---------|-----|
| 6 defined roles | 4 roles | Need RESTAURANT_STAFF, BAR_GRILL_STAFF, KITCHEN_STAFF |
| Super Admin global access | ADMIN role | Works, but needs workspace context in JWT |
| Workspace-scoped access | All roles see everything | Need workspace middleware |
| Global management view | Not implemented | Need consolidated dashboard |
| Staff assigned to workspaces | No assignment | Need workspace_id on staff |

### 13.5 POS Filtering

| Requirement | Current | Gap |
|------------|---------|-----|
| Restaurant POS shows Restaurant + Exclusive | Shows ALL items | No workspace filtering |
| Bar & Grill POS shows Bar & Grill + Exclusive | Shows ALL items | No workspace filtering |

### 13.6 KDS Awareness

| Requirement | Current | Gap |
|------------|---------|-----|
| Kitchen sees Exclusive from both | Shows all tickets | Works, but no workspace origin shown |
| Originating workspace on ticket | Not tracked | Need origin_workspace field |

### 13.7 Dashboard & Transactions

| Requirement | Current | Gap |
|------------|---------|-----|
| Per-workspace analytics | Global dashboard | No workspace filter |
| Consolidated global view | Not implemented | Need workspace aggregation |
| Transaction isolation | Global list | No workspace field |

---

## 14. Recommended Target Architecture

### 14.1 Core Concepts

```
WORKSPACE (RESTAURANT | BAR_GRILL)
  └── Owns: orders, transactions, settings, tables, inventory items
  
PRODUCT GROUP (RESTAURANT | BAR_GRILL | EXCLUSIVE)
  └── Determines: which POS shows the item
  
FULFILLMENT STATION (RESTAURANT | BAR | GRILL | KITCHEN)
  └── Determines: where the item is prepared/handled
  
KITCHEN
  └── NOT a workspace — shared fulfillment for EXCLUSIVE items
  └── Sees tickets from both workspaces
```

### 14.2 Data Flow

```
Restaurant POS → creates order (workspace=RESTAURANT)
  ├── Restaurant items → SubTicket (entity=RESTAURANT) → Restaurant fulfillment
  └── Exclusive items → SubTicket (entity=KITCHEN) → Kitchen fulfillment
      └── SubTicket carries origin_workspace=RESTAURANT

Bar & Grill POS → creates order (workspace=BAR_GRILL)
  ├── Bar & Grill items → SubTicket (entity=BAR/GRILL) → Bar/Grill fulfillment
  └── Exclusive items → SubTicket (entity=KITCHEN) → Kitchen fulfillment
      └── SubTicket carries origin_workspace=BAR_GRILL

Kitchen KDS → shows all SubTickets with entity=KITCHEN
  └── Each ticket shows originating workspace badge
```

---

## 15. Proposed Data Model Changes

### 15.1 New Columns

```sql
-- New workspace table
CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,          -- 'RESTAURANT', 'BAR_GRILL'
    name TEXT NOT NULL,
    display_name TEXT NOT NULL,
    is_active INTEGER DEFAULT 1
);

-- inventory: add product_group
ALTER TABLE inventory ADD COLUMN product_group TEXT DEFAULT 'RESTAURANT';
-- Values: 'RESTAURANT', 'BAR_GRILL', 'EXCLUSIVE'

-- orders: add workspace tracking
ALTER TABLE orders ADD COLUMN workspace_id TEXT DEFAULT '';
ALTER TABLE orders ADD COLUMN origin_workspace TEXT DEFAULT '';

-- transactions: add workspace
ALTER TABLE transactions ADD COLUMN workspace_id TEXT DEFAULT '';

-- staff: add workspace assignment
ALTER TABLE staff ADD COLUMN workspace_id TEXT DEFAULT '';
-- Empty string = global (visible to all workspaces)
```

### 15.2 Updated Go Models

```go
type WorkspaceID string
const (
    WorkspaceRestaurant WorkspaceID = "RESTAURANT"
    WorkspaceBarGrill   WorkspaceID = "BAR_GRILL"
)

type ProductGroup string
const (
    ProductGroupRestaurant ProductGroup = "RESTAURANT"
    ProductGroupBarGrill   ProductGroup = "BAR_GRILL"
    ProductGroupExclusive  ProductGroup = "EXCLUSIVE"
)

// EntityID extended
const (
    EntityKitchen EntityID = "KITCHEN"  // NEW — Exclusive item fulfillment
)

// MasterOrder — add workspace
type MasterOrder struct {
    OrderID         string      `json:"order_id"`
    WorkspaceID     WorkspaceID `json:"workspace_id"`       // NEW
    OriginWorkspace WorkspaceID `json:"origin_workspace"`   // NEW
    Source          OrderSource `json:"source"`
    // ... rest unchanged
}

// SubTicket — add origin workspace
type SubTicket struct {
    SubTicketID     string          `json:"sub_ticket_id"`
    ParentOrderID   string          `json:"parent_order_id"`
    EntityID        EntityID        `json:"entity_id"`
    OriginWorkspace WorkspaceID     `json:"origin_workspace"` // NEW
    Items           []OrderItem     `json:"items"`
    Status          SubTicketStatus `json:"status"`
    CreatedAt       time.Time       `json:"created_at"`
}

// Transaction — add workspace
type Transaction struct {
    // ... existing fields
    WorkspaceID WorkspaceID `json:"workspace_id"` // NEW
}

// StaffEmployee — add workspace
type StaffEmployee struct {
    // ... existing fields
    WorkspaceID string `json:"workspace_id"` // NEW — empty = global
}
```

---

## 16. Proposed RBAC / Data-Scope Model

### 16.1 New Roles

```go
const (
    RoleSuperAdmin       Role = "SUPERADMIN"        // Global access
    RoleManager          Role = "MANAGER"            // Workspace or global manager
    RoleRestaurantStaff  Role = "RESTAURANT_STAFF"   // Restaurant POS/tables
    RoleBarGrillStaff    Role = "BAR_GRILL_STAFF"    // Bar & Grill POS/tables
    RoleKitchenStaff     Role = "KITCHEN_STAFF"      // Kitchen fulfillment
)
```

### 16.2 JWT Claims

```go
claims := jwt.MapClaims{
    "sub":          userID,
    "name":         username,
    "role":         role,
    "workspace_id": workspaceID,  // NEW — empty for global roles
    "exp":          time.Now().Add(12 * time.Hour).Unix(),
}
```

### 16.3 Workspace Middleware

```go
func RequireWorkspace(next fiber.Handler) fiber.Handler {
    return func(c *fiber.Ctx) error {
        workspaceID := c.Locals("workspace_id")
        if workspaceID == "" || workspaceID == nil {
            return c.Next() // Global roles bypass
        }
        // Inject workspace filter into context
        c.Locals("active_workspace", workspaceID)
        return c.Next()
    }
}
```

---

## 17. Proposed Migration Strategy

### Phase 1: Data Model & Backend Foundation
1. Add `workspace_id` columns to orders, transactions, staff
2. Add `product_group` column to inventory
3. Create `workspaces` seed table
4. Update Go models
5. Add workspace to JWT claims
6. Create workspace middleware
7. Update DB query methods with workspace filter

### Phase 2: Order & Fulfillment Flow
1. Update CreateOrder to require workspace
2. Update splitIntoSubTickets for EXCLUSIVE → KITCHEN routing
3. Add origin_workspace to SubTicket broadcasts
4. Update transaction recording with workspace
5. Ensure settlement stays with originating workspace

### Phase 3: POS Workspace Filtering
1. Add workspace context to frontend auth store
2. Filter POS catalog by workspace + EXCLUSIVE
3. Update order submission to include workspace
4. Test cross-workspace Exclusive item flow

### Phase 4: KDS Workspace Awareness
1. Display originating workspace on tickets
2. Kitchen shows all Exclusive items from both workspaces
3. Add workspace filter option

### Phase 5: Dashboard, Transactions, Settings
1. Add workspace filter to Dashboard
2. Add workspace column to Transactions
3. Per-workspace settings
4. Staff workspace assignment

### Phase 6: Roles & Access Control
1. Add new workspace-scoped roles
2. Update RBAC middleware
3. Global management view for Super Admin
4. Workspace switching for authorized users

---

## 18. Backward Compatibility Considerations

- **Existing orders have no workspace_id**: Migration script must assign default workspace based on item entity_id composition
- **Existing staff have no workspace_id**: Default to empty (global)
- **Settings are global**: Use prefixed keys or workspace_settings table
- **Tables are JSON blobs**: Add workspace_id to table objects within JSON
- **API responses**: New fields default to empty/null for backward compatibility
- **Frontend stores**: Gracefully handle missing workspace context
- **JWT**: Existing tokens without workspace_id should be handled (treat as global)

---

## 19. Risks

| Risk | Severity | Likelihood | Mitigation |
|------|----------|------------|------------|
| Existing orders have no workspace_id | High | Certain | Migration script: assign based on item entities |
| EXCLUSIVE items need to appear in both POS views | High | Certain | Filter logic: workspace items + EXCLUSIVE items |
| Settings are global (single key-value) | Medium | Certain | Split per-workspace or use prefixed keys |
| Tables are JSON blob in settings | Medium | Certain | Add workspace_id to table objects |
| Staff can work in multiple workspaces | Medium | Likely | Nullable workspace_id (null = global) |
| SubTickets for EXCLUSIVE need Kitchen entity | Medium | Certain | Add EntityKitchen constant |
| Frontend stores are workspace-unaware | High | Certain | Add workspace context layer |
| Breaking API contract | High | Possible | New fields default to empty, version if needed |
| WebSocket broadcasts are global | Medium | Certain | Add workspace filter to broadcast methods |
| Existing POS state has no workspace context | Medium | Certain | Graceful fallback to "all workspaces" view |
| Biometric engine has no workspace awareness | Low | Unlikely | PIN-based auth handles workspace via JWT |

---

## 20. Open Questions

1. **Can a staff member work in both workspaces?** If so, how do we handle login — workspace selection screen?
2. **Should tables be per-workspace or shared?** The current "Main Dining" zone could serve both.
3. **How should the global management view work?** Separate dashboard screen or a toggle?
4. **Should settings be completely separate per workspace?** Or shared with overrides?
5. **How should the CFD (Customer-Facing Display) handle workspaces?** Show workspace branding?
6. **Should inventory be fully separate?** Or shared raw ingredients with workspace-specific menu items?
7. **What happens to existing seed data during migration?** How do we map current items to the new model?
8. **Should the KDS be one shared screen or per-workspace?** Currently it's one screen showing all.

---

## 21. Recommended Implementation Order

1. **Phase 1** (Foundation): Schema + Models + JWT + Middleware — ~40% of total effort
2. **Phase 2** (Orders): Core business logic — ~25% of total effort
3. **Phase 3** (POS): Most visible user-facing change — ~15% of total effort
4. **Phase 4** (KDS): Kitchen workflow — ~8% of total effort
5. **Phase 5** (Dashboard/Reports): Analytics — ~7% of total effort
6. **Phase 6** (Roles/Access): Polish and global view — ~5% of total effort

**Critical path:** Phase 1 → Phase 2 → Phase 3. Phases 4-6 can partially parallelize after Phase 2.

---

## 22. Critical Audit Output — Highest-Risk Areas

### Every Place Assuming "Restaurant + Bar + Grill = One Operation"

| # | File | Line/Section | What Needs to Change |
|---|------|-------------|---------------------|
| 1 | `internal/database/db_sqlite.go` | `migrate()` schema | Add workspace_id columns |
| 2 | `internal/database/db_sqlite.go` | `seed()` | Seed workspaces, update inventory with product_group |
| 3 | `internal/database/db_sqlite.go` | All query methods | Add workspace filter parameter |
| 4 | `internal/models/order.go` | `MasterOrder` struct | Add WorkspaceID field |
| 5 | `internal/models/order.go` | `SubTicket` struct | Add OriginWorkspace field |
| 6 | `internal/models/order.go` | `InventoryRecord` | Add ProductGroup field |
| 7 | `internal/models/order.go` | `StaffEmployee` | Add WorkspaceID field |
| 8 | `internal/models/transaction.go` | `Transaction` struct | Add WorkspaceID field |
| 9 | `internal/models/user.go` | `Role` constants | Add workspace-specific roles |
| 10 | `internal/orders/service.go` | `CreateOrder()` | Accept and persist workspace_id |
| 11 | `internal/orders/service.go` | `splitIntoSubTickets()` | Handle EXCLUSIVE → KITCHEN routing |
| 12 | `internal/orders/handler.go` | `CreateOrder()` | Extract workspace from JWT |
| 13 | `internal/orders/handler.go` | `ListOrders()` | Filter by workspace |
| 14 | `internal/server/router.go` | `RegisterRoutes()` | Add workspace middleware |
| 15 | `internal/middleware/auth.go` | JWT parsing | Extract workspace_id claim |
| 16 | `internal/middleware/rbac.go` | `RequireRole()` | Add workspace-aware variant |
| 17 | `internal/server/auth.go` | `Login()` | Include workspace in JWT |
| 18 | `internal/websocket/events.go` | All broadcast methods | Add workspace filter |
| 19 | `frontend/js/auth.js` | `Roles` object, `login()` | Add workspace roles, workspace context |
| 20 | `frontend/js/api.js` | `buildHeaders()` | Add workspace header |
| 21 | `frontend/js/posStore.js` | `addToCart()`, `syncFromBackend()` | Workspace-aware |
| 22 | `frontend/js/inventoryStore.js` | `getAll()`, `getByEntity()` | Add `getByWorkspace()` |
| 23 | `frontend/js/screens/pos.js` | Item rendering | Filter by workspace + EXCLUSIVE |
| 24 | `frontend/js/screens/kds.js` | Ticket rendering | Show origin workspace badge |
| 25 | `frontend/js/screens/dashboard.js` | Metric aggregation | Add workspace filter |
| 26 | `frontend/js/screens/transactions.js` | Transaction list | Add workspace column |
| 27 | `frontend/js/main.js` | Bootstrap, sidebar | Workspace context and selector |
| 28 | `frontend/js/staffStore.js` | Employee management | Workspace assignment |

---

*Audit completed. Ready for Phase 2 implementation.*
