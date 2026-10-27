/**
 * cashDrawerAuditModal.js — End-of-Day Shift Close, Cash Drawer Audit & Z-Report Component
 * 
 * Features:
 * 1. Denomination counting calculator (currency-aware).
 * 2. Live reconciliation of Expected Cash (Opening Float + Cash Sales - Drops) vs Counted Cash.
 * 3. Over / Short Variance calculation with color-coded status badges.
 * 4. X-Report preview & official Z-Report shift close with receipt printing.
 */

import { auditStore } from '../auditStore.js';
import { formatCurrency, getActiveCurrencySymbol } from '../formatCurrency.js';
import { staffStore } from '../staffStore.js';
import { posStore } from '../posStore.js';
import { printZReport, printXReport } from '../receiptPrinter.js';
import { requestManagerApproval } from './managerApproval.js';
import { showToast } from '../main.js';
import { getCurrentUser, clearSession } from '../auth.js';
import { navigate } from '../router.js';

let modalOverlayEl = null;
let activeMode = 'Z_REPORT'; // 'Z_REPORT' | 'X_REPORT'
let denominationCounts = {};
let closingNote = '';
let onAuditComplete = null;

/**
 * Cash handler / Z-Report manager = marked as such in the Staff Directory for the
 * ACTIVE workspace (a Restaurant handler is not a Bar & Grill handler). The
 * superadmin is always allowed.
 */
function isCashHandlerNow() {
  const user = getCurrentUser() || {};
  if ((user.role || user.Role || '').toUpperCase() === 'SUPERADMIN') return true;
  const serverId = posStore.getServer()?.id || user.id;
  return !!serverId && staffStore.isCashHandler(serverId);
}

/**
 * Everyone who is not a cash handler only ever sees their own summary: their
 * orders, sales and tips, and the cash they must hand over.
 * Returns the staff id to scope the report to, or null for the global (drawer) view.
 */
function getPersonalStaffId() {
  if (isCashHandlerNow()) return null;
  const user = getCurrentUser() || {};
  return posStore.getServer()?.id || user.id || null;
}

function getModalElement() {
  if (!modalOverlayEl) {
    modalOverlayEl = document.getElementById('pos-cash-drawer-audit-overlay');
    if (!modalOverlayEl) {
      modalOverlayEl = document.createElement('div');
      modalOverlayEl.id = 'pos-cash-drawer-audit-overlay';
      modalOverlayEl.className = 'modal-overlay pos-audit-overlay';
      modalOverlayEl.style.display = 'none';
      modalOverlayEl.style.background = 'rgba(0,0,0,0.4)';
      modalOverlayEl.style.backdropFilter = 'none';
      modalOverlayEl.style.webkitBackdropFilter = 'none';
      modalOverlayEl.style.alignItems = 'center';
      modalOverlayEl.style.justifyContent = 'center';
      document.body.appendChild(modalOverlayEl);
    }
  }
  return modalOverlayEl;
}

function getDenominationList() {
  const sym = getActiveCurrencySymbol();
  if (sym === '₦') {
    return [
      { key: '1000',  value: 1000,  label: '₦1,000 Note' },
      { key: '500',   value: 500,   label: '₦500 Note' },
      { key: '200',   value: 200,   label: '₦200 Note' },
      { key: '100',   value: 100,   label: '₦100 Note' },
      { key: '50',    value: 50,    label: '₦50 Note' },
      { key: '20',    value: 20,    label: '₦20 Note' }
    ];
  }
  return [        { key: '100', value: 100, label: `${sym}100 Bill` },
    { key: '50',  value: 50,  label: `${sym}50 Bill` },
    { key: '20',  value: 20,  label: `${sym}20 Bill` },
    { key: '10',  value: 10,  label: `${sym}10 Bill` },
    { key: '5',   value: 5,   label: `${sym}5 Bill` },
    { key: '1',   value: 1,   label: `${sym}1 Bill / Coins` }
  ];
}

/**
 * Open the Cash Drawer Audit & Z-Report Modal.
 * @param {Object} options
 * @param {'Z_REPORT'|'X_REPORT'} [options.mode] Default view mode
 * @param {Function} [options.onComplete] Callback when shift is closed
 */
export function openCashDrawerAuditModal({ mode = 'Z_REPORT', onComplete } = {}) {
  const isCashHandler = isCashHandlerNow();

  activeMode = isCashHandler ? mode : 'X_REPORT';
  onAuditComplete = onComplete || null;
  closingNote = '';

  // Initialize denomination counts with zeroes
  const denoms = getDenominationList();
  denominationCounts = {};
  denoms.forEach(d => { denominationCounts[d.key] = 0; });

  renderAuditModal();

  const el = getModalElement();
  el.style.display = 'flex';
}

export function closeCashDrawerAuditModal() {
  const el = getModalElement();
  if (el) el.style.display = 'none';
}

function calculateCountedCash() {
  const denoms = getDenominationList();
  return denoms.reduce((sum, d) => {
    const qty = parseInt(denominationCounts[d.key], 10) || 0;
    return sum + (d.value * qty);
  }, 0);
}

function renderAuditModal() {
  const el = getModalElement();
  if (!el) return;

  // Save scroll state
  let currentScrollTop = 0;
  const existingCard = el.querySelector('.pos-audit-card');
  if (existingCard) {
    currentScrollTop = existingCard.scrollTop;
  }

  // Save focus state
  let activeFocusKey = null;
  let activeFocusStart = null;
  let activeFocusEnd = null;
  if (document.activeElement && document.activeElement.classList.contains('pos-audit-denom-input')) {
    activeFocusKey = document.activeElement.dataset.key;
    try {
      activeFocusStart = document.activeElement.selectionStart;
      activeFocusEnd = document.activeElement.selectionEnd;
    } catch(e) {} // selection API might fail on some input types
  }

  const isCashHandler = isCashHandlerNow();

  const personalStaffId = isCashHandler ? null : getPersonalStaffId();
  const isPersonal = !!personalStaffId;
  const xData = auditStore.generateXReport(isPersonal ? { staffId: personalStaffId } : {});
  const countedCash = calculateCountedCash();
  const variance = Number((countedCash - xData.expectedCash).toFixed(2));
  const denoms = getDenominationList();
  // Opening float must be on record before a shift can be closed (accounting).
  const floatPending = auditStore.isFloatPending();

  let varianceBadge = '';
  if (Math.abs(variance) < 0.05) {
      varianceBadge = `<span class="chip" style="background:rgba(255,255,255,0.1); color:var(--color-on-surface); font-weight:700; font-size:12px; padding:4px 12px; border:1px solid rgba(255,255,255,0.3);">
      <span class="material-symbols-outlined" style="font-size:16px;">check_circle</span> BALANCED (${formatCurrency(0)})
    </span>`;
  } else if (variance > 0) {
    varianceBadge = `<span class="chip" style="background:rgba(75,220,161,0.18); color:#4BDCA1; font-weight:700; font-size:12px; padding:4px 12px; border:1px solid rgba(75,220,161,0.4);">
      <span class="material-symbols-outlined" style="font-size:16px;">arrow_upward</span> OVER (+${formatCurrency(variance)})
    </span>`;
  } else {
    varianceBadge = `<span class="chip" style="background:rgba(220,38,38,0.18); color:#EF4444; font-weight:700; font-size:12px; padding:4px 12px; border:1px solid rgba(220,38,38,0.4);">
      <span class="material-symbols-outlined" style="font-size:16px;">warning</span> SHORT (-${formatCurrency(Math.abs(variance))})
    </span>`;
  }

  const shiftOpenedStr = new Date(xData.shiftOpenedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

  el.innerHTML = `
  <div class="pos-audit-card card staff-scroll" style="background:#141414; border:1px solid var(--color-surface-container-high); border-radius:24px; width:720px; max-width:96vw; max-height:90vh; overflow-y:auto; padding:24px; box-shadow:0 30px 80px rgba(0,0,0,0.9); display:flex; flex-direction:column; gap:20px; position:relative;">
    
    <!-- Modal Header -->
    <div style="display:flex; justify-content:space-between; align-items:flex-start; border-bottom:1px solid rgba(255,255,255,0.08); padding-bottom:16px;">
      <div style="display:flex; align-items:center; gap:12px;">
        <div style="width:44px; height:44px; border-radius:12px; background:rgba(255,183,3,0.15); display:flex; align-items:center; justify-content:center; color:#FFB703; border:1px solid rgba(255,183,3,0.3);">
          <span class="material-symbols-outlined" style="font-size:26px;">account_balance</span>
        </div>
        <div>
          <h2 class="text-headline-sm" style="font-size:18px; color:#FFFFFF; margin:0; font-weight:700;">
            ${isPersonal ? 'My Shift Summary' : (activeMode === 'Z_REPORT' ? 'End-of-Day Shift Close (Z-Report)' : 'Mid-Shift Financial Audit (X-Report)')}
          </h2>
          <p class="text-label-md text-on-surface-variant" style="margin:0; font-size:11px;">
            ${isPersonal ? 'Server' : 'Cashier'}: <strong>${xData.cashierName}</strong> · ${isPersonal ? 'Since clock-in' : 'Opened'}: <strong>${shiftOpenedStr}</strong> · Orders: <strong>${xData.orderCount}</strong>
          </p>
        </div>
      </div>

      <div style="display:flex; align-items:center; gap:8px;">
        <button id="pos-audit-close-btn" class="btn-icon" style="width:32px; height:32px; border-radius:8px; background:rgba(255,255,255,0.05); color:var(--color-on-surface-variant); cursor:pointer; display:flex; align-items:center; justify-content:center;" title="Close">
          <span class="material-symbols-outlined" style="font-size:18px;">close</span>
        </button>
      </div>
    </div>

    <!-- Mode Selector Tabs (Hidden for X_REPORT only users) -->
    ${isCashHandler ? `
    <div style="display:flex; gap:6px; background:rgba(255,255,255,0.04); padding:4px; border-radius:14px; border:1px solid rgba(255,255,255,0.08);">
      <button id="tab-mode-z" class="btn btn-sm ${activeMode === 'Z_REPORT' ? 'btn-primary' : 'btn-secondary'}" style="flex:1; border-radius:10px; font-weight:700; height:36px; ${activeMode === 'Z_REPORT' ? 'background:#FFB703; color:#141210;' : ''}">
        <span class="material-symbols-outlined" style="font-size:16px;">lock_clock</span> Z-Report (Shift Close & Reset)
      </button>
      <button id="tab-mode-x" class="btn btn-sm ${activeMode === 'X_REPORT' ? 'btn-primary' : 'btn-secondary'}" style="flex:1; border-radius:10px; font-weight:700; height:36px; ${activeMode === 'X_REPORT' ? 'background:#FFB703; color:#141210;' : ''}">
        <span class="material-symbols-outlined" style="font-size:16px;">visibility</span> X-Report (Live Mid-Shift Read)
      </button>
    </div>` : ''}

    <!-- 4-Column Financial Summary Cards -->
    <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:12px;">
      <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); border-radius:14px; padding:12px 14px;">
        <span class="text-label-md text-on-surface-variant" style="font-size:11px; text-transform:uppercase;">Gross Sales</span>
        <div style="font-family:var(--font-mono); font-size:18px; font-weight:700; color:#FFFFFF; margin-top:4px;">
          ${formatCurrency(xData.grossSales)}
        </div>
        <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">Discounts: -${formatCurrency(xData.discountTotal)}</div>
      </div>

      <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); border-radius:14px; padding:12px 14px;">
        <span class="text-label-md text-on-surface-variant" style="font-size:11px; text-transform:uppercase;">Net Sales + VAT</span>
        <div style="font-family:var(--font-mono); font-size:18px; font-weight:700; color:#4BDCA1; margin-top:4px;">
          ${formatCurrency(xData.grandTotal)}
        </div>
        <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">VAT: ${formatCurrency(xData.taxTotal)}</div>
      </div>

      <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); border-radius:14px; padding:12px 14px;">
        <span class="text-label-md text-on-surface-variant" style="font-size:11px; text-transform:uppercase;">Payment Mix</span>
        <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px; display:flex; flex-direction:column; gap:2px;">
          <div style="display:flex; justify-content:space-between;"><span>Cash:</span> <strong>${formatCurrency(xData.cashSales)}</strong></div>
          <div style="display:flex; justify-content:space-between;"><span>Card:</span> <strong>${formatCurrency(xData.cardSales)}</strong></div>
          <div style="display:flex; justify-content:space-between;"><span>Transfer:</span> <strong>${formatCurrency(xData.mobileSales)}</strong></div>
        </div>
      </div>

      <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); border-radius:14px; padding:12px 14px;">
        <span class="text-label-md text-on-surface-variant" style="font-size:11px; text-transform:uppercase;">Tip Summary</span>
        <div style="font-family:var(--font-mono); font-size:18px; font-weight:700; color:#FFB703; margin-top:4px;">
          ${formatCurrency(xData.totalTips || 0)}
        </div>
        <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px; display:flex; flex-direction:column; gap:2px;">
          <div style="display:flex; justify-content:space-between;"><span>Cash (Decl):</span> <strong style="color:#4BDCA1;">${formatCurrency(xData.cashTipTotal || 0)}</strong></div>
          <div style="display:flex; justify-content:space-between;"><span>Card (Owed):</span> <strong style="color:#60A5FA;">${formatCurrency(xData.cardTipTotal || 0)}</strong></div>
        </div>
      </div>
    </div>

    ${isPersonal ? `
    <!-- Personal hand-over: the one number a waiter has to act on -->
    <div id="pos-audit-handover" style="background:rgba(75,220,161,0.08); border:1px solid rgba(75,220,161,0.4); border-radius:16px; padding:14px 18px; display:flex; justify-content:space-between; align-items:center; gap:12px;">
      <div style="display:flex; align-items:center; gap:10px;">
        <span class="material-symbols-outlined" style="font-size:26px; color:#4BDCA1;">payments</span>
        <div>
          <div style="font-weight:700; font-size:14px; color:#FFFFFF;">Cash to hand to the cash handler</div>
          <div style="font-size:11px; color:var(--color-on-surface-variant);">Cash you collected on your orders. Cash tips stay with you.</div>
        </div>
      </div>
      <div style="font-family:var(--font-mono); font-size:22px; font-weight:800; color:#4BDCA1;">${formatCurrency(xData.cashToHandOver || 0)}</div>
    </div>` : ''}
    
    ${!isPersonal && Object.keys(xData.staffTips || {}).length > 0 ? `
    <div style="background:rgba(255,183,3,0.05); border:1px dashed rgba(255,183,3,0.2); border-radius:14px; padding:12px 16px; margin-top:12px;">
      <span class="text-label-md" style="font-size:11px; text-transform:uppercase; color:#FFB703; font-weight:700;">Waitstaff Tip Payout Breakdown</span>
      <div style="display:flex; flex-wrap:wrap; gap:12px; margin-top:8px;">
        ${Object.entries(xData.staffTips).map(([name, tips]) => `
          <div style="display:flex; align-items:center; gap:8px; background:rgba(0,0,0,0.4); padding:6px 12px; border-radius:8px; border:1px solid rgba(255,255,255,0.05);">
            <span class="material-symbols-outlined" style="font-size:16px; color:#FFB703;">person</span>
            <div style="display:flex; flex-direction:column;">
              <span style="font-size:12px; font-weight:600; color:#FFFFFF;">${name}</span>
              <span style="font-size:10px; color:var(--color-on-surface-variant);">Total Owed: <strong style="color:#FFB703;">${formatCurrency(tips.total)}</strong> <span style="opacity:0.6;">(Card/Trans: ${formatCurrency(tips.nonCash)})</span></span>
            </div>
          </div>
        `).join('')}
      </div>
    </div>
    ` : ''}
    
    ${activeMode === 'Z_REPORT' && floatPending ? `
    <!-- Opening float gate: shift cannot be closed until the float is on record -->
    <div id="pos-audit-float-gate" style="background:rgba(255,183,3,0.08); border:1px solid rgba(255,183,3,0.45); border-radius:16px; padding:14px 18px; display:flex; flex-direction:column; gap:10px;">
      <div style="display:flex; align-items:center; gap:10px;">
        <span class="material-symbols-outlined" style="font-size:24px; color:#FFB703;">payments</span>
        <div>
          <div style="font-weight:700; font-size:14px; color:#FFFFFF;">Enter the opening float first</div>
          <div style="font-size:11px; color:var(--color-on-surface-variant);">The opening float was never entered for this shift. It is required for the Z-Report and accounting before the shift can be closed.</div>
        </div>
      </div>
      <div style="display:flex; gap:8px;">
        <input id="pos-audit-float-input" type="number" min="0" step="0.01" class="input" placeholder="Opening float (0 if drawer was empty)" style="flex:1; font-family:var(--font-mono); font-size:14px; padding:10px 12px; background:#000; color:#fff; border-radius:10px;">
        <button id="pos-audit-float-save" class="btn btn-primary" style="height:42px; border-radius:10px; font-weight:700; background:#FFB703; color:#141210; padding:0 18px;">Save Float</button>
      </div>
    </div>` : ''}

    ${activeMode === 'Z_REPORT' ? `
    <!-- Cash Drawer Reconciliation Box -->
    <div style="background:#0a0a0a; border:1px solid rgba(255,255,255,0.12); border-radius:18px; padding:16px 20px; display:flex; flex-direction:column; gap:12px; box-shadow:inset 0 2px 6px rgba(0,0,0,0.5);">
      <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid rgba(255,255,255,0.08); padding-bottom:10px;">
        <span style="font-size:12px; font-weight:700; text-transform:uppercase; color:#FFB703; letter-spacing:0.04em;">
          Cash Drawer Reconciliation
        </span>
        ${varianceBadge}
      </div>

      <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:14px; text-align:center;">
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:11px;">Opening Float</span>
          <div style="font-family:var(--font-mono); font-size:16px; font-weight:700; color:#FFFFFF; margin-top:2px;">
            ${formatCurrency(xData.openingFloat)}
          </div>
        </div>
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:11px;">Expected in Drawer</span>
          <div style="font-family:var(--font-mono); font-size:18px; font-weight:800; color:#FFB703; margin-top:2px;">
            ${formatCurrency(xData.expectedCash)}
          </div>
          <span style="font-size:10px; color:var(--color-on-surface-variant);">(Float + Cash Sales - Digital Tips Payout)</span>
        </div>
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:11px;">Actual Counted Cash</span>
          <div style="font-family:var(--font-mono); font-size:18px; font-weight:800; color:${Math.abs(variance) < 0.05 ? 'var(--color-on-surface)' : variance > 0 ? '#4BDCA1' : '#EF4444'}; margin-top:2px;">
            ${formatCurrency(countedCash)}
          </div>
          <span style="font-size:10px; color:var(--color-on-surface-variant);">(From Denominations)</span>
        </div>
      </div>
    </div>

    <!-- Denomination Counting Calculator -->
    <div style="display:flex; flex-direction:column; gap:10px;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <span class="text-label-md text-on-surface-variant" style="font-size:11px; text-transform:uppercase; font-weight:700; letter-spacing:0.04em;">
          Physical Bill & Coin Count
        </span>
        <button id="pos-audit-auto-fill-exact" style="background:none; border:none; color:#FFB703; font-size:11px; font-weight:600; cursor:pointer; padding:0;">
          Cash is exact — fill expected
        </button>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(210px, 1fr)); gap:10px;">
        ${denoms.map(d => {
          const count = denominationCounts[d.key] || 0;
          const subtotal = d.value * count;
          return `
            <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); border-radius:12px; padding:10px 12px; display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <div>
                <div style="font-weight:700; font-size:13px; color:#FFFFFF;">${d.label}</div>
                <div style="font-family:var(--font-mono); font-size:11px; color:#FFB703; margin-top:2px;">
                  = ${formatCurrency(subtotal)}
                </div>
              </div>
              <input type="number" min="0" class="input pos-audit-denom-input" data-key="${d.key}" value="${count || ''}" placeholder="0" style="width:70px; padding:6px 8px; font-size:14px; font-weight:700; text-align:center; background:#000000; border-color:rgba(255,255,255,0.2); color:#FFFFFF; border-radius:8px;">
            </div>
          `;
        }).join('')}
      </div>
    </div>` : ''}

    <!-- Closing Notes -->
    ${activeMode === 'Z_REPORT' ? `
    <div>
      <label class="text-label-md text-on-surface-variant block mb-1" style="font-size:11px; text-transform:uppercase; font-weight:600;">
        Shift Closing Notes / Variance Explanation
      </label>
      <textarea id="pos-audit-note-input" class="input" rows="2"      placeholder="e.g. Register balanced perfectly / ${getActiveCurrencySymbol()}10 over due to tip drop..." style="width:100%; font-size:12px; padding:8px 12px; background:#181818; color:#FFFFFF; border-radius:10px;">${closingNote}</textarea>
    </div>` : ''}

    <!-- Modal Action Buttons -->
    <div style="display:flex; justify-content:flex-end; gap:10px; border-top:1px solid rgba(255,255,255,0.08); padding-top:16px;">
      <button id="pos-audit-print-x-btn" class="btn btn-secondary" style="height:44px; border-radius:12px; font-weight:600; font-size:13px; display:flex; align-items:center; gap:6px;">
        <span class="material-symbols-outlined" style="font-size:18px;">print</span> ${isPersonal ? 'Print My Summary' : 'Print X-Report'}
      </button>

      ${activeMode === 'Z_REPORT' ? `
        <button id="pos-audit-close-z-btn" class="btn btn-primary" ${floatPending ? 'disabled title="Enter the opening float first"' : ''} style="height:44px; border-radius:12px; font-weight:700; font-size:13px; background:#FFB703; color:#141210; display:flex; align-items:center; gap:6px; box-shadow:0 4px 14px rgba(255,183,3,0.35); ${floatPending ? 'opacity:0.4; cursor:not-allowed; box-shadow:none;' : ''}">
          <span class="material-symbols-outlined" style="font-size:20px;">receipt_long</span> Close Shift & Print Z-Report
        </button>
      ` : `
        <button id="pos-audit-done-btn" class="btn btn-secondary" style="height:44px; border-radius:12px; font-weight:600; font-size:13px;">
          ${isPersonal ? 'Close' : 'Done (Keep Shift Open)'}
        </button>
      `}
    </div>

  </div>`;

  bindModalEvents(el);

  // Restore focus state
  if (activeFocusKey) {
    const input = el.querySelector(`.pos-audit-denom-input[data-key="${activeFocusKey}"]`);
    if (input) {
      input.focus();
      if (activeFocusStart !== null) {
        try {
          input.setSelectionRange(activeFocusStart, activeFocusEnd);
        } catch(e) {}
      }
    }
  }

  // Restore scroll state
  const newCard = el.querySelector('.pos-audit-card');
  if (newCard && currentScrollTop > 0) {
    newCard.scrollTop = currentScrollTop;
  }
}

function bindModalEvents(el) {
  el.querySelector('#pos-audit-close-btn')?.addEventListener('click', closeCashDrawerAuditModal);
  el.querySelector('#pos-audit-done-btn')?.addEventListener('click', closeCashDrawerAuditModal);

  // Click outside to close
  el.addEventListener('click', (e) => {
    if (e.target === el) closeCashDrawerAuditModal();
  });

  // Tab mode switching
  el.querySelector('#tab-mode-z')?.addEventListener('click', () => {
    activeMode = 'Z_REPORT';
    renderAuditModal();
  });
  el.querySelector('#tab-mode-x')?.addEventListener('click', () => {
    activeMode = 'X_REPORT';
    renderAuditModal();
  });

  // Note input binding
  el.querySelector('#pos-audit-note-input')?.addEventListener('input', (e) => {
    closingNote = e.target.value;
  });

  // Denomination input changes
  el.querySelectorAll('.pos-audit-denom-input').forEach(input => {
    input.addEventListener('input', () => {
      const key = input.dataset.key;
      denominationCounts[key] = Math.max(0, parseInt(input.value, 10) || 0);
      renderAuditModal();
    });
  });

  // Auto-fill exact expected cash
  el.querySelector('#pos-audit-auto-fill-exact')?.addEventListener('click', () => {
    const xData = auditStore.generateXReport();
    let remaining = Math.round(xData.expectedCash);
    const denoms = getDenominationList();
    denoms.forEach(d => {
      const count = Math.floor(remaining / d.value);
      denominationCounts[d.key] = count;
      remaining -= count * d.value;
    });
    renderAuditModal();
  });

  // Print X-Report button
  el.querySelector('#pos-audit-print-x-btn')?.addEventListener('click', () => {
    const staffId = getPersonalStaffId();
    const xData = auditStore.generateXReport(staffId ? { staffId } : {});
    printXReport(xData);
    showToast(staffId ? 'Shift summary sent to printer' : 'X-Report sent to printer', 'success');
  });

  // Opening float entry (required before a shift can be closed)
  const saveFloat = () => {
    const input = el.querySelector('#pos-audit-float-input');
    const num = parseFloat(input?.value);
    if (isNaN(num) || num < 0) {
      showToast('Enter the opening float amount (0 or more)', 'error');
      input?.focus();
      return;
    }
    auditStore.setOpeningFloat(num, posStore.getServer()?.id);
    showToast(`Opening float recorded: ${formatCurrency(num)}`, 'success');
    renderAuditModal();
  };
  el.querySelector('#pos-audit-float-save')?.addEventListener('click', saveFloat);
  el.querySelector('#pos-audit-float-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveFloat(); }
  });

  // Close Shift & Print Z-Report
  el.querySelector('#pos-audit-close-z-btn')?.addEventListener('click', () => {
    // Hard stop: no float on record means no valid Z-Report.
    if (auditStore.isFloatPending()) {
      showToast('Enter the opening float first, then close the shift.', 'error');
      renderAuditModal();
      el.querySelector('#pos-audit-float-input')?.focus();
      return;
    }

    const countedCash = calculateCountedCash();
    const xData = auditStore.generateXReport();
    const variance = Number((countedCash - xData.expectedCash).toFixed(2));

    // Request manager authorization for closing shift & auditing cash drawer
    // (always required, balanced or not).
    requestManagerApproval({
      action: 'SECURITY_OVERRIDE',
      title: 'Manager Approval for Shift Close (Z-Report)',
      details: `Closing shift with Expected: ${formatCurrency(xData.expectedCash)}, Counted: ${formatCurrency(countedCash)}, Variance: ${variance >= 0 ? '+' : ''}${formatCurrency(variance)}`,
      onApproved: async ({ manager }) => {
        const closer = getCurrentUser() || {};
        const zReport = auditStore.closeShiftAndGenerateZReport({
          actualCashCount: countedCash,
          note: closingNote,
          managerId: manager.id,
          managerName: manager.name,
          denominationBreakdown: denominationCounts,
          closedByEmployeeId: posStore.getServer()?.id || closer.id || null
        });

        // Trigger official Z-Report printing
        printZReport(zReport);

        closeCashDrawerAuditModal();

        // One clear result screen instead of a stack of toasts.
        const screen = showShiftClosedScreen(zReport);

        if (onAuditComplete) {
          onAuditComplete(zReport);
        }

        // The server only lets a cash handler clock out with the fingerprint once
        // it holds the Z-Report, so confirm the save landed (retry once if not).
        let sync = await auditStore.waitForZReportSync();
        if (!sync.ok) {
          const stillUnsynced = await auditStore.retryUnsyncedZReports();
          sync = { ok: stillUnsynced === 0 };
        }
        screen.setSyncStatus(sync.ok);
      }
    });
  });
}

/**
 * Full-screen result shown after a Z-Report closes the shift: the only thing left
 * for the cash handler is the fingerprint scanner. Dismissed by the Done button
 * or automatically after 45 seconds.
 */
function showShiftClosedScreen(zReport) {
  document.getElementById('rms-shift-closed-screen')?.remove();

  const variance = Number(zReport.variance || 0);
  const varianceColor = Math.abs(variance) < 0.05 ? '#4BDCA1' : (variance > 0 ? '#4BDCA1' : '#EF4444');
  const varianceText = Math.abs(variance) < 0.05
    ? 'Balanced'
    : `${variance > 0 ? 'Over +' : 'Short -'}${formatCurrency(Math.abs(variance))}`;

  const overlay = document.createElement('div');
  overlay.id = 'rms-shift-closed-screen';
  overlay.style.cssText = 'position:fixed; inset:0; z-index:12000; background:rgba(8,8,8,0.97); display:flex; align-items:center; justify-content:center; padding:24px;';
  overlay.innerHTML = `
    <style>
      @keyframes rmsFingerPulse { 0% { box-shadow:0 0 0 0 rgba(255,183,3,0.45); } 70% { box-shadow:0 0 0 28px rgba(255,183,3,0); } 100% { box-shadow:0 0 0 0 rgba(255,183,3,0); } }
    </style>
    <div style="background:#141414; border:1px solid rgba(255,255,255,0.1); border-radius:28px; padding:36px 40px; width:480px; max-width:96vw; text-align:center; box-shadow:0 30px 80px rgba(0,0,0,0.9);">
      <div style="display:flex; align-items:center; justify-content:center; gap:10px; margin-bottom:6px;">
        <span class="material-symbols-outlined" style="font-size:30px; color:#4BDCA1;">check_circle</span>
        <h2 style="margin:0; font-size:24px; font-weight:800; color:#fff;">Shift closed</h2>
      </div>
      <p style="margin:0 0 20px; font-size:13px; color:var(--color-on-surface-variant);">Z-Report #${zReport.reportNumber} printed</p>

      <div style="width:96px; height:96px; margin:0 auto 14px; border-radius:50%; background:rgba(255,183,3,0.12); border:2px solid rgba(255,183,3,0.5); display:flex; align-items:center; justify-content:center; animation:rmsFingerPulse 1.8s infinite;">
        <span class="material-symbols-outlined" style="font-size:52px; color:#FFB703;">fingerprint</span>
      </div>
      <div style="font-size:16px; font-weight:700; color:#fff; margin-bottom:18px;">Place your finger on scanner or click below to clock out</div>

      <div style="display:grid; grid-template-columns:1fr 1fr 1fr 1fr; gap:8px; background:#0a0a0a; border:1px solid rgba(255,255,255,0.08); border-radius:14px; padding:12px; margin-bottom:14px; text-align:center;">
        <div><div style="font-size:10px; text-transform:uppercase; color:var(--color-on-surface-variant);">Opening Float</div><div style="font-family:var(--font-mono); font-weight:700; color:#FFB703;">${formatCurrency(zReport.openingFloat || 0)}</div></div>
        <div><div style="font-size:10px; text-transform:uppercase; color:var(--color-on-surface-variant);">Expected</div><div style="font-family:var(--font-mono); font-weight:700; color:#FFB703;">${formatCurrency(zReport.expectedCash)}</div></div>
        <div><div style="font-size:10px; text-transform:uppercase; color:var(--color-on-surface-variant);">Counted</div><div style="font-family:var(--font-mono); font-weight:700; color:#fff;">${formatCurrency(zReport.actualCash)}</div></div>
        <div><div style="font-size:10px; text-transform:uppercase; color:var(--color-on-surface-variant);">Result</div><div style="font-weight:700; color:${varianceColor};">${varianceText}</div></div>
      </div>

      <div id="rms-shift-closed-sync" style="font-size:12px; color:var(--color-on-surface-variant); margin-bottom:18px; min-height:16px;">Saving to server…</div>

      <div style="display:flex; flex-direction:column; gap:10px;">
        <button id="rms-shift-closed-clockout" class="btn btn-primary" style="height:46px; border-radius:12px; width:100%; font-weight:800; background:#FFB703; color:#1E1200; border:none; display:flex; align-items:center; justify-content:center; gap:8px; cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:20px;">fingerprint</span> Clock Out &amp; Log Out
        </button>
        <button id="rms-shift-closed-logout" class="btn btn-secondary" style="height:44px; border-radius:12px; width:100%; font-weight:700; display:flex; align-items:center; justify-content:center; gap:8px; cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:18px;">logout</span> Log Out of Terminal
        </button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const executeLogout = (alsoClockOutStaff = false) => {
    clearTimeout(timer);
    try {
      const activeServer = posStore.getServer();
      const currentU = getCurrentUser();
      const staffIdToClockOut = activeServer?.id || zReport.cashierId || currentU?.id;
      if (alsoClockOutStaff && staffIdToClockOut) {
        try {
          staffStore.clockOut(staffIdToClockOut);
        } catch (e) {
          console.warn('[AuditModal] Staff clock-out failed:', e);
        }
      }
      posStore.clearServer();
      clearSession();
    } catch (e) {
      console.warn('[AuditModal] Logout cleanup error:', e);
    }
    overlay.remove();
    try {
      navigate('login');
    } catch (_) {
      window.location.hash = '#/login';
      window.location.reload();
    }
  };

  const timer = setTimeout(() => executeLogout(false), 45000);
  overlay.querySelector('#rms-shift-closed-clockout')?.addEventListener('click', () => executeLogout(true));
  overlay.querySelector('#rms-shift-closed-logout')?.addEventListener('click', () => executeLogout(false));

  return {
    setSyncStatus(ok) {
      const node = overlay.querySelector('#rms-shift-closed-sync');
      if (!node) return;
      if (ok) {
        node.style.color = '#4BDCA1';
        node.textContent = 'Saved to server ✔ — you can clock out now';
      } else {
        node.style.color = '#EF4444';
        node.textContent = 'Not saved to the server yet — it will keep retrying. Check the connection before clocking out.';
      }
    }
  };
}
