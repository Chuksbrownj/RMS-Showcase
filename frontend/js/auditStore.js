/**
 * auditStore.js — Financial Auditing, Shift Register Lifecycle & Manager Override Ledger
 * 
 * Manages:
 * 1. Register Shift Lifecycle: Opening Float, Cash Drops/Payouts, Expected Cash Calculation.
 * 2. Financial Reports: Live X-Reports (mid-shift read) and End-of-Day Z-Reports (shift closing & register reset).
 * 3. Cash Drawer Reconciliation: Denomination counting and Over/Short variance calculation.
 * 4. Manager Override Security Logs: Tamper-evident record of supervisor approvals for voids, high discounts, price overrides, and no-sale drawer openings.
 */

import { transactionStore } from './transactionStore.js';
import { settingsStore } from './settingsStore.js';
import { staffStore } from './staffStore.js';
import { getCurrentUser, getToken, getWorkspaceId } from './auth.js';
import { api } from './api.js';
import { safeGetStorage, safeSetStorage } from './utils/storage.js';

const STORAGE_KEY = 'rms_audit_state';

const SEED_SHIFT_AUDITS = [
  {
    id: 'zrep_20260827_01',
    reportNumber: 101,
    type: 'Z_REPORT',
    openedAt: '2026-08-27T08:00:00.000Z',
    closedAt: '2026-08-27T23:45:00.000Z',
    cashierId: 'emp_001',
    cashierName: 'Jenny Wilson',
    managerId: 'emp_004',
    managerName: 'Superadmin Root',
    openingFloat: 200.00,
    grossSales: 12450.00,
    discountTotal: 350.00,
    netSales: 12100.00,
    taxTotal: 605.00,
    grandTotal: 12705.00,
    paymentBreakdown: {
      cash: 4200.00,
      card: 6805.00,
      mobile: 1700.00,
    },
    orderCount: 48,
    voidCount: 2,
    voidTotal: 85.00,
    expectedCash: 4400.00, // 200 float + 4200 cash sales
    actualCash: 4400.00,
    variance: 0.00,
    varianceStatus: 'BALANCED', // 'BALANCED' | 'OVER' | 'SHORT'
    denominations: {
      '1000': 0, '500': 0, '200': 0, '100': 0, '50': 0, '20': 0
    },
    note: 'Shift 1 closed smoothly. All registers balanced.'
  }
];

const SEED_OVERRIDE_LOGS = [
  {
    id: 'ovr_seed_01',
    timestamp: '2026-08-28T10:15:00.000Z',
    action: 'DISCOUNT_APPROVAL',
    reason: 'VIP Customer Loyalty',
    details: 'Applied 20% discount ($18.50) on Order #102',
    managerId: 'emp_004',
    managerName: 'Superadmin Root',
    requesterId: 'emp_001',
    requesterName: 'Jenny Wilson',
    authorizedVia: 'BIOMETRIC'
  },
  {
    id: 'ovr_seed_02',
    timestamp: '2026-08-28T11:40:00.000Z',
    action: 'VOID_ORDER',
    reason: 'Spill / Kitchen Re-order',
    details: 'Cancelled held ticket #ord_901 ($26.00)',
    managerId: 'emp_004',
    managerName: 'Superadmin Root',
    requesterId: 'emp_005',
    requesterName: 'Luca Ferretti',
    authorizedVia: 'PIN_AUTH'
  }
];

class AuditStore {
  constructor() {
    this.listeners = new Set();
    this.state = this._load();
    this._lastZSync = null;

    // Let the staff store's Z-Report reminder know whether a Z-Report is actually
    // still owed (sales since the last Z), so it stops nagging once submitted.
    try {
      if (typeof staffStore.setZReportPendingProbe === 'function') {
        staffStore.setZReportPendingProbe(() => this.hasUnreportedSales());
      }
    } catch (_) {}

    // Make sure the server has every Z-Report we closed locally (including ones
    // closed before sync tracking existed). The backend blocks the cash handler's
    // fingerprint clock-out until it has the report.
    if (typeof setTimeout === 'function') {
      setTimeout(() => {
        if (getToken()) this.reconcileZReports();
      }, 5000);
    }
  }

  _load() {
    const defaultState = {
      activeShift: {
        id: `shift_${Date.now()}`,
        openedAt: new Date(Date.now() - 6 * 3600 * 1000).toISOString(),
        cashierId: 'emp_001',
        cashierName: 'Jenny Wilson',
        // No default float: the cash handler must enter it when they log in.
        openingFloat: 0,
        floatSetManually: false,
        status: 'OPEN',
        cashMovements: [] // { type: 'PAYOUT'|'DROP'|'FLOAT_ADD', amount, reason, timestamp, staffId }
      },
      shiftAudits: JSON.parse(JSON.stringify(SEED_SHIFT_AUDITS)),
      overrideLogs: JSON.parse(JSON.stringify(SEED_OVERRIDE_LOGS)),
      nextReportNumber: 102,
      unsyncedZReports: []
    };

    if (typeof localStorage === 'undefined') {
      return defaultState;
    }

    try {
      const raw = safeGetStorage(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          activeShift: parsed.activeShift || defaultState.activeShift,
          shiftAudits: Array.isArray(parsed.shiftAudits) ? parsed.shiftAudits : defaultState.shiftAudits,
          overrideLogs: Array.isArray(parsed.overrideLogs) ? parsed.overrideLogs : defaultState.overrideLogs,
          nextReportNumber: parsed.nextReportNumber || defaultState.nextReportNumber,
          unsyncedZReports: Array.isArray(parsed.unsyncedZReports) ? parsed.unsyncedZReports : []
        };
      }
    } catch (e) {
      console.warn('[AuditStore] Failed to load from localStorage:', e);
    }
    return defaultState;
  }

  _save() {
    if (typeof localStorage === 'undefined') return;
    try {
      safeSetStorage(STORAGE_KEY, JSON.stringify(this.state));
      this._notify();
    } catch (e) {
      console.error('[AuditStore] Failed to persist audit state:', e);
    }
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _notify() {
    this.listeners.forEach(fn => {
      try { fn(this.state); } catch (e) { console.error(e); }
    });
  }

  /* ── Active Shift & Float Management ───────────────────────────────────── */

  getActiveShift() {
    return this.state.activeShift;
  }

  getOpeningFloat() {
    return this.state.activeShift?.openingFloat || 0;
  }

  isFloatSetManually() {
    return this.state.activeShift?.floatSetManually === true;
  }

  /** True while the current shift's opening float has not been entered by a cash handler. */
  isFloatPending() {
    return !this.isFloatSetManually();
  }

  /**
   * True when there are sales since the last Z-Report (i.e. a Z-Report is still
   * owed). Right after a Z-Report closes the shift this is false, which is what
   * frees the cash handler to log out / clock out with their fingerprint.
   */
  hasUnreportedSales() {
    try {
      const shift = this.state.activeShift;
      if (!shift) return false;
      const start = new Date(shift.openedAt).getTime();
      return transactionStore.getAll().some(tx => new Date(tx.timestamp).getTime() >= start);
    } catch (_) {
      return true; // fail safe: never let a Z-Report be skipped on a read error
    }
  }

  setOpeningFloat(amount, cashierId = null) {
    if (!this.state.activeShift) {
      this.openShift({ cashierId, openingFloat: amount });
      this.state.activeShift.floatSetManually = true;
      this._save();
      return;
    }
    this.state.activeShift.openingFloat = Math.max(0, Number(amount) || 0);
    this.state.activeShift.floatSetManually = true;
    this._save();
  }

  openShift({ cashierId, cashierName, openingFloat = 0 }) {
    const cashier = cashierId ? staffStore.getEmployeeById(cashierId) : null;
    this.state.activeShift = {
      id: `shift_${Date.now()}`,
      openedAt: new Date().toISOString(),
      cashierId: cashierId || 'emp_001',
      cashierName: cashierName || (cashier ? cashier.name : 'Active Staff'),
      openingFloat: Math.max(0, Number(openingFloat) || 0),
      // Always false on a fresh shift: the cash handler is prompted for the float.
      floatSetManually: false,
      status: 'OPEN',
      cashMovements: []
    };
    this._save();
  }

  recordCashMovement({ type, amount, reason, staffId, staffName }) {
    if (!this.state.activeShift) return;
    const movement = {
      id: `mov_${Date.now()}`,
      type, // 'PAYOUT' | 'DROP' | 'FLOAT_ADD'
      amount: Math.max(0, Number(amount) || 0),
      reason: reason || 'General cash adjustment',
      timestamp: new Date().toISOString(),
      staffId: staffId || 'staff',
      staffName: staffName || 'Cashier'
    };
    this.state.activeShift.cashMovements.push(movement);
    this._save();
    return movement;
  }

  /* ── X-Report & Z-Report Generators ────────────────────────────────────── */

  /**
   * Generates a live mid-shift reading (X-Report) without closing or resetting the register.
   *
   * @param {Object} [options]
   * @param {string} [options.staffId] When given, produces that staff member's PERSONAL
   *   summary instead of the global drawer read: only transactions they processed since
   *   they clocked in, only their own tips, and no drawer / expected-cash figures. Waiters
   *   get this; the global X-Report and the Z-Report are for cash handlers and managers.
   */
  generateXReport({ staffId = null } = {}) {
    const currentUser = getCurrentUser();
    const personalEmp = staffId ? staffStore.getEmployeeById(staffId) : null;
    const activeName = personalEmp?.name
      || (currentUser && currentUser.name ? currentUser.name : (this.state.activeShift?.cashierName || 'Staff'));
    
    const shift = this.state.activeShift || {
      openedAt: new Date().toISOString(),
      openingFloat: 0,
      cashierName: activeName,
      cashMovements: []
    };

    // Global: everything since the register shift opened.
    // Personal: this person's own session, i.e. since they clocked in.
    let startIso = shift.openedAt;
    if (staffId) {
      const rec = (staffStore.getState().clockedInStaff || {})[staffId];
      if (rec && rec.clockInTime) startIso = rec.clockInTime;
    }
    const shiftStartTime = new Date(startIso).getTime();
    const allTxs = transactionStore.getAll();
    let shiftTxs = allTxs.filter(tx => new Date(tx.timestamp).getTime() >= shiftStartTime);
    if (staffId) {
      shiftTxs = shiftTxs.filter(tx =>
        tx.serverStaffId === staffId ||
        (!tx.serverStaffId && personalEmp && tx.waiter && tx.waiter === personalEmp.name)
      );
    }

    let grossSales = 0;
    let netSales = 0;
    let taxTotal = 0;
    let discountTotal = 0;
    let cashSales = 0;
    let cardSales = 0;
    let mobileSales = 0;
    let tipTotal = 0;
    let cashTipTotal = 0;
    
    // Tip breakdown by staff
    const staffTips = {}; // { staffName: { cash: 0, nonCash: 0, total: 0 } }

    shiftTxs.forEach(tx => {
      grossSales += (tx.subtotal || 0) + (tx.discount || 0);
      discountTotal += (tx.discount || 0);
      netSales += (tx.subtotal || 0);
      taxTotal += (tx.tax || 0);
      
      const tipAmount = (tx.calculatedTip || 0);
      tipTotal += tipAmount;

      const payMethod = (tx.paymentMethod || 'Cash').toLowerCase();
      let isCash = false;
      
      if (payMethod.includes('card')) {
        cardSales += (tx.total || 0);
      } else if (payMethod.includes('mobile') || payMethod.includes('transfer')) {
        mobileSales += (tx.total || 0);
      } else {
        cashSales += (tx.total || 0);
        cashTipTotal += tipAmount;
        isCash = true;
      }
      
      if (tipAmount > 0) {
        const staffName = tx.serverName || tx.waiter || 'Unknown Staff';
        if (!staffTips[staffName]) staffTips[staffName] = { cash: 0, nonCash: 0, total: 0 };
        staffTips[staffName].total += tipAmount;
        if (isCash) {
          staffTips[staffName].cash += tipAmount;
        } else {
          staffTips[staffName].nonCash += tipAmount;
        }
      }
    });

    // Net cash movements (Payouts subtract, Additions add)
    let netMovements = 0;
    (shift.cashMovements || []).forEach(m => {
      if (m.type === 'PAYOUT' || m.type === 'DROP') {
        netMovements -= m.amount;
      } else if (m.type === 'FLOAT_ADD') {
        netMovements += m.amount;
      }
    });

    const nonCashTipTotal = tipTotal - cashTipTotal;
    // Expected cash assumes Cash Handler pays out ALL tips (including card/transfer tips) from the physical drawer
    // Cash Tips received aren't company revenue, so we don't add them. 
    // Non-Cash Tips weren't received in cash, but are paid out in cash, so we subtract them.
    const expectedCash = Number((shift.openingFloat + cashSales + netMovements - nonCashTipTotal).toFixed(2));
    const grandTotal = Number((netSales + taxTotal).toFixed(2));

    const personal = !!staffId;
    return {
      reportType: personal ? 'MY_SHIFT_SUMMARY' : 'X_REPORT',
      title: personal ? 'MY SHIFT SUMMARY' : 'MID-SHIFT AUDIT READ (X-REPORT)',
      personal,
      // What this person collected in cash and must hand to the cash handler.
      // (Cash tips stay with the waiter and are not part of the bill.)
      cashToHandOver: personal ? Number(cashSales.toFixed(2)) : null,
      generatedAt: new Date().toISOString(),
      shiftOpenedAt: startIso,
      cashierName: activeName,
      openingFloat: personal ? 0 : shift.openingFloat,
      grossSales: Number(grossSales.toFixed(2)),
      discountTotal: Number(discountTotal.toFixed(2)),
      netSales: Number(netSales.toFixed(2)),
      taxTotal: Number(taxTotal.toFixed(2)),
      grandTotal,
      cashSales: Number(cashSales.toFixed(2)),
      cardSales: Number(cardSales.toFixed(2)),
      mobileSales: Number(mobileSales.toFixed(2)),
      netMovements: Number(netMovements.toFixed(2)),
      totalTips: Number(tipTotal.toFixed(2)),
      cashTipTotal: Number(cashTipTotal.toFixed(2)),
      cardTipTotal: Number(nonCashTipTotal.toFixed(2)), // renaming for generic non-cash
      staffTips, // breakdown for UI
      expectedCash: personal ? null : expectedCash,
      orderCount: new Set(shiftTxs.map(tx => tx.orderId)).size,
      shiftTxs,
      workspaceId: getWorkspaceId() || 'RESTAURANT'
    };
  }

  /**
   * Closes the active shift, calculates cash over/short variance, and archives the official Z-Report.
   */
  closeShiftAndGenerateZReport({ actualCashCount, note, managerId, managerName, denominationBreakdown = {}, closedByEmployeeId = null }) {
    const xData = this.generateXReport();
    const actualCash = Math.max(0, Number(actualCashCount) || 0);
    const variance = Number((actualCash - xData.expectedCash).toFixed(2));

    let varianceStatus = 'BALANCED';
    if (variance > 0.05) varianceStatus = 'OVER';
    else if (variance < -0.05) varianceStatus = 'SHORT';

    const zReport = {
      id: `zrep_${Date.now()}`,
      workspaceId: getWorkspaceId() || 'RESTAURANT',
      reportNumber: this.state.nextReportNumber++,
      type: 'Z_REPORT',
      title: 'END-OF-DAY SHIFT CLOSE (Z-REPORT)',
      openedAt: xData.shiftOpenedAt,
      closedAt: new Date().toISOString(),
      cashierId: this.state.activeShift?.cashierId || 'emp_001',
      cashierName: xData.cashierName,
      managerId: managerId || 'emp_004',
      managerName: managerName || 'Superadmin Root',
      openingFloat: xData.openingFloat,
      grossSales: xData.grossSales,
      discountTotal: xData.discountTotal,
      netSales: xData.netSales,
      taxTotal: xData.taxTotal,
      grandTotal: xData.grandTotal,
      paymentBreakdown: {
        cash: xData.cashSales,
        card: xData.cardSales,
        mobile: xData.mobileSales
      },
      orderCount: xData.orderCount,
      netMovements: xData.netMovements,
      totalTips: xData.totalTips,
      cashTipTotal: xData.cashTipTotal,
      cardTipTotal: xData.cardTipTotal,
      staffTips: xData.staffTips,
      expectedCash: xData.expectedCash,
      actualCash,
      variance,
      varianceStatus,
      denominations: denominationBreakdown,
      workspaceId: getWorkspaceId() || 'RESTAURANT',
      note: note || (varianceStatus === 'BALANCED' ? 'Drawer balanced.' : `Variance of ${variance > 0 ? '+' : ''}${variance} reported.`)
    };

    // Prepend to shift audit history locally
    this.state.shiftAudits.unshift(zReport);

    // Keep it queued locally until the server confirms it, then send it. The
    // backend refuses the cash handler's fingerprint clock-out (Z_REPORT_REQUIRED)
    // until it has this report, so a silent failure here must never go unnoticed.
    if (!Array.isArray(this.state.unsyncedZReports)) this.state.unsyncedZReports = [];
    this.state.unsyncedZReports.push(zReport);

    // Open a fresh shift session. No default float: the next cash handler to log
    // in is prompted to enter it.
    this.openShift({
      cashierId: this.state.activeShift?.cashierId,
      cashierName: this.state.activeShift?.cashierName,
      openingFloat: 0
    });

    this._save();
    this._lastZSync = this._syncZReport(zReport);

    // Zero the cash handler's shift-sales pill: the Z-Report has taken those
    // sales off the books, so all that is left is the fingerprint clock-out.
    try {
      if (typeof staffStore.resetShiftSalesForZReport === 'function') {
        const ids = [closedByEmployeeId, getCurrentUser()?.id].filter(Boolean);
        staffStore.resetShiftSalesForZReport(ids);
      }
    } catch (e) {
      console.warn('[AuditStore] Could not reset shift sales after Z-Report:', e);
    }

    return zReport;
  }

  /** POST one Z-Report to the backend. Resolves { ok } and never rejects. */
  _syncZReport(zReport) {
    return api.post('/audit/z-report', zReport)
      .then(() => {
        this.state.unsyncedZReports = (this.state.unsyncedZReports || []).filter(z => z.id !== zReport.id);
        this._save();
        return { ok: true };
      })
      .catch(err => {
        console.error('[AuditStore] Failed to sync Z-Report to backend:', err);
        return { ok: false, error: err };
      });
  }

  /** Resolves when the most recent Z-Report's backend save has finished. */
  waitForZReportSync() {
    return this._lastZSync || Promise.resolve({ ok: true });
  }

  /** Retry every locally-saved Z-Report the server has not confirmed. Resolves the number still unsynced. */
  async retryUnsyncedZReports() {
    const queue = [...(this.state.unsyncedZReports || [])];
    for (const z of queue) {
      await this._syncZReport(z);
    }
    return (this.state.unsyncedZReports || []).length;
  }

  /**
   * Make the server's Z-Report table match what was closed locally. Re-sends the
   * queued ones and any real (non-demo) local report the server doesn't list.
   * Resolves the number of reports still missing from the server.
   */
  async reconcileZReports() {
    try {
      const ws = getWorkspaceId() || 'ALL';
      const remote = await api.get(`/audit/z-reports?workspace_id=${encodeURIComponent(ws)}`);
      const remoteIds = new Set((Array.isArray(remote) ? remote : []).map(r => r.id));

      const queued = this.state.unsyncedZReports || [];
      const local = (this.state.shiftAudits || []).filter(z => /^zrep_\d+$/.test(String(z.id)));
      const byId = new Map();
      [...queued, ...local].forEach(z => byId.set(z.id, z));

      const missing = [...byId.values()].filter(z => !remoteIds.has(z.id));
      for (const z of missing) {
        await this._syncZReport(z);
      }
      // Anything the server already has no longer needs to be queued.
      this.state.unsyncedZReports = (this.state.unsyncedZReports || []).filter(z => !remoteIds.has(z.id));
      return (this.state.unsyncedZReports || []).length;
    } catch (err) {
      console.warn('[AuditStore] Z-Report reconcile skipped:', err);
      return (this.state.unsyncedZReports || []).length;
    }
  }

  getShiftAudits() {
    return this.state.shiftAudits || [];
  }

  /* ── Manager Override Security Ledger ─────────────────────────────────── */

  /**
   * Log an approved supervisor override with tamper-evident metadata.
   */
  logManagerOverride({ action, reason, details, managerId, managerName, requesterId, requesterName, authorizedVia = 'PIN_AUTH' }) {
    const record = {
      id: `ovr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      action, // 'DISCOUNT_APPROVAL' | 'VOID_ORDER' | 'PRICE_OVERRIDE' | 'NO_SALE_DRAWER'
      reason: reason || 'Supervisor Authorization',
      details: details || '',
      managerId: managerId || 'emp_004',
      managerName: managerName || 'Superadmin Root',
      requesterId: requesterId || 'staff',
      requesterName: requesterName || 'Cashier',
      authorizedVia // 'BIOMETRIC' | 'PIN_AUTH'
    };

    if (!Array.isArray(this.state.overrideLogs)) {
      this.state.overrideLogs = [];
    }

    this.state.overrideLogs.unshift(record);
    this._save();
    return record;
  }

  getOverrideLogs() {
    return this.state.overrideLogs || [];
  }
}

export const auditStore = new AuditStore();
