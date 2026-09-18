/**
 * kdsStore.js — Central Real-Time Store for KDS Tickets
 * Dispatches and synchronizes sub-tickets between POS, WebSockets, and Kitchen Display.
 * Tracks preparation start times for live elapsed timers.
 */

import { listOrders } from './api.js';
import { isAuthenticated, getToken } from './auth.js';

const STORAGE_KEY = 'rms_kds_tickets';

const DEFAULT_TICKETS = {
  pending: [
    {
      id: 'sub_101', orderId: 'ord_101', table: '12', orderType: 'DINE_IN',
      items: [
        { name: 'Truffle Angus Burger', qty: 1, notes: 'Extra spicy', price: 18.00 },
        { name: 'Craft IPA (Pint)', qty: 1, notes: '', price: 7.50 }
      ],
      time: '01m 24s', status: 'PENDING', prepStartTime: null, arrivedAt: Date.now() - 84000
    },
    {
      id: 'sub_102', orderId: 'ord_102', table: '08', orderType: 'DINE_IN',
      items: [
        { name: 'Smoked Bourbon Ribs', qty: 2, notes: 'No sauce on the side', price: 24.00 }
      ],
      time: '04m 10s', status: 'PENDING', prepStartTime: null, arrivedAt: Date.now() - 250000
    }
  ],
  preparing: [
    {
      id: 'sub_103', orderId: 'ord_103', table: '04', orderType: 'DINE_IN',
      items: [
        { name: 'Dry-Aged Tomahawk (250g)', qty: 1, notes: 'Medium Rare', price: 38.00 }
      ],
      time: '12m 04s', status: 'PREPARING', prepStartTime: Date.now() - 724000, arrivedAt: Date.now() - 760000
    }
  ],
  ready: [
    {
      id: 'sub_104', orderId: 'ord_104', table: 'Takeout', orderType: 'WALK_IN',
      items: [
        { name: 'Wild Mushroom Tagliatelle', qty: 1, notes: '', price: 16.50, strike: true }
      ],
      time: '18m total', status: 'READY', prepStartTime: null, arrivedAt: Date.now() - 1080000
    }
  ],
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
          let subTickets = [];
          try {
            subTickets = typeof order.sub_tickets_json === 'string' ? JSON.parse(order.sub_tickets_json) : (order.sub_tickets_json || order.SubTickets || []);
          } catch (_) {}

          if (Array.isArray(subTickets) && subTickets.length > 0) {
            for (const st of subTickets) {
              // Skip sub-tickets that are already done — don't pollute the active KDS board
              const stStatus = (st.status || '').toUpperCase();
              if (stStatus === 'FULFILLED' || stStatus === 'CANCELLED' || stStatus === 'REJECTED') continue;
              this.ingestSubTicket(st);
            }
          } else {
            this.ingestSubTicket({
              id: order.order_id,
              order_id: order.order_id,
              table_id: order.table_id,
              status: order.status,
              items: typeof order.items_json === 'string' ? JSON.parse(order.items_json) : (order.items_json || order.Items || [])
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
      const data = localStorage.getItem(STORAGE_KEY);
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
      try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    }
    this._save(DEFAULT_TICKETS);
    return JSON.parse(JSON.stringify(DEFAULT_TICKETS));
  }

  _save(state) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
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
      const t = this.state[list].find(x => x.id === id);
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
      arrivedAt: Date.now()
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
      const idx = this.state[listName].findIndex(t => t.id === id);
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
      const idx = this.state[listName].findIndex(t => t.id === id || t.orderId === id);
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
