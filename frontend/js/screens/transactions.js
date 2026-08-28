/**
 * screens/transactions.js — Completed Transactions Ledger
 * Full-page module with date range filtering, dynamic summary badges,
 * and real-time sync via transactionStore subscription.
 *
 * Filters: Today (default), Yesterday, This Week, All Time, Custom range.
 * Summary badges recalculate based on filtered view.
 */

import { transactionStore } from '../transactionStore.js';
import { showToast } from '../main.js';
import { printReceipt } from '../receiptPrinter.js';
import { formatCurrency } from '../formatCurrency.js';

let unsubscribe = null;

// Filter state
let activeFilter = 'today';
let customStart = '';
let customEnd = '';

export function mountTransactions(el) {
  if (unsubscribe) unsubscribe();
  unsubscribe = transactionStore.subscribe(() => renderTransactions(el));
  renderTransactions(el);
}

/* ── Filter Helpers ──────────────────────────────────────────────────────── */

function getFilteredTransactions() {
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
  const filtered = getFilteredTransactions();
  const stats = transactionStore.getStats(filtered);
  stats.unprinted = filtered.filter(tx => !tx.receiptPrinted).length;

  el.innerHTML = `
  <div class="staff-scroll" style="width:100%; padding:20px 28px; display:flex; flex-direction:column; gap:24px; overflow-y:auto; min-height:0;">

    <!-- Header -->
    <header style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px;">
      <div>
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined text-primary" style="font-size:32px;">receipt_long</span>
          <h1 class="text-headline-xl text-on-surface">Transactions</h1>
        </div>
        <p class="text-body-sm text-on-surface-variant mt-1">Completed orders ledger and payment history.</p>
      </div>
      <div style="display:flex; gap:12px; align-items:center;">
        ${stats.unprinted > 0 ? `
        <div class="chip" style="background:rgba(255,107,53,0.2); color:#FF6B35; font-size:11px;">
          <span class="material-symbols-outlined" style="font-size:14px;">warning</span>
          ${stats.unprinted} Unprinted
        </div>
        ` : ''}
        <div class="chip" style="background:var(--color-surface-container); color:var(--color-on-surface-variant); font-size:11px;">
          <span class="material-symbols-outlined" style="font-size:14px;">receipt</span>
          ${stats.count} Total
        </div>
        <div class="chip" style="background:rgba(75,220,161,0.15); color:var(--color-tertiary-container); font-size:11px;">
          <span class="material-symbols-outlined" style="font-size:14px;">payments</span>
          ${formatCurrency(stats.revenue)} Revenue
        </div>
        ${stats.count > 0 ? `
        <div class="chip" style="background:rgba(255,184,0,0.15); color:var(--color-primary-container); font-size:11px;">
          <span class="material-symbols-outlined" style="font-size:14px;">analytics</span>
          ${formatCurrency(stats.avgOrder)} Avg
        </div>
        ` : ''}
      </div>
    </header>

    <!-- Filter Bar -->
    <div class="card" style="background:var(--color-surface); border-radius:16px; padding:16px 20px; display:flex; align-items:center; gap:12px; flex-wrap:wrap; box-shadow:var(--shadow-card);">
      <div style="display:flex; align-items:center; gap:6px;">
        <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-on-surface-variant);">filter_list</span>
        <span class="text-label-md text-on-surface-variant" style="font-weight:600;">Filter:</span>
      </div>

      <!-- Preset Buttons -->
      <div style="display:flex; gap:4px; background:var(--color-surface-container-low); padding:3px; border-radius:var(--radius-xl); border:1px solid var(--color-surface-container-high);">
        <button class="tx-filter-btn ${activeFilter === 'today' ? 'tx-filter-btn--active' : ''}" data-filter="today">Today</button>
        <button class="tx-filter-btn ${activeFilter === 'yesterday' ? 'tx-filter-btn--active' : ''}" data-filter="yesterday">Yesterday</button>
        <button class="tx-filter-btn ${activeFilter === 'week' ? 'tx-filter-btn--active' : ''}" data-filter="week">This Week</button>
        <button class="tx-filter-btn ${activeFilter === 'all' ? 'tx-filter-btn--active' : ''}" data-filter="all">All Time</button>
        <button class="tx-filter-btn ${activeFilter === 'custom' ? 'tx-filter-btn--active' : ''}" data-filter="custom">Custom</button>
      </div>

      <!-- Custom Date Range (shown when Custom is active) -->
      <div id="tx-custom-range" style="display:${activeFilter === 'custom' ? 'flex' : 'none'}; align-items:center; gap:8px; margin-left:8px;">
        <input type="date" id="tx-date-start" class="input" value="${customStart}" style="width:150px; padding:6px 10px; font-size:12px;">
        <span style="color:var(--color-on-surface-variant); font-size:12px;">to</span>
        <input type="date" id="tx-date-end" class="input" value="${customEnd}" style="width:150px; padding:6px 10px; font-size:12px;">
        <button id="tx-apply-range" class="btn btn-primary btn-sm" style="font-size:11px; padding:4px 12px; background:#FFB703; color:#412d00; font-weight:700;">
          <span class="material-symbols-outlined" style="font-size:14px;">check</span> Apply
        </button>
      </div>

      <!-- Active Filter Label -->
      <div style="margin-left:auto;">
        <span class="chip" style="background:rgba(255,184,0,0.12); color:var(--color-primary-container); font-size:10px; padding:3px 10px;">
          <span class="material-symbols-outlined" style="font-size:12px;">schedule</span>
          ${getFilterLabel()}
        </span>
      </div>
    </div>

    <!-- Transactions List -->
    <div id="tx-list-container" style="display:flex; flex-direction:column; gap:12px;">
      ${filtered.length === 0 ? `
        <div class="card" style="background:var(--color-surface); border-radius:16px; padding:60px 0; text-align:center; box-shadow:var(--shadow-card);">
          <span class="material-symbols-outlined" style="font-size:56px; opacity:0.2; display:block; margin-bottom:16px;">receipt_long</span>
          <p class="text-body-md text-on-surface-variant">No transactions for this period.</p>
          <p class="text-label-md text-on-surface-variant" style="opacity:0.6; margin-top:4px;">Try selecting a different date range.</p>
        </div>
      ` : filtered.map(tx => renderTransactionCard(tx)).join('')}
    </div>
  </div>`;

  // Bind filter events
  bindFilterEvents(el);
}

/* ── Filter Event Binding ────────────────────────────────────────────────── */

function bindFilterEvents(el) {
  // Preset filter buttons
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
  });      // Print / Reprint receipt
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
        orderType: tx.orderType || 'WALK_IN'
      });
      if (printSent) {
        transactionStore.markReceiptPrinted(txId);
        if (!wasPrinted) {
          showToast('Receipt printed — flag cleared', 'success');
        } else {
          showToast('Receipt re-printed', 'success');
        }
      } else {
        showToast('Printer not configured — receipt not sent', 'info');
      }
    });
  });
}

/* ── Transaction Card ────────────────────────────────────────────────────── */

function renderTransactionCard(tx) {
  const timeStr = new Date(tx.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const dateStr = new Date(tx.timestamp).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  const orderTypeLabel = tx.orderType === 'WALK_IN' ? 'Walk-in' : `Table ${tx.table}`;
  const payIcon = tx.paymentMethod === 'Card' ? 'credit_card' : tx.paymentMethod === 'Mobile' ? 'phone_iphone' : 'payments';

  const itemCount = tx.items ? tx.items.length : 0;

  return `
  <div class="card tx-card" style="background:var(--color-surface); border-radius:16px; overflow:hidden; box-shadow:var(--shadow-card);">
    <!-- Card Header -->
    <div style="padding:16px 20px; display:flex; justify-content:space-between; align-items:flex-start;">
      <div style="display:flex; align-items:center; gap:12px;">
        <div style="width:40px; height:40px; border-radius:10px; background:rgba(75,220,161,0.15); display:flex; align-items:center; justify-content:center;">
          <span class="material-symbols-outlined" style="color:#4BDCA1; font-size:20px;">check_circle</span>
        </div>
        <div>
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="text-headline-sm" style="color:var(--color-on-surface);">#${tx.orderId ? tx.orderId.split('_').pop() : tx.id.split('_').pop()}</span>
            <span class="chip" style="background:rgba(75,220,161,0.2); color:#4BDCA1; font-size:10px; padding:2px 8px;">PAID</span>
            ${!tx.receiptPrinted ? `
            <span class="chip tx-unprinted-badge" style="background:rgba(255,107,53,0.2); color:#FF6B35; font-size:10px; padding:2px 8px; display:flex; align-items:center; gap:3px;">
              <span class="material-symbols-outlined" style="font-size:12px;">warning</span> Unprinted
            </span>
            ` : `
            <span class="chip" style="background:rgba(75,220,161,0.15); color:#4BDCA1; font-size:10px; padding:2px 8px; display:flex; align-items:center; gap:3px;">
              <span class="material-symbols-outlined" style="font-size:12px;">print</span> Printed
            </span>
            `}
          </div>
          <div class="text-label-md text-on-surface-variant" style="margin-top:2px;">
            ${dateStr} • ${timeStr} • ${orderTypeLabel}
          </div>
        </div>
      </div>
      <div style="text-align:right;">
        <div class="text-headline-sm" style="color:var(--color-primary-container);">${formatCurrency(tx.total || 0)}</div>
        <div class="text-label-md text-on-surface-variant" style="margin-top:2px; display:flex; align-items:center; justify-content:flex-end; gap:4px;">
          <span class="material-symbols-outlined" style="font-size:12px;">${payIcon}</span> ${tx.paymentMethod || 'Cash'}
        </div>
      </div>
    </div>

    <!-- Action Buttons -->
    <div style="display:flex; border-top:1px solid var(--color-surface-container-high);">
      <button class="tx-print-btn" data-tx-id="${tx.id}" style="flex:1; padding:8px 20px; background:rgba(0,0,0,0.15); border:none; border-right:1px solid var(--color-surface-container-high); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px; color:var(--color-on-surface-variant); font-size:12px; font-family:var(--font-primary); transition:background 0.15s;" onmouseover="this.style.background='rgba(255,255,255,0.03)'" onmouseout="this.style.background='rgba(0,0,0,0.15)'">
        <span class="material-symbols-outlined" style="font-size:16px;">print</span>
        Print Receipt
      </button>
      <button class="tx-expand-btn" style="flex:1; padding:8px 20px; background:rgba(0,0,0,0.15); border:none; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px; color:var(--color-on-surface-variant); font-size:12px; font-family:var(--font-primary); transition:background 0.15s;" onmouseover="this.style.background='rgba(255,255,255,0.03)'" onmouseout="this.style.background='rgba(0,0,0,0.15)'">
        <span class="material-symbols-outlined" style="font-size:16px; transition:transform 0.2s;">expand_more</span>
        View ${itemCount} item${itemCount !== 1 ? 's' : ''}
      </button>
    </div>

    <!-- Collapsible Details -->
    <div class="tx-details" style="display:none; padding:16px 20px; background:rgba(0,0,0,0.1); border-top:1px solid var(--color-surface-container-high);">
      ${tx.items && tx.items.length > 0 ? tx.items.map(i => {
        const itemName = i.name || i.item?.name || i.itemName || i.item?.itemName || 'Unknown Item';
        const itemPrice = i.price || i.item?.sellingPrice || i.item?.price || 0;
        const itemQty = i.qty || 1;

        return `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-bottom:1px dashed var(--color-surface-container-high);">
          <div style="display:flex; align-items:center; gap:10px;">
            <div style="width:28px; height:28px; border-radius:6px; background:var(--color-surface-container-high); display:flex; align-items:center; justify-content:center; font-size:11px; font-weight:600; color:var(--color-on-surface-variant);">
              ${itemQty}×
            </div>
            <span class="text-body-sm" style="color:var(--color-on-surface);">${itemName}</span>
          </div>
          <span class="text-body-sm" style="font-family:var(--font-mono); color:var(--color-on-surface-variant);">${formatCurrency(itemPrice * itemQty)}</span>
        </div>
        `;
      }).join('') : '<div style="text-align:center; padding:12px; color:var(--color-on-surface-variant); font-size:12px;">No item details available</div>'}

      <!-- Totals -->
      <div style="margin-top:12px; padding-top:12px; border-top:1px solid var(--color-surface-container-high);">
        <div style="display:flex; justify-content:space-between; margin-bottom:6px; font-size:12px; color:var(--color-on-surface-variant);">
          <span>Subtotal</span><span style="font-family:var(--font-mono);">${formatCurrency(tx.subtotal || 0)}</span>
        </div>
        <div style="display:flex; justify-content:space-between; margin-bottom:8px; font-size:12px; color:var(--color-on-surface-variant);">
          <span>VAT</span><span style="font-family:var(--font-mono);">${formatCurrency(tx.tax || 0)}</span>
        </div>
        <div style="display:flex; justify-content:space-between; padding-top:8px; border-top:1px solid var(--color-surface-container-high); font-size:14px; font-weight:700;">
          <span style="color:var(--color-on-surface);">Total</span>
          <span style="color:var(--color-primary-container); font-family:var(--font-mono);">${formatCurrency(tx.total || 0)}</span>
        </div>
      </div>
    </div>
  </div>
  `;
}
