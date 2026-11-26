import { getSettings, updateSettings } from './api.js';
import { isAuthenticated, getToken, getWorkspaceId, Workspaces } from './auth.js';
import { ws } from './ws.js';
import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';

const STORAGE_KEY = 'rms_tables';

/* ── Seed Data ──────────────────────────────────────────────────────────── */

// Clean baseline zones — two workspaces, no legacy Patio zone
const SEED_ZONES = [
  { id: 'zone_main', name: 'Main Dining', color: '#4BDCA1', workspace_id: 'RESTAURANT' },
  { id: 'zone_bar',  name: 'bar',         color: '#FFB703', workspace_id: 'BAR_GRILL'  },
];

// Clean baseline tables — 3 round tables for Restaurant, 2 round for Bar & Grill
const SEED_TABLES = [
  // Restaurant – Main Dining
  { id: 'tbl_r1', tableNumber: 1, zone_id: 'zone_main', capacity: 4, shape: 'ROUND', status: 'AVAILABLE', x: 330, y: 80,  width: 80, height: 80, rotation: 0, workspace_id: 'RESTAURANT', name: 'T1', enabled: true, notes: [] },
  { id: 'tbl_r2', tableNumber: 2, zone_id: 'zone_main', capacity: 4, shape: 'ROUND', status: 'AVAILABLE', x: 220, y: 200, width: 80, height: 80, rotation: 0, workspace_id: 'RESTAURANT', name: 'T2', enabled: true, notes: [] },
  { id: 'tbl_r3', tableNumber: 3, zone_id: 'zone_main', capacity: 4, shape: 'ROUND', status: 'AVAILABLE', x: 400, y: 210, width: 80, height: 80, rotation: 0, workspace_id: 'RESTAURANT', name: 'T3', enabled: true, notes: [] },
  // Bar & Grill – bar
  { id: 'tbl_b1', tableNumber: 1, zone_id: 'zone_bar',  capacity: 4, shape: 'ROUND', status: 'AVAILABLE', x: 130, y: 190, width: 80, height: 80, rotation: 0, workspace_id: 'BAR_GRILL',  name: 'T1', enabled: true, notes: [] },
  { id: 'tbl_b2', tableNumber: 2, zone_id: 'zone_bar',  capacity: 4, shape: 'ROUND', status: 'AVAILABLE', x: 260, y: 160, width: 80, height: 80, rotation: 0, workspace_id: 'BAR_GRILL',  name: 'T2', enabled: true, notes: [] },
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

    const triggerSync = () => {
      this.syncFromBackend(true).catch(() => {});
    };

    ws.on('ORDER_CREATED', triggerSync);
    ws.on('ORDER_STATUS_CHANGED', (payload) => {
      if (payload && payload.action === 'WIPE') {
        this.resetWorkspaceTables(payload.workspace_id || 'ALL');
      } else {
        triggerSync();
      }
    });
    ws.on('TRANSACTION_RECORDED', triggerSync);

    // Listen for wipe via settings update
    ws.on('SETTINGS_UPDATED', (payload) => {
      if (payload && payload.action === 'WIPE') {
        this.resetWorkspaceTables(payload.workspace_id || 'ALL');
      } else if (payload && payload.rms_tables_data) {
        triggerSync();
      }
    });
  }

  async syncFromBackend(immediate = false) {
    if (!isAuthenticated() || !getToken()) return;
    if (this._syncTimeout) {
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
        const currentWs = typeof getWorkspaceId === 'function' ? (getWorkspaceId() || '') : '';
        const newTablesStr = JSON.stringify(data.tables);
        const newZonesStr = JSON.stringify(data.zones);
        const oldTablesStr = JSON.stringify(this.state.tables);
        const oldZonesStr = JSON.stringify(this.state.zones);
        const wsChanged = this.state.currentWorkspace !== currentWs;

        if (wsChanged) {
          this.state.currentWorkspace = currentWs;
          this.state.activeZone = null;
        }

        if (newTablesStr !== oldTablesStr || newZonesStr !== oldZonesStr || wsChanged) {
          if (this.isEditing && (newTablesStr !== oldTablesStr || newZonesStr !== oldZonesStr)) {
            console.warn('[TableStore] Data changed on server but local edit mode is active. Skipping override.');
            return;
          }
          // Normalise snake_case fields from DB response so the canvas can use either convention
          this.state.tables = data.tables.map(t => {
            // Always keep both forms in sync so zone lookup never fails
            t.zone_id = t.zone_id || t.zoneId || '';
            t.zoneId  = t.zone_id;
            t.workspace_id  = t.workspace_id  || t.workspaceId || '';
            t.workspaceId   = t.workspace_id;
            // Restore tableNumber from name or table_number column
            if (t.table_number !== undefined && !t.tableNumber) t.tableNumber = t.table_number;
            if (!t.tableNumber && t.name) {
              const m = t.name.match(/\d+/);
              if (m) t.tableNumber = parseInt(m[0]);
            }
            if (!t.name) t.name = `T${t.tableNumber || '?'}`;
            // Normalise capacity — backend stores it as 'capacity', seed uses 'seats'
            if (!t.capacity && t.seats) t.capacity = t.seats;
            if (!t.seats && t.capacity) t.seats = t.capacity;
            return t;
          });
          this.state.zones = data.zones.map(z => {
            z.workspace_id = z.workspace_id || z.workspaceId || '';
            z.workspaceId  = z.workspace_id;
            return z;
          });
          if (typeof localStorage !== 'undefined') {
            safeSetStorage(STORAGE_KEY, JSON.stringify(this.state));
          }
          this._notify();
        }
        return;
      }
      // Backend has no tables yet (fresh DB). Do NOT auto-push stale seed data.
      // The user will create their layout via the editor.
      console.info('[TableStore] Backend returned empty table data — starting with clean canvas.');
      this.state.tables = [];
      this.state.zones  = [];
      safeRemoveStorage(STORAGE_KEY);
      this._notify(true);
    } catch (err) {
      if (err.name === 'AbortError') return;
      console.warn('[TableStore] Failed to sync tables from backend:', err);
    } finally {
      resolve();
    }
  }, delay);
});
  }

  _load() {
    const currentWs = getWorkspaceId();
    const empty = {
      tables: [],
      zones: [],
      activeZone: null,
      workspaceConfig: { RESTAURANT: true, BAR_GRILL: true },
      currentWorkspace: currentWs || '',
    };
    if (typeof localStorage === 'undefined') {
      return empty;
    }
    try {
      const data = safeGetStorage(STORAGE_KEY);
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
      console.warn('[TableStore] Corrupted tables state detected, resetting to empty canvas:', e);
      try { safeRemoveStorage(STORAGE_KEY); } catch (_) {}
    }
    // No localStorage data — return empty; syncFromBackend will populate from DB
    return empty;
  }

  _save(state, skipBackend = false) {
    try {
      if (typeof localStorage !== 'undefined') {
        if (this._saveTimeout) clearTimeout(this._saveTimeout);
        this._saveTimeout = setTimeout(() => {
          safeSetStorage(STORAGE_KEY, JSON.stringify(state));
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

  getTableByNumber(num, workspaceId = null) {
    const n = parseInt(num, 10);
    if (isNaN(n)) return null;
    const targetWs = workspaceId || (typeof getWorkspaceId === 'function' ? getWorkspaceId() : null);
    if (targetWs && targetWs !== 'GLOBAL' && targetWs !== 'ALL') {
      const found = this.state.tables.find(t => {
        const tWs = t.workspace_id || t.workspaceId;
        return parseInt(t.tableNumber, 10) === n && tWs === targetWs;
      });
      if (found) return found;
    }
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

  resetWorkspaceTables(workspaceId) {
    const ws = (workspaceId || '').toUpperCase().trim();
    if (Array.isArray(this.state.tables)) {
      this.state.tables.forEach(t => {
        const tw = (t.workspace_id || t.workspaceId || '').toUpperCase().trim();
        if (!ws || tw === ws) {
          t.status = 'AVAILABLE';
          t.currentOrderId = null;
          t.orderTotal = 0;
          t.occupiedAt = null;
          t.waiter = null;
          t.guestName = null;
          t.guestCount = null;
          t.reservedTime = null;
          t.activeOrders = [];
        }
      });
      this._save();
      this._notify();
    }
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
    if (!ws || ws === 'GLOBAL' || ws === 'ALL') return [...this.state.tables];
    // Filter tables by workspace
    return this.state.tables.filter(t => (t.workspace_id || t.workspaceId) === ws);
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
    const ws = typeof getWorkspaceId === 'function'
      ? (getWorkspaceId() || '').toUpperCase()
      : (window.getWorkspaceId ? (window.getWorkspaceId() || '').toUpperCase() : '');
    let zones = this.state.zones || [];
    if (ws === 'RESTAURANT' || ws === 'BAR_GRILL') {
      const wsTables = this.getTables();
      const wsZoneIds = new Set(wsTables.map(t => t.zone_id || t.zoneId).filter(Boolean));
      zones = zones.filter(z => {
        const zWs = (z.workspace_id || z.workspaceId || '').toUpperCase();
        return zWs === ws || (!zWs && wsZoneIds.has(z.id));
      });
    }
    return [...zones];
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
        // Update both camelCase and snake_case zone references
        if ((t.zone_id || t.zoneId) === id) {
          t.zone_id = remaining[0].id;
          t.zoneId  = remaining[0].id;
        }
      });
    }
    this.state.zones = remaining;
    this._notify();
  }

  setActiveZone(zoneId) {
    this.state.activeZone = zoneId;
    this._notify(true);
  }

  /**
   * Prepares table store state when switching workspaces so stale zone filters
   * never keep displaying the previous workspace's tables.
   */
  reloadForWorkspace(workspaceId = null) {
    const targetWs = workspaceId !== null && workspaceId !== undefined
      ? workspaceId
      : (typeof getWorkspaceId === 'function' ? (getWorkspaceId() || '') : '');
    this.state.currentWorkspace = targetWs;
    this.state.activeZone = null;
    this._notify(true);
  }

  /* ── Wipe ──────────────────────────────────────────────────────────────── */

  /**
   * Reset all tables for a workspace back to AVAILABLE status and clear any
   * held carts, guest info and notes. Called after a data wipe.
   * @param {string} workspaceId - 'ALL' / '' to reset all, or specific workspace
   */
  resetWorkspaceTables(workspaceId) {
    const wsUpper = workspaceId ? workspaceId.toUpperCase().trim() : 'ALL';
    const isGlobal = !wsUpper || wsUpper === 'ALL' || wsUpper === 'GLOBAL';

    this.state.tables = this.state.tables.map(t => {
      const tws = (t.workspace_id || t.workspaceId || '').toUpperCase();
      if (isGlobal || tws === wsUpper) {
        return {
          ...t,
          status: 'AVAILABLE',
          heldCart: null,
          orderTotal: 0,
          guestCount: null,
          guestName: null,
          reservedTime: null,
          notes: [],
        };
      }
      return t;
    });
    this._notify(true); // skipBackend: don't re-upload just-wiped tables
    console.info(`[TableStore] Reset tables to AVAILABLE for workspace: ${wsUpper}`);
  }

  /* ── Stats ─────────────────────────────────────────────────────────────── */

  getStats(zoneId = null) {
    const tables = this.getTables(zoneId);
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
