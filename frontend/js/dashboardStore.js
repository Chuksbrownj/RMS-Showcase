import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';

/**
 * dashboardStore.js — Superadmin Dashboard Analytics & Sales Store
 * Tracks revenue, total order volume, AOV, and top sellers in real-time.
 */

const STORAGE_KEY = 'rms_dashboard_analytics';

const SEED_ANALYTICS = {
  totalRevenue: 54200.00,
  totalOrders: 1240,
  activeTables: 32,
  maxTables: 45,
  topSellers: [
    { id: 'steak_250g', name: 'Dry-Aged Tomahawk', qty: 142, revenue: 12496.00, img: 'https://lh3.googleusercontent.com/aida-public/AB6AXuCGOz9LP8hn595QIAZGmsBOv-Ot1EoH3UNtPofKGnP8uAY2WmtJ-WoHsJaJjbe0B6Te4PYvhmq7INvRJorWL8SbKMEYfoXTRIf_8zTa3iYZoROEDSoiHZzt2uv64bUP1KNIHDAGhA_VvL6XLhv2NVXQb1F9MA5zcHkPNkLowtLJWRZdRBwl8sVf0YUFZ_xKv9nL2CinDxZib7PJ4E79TTz_lNdgTaoqnWMZa7klNSU4sNiNcU3yStZggA' },
    { id: 'cocktail_01', name: 'UJ Negroni', qty: 328, revenue: 6560.00, img: 'https://lh3.googleusercontent.com/aida-public/AB6AXuCw7lq7O044v7CwARgEATF9rmyPZJRQ2hYpqyAeFZ8T95HiKKa8goZ3G6r0PhqJhpbYc_031pskaRoz89ybt3LP1sgmwU4j5LWK5SjS73LPN0HovzcbpPdcb02ImdYUWak6C5U3_28KToNg81CCbu_rcGPHmnSd_OArB4V6jnWqzL9kPmOoy2Arud-r6b-lNcxj3Y7EIUKYrXnXAbNAVekRrVSKYJqh-wublWc1o0iO8vqOBBPbBQkxkA' }
  ]
};

class DashboardStore {
  constructor() {
    this.listeners = new Set();
    this.state = this._load();
  }

  _load() {
    if (typeof localStorage === 'undefined') {
      return JSON.parse(JSON.stringify(SEED_ANALYTICS));
    }
    try {
      const data = safeGetStorage(STORAGE_KEY);
      if (data) {
        const parsed = JSON.parse(data);
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.topSellers)) {
          return {
            totalRevenue: Number(parsed.totalRevenue) || SEED_ANALYTICS.totalRevenue,
            totalOrders: Number(parsed.totalOrders) || SEED_ANALYTICS.totalOrders,
            activeTables: Number(parsed.activeTables) || SEED_ANALYTICS.activeTables,
            maxTables: Number(parsed.maxTables) || SEED_ANALYTICS.maxTables,
            topSellers: parsed.topSellers,
          };
        }
      }
    } catch (e) {
      console.warn('[DashboardStore] Corrupted dashboard state detected, resetting to seed defaults:', e);
      try { safeRemoveStorage(STORAGE_KEY); } catch (_) {}
    }
    this._save(SEED_ANALYTICS);
    return JSON.parse(JSON.stringify(SEED_ANALYTICS));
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

    // Sort top sellers by revenue
    this.state.topSellers.sort((a, b) => b.revenue - a.revenue);

    this._notify();
  }
}

export const dashboardStore = new DashboardStore();
