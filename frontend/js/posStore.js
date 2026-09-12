/**
 * posStore.js — Real-Time POS Cart, Table Drafts, and Held Orders Store
 * Manages open tabs, per-table draft auto-saving, ticket IDs, and paused order holding/resuming.
 */

import { getSettings, updateSettings } from './api.js';
import { isAuthenticated, getToken, getWorkspaceId } from './auth.js';
import { inventoryStore } from './inventoryStore.js';
import { showToast } from './main.js';
import { ws } from './ws.js';

const STORAGE_KEY = 'rms_pos_state';
const CFD_BROADCAST_CHANNEL = 'rms_cfd_sync';

function buildAuthHeaders() {
  const token = localStorage.getItem('rms_auth_token') || localStorage.getItem('auth_token') || localStorage.getItem('token');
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

const DEFAULT_POS_STATE = {
  currentOrderNumber: 104,
  currentTable: '12',
  orderType: 'DINE_IN',
  guests: 2,
  editingOrderId: null,
  tableDrafts: {
    '12': [
      { item: { id: 'steak_250g', name: 'Dry-Aged Tomahawk (250g)', price: 38.00, sellingPrice: 38.00, entity: 'RESTAURANT' }, qty: 1, notes: 'Medium Rare' },
      { item: { id: 'grill_salad', name: 'Charred Asparagus Salad', price: 9.50, sellingPrice: 9.50, entity: 'RESTAURANT' }, qty: 1, notes: '' },
      { item: { id: 'wine_01', name: 'Reserve Pinot Noir', price: 16.00, sellingPrice: 16.00, entity: 'BAR' }, qty: 2, notes: 'Glass' }
    ]
  },
  cartStatus: {
    '12': 'dispatched',
    '08': 'dispatched',
    '04': 'dispatched'
  },
  openTabs: {
    '12': {
      table: '12',
      tableName: 'Table 12',
      guests: 2,
      waiter: 'Jenny Wilson',
      orderNumber: 101,
      orderId: 'ord_101',
      openedAt: Date.now() - 18 * 60 * 1000,
      cart: [
        { item: { id: 'steak_250g', name: 'Dry-Aged Tomahawk (250g)', price: 38.00, sellingPrice: 38.00, entity: 'RESTAURANT' }, qty: 1, notes: 'Medium Rare' },
        { item: { id: 'grill_salad', name: 'Charred Asparagus Salad', price: 9.50, sellingPrice: 9.50, entity: 'RESTAURANT' }, qty: 1, notes: '' },
        { item: { id: 'wine_01', name: 'Reserve Pinot Noir', price: 16.00, sellingPrice: 16.00, entity: 'BAR' }, qty: 2, notes: 'Glass' }
      ]
    },
    '08': {
      table: '08',
      tableName: 'Table 08',
      guests: 3,
      waiter: 'Marco Esposito',
      orderNumber: 102,
      orderId: 'ord_102',
      openedAt: Date.now() - 34 * 60 * 1000,
      cart: [
        { item: { id: 'grilled_ribs', name: 'Smoked Bourbon Ribs', price: 26.00, sellingPrice: 26.00, entity: 'GRILL' }, qty: 2, notes: 'Extra smoky' },
        { item: { id: 'beer_pint_01', name: 'Craft IPA (Pint)', price: 6.50, sellingPrice: 6.50, entity: 'BAR' }, qty: 3, notes: 'Chilled glasses' }
      ]
    },
    '04': {
      table: '04',
      tableName: 'Table 04',
      guests: 4,
      waiter: 'Sam Okafor',
      orderNumber: 103,
      orderId: 'ord_103',
      openedAt: Date.now() - 48 * 60 * 1000,
      cart: [
        { item: { id: 'burger_classic', name: 'Truffle Angus Burger', price: 18.50, sellingPrice: 18.50, entity: 'GRILL' }, qty: 3, notes: 'Well done' },
        { item: { id: 'soft_drink_01', name: 'Craft Lemonade', price: 4.00, sellingPrice: 4.00, entity: 'BAR' }, qty: 4, notes: 'With ice' },
        { item: { id: 'dessert_01', name: 'Chocolate Lava Fondant', price: 11.00, sellingPrice: 11.00, entity: 'RESTAURANT' }, qty: 2, notes: 'Vanilla ice cream' }
      ]
    }
  },
  heldOrders: [
    {
      id: 'hold_901',
      table: '04',
      guests: 4,
      customerName: 'VIP Lounge (Alex)',
      time: '14 mins ago',
      timestamp: Date.now() - 14 * 60 * 1000,
      cart: [
        { item: { id: 'steak_250g', name: 'Dry-Aged Tomahawk (250g)', price: 38.00, entity: 'RESTAURANT' }, qty: 2, notes: 'Medium Rare' },
        { item: { id: 'wine_01', name: 'Reserve Pinot Noir', price: 16.00, entity: 'BAR' }, qty: 1, notes: 'Bottle' }
      ],
      total: 96.60
    }
  ]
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

    ws.on('SETTINGS_UPDATED', (payload) => {
      if (payload && (payload.rms_pos_data || payload.rms_tables_data)) {
        this.syncFromBackend().catch(() => {});
      }
    });
  }

  async syncFromBackend() {
    if (!isAuthenticated() || !getToken()) {
      this.isHydrating = false;
      return;
    }
    try {
      const settings = await getSettings();
      if (settings && settings.rms_pos_data) {
        const parsed = typeof settings.rms_pos_data === 'string'
          ? JSON.parse(settings.rms_pos_data)
          : settings.rms_pos_data;
        if (parsed && typeof parsed === 'object') {
          if (parsed.currentOrderNumber && parsed.currentOrderNumber > (this.state.currentOrderNumber || 0)) {
            this.state.currentOrderNumber = parsed.currentOrderNumber;
          }
          if (parsed.openTabs && typeof parsed.openTabs === 'object') {
            this.state.openTabs = { ...this.state.openTabs, ...parsed.openTabs };
          }
          if (parsed.tableDrafts && typeof parsed.tableDrafts === 'object') {
            this.state.tableDrafts = { ...parsed.tableDrafts, ...this.state.tableDrafts };
          }
          if (parsed.cartStatus && typeof parsed.cartStatus === 'object') {
            this.state.cartStatus = { ...this.state.cartStatus, ...parsed.cartStatus };
          }
          if (Array.isArray(parsed.heldOrders) && parsed.heldOrders.length > 0) {
            const existingHeldIds = new Set(this.state.heldOrders.map(h => h.id));
            parsed.heldOrders.forEach(h => {
              if (!existingHeldIds.has(h.id)) {
                this.state.heldOrders.push(h);
              }
            });
          }
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
          }
          return;
        }
      }
      this._syncToBackend(this.state);
    } catch (err) {
      console.warn('[PosStore] Failed to sync POS state from backend settings:', err);
    } finally {
      this.isHydrating = false;
      this.listeners.forEach(cb => {
        try { cb(this.state); } catch (e) { console.error(e); }
      });
    }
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
       const stateToSync = this._pendingSyncState;
       this._pendingSyncState = null;
       
       try {
         await updateSettings({
           rms_pos_data: JSON.stringify({
             currentOrderNumber: stateToSync.currentOrderNumber,
             currentTable: stateToSync.currentTable,
             orderType: stateToSync.orderType,
             guests: stateToSync.guests,
             editingOrderId: stateToSync.editingOrderId,
             tableDrafts: stateToSync.tableDrafts,
             cartStatus: stateToSync.cartStatus,
             openTabs: stateToSync.openTabs,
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
      const data = localStorage.getItem(STORAGE_KEY);
      if (!data || data === 'undefined' || data === 'null') {
        this._save(DEFAULT_POS_STATE);
        return JSON.parse(JSON.stringify(DEFAULT_POS_STATE));
      }
      const parsed = JSON.parse(data);
        if (parsed && typeof parsed === 'object') {
          return {
            currentOrderNumber: Number(parsed.currentOrderNumber) || DEFAULT_POS_STATE.currentOrderNumber,
            currentTable: String(parsed.currentTable || DEFAULT_POS_STATE.currentTable),
            orderType: parsed.orderType || DEFAULT_POS_STATE.orderType,
            guests: Number(parsed.guests) || DEFAULT_POS_STATE.guests,
            tableDrafts: (parsed.tableDrafts && typeof parsed.tableDrafts === 'object') ? parsed.tableDrafts : DEFAULT_POS_STATE.tableDrafts,
              rejectedOrders: Array.isArray(parsed.rejectedOrders) ? parsed.rejectedOrders : [],
            cartStatus: (parsed.cartStatus && typeof parsed.cartStatus === 'object') ? parsed.cartStatus : DEFAULT_POS_STATE.cartStatus,
            openTabs: (parsed.openTabs && typeof parsed.openTabs === 'object') ? parsed.openTabs : DEFAULT_POS_STATE.openTabs,
            heldOrders: Array.isArray(parsed.heldOrders) ? parsed.heldOrders : DEFAULT_POS_STATE.heldOrders,
          };
        }
    } catch (e) {
      console.warn('[PosStore] Corrupted state detected, resetting to defaults:', e);
      try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    }
    this._save(DEFAULT_POS_STATE);
    return JSON.parse(JSON.stringify(DEFAULT_POS_STATE));
  }

  _save(state = this.state, immediate = false) {
    if (!state) return Promise.resolve();
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      }
      return this._syncToBackend(state, immediate);
    } catch (e) {
      console.error('[PosStore] Error saving pos store', e);
      return Promise.resolve();
    }
  }

  _broadcastCFDUpdate(eventType = 'CFD_CART_UPDATE', extra = {}) {
    const tableId = this.getCurrentTable();
    const items = this.getCurrentCart();
    const orderNumber = this.getCurrentOrderNumber();
    const orderType = this.getOrderType();
    const server = this.getServer();
    
    const payload = {
      tableId,
      orderNumber,
      items,
      orderType,
      serverName: server?.name,
      cartStatus: this.getCartStatus(tableId),
      timestamp: Date.now(),
      ...extra
    };

    if (cfdBroadcastChannel) {
      try {
        cfdBroadcastChannel.postMessage({ type: eventType, payload });
      } catch (e) {
        console.warn('[PosStore] Broadcast postMessage error:', e);
      }
    }
  }

  broadcastPaymentSuccess(payload) {
    if (cfdBroadcastChannel) {
      try {
        cfdBroadcastChannel.postMessage({ type: 'CFD_PAYMENT_SUCCESS', payload });
      } catch (e) {
        console.warn('[PosStore] Broadcast payment success error:', e);
      }
    }
  }

  _notify(eventType = 'CFD_CART_UPDATE', extra = {}) {
    this._save(this.state);
    this._broadcastCFDUpdate(eventType, extra);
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

  getCurrentTable() {
    return this.state.currentTable || '12';
  }

  getGuests() {
    return this.state.guests || 2;
  }

  getOrderType() {
    return this.state.orderType || this.state._orderType || (String(this.getCurrentTable()).startsWith('Walk-in') ? 'WALK_IN' : 'DINE_IN');
  }

  setOrderType(type) {
    const normalized = type === 'WALK_IN' ? 'WALK_IN' : 'DINE_IN';
    this.state.orderType = normalized;
    this.state._orderType = normalized;
    this._notify();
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

  getCurrentCart() {
    const tbl = this.getCurrentTable();
    return this.state.tableDrafts[tbl] || [];
  }

  updateCurrentCart(cart) {
    const tbl = this.getCurrentTable();
    this.state.tableDrafts[tbl] = Array.isArray(cart) ? cart : [];
    if (this.getCartStatus(tbl) === 'dispatched') {
      this.setCartStatus(tbl, 'dirty');
    }
    this._notify();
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
          showToast(`Item "${item.name}" is out of stock!`, 'error');
        } else {
          showToast('Insufficient inventory available.', 'error');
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
    this.state.currentTable = String(newTable);
    
    const isTakeout = String(newTable) === 'Takeout' || String(newTable).startsWith('Walk-in');
    this.setOrderType(isTakeout ? 'WALK_IN' : 'DINE_IN');

    if (!this.state.tableDrafts[newTable]) {
      this.state.tableDrafts[newTable] = [];
    }
    this._notify();
    return this.getCurrentCart();
  }

  holdCurrentOrder(customerName = '') {
    const tbl = this.getCurrentTable();
    const cart = this.getCurrentCart();
    if (!cart || cart.length === 0) return null;

    const subtotal = cart.reduce((sum, c) => sum + ((c.item.sellingPrice || c.item.price || 0) * c.qty), 0);
    const total = Number((subtotal * 1.05).toFixed(2));

    const heldItem = {
      id: `hold_${Date.now().toString().slice(-4)}`,
      orderNumber: this.getCurrentOrderNumber(),
      table: tbl,
      guests: this.getGuests(),
      customerName: customerName.trim() || `Table ${tbl}`,
      time: 'Just now',
      timestamp: Date.now(),
      cart: JSON.parse(JSON.stringify(cart)),
      total,
      workspaceId: typeof getWorkspaceId === 'function' ? getWorkspaceId() : ''
    };

    if (!Array.isArray(this.state.heldOrders)) {
      this.state.heldOrders = [];
    }

    this.state.heldOrders.unshift(heldItem);
    this.state.tableDrafts[tbl] = [];
    this._notify();
    return heldItem;
  }

  resumeOrder(heldId) {
    if (!Array.isArray(this.state.heldOrders)) return null;
    const idx = this.state.heldOrders.findIndex(h => h.id === heldId);
    if (idx === -1) return null;

    const held = this.state.heldOrders.splice(idx, 1)[0];
    this.state.currentTable = held.table || '12';
    this.state.guests = held.guests || 2;
    if (held.orderNumber) {
      this.state.currentOrderNumber = held.orderNumber;
    }
    this.state.tableDrafts[this.state.currentTable] = held.cart || [];
    
    this._notify();
    return held;
  }

  deleteHeldOrder(heldId) {
    if (!Array.isArray(this.state.heldOrders)) return;
    this.state.heldOrders = this.state.heldOrders.filter(h => h.id !== heldId);
    this._notify();
  }

  getHeldCount() {
    return this.getHeldOrdersList().length;
  }

  getHeldOrdersList() {
    if (!Array.isArray(this.state.heldOrders)) return [];
    const currentWs = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
    return this.state.heldOrders.filter(h => {
       const hWs = h.workspaceId || '';
       return currentWs === '' || hWs === currentWs;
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
    this._notify();
    return this.state.currentOrderNumber;
  }

  setCartStatus(table, status) {
    if (!this.state.cartStatus) this.state.cartStatus = {};
    if (this.state.cartStatus[table] === status) return; // Prevent duplicate execution & recursion
    this.state.cartStatus[table] = status;
    this._notify();
  }

  getCartStatus(table) {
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
         const tabWs = this.state.openTabs[tblKey].workspaceId || '';
         return currentWs === '' || tabWs === currentWs;
      })
      .map(tblKey => {
      const tab = this.state.openTabs[tblKey];
      const items = Array.isArray(tab.cart) ? tab.cart : (Array.isArray(tab) ? tab : []);
      const subtotal = items.reduce((sum, c) => {
        const p = c.item?.sellingPrice || c.item?.price || c.price || 0;
        const q = c.qty || c.quantity || 1;
        return sum + (p * q);
      }, 0);
      const total = Number((subtotal * 1.085).toFixed(2));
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

  getServer() {
    return this.state.activeServer || {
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
      orderId: orderId,
      openedAt: existing.openedAt || Date.now(),
      cart: clonedCart,
      discount: metadata.discount || existing.discount || { type: 'percent', value: 0 },
      workspaceId: existing.workspaceId !== undefined ? existing.workspaceId : (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '')
    };

    if (!this.state.tableDrafts) this.state.tableDrafts = {};
    this.state.tableDrafts[table] = clonedCart;
    this.state.cartStatus[table] = 'dispatched'; // Force it without early return
    
    this._save();
    this._notify();
  }

  loadOpenTabIntoCart(table) {
    const tabData = this.getOpenTab(table);
    if (!tabData || !tabData.cart) return null;

    this.state.currentTable = String(table);
    this.state.orderType = 'DINE_IN';
    this.state._orderType = 'DINE_IN';
    this.state.guests = tabData.guests || 2;
    this.state._tableName = tabData.tableName || `Table ${table}`;
    this.state._serverName = tabData.waiter || 'Staff';
    if (tabData.orderNumber) this.state.currentOrderNumber = tabData.orderNumber;

    if (!this.state.tableDrafts) this.state.tableDrafts = {};
    this.state.tableDrafts[table] = JSON.parse(JSON.stringify(tabData.cart));
    this.setCartStatus(table, 'dispatched');
    this._notify();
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
      this.setCartStatus(table, 'new');
    }

    if (orderId && Array.isArray(this.state.heldOrders)) {
      this.state.heldOrders = this.state.heldOrders.filter(h => h.id !== orderId && h.orderNumber !== orderId);
    }

    if (this.state.editingOrderId === orderId) {
      this.state.editingOrderId = null;
    }

    this._notify();
    await this._save(this.state, true);
  }

  /**
   * Get settlement data for an open tab (used by both POS and Tables payment flows).
   * Returns null if no open tab exists for the table.
   */
  getSettleData(table) {
    const tab = this.state.openTabs?.[table];
    if (!tab) return null;
    const items = Array.isArray(tab.cart) ? tab.cart : [];
    return {
      table: String(table),
      orderId: tab.orderId || null,
      orderNumber: tab.orderNumber || null,
      items,
      waiter: tab.waiter || 'Staff',
      serverStaffId: tab.serverStaffId || null,
      serverRole: tab.serverRole || null,
      guests: tab.guests || 2,
      discount: tab.discount || { type: 'percent', value: 0 },
    };
  }

  /**
   * Complete settlement: clear the open tab, reset cart status, and notify.
   * Does NOT record transactions or print — callers handle those side effects.
   */
  async completeSettlement(table) {
    await this.clearOpenTab(table);
  }

  /**
   * Full order reset — used by Clear and + New Order.
   * Increments order ID, resets to Walk-in, clears cart, table metadata, and session tags.
   */

  async cancelOrder(tableId, { overridePin = '', reason = '' } = {}) {
    let tab = this.state.openTabs[tableId];
    if (!tab) {
      tab = Object.values(this.state.openTabs || {}).find(t => t.table === String(tableId));
    }
    if (!tab) return;
    
    const orderId = tab.orderId || tab.orderNumber;
    
    // Update backend — propagate errors so caller can handle them
    const body = {};
    if (overridePin) body.override_pin = String(overridePin);
    if (reason) body.reason = reason;

    const res = await fetch('/api/v1/orders/' + orderId + '/cancel', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...buildAuthHeaders() },
      body: JSON.stringify(body)
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      const errMsg = err.error || `HTTP ${res.status}`;
      
      if (res.status === 404 || errMsg.toLowerCase().includes('not found')) {
        console.warn(`[posStore] Order ${orderId} not found on backend. Clearing local tab to prevent ghost orders.`);
        this.clearOpenTab(tableId);
        return;
      }
      
      throw new Error(errMsg);
    }
    
    // Broadcast WebSocket
    if (window.ws && typeof window.ws.send === 'function') {
       window.ws.send({ type: 'CFD_ORDER_CANCELLED', payload: { tableId, orderNumber: orderId } });
    }
    
    // Clear local open tab and await sync
    await this.clearOpenTab(tableId, orderId);
    
    console.log(`[posStore] Order for table ${tableId} cancelled successfully.`);
  }

  hydrateFromExistingOrder(order) {
    if (!order) return;
    this.state.editingOrderId = order.order_id;
    this.state.currentTable = order.table_id || this.state.currentTable;
    
    // Map existing items to cart
    const cart = (order.items || []).map(i => ({
      item: { id: i.item_id, name: i.name, price: i.unit_price, sellingPrice: i.unit_price, entity: i.entity_id },
      qty: i.quantity,
      notes: i.notes,
      kitchen_status: 'dispatched'
    }));

    this.state.tableDrafts[this.state.currentTable] = cart;
    this.state.orderType = order.source === 'WAITSTAFF_TABLET' && !String(this.state.currentTable).startsWith('Walk') ? 'DINE_IN' : 'WALK_IN';
    
    this.setCartStatus(this.state.currentTable, 'dirty');
    this._notify();
    this._syncToBackend();
  }

  reloadWorkspaceState() {
    this.state.tableDrafts = {};
    this.state.cartStatus = {};
    
    // Reset selected table to default Walk-in
    const uniqueId = `Walk-in-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 1000)}`;
    this.state.currentTable = uniqueId;
    this.state.orderType = 'WALK_IN';
    this.state._orderType = 'WALK_IN';
    this.state.guests = 1;
    this.state._tableName = 'Walk-in';
    this.state.tableDrafts[uniqueId] = [];
    this.state.cartStatus[uniqueId] = 'new';
    
    this._save();
    this._notify();
  }

  resetOrderState() {
    // 1. Increment order number
    this.state.currentOrderNumber = (this.state.currentOrderNumber || 101) + 1;

    // 2. Clear the current table's draft cart
    const tbl = this.getCurrentTable();
    if (this.state.tableDrafts) {
      this.state.tableDrafts[tbl] = [];
    }

    // 3. Reset table context back to Walk-in defaults
    const uniqueId = `Walk-in-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 1000)}`;
    this.state.currentTable = uniqueId;
    this.state.tableDrafts[uniqueId] = [];
    this.state.guests = 1;

    // 4. Clear all table metadata set by the Tables module
    this.state._tableName = 'Walk-in';
    this.state._orderType = 'WALK_IN';
    this.state.cartStatus[uniqueId] = 'new';
    this.state.editingOrderId = null;

    // 6. Clear Walk-in draft
    if (!this.state.tableDrafts) this.state.tableDrafts = {};
    this.state.tableDrafts['Walk-in'] = [];

    this._notify();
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
}

export const posStore = new PosStore();
