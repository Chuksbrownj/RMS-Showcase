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

let modalOverlayEl = null;
let activeMode = 'Z_REPORT'; // 'Z_REPORT' | 'X_REPORT'
let denominationCounts = {};
let closingNote = '';
let onAuditComplete = null;

function getModalElement() {
  if (!modalOverlayEl) {
    modalOverlayEl = document.getElementById('pos-cash-drawer-audit-overlay');
    if (!modalOverlayEl) {
      modalOverlayEl = document.createElement('div');
      modalOverlayEl.id = 'pos-cash-drawer-audit-overlay';
      modalOverlayEl.className = 'modal-overlay pos-audit-overlay';
      modalOverlayEl.style.display = 'none';
      document.body.appendChild(modalOverlayEl);
    }
  }
  return modalOverlayEl;
}

function getDenominationList() {
  const sym = getActiveCurrencySymbol();
  if (sym === '₦') {
    return [
      { key: '10000', value: 10000, label: '₦10,000 Note' },
      { key: '5000',  value: 5000,  label: '₦5,000 Note' },
      { key: '2000',  value: 2000,  label: '₦2,000 Note' },
      { key: '1000',  value: 1000,  label: '₦1,000 Note' },
      { key: '500',   value: 500,   label: '₦500 Note' },
      { key: '200',   value: 200,   label: '₦200 Note' },
      { key: '100',   value: 100,   label: '₦100 Note' }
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
  activeMode = mode;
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

  const xData = auditStore.generateXReport();
  const countedCash = calculateCountedCash();
  const variance = Number((countedCash - xData.expectedCash).toFixed(2));
  const denoms = getDenominationList();

  let varianceBadge = '';
  if (Math.abs(variance) < 0.05) {      varianceBadge = `<span class="chip" style="background:rgba(75,220,161,0.18); color:#4BDCA1; font-weight:700; font-size:12px; padding:4px 12px; border:1px solid rgba(75,220,161,0.4);">
      <span class="material-symbols-outlined" style="font-size:16px;">check_circle</span> BALANCED (${formatCurrency(0)})
    </span>`;
  } else if (variance > 0) {
    varianceBadge = `<span class="chip" style="background:rgba(255,183,3,0.18); color:#FFB703; font-weight:700; font-size:12px; padding:4px 12px; border:1px solid rgba(255,183,3,0.4);">
      <span class="material-symbols-outlined" style="font-size:16px;">arrow_upward</span> OVER (+${formatCurrency(variance)})
    </span>`;
  } else {
    varianceBadge = `<span class="chip" style="background:rgba(220,38,38,0.18); color:var(--color-error); font-weight:700; font-size:12px; padding:4px 12px; border:1px solid rgba(220,38,38,0.4);">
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
            ${activeMode === 'Z_REPORT' ? 'End-of-Day Shift Close (Z-Report)' : 'Mid-Shift Financial Audit (X-Report)'}
          </h2>
          <p class="text-label-md text-on-surface-variant" style="margin:0; font-size:11px;">
            Cashier: <strong>${xData.cashierName}</strong> · Opened: <strong>${shiftOpenedStr}</strong> · Orders: <strong>${xData.orderCount}</strong>
          </p>
        </div>
      </div>

      <div style="display:flex; align-items:center; gap:8px;">
        <button id="pos-audit-close-btn" class="btn-icon" style="width:32px; height:32px; border-radius:8px; background:rgba(255,255,255,0.05); color:var(--color-on-surface-variant); cursor:pointer; display:flex; align-items:center; justify-content:center;" title="Close">
          <span class="material-symbols-outlined" style="font-size:18px;">close</span>
        </button>
      </div>
    </div>

    <!-- Mode Selector Tabs -->
    <div style="display:flex; gap:6px; background:rgba(255,255,255,0.04); padding:4px; border-radius:14px; border:1px solid rgba(255,255,255,0.08);">
      <button id="tab-mode-z" class="btn btn-sm ${activeMode === 'Z_REPORT' ? 'btn-primary' : 'btn-secondary'}" style="flex:1; border-radius:10px; font-weight:700; height:36px; ${activeMode === 'Z_REPORT' ? 'background:#FFB703; color:#141210;' : ''}">
        <span class="material-symbols-outlined" style="font-size:16px;">lock_clock</span> Z-Report (Shift Close & Reset)
      </button>
      <button id="tab-mode-x" class="btn btn-sm ${activeMode === 'X_REPORT' ? 'btn-primary' : 'btn-secondary'}" style="flex:1; border-radius:10px; font-weight:700; height:36px; ${activeMode === 'X_REPORT' ? 'background:#FFB703; color:#141210;' : ''}">
        <span class="material-symbols-outlined" style="font-size:16px;">visibility</span> X-Report (Live Mid-Shift Read)
      </button>
    </div>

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
          <span style="font-size:10px; color:var(--color-on-surface-variant);">(Float + Cash Sales)</span>
        </div>
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:11px;">Actual Counted Cash</span>
          <div style="font-family:var(--font-mono); font-size:18px; font-weight:800; color:${Math.abs(variance) < 0.05 ? '#4BDCA1' : variance > 0 ? '#FFB703' : 'var(--color-error)'}; margin-top:2px;">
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
          Auto-Fill Exact Expected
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
              <input type="number" min="0" class="input pos-denom-input" data-key="${d.key}" value="${count || ''}" placeholder="0" style="width:70px; padding:6px 8px; font-size:14px; font-weight:700; text-align:center; background:#000000; border-color:rgba(255,255,255,0.2); color:#FFFFFF; border-radius:8px;">
            </div>
          `;
        }).join('')}
      </div>
    </div>

    <!-- Closing Notes -->
    <div>
      <label class="text-label-md text-on-surface-variant block mb-1" style="font-size:11px; text-transform:uppercase; font-weight:600;">
        Shift Closing Notes / Variance Explanation
      </label>
      <textarea id="pos-audit-note-input" class="input" rows="2"      placeholder="e.g. Register balanced perfectly / ${getActiveCurrencySymbol()}10 over due to tip drop..." style="width:100%; font-size:12px; padding:8px 12px; background:#181818; color:#FFFFFF; border-radius:10px;">${closingNote}</textarea>
    </div>

    <!-- Modal Action Buttons -->
    <div style="display:flex; justify-content:flex-end; gap:10px; border-top:1px solid rgba(255,255,255,0.08); padding-top:16px;">
      <button id="pos-audit-print-x-btn" class="btn btn-secondary" style="height:44px; border-radius:12px; font-weight:600; font-size:13px; display:flex; align-items:center; gap:6px;">
        <span class="material-symbols-outlined" style="font-size:18px;">print</span> Print X-Report
      </button>

      ${activeMode === 'Z_REPORT' ? `
        <button id="pos-audit-close-z-btn" class="btn btn-primary" style="height:44px; border-radius:12px; font-weight:700; font-size:13px; background:#FFB703; color:#141210; display:flex; align-items:center; gap:6px; box-shadow:0 4px 14px rgba(255,183,3,0.35);">
          <span class="material-symbols-outlined" style="font-size:20px;">receipt_long</span> Close Shift & Print Z-Report
        </button>
      ` : `
        <button id="pos-audit-done-btn" class="btn btn-secondary" style="height:44px; border-radius:12px; font-weight:600; font-size:13px;">
          Done (Keep Shift Open)
        </button>
      `}
    </div>

  </div>`;

  bindModalEvents(el);
}

function bindModalEvents(el) {
  el.querySelector('#pos-audit-close-btn')?.addEventListener('click', closeCashDrawerAuditModal);
  el.querySelector('#pos-audit-done-btn')?.addEventListener('click', closeCashDrawerAuditModal);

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
  el.querySelectorAll('.pos-denom-input').forEach(input => {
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
    const xData = auditStore.generateXReport();
    printXReport(xData);
    showToast('X-Report sent to printer', 'success');
  });

  // Close Shift & Print Z-Report
  el.querySelector('#pos-audit-close-z-btn')?.addEventListener('click', () => {
    const countedCash = calculateCountedCash();
    const xData = auditStore.generateXReport();
    const variance = Number((countedCash - xData.expectedCash).toFixed(2));

    // Request manager authorization for closing shift & auditing cash drawer
    requestManagerApproval({
      action: 'SECURITY_OVERRIDE',
      title: 'Manager Approval for Shift Close (Z-Report)',
      details: `Closing shift with Expected: ${formatCurrency(xData.expectedCash)}, Counted: ${formatCurrency(countedCash)}, Variance: ${variance >= 0 ? '+' : ''}${formatCurrency(variance)}`,
      onApproved: ({ manager }) => {
        const zReport = auditStore.closeShiftAndGenerateZReport({
          actualCashCount: countedCash,
          note: closingNote,
          managerId: manager.id,
          managerName: manager.name,
          denominationBreakdown: denominationCounts
        });

        // Trigger official Z-Report printing
        printZReport(zReport);

        showToast(`Shift closed successfully by ${manager.name}! Z-Report #${zReport.reportNumber} created.`, 'success');
        closeCashDrawerAuditModal();

        if (onAuditComplete) {
          onAuditComplete(zReport);
        }
      }
    });
  });
}
