# Spec — Table Notepad, Custom Bill Splitting & Flexible Receipt Printing

**Status:** Draft (post-interview)
**Scope:** Three linked features for the RMS (restaurant management) app:
1. Persistent **Table Notepad** (server notes on orders)
2. **Custom-amount bill splitting** at checkout
3. **Flexible receipt printing** (master / individual / custom selection)

No code was written to produce this document. It records requirements gathered from
codebase analysis + four interview rounds, plus the implementation surface each feature
touches so the work can be planned concretely.

---

## 0. Context snapshot (as-is architecture)

- **Backend:** Go + Fiber, single SQLite DB (`internal/database/db_sqlite.go`) with a
  `sync_queue` that pushes INSERT/UPDATE/DELETE payloads to a Cloudflare Worker → D1
  (`cloudflare/worker.js`, `TABLE_CONFIG` whitelists columns per table).
- **Orders:** table `orders(order_id PK, source, table_id, subtotal, tax, total, status,
  items_json, sub_tickets_json, created_at)`. A full order is stored as one row; items
  live in `items_json`.
- **Transactions:** table `transactions(id PK, order_id, ...)`. **Constraint to remove:**
  `RecordTransaction` and the HTTP handler currently force `tx.ID = tx.OrderID` and use
  `INSERT OR REPLACE`, i.e. one order = exactly one transaction row.
- **Tables / floor plan:** there is **no `tables` DB table**. Floor-plan tables live in
  the `settings` blob `rms_tables_data` (JSON) synced via `PUT /api/v1/settings`; POS
  state (`openTabs`, drafts) lives in `rms_pos_data` and the client stores. The open
  tab object carries the authoritative `orderId` for a table's current order.
- **Checkout today (two duplicated flows):**
  - Floor-plan "Pay & Clear" → `tbl-pay-modal` (titled "Settle Bill") in
    `frontend/js/screens/tables.js`.
  - POS cart checkout in `frontend/js/screens/pos.js` (pay-method row + "Process
    Payment" CTA in the cart footer) — used for Dine-in tab settlement **and** Walk-in.
  - Both call `dashboardStore.recordTransaction(...)`, `transactionStore.recordTransaction(...)`,
    `staffStore.recordStaffSale(...)`, WS `CFD_PAYMENT_SUCCESS`, then background
    `printReceipt(...)` after ~100 ms.
- **Printing:** `frontend/js/receiptPrinter.js` builds monospace receipt text →
  tries `frontend/js/escpos.js` (WebSerial, same layout duplicated) → else posts text to
  `POST /api/v1/print/receipt` (Go handler `internal/server/printer.go` `PrintReceipt`,
  sanitizes to ASCII, `router.PrintRaw`) → else hidden-iframe browser print. The Go
  `internal/printer` formatter only formats kitchen sub-tickets; **customer receipt
  layout lives entirely in JS**.
- **Currency:** settings-driven (`currency_symbol`, `currency_code`); all display
  formatting must go through the existing `formatCurrency()` helper (never hard-coded
  symbols).
- **Role model:** payment / order / print routes allow `ADMIN`, `MANAGER`, `WAITER`.
  Transactions read for reports is ADMIN/MANAGER; the Transactions screen is the client
  view of the ledger.

---

## 1. Confirmed decisions (interview summary)

### Table Notepad
1. **Storage:** new `server_notes TEXT` column on the **`orders`** table (not a new
   tables table). Notes belong to the *customer visit / order*, not the physical table.
2. **Lifecycle:** notes **clear from the UI when the table is paid & cleared** — the next
   seating at that table starts with a blank notepad. The previous notes stay in the DB
   on the completed order (audit/history). The client never sends an explicit "clear
   notes" call; notes simply attach to a different (new) order next seating.
3. **UI placement:** Notepad entry points in **both** the floor-plan table drawer
   (Tables screen, active-table view) and the **POS cart side panel** (header icon next
   to totals). Slide-out/modal textarea; existing visual language (modal overlays +
   `.modal-card`, Material Symbols) reused.
4. **Persistence:** debounced PATCH to backend; **offline = queue & retry** (consistent
   with the existing `sync_queue` model; last-writer-wins across tablets accepted).

### Bill splitting
5. **Surface:** refactor payment + split UI into **one reusable checkout component**
   (`PaymentProcessor`/`CheckoutModal`) used by all three surfaces with feature parity:
   floor-plan settle modal, POS Dine-in settlement, POS Walk-in checkout.
6. **Granularity:** **amount-only payers**. Dynamic payer list; "Add Payer" button;
   per-payer currency input + **per-payer payment-method selector** (Cash/Card/Mobile).
   Labels auto-assigned ("Payer 1", "Payer 2", …), **editable inline**, no cap, each row
   removable.
7. **Validation:** `Remaining = Grand Total − Σ(payer contributions)`, shown prominently;
   **"Process Payments" enabled only when Remaining == exactly 0.00**. Contributions may
   not be negative. Sum performed in integer cents to avoid float drift.
8. **Ledger model:** **one `transactions` row per payer (1-to-many)**. Decouple
   `transaction.id` from `order.id` (unique generated id per row); `order_id` FK column
   back to the parent order; add payer identity fields. Remove the `INSERT OR REPLACE`
   1:1 logic. Backend accepts the payer array and INSERTs each row atomically.
9. **Split finality:** **final settlement only.** All payers captured in one pass;
   remaining must hit exactly 0.00; tab closes, table clears, no partial-balance state.
10. **Per-payer row math:** `total` = that payer's contribution;
    `subtotal`/`tax` **prorated proportionally** so `subtotal + tax = total` per row;
    `items_json` carries the order's full item list on every payer row (needed for the
    "full order + stub" individual receipt and reprints).
11. **Tips:** optional **per-payer tip input, on top of contribution**, stored in that
    row's `cash_tip_amount` / `card_tip_amount` (method-appropriate). Tips are
    **excluded from the remaining-balance check** (only contributions must sum to the
    grand total). Tip input hidden/zeroed for non-split single payments unless already
    part of flow.
12. **Aggregation correctness is a first-class requirement:** audit all revenue/tip/
    order-count queries so they `SUM(amount)` grouped by order/date instead of assuming
    one row = one order (see §4.6 for enumerated sites).

### Printing
13. **Individual payer receipt = full order + payer stub:** top half prints the exact
    same itemized order (from the parent order's items, `items_json`), Subtotal, VAT,
    Grand Total; below a divider, a **PAYMENT RECORD** block: "Your Contribution",
    "Payment Method", "Tip Included" (when > 0). One print job per payer.
14. **Master receipt source:** the order's original items; ends with a **payment recap**
    section listing every payer's share + method (the "all split payments at the
    bottom").
15. **Print Options dialog appears after every successful payment** (split or single),
    replacing the current silent background auto-print on all surfaces. Options:
    **Print Master Receipt** / **Print Individual Receipts** / **Custom Selection**
    (checkbox checklist of payers). Single-payer orders render the dialog with the
    sensible subset (master = the full receipt; individual/custom collapse to the one
    payer).
16. **Reprints in scope:** Transactions screen groups split rows under their parent
    order with payer labels; each payer row (and the master group) has a Reprint action
    reusing the exact same layout builders.

---

## 2. Feature 1 — Table Notepad (server notes)

### 2.1 Database (local SQLite)
- Migration (follow the existing `ALTER TABLE ... ADD COLUMN` pattern in
  `sqliteDB.migrate()`; idempotent, ignore duplicate-column error):
  `ALTER TABLE orders ADD COLUMN server_notes TEXT DEFAULT ''`
- `orders` `CREATE TABLE` DDL updated for fresh installs.
- Schema change is client-source-of-truth for sync: D1 `TABLE_CONFIG.orders.columns`
  gains `"server_notes"` (`cloudflare/worker.js`). Existing D1 `orders` table must be
  altered once (deployment step, documented in spec).

### 2.2 Go model + DB access
- `models.MasterOrder`: add `ServerNotes string \`json:"server_notes,omitempty"\``.
- `PersistOrder` INSERT/REPLACE includes `server_notes`.
- `ListOrders` SELECT/scan includes `server_notes`.
- New DB method `UpdateOrderNotes(orderID, notes string) error` (UPDATE ... RETURNING
  not required; plain UPDATE + RowsAffected guard for not-found → 404). Enqueue sync
  (`enqueueSync("orders", "UPDATE", orderWithNotes)`) so D1 stays consistent — worker
  upsert is `INSERT OR REPLACE` so a partial-column payload is fine as long as the
  payload includes `order_id` + `server_notes` (verify payload marshaling is the full
  model for safety).

### 2.3 API
- New route in `internal/server/router.go` (roles ADMIN/MANAGER/WAITER):
  `PATCH /api/v1/orders/:orderID/notes` — body `{ "server_notes": string }` (empty
  string allowed; trims whitespace). Returns the updated order JSON; 404 when the order
  row doesn't exist.
- New `api.js` helper `updateOrderNotes(orderId, notes)`.
- **Order-row existence note:** an orders row exists once the tab is dispatched
  ("Send to Kitchen" / pay path). The notepad targets the **open tab's `orderId`**
  (`posStore.getSettleData(table).orderId`). If no order row exists yet (table occupied
  with no dispatched order), notepad PATCH returns 404 → UI shows a light hint and keeps
  the draft locally until an order exists. No lazy order creation in v1.

### 2.4 Frontend
- **Shared notepad:** a small reusable component/module (used by Tables drawer and POS
  panel) that:
  - Opens a modal/slide-over with a `<textarea>`.
  - Loads the current notes for `orderId` (from local cache/store first, then refresh
    via API when available).
  - On input: debounce ~600–800 ms, then PATCH. In-flight ordering: only the latest
    text wins (ignore out-of-order responses / cancel prior timer).
  - Offline: catch network failure → push `{ orderId, server_notes, ts }` to a
    **localStorage queue** (`rms_notes_queue`) and flush on `online` event / next app
    boot / next successful auth; last-writer-wins by timestamp; drop succeeded entries.
  - Saves `lastSavedAt` / "Saved"/"Saving…"/"Offline — queued" indicator.
- **Entry points:**
  - `tables.js` floor-plan table drawer: add a "Notepad" action visible for
    OCCUPIED/BILLED tables with an open tab (uses drawer's table → table number →
    `posStore.getSettleData()`).
  - `pos.js` cart panel header: Notepad icon when the active cart is a Dine-in tab with
    an `orderId` (and optionally any cart while an order exists). Same shared modal.
- **Blank-on-clear:** notepad state derives from the order, so once settlement completes
  and a new order starts the notepad is naturally empty. Explicitly verify the POS panel
  doesn't cache the old order's notes after `resetOrderState()` / `completeSettlement()`.
- **History visibility (low priority, v1.1 candidate):** completed order's notes are
  readable from Transactions/detail — note in spec as out-of-scope UI unless already
  trivial via order fetch.

### 2.5 Notepad acceptance criteria
1. Type in the notepad → indicator "Saving…" → "Saved" within ~1 s of pausing; no lost
   keystrokes on rapid typing.
2. Refresh the page / switch screens / switch to another tablet → notes reload for the
   same open tab.
3. Settle & clear table → new seating shows an empty notepad.
4. Kill network, edit, regain network → queued notes PATCH successfully and reconcile.
5. Notes for one table never bleed into another table or the next seating.

---

## 3. Feature 2 — Custom-amount bill splitting

### 3.1 Checkout refactor (prerequisite)
Extract the duplicated payment logic (currently `pos.js` `submitOrder` payment branch +
`tables.js` `processTablePayment`) into one component, e.g.
`frontend/js/components/paymentProcessor.js` with a render/state API:

- Inputs: `{ orderId, table, orderType, items, subtotal, tax, total, waiter,
  serverStaffId, serverRole, orderNumber, onComplete, onCancel }`.
- Internal state: `payers: [{ id, label, contributionCents, method, tipCents }]`,
  `splitMode: bool`, per-flow flags.
- Responsibilities: pay-method selection, split UI + math, tip tracking, finalize →
  persist payer rows (or single row when not splitting) → broadcast WS → call
  `onComplete` (which triggers the print-options flow, §4) → reset stores (same side
  effects as today: `dashboardStore`/`staffStore`/`posStore.completeSettlement`,
  `tableStore.updateTableStatus(…, 'AVAILABLE')`, `CFD_PAYMENT_SUCCESS`,
  `CFD_CART_UPDATE` clear).
- **Feature parity rule:** floor-plan settle modal, POS Dine-in settle, and POS Walk-in
  all render this same component (POS Walk-in = one implicit payer; split toggle shown
  whenever total > 0). Duplicated flows removed, not drifted.

### 3.2 Split UI mechanics
- "Split Bill" toggle/button inside the checkout component. When off → today's single
  payment field set. When on → payer list replaces the single amount area.
- Payer row: editable label (default "Payer N"), currency input (contribution), method
  selector (Cash/Card/Mobile, defaulting to previously chosen method), optional tip
  input, remove (trash) button. "Add Payer" appends a row (no cap; list scrolls).
- Running summary: **Remaining Balance = Grand Total − Σ contributions**, displayed
  large; green at 0.00, amber while positive. Show method-agnostic.
- Currency inputs: numeric with 2-decimals; values parsed/stored as **integer cents**
  (`Math.round(parseFloat(x)*100)`); formatting via `formatCurrency` (settings symbol).
- "Process Payments" (`#pos-place-order` / modal confirm equivalents): disabled unless
  (a) ≥1 payer, (b) every contribution > 0 and well-formed, (c)
  `remainingCents === 0`. While disabled, label can read "Enter remaining $X.XX to
  process" tooltip. Over-allocations simply keep it disabled (never clamp amounts).
- Guard rails: contribution ≤ grand total allowed but pointless pre-0; negative/NaN →
  treated as invalid (button disabled). No rounding helper in v1 (manual amounts;
  users enter exact cents — spec explicitly rejected auto even-split).

### 3.3 Ledger data model changes
**Local `transactions` table (schema + code):**
- Keep `id` as unique PK but stop forcing `id = order_id`. New rows: generated id
  (existing style `tx_`/short random or UUID); client may also send ids for offline
  idempotency.
- Add columns (migration + DDL): `payer_label TEXT DEFAULT ''`,
  `payer_index INTEGER DEFAULT 0`, `split_total INTEGER? no` — keep amounts as existing
  REAL columns. (No dedicated cents columns; match existing `REAL` convention and round
  on write/read.)
- Semantics per payer row: `order_id` = parent order; `total` = contribution;
  `subtotal`/`tax` prorated so `subtotal+tax=total`; `items_json` = full order items
  (all payer rows share it); `payment_method` = payer's method;
  `cash_tip_amount`/`card_tip_amount` = per-payer tips; `timestamp`, `waiter`,
  `server_staff_id`, `server_role`, `order_type`, `table_name`, `receipt_printed`
  copied from order context.
- For a non-split payment the row keeps today's shape (single row; proration trivial;
  `payer_label` = "" or "Payer 1").
- Legacy rows (id == order_id) remain valid reads.

**DB code (`db_sqlite.go`):**
- `RecordTransaction`: remove `tx.ID = tx.OrderID` override + `INSERT OR REPLACE`;
  INSERT with generated ID when empty. New `RecordTransactions([]models.Transaction)`
  executing in one sqlite transaction (all-or-nothing); each row enqueued to
  `sync_queue` (INSERT) after commit.
- `GetTransactions`: include new columns; order by timestamp; no grouping assumptions.

**Model (`models.Transaction`):** add `PayerLabel string`, `PayerIndex int` (json
`payerLabel`/`payerIndex`); document `ID != OrderID` for split rows.

**HTTP (`internal/transactions/handler.go` + router):**
- `POST /api/v1/transactions`: accept a single tx (legacy clients/tests) **or**
  `{ transactions: [...] }`/raw array for splits. Server-side validation per row:
  order_id required, amount > 0, payer labels non-empty strings when array length > 1;
  enforce `Σ(total) == expected_grand_total` when provided by client (reject with 400
  on mismatch — protects against double-spend/over-collection).
- Broadcast: existing `TRANSACTION_RECORDED` WS event per row (client upserts by id,
  so N rows arrive as N events — verify `transactionStore` dedupe by `payload.id`, and
  that `initRealtime` fetch merges rows whose ids aren't in server list — fine since
  per-row ids are distinct).
- Docs/README endpoint table updated.

### 3.4 Frontend store changes
- `transactionStore.recordTransaction(...)`: generate unique `id` (NOT orderId) for
  payer rows — caller passes explicit `id` or `payerIndex`; keep `markReceiptPrinted(txId)`
  per row (split → mark each row printed after its job; master print marks all rows).
- Offline queue (`rms_transactions_queue`) replays rows independently — unchanged
  mechanics, just multiple rows per order possible.
- New helper in store: `getPaymentsForOrder(orderId)` and
  `getOrderGroup(orderId)` returning master context + payer rows sorted by `payerIndex`.

### 3.5 Split acceptance criteria
1. Toggle split on $50.00 bill → add 3 payers → remaining updates live; button disabled
   at $0.01 remaining; enabled exactly at $0.00.
2. Each payer row records its own method (cash+card mix persists per row).
3. After finalize: transactions DB contains 3 rows sharing `order_id`, unique ids;
   rows sum to $50.00; `subtotal+tax=total` per row; tips stored on the right rows and
   excluded from balance math.
4. Same exact flow available from floor-plan modal, POS Dine-in, and POS Walk-in.
5. Offline: all 3 rows queued and replayed; no double-insert on retry (idempotent ids).
6. WS/Z-report/dashboard/transactions-screen totals equal the true day totals (no
   double count of the order's items and no treating 3 payer rows as 3 separate orders —
   see §4.6).

---

## 4. Feature 3 — Flexible receipt printing

### 4.1 Shared layout builders (refactor, no duplicated layout)
`receiptPrinter.js` and `escpos.js` both contain the full customer receipt layout
today; refactor so **layout construction lives once** and both engines consume it:

- `buildMasterReceipt(order, payments, settings)` → full line list (order items,
  subtotal, VAT, total) + **PAYMENT RECAP** block listing each payer
  (label, method, contribution [+tip]), then a grand-total-paid line.
- `buildPayerReceipt(order, payment, settings)` → full itemized order (same top half as
  master) + divider + **PAYMENT RECORD** block:
  `Your Contribution: {amt}`, `Payment Method: {method}`,
  `Tip Included: {amt}` (when > 0), `Payer: {label} ({n} of {m})`.
- One renderer for text (backend/iframe) and one byte-sender for WebSerial — both call
  the same builder. ASCII-only line art (existing `-`/`=` dividers) preferred so the
  Go sanitizer and thermal charsets stay consistent.
- Existing `printReceipt(orderData)` signature kept for single payments (delegates to
  the master builder); new exports for split prints:
  `printMasterReceipt(order, payments)`, `printPayerReceipt(order, payment)`,
  `printSelectedPayerReceipts(order, payments, indexes)`.
- **Master source of items:** parent order items (`items_json` from the order row /
  order payload held by settle flow). Every payer row also carries `items_json` so
  reprints from history can rebuild without an order fetch — but the builder takes the
  order object explicitly when available.

### 4.2 Print Options dialog (post-payment)
- New component `printOptionsDialog` rendered by the shared checkout component's
  `onComplete` path (all surfaces, walk-in included).
- Radio: **Print Master Receipt** | **Print Individual Receipts** | **Custom Selection**.
- Custom Selection → checklist of payers (labels), "Print Selected" enabled when ≥1
  ticked.
- Non-split single payment: dialog still appears (per decision 15) with master selected
  by default; individual/custom collapse to the single payer (master equals it — still
  offered for clarity).
- Print button(s) run the layout per §4.3; **"Skip / Done"** closes without printing
  (must never block table clearing if the printer is down — errors are swallowed and
  toasted, matching current behavior).
- This replaces the `setTimeout(printReceipt, 100)` background calls in `pos.js`
  (`submitOrder`) and `tables.js` (`processTablePayment`).

### 4.3 Print execution rules
- **Master:** one job (full receipt, recap at bottom).
- **Individual:** loop payers in `payerIndex` order, **one job each**; between jobs
  feed/cut so each payer gets a separate ticket (WebSerial: cut after each; backend
  text: append a page-break/divider separator per copy and send separate
  `/print/receipt` calls or one multi-copy text — decide during implementation;
  iframe: one print per payer, or a single HTML doc with page breaks — matches current
  "copies" behavior which already separates pages).
- Receipt copies setting (`printCustomerCopy`) applies per job as today.
- `markReceiptPrinted(txId)` per row after its job prints; master job marks all rows of
  the order printed (single non-split path unchanged).

### 4.4 Reprints from Transactions history
- Transactions screen (`frontend/js/screens/transactions.js`): group rows by
  `order_id` when >1 row share an order ("Order #X · Split (3)"), list payer rows
  underneath with label/method/amount/tip.
- Per-payer "Reprint" uses `printPayerReceipt`; group "Reprint Master" uses
  `printMasterReceipt`. Same backend/WebSerial fallback chain.
- Existing single-row orders render exactly as today.
- Row metadata rendered where `tx.paymentMethod` etc. already surface; payer badge for
  split rows (e.g., "P1 Cash").

### 4.5 Printing acceptance criteria
1. Split $75 across 3 payers → after Process Payments the dialog offers master /
   individuals / custom; master prints full order + 3-payer recap; individuals prints 3
   separated tickets each with full order + that payer's stub (correct amounts/methods).
2. Custom selection ticks Payer 1 + Payer 3 → exactly 2 jobs.
3. Single (non-split) payment → dialog with master default; one receipt, same content
   as today.
4. Reprint from Transactions reproduces the same layouts without the original print.
5. Printer offline → dialog completes, payment/table state unaffected, toast warns.

### 4.6 Aggregation audit (must-fix list)
Treating payer rows correctly — SUM over rows, COUNT over distinct orders:

- `frontend/js/transactionStore.js` ~L271 stats (`count`, `avgOrder`) — count distinct
  `order_id`s, revenue = Σ totals (already sums totals).
- `frontend/js/utils/categoryHelper.js` ~L78–118 (category revenue / order counts /
  AOV).
- `frontend/js/screens/transactions.js` ~L83 header stats (revenue, count, avgOrder).
- `frontend/js/screens/dashboard.js` staff-sales map ~L535 and any per-tx loops that
  treat rows as orders (`cur.orderCount += 1`).
- `frontend/js/auditStore.js` ~L212–265 (gross sales from subtotal+discount, cash/card
  sales by method) — split rows naturally sum, but verify gross-sales not double-
  counted and X/Z reports still balance (Z/X report layouts in `receiptPrinter.js`
  already read these aggregates).
- `dashboardStore.recordTransaction(cart, total)` and `staffStore.recordStaffSale`:
  call **once per order** with the full cart + grand total (not once per payer) so top
  sellers / item counts don't inflate by payer count.
- `frontend/js/utils/dashboardMetrics.js` & dashboard date/expense series: confirm they
  consume aggregates, not per-row assumptions.
- Backend: no backend SUM queries exist (reports are client-side from
  `GetTransactions`) — but document the new invariant (row.total is a share; order
  total = Σ rows by order_id) in the model/README.

---

## 5. Sync / Cloudflare D1 (schema + worker)

- `cloudflare/worker.js` `TABLE_CONFIG`:
  - `orders.columns` += `server_notes`.
  - `transactions.columns` += `payer_label`, `payer_index` (plus any new columns named
    in §3.3).
- D1 migration steps (deployment checklist, not code in repo): `ALTER TABLE orders ADD
  COLUMN server_notes TEXT DEFAULT ''`, same for transactions payer columns.
- Notes updates enqueue `UPDATE` on `orders` (worker already supports PATCH/upsert);
  confirm `enqueueSync` UPDATE payload includes `order_id`.

---

## 6. Files likely touched (implementation map)

Backend:
- `internal/database/db_sqlite.go` (migrations, orders notes CRUD, transaction id
  decoupling, `RecordTransactions`, new columns in SELECTs)
- `internal/database/db.go` (interface additions)
- `internal/models/order.go`, `internal/models/transaction.go`
- `internal/transactions/handler.go` (+tests `handler_test.go`)
- `internal/orders/handler.go` (notes PATCH handler; likely new file or method)
- `internal/server/router.go` (new routes)
- `cloudflare/worker.js`

Frontend:
- New: `frontend/js/components/paymentProcessor.js` (checkout + split),
  `frontend/js/components/notepad.js` (shared notepad modal),
  `frontend/js/components/printOptionsDialog.js`, layout builder module
  (or fold into `receiptPrinter.js`), notes queue module.
- `frontend/js/api.js`, `frontend/js/transactionStore.js`, `frontend/js/posStore.js`
  (payer grouping helpers, settlement completion contract),
  `frontend/js/tableStore.js` (drawer notepad action only if needed)
- `frontend/js/receiptPrinter.js`, `frontend/js/escpos.js` (layout builders,
  per-payer/master print entry points)
- `frontend/js/screens/pos.js`, `frontend/js/screens/tables.js` (wire in shared
  component; remove duplicated flows/auto-print)
- `frontend/js/screens/transactions.js` (split grouping + reprints)
- Aggregation fixes: `dashboard.js`, `auditStore.js`, `transactionStore.js`,
  `categoryHelper.js`, `dashboardMetrics.js`
- CSS: `frontend/css/components.css` for new modal/row/checklist styles.

Tests:
- Backend: transactions handler multi-row create + validation; order notes PATCH;
  migration idempotency.
- Frontend (if harness exists): split math (cents, remaining = 0 gating), proration,
  builder output for master/payer receipts. (Verify current test setup — 15 detected
  test files incl. `internal/transactions/handler_test.go`; run `go test ./...` before
  finishing implementation.)

---

## 7. Out of scope (v1)

- Item-level payer attribution / auto even-split helper (explicitly rejected).
- Partial settlements leaving an open tab balance.
- Notes on completed orders surfaced in a dedicated history UI (notes preserved in DB
  only for now).
- Per-payer discounts/coupon attribution; rounding override.
- Lazy order-row creation for notes when no order exists yet.
- Printing from the CFD (customer-facing display).

## 8. Open questions / risks to resolve during implementation

1. **Order-row existence for notepad** on OCCUPIED tables that predate the feature (no
   DB order row): confirm 404+local-draft UX is acceptable.
2. **WS event fan-out:** `TRANSACTION_RECORDED` per payer row — verify no client path
   (dashboard/CFD/audit) treats an event as a fresh order (dashboard aggregates must
   not double-count).
3. **`cash_tip_amount`/`card_tip_amount` semantics on payer rows** for X/Z cash drawer
   reconciliation (tips counted as cash vs card per method) — validate against
   `auditStore` expected-cash math.
4. **Multi-copy individual printing**: choose per-job cuts vs single document with page
   breaks, and confirm WebSerial can fire N sequential jobs without the browser
   blocking.
5. **Payer-label storage on legacy rows** (empty) — rendering must handle missing
   labels gracefully.
6. **Currency example** in the request used ₦ but formatting must stay
   settings-driven via `formatCurrency()` everywhere.

## 9. Step-by-step acceptance test scenarios

These scenarios complement the per-feature acceptance criteria (§2.5, §3.5, §4.5) with concrete, repeatable steps. Each is executable by QA against the running system (backend + frontend on a tablet), and asserts an exact expected outcome. Scenario IDs: `NOT-xx` (offline notes), `SPL-xx` (split edge cases), `REP-xx` (reprints).

### 9.0 Test environment & notation

- **Actor/device:** a WAITER logged in (seeded staff, e.g. `Jenny Wilson` PIN `1234`). Offline tests use DevTools Network → Offline or flight mode on a second tablet.
- **Currency:** settings-driven via `formatCurrency()`; examples below use `$` but any configured symbol applies.
- **Reference bill:** a Dine-in order with **Subtotal $100.00, VAT (8.5%) $8.50, Grand Total (GT) $108.50**. Where totals differ per scenario, use the figure actually rendered in the UI.
- **Split payers:** rows labeled `Payer 1..N`, each with contribution, method (Cash/Card/Mobile), optional tip, and remove control. Balance rule: contributions only; `Remaining = GT − Σ(contributions)`; Process Payments enabled only when Remaining is exactly `0.00` (cents math).
- **Print plumbing:** WebSerial (`escpos.js`) when connected; otherwise backend text via `POST /print/receipt`; hidden-iframe browser print as last resort. All layouts come from the shared builder(s).

### 9.1 Offline notes

**NOT-01 — Debounced typing produces a single save**
Steps:
1. Open the Notepad for order O (empty notes) from the POS cart panel.
2. Type `birthday ` then, without pausing (well under the debounce window), type `cake`. Continue typing for several seconds total.
3. Stop typing and wait ~2 s. Watch the network tab and the status hint.
Expected: exactly **one** `PATCH /api/v1/orders/O/notes` fires ~600–800 ms after the final keystroke (not per keystroke); hint cycles Saving… → Saved; a fresh fetch of order O shows `server_notes = "birthday cake"`.

**NOT-02 — Navigate away within the debounce window**
Steps:
1. Type ~40 characters into an empty notepad, then immediately switch screens (or close the modal / hit the floor plan) before the timer fires.
2. Reopen the Notepad for the same order.
Expected: closing/blur flushes a final PATCH with the full text; reopening shows the full text and a subsequent fetch returns the same value — no keystrokes lost.

**NOT-03 — Refresh while a save is in flight**
Steps:
1. Type text, let the PATCH fire, and hard-refresh before the response returns.
2. Reopen the Notepad immediately.
Expected: no crash; the textarea is seeded from the locally cached draft (notes snapshot kept in the store), then reconciled with the server value when the fetch returns. If the in-flight PATCH landed, server wins; if not, the next edit re-saves. The notepad never blocks on network state.

**NOT-04 — Fully offline: queue, coalesce, flush**
Steps:
1. Turn the network off.
2. Type `allergic to peanuts`; wait for the debounce. Edit the same order again to `allergic to peanuts — epipen in bag`.
3. Turn the network back on and wait for the flush cycle (or reload the app).
Expected: the status shows Offline — queued while disconnected; the queue holds **one** latest entry per order (older pending entry coalesced/dropped); after reconnect the entry flushes automatically and the queue empties; the server ends with only the final string `allergic to peanuts — epipen in bag`.

**NOT-05 — Reconnect race: later edit must not be clobbered**
Steps:
1. Offline: type text A. Reconnect so queued PATCH(A) fires.
2. While PATCH(A) is still in flight, immediately type text B (another save fires).
3. Wait for both to complete; check server value.
Expected: out-of-order responses are ignored (or saves are serialized); the server ends with text B — never text A arriving after B and overwriting it.

**NOT-06 — Session expires mid-edit**
Steps:
1. Edit notes while the JWT expires (or delete the token); save returns 401.
2. Re-login as the same staff member; wait for queue flush.
Expected: the draft survives in the local queue (it is not discarded on 401); after re-login the queued note flushes and the server shows the text. The notepad never silently loses typed content on auth failures.

**NOT-07 — No order row exists (404 path)**
Steps:
1. Using a pre-feature OCCUPIED table whose open tab references an order id with no DB row, open the Notepad and type text.
2. Wait for the failed PATCH, then keep typing.
Expected: the UI shows a light hint (Order not found — saved on this device); the text remains editable and is kept as a local draft; no error modal, no data loss. When the same tab later obtains a real order id, the next save targets that order.

**NOT-08 — Paid & cleared table starts a blank notepad**
Steps:
1. Order O has notes (e.g. `prefers the booth`). Settle the bill; table returns to AVAILABLE.
2. Seat new guests at the same table, add items, send to kitchen (creates order O2).
3. Open the Notepad for the table.
Expected: the notepad is completely blank (notes are bound to O, not the table). Verify via admin/order fetch that O's `server_notes` still holds `prefers the booth` in history.

**NOT-09 — Clearing notes saves an empty string**
Steps:
1. With existing notes, select all and delete; stop typing and wait.
Expected: a PATCH with `server_notes = ""` is sent and accepted; the server stores an empty value (empty string is a legal payload, not a no-op).

**NOT-10 — Two tablets edit the same order**
Steps:
1. Tablet A and Tablet B both open the Notepad for order O.
2. A types text A (saves), then B types text B and saves last.
3. Force a refresh/fetch on both tablets.
Expected: last-writer-wins — server shows text B; both tablets converge on B after their next fetch; no merge or loss-of-service error.

### 9.2 Split-bill edge cases
**SPL-01 — Add / remove payers**
Steps:
1. Open checkout on a $108.50 bill; toggle Split Bill on.
2. Tap Add Payer until 3 rows exist; delete Payer 2; add it back.
Expected: toggling split creates one row labeled `Payer 1`; Add Payer appends `Payer 2`, `Payer 3`, …; a remove control deletes a row; deleting the last row leaves zero rows and Process Payments disabled. The Remaining Balance always recomputes against the current row set.

**SPL-02 — Remaining balance gates the button**
Steps:
1. With 3 payers, enter 40.00, 40.00, 0.00.
2. Observe Remaining, then change payer 3 to 68.50.
Expected: at 40+40+0 the Remaining reads $28.50 and Process Payments is disabled; at 40.00+40.00+68.50 it reads $0.00 and Process Payments is enabled.

**SPL-03 — One cent short is still disabled (exact 0.00)**
Steps:
1. Enter 40.00, 40.00, 28.49.
2. Add 0.01 to payer 3.
Expected: Remaining $0.01 → button disabled; after the cent it shows $0.00 → enabled. The comparison is exact integer-cents equality — never a rounded “close enough”.

**SPL-04 — Over-allocation never clamps**
Steps:
1. Enter contributions summing to 110.00 on the $108.50 bill.
2. Reduce one payer until the sum is exactly 108.50.
Expected: at $110.00 Remaining reads −$1.50 and the button is disabled (no auto-clamping to the total); the button only enables at exactly $0.00 after the manual correction.

**SPL-05 — Invalid or negative inputs disable processing**
Steps:
1. On one payer row type `-5`, on another paste `abc`, leave a third blank.
2. Fix each input one at a time.
Expected: each malformed row shows an inline invalid state and Process Payments stays disabled; as each is corrected the remaining-balance math updates; with all rows valid and summing to GT the button enables.

**SPL-06 — Decimal precision and float safety**
Steps:
1. Enter 36.166 (3 decimals) into a payer field.
2. Clear it; enter 36.17, 36.17, 36.16 and verify enablement.
3. Also try 33.33 × 3 on a 100.00 GT equivalent order.
Expected: inputs are restricted to 2 decimal places (extra digits rejected or rounded on blur — no half-cent contributions); 36.17+36.17+36.16 = 108.50 → enabled; 33.33×3 = 99.99 leaves Remaining $0.01 → still disabled (proves cents math, not floating point drift).

**SPL-07 — Mixed methods create one row per payer**
Steps:
1. Payers: P1 Cash $50.00, P2 Card $50.00, P3 Mobile $8.50.
2. Process Payments; then query GET /transactions and the Transactions screen.
Expected: exactly 3 transaction rows sharing `order_id`, each with a **unique** `id` (not the order id); `payment_method` = Cash/Card/Mobile per row; `total` = 50.00 / 50.00 / 8.50; each row satisfies `subtotal + tax = total` with subtotal/tax prorated; Σ totals = GT; `items_json` is present on each row (full item list) for later reprints.

**SPL-08 — Tips are excluded from the balance check**
Steps:
1. Contributions sum to exactly GT; give P1 (Cash) a $5.00 tip input.
2. Also try: contributions short by $0.01 while tips are present.
Expected: tips do not contribute to Remaining — with contributions at GT the button is enabled; with contributions short by $0.01 (even with tips filling the gap) it is disabled. After processing, P1's row records `cash_tip_amount = 5.00`; rows with no tip record 0.

**SPL-09 — Single-payer split equals today's single payment**
Steps:
1. Toggle split on; leave exactly one payer; enter the full GT; choose a method.
2. Process Payments.
Expected: one transaction row with `total = GT`; payer_label = `Payer 1`; settlement side effects identical to the legacy single-payment path (table cleared, order number incremented, receipt flow proceeds).

**SPL-10 — Split works for Walk-in**
Steps:
1. Start a Walk-in order (cart total > 0), toggle Split Bill, add 2 payers summing to GT.
2. Process Payments.
Expected: same component and validation appear on the Walk-in surface; after processing, state resets to a new Walk-in order, CFD cart clears, and 2 payer rows exist under the walk-in order id.

**SPL-11 — Server failure mid-batch rolls everything back**
Steps:
1. Intercept/fail the backend on the 2nd payer INSERT (simulate 500).
2. Process Payments.
Expected: the whole batch rolls back — GET /transactions shows **zero** rows for that order; the client shows an error toast; the tab/table is NOT cleared and the cart is NOT reset, so staff can retry. No partial collection is ever recorded.

**SPL-12 — Offline batch replay does not duplicate rows**
Steps:
1. Submit a 3-payer split with the network off (rows queued with deterministic client ids).
2. Reconnect; wait for the queue to flush; re-run the flush twice more.
Expected: exactly 3 rows exist after the first successful replay; repeated replays are idempotent (no duplicate rows, no error state) because queued ids are stable and the server tolerates re-delivery of an identical row.

**SPL-13 — Editable payer labels flow through to receipts & history**
Steps:
1. Rename Payer 1 to `Alex` before processing.
2. Process; print master + Payer 1's individual receipt; open Transactions.
Expected: `Alex` appears as the label on the receipt stub, the master receipt recap, and the Transactions screen grouping for that row. Default labels (`Payer 1`, …) print when never renamed.

**SPL-14 — Settlement side effects happen exactly once**
Steps:
1. Process a 3-payer split; watch staff/dashboard/CFD/order-number state.
Expected: exactly one `recordStaffSale` (grand total) and one dashboard top-seller pass — item quantities/revenue are **not** multiplied by payer count; one `CFD_PAYMENT_SUCCESS` broadcast; table → AVAILABLE; pending-bills count decremented by one; order number increments by one.

**SPL-15 — Dialog parity across all three surfaces**
Steps:
1. Repeat SPL-02 and SPL-07 from (a) the floor-plan Pay & Clear modal, (b) POS Dine-in settlement, (c) POS Walk-in.
Expected: identical payer list, validation, remaining-balance behavior, and resulting ledger rows on every surface (feature parity per §3.1).

### 9.3 Reprint scenarios
**REP-01 — Print Options appears after every payment (with a skip path)**
Steps:
1. Complete a 3-payer split; observe the post-payment dialog.
2. Close it with Skip / Done without printing.
Expected: the dialog offers Master / Individual / Custom (Master preselected); skipping never alters the transaction rows or the cleared table state — printing is optional and non-blocking.

**REP-02 — Master receipt content and job count**
Steps:
1. Complete a 3-payer split ($50 Cash, $50 Card, $8.50 Mobile on GT $108.50) and choose Print Master Receipt.
2. Inspect the printed output and the transaction rows' `receiptPrinted` flags.
Expected: exactly **one** print job; the ticket contains the full itemized order (from the parent order's `items_json`), Subtotal/VAT/Grand Total, then a PAYMENT RECAP block listing all 3 payers (label, method, contribution) that sums to GT. After dispatch, every payer row for the order is marked `receiptPrinted = true`.

**REP-03 — Individual receipts: one ticket per payer with correct stubs**
Steps:
1. Choose Print Individual Receipts for the same split.
2. Check each ticket and the print queue.
Expected: **3 separate jobs**, dispatched in `payer_index` order (P1, P2, P3). Each ticket prints the same full itemized order, then a divider and a PAYMENT RECORD block showing only that payer's `Your Contribution`, `Payment Method`, and `Tip Included` (omitted when $0.00). P2's stub never contains P1 or P3 amounts.

**REP-04 — Custom selection prints only the ticked payers**
Steps:
1. Choose Custom Selection; tick Payer 1 and Payer 3 only.
2. Print Selected; then un-tick everything and attempt to print.
Expected: exactly 2 jobs (P1, P3); P2 is not printed. With zero ticked, the Print Selected action is disabled.

**REP-05 — Single (non-split) payment still shows the dialog**
Steps:
1. Settle a normal single-payer order.
Expected: the dialog appears (per decision 15) with Master selected by default and individual/custom collapsed to the one payer; the printed output is identical in content to today's receipt; the single row's `receiptPrinted` is set after dispatch.

**REP-06 — Reprints from the Transactions screen**
Steps:
1. Open Transactions; locate the split order shown as Order #X · Split (3) with payer sub-rows.
2. Click Reprint on the Payer 2 row; click Reprint Master on the group; repeat for Payer 1.
Expected: the Payer 2 reprint is one job identical to what REP-03 produced for P2 (full order + P2 stub); the master reprint matches REP-02; P1 reprint works independently. Reprints reuse the exact post-payment layout builders and never alter amounts or flags.

**REP-07 — Printer offline during a reprint**
Steps:
1. While the printer/backend is unavailable, trigger Reprint Master and a Payer reprint.
2. Restore the printer and retry.
Expected: the UI shows a warning toast and completes without blocking or corrupting state; rows are only marked `receiptPrinted` when a job actually dispatched, so the unprinted indicator remains and the later retry succeeds.

**REP-08 — WebSerial and backend/iframe produce identical content**
Steps:
1. Print the same master + individual selection once with a WebSerial printer connected, once without (backend text / hidden iframe).
2. Diff the receipts.
Expected: identical line content (modulo the ASCII-art rendering path already in use today), because both engines consume the same shared layout builders — no second, drifting copy of the stub/recap logic.

**REP-09 — Legacy single-row orders still reprint**
Steps:
1. Open a pre-feature order whose transaction row has `id = order_id` and empty payer columns.
2. Click its Reprint (and its row's normal reprint from Transactions).
Expected: it renders exactly like today's single receipt (no payer grouping, no empty stubs); the payer columns are optional and legacy rows render gracefully.

**REP-10 — Customer-copy setting applies per job**
Steps:
1. Enable `printCustomerCopy`; print Master and then Individual (3 payers).
2. Count tickets.
Expected: each job prints its merchant + customer copy pair (master: 2 tickets; individuals: 3 jobs × 2 = 6 tickets), with the existing customer-copy header/divider between copies inside each job.

---

## 10. Suggested sequencing

1. Schema + backend: orders `server_notes`, notes PATCH, transaction id decoupling,
   multi-row insert + validation, D1 worker columns.
2. Aggregation audit fixes (so nothing regresses once multiple rows appear).
3. Checkout refactor into the shared payment component (single-payer behavior
   identical to today) — land independently.
4. Split-bill UI + finalize path inside the shared component.
5. Print builders + Print Options dialog + removal of auto-print.
6. Transactions grouping + reprints.
7. Notepad component + entry points + offline queue.
8. Full test pass (`go test ./...`), manual device pass (tablet + thermal printer +
   WebSerial).
