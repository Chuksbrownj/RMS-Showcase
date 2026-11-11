/**
 * kdsStore.js — Central Real-Time Store for KDS Tickets
 * Dispatches and synchronizes sub-tickets between POS, WebSockets, and Kitchen Display.
 * Tracks preparation start times for live elapsed timers.
 */

import { listOrders } from './api.js';
import { isAuthenticated, getToken } from './auth.js';
import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';
import { isKdsEligibleItem } from './utils/categoryHelper.js';
import { ws } from './ws.js';

const STORAGE_KEY = 'rms_kds_tickets';

const DEFAULT_TICKETS = {
  pending: [],
  preparing: [],
  ready: [],
  fulfilled: []
};

class KdsStore {
  constructor() {
    this.listeners = new Set();
    this.state = this._load();
    if (typeof ws !== 'undefined' && ws.on) {
      ws.on('ORDER_STATUS_CHANGED', (payload) => {
        if (payload?.action === 'WIPE') this.clearWorkspace(payload.workspace_id);
      });
      ws.on('SETTINGS_UPDATED', (payload) => {
        if (payload?.action === 'WIPE') this.clearWorkspace(payload.workspace_id);
      });
    }
  }

  clearWorkspace(workspaceId) {
    const wsUpper = (workspaceId || '').toString().toUpperCase().trim();
    const isGlobal = !wsUpper || wsUpper === 'ALL' || wsUpper === 'GLOBAL';
    const shouldRemove = (ticket) => {
      if (isGlobal) return true;
      const tws = (ticket.originWorkspace || ticket.workspace_id || '').toUpperCase().trim();
      return !tws || tws === wsUpper || tws === 'ALL' || tws === 'GLOBAL';
    };
    this.state.pending   = (this.state.pending   || []).filter(t => !shouldRemove(t));
    this.state.preparing = (this.state.preparing || []).filter(t => !shouldRemove(t));
    this.state.ready     = (this.state.ready     || []).filter(t => !shouldRemove(t));
    this.state.fulfilled = (this.state.fulfilled || []).filter(t => !shouldRemove(t));
    this._notify();
  }

  _filterKdsItems(items) {
    return (items || [])
      .map(i => ({
        id: i.id || i.item_id || '',
        item_id: i.item_id || i.id || '',
        entity_id: i.entity_id || i.entity || '',
        sku: i.sku || '',
        name: i.name || i.item?.name || i.item_id || 'Item',
        qty: i.quantity || i.qty || 1,
        notes: i.notes || '',
        price: i.unit_price !== undefined ? i.unit_price : (i.price ?? i.item?.sellingPrice ?? i.item?.price ?? 0),
        // Preserve product_group so resolveItemCategory/isKdsEligibleItem can classify accurately
        product_group: i.product_group || i.productGroup || i.item?.productGroup || i.item?.product_group || '',
        strike: !!i.strike
      }))
      .filter(isKdsEligibleItem);
  }

  async syncWithBackend() {
    if (!isAuthenticated() || !getToken()) return;
    try {
      const data = await listOrders();
      const orders = data?.orders || [];

      // Build set of active order IDs and active KDS sub-ticket IDs. Empty after wipe => all tickets pruned.
      const activeOrderIds = new Set(
        orders
          .filter(o => o.status !== 'CANCELLED' && o.status !== 'COMPLETED' && o.status !== 'PAID')
          .map(o => o.order_id)
      );
      const activeSubTicketIds = new Set();

      if (Array.isArray(orders) && orders.length > 0) {
        for (const order of orders) {
          if (order.status === 'CANCELLED' || order.status === 'COMPLETED' || order.status === 'PAID') {
            continue;
          }
          // The API returns parsed `sub_tickets` / `items` arrays. The raw
          // `*_json` string forms are only kept as a fallback for older responses.
          let subTickets = [];
          try {
            if (Array.isArray(order.sub_tickets)) {
              subTickets = order.sub_tickets;
            } else if (typeof order.sub_tickets_json === 'string') {
              subTickets = JSON.parse(order.sub_tickets_json);
            } else if (Array.isArray(order.SubTickets)) {
              subTickets = order.SubTickets;
            }
          } catch (_) {}

          if (Array.isArray(subTickets) && subTickets.length > 0) {
            for (const st of subTickets) {
              // Skip sub-tickets that are already done — don't pollute the active KDS board
              const stStatus = (st.status || '').toUpperCase();
              if (stStatus === 'FULFILLED' || stStatus === 'CANCELLED' || stStatus === 'REJECTED') continue;
              const eligibleItems = this._filterKdsItems(st.items);
              if (eligibleItems.length === 0) continue;
              const stId = String(st.sub_ticket_id || st.id || '');
              if (stId) activeSubTicketIds.add(stId);
              this.ingestSubTicket(st);
            }
          }
          // Orders without Exclusive/Grill sub-tickets belong only to POS/Receipts, never KDS.
        }
      }

      for (const lane of ['pending', 'preparing', 'ready']) {
        this.state[lane] = (this.state[lane] || [])
          .map(t => ({ ...t, items: this._filterKdsItems(t.items) }))
          .filter(t => t.items.length > 0 && activeOrderIds.has(t.orderId) && activeSubTicketIds.has(String(t.id)));
      }
      const allServerOrderIds = new Set(orders.map(o => o.order_id));
      this.state.fulfilled = (this.state.fulfilled || [])
        .map(t => ({ ...t, items: this._filterKdsItems(t.items) }))
        .filter(t => t.items.length > 0 && (!t.orderId || allServerOrderIds.has(t.orderId)));

      this._notify();
    } catch (err) {
      console.warn('[KdsStore] syncWithBackend failed:', err);
    }
  }

  _load() {
    if (typeof localStorage === 'undefined') {
      return JSON.parse(JSON.stringify(DEFAULT_TICKETS));
    }
    try {
      const data = safeGetStorage(STORAGE_KEY);
      if (data) {
        const parsed = JSON.parse(data);
        if (parsed && Array.isArray(parsed.pending) && Array.isArray(parsed.preparing) && Array.isArray(parsed.ready)) {
          // Migrate: add fulfilled array if missing (existing localStorage)
          if (!Array.isArray(parsed.fulfilled)) {
            parsed.fulfilled = [];
          }
          // Strip any non-Exclusive / non-Grill items that may have been cached by older builds
          let mutated = false;
          for (const lane of ['pending', 'preparing', 'ready', 'fulfilled']) {
            const before = parsed[lane] || [];
            const cleaned = [];
            for (const t of before) {
              const filteredItems = this._filterKdsItems(t.items);
              if (filteredItems.length === 0) {
                mutated = true;
                continue;
              }
              if (filteredItems.length !== (t.items || []).length) {
                mutated = true;
              }
              cleaned.push({ ...t, items: filteredItems });
            }
            parsed[lane] = cleaned;
          }
          if (mutated) {
            this._save(parsed);
          }
          return parsed;
        }
      }
    } catch (e) {
      console.warn('[KdsStore] Corrupted KDS state detected, resetting to defaults:', e);
      try { safeRemoveStorage(STORAGE_KEY); } catch (_) {}
    }
    this._save(DEFAULT_TICKETS);
    return JSON.parse(JSON.stringify(DEFAULT_TICKETS));
  }

  /**
   * Clear the board. Used when switching workspace so tickets from the
   * previous workspace are dropped before the scoped re-sync.
   */
  reset() {
    this.state = JSON.parse(JSON.stringify(DEFAULT_TICKETS));
    this._notify();
  }

  _save(state) {
    try {
      if (typeof localStorage !== 'undefined') {
        safeSetStorage(STORAGE_KEY, JSON.stringify(state));
      }
    } catch (e) {
      console.error('[KdsStore] Error saving KDS store', e);
    }
  }

  _notify() {
    this._save(this.state);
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

  getTicketById(id) {
    for (const list of ['pending', 'preparing', 'ready']) {
      const t = this.state[list].find(x => String(x.id) === String(id));
      if (t) return t;
    }
    return null;
  }

  addTicket(order) {
    const eligibleItems = this._filterKdsItems(order?.items || []);
    if (eligibleItems.length === 0) return null;

    const newSubticket = {
      id: `sub_${Date.now().toString().slice(-6)}`,
      orderId: order.orderId || (() => { const c='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'; let s=''; for(let i=0;i<6;i++) s+=c[Math.floor(Math.random()*c.length)]; return s; })(),
      table: order.table || '12',
      orderType: order.orderType || 'DINE_IN',
      items: eligibleItems,
      time: 'Just now',
      status: 'PENDING',
      prepStartTime: null,
      arrivedAt: Date.now()
    };

    this.state.pending.unshift(newSubticket);
    this._notify();
    return newSubticket;
  }

  ingestSubTicket(st) {
    if (!st) return null;
    const ticketId = st.sub_ticket_id || st.id;
    if (ticketId && this.getTicketById(ticketId)) return null;

    const eligibleItems = this._filterKdsItems(st.items);
    if (eligibleItems.length === 0) return null;

    const newTicket = {
      id: ticketId || `sub_${Date.now().toString().slice(-6)}`,
      orderId: st.parent_order_id || st.order_id || st.orderId || (() => { const c='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'; let s=''; for(let i=0;i<6;i++) s+=c[Math.floor(Math.random()*c.length)]; return s; })(),
      table: st.table_id || st.table || '12',
      tableLabel: st.table_label || st.tableLabel || '',
      orderType: st.order_type || st.orderType || 'DINE_IN',
      originWorkspace: st.origin_workspace || st.originWorkspace || '',
      entity_id: st.entity_id || st.entityId || '',
      items: eligibleItems,
      time: 'Just now',
      status: st.status || 'PENDING',
      prepStartTime: null,
      // Preserve the real order time so the waiting timer survives a re-sync
      // (e.g. switching workspace) instead of resetting to 00m 00s.
      arrivedAt: (() => {
        const created = st.created_at || st.createdAt || st.created;
        if (created) {
          const t = new Date(created).getTime();
          if (!isNaN(t)) return t;
        }
        return Date.now();
      })()
    };

    if (newTicket.status === 'PREPARING') {
      this.state.preparing.unshift(newTicket);
    } else if (newTicket.status === 'READY') {
      this.state.ready.unshift(newTicket);
    } else if (newTicket.status === 'FULFILLED' || newTicket.status === 'REJECTED') {
      // Don't add fulfilled/rejected tickets to history during sync — they are already in history
      // via the manual KDS workflow. Silently skip to avoid duplication.
      return null;
    } else {
      this.state.pending.unshift(newTicket);
    }
    this._notify();
    return newTicket;
  }

  updateStatus(id, newStatus) {
    let target = null;

    for (const listName of ['pending', 'preparing', 'ready']) {
      const idx = this.state[listName].findIndex(t => String(t.id) === String(id));
      if (idx !== -1) {
        target = this.state[listName].splice(idx, 1)[0];
        break;
      }
    }

    if (!target) return;

    if (newStatus === 'FULFILLED' || newStatus === 'REJECTED') {
      // Move to fulfilled history with metadata
      target.status = newStatus;
      target.fulfilledAt = Date.now();
      target.totalPrepMs = target.prepStartTime ? (Date.now() - target.prepStartTime) : null;
      target.totalWaitMs = target.arrivedAt ? (Date.now() - target.arrivedAt) : null;
      this.state.fulfilled.unshift(target);
      // Cap history at 100 entries to prevent DOM overflow
      if (this.state.fulfilled.length > 100) {
        this.state.fulfilled = this.state.fulfilled.slice(0, 100);
      }
      this._notify();
      return;
    }

    target.status = newStatus;

    if (newStatus === 'PREPARING') {
      target.prepStartTime = Date.now();
      this.state.preparing.unshift(target);
    } else if (newStatus === 'READY') {
      this.state.ready.unshift(target);
    } else if (newStatus === 'PENDING') {
      this.state.pending.unshift(target);
    }

    this._notify();
  }

  /**
   * Get history tickets from the last 7 days.
   * @returns {Array}
   */
  getHistory() {
    const oneWeekAgo = Date.now() - (7 * 24 * 60 * 60 * 1000);
    return (this.state.fulfilled || []).filter(t => (t.fulfilledAt || 0) >= oneWeekAgo);
  }

  /**
   * Clear all fulfilled history.
   */
  clearFulfilled() {
    this.state.fulfilled = [];
    this._notify();
  }

  /**
   * Remove or cancel a ticket from KDS queue.
   * @param {string} id - Ticket ID
   * @returns {object|null} The removed ticket
   */
  removeTicket(id) {
    let target = null;
    for (const listName of ['pending', 'preparing', 'ready']) {
      const idx = this.state[listName].findIndex(t => String(t.id) === String(id) || String(t.orderId) === String(id));
      if (idx !== -1) {
        target = this.state[listName].splice(idx, 1)[0];
        break;
      }
    }
    if (target) {
      this._notify();
    }
    return target;
  }
}

export const kdsStore = new KdsStore();
window.kdsStore = kdsStore;
