/**
 * transactionStore.js — Global Transaction Ledger
 * Records completed transactions (paid orders).
 */

const STORAGE_KEY = 'rms_transactions';

const SEED_TRANSACTIONS = [
  {
    id: 'tx_984120',
    orderId: 'ord_1001',
    timestamp: Date.now() - 1000 * 60 * 18,
    items: [
      { id: '1', name: 'Jollof Rice with Smoked Goat Meat', price: 4500, qty: 2, subtotal: 9000 },
      { id: '4', name: 'Chapman Cocktail', price: 1800, qty: 2, subtotal: 3600 }
    ],
    subtotal: 12600,
    tax: 630,
    total: 13230,
    paymentMethod: 'Card',
    orderType: 'DINE_IN',
    table: 'Table 4',
    receiptPrinted: true,
    waiter: 'Jenny Wilson',
    serverStaffId: 'emp_001',
    serverRole: 'WAITER'
  },
  {
    id: 'tx_984119',
    orderId: 'ord_1002',
    timestamp: Date.now() - 1000 * 60 * 52,
    items: [
      { id: '2', name: 'Egusi Soup with Pounded Yam', price: 5200, qty: 1, subtotal: 5200 },
      { id: '5', name: 'Fresh Palm Wine', price: 1500, qty: 1, subtotal: 1500 }
    ],
    subtotal: 6700,
    tax: 335,
    total: 7035,
    paymentMethod: 'Cash',
    orderType: 'DINE_IN',
    table: 'Table 7',
    receiptPrinted: false,
    waiter: 'Jenny Wilson',
    serverStaffId: 'emp_001',
    serverRole: 'WAITER'
  },
  {
    id: 'tx_984118',
    orderId: 'ord_1003',
    timestamp: Date.now() - 1000 * 60 * 140,
    items: [
      { id: '3', name: 'Suya Spiced Grilled Ribeye', price: 8500, qty: 2, subtotal: 17000 },
      { id: '6', name: 'Midnight Negroni', price: 2500, qty: 2, subtotal: 5000 }
    ],
    subtotal: 22000,
    tax: 1100,
    total: 23100,
    paymentMethod: 'Card',
    orderType: 'DINE_IN',
    table: 'Table 2',
    receiptPrinted: true,
    waiter: 'Jenny Wilson',
    serverStaffId: 'emp_001',
    serverRole: 'WAITER'
  },
  {
    id: 'tx_984117',
    orderId: 'ord_1004',
    timestamp: Date.now() - 1000 * 60 * 60 * 25,
    items: [
      { id: '1', name: 'Jollof Rice with Smoked Goat Meat', price: 4500, qty: 3, subtotal: 13500 },
      { id: '4', name: 'Chapman Cocktail', price: 1800, qty: 3, subtotal: 5400 }
    ],
    subtotal: 18900,
    tax: 945,
    total: 19845,
    paymentMethod: 'Mobile',
    orderType: 'WALK_IN',
    table: 'Walk-In',
    receiptPrinted: true,
    waiter: 'Jenny Wilson',
    serverStaffId: 'emp_001',
    serverRole: 'WAITER'
  }
];

class TransactionStore {
  constructor() {
    this.listeners = new Set();
    this.state = this._load();
  }

  _load() {
    if (typeof localStorage === 'undefined') {
      return { transactions: [...SEED_TRANSACTIONS] };
    }
    try {
      const data = localStorage.getItem(STORAGE_KEY);
      if (data) {
        const parsed = JSON.parse(data);
        if (parsed && Array.isArray(parsed.transactions) && parsed.transactions.length > 0) {
          return { transactions: parsed.transactions };
        }
      }
    } catch (e) {
      console.warn('[TransactionStore] Corrupted transactions state detected, resetting:', e);
      try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    }
    const initial = { transactions: [...SEED_TRANSACTIONS] };
    this._save(initial);
    return initial;
  }

  _save(state) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      }
    } catch (e) {
      console.error('[TransactionStore] Error saving transaction store', e);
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

  recordTransaction({ orderId, items, subtotal, tax, total, paymentMethod, orderType, table, receiptPrinted, waiter, serverStaffId, serverRole }) {
    const transaction = {
      id: `tx_${Date.now().toString().slice(-6)}`,
      orderId,
      timestamp: Date.now(),
      items: JSON.parse(JSON.stringify(items)),
      subtotal,
      tax,
      total,
      paymentMethod,
      orderType,
      table,
      receiptPrinted: !!receiptPrinted, // defaults to false
      waiter: waiter || 'Staff',
      serverStaffId: serverStaffId || null,
      serverRole: serverRole || null,
    };

    if (!Array.isArray(this.state.transactions)) {
      this.state.transactions = [];
    }

    this.state.transactions.unshift(transaction);
    this._notify();
    return transaction;
  }

  /* ── Receipt Print Status ──────────────────────────────────────────────── */

  /**
   * Mark a transaction's receipt as printed.
   * @param {string} txId - Transaction ID (e.g. 'tx_123456')
   * @returns {boolean} true if found and updated
   */
  markReceiptPrinted(txId) {
    const tx = this.state.transactions.find(t => t.id === txId);
    if (!tx) return false;
    if (tx.receiptPrinted) return true; // already marked
    tx.receiptPrinted = true;
    this._notify();
    return true;
  }

  /**
   * Get count of unprinted transactions.
   * @returns {number}
   */
  getUnprintedCount() {
    return this.getAll().filter(tx => !tx.receiptPrinted).length;
  }

  /* ── Date Range Filtering ─────────────────────────────────────────────── */

  /**
   * Get all transactions.
   */
  getAll() {
    return Array.isArray(this.state.transactions) ? this.state.transactions : [];
  }

  /**
   * Filter transactions by a start/end date range (inclusive).
   * Dates are ISO strings (YYYY-MM-DD) or timestamps.
   * @param {string|number} startDate
   * @param {string|number} endDate
   * @returns {Array}
   */
  getByDateRange(startDate, endDate) {
    const start = startDate instanceof Date ? startDate.getTime()
      : typeof startDate === 'string' ? new Date(startDate + 'T00:00:00').getTime()
      : startDate;
    const end = endDate instanceof Date ? endDate.getTime()
      : typeof endDate === 'string' ? new Date(endDate + 'T23:59:59.999').getTime()
      : endDate;

    return this.getAll().filter(tx => {
      const ts = tx.timestamp || 0;
      return ts >= start && ts <= end;
    });
  }

  /**
   * Convenience: get transactions for today.
   */
  getToday() {
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    return this.getByDateRange(todayStr, todayStr);
  }

  /**
   * Convenience: get transactions for yesterday.
   */
  getYesterday() {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    const yesterdayStr = d.toISOString().slice(0, 10);
    return this.getByDateRange(yesterdayStr, yesterdayStr);
  }

  /**
   * Convenience: get transactions for the current week (Mon–Sun).
   */
  getThisWeek() {
    const now = new Date();
    const day = now.getDay();
    const monday = new Date(now);
    monday.setDate(now.getDate() - day + 1);
    monday.setHours(0, 0, 0, 0);
    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);
    sunday.setHours(23, 59, 59, 999);
    return this.getByDateRange(monday, sunday);
  }

  /**
   * Compute summary stats for a filtered set.
   * @param {Array} txs
   * @returns {{ count: number, revenue: number, avgOrder: number }}
   */
  getStats(txs = null) {
    const list = txs || this.getAll();
    const count = list.length;
    const revenue = list.reduce((sum, tx) => sum + (tx.total || 0), 0);
    const avgOrder = count > 0 ? revenue / count : 0;
    return { count, revenue: Number(revenue.toFixed(2)), avgOrder: Number(avgOrder.toFixed(2)) };
  }

  /* ── Period Comparison ────────────────────────────────────────────────── */

  /**
   * Get the previous period's transactions for comparison.
   * E.g., if current filter is 'week', returns last week's transactions.
   * @param {string} filterKey — 'today', 'yesterday', 'week', 'month', 'all'
   * @returns {Array}
   */
  getPreviousPeriod(filterKey) {
    const now = new Date();
    switch (filterKey) {
      case 'today': {
        const d = new Date(now);
        d.setDate(d.getDate() - 1);
        const s = d.toISOString().slice(0, 10);
        return this.getByDateRange(s, s);
      }
      case 'yesterday': {
        const d = new Date(now);
        d.setDate(d.getDate() - 2);
        const s = d.toISOString().slice(0, 10);
        return this.getByDateRange(s, s);
      }
      case 'week': {
        const day = now.getDay();
        const lastMon = new Date(now);
        lastMon.setDate(now.getDate() - day + 1 - 7);
        lastMon.setHours(0, 0, 0, 0);
        const lastSun = new Date(lastMon);
        lastSun.setDate(lastMon.getDate() + 6);
        lastSun.setHours(23, 59, 59, 999);
        return this.getByDateRange(lastMon, lastSun);
      }
      case 'month': {
        const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0);
        return this.getByDateRange(lastMonth, lastMonthEnd);
      }
      default:
        return [];
    }
  }

  /**
   * Calculate percentage change between two values.
   * @returns {{ change: number, label: string, direction: 'up'|'down'|'flat' }}
   */
  calcChange(current, previous) {
    if (previous === 0) return { change: 0, label: current > 0 ? '+New' : '—', direction: 'flat' };
    const pct = ((current - previous) / Math.abs(previous)) * 100;
    const rounded = Math.round(pct * 10) / 10;
    if (rounded > 0) return { change: rounded, label: `+${rounded}%`, direction: 'up' };
    if (rounded < 0) return { change: rounded, label: `${rounded}%`, direction: 'down' };
    return { change: 0, label: '0%', direction: 'flat' };
  }

  /* ── Backend Sync ──────────────────────────────────────────────────────── */

  /**
   * Sync transactions from the backend orders API.
   * Converts MasterOrder records into the local transaction format.
   */
  async syncFromBackend() {
    try {
      const { listOrders } = await import('./api.js');
      const response = await listOrders();
      const orders = response.orders || [];

      if (orders.length === 0) return;

      // Merge server orders into local transactions
      for (const order of orders) {
        const txId = `tx_${order.order_id.replace(/[^a-zA-Z0-9]/g, '').slice(-8)}`;
        const exists = this.state.transactions.find(t => t.id === txId || t.orderId === order.order_id);
        if (exists) continue;

        // Parse created_at (could be ISO string or unix timestamp)
        let timestamp = Date.now();
        if (order.created_at) {
          const parsed = new Date(order.created_at);
          if (!isNaN(parsed.getTime())) {
            timestamp = parsed.getTime();
          }
        }

        // Convert items to transaction item format
        const items = (order.items || []).map(item => ({
          item: {
            id: item.item_id,
            name: item.name,
            sellingPrice: item.unit_price,
            entity: item.entity_id,
          },
          qty: item.quantity,
          price: item.unit_price,
          notes: item.notes || '',
        }));

        this.state.transactions.unshift({
          id: txId,
          orderId: order.order_id,
          timestamp,
          items,
          subtotal: order.subtotal || 0,
          tax: order.tax || 0,
          total: order.total || 0,
          paymentMethod: 'Cash',
          orderType: order.source === 'WAITSTAFF_TABLET' ? 'DINE_IN' : 'WALK_IN',
          table: order.table_id || 'Walk-in',
          receiptPrinted: false,
          waiter: 'Staff',
          serverStaffId: null,
          serverRole: null,
        });
      }

      this._notify();
    } catch (err) {
      console.warn('[TransactionStore] Backend sync unavailable:', err);
    }
  }
}

export const transactionStore = new TransactionStore();
