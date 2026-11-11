/**
 * posStore.js — Real-Time POS Cart, Table Drafts, and Held Orders Store
 * Manages open tabs, per-table draft auto-saving, ticket IDs, and paused order holding/resuming.
 */

import { getSettings, updateSettings } from './api.js';
import { isAuthenticated, getToken, getWorkspaceId, getCurrentUser } from './auth.js';
import { inventoryStore } from './inventoryStore.js';

import { ws } from './ws.js';
import { settingsStore } from './settingsStore.js';
import { getSessionId, getTerminalId, isEposDevice } from './utils/cfdSession.js';
import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';

const STORAGE_KEY = 'rms_pos_state';
const CFD_BROADCAST_CHANNEL = 'rms_cfd_sync';

function buildAuthHeaders() {
  const token = safeGetStorage('rms_auth_token') || safeGetStorage('auth_token') || safeGetStorage('token');
  if (token && token !== 'undefined' && token !== 'null') {
    return { 'Authorization': `Bearer ${token}` };
  }
  return {};
}

let cfdBroadcastChannel = null;
try {
  if (typeof BroadcastChannel !== 'undefined') {
    cfdBroadcastChannel = new BroadcastChannel(CFD_BROADCAST_CHANNEL);
  }
} catch (e) {
  console.warn('[PosStore] BroadcastChannel not supported:', e);
}

// WebSocket CFD updates are coalesced to the newest cart. BroadcastChannel is
// still immediate, but sending a full cart over the socket on every individual
// "+" click saturated both the WebView and the server during fast order entry.
const CFD_WS_THROTTLE_MS = 60;
let _cfdWsTimer = null;
let _cfdWsPending = null;

function queueCfdWsMessage(eventType, payload) {
  _cfdWsPending = { eventType, payload };
  if (_cfdWsTimer) return;
  _cfdWsTimer = setTimeout(flushCfdBroadcasts, CFD_WS_THROTTLE_MS);
}

/** Send the newest queued CFD cart update immediately (used before payment/clear
 * events so a delayed cart update can never arrive after them). */
export function flushCfdBroadcasts() {
  if (_cfdWsTimer) {
    clearTimeout(_cfdWsTimer);
    _cfdWsTimer = null;
  }
  const pending = _cfdWsPending;
  _cfdWsPending = null;
  if (!pending) return;
  try {
    ws.send({ type: pending.eventType, payload: pending.payload });
  } catch (e) {
    console.warn('[PosStore] WebSocket broadcast error:', e);
  }
}

let _lastSentPolePrice = null;
let _lastBridgePolePrice = null;
let _poleDisplayDebounceTimer = null;

export function triggerDirectPoleDisplay(displayPrice) {
  const pStr = String(displayPrice || "0.00").trim() || "0.00";

  // 1. Local hardware bridge (native / smart-client shells). Call it at most
  // once per distinct amount: the shell already coalesces hardware writes.
  let bridgeSent = false;
  if (pStr === _lastBridgePolePrice) {
    bridgeSent = true;
  } else if (typeof window.__pushLocalPoleDisplay === 'function') {
    try { window.__pushLocalPoleDisplay(pStr); bridgeSent = true; } catch (_) {}
  } else if (typeof window.updatePoleDisplayPrice === 'function') {
    try { window.updatePoleDisplayPrice(pStr); bridgeSent = true; } catch (_) {}
  }
  if (bridgeSent) _lastBridgePolePrice = pStr;

  // When the native bridge handled the write, do not also hit three HTTP
  // endpoints: that duplicated every hardware write and stalled the WebView
  // under rapid "+" taps.
  if (bridgeSent) {
    _lastSentPolePrice = pStr;
    if (_poleDisplayDebounceTimer) {
      clearTimeout(_poleDisplayDebounceTimer);
      _poleDisplayDebounceTimer = null;
    }
    return;
  }

  // 2. Debounce and deduplicate network fallback requests to prevent socket
  // exhaustion during rapid clicks. Clear any pending timer BEFORE the equality
  // check so a newer price that matches the last sent one cannot leave an older
  // price queued on the display.
  if (_poleDisplayDebounceTimer) {
    clearTimeout(_poleDisplayDebounceTimer);
    _poleDisplayDebounceTimer = null;
  }
  if (pStr === _lastSentPolePrice) return;

  _poleDisplayDebounceTimer = setTimeout(() => {
    _poleDisplayDebounceTimer = null;
    if (pStr === _lastSentPolePrice) return;
    _lastSentPolePrice = pStr;

    // Hit same-origin RMS server endpoint (handled in router.go)
    try {
      fetch(`/api/v1/display?price=${encodeURIComponent(pStr)}`, {
        method: 'GET',
        cache: 'no-store'
      }).catch(() => {});
    } catch (_) {}

    for (const port of [18181, 18182]) {
      try {
        fetch(`http://127.0.0.1:${port}/display?price=${encodeURIComponent(pStr)}`, {
          mode: 'no-cors',
          cache: 'no-store'
        }).catch(() => {});
      } catch (_) {}
    }
  }, 120);
}
if (typeof window !== 'undefined') {
  window.triggerDirectPoleDisplay = triggerDirectPoleDisplay;
}

const DEFAULT_POS_STATE = {
  currentOrderNumber: 104,
  currentTable: '',
  orderType: 'WALK_IN',
  guests: 1,
  editingOrderId: null,
  activeWalkInKey: null,
  tableDrafts: {},
  cartStatus: {},
  openTabs: {},
  heldOrders: [],
  lastDispatchedCarts: {},
  // Per-table extra charges (delivery fees, packaging, custom surcharges).
  // Shape: { [tableKey]: [{ id, name, type: 'fixed'|'percent', amount }] }
  tableCharges: {},
};

class PosStore {
  constructor() {
    this.listeners = new Set();
    this.state = this._load();
    this._syncTimeout = null;
    this._isSyncing = false;
    this._pendingSyncState = null;
    this._syncQueued = false;
    this.isHydrating = true;
    this._syncFromBackendTimeout = null;
    this._activeSyncController = null;
    this._saveTimeout = null;

    ws.on('SETTINGS_UPDATED', (payload) => {
      if (payload && (payload.rms_pos_data || payload.rms_tables_data)) {
        // If this update was purely rms_pos_data from our own terminal within the last 2.5s, skip echo-resync
        if (payload.rms_pos_data && !payload.rms_tables_data && (Date.now() - (this._lastOwnSyncTime || 0) < 2500)) {
          return;
        }
        this.syncFromBackend().catch(() => {});
      }
    });

    // A bill can be created by something other than this terminal: the
    // WhatsApp assistant taking an order from a guest at a table, the KDS, or
    // another till. Previously nothing told this terminal, so the bill only
    // appeared after a staff member happened to refresh the screen — which in
    // practice meant the guest's order was on the kitchen printer and nowhere
    // else, with no bill to settle.
    //
    // Re-reading the whole active list rather than patching in the new tab is
    // deliberate: the tab shape (table label, workspace, kitchen status, VAT)
    // is derived server-side, and a hand-built local tab is how a terminal ends
    // up showing a total the guest is not actually going to be charged.
    const triggerSync = (evtName) => {
      this.syncFromBackend(true).catch((err) => {
        console.warn(`[PosStore] ${evtName} re-sync failed:`, err);
      });
    };

    ws.on('ORDER_CREATED', () => triggerSync('ORDER_CREATED'));
    ws.on('ORDER_STATUS_CHANGED', () => triggerSync('ORDER_STATUS_CHANGED'));
    ws.on('TRANSACTION_RECORDED', () => triggerSync('TRANSACTION_RECORDED'));
    ws.on('SUBTICKET_UPDATED', () => triggerSync('SUBTICKET_UPDATED'));
  }

  async syncFromBackend(immediate = false) {
    if (!isAuthenticated() || !getToken()) {
      this.isHydrating = false;
      return;
    }

    if (this._syncFromBackendTimeout) {
      clearTimeout(this._syncFromBackendTimeout);
    }

    const delay = immediate ? 0 : 60;
    return new Promise((resolve) => {
      this._syncFromBackendTimeout = setTimeout(async () => {
        if (this._activeSyncController) {
          this._activeSyncController.abort();
        }
        this._activeSyncController = new AbortController();
        const signal = this._activeSyncController.signal;

        try {
          // 1. Fetch active orders from backend
          const ordersRes = await fetch(`/api/v1/orders/active?_t=${Date.now()}`, {
            headers: { 'Authorization': `Bearer ${getToken()}`, 'Cache-Control': 'no-cache, no-store, must-revalidate' },
            cache: 'no-store',
            signal
          });
          if (ordersRes.ok) {
            const data = await ordersRes.json();
            if (data && Array.isArray(data.orders)) {
              const newOpenTabs = {};
              data.orders.forEach(o => {
                // Helper: resolve a human-readable table label from any table_id format
                const resolveTableLabel = (tableId, fallbackLabel) => {
                  if (fallbackLabel) return fallbackLabel; // Backend already resolved it
                  if (!tableId) return 'Unknown';
                  const isWalkIn = String(tableId).toLowerCase().startsWith('walk-in') || tableId === 'Takeout';
                  if (isWalkIn) return tableId;
                  if (window.tableStore) {
                    // Try 1: exact UUID match (e.g. "mu2wctfs")
                    let tbl = window.tableStore.getTableById(tableId);
                    // Try 2: tbl_XX format (e.g. tableId was "3" → "tbl_03")
                    if (!tbl) {
                      const asNum = parseInt(tableId, 10);
                      if (!isNaN(asNum)) {
                        tbl = window.tableStore.getTableById(`tbl_${String(asNum).padStart(2, '0')}`)
                           || window.tableStore.getTableByNumber(asNum);
                      }
                    }
                    // Try 3: strip tbl_0* prefix and look up as number
                    if (!tbl) {
                      const stripped = tableId.replace(/^tbl_0*/, '');
                      const strippedNum = parseInt(stripped, 10);
                      if (!isNaN(strippedNum)) {
                        tbl = window.tableStore.getTableByNumber(strippedNum);
                      }
                    }
                    if (tbl) return `Table ${String(tbl.tableNumber).padStart(2, '0')}`;
                  }
                  // Final fallback: if it looks like a number, format it nicely
                  const numericId = parseInt(tableId, 10);
                  if (!isNaN(numericId)) return `Table ${String(numericId).padStart(2, '0')}`;
                  // Completely unknown format — show it as-is but warn in console
                  console.warn('[PosStore] Could not resolve table label for table_id:', tableId);
                  return `Table ${tableId}`;
                };

                // Resolve the display table key: prefer numeric/padded format over UUID
                const resolveTableKey = (tableId) => {
                  if (!tableId) return '';
                  const isWalkIn = String(tableId).toLowerCase().startsWith('walk-in') || tableId === 'Takeout';
                  if (isWalkIn) return tableId;
                  if (window.tableStore) {
                    let tbl = window.tableStore.getTableById(tableId);
                    if (!tbl) {
                      const n = parseInt(tableId, 10);
                      if (!isNaN(n)) tbl = window.tableStore.getTableByNumber(n);
                    }
                    if (!tbl) {
                      const stripped = tableId.replace(/^tbl_0*/, '');
                      const n2 = parseInt(stripped, 10);
                      if (!isNaN(n2)) tbl = window.tableStore.getTableByNumber(n2);
                    }
                    if (tbl) return String(tbl.tableNumber).padStart(2, '0');
                  }
                  // Strip tbl_0* prefix as a last resort
                  return tableId.replace(/^tbl_0*/, '');
                };

                const resolvedLabel = resolveTableLabel(o.table_id, o.table_label);
                const resolvedKey = resolveTableKey(o.table_id) || (o.order_type === 'DELIVERY' ? (o.table_label || 'Delivery') : (o.order_type === 'WALK_IN' ? (o.table_label || 'Takeout') : ''));

                newOpenTabs[o.order_id] = {
                  table: resolvedKey,
                  tableName: resolvedLabel,
                  guests: o.guests || 1,
                  waiter: o.waiter_name || 'Staff',
                  orderNumber: o.order_number,
                  orderId: o.order_id,
                  openedAt: new Date(o.created_at).getTime(),
                  cart: (o.items || []).map(i => ({
                    item: { id: i.item_id, name: i.name, price: i.unit_price, sellingPrice: i.unit_price, entity: i.entity_id },
                    qty: i.quantity,
                    notes: i.notes,
                    kitchen_status: 'dispatched'
                  })),
                  subTickets: o.sub_tickets || [],
                  extraCharges: o.extra_charges || [],
                  extraChargesTotal: o.extra_charges_total || 0,
                  subtotal: o.subtotal,
                  tax: o.tax,
                  total: o.total,
                  serverNotes: o.server_notes || '',
                  workspaceId: o.workspace_id,
                  orderType: o.order_type,
                  source: o.source || '',
                  isPaid: !!o.is_paid
                };
              });
              this.state.openTabs = newOpenTabs;
            }
          } else {
            console.warn('[PosStore] Failed to fetch active orders:', await ordersRes.text());
          }

      // 2. Fetch other settings (heldOrders, etc.)
      const settings = await getSettings();
      if (settings && settings.rms_pos_data) {
        const parsed = typeof settings.rms_pos_data === 'string'
          ? JSON.parse(settings.rms_pos_data)
          : settings.rms_pos_data;
        if (parsed && typeof parsed === 'object') {
          if (parsed.currentOrderNumber && parsed.currentOrderNumber > (this.state.currentOrderNumber || 0)) {
            this.state.currentOrderNumber = parsed.currentOrderNumber;
          }
          if (parsed.tableDrafts && typeof parsed.tableDrafts === 'object') {
            const sanitizedDrafts = {};
            for (const [key, cart] of Object.entries(parsed.tableDrafts)) {
              if (Array.isArray(cart) && cart.every(c => c.item && c.item.id)) {
                sanitizedDrafts[key] = cart;
              }
            }
            this.state.tableDrafts = { ...sanitizedDrafts, ...this.state.tableDrafts };
          }
          if (parsed.cartStatus && typeof parsed.cartStatus === 'object') {
            this.state.cartStatus = { ...this.state.cartStatus, ...parsed.cartStatus };
          }
          if (Array.isArray(parsed.heldOrders)) {
            const ONE_DAY = 24 * 60 * 60 * 1000;
            const existingHeldMap = new Map(this.state.heldOrders.map(h => [h.id, h]));
            
            parsed.heldOrders.forEach(h => {
              const localH = existingHeldMap.get(h.id);
              if (!localH) {
                if (!h.deleted || (Date.now() - (h.deletedAt || 0) < ONE_DAY)) {
                  this.state.heldOrders.push(h);
                }
              } else {
                if (h.deleted && !localH.deleted) {
                  localH.deleted = true;
                  localH.deletedAt = h.deletedAt || Date.now();
                }
              }
            });
            this.state.heldOrders = this.state.heldOrders.filter(h => !h.deleted || (Date.now() - (h.deletedAt || 0) < ONE_DAY));
          }
        }
      }
      if (typeof localStorage !== 'undefined') {
        safeSetStorage(STORAGE_KEY, JSON.stringify(this.state));
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        return; // Silently ignore aborts
      }
      console.warn('[PosStore] Failed to sync POS state from backend settings:', err);
    } finally {
      this.isHydrating = false;
      this.listeners.forEach(cb => {
        try { cb(this.state); } catch (e) { console.error(e); }
      });
      resolve();
    }
  }, delay);
});
  }

  async _syncToBackend(state, immediate = false) {
    if (!isAuthenticated() || !getToken() || !state) return;
    
    // Always keep the latest state to sync
    this._pendingSyncState = state;
    
    if (this._syncTimeout) {
      clearTimeout(this._syncTimeout);
      this._syncTimeout = null;
    }
    
    const doSync = async () => {
       if (this._isSyncing) {
          this._syncQueued = true;
          return;
       }
       this._isSyncing = true;
       const stateToSync = this._pendingSyncState || this.state;
       this._pendingSyncState = null;
       
       if (!stateToSync) {
         this._isSyncing = false;
         return;
       }

              try { 
         const syncDrafts = { ...stateToSync.tableDrafts };
         const syncStatuses = { ...stateToSync.cartStatus };

         if (stateToSync.orderType === 'WALK_IN' && stateToSync.currentTable) {
           delete syncDrafts[stateToSync.currentTable];
           delete syncStatuses[stateToSync.currentTable];
         }

         Object.keys(syncDrafts).forEach(k => {
           if (k.toLowerCase().startsWith('walk-in') || k.toLowerCase().startsWith('takeout')) {
              delete syncDrafts[k];
              delete syncStatuses[k];
           }
         });

         this._lastOwnSyncTime = Date.now();
         await updateSettings({ 
           rms_pos_data: JSON.stringify({ 
             currentOrderNumber: stateToSync.currentOrderNumber, 
             currentTable: stateToSync.currentTable, 
             orderType: stateToSync.orderType, 
             guests: stateToSync.guests, 
             editingOrderId: stateToSync.editingOrderId, 
             tableDrafts: syncDrafts, 
             cartStatus: syncStatuses, 
             heldOrders: stateToSync.heldOrders 
           }) 
         }); 
       } catch (err) {
         console.warn('[PosStore] Failed to sync POS state to backend settings:', err);
       } finally {
         this._isSyncing = false;
         if (this._syncQueued) {
           this._syncQueued = false;
           this._syncToBackend(this._pendingSyncState || this.state, false);
         }
       }
    };

    if (immediate) {
       await doSync();
    } else {
       this._syncTimeout = setTimeout(doSync, 400);
    }
  }

  _load() {
    if (typeof localStorage === 'undefined') {
      return JSON.parse(JSON.stringify(DEFAULT_POS_STATE));
    }
    try {
      const data = safeGetStorage(STORAGE_KEY);
      if (!data || data === 'undefined' || data === 'null') {
        this._save(DEFAULT_POS_STATE);
        return JSON.parse(JSON.stringify(DEFAULT_POS_STATE));
      }
      const parsed = JSON.parse(data);
        if (parsed && typeof parsed === 'object') {
          // Sanitize table drafts to prevent crashes from malformed items
          const rawDrafts = (parsed.tableDrafts && typeof parsed.tableDrafts === 'object') ? parsed.tableDrafts : DEFAULT_POS_STATE.tableDrafts;
          const sanitizedDrafts = {};
          for (const [key, cart] of Object.entries(rawDrafts)) {
            if (Array.isArray(cart)) {
              const validItems = cart.filter(c => c && c.item && c.item.id);
              if (validItems.length > 0) {
                sanitizedDrafts[key] = validItems;
              }
            }
          }

          return {
            currentOrderNumber: Number(parsed.currentOrderNumber) || DEFAULT_POS_STATE.currentOrderNumber,
            currentTable: String(parsed.currentTable || DEFAULT_POS_STATE.currentTable),
            orderType: parsed.orderType || DEFAULT_POS_STATE.orderType,
            guests: Number(parsed.guests) || DEFAULT_POS_STATE.guests,
            tableDrafts: sanitizedDrafts,
            rejectedOrders: Array.isArray(parsed.rejectedOrders) ? parsed.rejectedOrders : [],
            cartStatus: (parsed.cartStatus && typeof parsed.cartStatus === 'object') ? parsed.cartStatus : DEFAULT_POS_STATE.cartStatus,
            openTabs: (parsed.openTabs && typeof parsed.openTabs === 'object') ? parsed.openTabs : DEFAULT_POS_STATE.openTabs,
            heldOrders: Array.isArray(parsed.heldOrders) ? parsed.heldOrders : DEFAULT_POS_STATE.heldOrders,
            lastDispatchedCarts: (parsed.lastDispatchedCarts && typeof parsed.lastDispatchedCarts === 'object') ? parsed.lastDispatchedCarts : DEFAULT_POS_STATE.lastDispatchedCarts,
          };
        }
    } catch (e) {
      console.warn('[PosStore] Corrupted state detected, resetting to defaults:', e);
      try { safeRemoveStorage(STORAGE_KEY); } catch (_) {}
    }
    this._save(DEFAULT_POS_STATE);
    return JSON.parse(JSON.stringify(DEFAULT_POS_STATE));
  }

  _save(state = this.state, immediate = false) {
    if (!state) return Promise.resolve();
    try {
      if (typeof localStorage !== 'undefined') {
        if (immediate) {
          if (this._saveTimeout) { clearTimeout(this._saveTimeout); this._saveTimeout = null; }
          safeSetStorage(STORAGE_KEY, JSON.stringify(state));
        } else {
          if (this._saveTimeout) clearTimeout(this._saveTimeout);
          this._saveTimeout = setTimeout(() => {
            safeSetStorage(STORAGE_KEY, JSON.stringify(this.state));
          }, 500);
        }
      }
      return this._syncToBackend(state, immediate);
    } catch (e) {
      console.error('[PosStore] Error saving pos store', e);
      return Promise.resolve();
    }
  }

  _broadcastCFDUpdate(eventType = 'CFD_CART_UPDATE', extra = {}) {
    try {
      const tableId = this.getCurrentTable();
      const items = this.getCurrentCart();
      const orderNumber = this.getCurrentDisplayOrderNumber();
      const orderType = this.getOrderType();
      const server = this.getServer();
      // Include workspace so hardware clients (pole display) can filter by workspace
      const workspace = (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || '';

      let taxRate = 0;
      let taxInclusive = false;
      try {
        taxRate = Number(settingsStore.getTaxRate()) || 0;
        taxInclusive = !!settingsStore.isTaxInclusive();
      } catch (_) { /* settings not ready: fall back to no VAT */ }

      const totals = window.calculateCartTotals(items, null, taxRate, taxInclusive);
      const subtotal = totals.subtotal;
      // Amount due (subtotal - discounts + VAT) — what the rear LED / CFD must show.
      const grandTotal = totals.total;

      // terminalId is the pairing key: the CFD window launched from THIS register only
      // accepts broadcasts carrying this exact value, so a colleague's cart on another
      // device can never take over this customer display.
      // sessionId (operator + terminal) is kept for display labelling and for the
      // rarer case of two operators sharing one terminal.
      // deviceId IS the terminal id — one browser/WebView profile == one register.
      const terminalId = getTerminalId();
      const sessionId = getSessionId();
      const isEpos = isEposDevice();

      const payload = {
        terminalId,
        terminal_id: terminalId,
        sessionId,
        serverStaffId: server?.id,
        tableId,
        orderNumber,
        items,
        subtotal,
        total: grandTotal,
        orderType,
        workspace,
        serverName: server?.name,
        cartStatus: this.getCartStatus(tableId),
        timestamp: Date.now(),
        deviceId: terminalId,
        isEpos: isEpos,
        is_epos: isEpos,
        ...extra
      };

      if (cfdBroadcastChannel) {
        try {
          cfdBroadcastChannel.postMessage({ type: eventType, payload });
        } catch (e) {
          console.warn('[PosStore] Broadcast postMessage error:', e);
        }
      }

      // Direct local update for RMS-Client.exe hardware pole display (zero latency, instant on local PC, zero tunnel)
      const displayPrice = (typeof grandTotal === 'number' && grandTotal > 0)
        ? grandTotal.toFixed(2)
        : (items && items.length === 0 ? "0.00" : String(grandTotal || "0.00"));
      triggerDirectPoleDisplay(displayPrice);

      // Broadcast to backend via WebSocket for hardware kiosk (pole display) clients.
      // Cart updates are coalesced; other event types must be delivered immediately.
      try {
        if (eventType === 'CFD_CART_UPDATE' || eventType === 'CART_UPDATED') {
          queueCfdWsMessage(eventType, payload);
        } else {
          ws.send({ type: eventType, payload });
        }
      } catch (e) {
        console.warn('[PosStore] WebSocket broadcast error:', e);
      }
    } catch (err) {
      // Never let a display-side failure escape into a cart or login operation.
      console.warn('[PosStore] CFD broadcast aborted:', err);
    }
  }

  /**
   * Grand total due for a cart: (subtotal - line discounts) + VAT.
   * Mirrors the POS cart's Total row so every display (rear LED, CFD) shows the
   * exact amount the customer pays, e.g. 272.00 + 5% VAT = 285.60.
   */
  computeGrandTotal(items) {
    const cart = Array.isArray(items) ? items : [];
    let taxRate = 0;
    let taxInclusive = false;
    try {
      taxRate = Number(settingsStore.getTaxRate()) || 0;
      taxInclusive = !!settingsStore.isTaxInclusive();
    } catch (_) { /* settings not ready: fall back to no VAT */ }
    
    const totals = window.calculateCartTotals(cart, null, taxRate, taxInclusive);
    return totals.total;
  }

  /* ── Logout guard helpers ───────────────────────────────────────────── */

  _orderCartValue(cart) {
    if (!Array.isArray(cart)) return 0;
    return cart.reduce((sum, c) => {
      const price = c.item?.sellingPrice || c.item?.price || c.price || 0;
      return sum + (price * (c.qty || c.quantity || 1)) - (c.discount || 0);
    }, 0);
  }

  _isLiveOrderRecord(rec, cart) {
    if (!rec || rec.deleted) return false;
    const status = String(rec.status || rec.orderStatus || '').toUpperCase();
    if (['PAID', 'CANCELLED', 'CANCELED', 'REJECTED', 'COMPLETED', 'VOID', 'VOIDED', 'SETTLED', 'CLOSED'].includes(status)) return false;
    return Array.isArray(cart) && cart.length > 0 && this._orderCartValue(cart) > 0;
  }

  _belongsToCurrentSession(rec) {
    // Workspace
    const currentWs = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
    let recWs = rec.workspaceId || '';
    if (recWs === '') recWs = 'RESTAURANT';
    const wsOk = currentWs === '' ? (recWs === 'RESTAURANT' || recWs === 'BAR_GRILL') : recWs === currentWs;
    if (!wsOk) return false;
    
    const user = getCurrentUser() || {};
    // If user is superadmin/admin, they are responsible for everything in the workspace
    if (user.role === 'SUPERADMIN' || user.role === 'ADMIN') return true;

    // Staff: legacy records without an owner are treated as the current user's.
    const owner = rec.serverStaffId || rec.staffId;
    if (!owner || owner === 'unknown') {
      const waiterName = String(rec.waiter || '').trim().toLowerCase();
      if (waiterName && waiterName !== 'staff') {
        const me = String(this.state.activeServer?.name || user.name || '').trim().toLowerCase();
        if (me && waiterName !== me) return false;
      }
      return true;
    }
    const ids = [user.sub, user.id, user.user_id, this.state.activeServer?.id].filter(Boolean).map(String);
    return ids.length === 0 || ids.includes(String(owner));
  }

  /**
   * Counts the bills that should block a staff logout: only LIVE (not paid /
   * cancelled / rejected / completed / deleted), NON-EMPTY (>=1 line, total > 0)
   * orders owned by the current staff member in the current workspace.
   */
  getLogoutBlockers() {
    const pendingCount = Object.values(this.state.openTabs || {}).filter(tab => {
      if (!tab || tab.orderType === 'WALK_IN') return false;
      const cart = Array.isArray(tab.cart) ? tab.cart : (Array.isArray(tab) ? tab : []);
      return this._isLiveOrderRecord(tab, cart) && this._belongsToCurrentSession(tab);
    }).length;

    const heldCount = (Array.isArray(this.state.heldOrders) ? this.state.heldOrders : []).filter(h =>
      this._isLiveOrderRecord(h, h && h.cart) && this._belongsToCurrentSession(h)
    ).length;

    return { pendingCount, heldCount };
  }

  /**
   * Physically removes zero-item / zero-value ghost records from the local
   * open-tab and held-order collections. Soft-deleted held orders are left as
   * sync tombstones (they are already ignored by every counter).
   * @returns {boolean} true if anything was removed
   */
  purgeEmptyOrders(persist = true) {
    let changed = false;
    if (this.state.openTabs) {
      for (const key of Object.keys(this.state.openTabs)) {
        const tab = this.state.openTabs[key];
        const cart = Array.isArray(tab?.cart) ? tab.cart : (Array.isArray(tab) ? tab : []);
        if (!tab || cart.length === 0 || this._orderCartValue(cart) <= 0) {
          delete this.state.openTabs[key];
          changed = true;
        }
      }
    }
    if (Array.isArray(this.state.heldOrders)) {
      const before = this.state.heldOrders.length;
      this.state.heldOrders = this.state.heldOrders.filter(h => h.deleted || (Array.isArray(h.cart) && h.cart.length > 0));
      if (this.state.heldOrders.length !== before) changed = true;
    }
    if (changed && persist) this._save(this.state, true);
    return changed;
  }

  /**
 * Announce a completed payment to the customer display(s) of THIS terminal only.
   * Tagged with terminalId so another register's CFD ignores it and keeps its own
   * on-screen order.
   */
  broadcastPaymentSuccess(payload) {
    if (!cfdBroadcastChannel) return;
    const tagged = {
      ...payload,
      terminalId: getTerminalId(),
      sessionId: getSessionId(),
      workspace: (typeof getWorkspaceId === 'function' ? (getWorkspaceId() || '') : ''),
    };
    try {
      cfdBroadcastChannel.postMessage({ type: 'CFD_PAYMENT_SUCCESS', payload: tagged });
    } catch (e) {
      console.warn('[PosStore] Broadcast payment success error:', e);
    }
    triggerDirectPoleDisplay("0.00");
  }

  _notify(eventType = 'CFD_CART_UPDATE', extra = {}, immediate = false) {
    this._save(this.state, immediate);
    // Broadcasting to the customer display is a side effect. If it throws (a bad
    // payload, a missing helper, a closed socket) the cart operation itself must
    // still succeed — otherwise a display bug would block login and ordering.
    try {
      this._broadcastCFDUpdate(eventType, extra);
    } catch (err) {
      console.warn('[PosStore] CFD broadcast failed (cart unaffected):', err);
    }
    if (this.isHydrating) return;
    this.listeners.forEach(cb => {
      try { cb(this.state); } catch (err) { console.error(err); }
    });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState() {
    return this.state;
  }

  getCurrentOrderNumber() {
    return this.state.currentOrderNumber || 101;
  }

  /** Canonical alphanumeric order number for display (matches KDS, receipts, tickets). */
  getCurrentDisplayOrderNumber() {
    let id = this.state.editingOrderId;
    if (!id) {
      try { id = this.getSettleData(this.getCurrentTable())?.orderId; } catch { id = null; }
    }
    return id ? String(id).substring(0, 6).toUpperCase() : 'NEW';
  }

  consumeOrderNumber() {
    const current = this.state.currentOrderNumber || 101;
    this.state.currentOrderNumber = current + 1;
    this._notify(undefined, undefined, true);
    return current;
  }

  getCurrentTable() {
    return this.state.currentTable || '12';
  }

  getGuests() {
    return this.state.guests || 2;
  }

  getOrderType() {
    const raw = this.state.orderType || this.state._orderType;
    if (raw === 'WALK_IN') return 'WALK_IN';
    if (raw === 'DINE_IN') return 'DINE_IN';
    if (raw === 'DELIVERY') return 'DELIVERY';
    const table = String(this.getCurrentTable());
    if (table.startsWith('Delivery')) return 'DELIVERY';
    return (table.startsWith('Walk-in') || table === 'Takeout') ? 'WALK_IN' : 'DINE_IN';
  }

  setOrderType(type, immediate = false) {
    const normalized = (type === 'WALK_IN' || type === 'DELIVERY') ? type : 'DINE_IN';
    this.state.orderType = normalized;
    this.state._orderType = normalized;
    this._notify(undefined, undefined, immediate);
  }

  /**
   * Returns table context metadata set by the Tables module.
   */
  getTableContext() {
    return {
      tableName: this.state._tableName || null,
      serverName: this.state._serverName || null,
      orderType: this.getOrderType(),
      tableId: this.state._tableId || null,
    };
  }

  setGuests(count) {
    this.state.guests = Math.max(1, Number(count) || 1);
    this._notify();
  }

  // ── Extra Charges (delivery fees, packaging, custom surcharges) ──────────
  // All extra charges are VAT-exempt and stored per-table draft key.

  /**
   * Returns the list of extra charges for a given table key.
   * @param {string} [table] — defaults to getCurrentTable()
   * @returns {{ id: string, name: string, type: 'fixed'|'percent', amount: number }[]}
   */
  getExtraCharges(table) {
    const tbl = table || this.getCurrentTable();
    if (!this.state.tableCharges) this.state.tableCharges = {};
    return this.state.tableCharges[tbl] || [];
  }

  /**
   * Adds a charge to the current table's extra charges list.
   * @param {string} [table]
   * @param {{ id?: string, name: string, type: 'fixed'|'percent', amount: number }} charge
   */
  addExtraCharge(table, charge) {
    const tbl = table || this.getCurrentTable();
    if (!this.state.tableCharges) this.state.tableCharges = {};
    if (!this.state.tableCharges[tbl]) this.state.tableCharges[tbl] = [];
    const id = charge.id || `charge_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    this.state.tableCharges[tbl].push({ ...charge, id });
    this._notify();
  }

  /**
   * Replaces the whole extra-charges list for a table key.
   * Used by the checkout modal (delivery fee / rider charge) and by the
   * delivery order-type toggle when the default delivery fee is applied.
   * @param {string} [table]
   * @param {{ id?: string, name: string, type?: 'fixed'|'percent', amount: number }[]} charges
   */
  setExtraCharges(table, charges) {
    const tbl = table || this.getCurrentTable();
    if (!this.state.tableCharges) this.state.tableCharges = {};
    this.state.tableCharges[tbl] = (Array.isArray(charges) ? charges : [])
      .filter(c => c && c.name)
      .map((c, i) => ({
        id: c.id || `charge_${Date.now()}_${i}`,
        name: String(c.name),
        type: c.type === 'percent' ? 'percent' : 'fixed',
        amount: Number(c.amount) || 0
      }));
    this._notify();
  }

  /**
   * Removes a specific charge by its id from the table's list.
   * @param {string} [table]
   * @param {string} chargeId
   */
  removeExtraCharge(table, chargeId) {
    const tbl = table || this.getCurrentTable();
    if (!this.state.tableCharges?.[tbl]) return;
    this.state.tableCharges[tbl] = this.state.tableCharges[tbl].filter(c => c.id !== chargeId);
    this._notify();
  }

  /**
   * Clears all extra charges for a table (called on checkout, table release, workspace wipe).
   * @param {string} [table]
   */
  clearExtraCharges(table) {
    const tbl = table || this.getCurrentTable();
    if (!this.state.tableCharges) this.state.tableCharges = {};
    this.state.tableCharges[tbl] = [];
    this._notify();
  }

  getCurrentCart() {
    const tbl = this.getCurrentTable();
    return this.state.tableDrafts[tbl] || [];
  }

  updateCurrentCart(cart) {
    const tbl = this.getCurrentTable();
    this.state.tableDrafts[tbl] = Array.isArray(cart) ? cart : [];
    if (this.getCartStatus(tbl) === 'dispatched') {
      const dispatchedCart = this.state.lastDispatchedCarts?.[tbl];
      const isDirty = !dispatchedCart || !this._isCartEqual(cart, dispatchedCart);
      if (isDirty) {
        // Set the status directly: setCartStatus() notifies, which would cause a
        // second full store notification/render for the same click.
        if (!this.state.cartStatus) this.state.cartStatus = {};
        this.state.cartStatus[tbl] = 'dirty';
      }
    }
    this._notify();
  }

  _isCartEqual(cartA, cartB) {
    if (!cartA || !cartB) return false;
    if (cartA.length !== cartB.length) return false;
    for (let i = 0; i < cartA.length; i++) {
      const a = cartA[i], b = cartB[i];
      if (a.item?.id !== b.item?.id) return false;
      if (a.qty !== b.qty) return false;
      if (a.notes !== b.notes) return false;
    }
    return true;
  }

  addToCart(item) {
    if (!item) return false;

    // Strict availability guard before anything is added to the cart. Compare against the
    // freshest stock snapshot (a cart copy can go stale once another terminal sells units)
    // and block when the cart already holds every available unit.
    const liveItem = inventoryStore.getById(item.id) || item;
    const available = (typeof liveItem.quantity === 'number' && !Number.isNaN(liveItem.quantity))
      ? liveItem.quantity
      : null;
    if (available !== null) {
      const existingInCart = this.getCurrentCart().find((c) => c.item.id === item.id);
      const currentCartQty = existingInCart ? (Number(existingInCart.qty) || 0) : 0;
      if (currentCartQty >= available) {
        if (available <= 0) {
          window.showToast(`Item "${item.name}" is out of stock!`, 'error');
        } else {
          window.showToast('Insufficient inventory available.', 'error');
        }
        return false; // Block the addition
      }
    }

    const cart = this.getCurrentCart();
    const existing = cart.find((c) => c.item.id === item.id);
    let newCart;
    if (existing) {
      newCart = cart.map((c) =>
        c.item.id === item.id ? { ...c, qty: c.qty + 1 } : c
      );
    } else {
      newCart = [...cart, { item, qty: 1, notes: '', kitchen_status: 'PENDING_PRINT' }];
    }
    this.updateCurrentCart(newCart);
    return true;
  }

  setItemQty(itemId, quantity) {
    if (!itemId) return false;
    const targetQty = parseInt(quantity, 10);
    if (isNaN(targetQty) || targetQty <= 0) {
      this.removeFromCart(itemId);
      return true;
    }

    const liveItem = inventoryStore.getById(itemId);
    const available = (liveItem && typeof liveItem.quantity === 'number' && !Number.isNaN(liveItem.quantity))
      ? liveItem.quantity
      : null;

    let finalQty = targetQty;
    if (available !== null && available >= 0 && targetQty > available) {
      finalQty = available;
      if (typeof window.showToast === 'function') {
        window.showToast(`Quantity capped to maximum available stock (${available})`, 'warning');
      }
    }

    if (finalQty <= 0) {
      if (typeof window.showToast === 'function') {
        window.showToast('Item is out of stock', 'error');
      }
      this.removeFromCart(itemId);
      return false;
    }

    const cart = this.getCurrentCart();
    const existing = cart.find(c => String(c.item.id) === String(itemId));
    let newCart;
    if (existing) {
      newCart = cart.map(c =>
        String(c.item.id) === String(itemId) ? { ...c, qty: finalQty } : c
      );
    } else {
      const item = liveItem || { id: itemId };
      newCart = [...cart, { item, qty: finalQty, notes: '', kitchen_status: 'PENDING_PRINT' }];
    }
    this.updateCurrentCart(newCart);
    return true;
  }

  decrementItem(itemId) {
    const cart = this.getCurrentCart();
    const existing = cart.find(c => c.item.id === itemId);
    if (!existing) return;
    
    let newCart;
    if (existing.qty <= 1) {
      newCart = cart.filter(c => c.item.id !== itemId);
    } else {
      newCart = cart.map((c) =>
        c.item.id === itemId ? { ...c, qty: c.qty - 1 } : c
      );
    }
    this.updateCurrentCart(newCart);
  }

  removeFromCart(itemId) {
    const cart = this.getCurrentCart();
    const newCart = cart.filter((c) => c.item.id !== itemId);
    this.updateCurrentCart(newCart);
  }

  switchTable(newTable) {
    if (!newTable) return;
    const cleanTable = String(newTable).replace(/^tbl_0*/, '');
    if (cleanTable !== this.state.currentTable) {
      this.state.editingOrderId = null;
    }
    this.state.currentTable = cleanTable;
    
    const isTakeout = cleanTable === 'Takeout' || cleanTable.startsWith('Walk-in');
    const isDelivery = cleanTable.startsWith('Delivery');

    if (isTakeout && cleanTable.startsWith('Walk-in')) {
      this.state.activeWalkInKey = cleanTable;
    } else if (isDelivery) {
      this.state.activeDeliveryKey = cleanTable;
    } else if (!isTakeout && !isDelivery) {
      this.state.lastDineInTable = cleanTable;
    }
    
    // Multi-strategy table lookup: try UUID → tbl_XX → numeric
    if (window.tableStore && !isTakeout && !isDelivery) {
      const currentWs = this.state.orderWorkspace || (typeof getWorkspaceId === 'function' ? getWorkspaceId() : null);
      let tbl = window.tableStore.getTableById(cleanTable); // exact UUID match
      if (tbl && currentWs && (tbl.workspace_id || tbl.workspaceId) && (tbl.workspace_id || tbl.workspaceId) !== currentWs) {
        tbl = window.tableStore.getTableByNumber(tbl.tableNumber, currentWs);
      }
      if (!tbl) {
        const n = parseInt(cleanTable, 10);
        if (!isNaN(n)) {
          tbl = window.tableStore.getTableByNumber(n, currentWs)
             || window.tableStore.getTableById(`tbl_${String(n).padStart(2, '0')}`);
        }
      }
      if (tbl) {
        this.state._tableId = tbl.id;
        this.state._tableName = `Table ${String(tbl.tableNumber).padStart(2, '0')}`;
      } else {
        // Fallback: if cleanTable is numeric, pad it; else use as-is
        const n = parseInt(cleanTable, 10);
        this.state._tableName = `Table ${!isNaN(n) ? String(n).padStart(2, '0') : cleanTable}`;
      }
    } else {
      this.state._tableName = isTakeout ? 'Walk-in' : cleanTable;
    }

    this.setOrderType(isDelivery ? 'DELIVERY' : (isTakeout ? 'WALK_IN' : 'DINE_IN'));
    if (isDelivery) {
      // The pseudo table is never resolved by tableStore, so the header would
      // otherwise read "Table Delivery-123456" instead of the order type.
      this.state._tableName = 'Delivery';
    }

    if (!this.state.tableDrafts[cleanTable]) {
      this.state.tableDrafts[cleanTable] = this.state.tableDrafts[newTable] || [];
    }
    this._notify();
    return this.getCurrentCart();

  }

  holdCurrentOrder(customerName = '') {
    let tbl = this.getCurrentTable();
    const cart = this.getCurrentCart();
    if (!cart || cart.length === 0) return null;

    if (String(tbl).startsWith('Walk-in') && customerName.trim() === '') {
      tbl = 'Takeout';
    }

    let taxRate = 5;
    let taxInclusive = false;
    try {
      taxRate = Number(settingsStore.getTaxRate()) || 5;
      taxInclusive = !!settingsStore.isTaxInclusive();
    } catch(_) {}
    const totals = window.calculateCartTotals(cart, null, taxRate, taxInclusive);
    const total = totals.total;

    const heldItem = {
      id: `hold_${Date.now()}_${Math.floor(Math.random()*10000)}`,
      orderNumber: this.getCurrentOrderNumber(),
      table: tbl,
      guests: this.getGuests(),
      customerName: customerName.trim() || `Table ${tbl}`,
      time: 'Just now',
      timestamp: Date.now(),
      cart: JSON.parse(JSON.stringify(cart)),
      total,
      workspaceId: (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || 'RESTAURANT',
      serverStaffId: this.getServer()?.id || ''
    };

    if (!Array.isArray(this.state.heldOrders)) {
      this.state.heldOrders = [];
    }

    this.state.heldOrders.unshift(heldItem);
    this.state.tableDrafts[tbl] = [];
    
    // Auto-advance to a new Walk-in session if we just held a Walk-in
    if (String(tbl).startsWith('Walk-in')) {
      const uniqueId = `Walk-in-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 1000)}`;
      this.state.currentTable = uniqueId;
      this.state.activeWalkInKey = uniqueId;
      this.state.tableDrafts[uniqueId] = [];
      if (this.state.cartStatus) this.state.cartStatus[uniqueId] = 'new';
      this.state.currentOrderNumber = (this.state.currentOrderNumber || 101) + 1;
    }

    this._notify(undefined, undefined, true);
    return heldItem;
  }

  resumeOrder(heldId) {
    if (!Array.isArray(this.state.heldOrders)) return null;
    const idx = this.state.heldOrders.findIndex(h => h.id === heldId);
    if (idx === -1) return null;
    
    const held = JSON.parse(JSON.stringify(this.state.heldOrders[idx]));
    this.state.heldOrders[idx].deleted = true;
    this.state.heldOrders[idx].deletedAt = Date.now();
    this.state.currentTable = held.table || '12';
    this.state.guests = held.guests || 2;
    if (held.orderNumber) {
      this.state.currentOrderNumber = held.orderNumber;
    }
    this.state.tableDrafts[this.state.currentTable] = held.cart || [];
    
    this._notify(undefined, undefined, true);
    return held;
  }

  deleteHeldOrder(heldId) {
    if (!Array.isArray(this.state.heldOrders)) return;
    const idx = this.state.heldOrders.findIndex(h => h.id === heldId);
    if (idx !== -1) {
      this.state.heldOrders[idx].deleted = true;
      this.state.heldOrders[idx].deletedAt = Date.now();
    }
    this._notify(undefined, undefined, true);
  }

  getHeldCount() {
    return this.getHeldOrdersList().length;
  }

  getHeldOrdersList() {
    if (!Array.isArray(this.state.heldOrders)) return [];
    const currentWs = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
    return this.state.heldOrders.filter(h => {
      if (h.deleted) return false;
      if (!h.cart || h.cart.length === 0) return false;
      let hWs = h.workspaceId || '';
      if (hWs === '') hWs = 'RESTAURANT';
      if (currentWs === '') return hWs === 'RESTAURANT' || hWs === 'BAR_GRILL';
      return hWs === currentWs;
    });
  }

  /**
   * Initializes a fresh order cycle:
   * 1. Increments Order Number (e.g. #102 -> #103)
   * 2. Resets table to 'Walk-in' (or default) with 1 guest
   * 3. Clears cart
   */
  startNewOrder(table = 'Walk-in', guests = 1) {
    this.state.currentOrderNumber = (this.state.currentOrderNumber || 101) + 1;
    this.state.currentTable = table;
    this.state.orderType = table === 'Walk-in' ? 'WALK_IN' : 'DINE_IN';
    this.state._orderType = this.state.orderType;
    this.state.guests = guests;
    this.state.tableDrafts[table] = [];
    if (!this.state.cartStatus) this.state.cartStatus = {};
    this.state.cartStatus[table] = 'new';
    this._notify(undefined, undefined, true);
    return this.state.currentOrderNumber;
  }

  setCartStatus(table, status) {
    if (!this.state.cartStatus) this.state.cartStatus = {};
    if (this.state.cartStatus[table] === status) return; // Prevent duplicate execution & recursion
    this.state.cartStatus[table] = status;
    this._notify();
  }

  getCartStatus(table) {
    if (!this.state.editingOrderId) return 'new';
    return this.state.cartStatus?.[table] || 'new';
  }

  getPendingBillsCount() {
    return this.getOpenTabsList().length;
  }

  getOpenTabsList() {
    if (!this.state.openTabs) return [];
    const currentWs = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
    return Object.keys(this.state.openTabs)
      .filter(tblKey => {
         let tab = this.state.openTabs[tblKey];
         // Exclude off-premises delivery orders from in-store physical register drawers
         const isDelivery = tab.orderType === 'DELIVERY' ||
           String(tab.table || '').toLowerCase().startsWith('delivery:') ||
           String(tab.tableName || '').toLowerCase().startsWith('delivery:');
         if (isDelivery) return false;

         if (tab.orderType === 'WALK_IN' && !tab.isPaid) return false;
         let tabWs = tab.workspaceId || '';
         if (tabWs === '') tabWs = 'RESTAURANT';
         if (currentWs === '') return tabWs === 'RESTAURANT' || tabWs === 'BAR_GRILL';
         return tabWs === currentWs;
      })
      .map(tblKey => {
      const tab = this.state.openTabs[tblKey];
      const items = Array.isArray(tab.cart) ? tab.cart : (Array.isArray(tab) ? tab : []);
      const subtotal = items.reduce((sum, c) => {
        const p = c.item?.sellingPrice || c.item?.price || c.price || 0;
        const q = c.qty || c.quantity || 1;
        return sum + (p * q);
      }, 0);
      const total = (tab.total !== undefined && Number(tab.total) > 0)
        ? Number(tab.total)
        : Number((subtotal * 1.085).toFixed(2));
      const totalItems = items.reduce((sum, c) => sum + (c.qty || c.quantity || 1), 0);
      const openedAt = tab.openedAt || Date.now();
      const elapsedMins = Math.max(1, Math.round((Date.now() - openedAt) / (60 * 1000)));

      return {
        table: String(tab.table || tblKey),
        tableName: tab.tableName || `Table ${tblKey}`,
        guests: tab.guests || 2,
        waiter: tab.waiter || 'Staff',
        orderNumber: tab.orderNumber || 101,
        orderId: tab.orderId || tblKey.toUpperCase(),
        orderType: tab.orderType || 'DINE_IN',
        source: tab.source || '',
        isPaid: !!tab.isPaid,
        tax: tab.tax || 0,
        extraCharges: tab.extraCharges || [],
        extraChargesTotal: tab.extraChargesTotal || 0,
        serverNotes: tab.serverNotes || '',
        openedAt,
        elapsedTime: `${elapsedMins}m ago`,
        cart: items,
        totalItems,
        subtotal,
        total
      };
    }).sort((a, b) => a.openedAt - b.openedAt);
  }

  getOpenTab(tableOrOrderId) {
    if (!this.state.openTabs) return null;
    let tab = this.state.openTabs[tableOrOrderId];
    if (!tab) {
      tab = Object.values(this.state.openTabs).find(t => t.table === String(tableOrOrderId));
    }
    if (!tab) return null;
    return Array.isArray(tab.cart) ? tab : { ...tab, cart: Array.isArray(tab) ? tab : [] };
  }

  setServer(employee) {
    if (!employee) return;
    this.state.activeServer = {
      id: employee.id,
      name: employee.name,
      role: employee.role,
    };
    this.state._serverName = employee.name;
    this._notify();
  }

  clearServer() {
    this.state.activeServer = null;
    this.state._serverName = null;
    
    // Attempt to pick another active staff if one exists
    if (typeof staffStore !== 'undefined' && staffStore) {
      const clockedIn = staffStore.getState().clockedInStaff || {};
      const activeStaff = Object.values(clockedIn).filter(s => !s.clockOutTime && s.status !== 'CLOSED');
      if (activeStaff.length > 0) {
        const next = activeStaff[0];
        const emp = staffStore.getEmployeeById(next.employeeId);
        if (emp) {
          this.state.activeServer = {
            id: emp.id,
            name: emp.name,
            role: emp.role,
          };
          this.state._serverName = emp.name;
        }
      }
    }
    
    this._notify();
  }

  getServer() {
    if (this.state.activeServer) return this.state.activeServer;

    const user = getCurrentUser();
    if (user) {
      return {
        id: user.id || user.sub || 'emp_000',
        name: user.username || user.name || 'Admin',
        role: user.role || 'ADMIN'
      };
    }

    return {
      id: 'emp_001',
      name: this.state._serverName || 'Jenny Wilson',
      role: 'WAITER'
    };
  }

  saveOpenTab(table, cart, metadata = {}) {
    if (!this.state.openTabs) this.state.openTabs = {};
    const orderId = metadata.orderId || (() => { const c='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'; let s=''; for(let i=0;i<6;i++) s+=c[Math.floor(Math.random()*c.length)]; return s; })();
    const existing = this.state.openTabs[orderId] || {};
    const currentServer = this.getServer() || { id: 'unknown', name: 'Staff', role: 'STAFF' };
    
    // Fallback deep clone in case of circular references
    let clonedCart = [];
    try {
      clonedCart = JSON.parse(JSON.stringify(cart));
    } catch (cloneErr) {
      console.warn('[PosStore] cart JSON clone failed, using shallow clone', cloneErr);
      clonedCart = cart.map(c => ({ ...c }));
    }
    
    this.state.openTabs[orderId] = {
      table: String(table),
      tableName: metadata.tableName || `Table ${table}`,
      guests: metadata.guests || this.getGuests(),
      waiter: metadata.waiter || currentServer.name,
      serverStaffId: metadata.serverStaffId || currentServer.id,
      serverRole: metadata.serverRole || currentServer.role,
      orderNumber: metadata.orderNumber || this.getCurrentOrderNumber(),
        orderType: metadata.orderType || existing.orderType || this.state._orderType || 'DINE_IN',
      orderId: orderId,
      openedAt: existing.openedAt || Date.now(),
      cart: clonedCart,
      discount: metadata.discount || existing.discount || { type: 'percent', value: 0 },
      workspaceId: existing.workspaceId !== undefined && existing.workspaceId !== '' ? existing.workspaceId : ((typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || 'RESTAURANT')
    };

    if (!this.state.tableDrafts) this.state.tableDrafts = {};
    this.state.tableDrafts[table] = clonedCart;
    this.state.cartStatus[table] = 'dispatched'; // Force it without early return
    if (!this.state.lastDispatchedCarts) this.state.lastDispatchedCarts = {};
    this.state.lastDispatchedCarts[table] = JSON.parse(JSON.stringify(clonedCart));
    
    this._notify('CFD_CART_UPDATE', {}, true);
  }

  hydrateFromExistingOrder(order) {
    if (!order) return;
    
    const actualTable = String(order.table_id || '').replace(/^tbl_0*/, '');
    
    this.state.currentTable = actualTable;
    this.state.originalTableId = order.table_id;
    this.state.orderWorkspace = order.workspace_id;
    this.state.editingOrderId = order.order_id;
    this.state.orderType = order.order_type || 'DINE_IN';
    this.state._orderType = this.state.orderType;
    if (order.guests) this.state.guests = order.guests;
    this.state._tableName = order.table_label || `Table ${actualTable}`;
    this.state._serverName = order.waiter_name || 'Staff';
    if (order.order_number) this.state.currentOrderNumber = order.order_number;

    const cartItems = (order.items || []).map(i => ({
      item: {
        id: i.item_id,
        name: i.name,
        sellingPrice: i.unit_price,
        productGroup: i.product_group,
        entityId: i.entity_id
      },
      qty: i.quantity,
      notes: i.notes || '',
      printed: i.printed,
      kitchen_status: i.printed ? 'PRINTED' : 'PENDING_PRINT'
    }));

    if (!this.state.tableDrafts) this.state.tableDrafts = {};
    this.state.tableDrafts[actualTable] = cartItems;
    if (!this.state.lastDispatchedCarts) this.state.lastDispatchedCarts = {};
    this.state.lastDispatchedCarts[actualTable] = JSON.parse(JSON.stringify(cartItems));
    
    if (!this.state.cartStatus) this.state.cartStatus = {};
    this.state.cartStatus[actualTable] = 'dispatched';
    this._notify(undefined, undefined, true);
  }

  loadOpenTabIntoCart(tableOrOrderId) {
    const tabData = this.getOpenTab(tableOrOrderId);
    if (!tabData || !tabData.cart) return null;

    const actualTable = tabData.table || tableOrOrderId;
    const cleanTable = String(actualTable).replace(/^tbl_0*/, '');
    this.state.currentTable = cleanTable;
    
    // Explicitly set editingOrderId so updates target the right endpoint
    const existingOrderId = tabData.orderId || tabData.order_id || (this.state.openTabs && this.state.openTabs[tableOrOrderId] ? tableOrOrderId : null);
    this.state.editingOrderId = existingOrderId;
    const orderType = tabData.orderType || 'DINE_IN';
    this.state.orderType = orderType;
    this.state._orderType = orderType;
    this.state.guests = tabData.guests || 2;
    this.state._tableName = tabData.tableName || (orderType === 'WALK_IN' ? 'Takeout' : (orderType === 'DELIVERY' ? 'Delivery' : `Table ${actualTable}`));
    this.state._serverName = tabData.waiter || 'Staff';
    if (tabData.orderNumber) this.state.currentOrderNumber = tabData.orderNumber;

    if (!this.state.tableCharges) this.state.tableCharges = {};
    const normCharges = (Array.isArray(tabData.extraCharges) ? tabData.extraCharges : []).map((c, i) => ({
      id: c.id || `charge_${Date.now()}_${i}`,
      name: c.name,
      type: c.type || 'fixed',
      amount: Number(c.amount) || 0
    }));
    this.state.tableCharges[cleanTable] = normCharges;
    this.state.tableCharges[actualTable] = normCharges;
    if (existingOrderId) {
      this.state.tableCharges[existingOrderId] = normCharges;
    }
    if (!this.state.tableExtraCharges) this.state.tableExtraCharges = {};
    this.state.tableExtraCharges[cleanTable] = normCharges;
    this.state.tableExtraCharges[actualTable] = normCharges;

    if (!this.state.tableDrafts) this.state.tableDrafts = {};
    this.state.tableDrafts[actualTable] = JSON.parse(JSON.stringify(tabData.cart));
    if (cleanTable !== actualTable) {
      this.state.tableDrafts[cleanTable] = JSON.parse(JSON.stringify(tabData.cart));
    }
    if (!this.state.lastDispatchedCarts) this.state.lastDispatchedCarts = {};
    this.state.lastDispatchedCarts[actualTable] = JSON.parse(JSON.stringify(tabData.cart));
    if (cleanTable !== actualTable) {
      this.state.lastDispatchedCarts[cleanTable] = JSON.parse(JSON.stringify(tabData.cart));
    }
    if (!this.state.cartStatus) this.state.cartStatus = {};
    this.state.cartStatus[actualTable] = 'dispatched';
    if (cleanTable !== actualTable) {
      this.state.cartStatus[cleanTable] = 'dispatched';
    }
    this._notify(undefined, undefined, true);
    return tabData;
  }

  async clearOpenTab(tableOrOrderId, orderIdToClear = null) {
    let orderId = orderIdToClear;
    let table = tableOrOrderId;
    
    if (this.state.openTabs && this.state.openTabs[tableOrOrderId]) {
      orderId = tableOrOrderId;
      table = this.state.openTabs[orderId].table;
    } else if (!orderId && this.state.openTabs) {
      const tab = Object.values(this.state.openTabs).find(t => t.table === String(tableOrOrderId));
      if (tab) {
        orderId = tab.orderId;
        table = tab.table;
      }
    }

    if (orderId && this.state.openTabs) {
      delete this.state.openTabs[orderId];
    }
    
    const remainingForTable = Object.values(this.state.openTabs || {}).filter(t => t.table === String(table));
    if (remainingForTable.length === 0) {
      if (this.state.tableDrafts) {
        this.state.tableDrafts[table] = [];
      }
      if (!this.state.cartStatus) this.state.cartStatus = {};
      this.state.cartStatus[table] = 'new';
    }

    if (orderId && Array.isArray(this.state.heldOrders)) {
      this.state.heldOrders = this.state.heldOrders.filter(h => h.id !== orderId && h.orderNumber !== orderId);
    }

    if (this.state.editingOrderId === orderId) {
      this.state.editingOrderId = null;
    }

    // A settled / cleared / voided order must leave no empty ghost behind.
    this.purgeEmptyOrders(false);

    this._notify();
    await this._save(this.state, true);
  }

  /**
   * Get settlement data for an open tab (used by both POS and Tables payment flows).
   * Returns null if no open tab exists for the table.
   */
  getSettleData(table) {
    const tab = this.getOpenTab(table);
    if (!tab) return null;
    return tab;
  }

  reloadWorkspaceState(newWs) {
    const ws = newWs || (typeof getWorkspaceId === 'function' ? getWorkspaceId() : null) || null;
    this.state.orderWorkspace = ws;
    this.state.editingOrderId = null;
    this.state.originalTableId = null;
    this.state.lastDineInTable = null;
    this.state.activeDeliveryKey = null;
    this.state.openTabs = {};
    this.state.tableDrafts = {};
    this.state.cartStatus = {};
    
    // Reset selected table to default Walk-in
    const uniqueId = `Walk-in-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 1000)}`;
    this.state.currentTable = uniqueId;
    this.state.activeWalkInKey = uniqueId;
    this.state.orderType = 'WALK_IN';
    this.state._orderType = 'WALK_IN';
    this.state.guests = 1;
    this.state._tableName = 'Walk-in';
    this.state.tableDrafts[uniqueId] = [];
    this.state.cartStatus[uniqueId] = 'new';
    
    this._notify(undefined, undefined, true);
  }
  clearCart() {
    const tbl = this.getCurrentTable();
    if (this.state.tableDrafts) {
      this.state.tableDrafts[tbl] = [];
    }
    if (!this.state.cartStatus) this.state.cartStatus = {};
    this.state.cartStatus[tbl] = 'new';
    this._notify('CFD_CART_UPDATE', {}, true);
  }

  clearAll() {
    this.state = JSON.parse(JSON.stringify(DEFAULT_POS_STATE));
    try {
      safeRemoveStorage(STORAGE_KEY);
      safeRemoveStorage('rms_pos_data');
      safeRemoveStorage('rms_pos_held_orders');
      safeRemoveStorage('rms_open_tabs');
      safeRemoveStorage('rms_held_orders');
    } catch (_) {}
    if (this._saveTimeout) {
      clearTimeout(this._saveTimeout);
      this._saveTimeout = null;
    }
    this._broadcastCFDUpdate('CFD_CLEAR_CART', {});
    this._notify(undefined, undefined, true);
  }


  getActiveWalkInKey() {
    const cur = String(this.state.currentTable || '');
    if (cur.startsWith('Walk-in')) {
      this.state.activeWalkInKey = cur;
    }
    if (!this.state.activeWalkInKey) {
      this.state.activeWalkInKey = `Walk-in-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 1000)}`;
      this._save();
    }
    return this.state.activeWalkInKey;
  }

  clearActiveWalkInKey() {
    this.state.activeWalkInKey = null;
    this._save();
  }

  getActiveDeliveryKey() {
    const cur = String(this.state.currentTable || '');
    if (cur.startsWith('Delivery')) {
      this.state.activeDeliveryKey = cur;
    }
    if (!this.state.activeDeliveryKey) {
      this.state.activeDeliveryKey = `Delivery-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 1000)}`;
      this._save();
    }
    return this.state.activeDeliveryKey;
  }

  clearActiveDeliveryKey() {
    this.state.activeDeliveryKey = null;
    this._save();
  }

  resetOrderState() {
    if (typeof this.clearActiveWalkInKey === 'function') this.clearActiveWalkInKey();
    if (typeof this.clearActiveDeliveryKey === 'function') this.clearActiveDeliveryKey();
    this.state.lastDineInTable = null;
    // 1. Increment order number
    this.state.currentOrderNumber = (this.state.currentOrderNumber || 101) + 1;
    this.state.orderWorkspace = (typeof getWorkspaceId === 'function' ? getWorkspaceId() : null) || null;
    this.state.originalTableId = null;
    this.state.editingOrderId = null;

    // 2. Clear the current table's draft cart
    const tbl = this.getCurrentTable();
    if (this.state.tableDrafts) {
      this.state.tableDrafts[tbl] = [];
    }

    // 3. Reset table context back to Walk-in defaults
    const uniqueId = `Walk-in-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 1000)}`;
    this.state.currentTable = uniqueId;
    this.state.activeWalkInKey = uniqueId;
    if (!this.state.tableDrafts) this.state.tableDrafts = {};
    this.state.tableDrafts[uniqueId] = [];
    this.state.guests = 1;

    // 4. Clear all table metadata set by the Tables module
    this.state._tableName = 'Walk-in';
    this.state.orderType = 'WALK_IN';
    this.state._orderType = 'WALK_IN';
    if (!this.state.cartStatus) this.state.cartStatus = {};
    this.state.cartStatus[uniqueId] = 'new';

    // 5. Clear extra charges for the table that was just checked out
    if (!this.state.tableCharges) this.state.tableCharges = {};
    this.state.tableCharges[tbl] = [];

    // 6. Clear Walk-in draft
    this.state.tableDrafts['Walk-in'] = [];

    this._notify(undefined, undefined, true);
    return this.state.currentOrderNumber;
  }

  // Rejected Orders Notification List
  getRejectedOrders() { return this.state.rejectedOrders || []; }
  
  addRejectedOrder(orderInfo) {
    if (!this.state.rejectedOrders) this.state.rejectedOrders = [];
    // prevent duplicates
    if (!this.state.rejectedOrders.find(o => o.order_id === orderInfo.order_id)) {
      this.state.rejectedOrders.push(orderInfo);
      this._save();
    }
  }
  
  removeRejectedOrder(orderId) {
    if (!this.state.rejectedOrders) return;
    this.state.rejectedOrders = this.state.rejectedOrders.filter(o => o.order_id !== orderId);
    this._save();
  }

  /**
   * Cancel an order with a manager override PIN.
   */
  async cancelOrder(orderId, { overridePin, overrideApproval, reason }) {
    let apiFailed = false;
    let apiErrorMsg = 'Failed to cancel order';

    try {
      const res = await fetch(`/api/v1/orders/${orderId}/cancel`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${getToken()}`
        },
        // overrideApproval is the signed approval from /auth/override. It is what a
        // fingerprint authorisation carries — there is no PIN in that flow — so
        // without sending it the void failed immediately after visibly succeeding.
        body: JSON.stringify({ override_pin: overridePin, override_approval: overrideApproval || '', reason })
      });
      
      if (!res.ok) {
        apiFailed = true;
        const err = await res.json().catch(() => ({}));
        apiErrorMsg = err.error || 'Failed to cancel order';
      }
    } catch (err) {
      apiFailed = true;
      apiErrorMsg = err.message;
    }

    // Only drop the bill locally once the server has actually cancelled it.
    //
    // Hiding it on failure was worse than doing nothing: the operator watched
    // the row disappear, believed the void had gone through, and served the
    // table against an order the server still held — and the stock they had
    // been given back had never been taken. A failed cancel must look failed.
    const isLocalOnly = String(orderId).startsWith('local_');
    if (apiFailed && !isLocalOnly) {
      // Nothing was changed locally; the next sync keeps showing the truth.
      throw new Error(apiErrorMsg);
    }

    if (this.state.openTabs && this.state.openTabs[orderId]) {
      const table = this.state.openTabs[orderId].table;
      delete this.state.openTabs[orderId];
      
      const remaining = Object.values(this.state.openTabs).filter(t => t.table === String(table));
      if (remaining.length === 0) {
        if (this.state.tableDrafts) this.state.tableDrafts[table] = [];
        this.setCartStatus(table, 'new');
      }
    }
    
    if (this.state.editingOrderId === orderId) {
      this.state.editingOrderId = null;
    }
    
    // Attempt to clear from IndexedDB offline queue just in case it was a pending unsynced order
    try {
      const { deleteOfflineOrder } = await import('./ws.js');
      await deleteOfflineOrder(orderId);
    } catch (e) {
      console.warn('[POS] Failed to clear offline queue:', e);
    }

    this._notify(undefined, undefined, true);

    return { status: 'cancelled' };
  }

  /**
   * Complete settlement for a specific order.
   * Only removes the settled order's tab — other orders on the same table stay intact.
   * Table status (OCCUPIED/AVAILABLE) is deliberately NOT changed here; it's manual.
   * @param {string} table - table number string (e.g. "12")
   * @param {string|null} orderId - explicit orderId to settle; if null, falls back to first tab for the table
   */
  completeSettlement(table, orderId = null) {
    if (!this.state.openTabs) return;

    let targetOrderId = orderId;

    // Fallback: if no explicit orderId, find by table match (legacy single-order flow)
    if (!targetOrderId) {
      const entry = Object.entries(this.state.openTabs).find(([, v]) => v.table === String(table));
      if (entry) targetOrderId = entry[0];
    }

    // Remove only the settled order's open tab
    if (targetOrderId && this.state.openTabs[targetOrderId]) {
      delete this.state.openTabs[targetOrderId];
    }

    // If no more orders remain for this table, clear the draft and reset cart status
    const remaining = Object.values(this.state.openTabs).filter(t => t.table === String(table));
    if (remaining.length === 0) {
      if (this.state.tableDrafts) this.state.tableDrafts[table] = [];
      this.setCartStatus(table, 'new');
    }

    // Clear editingOrderId only if it was the order just settled
    if (this.state.editingOrderId === targetOrderId) {
      this.state.editingOrderId = null;
    }

    this._notify(undefined, undefined, true);
  }
}

export const posStore = new PosStore();

// Listen for wipe broadcasts — clear all local POS state
ws.on('ORDER_STATUS_CHANGED', (payload) => {
  if (payload && payload.action === 'WIPE') {
    if (typeof posStore.clearAll === 'function') posStore.clearAll();
  }
});
ws.on('SETTINGS_UPDATED', (payload) => {
  if (payload && payload.action === 'WIPE') {
    if (typeof posStore.clearAll === 'function') posStore.clearAll();
  }
});

// Make every CFD_CART_UPDATE sent over the websocket carry the VAT-inclusive
// amount due (consumed by the rear LED pole display in rms-client).
ws.setCfdTotalProvider((items) => posStore.computeGrandTotal(items));
