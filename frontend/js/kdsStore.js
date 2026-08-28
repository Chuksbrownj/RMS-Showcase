/**
 * kdsStore.js — Central Real-Time Store for KDS Tickets
 * Dispatches and synchronizes sub-tickets between POS, WebSockets, and Kitchen Display.
 * Tracks preparation start times for live elapsed timers.
 */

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
  ]
};

class KdsStore {
  constructor() {
    this.listeners = new Set();
    this.state = this._load();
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
      orderId: order.orderId || `ord_${Date.now().toString().slice(-4)}`,
      table: order.table || '12',
      orderType: order.orderType || 'DINE_IN',
      items: order.items.map(i => ({
        name: i.name || i.item?.name || 'Item',
        qty: i.qty || i.quantity || 1,
        notes: i.notes || '',
        price: i.price || i.item?.sellingPrice || i.item?.price || 0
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
      orderId: st.order_id || st.orderId || `ord_${Date.now().toString().slice(-4)}`,
      table: st.table_id || st.table || '12',
      orderType: st.order_type || st.orderType || 'DINE_IN',
      items: (st.items || []).map(i => ({
        name: i.name || i.item_id || 'Item',
        qty: i.quantity || i.qty || 1,
        notes: i.notes || '',
        price: i.unit_price || i.price || 0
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

    if (newStatus === 'FULFILLED') {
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

  /* ── Backend Sync ────────────────────────────────────────────────────── */

  /**
   * Sync KDS tickets from backend orders.
   * Extracts sub-tickets from persisted orders and populates the kanban columns.
   */
  async syncFromBackend() {
    try {
      const { listOrders } = await import('./api.js');
      const response = await listOrders();
      const orders = response.orders || [];

      if (orders.length === 0) return;

      for (const order of orders) {
        for (const st of (order.sub_tickets || [])) {
          const ticketId = st.sub_ticket_id;
          if (this.getTicketById(ticketId)) continue; // already tracked

          const newTicket = {
            id: ticketId,
            orderId: order.order_id,
            table: order.table_id || '12',
            orderType: order.source === 'WAITSTAFF_TABLET' ? 'DINE_IN' : 'WALK_IN',
            items: (st.items || []).map(i => ({
              name: i.name || i.item_id || 'Item',
              qty: i.quantity || 1,
              notes: i.notes || '',
              price: i.unit_price || 0,
            })),
            time: 'Just now',
            status: st.status || 'PENDING',
            prepStartTime: st.status === 'PREPARING' ? Date.now() : null,
            arrivedAt: st.created_at ? new Date(st.created_at).getTime() || Date.now() : Date.now(),
          };

          if (newTicket.status === 'FULFILLED') continue; // skip completed

          if (newTicket.status === 'PREPARING') {
            this.state.preparing.unshift(newTicket);
          } else if (newTicket.status === 'READY') {
            this.state.ready.unshift(newTicket);
          } else {
            this.state.pending.unshift(newTicket);
          }
        }
      }

      this._notify();
    } catch (err) {
      console.warn('[KdsStore] Backend sync unavailable:', err);
    }
  }
}

export const kdsStore = new KdsStore();
