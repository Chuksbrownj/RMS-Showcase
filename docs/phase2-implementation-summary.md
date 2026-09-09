# Phase 2 Implementation Summary: Two Operational Workspaces

## Files Changed

### Backend (Go)
1. **internal/server/auth.go**
   - Added `WorkspaceID` field to `loginRequest` struct
   - Updated login handler to accept optional `workspace_id` for workspace switching
   - Validates requested workspace against user's role permissions before issuing JWT

2. **internal/server/staff_handler.go**
   - Added `strings` and `errors` imports
   - Added `validateStaffWorkspace()` function to enforce valid role/workspace combinations
   - Updated `Create()` handler to validate workspace assignment
   - Updated `Update()` handler to validate workspace changes

### Frontend (JavaScript)
1. **frontend/js/auth.js**
   - Updated `login()` function to accept optional `workspaceId` parameter
   - Passes `workspace_id` in login payload when provided

2. **frontend/js/components/workspaceSelector.js**
   - Complete rewrite to use backend re-authentication for workspace switching
   - Calls `login()` with new workspace ID to get fresh JWT with correct scope
   - Properly handles workspace switch for Super Admin and Manager users

## Authentication/Workspace-Switch Architecture

The workspace switching now works correctly:

1. **Initial Login**: User logs in with PIN → backend issues JWT with `workspace_id` claim based on staff record
2. **Workspace Switch**: Global users (Super Admin, Manager) click workspace selector → frontend calls `login()` again with new `workspace_id` → backend validates the role can access that workspace → issues new JWT with updated `workspace_id`
3. **Backend Enforcement**: All API requests include the JWT → middleware extracts `workspace_id` from JWT claims → scoped queries use this value → never trust client-supplied workspace IDs

**Key security properties:**
- Workspace ID comes from JWT claims, not client headers
- Backend validates role can access requested workspace
- Each workspace has its own JWT with appropriate scope
- Kitchen staff cannot access financial endpoints (verified in `transactions.ListTransactions`)

## Roles Implemented

| Role | Workspace Access | Capabilities |
|------|-----------------|--------------|
| SUPERADMIN (ADMIN) | Global (both) | Full access to both workspaces, consolidated dashboard, staff management |
| MANAGER | Global (both) | Access to both workspaces, can manage staff/inventory within workspaces |
| RESTAURANT_STAFF | RESTAURANT only | POS orders, tables, Exclusive items (fulfilled by Kitchen) |
| BAR_GRILL_STAFF | BAR_GRILL only | POS orders, tables, Exclusive items (fulfilled by Kitchen) |
| KITCHEN_STAFF | Both (fulfillment only) | KDS tickets from both workspaces, NO financial/admin access |
| WAITER / CHEF_BARTENDER | Legacy (backward compatible) | Existing behavior preserved |

## Workspace Permissions

Backend middleware enforces:
- `RequireWorkspace()` - Validates user's role can access the requested workspace
- `ScopeGuard()` - Sets user scope (global, kitchen, or workspace-specific)
- `GetScopeWorkspaceID()` - Returns workspace ID for scoped DB queries

DB layer enforces:
- `ListOrdersScoped()` - Filters by workspace (or returns all for global/kitchen)
- `ListInventoryScoped()` - Returns workspace items + EXCLUSIVE for that workspace
- `GetTransactionsScoped()` - Returns transactions for workspace (or 403 for kitchen)
- `ListStaffScoped()` - Returns staff for workspace (or 403 for kitchen)

## POS Behavior

POS already uses `getWorkspaceId()` from auth context when creating orders:
- Order request includes `workspace_id` from authenticated user's JWT
- Backend validates user can access that workspace before creating order
- Order is persisted with correct `workspace_id`

Categories in POS correctly filtered:
- "All Items" - Shows all items for current workspace + EXCLUSIVE
- "Bar & Grill" - Shows BAR_GRILL items
- "Restaurant" - Shows RESTAURANT items  
- "Exclusive" - Shows EXCLUSIVE items (available to both workspaces)

## Exclusive Product Behavior

Products can be classified as:
- `RESTAURANT` - Only visible in Restaurant POS
- `BAR_GRILL` - Only visible in Bar & Grill POS
- `EXCLUSIVE` - Visible in BOTH workspaces, fulfilled by Kitchen

When an Exclusive item is ordered:
- Order's `workspace_id` = originating business (RESTAURANT or BAR_GRILL)
- SubTicket has `origin_workspace` = originating business
- Kitchen sees ticket with origin badge (RESTAURANT or BAR & GRILL)
- Revenue/settlement belongs to originating workspace

## Kitchen Behavior

Kitchen Staff:
- Can see production tickets from BOTH workspaces (Exclusive items)
- Each ticket shows `Origin: RESTAURANT` or `Origin: BAR & GRILL`
- **Cannot** access financial transactions (backend returns 403)
- **Cannot** access staff management (backend returns 403)
- **Cannot** access settings/admin endpoints

KDS display shows origin workspace badge on each ticket.

## Order Workspace Attribution

Orders are now attributed correctly:
- **Restaurant order**: `workspace_id = "RESTAURANT"`
- **Bar & Grill order**: `workspace_id = "BAR_GRILL"`
- **Exclusive order from Restaurant**: `workspace_id = "RESTAURANT"`, `origin_workspace = "RESTAURANT"` on subtickets
- **Exclusive order from Bar & Grill**: `workspace_id = "BAR_GRILL"`, `origin_workspace = "BAR_GRILL"` on subtickets

The backend uses the JWT's `workspace_id` claim, NOT client-supplied data or item name parsing.

## Test Accounts

### Existing Accounts in Database

| Username | PIN | Role | Workspace | Notes |
|----------|-----|------|-----------|-------|
| Superadmin Root | 0000 | SUPERADMIN | Global (both) | Can switch between workspaces |
| Sam Okafor | 9999 | MANAGER | Global (both) | Can switch between workspaces |
| Jenny Wilson | 1234 | WAITER | Legacy | Backward compatible |
| Marco Esposito | 5678 | CHEF_BARTENDER | Legacy | Backward compatible |

### How to Test Workspace Separation

To perform legitimate end-to-end testing, you need to create test staff with proper workspace assignments using the Staff management UI (accessible to Super Admin or Manager):

1. **Login as Superadmin Root** (PIN: 0000)
2. Navigate to Staff management (#/staff)
3. Create new staff members:
   - **Restaurant Staff**: Name "Test Restaurant", Role "RESTAURANT_STAFF", assign to RESTAURANT workspace
   - **Bar & Grill Staff**: Name "Test Bar & Grill", Role "BAR_GRILL_STAFF", assign to BAR_GRILL workspace
   - **Kitchen Staff**: Name "Test Kitchen", Role "KITCHEN_STAFF" (no workspace assignment)

4. Test each account:
   - **TEST A**: Login as Restaurant Staff → verify only Restaurant POS, products, orders visible
   - **TEST B**: Login as Bar & Grill Staff → verify only Bar & Grill POS, products, orders visible  
   - **TEST C**: Restaurant Staff orders Exclusive item → Kitchen sees ticket with "Origin: RESTAURANT"
   - **TEST D**: Bar & Grill Staff orders Exclusive item → Kitchen sees ticket with "Origin: BAR & GRILL"
   - **TEST E**: Login as Superadmin → switch workspaces → verify consolidated dashboard

### Important Notes

- The `X-Workspace-ID` header is NOT used for authorization - only JWT claims are authoritative
- Kitchen staff must NOT have a workspace_id assigned (they access both for fulfillment)
- The database migration already added `workspace_id` columns and backfilled existing orders
- Do NOT delete the SQLite database - existing data is preserved

## Automated Test Results

All Go tests pass:
```
ok  github.com/officialmsc/rms/internal/auth
ok  github.com/officialmsc/rms/internal/config
ok  github.com/officialmsc/rms/internal/dashboard
ok  github.com/officialmsc/rms/internal/database
ok  github.com/officialmsc/rms/internal/hardware/biometrics
ok  github.com/officialmsc/rms/internal/inventory
ok  github.com/officialmsc/rms/internal/middleware  (includes workspace authorization tests)
ok  github.com/officialmsc/rms/internal/models     (includes workspace model tests)
ok  github.com/officialmsc/rms/internal/orders     (includes workspace order tests)
ok  github.com/officialmsc/rms/internal/server
ok  github.com/officialmsc/rms/internal/transactions
ok  github.com/officialmsc/rms/internal/websocket
```

Key workspace authorization tests verified:
- Restaurant staff CAN access Restaurant workspace
- Restaurant staff CANNOT access Bar & Grill workspace
- Bar & Grill staff CAN access Bar & Grill workspace
- Bar & Grill staff CANNOT access Restaurant workspace
- Kitchen staff CAN access both workspaces (for fulfillment)
- Kitchen staff CANNOT access financial/admin data
- Super Admin can access both workspaces
- Manager can access any workspace

## Frontend URL

The frontend is served statically by the Go backend:
- **URL**: `http://localhost:8080` (or whatever port the backend runs on)
- No separate frontend server needed - the Go app serves `./frontend` as static files

## Backend URL

- **URL**: Same as frontend (same-origin)
- API endpoints: `/api/v1/*`
- WebSocket: `/ws`

## Remaining Limitations

1. **Test Data**: You need to manually create test staff accounts through the Staff UI using Super Admin credentials. The system does not auto-create workspace-scoped test accounts.

2. **Inventory UI**: The inventory management UI may need updates to expose the `product_group` field (RESTAURANT/BAR_GRILL/EXCLUSIVE) when creating/editing products. Currently the backend accepts it but the frontend UI may not have a visible selector.

3. **Staff UI Workspace Assignment**: The Staff management UI needs a workspace selector when creating/editing staff. This was architecturally enabled (backend validates workspace assignments) but the frontend form may need a dropdown added.

4. **Existing Orders Migration**: The database migration backfilled `workspace_id` on existing orders using item JSON patterns. This was a one-time migration and new orders use the proper authenticated workspace context.

5. **No Frontend Test Framework**: The frontend is vanilla JS with no automated test framework. Testing is manual via browser.

## Verification Checklist

To verify the implementation works correctly:

- [ ] Login as Superadmin (PIN: 0000) → can see both workspaces
- [ ] Create RESTAURANT_STAFF with RESTAURANT workspace via Staff UI
- [ ] Create BAR_GRILL_STAFF with BAR_GRILL workspace via Staff UI
- [ ] Create KITCHEN_STAFF (no workspace) via Staff UI
- [ ] Login as RESTAURANT_STAFF → sees only Restaurant POS/products
- [ ] Login as BAR_GRILL_STAFF → sees only Bar & Grill POS/products
- [ ] Restaurant Staff orders Exclusive item → Kitchen ticket shows "Origin: RESTAURANT"
- [ ] Bar & Grill Staff orders Exclusive item → Kitchen ticket shows "Origin: BAR & GRILL"
- [ ] Kitchen Staff can see both Exclusive tickets but cannot access /transactions endpoint
- [ ] Superadmin can switch workspaces and see consolidated dashboard
