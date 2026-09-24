import { getSettings, updateSettings } from './api.js';
import { isAuthenticated, getToken, getWorkspaceId, Workspaces } from './auth.js';
import { ws } from './ws.js';

const STORAGE_KEY = 'rms_tables';

/* ── Seed Data ──────────────────────────────────────────────────────────── */

const SEED_ZONES = [
  { id: 'zone_main', name: 'Main Dining', color: '#4BDCA1' },
  { id: 'zone_bar', name: 'Bar', color: '#FFB703' },
  { id: 'zone_patio', name: 'Patio', color: '#B7C4FF' },
];

const SEED_TABLES = [
  // Restaurant tables
  { id: 'tbl_01', tableNumber: 1, zoneId: 'zone_main', seats: 4, shape: 'ROUND', status: 'AVAILABLE', x: 60, y: 80, width: 70, height: 70, rotation: 0, currentOrderId: null, waiter: null, guestName: null, guestCount: null, reservedTime: null, workspace_id: 'RESTAURANT', notes: [] },
  { id: 'tbl_02', tableNumber: 2, zoneId: 'zone_main', seats: 4, shape: 'ROUND', status: 'OCCUPIED', x: 200, y: 80, width: 70, height: 70, rotation: 0, currentOrderId: 'ord_001', waiter: 'Jenny Wilson', guestName: null, guestCount: 2, reservedTime: null, occupiedAt: new Date(Date.now() - 24 * 60000).toISOString(), orderTotal: 42.50, workspace_id: 'RESTAURANT', notes: [] },
  { id: 'tbl_03', tableNumber: 3, zoneId: 'zone_main', seats: 6, shape: 'RECTANGLE', status: 'OCCUPIED', x: 340, y: 70, width: 120, height: 60, rotation: 0, currentOrderId: 'ord_010', waiter: 'Marco Diaz', guestName: null, guestCount: 4, reservedTime: null, occupiedAt: new Date(Date.now() - 18 * 60000).toISOString(), orderTotal: 67.80, workspace_id: 'RESTAURANT', notes: [] },
  { id: 'tbl_04', tableNumber: 4, zoneId: 'zone_main', seats: 2, shape: 'SQUARE', status: 'RESERVED', x: 60, y: 220, width: 60, height: 60, rotation: 0, currentOrderId: null, waiter: null, guestName: 'Johnson', guestCount: 2, reservedTime: '19:00', workspace_id: 'RESTAURANT', notes: [] },
  { id: 'tbl_05', tableNumber: 5, zoneId: 'zone_main', seats: 4, shape: 'ROUND', status: 'OCCUPIED', x: 200, y: 220, width: 70, height: 70, rotation: 0, currentOrderId: 'ord_011', waiter: 'Jenny Wilson', guestName: null, guestCount: 3, reservedTime: null, occupiedAt: new Date(Date.now() - 35 * 60000).toISOString(), orderTotal: 89.25, workspace_id: 'RESTAURANT', notes: [] },
  { id: 'tbl_06', tableNumber: 6, zoneId: 'zone_main', seats: 8, shape: 'RECTANGLE', status: 'OCCUPIED', x: 340, y: 210, width: 140, height: 60, rotation: 0, currentOrderId: 'ord_002', waiter: 'Luca Ferretti', guestName: null, guestCount: 6, reservedTime: null, occupiedAt: new Date(Date.now() - 45 * 60000).toISOString(), orderTotal: 124.50, workspace_id: 'RESTAURANT', notes: [] },
  // Bar & Grill tables
  { id: 'tbl_07', tableNumber: 7, zoneId: 'zone_bar', seats: 2, shape: 'SQUARE', status: 'AVAILABLE', x: 60, y: 80, width: 50, height: 50, rotation: 0, currentOrderId: null, waiter: null, guestName: null, guestCount: null, reservedTime: null, workspace_id: 'BAR_GRILL', notes: [] },
  { id: 'tbl_08', tableNumber: 8, zoneId: 'zone_bar', seats: 2, shape: 'SQUARE', status: 'OCCUPIED', x: 160, y: 80, width: 50, height: 50, rotation: 0, currentOrderId: 'ord_003', waiter: 'Aisha Patel', guestName: null, guestCount: 1, reservedTime: null, occupiedAt: new Date(Date.now() - 12 * 60000).toISOString(), orderTotal: 18.75, workspace_id: 'BAR_GRILL', notes: [] },
  { id: 'tbl_09', tableNumber: 9, zoneId: 'zone_bar', seats: 2, shape: 'SQUARE', status: 'AVAILABLE', x: 260, y: 80, width: 50, height: 50, rotation: 0, currentOrderId: null, waiter: null, guestName: null, guestCount: null, reservedTime: null, workspace_id: 'BAR_GRILL', notes: [] },
  { id: 'tbl_10', tableNumber: 10, zoneId: 'zone_bar', seats: 2, shape: 'SQUARE', status: 'BILLED', x: 360, y: 80, width: 50, height: 50, rotation: 0, currentOrderId: 'ord_004', waiter: 'Aisha Patel', guestName: null, guestCount: 2, reservedTime: null, occupiedAt: null, orderTotal: 34.00, workspace_id: 'BAR_GRILL', notes: [] },
];

/* ── Store ───────────────────────────────────────────────────────────────── */

class TableStore {
  constructor() {
    this.listeners = new Set();
    this.isEditing = false;
    this.state = this._load();
    this._syncTimeout = null;
    this._syncFromBackendTimeout = null;
    this._activeSyncController = null;
    this._saveTimeout = null;

    ws.on('SETTINGS_UPDATED', (payload) => {
      if (payload && (payload.rms_tables_data || payload.rms_pos_data)) {
        this.syncFromBackend().catch(() => {});
      }
    });
  }

  async syncFromBackend() {
    if (!isAuthenticated() || !getToken()) return;
    if (this._syncTimeout) {
      return;
    }

    if (this._syncFromBackendTimeout) {
      clearTimeout(this._syncFromBackendTimeout);
    }

    return new Promise((resolve) => {
      this._syncFromBackendTimeout = setTimeout(async () => {
        if (this._activeSyncController) {
          this._activeSyncController.abort();
        }
        this._activeSyncController = new AbortController();
        const signal = this._activeSyncController.signal;

        try {
          const res = await fetch('/api/v1/tables', {
            headers: {
              'Authorization': `Bearer ${getToken()}`,
              'X-Workspace-ID': typeof getWorkspaceId === 'function' ? getWorkspaceId() : ''
            },
            signal
          });
      if (!res.ok) {
        console.warn('[TableStore] Failed to sync tables from backend:', await res.text());
        return;
      }
      const data = await res.json();
      if (data && Array.isArray(data.tables) && Array.isArray(data.zones)) {
        const newTablesStr = JSON.stringify(data.tables);
        const newZonesStr = JSON.stringify(data.zones);
        const oldTablesStr = JSON.stringify(this.state.tables);
        const oldZonesStr = JSON.stringify(this.state.zones);

        if (newTablesStr !== oldTablesStr || newZonesStr !== oldZonesStr) {
          if (this.isEditing) {
            console.warn('[TableStore] Data changed on server but local edit mode is active. Skipping override.');
            return;
          }
          this.state.tables = data.tables.map(t => {
            if (t.zone_id && !t.zoneId) t.zoneId = t.zone_id;
            if (t.workspace_id && !t.workspaceId) t.workspaceId = t.workspace_id;
            // Restore missing fields from DB mappings
            if (t.table_number !== undefined && t.tableNumber === undefined) t.tableNumber = t.table_number;
            if (!t.tableNumber && t.name) {
               const numMatch = t.name.match(/\d+/);
               if (numMatch) t.tableNumber = parseInt(numMatch[0]);
            }
            if (!t.name) t.name = `T${t.tableNumber}`;
            return t;
          });
          this.state.zones = data.zones.map(z => {
            if (z.workspace_id && !z.workspaceId) z.workspaceId = z.workspace_id;
            return z;
          });
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
          }
          this._notify();
        }
        return;
      }
      
      // If backend has no tables data yet, auto-push our current tables
      if (this.state && Array.isArray(this.state.tables) && this.state.tables.length > 0) {
        this._syncToBackend(this.state);
      }
    } catch (err) {
      if (err.name === 'AbortError') return;
      console.warn('[TableStore] Failed to sync tables from backend:', err);
    } finally {
      resolve();
    }
  }, 300);
});
  }

  _load() {
    const currentWs = getWorkspaceId();
    const initial = {
      tables: JSON.parse(JSON.stringify(SEED_TABLES)),
      zones: JSON.parse(JSON.stringify(SEED_ZONES)),
      activeZone: null, // null = show all
      workspaceConfig: {
        // Track which workspaces have table configurations
        RESTAURANT: true,
        BAR_GRILL: true,
      },
      currentWorkspace: currentWs || '',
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

  _save(state, skipBackend = false) {
    try {
      if (typeof localStorage !== 'undefined') {
        if (this._saveTimeout) clearTimeout(this._saveTimeout);
        this._saveTimeout = setTimeout(() => {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        }, 500);
      }
      if (!this.isEditing && !skipBackend) {
        this._syncToBackend(state);
      }
    } catch (e) {
      console.error('[TableStore] Error saving table store', e);
    }
  }

  async _syncToBackend(state, force = false) {
    if (!isAuthenticated() || !getToken()) return;
    if (this._syncDisabled) return; // Fail-safe check
    
    if (this._syncTimeout) {
      clearTimeout(this._syncTimeout);
      this._syncTimeout = null;
    }

    const doSync = async () => {
      try {
        // Data migration sanitization: fix camelCase property from earlier bug
        const sanitizedTables = state.tables.map(t => {
          if (!t.zone_id && t.zoneId) t.zone_id = t.zoneId;
          if (!t.workspace_id && t.workspaceId) t.workspace_id = t.workspaceId;
          if (!t.name && t.tableNumber) t.name = `T${t.tableNumber}`;
          return t;
        });

        const res = await fetch('/api/v1/tables/layout', {
          method: 'PUT',
          keepalive: true,
          headers: {
            'Authorization': `Bearer ${getToken()}`,
            'Content-Type': 'application/json',
            'X-Workspace-ID': typeof getWorkspaceId === 'function' ? getWorkspaceId() : ''
          },
          body: JSON.stringify({ tables: sanitizedTables, zones: state.zones })
        });
        if (!res.ok) {
           if (res.status === 403) {
             console.warn('[TableStore] Sync forbidden (403). Disabling background sync to prevent loop.');
             this._syncDisabled = true;
           } else {
             const errText = await res.text().catch(() => '');
             console.warn('[TableStore] Failed to sync tables to backend:', errText);
           }
        }
      } catch (err) {
        console.warn('[TableStore] Failed to sync tables to backend:', err);
      }
    };

    if (force) {
      return doSync();
    } else {
      this._syncTimeout = setTimeout(() => {
        this._syncTimeout = null;
        doSync();
      }, 400);
    }
  }

  _notify(skipBackend = false) {
    this._save(this.state, skipBackend);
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
    const ws = window.getWorkspaceId ? window.getWorkspaceId() : null;
    let tables = this.state.tables;
    if (ws === 'RESTAURANT' || ws === 'BAR_GRILL') {
      tables = tables.filter(t => t.workspace_id === ws);
    }
    if (zoneId && zoneId !== 'all') return tables.filter(t => (t.zone_id || t.zoneId) === zoneId);
    return [...tables];
  }

  getTableById(id) {
    return this.state.tables.find(t => t.id === id) || null;
  }

  getTableByNumber(num) {
    const n = parseInt(num, 10);
    return this.state.tables.find(t => parseInt(t.tableNumber, 10) === n) || null;
  }

  addTable(data) {
    const maxNum = this.state.tables.reduce((max, t) => Math.max(max, t.tableNumber), 0);
    const targetZoneId = data.zoneId || 'zone_main';
    const targetZone = this.state.zones.find(z => z.id === targetZoneId);
    let workspaceId = data.workspace_id || (targetZone ? (targetZone.workspace_id || targetZone.workspaceId) : null) || getWorkspaceId();
    if (workspaceId === 'GLOBAL' || workspaceId === 'all') workspaceId = 'RESTAURANT'; // Fallback
    
    const table = {
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `tbl-${Date.now().toString(36)}-${Math.random().toString(36).substr(2, 5)}`,
      tableNumber: data.tableNumber || maxNum + 1,
      zone_id: data.zone_id || data.zoneId || 'zone_main',
      capacity: Number(data.capacity || data.seats) || 4,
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
      workspace_id: workspaceId,
      notes: [],
    };
    table.name = data.name || `T${table.tableNumber}`;
    this.state.tables.push(table);
    this._notify();
    return table;
  }

  updateTable(id, updates) {
    const idx = this.state.tables.findIndex(t => t.id === id);
    if (idx === -1) return null;
    
    // Map zoneId to zone_id if present
    if (updates.zoneId !== undefined) {
      updates.zone_id = updates.zoneId;
      delete updates.zoneId;
    }
    
    // Preserve workspace_id unless explicitly updating it
    const updated = { ...this.state.tables[idx], ...updates };
    if (!updates.workspace_id) {
      updated.workspace_id = this.state.tables[idx].workspace_id;
    }
    this.state.tables[idx] = updated;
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

  async updateTableStatus(id, status, extra = {}) {
    const table = this.state.tables.find(t => t.id === id);
    if (!table) return null;
    
    // Save previous state for rollback
    const prevStatus = table.status;
    const prevExtra = { ...table };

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
    this._notify(true); // skip backend layout sync, we do it targeted!

    try {
      const res = await fetch(`/api/v1/tables/${id}`, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${getToken()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ status })
      });
      if (!res.ok) {
        throw new Error(await res.text());
      }
    } catch (err) {
      console.warn('[TableStore] Failed to PATCH table status, rolling back:', err);
      // Rollback
      table.status = prevStatus;
      Object.assign(table, prevExtra);
      this._notify(true);
    }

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
   * Get tables for the current workspace.
   * Filters tables by workspace_id if the user is workspace-scoped.
   * Global users (Super Admin) see all tables.
   */
  getTablesForWorkspace(workspaceId = null) {
    const ws = workspaceId || getWorkspaceId();
    // Global users (empty workspace_id) see all tables
    if (!ws) return [...this.state.tables];
    // Filter tables by workspace
    return this.state.tables.filter(t => t.workspace_id === ws);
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

  /* ── Notes ─────────────────────────────────────────────────────────────── */

  addTableNote(tableId, text) {
    const table = this.state.tables.find(t => t.id === tableId);
    if (!table) return null;
    if (!table.notes) table.notes = [];
    table.notes.push({ id: `note_${Date.now()}`, text, createdAt: new Date().toISOString() });
    this._notify();
    return table;
  }

  deleteTableNote(tableId, noteId) {
    const table = this.state.tables.find(t => t.id === tableId);
    if (!table || !table.notes) return null;
    table.notes = table.notes.filter(n => n.id !== noteId);
    this._notify();
    return table;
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
      workspace_id: data.workspace_id || getWorkspaceId(),
    };
    if (zone.workspace_id === 'GLOBAL' || zone.workspace_id === 'all') zone.workspace_id = 'RESTAURANT'; // Fallback
    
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
}

export const tableStore = new TableStore();
