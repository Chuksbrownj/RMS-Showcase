/**
 * tableStore.js — Table & Floor Plan Store
 * Manages tables, zones, layout positions, and status transitions.
 * Persists to localStorage for offline-first support.
 *
 * Table statuses: AVAILABLE | OCCUPIED | RESERVED | BILLED
 * Table shapes: ROUND | SQUARE | RECTANGLE
 */

const STORAGE_KEY = 'rms_tables';

/* ── Seed Data ──────────────────────────────────────────────────────────── */

const SEED_ZONES = [
  { id: 'zone_main', name: 'Main Dining', color: '#4BDCA1' },
  { id: 'zone_bar', name: 'Bar', color: '#FFB703' },
  { id: 'zone_patio', name: 'Patio', color: '#B7C4FF' },
];

const SEED_TABLES = [
  // Main Dining
  { id: 'tbl_01', tableNumber: 1, zoneId: 'zone_main', seats: 4, shape: 'ROUND', status: 'AVAILABLE', x: 60, y: 80, width: 70, height: 70, rotation: 0, currentOrderId: null, waiter: null, guestName: null, guestCount: null, reservedTime: null },
  { id: 'tbl_02', tableNumber: 2, zoneId: 'zone_main', seats: 4, shape: 'ROUND', status: 'OCCUPIED', x: 200, y: 80, width: 70, height: 70, rotation: 0, currentOrderId: 'ord_001', waiter: 'Jenny Wilson', guestName: null, guestCount: 2, reservedTime: null, occupiedAt: new Date(Date.now() - 24 * 60000).toISOString(), orderTotal: 42.50 },
  { id: 'tbl_03', tableNumber: 3, zoneId: 'zone_main', seats: 6, shape: 'RECTANGLE', status: 'OCCUPIED', x: 340, y: 70, width: 120, height: 60, rotation: 0, currentOrderId: 'ord_010', waiter: 'Marco Diaz', guestName: null, guestCount: 4, reservedTime: null, occupiedAt: new Date(Date.now() - 18 * 60000).toISOString(), orderTotal: 67.80 },
  { id: 'tbl_04', tableNumber: 4, zoneId: 'zone_main', seats: 2, shape: 'SQUARE', status: 'RESERVED', x: 60, y: 220, width: 60, height: 60, rotation: 0, currentOrderId: null, waiter: null, guestName: 'Johnson', guestCount: 2, reservedTime: '19:00' },
  { id: 'tbl_05', tableNumber: 5, zoneId: 'zone_main', seats: 4, shape: 'ROUND', status: 'OCCUPIED', x: 200, y: 220, width: 70, height: 70, rotation: 0, currentOrderId: 'ord_011', waiter: 'Jenny Wilson', guestName: null, guestCount: 3, reservedTime: null, occupiedAt: new Date(Date.now() - 35 * 60000).toISOString(), orderTotal: 89.25 },
  { id: 'tbl_06', tableNumber: 6, zoneId: 'zone_main', seats: 8, shape: 'RECTANGLE', status: 'OCCUPIED', x: 340, y: 210, width: 140, height: 60, rotation: 0, currentOrderId: 'ord_002', waiter: 'Luca Ferretti', guestName: null, guestCount: 6, reservedTime: null, occupiedAt: new Date(Date.now() - 45 * 60000).toISOString(), orderTotal: 124.50 },
  // Bar
  { id: 'tbl_07', tableNumber: 7, zoneId: 'zone_bar', seats: 2, shape: 'SQUARE', status: 'AVAILABLE', x: 60, y: 80, width: 50, height: 50, rotation: 0, currentOrderId: null, waiter: null, guestName: null, guestCount: null, reservedTime: null },
  { id: 'tbl_08', tableNumber: 8, zoneId: 'zone_bar', seats: 2, shape: 'SQUARE', status: 'OCCUPIED', x: 160, y: 80, width: 50, height: 50, rotation: 0, currentOrderId: 'ord_003', waiter: 'Aisha Patel', guestName: null, guestCount: 1, reservedTime: null, occupiedAt: new Date(Date.now() - 12 * 60000).toISOString(), orderTotal: 18.75 },
  { id: 'tbl_09', tableNumber: 9, zoneId: 'zone_bar', seats: 2, shape: 'SQUARE', status: 'AVAILABLE', x: 260, y: 80, width: 50, height: 50, rotation: 0, currentOrderId: null, waiter: null, guestName: null, guestCount: null, reservedTime: null },
  { id: 'tbl_10', tableNumber: 10, zoneId: 'zone_bar', seats: 2, shape: 'SQUARE', status: 'BILLED', x: 360, y: 80, width: 50, height: 50, rotation: 0, currentOrderId: 'ord_004', waiter: 'Aisha Patel', guestName: null, guestCount: 2, reservedTime: null, occupiedAt: null, orderTotal: 34.00 },
];

/* ── Store ───────────────────────────────────────────────────────────────── */

class TableStore {
  constructor() {
    this.listeners = new Set();
    this.state = this._load();
  }

  _load() {
    const initial = {
      tables: JSON.parse(JSON.stringify(SEED_TABLES)),
      zones: JSON.parse(JSON.stringify(SEED_ZONES)),
      activeZone: null, // null = show all
    };
    if (typeof localStorage === 'undefined') {
      return initial;
    }
    try {
      const data = localStorage.getItem(STORAGE_KEY);
      if (data) {
        const parsed = JSON.parse(data);
        if (parsed && Array.isArray(parsed.tables) && Array.isArray(parsed.zones)) {
          return {
            tables: parsed.tables,
            zones: parsed.zones,
            activeZone: parsed.activeZone || null,
          };
        }
      }
    } catch (e) {
      console.warn('[TableStore] Corrupted tables state detected, resetting to seed defaults:', e);
      try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    }
    this._save(initial);
    return initial;
  }

  _save(state) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      }
    } catch (e) {
      console.error('[TableStore] Error saving table store', e);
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

  /* ── Tables ────────────────────────────────────────────────────────────── */

  getTables(zoneId = null) {
    if (zoneId) return this.state.tables.filter(t => t.zoneId === zoneId);
    return [...this.state.tables];
  }

  getTableById(id) {
    return this.state.tables.find(t => t.id === id) || null;
  }

  getTableByNumber(num) {
    return this.state.tables.find(t => t.tableNumber === num) || null;
  }

  addTable(data) {
    const maxNum = this.state.tables.reduce((max, t) => Math.max(max, t.tableNumber), 0);
    const table = {
      id: `tbl_${Date.now().toString(36)}`,
      tableNumber: data.tableNumber || maxNum + 1,
      zoneId: data.zoneId || 'zone_main',
      seats: Number(data.seats) || 4,
      shape: data.shape || 'ROUND',
      status: 'AVAILABLE',
      x: data.x || 60,
      y: data.y || 80,
      width: data.width || (data.shape === 'RECTANGLE' ? 120 : data.shape === 'SQUARE' ? 60 : 70),
      height: data.height || (data.shape === 'RECTANGLE' ? 60 : data.shape === 'SQUARE' ? 60 : 70),
      rotation: 0,
      currentOrderId: null,
      waiter: null,
      guestName: null,
      guestCount: null,
      reservedTime: null,
    };
    this.state.tables.push(table);
    this._notify();
    return table;
  }

  updateTable(id, updates) {
    const idx = this.state.tables.findIndex(t => t.id === id);
    if (idx === -1) return null;
    this.state.tables[idx] = { ...this.state.tables[idx], ...updates };
    this._notify();
    return this.state.tables[idx];
  }

  deleteTable(id) {
    this.state.tables = this.state.tables.filter(t => t.id !== id);
    this._notify();
  }

  moveTable(id, x, y) {
    const table = this.state.tables.find(t => t.id === id);
    if (!table) return;
    table.x = Math.max(0, x);
    table.y = Math.max(0, y);
    this._notify();
  }

  resizeTable(id, width, height) {
    const table = this.state.tables.find(t => t.id === id);
    if (!table) return;
    table.width = Math.max(30, width);
    table.height = Math.max(30, height);
    this._notify();
  }

  rotateTable(id) {
    const table = this.state.tables.find(t => t.id === id);
    if (!table) return;
    table.rotation = (table.rotation + 90) % 360;
    // Swap width/height on rotation
    const tmp = table.width;
    table.width = table.height;
    table.height = tmp;
    this._notify();
  }

  updateTableStatus(id, status, extra = {}) {
    const table = this.state.tables.find(t => t.id === id);
    if (!table) return null;
    table.status = status;
    if (status === 'OCCUPIED') {
      table.occupiedAt = new Date().toISOString();
    }
    if (status === 'AVAILABLE') {
      table.currentOrderId = null;
      table.waiter = null;
      table.guestName = null;
      table.guestCount = null;
      table.reservedTime = null;
      table.occupiedAt = null;
      table.orderTotal = 0;
      table.heldCart = null;
    }
    Object.assign(table, extra);
    this._notify();
    return table;
  }

  /**
   * Save a held cart to a table (for Hold Order → Table sync).
   */
  saveHeldCart(tableId, cart, total) {
    const table = this.state.tables.find(t => t.id === tableId);
    if (!table) return;
    table.heldCart = JSON.parse(JSON.stringify(cart || []));
    table.orderTotal = total || 0;
    this._notify();
  }

  /**
   * Load the held cart from a table and clear it.
   */
  loadHeldCart(tableId) {
    const table = this.state.tables.find(t => t.id === tableId);
    if (!table || !table.heldCart) return null;
    const cart = table.heldCart;
    table.heldCart = null;
    this._notify();
    return cart;
  }

  /**
   * Find a table that has a held cart (for Resume flow).
   */
  getTableWithHeldCart(tableId) {
    return this.state.tables.find(t => t.id === tableId && t.heldCart && t.heldCart.length > 0) || null;
  }

  seatGuests(id, guestCount, guestName = null) {
    return this.updateTableStatus(id, 'OCCUPIED', {
      guestCount: guestCount || null,
      guestName: guestName || null,
    });
  }

  reserveTable(id, guestName, guestCount, time) {
    return this.updateTableStatus(id, 'RESERVED', {
      guestName,
      guestCount: guestCount || null,
      reservedTime: time || null,
    });
  }

  /* ── Zones ─────────────────────────────────────────────────────────────── */

  getZones() {
    return [...this.state.zones];
  }

  getZoneById(id) {
    return this.state.zones.find(z => z.id === id) || null;
  }

  addZone(data) {
    const zone = {
      id: `zone_${Date.now().toString(36)}`,
      name: data.name || 'New Zone',
      color: data.color || '#9e8f78',
    };
    this.state.zones.push(zone);
    this._notify();
    return zone;
  }

  updateZone(id, updates) {
    const idx = this.state.zones.findIndex(z => z.id === id);
    if (idx === -1) return null;
    this.state.zones[idx] = { ...this.state.zones[idx], ...updates };
    this._notify();
    return this.state.zones[idx];
  }

  deleteZone(id) {
    // Move tables in this zone to first remaining zone
    const remaining = this.state.zones.filter(z => z.id !== id);
    if (remaining.length > 0) {
      this.state.tables.forEach(t => {
        if (t.zoneId === id) t.zoneId = remaining[0].id;
      });
    }
    this.state.zones = remaining;
    this._notify();
  }

  setActiveZone(zoneId) {
    this.state.activeZone = zoneId;
    this._notify();
  }

  /* ── Stats ─────────────────────────────────────────────────────────────── */

  getStats(zoneId = null) {
    const tables = zoneId ? this.state.tables.filter(t => t.zoneId === zoneId) : this.state.tables;
    return {
      total: tables.length,
      available: tables.filter(t => t.status === 'AVAILABLE').length,
      occupied: tables.filter(t => t.status === 'OCCUPIED').length,
      reserved: tables.filter(t => t.status === 'RESERVED').length,
      billed: tables.filter(t => t.status === 'BILLED').length,
      totalSeats: tables.reduce((sum, t) => sum + (t.seats || 0), 0),
    };
  }

  /* ── Backend Sync ────────────────────────────────────────────────────── */

  /**
   * Update table occupancy based on active orders from the backend.
   * Tables with non-fulfilled orders are marked OCCUPIED.
   * @param {Array} orders - Array of MasterOrder objects from the backend
   */
  syncFromOrders(orders) {
    if (!Array.isArray(orders)) return;

    // Collect table IDs with active (non-fulfilled, non-cancelled) orders
    const activeTables = new Map();
    for (const order of orders) {
      if (!order.table_id) continue;
      const orderStatus = (order.status || '').toUpperCase();
      if (orderStatus === 'FULFILLED' || orderStatus === 'CANCELLED') continue;

      // Check if any sub-ticket is still active
      const hasActiveSubticket = (order.sub_tickets || []).some(st => {
        const s = (st.status || '').toUpperCase();
        return s !== 'FULFILLED' && s !== 'CANCELLED';
      });
      if (!hasActiveSubticket && orderStatus !== 'PENDING' && orderStatus !== 'PROCESSING') continue;

      activeTables.set(order.table_id, {
        orderId: order.order_id,
        total: order.total || 0,
        createdAt: order.created_at,
      });
    }

    // Update table statuses
    let changed = false;
    for (const table of this.state.tables) {
      const tableNum = String(table.tableNumber);
      const active = activeTables.get(tableNum);

      if (active && table.status !== 'OCCUPIED') {
        table.status = 'OCCUPIED';
        table.currentOrderId = active.orderId;
        table.occupiedAt = active.createdAt || new Date().toISOString();
        table.orderTotal = active.total;
        changed = true;
      } else if (!active && table.status === 'OCCUPIED' && table.currentOrderId) {
        // Order was fulfilled — mark as AVAILABLE
        table.status = 'AVAILABLE';
        table.currentOrderId = null;
        table.waiter = null;
        table.occupiedAt = null;
        table.orderTotal = 0;
        changed = true;
      }
    }

    if (changed) this._notify();
  }
}

export const tableStore = new TableStore();
