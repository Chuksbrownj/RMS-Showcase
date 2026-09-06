# Multi-Section Architecture Spec — Bar & Grill / Restaurant

**Date:** September 5, 2026
**Status:** Draft — Awaiting Review
**Scope:** Full application restructure to support two independent operational sections

---

## 1. Problem Statement

The restaurant management system currently operates as a single unified system. The client needs the application split into two independent operational sections:

- **Bar & Grill** — all bar and grill activities
- **Restaurant (Kitchen)** — all kitchen/restaurant activities

Each section should operate independently, with its own data, staff, KDS, dashboard, and settings — while sharing the POS terminal.

---

## 2. Decisions Summary

| Area | Decision |
|---|---|
| **UI Layout** | Two separate sidebars — app-within-an-app |
| **Navigation** | Auto-route staff to their section on login (no manual switcher for staff) |
| **Admin Access** | Managers/Superadmins can freely switch between sections via a toggle |
| **Staff** | One section per staff member. Separate staff directory per section |
| **POS** | Shared terminal. Items auto-route by inventory category. Cross-section orders split into sub-tickets |
| **KDS** | Two separate KDS views — one per section |
| **Inventory** | Fully separate stock per section |
| **Tables** | Tables assigned to a section. Bar tables only order bar items |
| **Transactions** | Per-section only |
| **Dashboard** | Section-scoped only |
| **Settings** | Section-specific (tax, receipts, hardware) |
| **CFD** | Two separate displays — one per section |
| **Data Migration** | Existing data gets default section tag (RESTAURANT). No data lost |

---

## 3. Architecture Overview

### 3.1 Section Model

```typescript
type Section = "BAR_AND_GRILL" | "RESTAURANT";
```

Every data entity that represents an operational record will carry a `section` field:
- Orders, SubTickets, Inventory Items, Transactions, Staff, Tables, Settings, Dashboard metrics

### 3.2 Authentication Flow

1. Staff member authenticates via PIN (existing flow)
2. System looks up the staff record's `assigned_section` field
3. The app routes the user to that section's view automatically
4. **Exception:** Managers/Superadmins who have access to both sections see a section switcher after login

```
Login → PIN Auth → Lookup assigned_section → Route to section view
                                        ↓ (if MANAGER/SUPERADMIN)
                                    Show section switcher toggle
```

### 3.3 App Shell Structure

```
┌─────────────────────────────────────────────┐
│  [Bar & Grill]  ← toggle →  [Restaurant]    │  ← Only visible to admins
├──────────┬──────────────────────────────────┤
│ Sidebar  │                                  │
│ (section │       Screen Content             │
│  scoped) │                                  │
│          │                                  │
│ Dashboard│                                  │
│ KDS      │                                  │
│ POS      │                                  │
│ Staff    │                                  │
│ Inv.     │                                  │
│ Trans.   │                                  │
│ Settings │                                  │
└──────────┴──────────────────────────────────┘
```

- **Regular staff:** Sidebar shows only their section's modules. No toggle visible.
- **Admins:** Toggle at top switches entire app context. Sidebar updates accordingly.

---

## 4. Module Specifications

### 4.1 POS Module (Shared)

- **Shared across sections** — one POS terminal can serve both sections
- **All items visible:** Every waiter sees ALL menu items from both sections (drinks, food, etc.) regardless of their assigned section. A bar waiter can still order a steak for a customer.
- **Cross-section ordering allowed freely:** Any waiter can add any item from any section. No admin override or PIN required. The system auto-routes to the correct KDS.
- **Auto-routing:** Each inventory item has a fixed `entity_id` (BAR, GRILL, RESTAURANT). When added to an order, the item auto-routes to the correct section's sub-ticket.
- **Sub-ticket splitting:** If an order contains items from both Bar & Grill and Restaurant, the system creates separate sub-tickets per section under one master order. Each section's KDS only sees its sub-ticket.

**Sub-ticket splitting logic:**
```
Order contains: [Cocktail, Steak, Salad]
  → Sub-ticket 1 (BAR_AND_GRILL): [Cocktail]
  → Sub-ticket 2 (RESTAURANT): [Steak, Salad]
```

### 4.2 KDS Module (Per-Section)

- **Two separate KDS screens** — each section has its own
- A Bar & Grill KDS operator only sees bar/grill sub-tickets
- A Restaurant KDS operator only sees restaurant sub-tickets
- Each KDS has the same functionality (PENDING → PREPARING → READY → FULFILLED)
- **Station filtering** (existing BAR / GRILL / KITCHEN tabs) is retained within each section's KDS

### 4.3 Dashboard Module (Per-Section)

- **Section-scoped only** — each section's dashboard shows only that section's data
- Revenue, orders, KPIs, hourly traffic — all filtered to the current section
- **No combined view** — this is a hard requirement from the client
- Managers see whichever section they're currently toggled into

### 4.4 Staff Module (Per-Section)

- **Separate staff directories per section**
- Each section manages its own staff list
- A Bar & Grill manager only sees bar/grill staff; a Restaurant manager only sees restaurant staff
- Staff records have an `assigned_section` field that determines which section they belong to
- **Role assignment within a section:** Roles (WAITER, CHEF_BARTENDER, MANAGER) are scoped to the section
- A staff member cannot appear in both sections' directories

### 4.5 Inventory Module (Per-Section)

- **Fully separate stock** — each section maintains its own independent inventory
- Even the same ingredient (e.g., olive oil) is tracked separately per section
- Existing `entity_id` field on the inventory table will be used for the section tag
- The existing BAR / GRILL / RESTAURANT / RAW tabs are retained within each section's inventory view
- Stock deductions are section-scoped

### 4.6 Transactions Module (Per-Section)

- **Per-section only** — each section's Transactions screen shows only that section's completed orders/transactions
- **Cross-section orders produce one MULTI transaction** — a payment that spans both sections creates a single transaction record tagged as `section = 'MULTI'`. This transaction is visible in both sections' transaction lists.
- Single-section orders create a transaction tagged with that section's ID (`BAR_AND_GRILL` or `RESTAURANT`)
- No combined view across sections for reporting — export/reporting is scoped to the current section

### 4.7 Settings Module (Per-Section)

- **Section-specific settings** — each section can have different configuration
- **Per-section configurable:**
  - Tax rates
  - Receipt templates / headers
  - Hardware assignments (printer, display)
  - Business name / logo (section-specific)
- **Global settings** (authentication, system-level config) remain shared
- Superadmins can manage settings for both sections

### 4.8 CFD Module (Per-Section)

- **Two separate CFD displays** — one for the bar area, one for the restaurant area
- Each CFD shows only orders relevant to that section
- Color-coding or section indicator on each CFD

### 4.9 Tables Module (Per-Section)

- **Tables are assigned to a section** — e.g., Tables 1–10 are Bar, Tables 11–20 are Restaurant
- A bar table only accepts bar/grill items; a restaurant table only accepts restaurant items
- Table management (create, assign, status) is section-scoped

---

## 5. Data Model Changes

### 5.1 New / Modified Tables

#### `sections` (new)
```sql
CREATE TABLE sections (
  id TEXT PRIMARY KEY,          -- 'BAR_AND_GRILL', 'RESTAURANT'
  name TEXT NOT NULL,           -- 'Bar & Grill', 'Restaurant'
  display_name TEXT NOT NULL,
  is_active INTEGER DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

#### `staff` (modified)
```sql
ALTER TABLE staff ADD COLUMN assigned_section TEXT DEFAULT 'RESTAURANT';
-- Values: 'BAR_AND_GRILL' | 'RESTAURANT'
```

#### `orders` (modified)
```sql
ALTER TABLE orders ADD COLUMN section TEXT DEFAULT 'RESTAURANT';
-- Values: 'BAR_AND_GRILL' | 'RESTAURANT'
-- For cross-section orders, the master order may have section = 'MULTI'
-- but each sub-ticket carries its own section
```

#### `sub_tickets` (modified)
```sql
ALTER TABLE sub_tickets ADD COLUMN section TEXT DEFAULT 'RESTAURANT';
-- Each sub-ticket is section-scoped
```

#### `inventory` (modified — already has entity_id)
```sql
-- entity_id already exists. Map:
-- 'BAR' / 'GRILL' → section = 'BAR_AND_GRILL'
-- 'RESTAURANT' → section = 'RESTAURANT'
```

#### `transactions` (modified)
```sql
ALTER TABLE transactions ADD COLUMN section TEXT DEFAULT 'RESTAURANT';
```

#### `tables` (modified)
```sql
ALTER TABLE tables ADD COLUMN assigned_section TEXT DEFAULT 'RESTAURANT';
```

#### `settings` (modified)
```sql
-- Settings become section-scoped
ALTER TABLE settings ADD COLUMN section TEXT DEFAULT 'GLOBAL';
-- 'GLOBAL' for system-wide settings
-- 'BAR_AND_GRILL' or 'RESTAURANT' for section-specific overrides
```

### 5.2 Go Model Changes

#### `models/user.go`
```go
type Section string

const (
    SectionBarAndGrill Section = "BAR_AND_GRILL"
    SectionRestaurant  Section = "RESTAURANT"
)

type User struct {
    // ... existing fields ...
    AssignedSection Section `json:"assigned_section"`
}
```

#### `models/order.go`
```go
// MasterOrder gets a Section field
type MasterOrder struct {
    // ... existing fields ...
    Section Section `json:"section"` // 'BAR_AND_GRILL', 'RESTAURANT', or 'MULTI'
}

// SubTicket already has EntityID — add explicit Section
type SubTicket struct {
    // ... existing fields ...
    Section Section `json:"section"`
}
```

---

## 6. Backend API Changes

### 6.1 New Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/v1/sections` | List available sections |
| `GET` | `/api/v1/sections/:sectionId/dashboard` | Section-scoped dashboard data |

### 6.2 Modified Endpoints

All existing endpoints gain an implicit or explicit section scope:

- **`GET /api/v1/orders`** — filterable by `?section=BAR_AND_GRILL`
- **`GET /api/v1/inventory`** — filterable by `?section=BAR_AND_GRILL`
- **`GET /api/v1/staff`** — filterable by `?section=BAR_AND_GRILL`
- **`GET /api/v1/transactions`** — filterable by `?section=BAR_AND_GRILL`
- **`POST /api/v1/orders`** — items auto-split into section-scoped sub-tickets
- **`GET /api/v1/settings`** — returns section-specific settings (or global defaults)

### 6.3 Middleware

```go
// New middleware to extract section context from request
func SectionContext() fiber.Handler {
    return func(c *fiber.Ctx) error {
        section := c.Query("section", "RESTAURANT")
        c.Locals("section", models.Section(section))
        return c.Next()
    }
}
```

For admin users, the section is passed as a query parameter or header. For regular staff, the section is derived from their `assigned_section` in the JWT payload.

---

## 7. Frontend Changes

### 7.1 Router Changes

```javascript
// Routes become section-scoped
route('pos',       mountPos,       [Roles.WAITER, Roles.MANAGER, Roles.SUPERADMIN]);
route('kds',       mountKds,       [Roles.CHEF_BARTENDER, Roles.MANAGER, Roles.SUPERADMIN]);
route('dashboard', mountDashboard, [Roles.MANAGER, Roles.SUPERADMIN]);
// ... etc

// New: Section context stored in a global store
// sectionStore.currentSection = 'BAR_AND_GRILL' | 'RESTAURANT'
```

### 7.2 New Store: `sectionStore.js`

```javascript
class SectionStore {
    constructor() {
        this.currentSection = null; // 'BAR_AND_GRILL' | 'RESTAURANT'
        this.listeners = new Set();
    }

    setSection(section) {
        this.currentSection = section;
        localStorage.setItem('rms_current_section', section);
        this._notify();
    }

    getSection() {
        return this.currentSection || localStorage.getItem('rms_current_section') || 'RESTAURANT';
    }

    // Called on login — auto-assign from JWT
    initFromAuth(user) {
        if (user.role === 'SUPERADMIN' || user.role === 'MANAGER') {
            // Admins can switch — load last used or default
            this.setSection(localStorage.getItem('rms_current_section') || 'RESTAURANT');
        } else {
            // Regular staff — auto-assign
            this.setSection(user.assigned_section || 'RESTAURANT');
        }
    }
}
```

### 7.3 Admin Section Toggle

For managers/superadmins, a toggle appears in the top header:

```html
<div id="section-toggle" class="section-toggle" style="display:none;">
    <button data-section="BAR_AND_GRILL" class="section-toggle__btn">Bar & Grill</button>
    <button data-section="RESTAURANT" class="section-toggle__btn">Restaurant</button>
</div>
```

- Clicking a toggle button calls `sectionStore.setSection(section)` which triggers a re-render of all active stores/screens
- The toggle is **hidden** for regular staff (WAITER, CHEF_BARTENDER)

### 7.4 Store Filtering

Every store that holds data (inventory, staff, transactions, etc.) adds section filtering:

```javascript
// Example: inventoryStore
getAll() {
    const section = sectionStore.getSection();
    return this.items.filter(item => {
        // Map entity_id to section
        if (section === 'BAR_AND_GRILL') {
            return item.entity_id === 'BAR' || item.entity_id === 'GRILL';
        }
        return item.entity_id === 'RESTAURANT';
    });
}
```

### 7.5 Sidebar Adaptation

The sidebar content adapts to the current section:
- Section name displayed at top
- Module links remain the same (Dashboard, KDS, POS, Staff, Inventory, Transactions, Settings)
- But all data behind them is filtered to the current section
- For staff members, the sidebar only shows modules they have permission for in their assigned section

---

## 8. WebSocket Changes

### 8.1 Section-Scoped Broadcasts

```go
// Hub method — broadcast only to clients in a specific section
func (h *Hub) BroadcastKDSNewSubticket(section models.Section, ticket models.SubTicket) {
    for client := range h.clients {
        if client.section == section || client.isSuperAdmin {
            // send to client
        }
    }
}
```

- KDS WebSocket connections are tagged with a section
- When a new sub-ticket is created, it's broadcast only to KDS clients in the matching section
- Admin/Dashboard clients receive broadcasts from both sections

---

## 9. Data Migration Plan

### 9.1 Migration Steps

1. **Create `sections` table** with two seed rows
2. **Add `assigned_section` column** to `staff` table — default to `'RESTAURANT'`
3. **Add `section` column** to `orders`, `sub_tickets`, `transactions`, `tables`, `settings`
4. **Map existing `entity_id` values:**
   - `BAR` / `GRILL` → section = `'BAR_AND_GRILL'`
   - `RESTAURANT` → section = `'RESTAURANT'`
5. **Existing inventory items** — map based on current `entity_id`
6. **Existing staff** — all default to `'RESTAURANT'` (admin manually reassigns bar staff)
7. **Existing orders/transactions** — default to `'RESTAURANT'`
8. **Existing tables** — default to `'RESTAURANT'` (admin manually reassigns bar tables)

### 9.2 Rollback

Keep a backup of the pre-migration database. The migration is additive (new columns, new table) and can be rolled back by dropping the new columns/table.

---

## 10. Edge Cases & Considerations

### 10.1 Cross-Section Orders
- A master order containing items from both sections creates **multiple sub-tickets**
- Each sub-ticket is section-scoped and appears only in the relevant KDS
- The transaction is recorded as a **single MULTI transaction** visible in both sections' transaction lists
- Stock deductions happen per-section (each section's inventory is reduced independently)

### 10.2 Cross-Section Receipts
- **Single combined receipt** is printed for the customer when payment is completed
- The receipt shows all items from both sections, with a clear divider between Bar & Grill items and Restaurant items
- Section headers on the receipt group items: `--- Bar & Grill ---` / `--- Restaurant ---`
- One payment total, one receipt

### 10.3 Cross-Section Refunds
- Refunds are processed **against the specific section** the item belongs to
- Example: refunding a cocktail from a MULTI order only affects Bar & Grill's transaction totals
- The refund record carries the section of the refunded item, not the master order's MULTI tag
- Partial refunds are supported — refunding one section's items does not affect the other section

### 10.4 Admin Switching Sections
- When an admin toggles sections, all stores re-fetch/filter data for the new section
- The current screen stays the same (e.g., if on Dashboard, it re-renders with the new section's data)
- WebSocket connections are updated to reflect the new section context

### 10.5 Settings Conflicts
- Section-specific settings override global defaults
- When a section-specific setting is not set, the global default applies
- The Settings screen shows a section selector for admins, or defaults to the user's section

### 10.6 Printer Routing
- Each section can have its own printer assignment
- KDS printers are section-scoped (bar printer for bar sub-tickets, kitchen printer for restaurant sub-tickets)
- Receipt printers are section-scoped
- For cross-section orders, the receipt printer of the section that processes payment is used

### 10.7 Inventory Deductions
- Stock is fully separate per section
- Even if both sections sell "Craft IPA", each has its own stock count
- No cross-section stock deduction
- When a cross-section order is placed, each section's inventory is reduced independently

---

## 11. Implementation Phases

### Phase 1: Foundation
- [ ] Create `sectionStore.js` frontend store
- [ ] Add `assigned_section` to user model (backend + JWT)
- [ ] Add section columns to all relevant database tables
- [ ] Database migration script
- [ ] Section auto-routing on login

### Phase 2: Core Modules
- [ ] POS — auto-routing logic, sub-ticket splitting
- [ ] KDS — section-scoped ticket filtering
- [ ] Dashboard — section-scoped metrics
- [ ] Sidebar — section-aware rendering

### Phase 3: Supporting Modules
- [ ] Staff — per-section directories
- [ ] Inventory — per-section stock
- [ ] Transactions — per-section history
- [ ] Settings — section-specific configuration
- [ ] Tables — section assignment
- [ ] CFD — section-scoped display

### Phase 4: Admin & Polish
- [ ] Admin section toggle (header switcher)
- [ ] WebSocket section-scoped broadcasts
- [ ] Data migration for existing records
- [ ] Testing & edge case handling

---

## 12. Open Questions

1. **POS item visibility:** Should the POS show ALL items (both sections) so a waiter can create cross-section orders, or should it only show the current section's items?
   - *Recommendation:* Show all items, auto-split into sub-tickets per section.

2. **Staff reassignment:** How should staff be moved between sections? Is it a manual admin action in the Staff module?
   - *Recommendation:* Admin edits the staff record and changes `assigned_section`.

3. **Multi-section staff exception:** Are there any cases where a staff member should temporarily access both sections (e.g., a manager covering both during a shift)?
   - *Current decision:* No — one section per staff member. Admins can toggle freely.

4. **Reporting across sections:** Even though transactions are per-section, does the client ever need a combined revenue report?
   - *Current decision:* No — section-scoped only. Can be revisited.
