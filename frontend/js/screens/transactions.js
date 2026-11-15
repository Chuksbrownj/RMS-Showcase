/**
 * screens/transactions.js — Completed Transactions Ledger
 * Full-page module with date range filtering, dynamic summary badges,
 * and real-time sync via transactionStore subscription.
 *
 * Filters: Today (default), Yesterday, This Week, All Time, Custom range.
 * Summary badges recalculate based on filtered view.
 */

import { transactionStore } from '../transactionStore.js';
import { showConfirm } from '../utils/confirm.js';
import { printQueueStore } from '../printQueueStore.js';
import { staffStore } from '../staffStore.js';
import { showToast } from '../main.js';
import { printReceipt, resolveReceiptExtraCharges } from '../receiptPrinter.js';
import { formatCurrency } from '../formatCurrency.js';
import { CATEGORIES, resolveItemCategory, calculateCategoryMetrics } from '../utils/categoryHelper.js';
import { getCategoryColor } from '../utils/helpers.js';
import { openCashDrawerAuditModal } from '../components/cashDrawerAuditModal.js';
import { getWorkspaceId, getToken } from '../auth.js';
import { safeGetStorage } from '../utils/storage.js';

let unsubscribe = null;
let unsubscribeQueue = null;
let txWorkspaceHandler = null;

// Filter state
let activeFilter = 'today';
let selectedCategory = 'ALL';
let selectedPaymentMethod = 'ALL';
let selectedTransactionStatus = 'ALL';
let customStart = '';
let customEnd = '';

// Export modal state
let exportModalOpen = false;
let exportRange = { start: '', end: '', startTime: '', endTime: '' };

const PAYMENT_METHODS = [
  { id: 'ALL',    label: 'All Methods', icon: 'account_balance_wallet' },
  { id: 'Cash',   label: 'Cash',        icon: 'payments' },
  { id: 'Card',   label: 'Card',        icon: 'credit_card' },
  { id: 'Mobile', label: 'Mobile',      icon: 'phone_iphone' },
];

export function mountTransactions(el) {
  if (window.__appStatus === 'LOADING') {
    el.innerHTML = `
      <div style="padding:28px; height:100%; display:flex; flex-direction:column; gap:24px;">
        <div style="height:48px; width:200px;"><div class="skeleton-box"></div></div>
        <div style="display:flex; gap:16px;">
          <div style="height:40px; width:120px;"><div class="skeleton-box"></div></div>
          <div style="height:40px; width:120px;"><div class="skeleton-box"></div></div>
          <div style="height:40px; width:120px;"><div class="skeleton-box"></div></div>
        </div>
        <div style="flex:1; display:flex; flex-direction:column; gap:12px;">
          <div style="height:64px;"><div class="skeleton-box"></div></div>
          <div style="height:64px;"><div class="skeleton-box"></div></div>
          <div style="height:64px;"><div class="skeleton-box"></div></div>
          <div style="height:64px;"><div class="skeleton-box"></div></div>
        </div>
      </div>
    `;
    const handler = () => { window.removeEventListener('rms:app-hydrated', handler); mountTransactions(el); };
    window.addEventListener('rms:app-hydrated', handler);
    return;
  }
  if (window.__appStatus === 'ERROR') {
    el.innerHTML = `
      <div style="padding:24px; text-align:center; display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%;">
        <span class="material-symbols-outlined text-error" style="font-size:48px; margin-bottom:16px;">error</span>
        <h2 class="text-headline-md text-error">Failed to load Transactions</h2>
        <p class="text-body-md text-on-surface-variant mt-2 mb-4">${window.__appError || 'Unknown error'}</p>
        <button class="btn btn-primary js-retry-btn">Retry</button>
      </div>
    `;
    setTimeout(() => {
      const btn = el.querySelector('.js-retry-btn');
      if (btn) btn.addEventListener('click', () => location.reload());
    }, 0);
    return;
  }

  if (unsubscribe) unsubscribe();
  if (unsubscribeQueue) unsubscribeQueue();

  // ── Workspace change listener ───────────────────────────────────────────
  // Remove any previous listener to avoid duplicates when the screen remounts.
  const handleWorkspaceChange = () => {
    console.info('[Transactions] workspace changed — re-fetching scoped transactions');
    
    // Reset invalid selectedCategory for new workspace
    const newWs = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
    if (newWs === 'BAR_GRILL' && selectedCategory === 'RESTAURANT') selectedCategory = 'ALL';
    if (newWs === 'RESTAURANT' && selectedCategory === 'BAR_GRILL') selectedCategory = 'ALL';

    if (typeof transactionStore.syncWithBackend === 'function') {
      transactionStore.syncWithBackend().catch(() => {});
    }
    renderTransactions(el);
  };
  if (txWorkspaceHandler) { window.removeEventListener('rms:workspace-changed', txWorkspaceHandler); }
  txWorkspaceHandler = handleWorkspaceChange;
  window.addEventListener('rms:workspace-changed', txWorkspaceHandler);

  if (typeof transactionStore.fetchTransactions === 'function') {
    transactionStore.fetchTransactions().catch(() => {});
  }
  if (typeof printQueueStore.fetchJobs === 'function') {
    printQueueStore.fetchJobs().catch(() => {});
  }
  unsubscribe = transactionStore.subscribe(() => { if (!el._txQ) { el._txQ = true; requestAnimationFrame(() => { el._txQ = false; if (el.classList.contains('active')) renderTransactions(el); }); } });
  unsubscribeQueue = printQueueStore.subscribe(() => { if (!el._txQ) { el._txQ = true; requestAnimationFrame(() => { el._txQ = false; if (el.classList.contains('active')) renderTransactions(el); }); } });
  renderTransactions(el);
}

/* ── Filter Helpers ──────────────────────────────────────────────────────── */

function getDateFilteredTransactions() {
  switch (activeFilter) {
    case 'today':     return transactionStore.getToday();
    case 'yesterday': return transactionStore.getYesterday();
    case 'week':      return transactionStore.getThisWeek();
    case 'all':       return transactionStore.getAll();
    case 'custom': {
      if (!customStart || !customEnd) return transactionStore.getAll();
      return transactionStore.getByDateRange(customStart, customEnd);
    }
    default:          return transactionStore.getAll();
  }
}

function getFilterLabel() {
  switch (activeFilter) {
    case 'today':     return 'Today';
    case 'yesterday': return 'Yesterday';
    case 'week':      return 'This Week';
    case 'all':       return 'All Time';
    case 'custom':    return customStart && customEnd ? `${customStart} — ${customEnd}` : 'Custom Range';
    default:          return 'All';
  }
}

/* ── Render ──────────────────────────────────────────────────────────────── */

function renderTransactions(el) {
  const container = el || document.getElementById('screen-transactions');

  // Event Delegation for Accordion Toggle
  if (container && !container._accordionBound) {
    container.addEventListener('click', (e) => {
      const header = e.target.closest('.accordion-header');
      if (header) {
        const body = header.nextElementSibling;
        if (body) {
          body.style.display = body.style.display === 'none' ? 'block' : 'none';
        }
      }
    });
    container._accordionBound = true;
  }

  const dateFiltered = getDateFilteredTransactions();
  const catMetrics = calculateCategoryMetrics(dateFiltered, selectedCategory);
  
  // Apply Payment Method Filter
  let filtered = catMetrics.filteredTxs;
  if (selectedPaymentMethod !== 'ALL') {
    const targetMethod = selectedPaymentMethod.toLowerCase();
    filtered = filtered.filter(tx => {
      const pm = (tx.paymentMethod || 'Cash').toLowerCase();
      if (targetMethod === 'mobile') {
        return pm === 'mobile' || pm.includes('transfer') || pm.includes('whatsapp');
      }
      return pm === targetMethod;
    });
  }

  // Apply Transaction Status (Refunds) Filter
  if (selectedTransactionStatus === 'REFUNDS') {
    filtered = filtered.filter(tx => tx.status === 'REFUNDED' || tx.status === 'PARTIAL_REFUND' || (tx.id && tx.id.startsWith('ref_')));
  }

  // Calculate dynamic metrics based on all active filters
  const count = filtered.length;
  const revenue = filtered.reduce((sum, tx) => sum + (tx.total || 0), 0);
  const avgOrder = count > 0 ? revenue / count : 0;
  const unprinted = filtered.filter(tx => !tx.receiptPrinted).length;

  el.innerHTML = `
  <div class="staff-scroll" style="width:100%; padding:20px 28px; display:flex; flex-direction:column; gap:24px; overflow-y:auto; min-height:0;">

    <!-- Header -->
    <header style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px; flex-shrink:0;">
      <div>
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined text-primary" style="font-size:32px;">receipt_long</span>
          <h1 class="text-headline-xl text-on-surface">Transactions</h1>
          ${(() => {
            const scopeWs = getWorkspaceId ? getWorkspaceId() : '';
            const wsConfig = {
              RESTAURANT: { label: 'Restaurant', icon: 'restaurant', color: '#4BDCA1', bg: 'rgba(75,220,161,0.14)', border: 'rgba(75,220,161,0.35)' },
              BAR_GRILL:  { label: 'Bar & Grill', icon: 'local_bar',  color: '#FFB703', bg: 'rgba(255,184,3,0.14)',  border: 'rgba(255,184,3,0.35)' },
            };
            const cfg = wsConfig[scopeWs];
            if (!cfg) return '';
            return `<span class="ws-scope-pill ${scopeWs === 'RESTAURANT' ? 'ws-scope-pill--restaurant' : 'ws-scope-pill--bar'}" style="display:inline-flex; align-items:center; gap:4px; padding:3px 10px; border-radius:99px; font-size:11px; font-weight:700; letter-spacing:0.04em; text-transform:uppercase; background:${cfg.bg}; color:${cfg.color}; border:1px solid ${cfg.border};">
              <span class="material-symbols-outlined" style="font-size:12px;">${cfg.icon}</span>${cfg.label} View
            </span>`;
          })()}
        </div>
        <p class="text-body-sm text-on-surface-variant mt-1">Completed orders and payment history.</p>
      </div>
      <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
        <!-- X / Z-Report Button - Amber tinted with dark amber text -->
        <button id="btn-tx-audit-modal" class="btn btn-secondary btn-sm" style="height:34px; padding:0 14px; border-radius:12px; font-weight:800; font-size:12px; display:inline-flex; align-items:center; gap:6px; background:rgba(251,172,3,0.16); border:1px solid rgba(251,172,3,0.35); color:#78350F; cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:16px; color:#B45309;">account_balance</span>
          X / Z-Report
        </button>

        ${unprinted > 0 ? `
        <!-- Unprinted Warning Badge - Red/Coral tinted with dark red text -->
        <div class="chip tx-unprinted-badge" style="height:34px; padding:0 12px; border-radius:12px; background:rgba(239,68,68,0.14); border:none !important; color:#7F1D1D; font-size:11px; font-weight:800; display:inline-flex; align-items:center; gap:5px; text-transform:uppercase; letter-spacing:0.04em;">
          <span class="material-symbols-outlined" style="font-size:14px; color:#DC2626;">warning</span>
          <span>${unprinted}</span> Unprinted
        </div>
        ` : ''}

        <!-- Total Count - Slate tinted with high-contrast text -->
        <div class="chip" style="height:34px; padding:0 12px; border-radius:12px; background:rgba(100,116,139,0.12); border:none !important; color:var(--color-on-surface-variant); font-size:11px; font-weight:700; display:inline-flex; align-items:center; gap:6px; text-transform:uppercase; letter-spacing:0.04em;">
          <span style="color:var(--color-on-surface); font-weight:900;">${count}</span> Total
        </div>

        <!-- Revenue - Emerald tinted with high-contrast dark green text -->
        <div class="chip" style="height:34px; padding:0 12px; border-radius:12px; background:rgba(74,207,142,0.16); border:none !important; color:#064E3B; font-size:11px; font-weight:700; display:inline-flex; align-items:center; gap:6px; text-transform:uppercase; letter-spacing:0.04em;">
          <span style="color:#043A2B; font-weight:900;">${formatCurrency(revenue)}</span> Revenue
        </div>

        ${count > 0 ? `
        <!-- Average - Amber tinted with deep dark amber text -->
        <div class="chip" style="height:34px; padding:0 12px; border-radius:12px; background:rgba(251,172,3,0.16); border:none !important; color:#78350F; font-size:11px; font-weight:700; display:inline-flex; align-items:center; gap:6px; text-transform:uppercase; letter-spacing:0.04em;">
          <span style="color:#451A03; font-weight:900;">${formatCurrency(avgOrder)}</span> Avg
        </div>
        ` : ''}
      </div>
    </header>

    ${(() => {
      const jobs = printQueueStore.jobs || [];
      const pendingJobs = jobs.filter(j => j.status === 'FAILED_QUEUED' || j.status === 'PENDING');
      
      return `
        <div class="card" style="margin-bottom:16px; background:var(--color-surface); border:1px solid ${pendingJobs.length === 0 ? 'var(--color-surface-container-high)' : 'rgba(239,68,68,0.3)'}; border-radius:16px; flex-shrink:0; overflow:hidden;">
          <div 
            class="accordion-header"
            style="display:flex; align-items:center; gap:8px; padding:14px 18px; cursor:pointer; user-select:none; background:${pendingJobs.length === 0 ? 'var(--color-surface)' : 'rgba(239,68,68,0.08)'}; transition:background 0.2s;"
          >
            <span class="material-symbols-outlined" style="color:${pendingJobs.length === 0 ? 'var(--color-on-surface-variant)' : 'var(--color-error)'}; font-size:20px;">
              ${pendingJobs.length === 0 ? 'print' : 'print_disabled'}
            </span>
            <h3 style="margin:0; font-size:14px; font-weight:700; color:${pendingJobs.length === 0 ? 'var(--color-on-surface-variant)' : 'var(--color-error)'}; flex:1;">
              Offline Print Jobs (${pendingJobs.length})
            </h3>
            <span class="material-symbols-outlined" style="color:${pendingJobs.length === 0 ? 'var(--color-on-surface-variant)' : 'var(--color-error)'}; font-size:20px; transition:transform 0.2s;">expand_more</span>
          </div>
          
          <div style="display:none; padding:16px; background:var(--color-surface);">
            ${pendingJobs.length === 0 ? `
              <div style="font-size:13px; color:var(--color-on-surface-variant); opacity:0.8;">
                No offline print jobs queued.
              </div>
            ` : `
              <div style="display:flex; flex-direction:column; gap:8px; max-height:200px; overflow-y:auto;">
                ${pendingJobs.map(job => `
                  <div style="display:flex; justify-content:space-between; align-items:center; background:var(--color-surface-container); padding:12px 16px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
                    <div>
                      <div style="font-weight:700; font-size:13px; color:var(--color-on-surface);">Order ${job.order_id.slice(-6).toUpperCase()}</div>
                      <div style="font-size:12px; color:var(--color-on-surface-variant); margin-top:2px;">${job.items_summary}</div>
                    </div>
                    <div style="display:flex; gap:8px;">
                      <button class="btn btn-sm tx-btn-resume" data-id="${job.id}" style="background:var(--color-error); color:var(--color-on-error); border-radius:8px; font-weight:700; padding:8px 16px; border:none; cursor:pointer;">
                        Resume
                      </button>
                      <button class="btn btn-sm tx-btn-dismiss" data-id="${job.id}" style="background:transparent; color:var(--color-on-surface); border:1px solid var(--color-surface-container-highest); border-radius:8px; font-weight:600; padding:8px 16px; cursor:pointer;">
                        Dismiss
                      </button>
                    </div>
                  </div>
                `).join('')}
              </div>
            `}
          </div>
        </div>
      `;
    })()}

    <!-- Filter Bar (Date Presets + Station / Category + Payment Method Pill Group) -->
    <div class="card" style="background:var(--color-surface); border-radius:16px; padding:14px 18px; display:flex; align-items:center; justify-content:flex-start; gap:16px; box-shadow:var(--shadow-card); border:1px solid var(--color-surface-container-high); overflow-x:auto; flex-shrink:0;">
      
      <div style="display:flex; align-items:center; gap:14px; min-width:max-content;">
        <!-- 1. Date Options -->
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-on-surface-variant);">date_range</span>
          <div style="display:flex; gap:4px; background:var(--color-surface-container-low); padding:3px; border-radius:var(--radius-xl); border:1px solid var(--color-surface-container-high);">
            <button class="tx-filter-btn ${activeFilter === 'today' ? 'tx-filter-btn--active' : ''}" data-filter="today">Today</button>
            <button class="tx-filter-btn ${activeFilter === 'yesterday' ? 'tx-filter-btn--active' : ''}" data-filter="yesterday">Yesterday</button>
            <button class="tx-filter-btn ${activeFilter === 'week' ? 'tx-filter-btn--active' : ''}" data-filter="week">This Week</button>
            <button class="tx-filter-btn ${activeFilter === 'all' ? 'tx-filter-btn--active' : ''}" data-filter="all">All Time</button>
            <button class="tx-filter-btn ${activeFilter === 'custom' ? 'tx-filter-btn--active' : ''}" data-filter="custom">Custom</button>
          </div>
        </div>

                <button id="btn-export-transactions" class="btn btn-secondary btn-sm" style="font-size:12px; padding:6px 12px; border-radius:8px; display:flex; align-items:center; gap:4px; margin-left:auto;">
          <span class="material-symbols-outlined" style="font-size:16px;">download</span> Export CSV
        </button>

        <!-- Custom Date Range (shown when Custom is active) -->
        <div id="tx-custom-range" style="display:${activeFilter === 'custom' ? 'flex' : 'none'}; align-items:center; gap:8px;">
          <input type="date" id="tx-date-start" class="input" value="${customStart}" style="width:140px; padding:5px 8px; font-size:12px;">
          <span style="color:var(--color-on-surface-variant); font-size:12px;">to</span>
          <input type="date" id="tx-date-end" class="input" value="${customEnd}" style="width:140px; padding:5px 8px; font-size:12px;">
          <button id="tx-apply-range" class="btn btn-primary btn-sm" style="font-size:11px; padding:4px 10px; background:#FFB703; color:#412d00; font-weight:700; border-radius:8px;">
            <span class="material-symbols-outlined" style="font-size:14px;">check</span> Apply
          </button>
        </div>

        <div style="height:24px; width:1px; background:var(--color-surface-container-high); flex-shrink:0;"></div>

        <!-- 2. Category Filter Pill Group (Restaurant, Bar & Grill, Exclusive) -->
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-on-surface-variant);">restaurant</span>
          <div class="category-filter-bar">
            ${(() => {
              const ws = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
              let allowedCategories = CATEGORIES;
              if (ws === 'BAR_GRILL') {
                allowedCategories = CATEGORIES.filter(c => c.scope === 'ALL' || c.scope === 'BAR_GRILL');
              } else if (ws === 'RESTAURANT') {
                allowedCategories = CATEGORIES.filter(c => c.scope === 'ALL' || c.scope === 'RESTAURANT');
              }
              return allowedCategories.map(cat => `
                <button class="category-pill ${selectedCategory === cat.id ? 'category-pill--active' : ''}" data-cat="${cat.id}">
                  <span class="material-symbols-outlined" style="font-size:14px;">${cat.icon}</span>
                  ${cat.label}
                </button>
              `).join('');
            })()}
          </div>
        </div>

        <div style="height:24px; width:1px; background:var(--color-surface-container-high); flex-shrink:0;"></div>

        <!-- 3. Payment Method Filter Pill Group (All, Cash, Card, Mobile) -->
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-on-surface-variant);">credit_card</span>
          <div class="payment-method-filter-bar">
            ${PAYMENT_METHODS.map(pm => `
              <button class="pay-method-pill ${selectedPaymentMethod === pm.id ? 'pay-method-pill--active' : ''}" data-method="${pm.id}">
                <span class="material-symbols-outlined" style="font-size:14px;">${pm.icon}</span>
                ${pm.label}
              </button>
            `).join('')}
          </div>
        </div>

        <div style="height:24px; width:1px; background:var(--color-surface-container-high); flex-shrink:0;"></div>

        <!-- 4. Transaction Status Filter Pill Group (All, Refunds) -->
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-on-surface-variant);">assignment_return</span>
          <div class="status-filter-bar" style="display:flex; gap:4px; background:var(--color-surface-container-low); padding:3px; border-radius:var(--radius-xl); border:1px solid var(--color-surface-container-high);">
            <button class="tx-status-pill ${selectedTransactionStatus === 'ALL' ? 'tx-filter-btn--active' : ''}" data-status="ALL" style="border:none !important; background:transparent; padding:6px 12px; color:var(--color-on-surface); font-size:12px; font-weight:600; cursor:pointer; border-radius:var(--radius-lg); transition:all 0.15s;">
              All
            </button>
            <button class="tx-status-pill ${selectedTransactionStatus === 'REFUNDS' ? 'tx-filter-btn--active' : ''}" data-status="REFUNDS" style="border:none !important; background:transparent; padding:6px 12px; color:var(--color-on-surface); font-size:12px; font-weight:600; cursor:pointer; border-radius:var(--radius-lg); transition:all 0.15s;">
              Refunds
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Transactions List -->
    <div id="tx-list-container" style="display:flex; flex-direction:column; gap:12px;">
      ${filtered.length === 0 ? `
        <div class="card" style="background:var(--color-surface); border-radius:16px; padding:60px 0; text-align:center; box-shadow:var(--shadow-card); border:1px solid var(--color-surface-container-high);">
          <span class="material-symbols-outlined" style="font-size:56px; opacity:0.2; display:block; margin-bottom:16px;">receipt_long</span>
          <p class="text-body-md text-on-surface-variant" style="font-weight:600;">No transactions found for this selection.</p>
          <p class="text-label-md text-on-surface-variant" style="opacity:0.75; margin-top:6px;">Adjust category, payment method, or date filters.</p>
        </div>
      ` : filtered.map(tx => renderTransactionCard(tx)).join('')}
    </div>
  </div>

  <!-- Export CSV Range Modal -->
  <div id="export-modal-overlay" style="display:${exportModalOpen ? 'flex' : 'none'}; position:fixed; inset:0; z-index:200; justify-content:flex-end; pointer-events:none;">
    <div class="modal-card" style="pointer-events:auto; width:400px; max-width:90vw; height:100%; background:var(--color-surface-container); border-left:1px solid var(--color-surface-container-high); padding:24px; overflow-y:auto; animation:slideInRight 0.25s ease-out; box-shadow:-4px 0 24px rgba(0,0,0,0.3);">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:24px; color:#FFB703;">download</span>
          <h3 class="text-headline-sm">Export CSV</h3>
        </div>
        <button class="btn-icon" id="export-modal-close"><span class="material-symbols-outlined">close</span></button>
      </div>

      <!-- Quick Presets -->
      <div style="display:flex; flex-direction:column; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-2">Quick Range</label>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
            <button class="export-preset-btn" data-preset="today" style="padding:10px; border-radius:10px; border:1px solid var(--color-surface-container-high); background:var(--color-surface-container-low); color:var(--color-on-surface); font-size:12px; font-weight:600; cursor:pointer;">Today</button>
            <button class="export-preset-btn" data-preset="yesterday" style="padding:10px; border-radius:10px; border:1px solid var(--color-surface-container-high); background:var(--color-surface-container-low); color:var(--color-on-surface); font-size:12px; font-weight:600; cursor:pointer;">Yesterday</button>
            <button class="export-preset-btn" data-preset="week" style="padding:10px; border-radius:10px; border:1px solid var(--color-surface-container-high); background:var(--color-surface-container-low); color:var(--color-on-surface); font-size:12px; font-weight:600; cursor:pointer;">This Week</button>
            <button class="export-preset-btn" data-preset="all" style="padding:10px; border-radius:10px; border:1px solid var(--color-surface-container-high); background:var(--color-surface-container-low); color:var(--color-on-surface); font-size:12px; font-weight:600; cursor:pointer;">All Time</button>
          </div>
        </div>

        <div style="border-top:1px solid var(--color-surface-container-high); padding-top:14px;">
          <label class="text-label-md text-on-surface-variant block mb-2">Custom Range</label>
          <div style="display:flex; flex-direction:column; gap:10px;">
            <div>
              <label class="text-label-md text-on-surface-variant block mb-1" style="font-size:11px;">From Date</label>
              <input type="date" id="export-start-date" class="input" value="${exportRange.start}" style="width:100%;">
            </div>
            <div>
              <label class="text-label-md text-on-surface-variant block mb-1" style="font-size:11px;">From Time (optional)</label>
              <input type="time" id="export-start-time" class="input" value="${exportRange.startTime}" style="width:100%;">
            </div>
            <div>
              <label class="text-label-md text-on-surface-variant block mb-1" style="font-size:11px;">To Date</label>
              <input type="date" id="export-end-date" class="input" value="${exportRange.end}" style="width:100%;">
            </div>
            <div>
              <label class="text-label-md text-on-surface-variant block mb-1" style="font-size:11px;">To Time (optional)</label>
              <input type="time" id="export-end-time" class="input" value="${exportRange.endTime}" style="width:100%;">
            </div>
          </div>
        </div>

        <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:16px; padding-top:14px; border-top:1px solid var(--color-surface-container-high);">
          <button class="btn btn-secondary" id="export-modal-cancel">Cancel</button>
          <button class="btn btn-primary" id="export-modal-confirm" style="background:#FFB703; color:#412d00; font-weight:700;">Export</button>
        </div>
      </div>
    </div>
  </div>`;

  // Bind filter events
  bindFilterEvents(el);
}

/* ── Filter Event Binding ────────────────────────────────────────────────── */

function bindFilterEvents(el) {
  // X / Z-Report trigger
  el.querySelector('#btn-tx-audit-modal')?.addEventListener('click', () => {
    openCashDrawerAuditModal({ mode: 'Z_REPORT' });
  });

  // Export CSV trigger — opens range modal
  el.querySelector('#btn-export-transactions')?.addEventListener('click', () => {
    // Default to currently active filter range
    const today = new Date().toISOString().split('T')[0];
    exportRange = { start: customStart || today, end: customEnd || today, startTime: '', endTime: '' };
    exportModalOpen = true;
    renderTransactions(el);
  });

  // Export modal — close
  el.querySelector('#export-modal-close')?.addEventListener('click', () => {
    exportModalOpen = false;
    renderTransactions(el);
  });
  el.querySelector('#export-modal-cancel')?.addEventListener('click', () => {
    exportModalOpen = false;
    renderTransactions(el);
  });

  // Export modal — preset buttons
  el.querySelectorAll('.export-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.preset;
      const now = new Date();
      const todayStr = now.toISOString().split('T')[0];
      const yesterday = new Date(now - 86400000).toISOString().split('T')[0];
      const weekStart = new Date(now - 7 * 86400000).toISOString().split('T')[0];

      switch (preset) {
        case 'today':     exportRange = { start: todayStr, end: todayStr, startTime: '', endTime: '' }; break;
        case 'yesterday': exportRange = { start: yesterday, end: yesterday, startTime: '', endTime: '' }; break;
        case 'week':      exportRange = { start: weekStart, end: todayStr, startTime: '', endTime: '' }; break;
        case 'all':       exportRange = { start: '', end: '', startTime: '', endTime: '' }; break;
      }
      renderTransactions(el);
    });
  });

  // Export modal — input tracking
  el.querySelector('#export-start-date')?.addEventListener('input', (e) => { exportRange.start = e.target.value; });
  el.querySelector('#export-end-date')?.addEventListener('input', (e) => { exportRange.end = e.target.value; });
  el.querySelector('#export-start-time')?.addEventListener('input', (e) => { exportRange.startTime = e.target.value; });
  el.querySelector('#export-end-time')?.addEventListener('input', (e) => { exportRange.endTime = e.target.value; });

  // Export modal — confirm export
  el.querySelector('#export-modal-confirm')?.addEventListener('click', async () => {
    try {
      const ws = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
      const headers = {
        'Authorization': 'Bearer ' + (getToken() || '')
      };
      if (ws) {
        headers['X-Workspace-ID'] = ws;
      }

      // Build query params for date range
      const params = new URLSearchParams();
      if (exportRange.start) params.set('start', exportRange.start);
      if (exportRange.end) params.set('end', exportRange.end);
      if (exportRange.startTime) params.set('startTime', exportRange.startTime);
      if (exportRange.endTime) params.set('endTime', exportRange.endTime);
      const queryString = params.toString();

      const res = await fetch(`/api/v1/transactions/export${queryString ? '?' + queryString : ''}`, { headers });
      if (!res.ok) throw new Error('Export failed with status ' + res.status);

      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.style.display = 'none';
      a.href = url;

      let filename = `transactions_export_${new Date().toISOString().split('T')[0]}.csv`;
      const contentDisposition = res.headers.get('Content-Disposition');
      if (contentDisposition) {
        const match = contentDisposition.match(/filename="?([^"]+)"?/);
        if (match && match[1]) filename = match[1];
      }

      a.download = filename;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      a.remove();

      exportModalOpen = false;
      renderTransactions(el);
      showToast('CSV exported successfully', 'success');
    } catch (err) {
      if (typeof showToast === 'function') showToast('Failed to export transactions', 'error');
      console.error('[Export]', err);
    }
  });

  // Preset date filter buttons
  el.querySelectorAll('.tx-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      activeFilter = btn.dataset.filter;
      const customRange = el.querySelector('#tx-custom-range');
      if (customRange) {
        customRange.style.display = activeFilter === 'custom' ? 'flex' : 'none';
      }
      renderTransactions(el);
    });
  });

  // Station / Category Filter Pills
  el.querySelectorAll('.category-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedCategory = btn.dataset.cat;
      renderTransactions(el);
    });
  });

  // Payment Method Filters
  el.querySelectorAll('.pay-method-pill').forEach(btn => {
    btn.addEventListener('click', (e) => {
      selectedPaymentMethod = e.currentTarget.dataset.method;
      renderTransactions(el);
    });
  });

  // Transaction Status Filters
  el.querySelectorAll('.tx-status-pill').forEach(btn => {
    btn.addEventListener('click', (e) => {
      selectedTransactionStatus = e.currentTarget.dataset.status;
      renderTransactions(el);
    });
  });

  // Custom date range apply
  el.querySelector('#tx-apply-range')?.addEventListener('click', () => {
    const startEl = el.querySelector('#tx-date-start');
    const endEl = el.querySelector('#tx-date-end');
    if (startEl && endEl) {
      customStart = startEl.value;
      customEnd = endEl.value;
      if (!customStart || !customEnd) {
        showToast('Select both start and end dates', 'error');
        return;
      }
      if (new Date(customEnd) < new Date(customStart)) {
        showToast('End date must be after start date', 'error');
        return;
      }
      activeFilter = 'custom';
      renderTransactions(el);
    }
  });

  // Print Queue Resume
  el.querySelectorAll('.tx-btn-resume').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      btn.disabled = true;
      btn.textContent = 'Retrying...';
      try {
        await printQueueStore.resumeJob(id);
        showToast('Print job successfully resumed', 'success');
      } catch (err) {
        showToast('Printer is still unreachable', 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Resume';
      }
    });
  });

  // Print Queue Dismiss
  el.querySelectorAll('.tx-btn-dismiss').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const id = btn.dataset.id;
      const ok = await showConfirm('Dismiss this failed print job? It will be removed from the queue permanently.', e.currentTarget, { danger: true, okLabel: 'Dismiss' });
      if (ok) {
        btn.disabled = true;
        try {
          await printQueueStore.deleteJob(id);
          showToast('Print job dismissed', 'info');
        } catch (err) {
          showToast('Failed to dismiss job', 'error');
          btn.disabled = false;
        }
      }
    });
  });

  
    // Refund Transaction
    el.querySelectorAll('.tx-refund-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const txId = btn.dataset.txId;
        if (typeof window.openRefundManagerModal === 'function') {
          window.openRefundManagerModal(txId);
        } else {
          showToast('Refund Manager not initialized', 'error');
        }
      });
    });

    // Expand/collapse transaction details

  el.querySelectorAll('.tx-expand-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const details = btn.closest('.tx-card')?.querySelector('.tx-details');
      if (details) {
        const isOpen = details.style.display !== 'none';
        details.style.display = isOpen ? 'none' : 'block';
        const icon = btn.querySelector('.material-symbols-outlined');
        if (icon) icon.style.transform = isOpen ? '' : 'rotate(180deg)';
      }
    });
  });

  // Print / Reprint receipt
  el.querySelectorAll('.tx-print-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const txId = btn.dataset.txId;
      const tx = transactionStore.getAll().find(t => t.id === txId);
      if (!tx) {
        showToast('Transaction not found', 'error');
        return;
      }
      const wasPrinted = tx.receiptPrinted;
      const printSent = await printReceipt({
        orderId: tx.orderId || tx.id,
        items: tx.items || [],
        subtotal: tx.subtotal || 0,
        tax: tx.tax || 0,
        total: tx.total || 0,
        paymentMethod: tx.paymentMethod || 'Cash',
        table: tx.table || 'N/A',
        orderType: tx.orderType || 'WALK_IN',
        workspaceId: tx.workspace_id || tx.workspaceId || null,
        discountAmount: tx.discountAmount || 0,
        discountType: tx.discountType || '',
        extraCharges: tx.extraCharges || [],
        extraChargesTotal: tx.extraChargesTotal || 0,
        calculatedTip: tx.calculatedTip || 0,
        amountPaid: tx.amountPaid || tx.total || 0,
        waiter: tx.waiter || 'Staff',
        payerLabel: tx.payerLabel || ''
      });
      if (printSent) {
        transactionStore.markReceiptPrinted(txId);
        if (!wasPrinted) {
          showToast('Receipt printed — flag cleared', 'success');
        } else {
          showToast('Receipt re-printed', 'success');
          // Trigger Audit Log
          fetch('/api/v1/audit/log', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + (safeGetStorage('rms_auth_token') || '')
            },
            body: JSON.stringify({
              action: 'RECEIPT_REPRINT',
              details: 'Reprinted receipt for order ' + (tx.orderId || tx.id),
              severity: 'HIGH',
              module: 'Orders [Transactions]',
              target_entity: 'Order ' + (tx.orderId || tx.id),
              actor: safeGetStorage('rms_user_name') || 'System'
            })
          }).catch(err => console.error('[AUDIT] Failed to log reprint:', err));
        }
      } else {
        showToast('Printer not configured — receipt not sent', 'info');
      }
    });
  });
}

/* ── Transaction Card ────────────────────────────────────────────────────── */

function renderTransactionCard(tx) {
  const timeStr = new Date(tx.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const dateStr = new Date(tx.timestamp).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  const isDeliveryTx = tx.orderType === 'DELIVERY' || String(tx.table || '').toLowerCase().startsWith('delivery:');
  const orderTypeLabel = isDeliveryTx ? (tx.table || 'Delivery') : (tx.orderType === 'WALK_IN' ? 'Walk-in' : `Table ${tx.table}`);
  const pmLower = String(tx.paymentMethod || '').toLowerCase();
  const payIcon = pmLower.includes('card') ? 'credit_card' : (pmLower.includes('mobile') || pmLower.includes('transfer') || pmLower.includes('whatsapp')) ? 'phone_iphone' : 'payments';

  const itemCount = tx.items ? tx.items.length : 0;

  // Station badges in order
  const stationsPresent = [...new Set((tx.items || []).map(i => resolveItemCategory(i.item || i)))];

  return `
  <div class="card tx-card" data-order-id="${tx.orderId || tx.id}" style="background:var(--color-surface); border-radius:16px; overflow:hidden; box-shadow:var(--shadow-card); border:1px solid var(--color-surface-container-high);">
    <!-- Card Header -->
    <div style="padding:16px 20px; display:flex; justify-content:space-between; align-items:flex-start; gap:16px;">
      <div style="display:flex; align-items:center; gap:12px;">
        <div style="width:42px; height:42px; border-radius:12px; background:rgba(74,207,142,0.16); border:1px solid rgba(74,207,142,0.35); display:flex; align-items:center; justify-content:center; flex-shrink:0;">
          <span class="material-symbols-outlined" style="color:#043A2B; font-size:22px;">check_circle</span>
        </div>
        <div>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <span class="text-headline-sm" style="color:var(--color-on-surface); font-weight:900; font-size:16px;">#${String(tx.orderId || tx.id || '').substring(0, 6).toUpperCase()}</span>
            
            <!-- PAID Status Pill -->
            <span class="chip" style="background:rgba(74,207,142,0.18); border:none !important; color:#043A2B; font-size:10px; font-weight:800; padding:3px 8px; border-radius:6px; letter-spacing:0.04em;">
              PAID
            </span>
            
            ${stationsPresent.map(st => {
              const ui = st.replace(/_/g, ' ').toUpperCase();
              const catColor = getCategoryColor(st);
              return `              <span class="chip" style="background:${catColor.bg}; border:1px solid ${catColor.border}; color:${catColor.text}; font-size:9px; font-weight:800; padding:2px 6px; border-radius:6px; letter-spacing:0.02em; text-transform:uppercase;">${ui}</span>`;
            }).join('')}

            ${!tx.receiptPrinted ? `
            <span class="chip tx-unprinted-badge" style="background:rgba(239,68,68,0.14); border:none !important; color:#7F1D1D; font-size:10px; font-weight:800; padding:2px 8px; border-radius:6px; display:inline-flex; align-items:center; gap:3px;">
              <span class="material-symbols-outlined" style="font-size:12px; color:#DC2626;">warning</span> Unprinted
            </span>
            ` : `
            <span class="chip" style="background:rgba(74,207,142,0.14); border:none !important; color:#043A2B; font-size:10px; font-weight:800; padding:2px 8px; border-radius:6px; display:inline-flex; align-items:center; gap:3px;">
              <span class="material-symbols-outlined" style="font-size:12px; color:#4ACF8E;">print</span> Printed
            </span>
            `}
          </div>
          <div class="text-label-md" style="color:var(--color-on-surface-variant); font-size:12px; font-weight:600; margin-top:3px;">
            ${dateStr} • ${timeStr} • <span style="color:var(--color-on-surface); font-weight:700;">${orderTypeLabel}</span> • Server: <span style="color:var(--color-on-surface); font-weight:700;">${(() => {
              const w = tx.waiter || 'Staff';
              if (w.startsWith('emp_')) {
                const emp = staffStore.getEmployeeById(w);
                return emp ? emp.name : w;
              }
              return w;
            })()}</span>
          </div>
        </div>
      </div>
      <div style="text-align:right;">
        <div class="text-headline-sm" style="color:var(--color-on-surface); font-weight:900; font-size:17px; font-family:var(--font-mono);">${formatCurrency(tx.amountPaid || tx.total || 0)}</div>
        <div class="text-label-md" style="color:var(--color-on-surface-variant); font-size:11px; font-weight:700; margin-top:3px; display:flex; align-items:center; justify-content:flex-end; gap:4px;">
          <span class="material-symbols-outlined" style="font-size:14px; color:var(--color-on-surface-variant);">${payIcon}</span> ${tx.paymentMethod || 'Cash'}
        </div>
      </div>
    </div>

    <!-- Action Buttons -->
    <div style="display:flex; border-top:1px solid var(--color-surface-container-high);">
      
        <button class="tx-refund-btn" data-tx-id="${tx.id}" style="flex:1; padding:10px 20px; background:rgba(239,68,68,0.05); border:none; border-right:1px solid var(--color-surface-container-high); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px; color:#DC2626; font-size:12px; font-weight:700; font-family:var(--font-primary); transition:background var(--duration-fast);">
          <span class="material-symbols-outlined" style="font-size:16px;">currency_exchange</span>
          Refund / Modify
        </button>
        <button class="tx-print-btn"  data-tx-id="${tx.id}" style="flex:1; padding:10px 20px; background:var(--color-surface-container-low); border:none; border-right:1px solid var(--color-surface-container-high); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px; color:var(--color-on-surface); font-size:12px; font-weight:700; font-family:var(--font-primary); transition:background var(--duration-fast);">
        <span class="material-symbols-outlined" style="font-size:16px; color:var(--color-on-surface-variant);">print</span>
        Print Receipt
      </button>
      <button class="tx-expand-btn" style="flex:1; padding:10px 20px; background:var(--color-surface-container-low); border:none; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px; color:var(--color-on-surface); font-size:12px; font-weight:700; font-family:var(--font-primary); transition:background var(--duration-fast);">
        <span class="material-symbols-outlined" style="font-size:16px; color:var(--color-on-surface-variant); transition:transform 0.2s;">expand_more</span>
        View ${itemCount} item${itemCount !== 1 ? 's' : ''}
      </button>
    </div>

    <!-- Collapsible Details -->
    <div class="tx-details" style="display:none; padding:16px 20px; background:var(--color-surface-container-lowest); border-top:1px solid var(--color-surface-container-high);">
      ${tx.items && tx.items.length > 0 ? tx.items.map(i => {
        const itemName = i.name || i.item?.name || i.itemName || i.item?.itemName || 'Unknown Item';
        const itemPrice = i.price || i.item?.sellingPrice || i.item?.price || 0;
        const itemQty = i.qty || 1;
        const cat = resolveItemCategory(i.item || i);
        const catColor = getCategoryColor(cat);
        const catLabel = cat.replace(/_/g, ' ').toUpperCase();
        const catBg = catColor.bg;
        const catBdr = catColor.border;
        const catColorVal = catColor.text;
        const isCatMatch = selectedCategory === 'ALL' || cat === selectedCategory;

        return `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-bottom:1px dashed var(--color-surface-container-high); opacity:${isCatMatch ? '1' : '0.5'};">
          <div style="display:flex; align-items:center; gap:10px;">
            <div style="width:28px; height:28px; border-radius:6px; background:var(--color-surface-container-high); display:flex; align-items:center; justify-content:center; font-size:11px; font-weight:800; color:var(--color-on-surface);">
              ${itemQty}×
            </div>
            <span class="text-body-sm" style="color:var(--color-on-surface); font-weight:${isCatMatch ? '700' : '500'};">${itemName}</span>              <span class="chip" style="background:${catBg}; border:1px solid ${catBdr}; color:${catColorVal}; font-size:9px; padding:1px 6px; font-weight:800; border-radius:6px; text-transform:uppercase;">${catLabel}</span>
          </div>
          <span class="text-body-sm" style="font-family:var(--font-mono); font-weight:800; color:var(--color-on-surface);">${formatCurrency(itemPrice * itemQty)}</span>
        </div>
        `;
      }).join('') : '<div style="text-align:center; padding:12px; color:var(--color-on-surface-variant); font-size:12px;">No item details available</div>'}

      <!-- Totals -->
      <div style="margin-top:12px; padding-top:12px; border-top:1px solid var(--color-surface-container-high);">
        ${tx.serverNotes ? `<div style="padding:10px; background:rgba(255, 183, 3, 0.15); border:1px solid rgba(255, 183, 3, 0.4); border-radius:8px; margin-bottom:12px; color:#78350F; font-size:13px; font-weight:600;"><span class="material-symbols-outlined" style="font-size:14px; vertical-align:middle; margin-right:4px;">notes</span><strong>Note:</strong> ${tx.serverNotes}</div>` : ''}

        <div style="display:flex; justify-content:space-between; margin-bottom:6px; font-size:12px; color:var(--color-on-surface-variant); font-weight:600;">
          <span>Subtotal</span><span style="font-family:var(--font-mono); color:var(--color-on-surface); font-weight:700;">${formatCurrency(tx.subtotal || 0)}</span>
        </div>
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:12px; color:var(--color-on-surface-variant); font-weight:600;">
          <span>VAT</span><span style="font-family:var(--font-mono); color:var(--color-on-surface); font-weight:700;">${formatCurrency(tx.tax || 0)}</span>
        </div>
        ${tx.discountAmount > 0 ? `
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:12px; color:#DC2626; font-weight:600;">
          <span>Discount (${tx.discountType === 'percent' ? '%' : 'Flat'})</span><span style="font-family:var(--font-mono); font-weight:700;">-${formatCurrency(tx.discountAmount)}</span>
        </div>
        ` : ''}
        ${resolveReceiptExtraCharges(tx).chargeRows.map(ch => `<div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:12px; color:var(--wa-accent, #00a884); font-weight:600;"><span>${ch.label}</span><span style="font-family:var(--font-mono); font-weight:700;">+${formatCurrency(ch.amount)}</span></div>`).join('')}
        ${tx.calculatedTip > 0 ? `
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:12px; color:var(--color-primary); font-weight:600;">
          <span>Tip</span><span style="font-family:var(--font-mono); font-weight:700;">+${formatCurrency(tx.calculatedTip)}</span>
        </div>
        ` : ''}
        <div style="display:flex; justify-content:space-between; padding-top:8px; border-top:1px solid var(--color-surface-container-high); font-size:15px; font-weight:800;">
          <span style="color:var(--color-on-surface);">Total Paid</span>
          <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-weight:900;">${formatCurrency(tx.amountPaid || tx.total || 0)}</span>
        </div>
      </div>
    </div>
  </div>
  `;
}
