/**
 * transactionStore.js — Global Transaction Ledger
 * Records completed transactions (paid orders).
 */
import { ws } from './ws.js';
import { listTransactions, createTransaction } from './api.js';
import { isAuthenticated, getToken, getWorkspaceId } from './auth.js';
import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';

function hasValidAuthToken() {
  return (typeof isAuthenticated === 'function' && isAuthenticated()) && !!getToken();
}

const STORAGE_KEY = 'rms_transactions';
const QUEUE_KEY = 'rms_transactions_queue';

class TransactionStore {
  constructor() {
    this.listeners = new Set();
    this.state = this._loadLocal();
  }

  _loadLocal() {
    if (typeof localStorage === 'undefined') return { transactions: [] };
    try {
      const data = safeGetStorage(STORAGE_KEY);
      if (data) {
        const parsed = JSON.parse(data);
        if (parsed && Array.isArray(parsed.transactions) && parsed.transactions.length > 0) {
          return { transactions: parsed.transactions.map(t => this._normalizeTx(t)) };
        }
      }
    } catch (e) {
      console.warn('[TransactionStore] Corrupted transactions state detected, resetting:', e);
      try { safeRemoveStorage(STORAGE_KEY); } catch (_) { }
    }
    const initial = { transactions: [] };
    this._saveLocal(initial);
    return initial;
  }

  _saveLocal(state) {
    try {
      if (typeof localStorage !== 'undefined') {
        safeSetStorage(STORAGE_KEY, JSON.stringify(state));
      }
    } catch (e) {
      console.error('[TransactionStore] Error saving transaction store', e);
    }
  }

  _queuedTransactionIds() {
    const q = this.getQueue();
    const ids = new Set();
    for (const rawEntry of q) {
      const entry = this._queueEntry(rawEntry);
      const payload = entry.payload;
      if (!payload) continue;
      const txs = Array.isArray(payload.transactions) ? payload.transactions : [payload];
      for (const tx of txs) {
        if (tx?.id) ids.add(tx.id);
        if (tx?.paymentBatchId) ids.add(tx.paymentBatchId);
      }
      if (payload.idempotency_key) ids.add(payload.idempotency_key);
    }
    return ids;
  }

  clearWorkspace(workspaceId) {
    const wsUpper = (workspaceId || '').toString().toUpperCase().trim();
    const isGlobal = !wsUpper || wsUpper === 'ALL' || wsUpper === 'GLOBAL';
    if (isGlobal) {
      this.state.transactions = [];
    } else {
      this.state.transactions = (this.state.transactions || []).filter(t => {
        const tws = (t.workspace_id || '').toUpperCase().trim();
        return tws && tws !== wsUpper && tws !== 'ALL' && tws !== 'GLOBAL';
      });
    }
    try {
      const q = this.getQueue();
      const kept = isGlobal ? [] : q.filter(rawEntry => {
        const entry = this._queueEntry(rawEntry);
        const txs = Array.isArray(entry.payload?.transactions)
          ? entry.payload.transactions : [entry.payload];
        return txs.some(tx => {
          const tws = (tx?.workspace_id || '').toUpperCase().trim();
          return tws && tws !== wsUpper && tws !== 'ALL' && tws !== 'GLOBAL';
        });
      });
      this.saveQueue(kept);
    } catch (_) { }
    this._notify();
  }

  clearAll() {
    this.state.transactions = [];
    this.saveQueue([]);
    this._notify();
  }

  _normalizeTx(t) {
    if (!t || typeof t !== 'object') return t;
    let extraCharges = [];
    if (Array.isArray(t.extraCharges)) {
      extraCharges = t.extraCharges;
    } else if (Array.isArray(t.extra_charges)) {
      extraCharges = t.extra_charges;
    } else if (typeof t.extra_charges_json === 'string' && t.extra_charges_json.trim()) {
      try {
        const parsedCharges = JSON.parse(t.extra_charges_json);
        if (Array.isArray(parsedCharges)) extraCharges = parsedCharges;
      } catch (_) {}
    }
    const computedExtra = extraCharges.reduce((sum, ch) => {
      if (!ch) return sum;
      const type = String(ch.type || 'fixed').toLowerCase();
      let amt = Number(ch.amount) || 0;
      if (type === 'percent' || type === 'percentage') {
        amt = Math.max(0, (Number(t.subtotal) || 0) - (Number(t.discountAmount ?? t.discount_amount) || 0)) * (amt / 100);
      }
      return sum + amt;
    }, 0);
    const explicitExtra = Number(t.extraChargesTotal ?? t.extra_charges_total ?? 0);
    return {
      ...t,
      orderId: t.orderId || t.order_id || t.id,
      orderType: t.orderType || t.order_type || 'WALK_IN',
      paymentMethod: t.paymentMethod || t.payment_method || 'Cash',
      receiptPrinted: t.receiptPrinted ?? t.receipt_printed ?? false,
      discountAmount: Number(t.discountAmount ?? t.discount_amount ?? 0),
      discountType: t.discountType || t.discount_type || '',
      extraCharges,
      extraChargesTotal: explicitExtra > 0 ? explicitExtra : Number(computedExtra.toFixed(2)),
      calculatedTip: Number(t.calculatedTip ?? t.calculated_tip ?? 0),
      amountPaid: Number(t.amountPaid ?? t.amount_paid ?? t.total ?? 0),
      payerLabel: t.payerLabel || t.payer_label || '',
    };
  }

  async initRealtime() {
    if (!hasValidAuthToken()) {
      console.warn("Skipping TransactionStore fetch: User is not logged in yet.");
      return;
    }

    try {
      const res = await listTransactions();
      if (res && Array.isArray(res.transactions)) {
        const normalized = res.transactions.map(t => this._normalizeTx(t));
        if (normalized.length > 0) {
          const serverIds = new Set(normalized.map(t => t.id));
          const queuedIds = this._queuedTransactionIds();
          const pendingLocal = (this.state.transactions || []).filter(t =>
            !serverIds.has(t.id) && (queuedIds.has(t.id) || queuedIds.has(t.paymentBatchId))
          );
          this.state.transactions = [...normalized, ...pendingLocal];
          this._notify();
        } else {
          // Server returned empty: only keep genuinely queued (unsent) local transactions
          const queuedIds = this._queuedTransactionIds();
          this.state.transactions = (this.state.transactions || []).filter(t =>
            queuedIds.has(t.id) || queuedIds.has(t.paymentBatchId)
          );
          this._notify();
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        console.debug('[TransactionStore] Fetch aborted due to tab switch');
        return;
      }
      console.error('[TransactionStore] Failed to fetch remote transactions:', err);
    }

    if (typeof ws !== 'undefined' && ws.on && !this._wsBound) {
      this._wsBound = true;
      ws.on('TRANSACTION_RECORDED', (payload) => {
        const norm = this._normalizeTx(payload);
        const exists = this.state.transactions.find(t => t.id === norm.id);
        if (!exists) {
          this.state.transactions.unshift(norm);
          this._notify();
        }
      });
      ws.on('ORDER_STATUS_CHANGED', (payload) => {
        if (payload?.action === 'WIPE') this.clearWorkspace(payload.workspace_id);
      });
      ws.on('SETTINGS_UPDATED', (payload) => {
        if (payload?.action === 'WIPE') this.clearWorkspace(payload.workspace_id);
      });
    }

    this.syncQueue();
  }

  async fetchTransactions() {
    if (!hasValidAuthToken()) {
      console.warn("Skipping TransactionStore fetch: User is not logged in yet.");
      return;
    }
    return this.initRealtime();
  }

  /**
   * syncWithBackend — workspace-safe full refresh.
   *
   * Unlike initRealtime() (which merges server+local), this method:
   * 1. Clears the local transaction cache completely.
   * 2. Re-fetches from the backend using the current JWT (which carries the
   *    active workspace_id after a workspace switch).
   * 3. Does NOT merge local-only transactions — the server is the source of
   *    truth after a workspace switch.
   *
   * Called by the rms:workspace-changed handler in every module that
   * subscribes to transactions.
   */
  async syncWithBackend() {
    if (!hasValidAuthToken()) {
      console.warn('[TransactionStore] syncWithBackend: not authenticated, skipping');
      return;
    }

    try {
      const res = await listTransactions();
      if (res && Array.isArray(res.transactions)) {
        const normalized = res.transactions.map(t => this._normalizeTx(t));
        // Server is authoritative. Only keep local transactions genuinely in the upload queue.
        const serverIds = new Set(normalized.map(t => t.id));
        const queuedIds = this._queuedTransactionIds();
        const pendingLocal = (Array.isArray(this.state.transactions) ? this.state.transactions : []).filter(t =>
          !serverIds.has(t.id) && (queuedIds.has(t.id) || queuedIds.has(t.paymentBatchId))
        );
        this.state.transactions = [...pendingLocal, ...normalized];
        this._notify();
        console.info(`[TransactionStore] syncWithBackend: loaded ${normalized.length} transactions for current scope (kept ${pendingLocal.length} pending local)`);
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        console.debug('[TransactionStore] syncWithBackend aborted due to tab switch');
        return;
      }
      console.error('[TransactionStore] syncWithBackend failed:', err);
    }
  }

  getQueue() {
    try {
      const q = safeGetStorage(QUEUE_KEY);
      if (q) return JSON.parse(q);
    } catch (e) { }
    return [];
  }

  saveQueue(q) {
    try { safeSetStorage(QUEUE_KEY, JSON.stringify(q)); } catch (e) { }
  }

  _queueEntry(entry) {
    // Backward compatibility: older builds queued the raw payload object.
    if (entry && entry.payload) return entry;
    return { payload: entry, idempotencyKey: this._keyForPayload(entry) };
  }

  _keyForPayload(payload) {
    if (!payload || typeof payload !== 'object') return '';
    const txs = Array.isArray(payload.transactions) ? payload.transactions : [payload];
    return payload.idempotency_key || txs[0]?.paymentBatchId || txs[0]?.id || '';
  }

  _removeQueuedByKey(key) {
    if (!key) return;
    const q = this.getQueue();
    const next = q.filter(entry => this._queueEntry(entry).idempotencyKey !== key);
    if (next.length !== q.length) this.saveQueue(next);
  }

  async syncQueue() {
    if (!hasValidAuthToken() || this._syncingQueue) return;
    this._syncingQueue = true;
    try {
      const q = this.getQueue();
      if (!q.length) return;
      const remaining = [];
      for (const rawEntry of q) {
        const entry = this._queueEntry(rawEntry);
        const payload = entry.payload;
        const idempotencyKey = entry.idempotencyKey || this._keyForPayload(payload);
        if (!idempotencyKey) {
          console.error('[TransactionStore] Dropping queued transaction without a stable idempotency key');
          continue;
        }

        try {
          await createTransaction(payload, {
            headers: { 'Idempotency-Key': idempotencyKey }
          });
        } catch (e) {
          const message = String(e?.message || '');
          const status = Number(e?.status || 0);

          // A 409 "already been processed" / "different request body" means the
          // server already has this key. Re-sending the same body cannot help;
          // a concurrent "being processed" response is retryable.
          if (status === 409 && !/being processed/i.test(message)) {
            console.warn('[TransactionStore] Dropping already-processed queued transaction:', message);
            continue;
          }
          if (status === 400 || /invalid request body|order_id is required|payment is incomplete|overpayment|underpayment/i.test(message)) {
            console.error('[TransactionStore] Dropping invalid queued transaction:', message);
            continue;
          }
          remaining.push({ payload, idempotencyKey, queuedAt: entry.queuedAt || Date.now(), attempts: (entry.attempts || 0) + 1 });
        }
      }
      this.saveQueue(remaining);
    } finally {
      this._syncingQueue = false;
    }
  }

  _notify() {
    this._saveLocal(this.state);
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

  recordTransactionBatch(txs, expectedTotal) {
    if (!Array.isArray(this.state.transactions)) {
      this.state.transactions = [];
    }

    // Generate client-side timestamp and unique ID for each tx in the batch
    const now = Date.now();
    const batchId = `batch_${now}_${Math.floor(Math.random() * 1000)}`;

    const formattedTxs = txs.map((tx, idx) => {
      const formattedItems = tx.items.map(c => {
        const itemObj = c.item || c;
        const price = itemObj.sellingPrice || itemObj.price || 0;
        return {
          id: itemObj.id || '',
          name: itemObj.name || 'Unknown Item',
          price: price,
          qty: c.qty || 1,
          subtotal: price * (c.qty || 1),
          entity: itemObj.entity || itemObj.category || 'KITCHEN'
        };
      });

      return {
        ...tx,
        id: `tx_${now}_${idx}`,
        workspace_id: tx.workspace_id || (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || 'RESTAURANT',
        timestamp: now,
        items: formattedItems,
        paymentBatchId: batchId,
        amountPaid: Number(tx.amountPaid) || 0,
        calculatedTip: Number(tx.calculatedTip) || 0,
        receiptPrinted: !!tx.receiptPrinted
      };
    });

    // Unshift each transaction so they appear at the top
    for (let i = formattedTxs.length - 1; i >= 0; i--) {
      this.state.transactions.unshift(formattedTxs[i]);
    }
    this._notify();

    const payload = {
      expected_total: expectedTotal,
      idempotency_key: batchId,
      transactions: formattedTxs
    };

    createTransaction(payload, {
      headers: { 'Idempotency-Key': batchId }
    }).then(() => {
      this._removeQueuedByKey(batchId);

      // Forcefully wipe the associated table data from tableStore on successful server sync
      const tableId = formattedTxs[0]?.table;
      if (tableId && String(tableId).startsWith('tbl_')) {
        import('./tableStore.js').then(({ tableStore }) => {
          tableStore.updateTableStatus(tableId, 'AVAILABLE');
        }).catch(err => console.warn('Failed to wipe tableStore on sync', err));
      }
    }).catch(err => {
      const status = Number(err?.status || 0);
      const message = String(err?.message || '');
      if (status === 409 && !/being processed/i.test(message)) {
        // The server already committed this exact batch but the response was
        // lost. Do not create a duplicate queue entry.
        this._removeQueuedByKey(batchId);
        return;
      }
      if (status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429) {
        console.error('[TransactionStore] Payment rejected; not queueing:', message);
        return;
      }

      console.warn('[TransactionStore] Offline! Queuing batch for later sync.', err);
      const q = this.getQueue();
      q.push({ payload, idempotencyKey: batchId, queuedAt: Date.now(), attempts: 1 });
      this.saveQueue(q);
    });

    return formattedTxs;
  }

  // Legacy single-transaction fallback (redirects to batch)
  recordTransaction(txData) {
    return this.recordTransactionBatch([txData], txData.total)[0];
  }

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
    const list = Array.isArray(this.state.transactions) ? this.state.transactions : [];
    const currentWs = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
    if (!currentWs) return list;
    return list.filter(tx => !tx.workspace_id || tx.workspace_id === currentWs);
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
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setHours(23, 59, 59, 999);
    return this.getAll().filter(tx => {
      const ts = tx.timestamp || 0;
      return ts >= start.getTime() && ts <= end.getTime();
    });
  }

  /**
   * Convenience: get transactions for yesterday.
   */
  getYesterday() {
    const start = new Date();
    start.setDate(start.getDate() - 1);
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setDate(end.getDate() - 1);
    end.setHours(23, 59, 59, 999);
    return this.getAll().filter(tx => {
      const ts = tx.timestamp || 0;
      return ts >= start.getTime() && ts <= end.getTime();
    });
  }

  /**
   * Convenience: get transactions for the past 7 days (including today).
   * Spans a complete 7-day operational window (today - 6 days through end of today).
   */
  getThisWeek() {
    const now = new Date();
    const start = new Date(now);
    start.setDate(now.getDate() - 6);
    start.setHours(0, 0, 0, 0);
    const end = new Date(now);
    end.setHours(23, 59, 59, 999);
    return this.getAll().filter(tx => {
      const ts = tx.timestamp || 0;
      return ts >= start.getTime() && ts <= end.getTime();
    });
  }

  /**
   * Convenience: get transactions for the current calendar month.
   */
  getThisMonth() {
    const now = new Date();
    const first = new Date(now.getFullYear(), now.getMonth(), 1);
    first.setHours(0, 0, 0, 0);
    const last = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    last.setHours(23, 59, 59, 999);
    return this.getAll().filter(tx => {
      const ts = tx.timestamp || 0;
      return ts >= first.getTime() && ts <= last.getTime();
    });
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
        const start = new Date(now);
        start.setDate(now.getDate() - 13);
        start.setHours(0, 0, 0, 0);
        const end = new Date(now);
        end.setDate(now.getDate() - 7);
        end.setHours(23, 59, 59, 999);
        return this.getByDateRange(start, end);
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

  /**
   * Find a transaction by order ID or transaction ID.
   * @param {string} orderId
   * @returns {object|null}
   */
  getByOrderId(orderId) {
    if (!orderId) return null;
    return this.getAll().find(t => t.orderId === orderId || t.id === orderId) || null;
  }

  /**
   * Refund/Cancel a transaction in the ledger.
   * @param {string} orderId
   * @param {string} reason
   * @returns {object|null}
   */
  refundTransaction(orderId, reason = 'Order cancelled from KDS') {
    const tx = this.getByOrderId(orderId);
    if (!tx) return null;
    tx.status = 'REFUNDED';
    tx.refundReason = reason;
    tx.refundedAt = Date.now();
    this._notify();
    return tx;
  }

  /**
   * Partially refund a transaction in the ledger.
   * @param {string} id - Transaction ID or Order ID
   * @param {number} amount - Amount refunded
   * @param {Array<string>} items - Items refunded log
   * @param {string} manager - Manager who authorized it
   * @returns {object|null}
   */
  refundPartial(id, amount, items, manager) {
    const tx = this.getByOrderId(id);
    if (!tx) return null;

    tx.status = 'PARTIAL_REFUND';
    tx.refundedAmount = (tx.refundedAmount || 0) + amount;

    // Check if fully refunded
    if (tx.refundedAmount >= tx.total) {
      tx.status = 'REFUNDED';
    }

    if (!tx.refundLogs) tx.refundLogs = [];
    tx.refundLogs.push({
      timestamp: Date.now(),
      amount: amount,
      items: items,
      manager: manager
    });

    this._notify();
    return tx;
  }
}

export const transactionStore = new TransactionStore();
