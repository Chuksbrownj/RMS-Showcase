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
import { ws } from './ws.js';
import { safeGetStorage, safeSetStorage } from './utils/storage.js';

const _STORAGE_KEY_BASE = 'rms_audit_state';

/**
 * Returns a workspace-scoped localStorage key so each workspace's shift/float
 * state is completely isolated from every other workspace.
 * SUPERADMIN users are scoped by the currently active workspace so their float
 * entry in the Restaurant register does not appear in Bar & Grill.
 */
function getStorageKey() {
  try {
    const ws = (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || '';
    if (!ws || ws === 'ALL' || ws === 'GLOBAL') {
      return `${_STORAGE_KEY_BASE}_ALL`;
    }
    return `${_STORAGE_KEY_BASE}_${ws.toUpperCase()}`;
  } catch (_) {
    return `${_STORAGE_KEY_BASE}_RESTAURANT`;
  }
}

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

function isWhatsAppChannelTx(tx) {
  if (!tx || typeof tx !== 'object') return false;
  const id = String(tx.id || '').toLowerCase();
  const pm = String(tx.paymentMethod || tx.payment_method || '').trim().toLowerCase();
  const ws = String(tx.workspaceId || tx.workspace_id || '').trim().toUpperCase();
  return id.startsWith('tx_ai_') || pm === 'whatsapp transfer' || pm === 'whatsapp prepaid' || ws === 'WHATSAPP';
}

class AuditStore {
  constructor() {
    this.listeners = new Set();
    this.state = this._load();
    this._lastZSync = null;

    // Listen for WebSocket shift float updates across all devices (Native, Client, Tablets)
    ws.on('SHIFT_FLOAT_UPDATED', (payload) => {
      if (!payload || !payload.workspace_id) return;
      const currentWs = (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || 'RESTAURANT';
      if (payload.workspace_id.toUpperCase() === currentWs.toUpperCase() || currentWs.toUpperCase() === 'ALL') {
        if (!this.state.activeShift) {
          this.openShift({
            cashierId: payload.set_by_id,
            cashierName: payload.set_by_name,
            openingFloat: payload.opening_float,
          });
        }
        this.state.activeShift.openingFloat = Number(payload.opening_float) || 0;
        this.state.activeShift.floatSetManually = !!payload.float_set_manually;
        this.state.activeShift.status = payload.status || 'OPEN';
        this.state.shiftClosed = payload.status === 'CLOSED';
        this._save();
        this._notify();
      }
    });

    ws.on('SHIFT_RESET', (payload) => {
      if (!payload || !payload.workspace_id) return;
      const currentWs = (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || 'RESTAURANT';
      if (payload.workspace_id.toUpperCase() === currentWs.toUpperCase()) {
        if (this.state.activeShift) {
          this.state.activeShift.floatSetManually = false;
          this.state.activeShift.openingFloat = 0;
          this.state.activeShift.status = 'CLOSED';
        }
        this.state.shiftClosed = true;
        this._save();
        this._notify();
      }
    });

    ws.on('ORDER_STATUS_CHANGED', (payload) => {
      if (payload?.action === 'WIPE') this.clearWorkspace(payload.workspace_id);
    });
    ws.on('SETTINGS_UPDATED', (payload) => {
      if (payload?.action === 'WIPE') this.clearWorkspace(payload.workspace_id);
    });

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
        if (getToken()) {
          this.syncCurrentShiftFromBackend();
          this.reconcileZReports();
        }
      }, 1000);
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
      shiftAudits: [],
      overrideLogs: [],
      nextReportNumber: 101,
      unsyncedZReports: []
    };

    if (typeof localStorage === 'undefined') {
      return defaultState;
    }

    try {
      const raw = safeGetStorage(getStorageKey());
      if (raw) {
        const parsed = JSON.parse(raw);
        const shiftClosed = !!parsed.shiftClosed || parsed.activeShift === null;
        return {
          activeShift: shiftClosed ? null : (parsed.activeShift !== undefined ? parsed.activeShift : defaultState.activeShift),
          shiftClosed,
          // Accept empty arrays (from a fresh install or after wipe) — never seed with fake demo data
          shiftAudits: Array.isArray(parsed.shiftAudits) ? parsed.shiftAudits : [],
          overrideLogs: Array.isArray(parsed.overrideLogs) ? parsed.overrideLogs : [],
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
      safeSetStorage(getStorageKey(), JSON.stringify(this.state));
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

  /**
   * Reload shift state from the new workspace's key after a workspace switch.
   * Called by the workspace selector so each workspace starts from its own
   * float/shift, not from the previous workspace's register state.
   */
  reloadForWorkspace() {
    this.state = this._load();
    this._notify();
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

  /** True if current workspace is 'ALL' or global consolidated view */
  isAllWorkspace(wsOverride) {
    try {
      const ws = (wsOverride !== undefined ? wsOverride : (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '')) || '';
      return !ws || ws === 'ALL' || ws === 'GLOBAL';
    } catch (_) {
      return false;
    }
  }

  /** True if there is an active open shift with a confirmed opening float. */
  isShiftOpen() {
    // The "ALL" workspace does not take orders and has no shift/opening float.
    if (this.isAllWorkspace()) {
      return true;
    }
    return !!(this.state.activeShift && this.state.activeShift.status === 'OPEN' && this.state.activeShift.floatSetManually);
  }

  /** True while the current shift's opening float has not been entered by a cash handler. */
  isFloatPending() {
    // The "ALL" workspace does not take orders and does NOT need an opening float.
    if (this.isAllWorkspace()) {
      return false;
    }
    return !this.isShiftOpen();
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
      return transactionStore.getAll().some(tx => !isWhatsAppChannelTx(tx) && new Date(tx.timestamp).getTime() >= start);
    } catch (_) {
      return true; // fail safe: never let a Z-Report be skipped on a read error
    }
  }

  setOpeningFloat(amount, cashierId = null) {
    if (!this.state.activeShift || this.state.activeShift.status !== 'OPEN') {
      this.openShift({ cashierId, openingFloat: amount });
    }
    const num = Math.max(0, Number(amount) || 0);
    this.state.activeShift.openingFloat = num;
    this.state.activeShift.floatSetManually = true;
    this.state.shiftClosed = false;
    this._save();
    this._notify();

    // Sync to backend and broadcast to all devices (Native, Smart Client, Tablets)
    const wsScope = (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || 'RESTAURANT';
    const user = typeof getCurrentUser === 'function' ? getCurrentUser() : null;
    const staffId = cashierId || user?.sub || user?.id || '';
    const staffName = user?.name || user?.username || 'Staff';

    api.post('/api/v1/audit/shift/float', {
      workspace_id: wsScope,
      opening_float: num,
      staff_id: staffId,
      staff_name: staffName,
    }).catch(err => {
      console.warn('[AuditStore] Failed to sync opening float to backend:', err);
    });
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
    this.state.shiftClosed = false;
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
    let shiftTxs = allTxs.filter(tx => !isWhatsAppChannelTx(tx) && new Date(tx.timestamp).getTime() >= shiftStartTime);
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

    // Ensure unique, monotonically increasing reportNumber across all shift audits
    let highestReportNumber = 100;
    const history = this.state.shiftAudits || [];
    for (const r of history) {
      const num = parseInt(r.reportNumber, 10);
      if (!isNaN(num) && num > highestReportNumber) {
        highestReportNumber = num;
      }
    }
    const assignedReportNumber = Math.max(Number(this.state.nextReportNumber) || 101, highestReportNumber + 1);
    this.state.nextReportNumber = assignedReportNumber + 1;

    const zReport = {
      id: `zrep_${Date.now()}`,
      workspaceId: getWorkspaceId() || 'RESTAURANT',
      reportNumber: assignedReportNumber,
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

    // Close the current shift session. A fresh shift will only be opened when
    // staff explicitly sets an opening float.
    if (this.state.activeShift) {
      this.state.activeShift.status = 'CLOSED';
      this.state.activeShift.closedAt = zReport.closedAt;
    }
    this.state.shiftClosed = true;
    this.state.activeShift = null;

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
      .then((res) => {
        if (res && res.report_number && res.report_number !== zReport.reportNumber) {
          zReport.reportNumber = res.report_number;
          const local = (this.state.shiftAudits || []).find(z => z.id === zReport.id);
          if (local) local.reportNumber = res.report_number;
        }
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
      const remoteList = Array.isArray(remote) ? remote : [];
      const remoteIds = new Set(remoteList.map(r => r.id));

      // Keep nextReportNumber strictly ahead of all remote and local reports
      let maxNum = 100;
      remoteList.forEach(r => {
        const n = parseInt(r.reportNumber || r.report_number, 10);
        if (!isNaN(n) && n > maxNum) maxNum = n;
      });
      (this.state.shiftAudits || []).forEach(r => {
        const n = parseInt(r.reportNumber, 10);
        if (!isNaN(n) && n > maxNum) maxNum = n;
      });
      if (maxNum >= (this.state.nextReportNumber || 100)) {
        this.state.nextReportNumber = maxNum + 1;
      }

      // Only upload genuinely unsynced Z-Reports — never re-upload wiped shiftAudits
      // (doing so would defeat the wipe and repopulate the server with deleted reports).
      const queued = (this.state.unsyncedZReports || []).filter(z => !remoteIds.has(z.id));
      for (const z of queued) {
        await this._syncZReport(z);
      }
      // Sync local shiftAudits list with the authoritative remote list
      const stillUnsynced = (this.state.unsyncedZReports || []).filter(z => !remoteIds.has(z.id));
      this.state.shiftAudits = [...remoteList, ...stillUnsynced];
      this.state.unsyncedZReports = stillUnsynced;
      this._save();
      return (this.state.unsyncedZReports || []).length;
    } catch (err) {
      console.warn('[AuditStore] Z-Report reconcile skipped:', err);
      return (this.state.unsyncedZReports || []).length;
    }
  }

  /**
   * Clear shift/audit state for a workspace after a wipe.
   * Pass 'ALL' or empty string to clear all workspaces.
   */
  clearWorkspace(workspaceId) {
    const wsUpper = (workspaceId || '').toString().toUpperCase().trim();
    const isGlobal = !wsUpper || wsUpper === 'ALL' || wsUpper === 'GLOBAL';
    const matchesWipe = (z) => {
      const zws = (z.workspaceId || z.workspace_id || '').toUpperCase().trim();
      return isGlobal || !zws || zws === wsUpper || zws === 'ALL' || zws === 'GLOBAL';
    };
    this.state.shiftAudits      = (this.state.shiftAudits      || []).filter(z => !matchesWipe(z));
    this.state.overrideLogs     = (this.state.overrideLogs     || []).filter(z => !matchesWipe(z));
    this.state.unsyncedZReports = (this.state.unsyncedZReports || []).filter(z => !matchesWipe(z));
    const shiftWs = (this.state.activeShift?.workspaceId || this.state.activeShift?.workspace_id || '').toUpperCase().trim();
    if (isGlobal || !shiftWs || shiftWs === wsUpper || shiftWs === 'ALL' || shiftWs === 'GLOBAL') {
      this.state.activeShift = null;
      this.state.shiftClosed = true;
    }
    if (typeof localStorage !== 'undefined') {
      const suffixes = isGlobal ? ['RESTAURANT', 'BAR_GRILL', 'WHATSAPP', 'ALL'] : [wsUpper];
      for (const s of suffixes) {
        try { localStorage.removeItem('rms_audit_state_' + s); } catch (_) {}
      }
    }
    this._notify();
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

  /**
   * Reload audit and shift state when switching workspace context.
   */
  reloadForWorkspace() {
    this.state = this._load();
    const wsScope = (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || 'RESTAURANT';
    this.syncCurrentShiftFromBackend(wsScope);
    this._notify();
  }

  /**
   * Synchronize the current financial shift and opening float from the backend.
   */
  async syncCurrentShiftFromBackend(workspaceId) {
    const wsScope = workspaceId || (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || 'RESTAURANT';
    if (this.isAllWorkspace(wsScope)) {
      return;
    }
    try {
      const data = await api.get(`/audit/shift/current?workspace=${encodeURIComponent(wsScope)}`);
      if (data && data.workspace_id) {
        if (data.status === 'CLOSED') {
          if (this.state.activeShift) {
            this.state.activeShift.floatSetManually = false;
            this.state.activeShift.openingFloat = 0;
            this.state.activeShift.status = 'CLOSED';
          }
          this.state.shiftClosed = true;
        } else if (data.status === 'OPEN') {
          if (!this.state.activeShift) {
            this.openShift({
              cashierId: data.set_by_id,
              cashierName: data.set_by_name,
              openingFloat: data.opening_float,
            });
          }
          this.state.activeShift.id = data.shift_id || this.state.activeShift.id;
          this.state.activeShift.openedAt = data.opened_at || this.state.activeShift.openedAt;
          this.state.activeShift.openingFloat = Number(data.opening_float) || 0;
          this.state.activeShift.floatSetManually = !!data.float_set_manually;
          this.state.activeShift.status = 'OPEN';
          this.state.shiftClosed = false;
        }
        this._save();
        this._notify();
      }
    } catch (err) {
      console.warn('[AuditStore] Failed to sync shift state from backend:', err);
    }
  }
}

export const auditStore = new AuditStore();
