/**
 * kdsStore.js — Central Real-Time Store for KDS Tickets
 * Dispatches and synchronizes sub-tickets between POS, WebSockets, and Kitchen Display.
 * Tracks preparation start times for live elapsed timers.
 */

import { listOrders } from './api.js';
import { isAuthenticated, getToken } from './auth.js';
import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';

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
  }

  async syncWithBackend() {
    if (!isAuthenticated() || !getToken()) return;
    try {
      const data = await listOrders();
      const orders = data?.orders || [];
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
              this.ingestSubTicket(st);
            }
          } else {
            let items = [];
            try {
              if (Array.isArray(order.items)) {
                items = order.items;
              } else if (typeof order.items_json === 'string') {
                items = JSON.parse(order.items_json);
              } else if (Array.isArray(order.Items)) {
                items = order.Items;
              }
            } catch (_) {}
            this.ingestSubTicket({
              id: order.order_id,
              order_id: order.order_id,
              table_id: order.table_id,
              status: order.status,
              items
            });
          }
        }
      }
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
    const newSubticket = {
      id: `sub_${Date.now().toString().slice(-6)}`,
      orderId: order.orderId || (() => { const c='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'; let s=''; for(let i=0;i<6;i++) s+=c[Math.floor(Math.random()*c.length)]; return s; })(),
      table: order.table || '12',
      orderType: order.orderType || 'DINE_IN',
      items: order.items.map(i => ({
        name: i.name || i.item?.name || 'Item',
        qty: i.qty || i.quantity || 1,
        notes: i.notes || '',
        price: i.price || i.item?.sellingPrice || i.item?.price || 0,
        product_group: i.product_group || i.productGroup || ''
      })),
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
    if (!st) return;
    const ticketId = st.sub_ticket_id || st.id;
    if (ticketId && this.getTicketById(ticketId)) return;

    const newTicket = {
      id: ticketId || `sub_${Date.now().toString().slice(-6)}`,
      orderId: st.parent_order_id || st.order_id || st.orderId || (() => { const c='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'; let s=''; for(let i=0;i<6;i++) s+=c[Math.floor(Math.random()*c.length)]; return s; })(),
      table: st.table_id || st.table || '12',
      tableLabel: st.table_label || st.tableLabel || '',
      orderType: st.order_type || st.orderType || 'DINE_IN',
      originWorkspace: st.origin_workspace || st.originWorkspace || '',
      entity_id: st.entity_id || st.entityId || '',
      items: (st.items || []).map(i => ({
        name: i.name || i.item_id || 'Item',
        qty: i.quantity || i.qty || 1,
        notes: i.notes || '',
        price: i.unit_price || i.price || 0,
        // Preserve product_group so resolveItemCategory can correctly classify EXCLUSIVE items
        product_group: i.product_group || i.productGroup || ''
      })),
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
      return;
    } else {
      this.state.pending.unshift(newTicket);
    }
    this._notify();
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
