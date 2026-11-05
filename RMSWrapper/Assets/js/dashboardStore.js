import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';
import { ws } from './ws.js';

/**
 * dashboardStore.js — Superadmin Dashboard Analytics & Sales Store
 * Tracks revenue, total order volume, AOV, and top sellers in real-time.
 */

const STORAGE_KEY = 'rms_dashboard_analytics';

/** Zero-state analytics so a fresh or wiped install starts at 0, not fake demo data. */
const DEFAULT_ANALYTICS = {
  totalRevenue: 0,
  totalOrders: 0,
  activeTables: 0,
  maxTables: 0,
  topSellers: []
};

class DashboardStore {
  constructor() {
    this.listeners = new Set();
    this.state = this._load();
    if (typeof ws !== 'undefined' && ws.on) {
      ws.on('ORDER_STATUS_CHANGED', (payload) => {
        if (payload?.action === 'WIPE') this.reset();
      });
      ws.on('SETTINGS_UPDATED', (payload) => {
        if (payload?.action === 'WIPE') this.reset();
      });
    }
  }

  _load() {
    if (typeof localStorage === 'undefined') {
      return JSON.parse(JSON.stringify(DEFAULT_ANALYTICS));
    }
    try {
      const data = safeGetStorage(STORAGE_KEY);
      if (data) {
        const parsed = JSON.parse(data);
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.topSellers)) {
          return {
            totalRevenue: Number.isFinite(Number(parsed.totalRevenue)) ? Number(parsed.totalRevenue) : 0,
            totalOrders: Number.isFinite(Number(parsed.totalOrders)) ? Number(parsed.totalOrders) : 0,
            activeTables: Number.isFinite(Number(parsed.activeTables)) ? Number(parsed.activeTables) : 0,
            maxTables: Number.isFinite(Number(parsed.maxTables)) ? Number(parsed.maxTables) : 0,
            topSellers: parsed.topSellers,
            seenOrders: parsed.seenOrders || {}
          };
        }
      }
    } catch (e) {
      console.warn('[DashboardStore] Corrupted dashboard state detected, resetting:', e);
      try { safeRemoveStorage(STORAGE_KEY); } catch (_) {}
    }
    this._save(DEFAULT_ANALYTICS);
    return JSON.parse(JSON.stringify(DEFAULT_ANALYTICS));
  }

  _save(state) {
    try {
      if (typeof localStorage !== 'undefined') {
        safeSetStorage(STORAGE_KEY, JSON.stringify(state));
      }
    } catch (e) {
      console.error('[DashboardStore] Error saving dashboard store', e);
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

  /** Reset all dashboard metrics to zero (called after wipe). */
  reset() {
    this.state = JSON.parse(JSON.stringify(DEFAULT_ANALYTICS));
    this._notify();
  }

  recordTransaction(orderId, cart, total) {
    if (!this.state.seenOrders) this.state.seenOrders = {};
    const isNewOrder = orderId && !this.state.seenOrders[orderId];
    if (orderId) this.state.seenOrders[orderId] = true;

    this.state.totalRevenue = Number((this.state.totalRevenue + total).toFixed(2));
    if (isNewOrder || !orderId) {
      this.state.totalOrders += 1;
    }

    for (const c of cart || []) {
      const item = c.item || c;
      const qty = c.qty || c.quantity || 1;
      const price = item?.sellingPrice || item?.price || 0;
      const rev = price * qty;
      if (!item?.id && !item?.name) continue;
      const existing = this.state.topSellers.find(s => s.id === item.id || s.name === item.name);
      if (existing) {
        existing.qty += qty;
        existing.revenue = Number((existing.revenue + rev).toFixed(2));
      } else {
        this.state.topSellers.push({
          id: item.id,
          name: item.name,
          qty,
          revenue: rev,
          img: item.image || item.img || ''
        });
      }
    }
    this.state.topSellers.sort((a, b) => b.revenue - a.revenue);
    this._notify();
  }
}

export const dashboardStore = new DashboardStore();
