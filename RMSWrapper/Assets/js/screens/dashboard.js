/**
 * screens/dashboard.js — Superadmin / Managerial Analytics Dashboard
 * Sub-tabs: Operational Overview | Reports & AI Insights
 *
 * Tab 1 — Operational Overview:
 *   KPIs, Revenue vs Expenses chart, Sales by Category (Doughnut),
 *   Hourly Peak Traffic (Bar), Top Sellers, Staff Leaderboard,
 *   Live Shift drawer with clock-out, date range filters.
 *
 * Tab 2 — Reports & AI Insights:
 *   Inventory Telemetry, Labor Efficiency, Menu Profitability Matrix,
 *   Executive Action Plan — all generated from live store data.
 */

import { inventoryStore } from '../inventoryStore.js';
import { dashboardStore } from '../dashboardStore.js';
import { transactionStore } from '../transactionStore.js';
import { staffStore } from '../staffStore.js';
import { settingsStore } from '../settingsStore.js';
import { showToast } from '../main.js';
import { showConfirm } from '../utils/confirm.js';
import { requestManagerApproval } from '../components/managerApproval.js';
import { formatCurrency, formatCompactCurrency } from '../formatCurrency.js';
import { getInitials, getCategoryColor } from '../utils/helpers.js';
import { CATEGORIES, resolveItemCategory, filterTransactionsByCategory, calculateCategoryMetrics } from '../utils/categoryHelper.js';
import { api } from '../api.js';
import { getWorkspaceId, getToken } from '../auth.js';
import { safeGetStorage } from '../utils/storage.js';

const WORKSPACE_LABELS = {
  RESTAURANT: 'Restaurant',
  BAR_GRILL: 'Bar & Grill',
  EXCLUSIVE: 'Exclusive',
};
import { openCashDrawerAuditModal } from '../components/cashDrawerAuditModal.js';
import { calculateRevenueExpenseMetrics, generateRevenueExpenseChartSVG } from '../utils/dashboardMetrics.js';
import { getRoleTokens } from '../utils/themeTokens.js';

let unsubscribeDash = null;
let unsubscribeInv = null;
let unsubscribeTx = null;
let unsubscribeStaff = null;
let unsubscribeSettings = null;

// Local state
let activeDashTab = sessionStorage.getItem('rms_activeDashTab') || 'overview';
let dashDateFilter = 'today';
let dashCategory = 'ALL';
let dashCustomStart = '';
let dashCustomEnd = '';
let shiftDrawerOpen = false;


function patchDOM(oldNode, newNode) {
  function diff(oldEl, newEl) {
    if (oldEl.isEqualNode(newEl)) return;

    // Properly handle text node comparisons
    if (oldEl.nodeType === 3 && newEl.nodeType === 3) {
      if (oldEl.nodeValue !== newEl.nodeValue) {
        oldEl.nodeValue = newEl.nodeValue;
      }
      return;
    }

    if (oldEl.childNodes.length === 1 && oldEl.childNodes[0].nodeType === 3 &&
      newEl.childNodes.length === 1 && newEl.childNodes[0].nodeType === 3) {
      if (oldEl.textContent !== newEl.textContent) oldEl.textContent = newEl.textContent;
      syncAttributes(oldEl, newEl);
      return;
    }
    if (oldEl.nodeName !== newEl.nodeName) {
      oldEl.replaceWith(newEl.cloneNode(true));
      return;
    }
    syncAttributes(oldEl, newEl);
    const oldChildren = Array.from(oldEl.childNodes);
    const newChildren = Array.from(newEl.childNodes);
    const max = Math.max(oldChildren.length, newChildren.length);
    for (let i = 0; i < max; i++) {
      if (!oldChildren[i]) oldEl.appendChild(newChildren[i].cloneNode(true));
      else if (!newChildren[i]) oldEl.removeChild(oldChildren[i]);
      else diff(oldChildren[i], newChildren[i]);
    }
  }
  function syncAttributes(oldEl, newEl) {
    // Only elements have attributes
    if (oldEl.nodeType !== 1 || newEl.nodeType !== 1) return;
    const oldAttrs = oldEl.attributes;
    const newAttrs = newEl.attributes;
    for (let i = oldAttrs.length - 1; i >= 0; i--) {
      if (!newEl.hasAttribute(oldAttrs[i].name)) oldEl.removeAttribute(oldAttrs[i].name);
    }
    for (let i = 0; i < newAttrs.length; i++) {
      const name = newAttrs[i].name;
      const val = newAttrs[i].value;
      if (oldEl.getAttribute(name) !== val) {
        if (name === 'value' && oldEl === document.activeElement) continue;
        oldEl.setAttribute(name, val);
      }
    }
  }
  const oldChildren = Array.from(oldNode.children);
  const newChildren = Array.from(newNode.children);
  const max = Math.max(oldChildren.length, newChildren.length);
  for (let i = 0; i < max; i++) {
    if (!oldChildren[i]) oldNode.appendChild(newChildren[i].cloneNode(true));
    else if (!newChildren[i]) oldNode.removeChild(oldChildren[i]);
    else diff(oldChildren[i], newChildren[i]);
  }
}

export function mountDashboard(el, routeInfo) {
  // Restore / sync active tab from URL query (?tab=zreports) or sessionStorage
  const validDashTabs = ['overview', 'reports', 'zreports', 'audit'];
  let requestedTab = null;

  const hash = window.location.hash || '';
  if (hash.includes('?')) {
    const params = new URLSearchParams(hash.split('?')[1]);
    requestedTab = params.get('tab');
  } else if (routeInfo && routeInfo.fullHash && routeInfo.fullHash.includes('?')) {
    const params = new URLSearchParams(routeInfo.fullHash.split('?')[1]);
    requestedTab = params.get('tab');
  }

  if (requestedTab && validDashTabs.includes(requestedTab.toLowerCase())) {
    activeDashTab = requestedTab.toLowerCase();
    sessionStorage.setItem('rms_activeDashTab', activeDashTab);
  } else {
    const saved = sessionStorage.getItem('rms_activeDashTab');
    if (saved && validDashTabs.includes(saved)) {
      activeDashTab = saved;
    }
  }

  try {
    localStorage.setItem('rms_current_route', `dashboard?tab=${activeDashTab}`);
    if (!window.location.hash.includes(`tab=${activeDashTab}`)) {
      window.history.replaceState(null, '', `#/dashboard?tab=${activeDashTab}`);
    }
  } catch (_) {}

  if (window.__appStatus === 'LOADING') {
    el.innerHTML = `
      <div style="padding:28px; height:100%; display:flex; flex-direction:column; gap:24px;">
        <div style="height:48px; width:300px;"><div class="skeleton-box"></div></div>
        <div style="display:grid; grid-template-columns:repeat(4,1fr); gap:20px; height:120px;">
          <div><div class="skeleton-box"></div></div>
          <div><div class="skeleton-box"></div></div>
          <div><div class="skeleton-box"></div></div>
          <div><div class="skeleton-box"></div></div>
        </div>
        <div style="flex:1; display:flex; gap:24px;">
          <div style="flex:2;"><div class="skeleton-box"></div></div>
          <div style="flex:1;"><div class="skeleton-box"></div></div>
        </div>
      </div>
    `;
    const handler = () => { window.removeEventListener('rms:app-hydrated', handler); mountDashboard(el); };
    window.addEventListener('rms:app-hydrated', handler);
    return;
  }
  if (window.__appStatus === 'ERROR') {
    el.innerHTML = `
      <div style="padding:24px; text-align:center; display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%;">
        <span class="material-symbols-outlined text-error" style="font-size:48px; margin-bottom:16px;">error</span>
        <h2 class="text-headline-md text-error">Failed to load Dashboard</h2>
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

  if (unsubscribeDash) unsubscribeDash();
  if (unsubscribeInv) unsubscribeInv();
  if (unsubscribeTx) unsubscribeTx();
  if (unsubscribeStaff) unsubscribeStaff();
  if (unsubscribeSettings) unsubscribeSettings();

  let dashRenderQueued = false;
  const scheduleDashRender = () => {
    if (dashRenderQueued) return;
    dashRenderQueued = true;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 0);
    raf(() => {
      dashRenderQueued = false;
      const dashEl = document.getElementById('screen-dashboard');
      if (dashEl && (dashEl.classList.contains('screen--active') || dashEl.classList.contains('active'))) {
        renderDashboard(dashEl);
      }
    });
  };

  unsubscribeDash = dashboardStore.subscribe(scheduleDashRender);
  unsubscribeInv = inventoryStore.subscribe(scheduleDashRender);
  unsubscribeTx = transactionStore.subscribe(scheduleDashRender);
  unsubscribeStaff = staffStore.subscribe(scheduleDashRender);
  // Re-render dashboard when currency symbol changes (e.g. after syncFromBackend)
  unsubscribeSettings = settingsStore.subscribe(scheduleDashRender);

  // Proactively ensure inventory and transaction data are loaded
  if (typeof inventoryStore.syncWithBackend === 'function' && !inventoryStore.isLoaded()) {
    inventoryStore.syncWithBackend().catch(err => console.warn('[Dashboard] inv sync warning:', err));
  }
  if (typeof transactionStore.fetchTransactions === 'function' && (!transactionStore.getAll() || transactionStore.getAll().length === 0)) {
    transactionStore.fetchTransactions().catch(err => console.warn('[Dashboard] tx sync warning:', err));
  }

  // Ensure global listener is bound only once
  if (!window.dashboardWorkspaceListenerBound) {
    window.addEventListener('rms:workspace-changed', () => {
      console.log('[Dashboard] Workspace changed, refreshing all stores...');
      dashCategory = 'ALL';

      // Refresh stores for the new workspace without destructively wiping local data before server responds
      if (typeof dashboardStore.syncWithBackend === 'function') dashboardStore.syncWithBackend();
      if (typeof inventoryStore.syncWithBackend === 'function') inventoryStore.syncWithBackend(false);
      if (typeof transactionStore.syncWithBackend === 'function') transactionStore.syncWithBackend();
      if (typeof staffStore.syncWithBackend === 'function') staffStore.syncWithBackend();

      const dashEl = document.getElementById('screen-dashboard');
      if (dashEl) renderDashboard(dashEl);
    });
    window.dashboardWorkspaceListenerBound = true;
  }

  if (!el.dataset.eventsBound) {
    el.addEventListener('click', (e) => {
      const tabBtn = e.target.closest('.dash-tab-btn');
      if (tabBtn) {
        activeDashTab = tabBtn.dataset.dashTab;
        sessionStorage.setItem('rms_activeDashTab', activeDashTab);
        try {
          localStorage.setItem('rms_current_route', `dashboard?tab=${activeDashTab}`);
          window.history.replaceState(null, '', `#/dashboard?tab=${activeDashTab}`);
        } catch (_) {}
        renderDashboard(el);
        if (window.innerWidth <= 960) {
          const updatedBtn = el.querySelector(`.dash-tab-btn[data-dash-tab="${activeDashTab}"]`);
          if (updatedBtn && typeof updatedBtn.scrollIntoView === 'function') {
            try { updatedBtn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); } catch (_) {}
          }
        }
        return;
      }
      const dateBtn = e.target.closest('[data-dash-date]');
      if (dateBtn) {
        dashDateFilter = dateBtn.dataset.dashDate;
        renderDashboard(el);
        return;
      }
      const catBtn = e.target.closest('[data-dash-cat]');
      if (catBtn) {
        dashCategory = catBtn.dataset.dashCat;
        renderDashboard(el);
        return;
      }
      const applyBtn = e.target.closest('#dash-apply-range');
      if (e.target.closest('.out-of-stock-trigger')) {
        sessionStorage.setItem('inv_out_of_stock_filter', 'true');
        window.location.hash = '#/inventory';
        return;
      }
      if (applyBtn) {
        const startEl = el.querySelector('#dash-date-start');
        const endEl = el.querySelector('#dash-date-end');
        if (startEl && endEl) {
          dashCustomStart = startEl.value;
          dashCustomEnd = endEl.value;
          if (!dashCustomStart || !dashCustomEnd) { showToast('Select both dates', 'error'); return; }
          if (new Date(dashCustomEnd) < new Date(dashCustomStart)) { showToast('End must be after start', 'error'); return; }
          dashDateFilter = 'custom';
          renderDashboard(el);
        }
        return;
      }
      if (e.target.closest('#dash-shift-drawer-btn')) {
        shiftDrawerOpen = true;
        renderDashboard(el);
        return;
      }
      if (e.target.id === 'shift-drawer-overlay' || e.target.closest('#shift-drawer-close')) {
        shiftDrawerOpen = false;
        renderDashboard(el);
        return;
      }
      const clockBtn = e.target.closest('.shift-clockout-btn');
      if (clockBtn) {
        e.stopPropagation();
        const empId = clockBtn.dataset.empId;
        const emp = staffStore.getEmployeeById(empId);
        if (emp) {
          staffStore.updateEmployee(empId, { status: 'inactive' });
          showToast(`${emp.name} clocked out`, 'success');
          renderDashboard(el);
        }
        return;
      }
      if (e.target.closest('#dash-audit-z-report-btn')) {
        shiftDrawerOpen = false;
        openCashDrawerAuditModal({ mode: 'Z_REPORT' });
        renderDashboard(el);
        return;
      }
      if (e.target.closest('#refresh-audit-logs')) {
        renderDashboard(el);
        return;
      }
    });

    el.dataset.eventsBound = 'true';
  }

  if (!el.hasChildNodes()) {
    el.innerHTML = '';
  }
  renderDashboard(el);
}

/* ── Helpers ─────────────────────────────────────────────────────────────── */

function getFilteredTransactions() {
  switch (dashDateFilter) {
    case 'today': return transactionStore.getToday();
    case 'yesterday': return transactionStore.getYesterday();
    case 'week': return transactionStore.getThisWeek();
    case 'month': return getThisMonth();
    case 'custom': {
      if (!dashCustomStart || !dashCustomEnd) return transactionStore.getAll();
      return transactionStore.getByDateRange(dashCustomStart, dashCustomEnd);
    }
    default: return transactionStore.getAll();
  }
}

function getThisMonth() {
  if (typeof transactionStore.getThisMonth === 'function') {
    return transactionStore.getThisMonth();
  }
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth(), 1);
  first.setHours(0, 0, 0, 0);
  const last = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  last.setHours(23, 59, 59, 999);
  return transactionStore.getByDateRange(first, last);
}

function getFilterLabel() {
  const labels = { today: 'Today', yesterday: 'Yesterday', week: 'This Week', month: 'This Month', all: 'All Time' };
  if (dashDateFilter === 'custom') return dashCustomStart && dashCustomEnd ? `${dashCustomStart} — ${dashCustomEnd}` : 'Custom';
  return labels[dashDateFilter] || 'All';
}

function calcShiftElapsed(startTime) {
  if (!startTime || typeof startTime !== 'string') return '0h 0m';
  const now = new Date();
  const parts = startTime.split(':').map(Number);
  const h = parts[0] || 0;
  const m = parts[1] || 0;
  const start = new Date(now);
  start.setHours(h, m, 0, 0);
  const diff = Math.max(0, now - start);
  const hrs = Math.floor(diff / 3600000);
  const mins = Math.floor((diff % 3600000) / 60000);
  return `${hrs}h ${mins}m`;
}

/* ── Main Render ─────────────────────────────────────────────────────────── */

function renderDashboard(el) {
  const temp = document.createElement('div');
  const dashData = dashboardStore.getState();
  const invMetrics = inventoryStore.getMetrics();
  const filteredTx = getFilteredTransactions();
  const filterStats = transactionStore.getStats(filteredTx);
  const aov = filterStats.count > 0 ? filterStats.revenue / filterStats.count : 0;

  const isAlreadyRendered = !!el.querySelector('.staff-scroll');
  if (!inventoryStore.isLoaded() && !isAlreadyRendered) {
    temp.innerHTML = `
      <div style="width:100%; height:100%; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:16px; color:var(--color-on-surface-variant);">
        <span class="material-symbols-outlined" style="font-size:32px; animation:spin 1s linear infinite;">sync</span>
        <div class="text-body-sm">Aggregating live data...</div>
      </div>
    `;
    patchDOM(el, temp);
    return;
  }

  temp.innerHTML = `
  <div class="staff-scroll dash-shell" style="width:100%; padding:20px 28px; display:flex; flex-direction:column; gap:24px; overflow-y:auto; min-height:0;">

    <!-- Header -->
    <header class="dash-header" style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px; flex-shrink:0;">
      <div>
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined text-primary" style="font-size:32px;">dashboard</span>
          <h1 class="text-headline-xl text-on-surface">Dashboard</h1>
          ${(() => {
      const scopeWs = getWorkspaceId ? getWorkspaceId() : '';
      if (!scopeWs) return '';
      const wsConfig = {
        RESTAURANT: { label: 'Restaurant View', icon: 'restaurant', bg: 'rgba(75,220,161,0.14)', color: '#4BDCA1', border: 'rgba(75,220,161,0.35)' },
        BAR_GRILL: { label: 'Bar & Grill View', icon: 'local_bar', bg: 'rgba(255,184,3,0.14)', color: '#FFB703', border: 'rgba(255,184,3,0.35)' },
      };
      const cfg = wsConfig[scopeWs];
      if (!cfg) return '';
      return `<span class="ws-scope-pill ${scopeWs === 'RESTAURANT' ? 'ws-scope-pill--restaurant' : 'ws-scope-pill--bar'}" style="display:inline-flex; align-items:center; gap:5px; padding:4px 10px; border-radius:99px; font-size:11px; font-weight:700; letter-spacing:0.04em; text-transform:uppercase; background:${cfg.bg}; color:${cfg.color}; border:1px solid ${cfg.border};">
              <span class="material-symbols-outlined" style="font-size:13px;">${cfg.icon}</span>
              ${cfg.label}
            </span>`;
    })()}
        </div>
        <p class="text-body-sm text-on-surface-variant mt-1">Sales performance, analytics, and shift audits.</p>
      </div>
      <div style="display:flex; align-items:center; gap:12px;">
        ${invMetrics.lowStockCount > 0 ? `
          <a data-href="#/inventory" id="dash-low-stock-chip" class="chip" style="background:rgba(255,184,0,0.15); color:#FFB703; border:1px solid rgba(255,184,0,0.4); text-decoration:none; padding:6px 12px; font-size:12px; cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:16px;">warning</span> ${invMetrics.lowStockCount} Low Stock
          </a>
          <style>#dash-low-stock-chip::before { display:none; }</style>
        ` : ''}
        <button id="dash-shift-drawer-btn" class="btn btn-secondary" style="font-size:12px; gap:6px;">
          <span class="material-symbols-outlined" style="font-size:16px;">groups</span>
          Live Shift
        </button>
      </div>
    </header>

    <!-- Sub-Tab Navigation -->
    <div class="card dash-subtab-bar scrollbar-hide" style="background:var(--color-surface); padding:4px; border-radius:var(--radius-xl); display:flex; flex-wrap:nowrap; gap:4px; align-self:flex-start; flex:0 0 auto; flex-shrink:0; max-width:100%; overflow-x:auto;">
      <button class="dash-tab-btn ${activeDashTab === 'overview' ? 'dash-tab-btn--active' : ''}" data-dash-tab="overview">
        <span class="material-symbols-outlined" style="font-size:18px;">monitoring</span> Operational Overview
      </button>
      <button class="dash-tab-btn ${activeDashTab === 'reports' ? 'dash-tab-btn--active' : ''}" data-dash-tab="reports">
        <span class="material-symbols-outlined" style="font-size:18px;">analytics</span> Reports & AI Insights
      </button>
            <button class="dash-tab-btn ${activeDashTab === 'zreports' ? 'dash-tab-btn--active' : ''}" data-dash-tab="zreports">
        <span class="material-symbols-outlined" style="font-size:18px;">receipt_long</span> Shift Audits (Z-Reports)
      </button>
      <button class="dash-tab-btn ${activeDashTab === 'audit' ? 'dash-tab-btn--active' : ''}" data-dash-tab="audit">
        <span class="material-symbols-outlined" style="font-size:18px;">admin_panel_settings</span> Audit Logs
      </button>
    </div>

    <!-- Tab Content -->
    <div id="dash-tab-content"></div>
  </div>

  <!-- Live Shift Drawer Overlay -->
  <div id="shift-drawer-overlay" style="display:${shiftDrawerOpen ? 'flex' : 'none'}; position:fixed; inset:0; background:rgba(0,0,0,0.5); z-index:100; justify-content:flex-end;">
    <div id="shift-drawer" style="width:380px; max-width:90vw; background:var(--color-surface-container); border-left:1px solid var(--color-surface-container-high); height:100%; overflow-y:auto; padding:24px; animation:slideInRight 0.25s ease-out;">
      ${renderShiftDrawer()}
    </div>
  </div>`;

  // Render active tab content (sync tabs only - audit is async, handled after patchDOM)
  const tabContent = temp.querySelector('#dash-tab-content');
  if (tabContent) {
    try {
      if (activeDashTab === 'overview') {
        renderOverviewTab(tabContent, dashData, filterStats, invMetrics, filteredTx);
      } else if (activeDashTab === 'zreports') {
        // Z-Reports tab MUST run after patchDOM because it is async
      } else if (activeDashTab === 'audit') {
        // Audit tab placeholder — will be populated after patchDOM on the live node
      } else {
        renderReportsTab(tabContent, dashData, filterStats, invMetrics, filteredTx);
      }
    } catch (err) {
      console.error('[Dashboard] Tab render error:', err);
      tabContent.innerHTML = '<div style="color:#FF6B35;padding:24px;font-size:13px;">Dashboard render error: ' + err.message + '</div>';
    }
  }

  patchDOM(el, temp);

  // Async tabs MUST run after patchDOM so they write into the live DOM,
  // not the virtual temp node that gets discarded.
  if (activeDashTab === 'audit') {
    const liveTabContent = el.querySelector('#dash-tab-content');
    if (liveTabContent) {
      renderAuditLogsTab(liveTabContent).catch(err => console.error('[Dashboard] Audit tab error:', err));
    }
  } else if (activeDashTab === 'zreports') {
    const liveTabContent = el.querySelector('#dash-tab-content');
    if (liveTabContent) {
      renderZReportsTab(liveTabContent).catch(err => console.error('[Dashboard] Z-Reports tab error:', err));
    }
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 1 — OPERATIONAL OVERVIEW
   ════════════════════════════════════════════════════════════════════════════ */

function renderOverviewTab(container, dashData, filterStats, invMetrics, filteredTx) {
  // Defensive defaults
  dashData = dashData || {};
  invMetrics = invMetrics || { lowStockCount: 0, outOfStockCount: 0 };
  filteredTx = filteredTx || [];
  dashData.topSellers = dashData.topSellers || [];

  // Calculate category-specific metrics and filtered transactions
  const catMetrics = calculateCategoryMetrics(filteredTx, dashCategory);
  const activeTxList = catMetrics.filteredTxs;
  const aov = catMetrics.avgOrder;

  // Category sales from filtered transactions
  const activeWs = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
  const categorySales = {};

  if (activeWs === 'RESTAURANT') {
    categorySales['FOOD'] = { qty: 0, revenue: 0 };
    categorySales['DRINKS'] = { qty: 0, revenue: 0 };
    categorySales['EXCLUSIVE'] = { qty: 0, revenue: 0 };
  } else if (activeWs === 'BAR_GRILL') {
    categorySales['BAR'] = { qty: 0, revenue: 0 };
    categorySales['GRILL'] = { qty: 0, revenue: 0 };
    categorySales['EXCLUSIVE'] = { qty: 0, revenue: 0 };
  } else {
    categorySales['FOOD'] = { qty: 0, revenue: 0 };
    categorySales['DRINKS'] = { qty: 0, revenue: 0 };
    categorySales['BAR'] = { qty: 0, revenue: 0 };
    categorySales['GRILL'] = { qty: 0, revenue: 0 };
    categorySales['EXCLUSIVE'] = { qty: 0, revenue: 0 };
  }

  filteredTx.forEach(tx => {
    (tx.items || []).forEach(i => {
      const itemObj = i.item || i;
      let cat = resolveItemCategory(itemObj);

      // Strict Ingredient Exclusion
      if (cat === 'RAW_INGREDIENTS') return;

      // Restrict pie chart categories based on workspace
      if (activeWs === 'RESTAURANT' && (cat === 'BAR' || cat === 'GRILL')) cat = 'FOOD'; // Map errant items to main bucket
      if (activeWs === 'BAR_GRILL' && (cat === 'FOOD' || cat === 'DRINKS')) cat = 'BAR'; // Map errant items to main bucket

      if (dashCategory === 'ALL' || cat === dashCategory) {
        const price = i.price || itemObj.sellingPrice || itemObj.price || 0;
        const qty = i.qty || 1;
        if (!categorySales[cat]) categorySales[cat] = { qty: 0, revenue: 0 };
        categorySales[cat].qty += qty;
        categorySales[cat].revenue += price * qty;
      }
    });
  });

  // Hourly traffic from filtered transactions matching selected category
  const hourlyTraffic = Array(24).fill(0);
  activeTxList.forEach(tx => {
    const h = new Date(tx.timestamp).getHours();
    const itemsInCat = (tx.items || []).filter(i => dashCategory === 'ALL' || resolveItemCategory(i.item || i) === dashCategory);
    hourlyTraffic[h] += itemsInCat.reduce((s, i) => s + (i.qty || 1), 0);
  });
  const maxHourly = Math.max(...hourlyTraffic, 1);

  // Filter low stock count by category
  const lowStockCount = dashCategory === 'ALL'
    ? invMetrics.lowStockCount
    : (inventoryStore.getAll() || []).filter(item => resolveItemCategory(item) === dashCategory && Number(item.quantity || 0) <= Number(item.minThreshold || 0)).length;

  // Filter out-of-stock count by category (mirrors low stock; zero/negative stock)
  // Filter out of stock count: use the backend-provided value which is already scoped,
  // or fallback to client-side filtering if unavailable.
  const outOfStockCount = dashData.outOfStock !== undefined
    ? dashData.outOfStock
    : (dashCategory === 'ALL'
      ? invMetrics.outOfStockCount
      : (inventoryStore.getAll() || []).filter(item => resolveItemCategory(item) === dashCategory && Number(item.quantity || 0) <= 0).length);

  // Top selling items dynamically aggregated from live transactions matching selected category & date filter.
  // IMPORTANT: always use the date-filtered list (filteredTx), never fall back to getAll() —
  // that would bypass both the date and workspace scope filters.
  const transactionsForSellers = dashCategory === 'ALL'
    ? filteredTx
    : filterTransactionsByCategory(filteredTx, dashCategory);
  const itemMap = {};
  transactionsForSellers.forEach(tx => {
    (tx.items || []).forEach(i => {
      const itemObj = i.item || i;
      if (dashCategory === 'ALL' || resolveItemCategory(itemObj) === dashCategory) {
        const id = itemObj.id || itemObj.name || itemObj.itemId;
        const name = itemObj.name || itemObj.itemName || 'Item';
        const price = Number(i.price || itemObj.sellingPrice || itemObj.price || 0);
        const qty = Number(i.qty || i.quantity || 1);
        if (!itemMap[id]) {
          const invItem = inventoryStore.getById ? inventoryStore.getById(id) : null;
          itemMap[id] = {
            id,
            name,
            qty: 0,
            revenue: 0,
            img: (invItem && invItem.image) || itemObj.image || itemObj.img || ''
          };
        }
        itemMap[id].qty += qty;
        itemMap[id].revenue += price * qty;
      }
    });
  });
  const topSellers = Object.values(itemMap).sort((a, b) => b.qty - a.qty);

  // Revenue vs Expenses chart — bound to the active date filter and category.
  // Uses filteredTx (date-scoped) further filtered by dashCategory.
  // Falls back to last 30-day window only when date filter is 'all' (unlimited range).
  const ordersForChart = dashCategory === 'ALL'
    ? filteredTx
    : filteredTx.filter(tx =>
      (tx.items || []).some(i => resolveItemCategory(i.item || i) === dashCategory)
    );

  // Determine chart window: when date filter is today/yesterday show 1 day,
  // week → 7, month → 30, all → dynamic max 90, custom → span capped at 90 days.
  let chartDays = 30;
  let chartEndDate = new Date();

  if (dashDateFilter === 'today') {
    chartDays = 1;
  } else if (dashDateFilter === 'yesterday') {
    chartDays = 1;
    chartEndDate.setDate(chartEndDate.getDate() - 1);
  } else if (dashDateFilter === 'week') {
    chartDays = 7;
  } else if (dashDateFilter === 'month') {
    chartDays = 30;
  } else if (dashDateFilter === 'all') {
    if (ordersForChart.length > 0) {
      // Find the oldest transaction in the scoped list to determine dynamic days
      const oldest = ordersForChart[ordersForChart.length - 1];
      const oldestTs = oldest.timestamp || oldest.createdAt;
      if (oldestTs) {
        const diff = Math.ceil((new Date() - new Date(oldestTs)) / 86400000) + 1;
        chartDays = Math.max(1, Math.min(diff, 90)); // Cap at 90 days
      }
    }
  } else if (dashDateFilter === 'custom' && dashCustomStart && dashCustomEnd) {
    const diff = Math.ceil((new Date(dashCustomEnd) - new Date(dashCustomStart)) / 86400000) + 1;
    chartDays = Math.max(1, Math.min(diff, 90));
    chartEndDate = new Date(dashCustomEnd);
  }

  const allInvItems = inventoryStore.getAll();
  const allShifts = staffStore.getSchedule();
  const allEmployees = staffStore.getEmployees();

  const revExpMetrics = calculateRevenueExpenseMetrics(ordersForChart, allInvItems, allShifts, allEmployees, chartDays, chartEndDate);
  const chartData = generateRevenueExpenseChartSVG(revExpMetrics);

  container.innerHTML = `
  <div style="display:flex; flex-direction:column; gap:24px;">

    <!-- Filter Bar (Date Presets + Station / Category Pill Group) -->
    <div class="dash-filter-bar" style="display:flex; align-items:center; gap:16px; flex-wrap:wrap;">
      <div class="dash-filter-group" style="display:flex; align-items:center; gap:8px; max-width:100%; min-width:0;">
        <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-on-surface-variant); flex-shrink:0;">date_range</span>
        <div class="dash-pill-scroll scrollbar-hide" style="display:flex; gap:4px; background:var(--color-surface-container-low); padding:3px; border-radius:var(--radius-xl); border:1px solid var(--color-surface-container-high); overflow-x:auto; max-width:100%;">
          <button class="tx-filter-btn ${dashDateFilter === 'today' ? 'tx-filter-btn--active' : ''}" data-dash-date="today">Today</button>
          <button class="tx-filter-btn ${dashDateFilter === 'yesterday' ? 'tx-filter-btn--active' : ''}" data-dash-date="yesterday">Yesterday</button>
          <button class="tx-filter-btn ${dashDateFilter === 'week' ? 'tx-filter-btn--active' : ''}" data-dash-date="week">This Week</button>
          <button class="tx-filter-btn ${dashDateFilter === 'month' ? 'tx-filter-btn--active' : ''}" data-dash-date="month">This Month</button>
          <button class="tx-filter-btn ${dashDateFilter === 'all' ? 'tx-filter-btn--active' : ''}" data-dash-date="all">All Time</button>
          <button class="tx-filter-btn ${dashDateFilter === 'custom' ? 'tx-filter-btn--active' : ''}" data-dash-date="custom">Custom</button>
        </div>
      </div>
      <div id="dash-custom-range" style="display:${dashDateFilter === 'custom' ? 'flex' : 'none'}; align-items:center; gap:8px; flex-wrap:wrap;">
        <input type="date" id="dash-date-start" class="input" value="${dashCustomStart}" style="width:140px; padding:6px 10px; font-size:12px; color-scheme:dark;">
        <span style="color:var(--color-on-surface-variant); font-size:12px;">to</span>
        <input type="date" id="dash-date-end" class="input" value="${dashCustomEnd}" style="width:140px; padding:6px 10px; font-size:12px; color-scheme:dark;">
        <button id="dash-apply-range" class="btn btn-primary btn-sm" style="font-size:11px; padding:4px 12px; background:#FFB703; color:#412d00; font-weight:700;">Apply</button>
      </div>

      <div style="height:24px; width:1px; background:var(--color-surface-container-high);" class="desktop-only"></div>

      <!-- Station / Category Filter Pill Group -->
      <div class="dash-filter-group" style="display:flex; align-items:center; gap:8px; max-width:100%; min-width:0;">
        <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-on-surface-variant); flex-shrink:0;">business</span>
        <div class="category-filter-bar dash-pill-scroll scrollbar-hide" style="overflow-x:auto; max-width:100%;">
          ${(() => {
      // Dynamically show categories based on the current workspace scope
      const ws = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
      let allowedCategories = CATEGORIES;
      if (ws === 'BAR_GRILL') {
        allowedCategories = CATEGORIES.filter(c => c.scope === 'BAR_GRILL' || c.scope === 'ALL');
      } else if (ws === 'RESTAURANT') {
        allowedCategories = CATEGORIES.filter(c => c.scope === 'RESTAURANT' || c.scope === 'ALL');
      }
      return allowedCategories.map(cat => `
              <button class="category-pill ${dashCategory === cat.id ? 'category-pill--active' : ''}" data-dash-cat="${cat.id}">
                <span class="material-symbols-outlined" style="font-size:14px;">${cat.icon}</span>
                ${cat.label}
              </button>
            `).join('');
    })()}
        </div>
      </div>
    </div>

    <!-- KPIs -->
    <section class="dash-kpi-grid" style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:20px;">
      <div class="stat-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px;">
          <span class="stat-card__label">Revenue</span>
          <span class="material-symbols-outlined" style="background:rgba(255,184,0,0.1);padding:6px;border-radius:6px;font-size:20px;color:var(--color-primary-container);">account_balance_wallet</span>
        </div>
        <div class="stat-card__value">${formatCurrency(catMetrics.revenue)}</div>
      </div>
      <div class="stat-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px;">
          <span class="stat-card__label">Orders</span>
          <span class="material-symbols-outlined" style="background:var(--color-surface-bright);padding:6px;border-radius:6px;font-size:20px;color:var(--color-on-surface-variant);">receipt_long</span>
        </div>
        <div class="stat-card__value">${catMetrics.count}</div>
      </div>
      <div class="stat-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px;">
          <span class="stat-card__label">Avg Order</span>
          <span class="material-symbols-outlined" style="background:var(--color-surface-bright);padding:6px;border-radius:6px;font-size:20px;color:var(--color-on-surface-variant);">point_of_sale</span>
        </div>
        <div class="stat-card__value">${formatCurrency(aov)}</div>
      </div>
      <div class="stat-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px;">
          <span class="stat-card__label">Low Stock</span>
          <span class="material-symbols-outlined" style="background:${lowStockCount > 0 ? 'rgba(255,107,53,0.15)' : 'var(--color-surface-bright)'};padding:6px;border-radius:6px;font-size:20px;color:${lowStockCount > 0 ? '#FF6B35' : 'var(--color-on-surface-variant)'};">inventory_2</span>
        </div>
        <div class="stat-card__value" style="color:${lowStockCount > 0 ? '#FF6B35' : ''}">${lowStockCount}</div>
      </div>
      <div class="stat-card out-of-stock-trigger" style="cursor:pointer;" title="View out of stock items">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px;">
          <span class="stat-card__label" style="color:${outOfStockCount > 0 ? '#DC2626' : 'var(--color-on-surface-variant)'};">OUT OF STOCK</span>
          <span class="material-symbols-outlined" style="background:${outOfStockCount > 0 ? 'rgba(239,68,68,0.15)' : 'var(--color-surface-bright)'};padding:6px;border-radius:6px;font-size:20px;color:${outOfStockCount > 0 ? '#DC2626' : 'var(--color-on-surface-variant)'};">inventory_2</span>
        </div>
        <div class="stat-card__value" style="color:${outOfStockCount > 0 ? '#DC2626' : ''}">${outOfStockCount}</div>
      </div>
    </section>

    <!-- Charts Row -->
    <section class="dash-grid-2" style="display:grid; grid-template-columns:1fr 1fr; gap:20px;">
      <!-- Sales by Category (Doughnut) -->
      <div class="card" style="background:var(--color-surface); border-radius:16px; padding:24px; box-shadow:0 10px 30px rgba(0,0,0,0.2);">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:16px;">Sales by Category ${dashCategory !== 'ALL' ? `(${CATEGORIES.find(c => c.id === dashCategory)?.label})` : ''}</h3>
        ${Object.keys(categorySales).length === 0 ? `
          <div style="text-align:center; padding:40px 0; color:var(--color-on-surface-variant); font-size:13px;">
            <span class="material-symbols-outlined" style="font-size:40px; opacity:0.3; display:block; margin-bottom:8px;">donut_large</span>
            No sales data for this selection
          </div>
        ` : renderDoughnutChart(categorySales)}
      </div>

      <!-- Hourly Peak Traffic (Bar) -->
      <div class="card" style="background:var(--color-surface); border-radius:16px; padding:24px; box-shadow:0 10px 30px rgba(0,0,0,0.2);">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:16px;">Hourly Peak Traffic ${dashCategory !== 'ALL' ? `(${CATEGORIES.find(c => c.id === dashCategory)?.label})` : ''}</h3>
        ${renderBarChart(hourlyTraffic, maxHourly)}
      </div>
    </section>

    <!-- Side-by-Side: Line Chart (8 cols) + Stacked Cards (4 cols) -->
    <section class="dash-grid-2-1" style="display:grid; grid-template-columns:2fr 1fr; gap:20px;">

      <!-- Left Column: Revenue vs Expenses Chart (spans 8/12) -->
      <div class="card dash-rev-card" style="background:var(--color-surface); border-radius:16px; padding:20px 20px 16px; box-shadow:0 10px 30px rgba(0,0,0,0.2); overflow:hidden; min-height:520px; display:flex; flex-direction:column;">
        <div class="dash-rev-header" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:14px;flex-shrink:0;">
          <div>
            <h3 class="text-headline-sm text-on-surface">Revenue vs Expenses</h3>
            <p class="text-body-sm text-on-surface-variant">${getFilterLabel()}${dashCategory !== 'ALL' ? ` · ${CATEGORIES.find(c => c.id === dashCategory)?.label}` : ''} (${formatCurrency(chartData.totalRevenue)} rev • ${formatCurrency(chartData.totalExpenses)} exp)</p>
          </div>
          <div style="display:flex;gap:16px;">
            <div style="display:flex;align-items:center;gap:6px;"><span style="width:10px;height:10px;border-radius:50%;background:#FFB703;"></span><span class="text-label-md text-on-surface-variant">Revenue</span></div>
            <div style="display:flex;align-items:center;gap:6px;"><span style="width:10px;height:10px;border-radius:50%;background:var(--color-outline-variant);"></span><span class="text-label-md text-on-surface-variant">Expenses</span></div>
          </div>
        </div>
        <!-- Inner chart wrapper — tall, fills card -->
        <div class="dash-rev-chart-inner" style="flex:1; min-height:420px; margin-top:4px; position:relative; overflow:hidden; border-radius:8px; border:1px solid var(--color-surface-container-high); background:var(--color-surface-container-low); background-size:100% 40px; background-image:linear-gradient(to bottom,var(--color-surface-container-high) 1px,transparent 1px); padding-bottom:4px;">
          <!-- Y-axis labels with Naira currency -->
          <div style="position:absolute; left:4px; top:6px; bottom:28px; width:55px; display:flex; flex-direction:column; justify-content:space-between; color:var(--color-on-surface-variant); pointer-events:none; z-index:2; text-align:right; padding-right:8px;" class="text-label-md">
            ${chartData.yLabels.map(l => `<span>${l}</span>`).join('')}
          </div>
          <!-- SVG chart area -->
          <svg style="position:absolute; top:0; left:55px; right:0; bottom:0; width:calc(100% - 55px); height:100%;" preserveAspectRatio="none" viewBox="0 0 100 100">
            <defs>
              <linearGradient id="revGrad2" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#FFB703" stop-opacity="0.22"/>
                <stop offset="100%" stop-color="#FFB703" stop-opacity="0"/>
              </linearGradient>
            </defs>
            <!-- Grid lines -->
            <line x1="0" y1="10" x2="100" y2="10" stroke="var(--color-surface-container-high)" stroke-width="0.3"/>
            <line x1="0" y1="37" x2="100" y2="37" stroke="var(--color-surface-container-high)" stroke-width="0.3"/>
            <line x1="0" y1="64" x2="100" y2="64" stroke="var(--color-surface-container-high)" stroke-width="0.3"/>
            <line x1="0" y1="92" x2="100" y2="92" stroke="var(--color-surface-container-high)" stroke-width="0.3"/>
            <!-- Dynamic Expense line (dashed) -->
            <path d="${chartData.expLinePath}" fill="none" stroke="var(--color-outline-variant)" stroke-width="0.75" stroke-dasharray="2 1.5"/>
            <!-- Dynamic Revenue area fill -->
            <path d="${chartData.revAreaPath}" fill="url(#revGrad2)"/>
            <!-- Dynamic Revenue line -->
            <path d="${chartData.revLinePath}" fill="none" stroke="#FFB703" stroke-width="0.95" stroke-linecap="round" stroke-linejoin="round" style="filter:drop-shadow(0 0 3px rgba(255,183,3,0.4));"/>
            <!-- Dynamic Data points and Peak guideline -->
            ${chartData.markerCircles}
            ${chartData.peakGuideline}
          </svg>
          <!-- X-axis date labels -->
          <div style="position:absolute; left:55px; right:4px; bottom:6px; display:flex; justify-content:space-between; color:var(--color-on-surface-variant); pointer-events:none; z-index:2;" class="text-label-md">
            ${chartData.xLabels.map(xl => `<span>${xl}</span>`).join('')}
          </div>
        </div>
      </div>

      <!-- Right Column: Stacked Cards (spans 4/12) -->
      <div style="display:flex; flex-direction:column; gap:20px;">
        <!-- Top Selling Items -->
        <div class="card" style="background:var(--color-surface); border-radius:16px; padding:20px; box-shadow:0 10px 30px rgba(0,0,0,0.2); flex:1; display:flex; flex-direction:column;">
          <h3 class="text-headline-sm text-on-surface" style="margin-bottom:16px;">Top Selling Items ${dashCategory !== 'ALL' ? `(${CATEGORIES.find(c => c.id === dashCategory)?.label})` : ''}</h3>
          <div style="display:flex;flex-direction:column;gap:14px; flex:1;">
            ${topSellers.length === 0 ? `
              <div style="text-align:center; padding:24px 0; color:var(--color-on-surface-variant); font-size:12px;">No items sold in this category</div>
            ` : topSellers.slice(0, 4).map(item => `
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <div style="display:flex;align-items:center;gap:12px;">
                  <img src="${item.img || 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=400'}" style="width:44px;height:44px;border-radius:8px;object-fit:cover;border:1px solid rgba(81,69,50,0.5);">
                  <div>
                    <div class="text-body-sm" style="font-weight:600; color:var(--color-on-surface);">${item.name}</div>
                    <div class="text-label-md text-on-surface-variant">${item.qty} sold</div>
                  </div>
                </div>
                <div style="font-family:var(--font-mono); font-size:14px; font-weight:600; color:var(--color-primary-container);">${formatCurrency(item.revenue)}</div>
              </div>
            `).join('')}
          </div>
        </div>

        <!-- Staff Leaderboard -->
        <div class="card" style="background:var(--color-surface); border-radius:16px; padding:20px; box-shadow:0 10px 30px rgba(0,0,0,0.2); flex:1; display:flex; flex-direction:column;">
          <h3 class="text-headline-sm text-on-surface" style="margin-bottom:16px;">Staff Leaderboard</h3>
          <div style="display:flex;flex-direction:column; flex:1;">
            ${renderLeaderboard(filteredTx)}
          </div>
        </div>
      </div>
    </section>
  </div>`;
}

/* ── Doughnut Chart ──────────────────────────────────────────────────────── */

function renderDoughnutChart(categorySales) {
  const cats = Object.entries(categorySales).sort((a, b) => b[1].revenue - a[1].revenue);
  const total = cats.reduce((s, [, v]) => s + v.revenue, 0);

  let gradientParts = [];
  let acc = 0;
  cats.forEach(([cat, data]) => {
    const pct = total > 0 ? (data.revenue / total) * 100 : 0;
    const color = getCategoryColor(cat).raw;
    gradientParts.push(`${color} ${acc}% ${acc + pct}%`);
    acc += pct;
  });

  return `
    <div class="dash-doughnut-wrap" style="display:flex; align-items:center; gap:24px;">
      <div style="width:140px; height:140px; border-radius:50%; background:conic-gradient(${gradientParts.join(', ')}); position:relative; flex-shrink:0;">
        <div style="position:absolute; inset:30px; border-radius:50%; background:var(--color-surface); display:flex; align-items:center; justify-content:center; flex-direction:column;">
          <span style="font-family:var(--font-mono); font-size:16px; font-weight:700; color:var(--color-on-surface);">${formatCurrency(total)}</span>
          <span class="text-label-md text-on-surface-variant" style="font-size:10px;">Total</span>
        </div>
      </div>
      <div style="display:flex; flex-direction:column; gap:10px; flex:1;">
        ${cats.map(([cat, data]) => {
    const pct = total > 0 ? ((data.revenue / total) * 100).toFixed(0) : 0;
    const color = getCategoryColor(cat).raw;
    const displayLabel = cat.replace(/_/g, ' ').toUpperCase();
    return `
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="width:10px; height:10px; border-radius:3px; background:${color}; flex-shrink:0;"></span>
              <span class="text-body-sm" style="color:var(--color-on-surface); font-weight:500; text-transform:capitalize;">${displayLabel}</span>
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
              <span class="text-label-md text-on-surface-variant">${data.qty} items</span>
              <span style="font-family:var(--font-mono); font-size:12px; font-weight:600; color:var(--color-on-surface); min-width:50px; text-align:right;">${formatCurrency(data.revenue)}</span>
              <span class="text-label-md text-on-surface-variant" style="min-width:36px; text-align:right;">${pct}%</span>
            </div>
          </div>`;
  }).join('')}
      </div>
    </div>`;
}

/* ── Bar Chart (Hourly Traffic) ──────────────────────────────────────────── */

function renderBarChart(hourlyTraffic, maxVal) {
  const hours = [];
  for (let h = 6; h <= 23; h++) hours.push(h);
  const barMax = maxVal || 1;

  return `
    <div style="display:flex; align-items:flex-end; gap:4px; height:180px; padding-top:8px;">
      ${hours.map(h => {
    const val = hourlyTraffic[h] || 0;
    const pct = Math.max(2, (val / barMax) * 100);
    const isPeak = val === maxVal && val > 0;
    return `
          <div style="flex:1; display:flex; flex-direction:column; align-items:center; gap:4px; height:100%; justify-content:flex-end;">
            <span class="text-label-md" style="font-size:9px; color:${isPeak ? 'var(--color-primary-container)' : 'var(--color-on-surface-variant)'}; font-weight:${isPeak ? '700' : '400'};">${val > 0 ? val : ''}</span>
            <div style="width:100%; height:${pct}%; background:${isPeak ? 'var(--color-primary-container)' : 'var(--color-surface-container-high)'}; border-radius:3px 3px 0 0; transition:height 0.3s ease; min-height:2px; ${isPeak ? 'box-shadow:0 0 8px rgba(255,184,0,0.3);' : ''}"></div>
            <span class="text-label-md" style="font-size:9px; color:var(--color-on-surface-variant);">${h}:00</span>
          </div>`;
  }).join('')}
    </div>`;
}

/* ── Leaderboard ─────────────────────────────────────────────────────────── */

/* ── Leaderboard (Live Sales Attribution & Shift Hours) ───────────────────── */

function renderLeaderboard(txList = []) {
  const employees = staffStore.getActiveEmployees();
  const schedule = staffStore.getSchedule();
  // CRITICAL: always use the passed txList — it is already workspace+date scoped.
  // Do NOT fall back to transactionStore.getAll() — that leaks cross-workspace data.
  const allTx = Array.isArray(txList) ? txList : [];

  // 1. Aggregate live sales attribution per staff member
  const staffSalesMap = new Map();
  allTx.forEach(tx => {
    const staffIdentifier = tx.serverStaffId || tx.waiter;
    if (staffIdentifier) {
      const cur = staffSalesMap.get(staffIdentifier) || { revenue: 0, orderCount: 0 };
      cur.revenue += Number(tx.total || tx.totalAmount || tx.subtotal || 0);
      cur.orderCount += 1;
      staffSalesMap.set(staffIdentifier, cur);
    }
  });

  // 2. Calculate shift hours and combine with sales (7-day window)
  const now = new Date();
  const weekStart = new Date(now);
  weekStart.setDate(now.getDate() - 6);
  weekStart.setHours(0, 0, 0, 0);
  const weekEnd = new Date(now);
  weekEnd.setHours(23, 59, 59, 999);
  const ws = weekStart.toISOString().slice(0, 10);
  const we = weekEnd.toISOString().slice(0, 10);

  const empStats = employees.map(emp => {
    const shifts = schedule.filter(s => s.employeeId === emp.id && s.date >= ws && s.date <= we);
    const hours = shifts.reduce((sum, s) => sum + (s.hours || 0), 0);
    const roleTokens = getRoleTokens(emp.role);
    const color = roleTokens.accent || '#4ACF8E';
    const salesData = staffSalesMap.get(emp.id) || staffSalesMap.get(emp.name) || { revenue: 0, orderCount: 0 };
    const clockedInRecord = staffStore.state.clockedInStaff ? staffStore.state.clockedInStaff[emp.id] : null;
    const isLate = clockedInRecord ? clockedInRecord.isLate : false;

    return {
      id: emp.id,
      name: emp.name,
      role: emp.role,
      roleLabel: roleTokens.label,
      shifts: shifts.length,
      hours,
      sales: salesData.revenue,
      orders: salesData.orderCount,
      color,
      roleTokens,
      isLate,
    };
  }).sort((a, b) => {
    // Sort by live sales revenue first, then hours
    if (b.sales !== a.sales) return b.sales - a.sales;
    return b.hours - a.hours;
  }).slice(0, 5);

  if (empStats.length === 0) {
    return '<div style="text-align:center; padding:24px; color:var(--color-on-surface-variant); font-size:13px;">No active staff</div>';
  }

  return empStats.map((e, i) => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;${i < empStats.length - 1 ? 'border-bottom:1px solid rgba(57,57,57,0.5);' : ''}; position:relative;">
      ${i === 0 ? '<div style="position:absolute;left:-16px;width:4px;height:24px;background:#FFB703;border-radius:0 4px 4px 0;"></div>' : ''}
      <div style="display:flex;align-items:center;gap:12px;">
        <div class="avatar avatar--sm avatar--initials" style="background:${e.roleTokens.light.badgeBg}; color:${e.roleTokens.accent}; border:1px solid ${e.roleTokens.light.badgeBorder}; font-weight:800;">${getInitials(e.name)}</div>
        <div>
          <div class="text-body-sm" style="font-weight:700; color:var(--color-on-surface); display:flex; align-items:center; gap:6px;">
            ${e.name.split(' ')[0]} ${e.name.split(' ').slice(-1)[0][0]}.
            ${e.isLate ? '<span style="font-size:8px; padding:2px 4px; background:rgba(239,68,68,0.15); color:#EF4444; border-radius:4px; font-weight:900; letter-spacing:0.05em; border:1px solid rgba(239,68,68,0.3);">LATE</span>' : ''}
          </div>
          <div class="text-label-md text-on-surface-variant" style="font-size:11px;">
            <span style="color:${e.roleTokens.accent}; font-weight:700;">${e.roleLabel}</span> • ${e.shifts} shifts (${e.hours}h)
          </div>
        </div>
      </div>
      <div style="text-align:right;">
        <div style="font-family:var(--font-mono); font-size:13px; font-weight:700; color:#FFB703;">${e.sales > 0 ? formatCurrency(e.sales) : `${e.hours}h`}</div>
        <div class="text-label-md text-on-surface-variant" style="font-size:10px;">${e.orders > 0 ? `${e.orders} orders` : 'Scheduled'}</div>
      </div>
    </div>
  `).join('');
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 2 — REPORTS & AI INSIGHTS
   ════════════════════════════════════════════════════════════════════════════ */

function renderReportsTab(container, dashData, filterStats, invMetrics, filteredTx) {
  // Destroy previous chart instances to prevent leaks and duplication
  if (window.topItemsChartInstance) {
    window.topItemsChartInstance.destroy();
    window.topItemsChartInstance = null;
  }
  if (window.serverPerfChartInstance) {
    window.serverPerfChartInstance.destroy();
    window.serverPerfChartInstance = null;
  }

  const allItems = inventoryStore.getAll();
  const schedule = staffStore.getSchedule();
  const employees = staffStore.getActiveEmployees();

  // ── Inventory Telemetry ──
  const lowStockItems = allItems.filter(i => i.quantity <= (i.minThreshold || 5) && i.quantity > 0);
  const outOfStock = allItems.filter(i => i.quantity <= 0);
  const criticalItems = [...outOfStock, ...lowStockItems].slice(0, 8);

  // ── Menu Profitability Matrix ──
  const itemSales = {};
  filteredTx.forEach(tx => {
    (tx.items || []).forEach(i => {
      const name = i.name || i.item?.name || 'Unknown';
      const id = i.item?.id || name;
      const price = i.price || i.item?.sellingPrice || 0;
      const cost = i.item?.costPrice || 0;
      const qty = i.qty || 1;
      if (!itemSales[id]) itemSales[id] = { name, qty: 0, revenue: 0, totalCost: 0, price, cost };
      itemSales[id].qty += qty;
      itemSales[id].revenue += price * qty;
      itemSales[id].totalCost += cost * qty;
    });
  });

  const profitMatrix = Object.values(itemSales).map(item => {
    const margin = item.revenue > 0 ? ((item.revenue - item.totalCost) / item.revenue) * 100 : 0;
    const isHighVolume = item.qty >= 3;
    const isHighMargin = margin >= 40;
    let quadrant;
    if (isHighVolume && isHighMargin) quadrant = 'star';
    else if (isHighVolume && !isHighMargin) quadrant = 'workhorse';
    else if (!isHighVolume && isHighMargin) quadrant = 'puzzle';
    else quadrant = 'dog';
    return { ...item, margin, quadrant };
  }).sort((a, b) => b.revenue - a.revenue).slice(0, 10);

  const quadLabels = {
    star: { label: 'STAR', color: '#FFB703', icon: '⭐' },
    workhorse: { label: 'WORKHORSE', color: '#4BDCA1', icon: '🚜' },
    puzzle: { label: 'PUZZLE', color: '#B7C4FF', icon: '🧩' },
    dog: { label: 'DOG', color: '#FF6B35', icon: '🐾' }
  };

  // ── Labor Efficiency ──
  const hourlyRevenue = Array(24).fill(0);
  filteredTx.forEach(tx => {
    const h = new Date(tx.timestamp).getHours();
    hourlyRevenue[h] += tx.total || 0;
  });

  const today = new Date().toISOString().slice(0, 10);
  const todayShifts = schedule.filter(s => s.date === today);
  const laborCost = todayShifts.reduce((sum, s) => {
    const emp = employees.find(e => e.id === s.employeeId);
    return sum + (emp ? (emp.hourlyWage || 0) * (s.hours || 0) : 0);
  }, 0);

  const peakHours = [];
  for (let h = 6; h <= 23; h++) {
    const rev = hourlyRevenue[h] || 0;
    const staffCount = todayShifts.filter(s => {
      const [sh] = s.startTime.split(':').map(Number);
      const [eh] = s.endTime.split(':').map(Number);
      return h >= sh && h < eh;
    }).length;
    if (rev > 0 || staffCount > 0) {
      peakHours.push({ hour: h, revenue: rev, staff: staffCount, efficiency: staffCount > 0 ? rev / staffCount : rev });
    }
  }

  // ── Action Plan ──
  const actions = generateActionPlan(criticalItems, profitMatrix, peakHours, filterStats, invMetrics);

  container.innerHTML = `
  <div style="display:flex; flex-direction:column; gap:24px;">

    <!-- Inventory Telemetry -->
    <div class="card" style="background:var(--color-surface); border-radius:16px; padding:24px; box-shadow:var(--shadow-card);">
      <div style="display:flex; align-items:center; gap:10px; margin-bottom:16px;">
        <span class="material-symbols-outlined" style="font-size:24px; color:#FF6B35;">inventory_2</span>
        <h3 class="text-headline-sm text-on-surface">Inventory Telemetry</h3>
        <span class="chip" style="background:rgba(255,107,53,0.15); color:#FF6B35; font-size:10px; margin-left:8px;">${criticalItems.length} Critical</span>
      </div>
      ${criticalItems.length === 0 ? `
        <div style="text-align:center; padding:32px 0; color:var(--color-on-surface-variant); font-size:13px;">
          <span class="material-symbols-outlined" style="font-size:36px; opacity:0.3; display:block; margin-bottom:8px;">check_circle</span>
          All inventory levels healthy
        </div>
      ` : `
        <div style="overflow-x:auto;">
          <table style="width:100%; border-collapse:collapse; font-size:13px;">
            <thead>
              <tr style="border-bottom:1px solid var(--color-surface-container-high); color:var(--color-on-surface-variant); font-family:var(--font-mono); text-transform:uppercase; font-size:10px; letter-spacing:0.05em;">
                <th style="padding:10px 12px; text-align:left;">Item</th>
                <th style="padding:10px 12px; text-align:left;">Category</th>
                <th style="padding:10px 12px; text-align:center;">Stock</th>
                <th style="padding:10px 12px; text-align:center;">Threshold</th>
                <th style="padding:10px 12px; text-align:center;">Urgency</th>
              </tr>
            </thead>
            <tbody>
              ${criticalItems.map(item => {
    const urgency = item.quantity <= 0 ? 'OUT' : item.quantity <= 2 ? 'CRITICAL' : 'LOW';
    const urgColor = urgency === 'OUT' ? '#FF3B30' : urgency === 'CRITICAL' ? '#FF6B35' : '#FFB703';
    return `
                <tr style="border-bottom:1px solid var(--color-surface-container-high);">
                  <td style="padding:10px 12px; font-weight:500; color:var(--color-on-surface);">${item.name}</td>
                  <td style="padding:10px 12px; color:var(--color-on-surface-variant);">${item.entity || '—'}</td>
                  <td style="padding:10px 12px; text-align:center; font-family:var(--font-mono);">${Math.max(0, Number(item.quantity) || 0)} ${item.uom || 'pcs'}</td>
                  <td style="padding:10px 12px; text-align:center; font-family:var(--font-mono); color:var(--color-on-surface-variant);">${item.minThreshold || 5}</td>
                  <td style="padding:10px 12px; text-align:center;">
                    <span class="chip" style="background:${urgColor}22; color:${urgColor}; border:1px solid ${urgColor}44; font-size:10px;">${urgency}</span>
                  </td>
                </tr>`;
  }).join('')}
            </tbody>
          </table>
        </div>
      `}
    </div>

    <!-- Labor Efficiency -->
    <div class="card" style="background:var(--color-surface); border-radius:16px; padding:24px; box-shadow:var(--shadow-card);">
      <div style="display:flex; align-items:center; gap:10px; margin-bottom:16px;">
        <span class="material-symbols-outlined" style="font-size:24px; color:var(--color-primary-container);">groups</span>
        <h3 class="text-headline-sm text-on-surface">Labor Efficiency Analysis</h3>
      </div>
      <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:16px; margin-bottom:16px;">
        <div style="background:var(--color-surface-container-low); border-radius:12px; padding:14px; border:1px solid var(--color-surface-container-high);">
          <div class="text-label-md text-on-surface-variant" style="margin-bottom:4px;">Today's Staff</div>
          <div style="font-family:var(--font-mono); font-size:20px; font-weight:700; color:var(--color-on-surface);">${todayShifts.length}</div>
          <div class="text-label-md text-on-surface-variant">shifts scheduled</div>
        </div>
        <div style="background:var(--color-surface-container-low); border-radius:12px; padding:14px; border:1px solid var(--color-surface-container-high);">
          <div class="text-label-md text-on-surface-variant" style="margin-bottom:4px;">Est. Labor Cost</div>
          <div style="font-family:var(--font-mono); font-size:20px; font-weight:700; color:var(--color-primary-container);">${formatCurrency(laborCost)}</div>
          <div class="text-label-md text-on-surface-variant">today</div>
        </div>
        <div style="background:var(--color-surface-container-low); border-radius:12px; padding:14px; border:1px solid var(--color-surface-container-high);">
          <div class="text-label-md text-on-surface-variant" style="margin-bottom:4px;">Revenue / Staff</div>
          <div style="font-family:var(--font-mono); font-size:20px; font-weight:700; color:var(--color-on-surface);">${todayShifts.length > 0 ? formatCurrency(filterStats.revenue / todayShifts.length) : formatCurrency(0)}</div>
          <div class="text-label-md text-on-surface-variant">per head</div>
        </div>
      </div>
      ${peakHours.length > 0 ? `
        <div style="overflow-x:auto;">
          <table style="width:100%; border-collapse:collapse; font-size:12px;">
            <thead>
              <tr style="border-bottom:1px solid var(--color-surface-container-high); color:var(--color-on-surface-variant); font-family:var(--font-mono); text-transform:uppercase; font-size:10px;">
                <th style="padding:8px 12px; text-align:left;">Hour</th>
                <th style="padding:8px 12px; text-align:center;">Revenue</th>
                <th style="padding:8px 12px; text-align:center;">Staff</th>
                <th style="padding:8px 12px; text-align:center;">Rev / Head</th>
                <th style="padding:8px 12px; text-align:center;">Status</th>
              </tr>
            </thead>
            <tbody>
              ${peakHours.map(h => {
    const perHead = h.staff > 0 ? h.revenue / h.staff : h.revenue;
    const status = h.staff === 0 && h.revenue > 0 ? 'UNDERSTAFFED' : h.staff > 0 && h.revenue === 0 ? 'OVERSTAFFED' : 'Balanced';
    const sColor = status === 'UNDERSTAFFED' ? '#FF6B35' : status === 'OVERSTAFFED' ? '#FFB703' : '#4BDCA1';
    return `
                <tr style="border-bottom:1px solid var(--color-surface-container-high);">
                  <td style="padding:8px 12px; font-weight:500;">${h.hour}:00</td>
                  <td style="padding:8px 12px; text-align:center; font-family:var(--font-mono);">${formatCurrency(h.revenue)}</td>
                  <td style="padding:8px 12px; text-align:center;">${h.staff}</td>
                  <td style="padding:8px 12px; text-align:center; font-family:var(--font-mono);">${formatCurrency(perHead)}</td>
                  <td style="padding:8px 12px; text-align:center;"><span class="chip" style="background:${sColor}22; color:${sColor}; font-size:9px;">${status}</span></td>
                </tr>`;
  }).join('')}
            </tbody>
          </table>
        </div>
      ` : '<div style="text-align:center; padding:24px; color:var(--color-on-surface-variant); font-size:13px;">No hourly data available for this period.</div>'}
    </div>

    <!-- Menu Profitability Matrix -->
    <div class="card" style="background:var(--color-surface); border-radius:16px; padding:24px; box-shadow:var(--shadow-card);">
      <div style="display:flex; align-items:center; gap:10px; margin-bottom:16px;">
        <span class="material-symbols-outlined" style="font-size:24px; color:#FFB703;">analytics</span>
        <h3 class="text-headline-sm text-on-surface">Menu Profitability Matrix</h3>
      </div>
      <div style="display:flex; gap:12px; margin-bottom:16px; flex-wrap:wrap;">
        ${Object.entries(quadLabels).map(([key, val]) => `
          <span style="display:inline-flex; align-items:center; gap:5px; padding:4px 10px; border-radius:99px; font-size:10px; font-weight:600; background:${val.color}18; color:${val.color}; border:1px solid ${val.color}33;">
            <span style="font-size:11px;">${val.icon}</span> ${val.label}
          </span>
        `).join('')}
      </div>
      ${profitMatrix.length === 0 ? `
        <div style="text-align:center; padding:32px 0; color:var(--color-on-surface-variant); font-size:13px;">No sales data to analyze.</div>
      ` : `
        <div style="overflow-x:auto;">
          <table style="width:100%; border-collapse:collapse; font-size:12px;">
            <thead>
              <tr style="border-bottom:1px solid var(--color-surface-container-high); color:var(--color-on-surface-variant); font-family:var(--font-mono); text-transform:uppercase; font-size:10px;">
                <th style="padding:10px 12px; text-align:left;">Item</th>
                <th style="padding:10px 12px; text-align:center;">Qty Sold</th>
                <th style="padding:10px 12px; text-align:center;">Revenue</th>
                <th style="padding:10px 12px; text-align:center;">Margin</th>
                <th style="padding:10px 12px; text-align:center;">Quadrant</th>
              </tr>
            </thead>
            <tbody>
              ${profitMatrix.map(item => {
    const q = quadLabels[item.quadrant];
    return `
                <tr style="border-bottom:1px solid var(--color-surface-container-high);">
                  <td style="padding:10px 12px; font-weight:500; color:var(--color-on-surface);">${item.name}</td>
                  <td style="padding:10px 12px; text-align:center; font-family:var(--font-mono);">${item.qty}</td>
                  <td style="padding:10px 12px; text-align:center; font-family:var(--font-mono);">${formatCurrency(item.revenue)}</td>
                  <td style="padding:10px 12px; text-align:center; font-family:var(--font-mono); color:${item.margin >= 40 ? '#4BDCA1' : '#FF6B35'};">${item.margin.toFixed(1)}%</td>
                  <td style="padding:10px 12px; text-align:center;"><span style="display:inline-flex; align-items:center; gap:4px; padding:3px 8px; border-radius:99px; font-size:10px; font-weight:600; background:${q.color}18; color:${q.color}; border:1px solid ${q.color}33;"><span style="font-size:11px;">${q.icon}</span> ${q.label}</span></td>
                </tr>`;
  }).join('')}
            </tbody>
          </table>
        </div>
      `}
    </div>

    <!-- Analytics Charts -->
    <div style="display:flex; flex-wrap:wrap; gap:24px;">
      <!-- Top 10 Bestselling Items -->
      <div class="card" style="flex:1; min-width:300px; background:var(--color-surface); border-radius:16px; padding:24px; box-shadow:var(--shadow-card);">
        <div style="display:flex; align-items:center; gap:10px; margin-bottom:16px;">
          <span class="material-symbols-outlined" style="font-size:24px; color:#4BDCA1;">bar_chart</span>
          <h3 class="text-headline-sm text-on-surface">Top 10 Bestselling Items</h3>
        </div>
        <div style="position:relative; height:250px; width:100%;">
          ${profitMatrix.length > 0 ? '<canvas id="topItemsChart"></canvas>' : '<div style="display:flex; align-items:center; justify-content:center; height:100%; color:var(--color-on-surface-variant); font-size:13px;">No sales data available.</div>'}
        </div>
      </div>

      <!-- Server Performance -->
      <div class="card" style="flex:1; min-width:300px; background:var(--color-surface); border-radius:16px; padding:24px; box-shadow:var(--shadow-card);">
        <div style="display:flex; align-items:center; gap:10px; margin-bottom:16px;">
          <span class="material-symbols-outlined" style="font-size:24px; color:#FFB703;">pie_chart</span>
          <h3 class="text-headline-sm text-on-surface">Server Performance (Revenue)</h3>
        </div>
        <div style="position:relative; height:250px; width:100%;">
          ${filteredTx.length > 0 ? '<canvas id="serverPerfChart"></canvas>' : '<div style="display:flex; align-items:center; justify-content:center; height:100%; color:var(--color-on-surface-variant); font-size:13px;">No server data available.</div>'}
        </div>
      </div>
    </div>

    <!-- Executive Action Plan -->
    <div class="card" style="background:var(--color-surface); border-radius:16px; padding:24px; border-left:4px solid var(--color-primary-container); box-shadow:var(--shadow-card);">
      <div style="display:flex; align-items:center; gap:10px; margin-bottom:16px;">
        <span class="material-symbols-outlined" style="font-size:24px; color:var(--color-primary-container);">auto_awesome</span>
        <h3 class="text-headline-sm text-on-surface">Executive Action Plan</h3>
        <span class="chip" style="background:rgba(255,184,0,0.12); color:var(--color-primary-container); font-size:10px;">AI-Generated</span>
      </div>
      <div style="display:flex; flex-direction:column; gap:12px;">
        ${actions.map(action => `
          <div class="${action.id && action.id.startsWith('action-out-of-stock') ? 'out-of-stock-trigger' : ''}" style="display:flex; align-items:flex-start; gap:14px; padding:14px 16px; background:var(--color-surface-container-low); border-radius:12px; border:1px solid var(--color-surface-container-high); ${action.id && action.id.startsWith('action-out-of-stock') ? 'cursor:pointer;' : ''}">

            <div style="width:28px; height:28px; border-radius:8px; background:${action.color}22; display:flex; align-items:center; justify-content:center; flex-shrink:0;">
              <span class="material-symbols-outlined" style="font-size:16px; color:${action.color};">${action.icon}</span>
            </div>
            <div>
              <div style="font-weight:600; font-size:13px; color:var(--color-on-surface); margin-bottom:4px;">${action.title}</div>
              <div class="text-body-sm text-on-surface-variant" style="line-height:1.5;">${action.detail}</div>
            </div>
          </div>
        `).join('')}
      </div>
    </div>
  </div>`;

  // Initialize Charts AFTER DOM insertion
  if (typeof window.Chart !== 'undefined') {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const textColor = isDark ? '#E2E8F0' : '#1E293B';
    const gridColor = isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)';

    const topItemsCtx = container.querySelector('#topItemsChart');
    if (topItemsCtx) {
      const topItemsLabels = profitMatrix.map(i => i.name.length > 15 ? i.name.substring(0, 12) + '...' : i.name);
      const topItemsData = profitMatrix.map(i => i.qty);

      window.topItemsChartInstance = new Chart(topItemsCtx, {
        type: 'bar',
        data: {
          labels: topItemsLabels,
          datasets: [{
            label: 'Qty Sold',
            data: topItemsData,
            backgroundColor: '#4BDCA1',
            borderRadius: 4
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { ticks: { color: textColor }, grid: { display: false } },
            y: { ticks: { color: textColor }, grid: { color: gridColor } }
          }
        }
      });
    }

    const serverPerfCtx = container.querySelector('#serverPerfChart');
    if (serverPerfCtx) {
      const serverPerf = {};
      filteredTx.forEach(tx => {
        const server = tx.waiter || 'Walk-in / Unknown';
        if (!serverPerf[server]) serverPerf[server] = 0;
        serverPerf[server] += tx.total || 0;
      });
      const serverPerfData = Object.entries(serverPerf).sort((a, b) => b[1] - a[1]).slice(0, 8);

      const serverLabels = serverPerfData.map(d => d[0]);
      const serverRevenue = serverPerfData.map(d => d[1]);

      window.serverPerfChartInstance = new Chart(serverPerfCtx, {
        type: 'doughnut',
        data: {
          labels: serverLabels,
          datasets: [{
            data: serverRevenue,
            backgroundColor: ['#FFB703', '#4BDCA1', '#B7C4FF', '#FF6B35', '#9D4EDD', '#F15BB5', '#00BBF9', '#00F5D4'],
            borderWidth: 0
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { position: 'right', labels: { color: textColor } }
          }
        }
      });
    }
  }
}

/* ── AI Action Plan Generator ────────────────────────────────────────────── */

function generateActionPlan(criticalItems, profitMatrix, peakHours, filterStats, invMetrics) {
  const actions = [];

  if (criticalItems.length > 0) {
    const outCount = criticalItems.filter(i => i.quantity <= 0).length;
    actions.push({
      id: 'action-out-of-stock',
      icon: 'warning', color: '#FF6B35',
      title: `${criticalItems.length} inventory items need immediate attention`,
      detail: outCount > 0
        ? `${outCount} out of stock (${criticalItems.slice(0, 3).map(i => i.name).join(', ')}). Reorder immediately.`
        : `${criticalItems.length} items below threshold. Reorder soon.`
    });
  }

  const dogs = profitMatrix.filter(i => i.quadrant === 'dog');
  const stars = profitMatrix.filter(i => i.quadrant === 'star');
  if (dogs.length > 0) {
    actions.push({
      icon: 'pets', color: '#FF6B35',
      title: `Review ${dogs.length} underperforming menu items (Dogs)`,
      detail: `${dogs.map(i => i.name).join(', ')} have low volume and margin. Consider repricing or removing.`
    });
  }
  if (stars.length > 0) {
    actions.push({
      icon: 'star', color: '#FFB703',
      title: `Promote ${stars.length} top performers (Stars) prominently`,
      detail: `${stars.map(i => i.name).join(', ')} drive high volume and margin. Keep stocked and featured.`
    });
  }

  const understaffed = peakHours.filter(h => h.staff === 0 && h.revenue > 50);
  if (understaffed.length > 0) {
    actions.push({
      icon: 'groups', color: '#B7C4FF',
      title: 'Address understaffed peak revenue hours',
      detail: `Peak sales at ${understaffed.map(h => h.hour + ':00').join(', ')} with no scheduled staff. Add coverage.`
    });
  }

  if (invMetrics.outOfStockCount > 2) {
    actions.push({
      id: 'action-out-of-stock-tracking',
      icon: 'delete_sweep', color: '#FF6B35',
      title: 'Implement waste tracking for perishable ingredients',
      detail: `${invMetrics.outOfStockCount} items out of stock. Review daily waste and par levels.`
    });
  }

  if (actions.length === 0) {
    actions.push({
      icon: 'check_circle', color: '#4BDCA1',
      title: 'Operations running smoothly',
      detail: 'Inventory, staffing, and menu metrics are healthy.'
    });
  }

  return actions.slice(0, 5);
}

/* ════════════════════════════════════════════════════════════════════════════
   LIVE SHIFT DRAWER
   ════════════════════════════════════════════════════════════════════════════ */

function renderShiftDrawer() {
  const today = new Date().toISOString().slice(0, 10);
  const schedule = staffStore.getScheduleForDate(today);
  const employees = staffStore.getActiveEmployees();

  const clockedIn = schedule.filter(s => {
    return staffStore.isClockedIn(s.employeeId);
  });


  return `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
      <div>
        <h3 class="text-headline-sm" style="color:var(--color-on-surface);">Live Shift</h3>
        <p class="text-label-md text-on-surface-variant">${today} · ${clockedIn.length} active</p>
      </div>
      <button id="shift-drawer-close" class="btn-icon" style="background:var(--color-surface-container-high);">
        <span class="material-symbols-outlined">close</span>
      </button>
    </div>

    ${clockedIn.length === 0 ? `
      <div style="text-align:center; padding:40px 0; color:var(--color-on-surface-variant);">
        <span class="material-symbols-outlined" style="font-size:48px; opacity:0.3; display:block; margin-bottom:12px;">person_off</span>
        <p>No staff currently clocked in.</p>
      </div>
    ` : clockedIn.map(s => {
    const roleInfo = staffStore.getRoleByName(s.role);
    const color = roleInfo ? roleInfo.color : '#9e8f78';
    const elapsed = calcShiftElapsed(s.startTime);
    return `
        <div style="display:flex; align-items:center; justify-content:space-between; padding:14px 16px; background:var(--color-surface-container-low); border-radius:12px; border:1px solid var(--color-surface-container-high); margin-bottom:10px;">
          <div style="display:flex; align-items:center; gap:12px;">
            <div class="avatar avatar--sm avatar--initials" style="background:${color}22; color:${color}; border-color:${color}44;">${getInitials(s.employeeName)}</div>
            <div>
              <div style="font-weight:600; font-size:14px; color:var(--color-on-surface);">${s.employeeName}</div>
              <div class="text-label-md" style="color:${color};">${s.shiftLabel} · ${s.startTime}–${s.endTime}</div>
            </div>
          </div>
          <div style="text-align:right;">
            <div style="font-family:var(--font-mono); font-size:12px; color:var(--color-primary-container); font-weight:600;">${elapsed}</div>
            <div class="text-label-md text-on-surface-variant">elapsed</div>
          </div>
        </div>`;
  }).join('')}

    ${schedule.length > clockedIn.length ? `
      <div style="margin-top:20px; padding-top:16px; border-top:1px solid var(--color-surface-container-high);">
        <h4 class="text-label-md text-on-surface-variant" style="margin-bottom:10px;">UPCOMING SHIFTS</h4>
        ${schedule.filter(s => !clockedIn.includes(s)).map(s => {
    const roleInfo = staffStore.getRoleByName(s.role);
    const color = roleInfo ? roleInfo.color : '#9e8f78';
    return `
            <div style="display:flex; align-items:center; gap:12px; padding:10px 0; border-bottom:1px solid var(--color-surface-container-high); opacity:0.6;">
              <div class="avatar avatar--sm avatar--initials" style="background:${color}22; color:${color}; border-color:${color}44; font-size:11px;">${getInitials(s.employeeName)}</div>
              <div style="flex:1;">
                <div style="font-size:13px; font-weight:500; color:var(--color-on-surface);">${s.employeeName}</div>
                <div class="text-label-md text-on-surface-variant">${s.shiftLabel} · ${s.startTime}–${s.endTime}</div>
              </div>
            </div>`;
  }).join('')}
      </div>
    ` : ''}

    <!-- Financial Register Close & Audit Action -->
    <div style="margin-top:24px; padding-top:16px; border-top:1px solid var(--color-surface-container-high);">
      <button id="dash-audit-z-report-btn" class="btn btn-full" style="background:#FFB703; color:#141210; font-weight:700; height:44px; border-radius:12px; display:flex; align-items:center; justify-content:center; gap:8px; box-shadow:0 4px 14px rgba(255,183,3,0.3); cursor:pointer;">
        <span class="material-symbols-outlined" style="font-size:20px;">account_balance</span>
        Cash Drawer Audit & Z-Report
      </button>
    </div>
  `;
}

/* ════════════════════════════════════════════════════════════════════════════
   EVENTS
   ════════════════════════════════════════════════════════════════════════════ */



export async function renderAuditLogsTab(container) {
  // 1. Inject the UI Skeleton First (Base UI)
  container.innerHTML = `
    <div style="padding:24px; animation:fadeIn 0.2s ease-out;" id="audit-rich-container">
      <div style="display:flex; flex-direction:column; gap:20px;">
        
        <!-- Top Executive KPIs Skeleton -->
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:16px;">
          <div class="card" style="background:var(--color-surface); border-radius:14px; padding:18px 20px; box-shadow:var(--shadow-card); display:flex; justify-content:space-between; align-items:center;">
            <div>
              <span class="text-label-md text-on-surface-variant" style="font-size:11px; font-weight:700; text-transform:uppercase;">TOTAL EVENTS</span>
              <div id="stat-total" style="font-size:26px; font-weight:800; color:var(--color-on-surface); margin-top:2px;">-</div>
            </div>
          </div>
          <div id="card-security-alerts" class="card" style="background:var(--color-surface); border-radius:14px; padding:18px 20px; box-shadow:var(--shadow-card); display:flex; justify-content:space-between; align-items:center; cursor:pointer; transition:transform 0.1s;">
            <div>
              <span class="text-label-md text-on-surface-variant" style="font-size:11px; font-weight:700; text-transform:uppercase;">SECURITY ALERTS</span>
              <div id="stat-alerts" style="font-size:26px; font-weight:800; color:#FFB703; margin-top:2px;">-</div>
            </div>
          </div>
          <div class="card" style="background:var(--color-surface); border-radius:14px; padding:18px 20px; box-shadow:var(--shadow-card); display:flex; justify-content:space-between; align-items:center;">
            <div>
              <span class="text-label-md text-on-surface-variant" style="font-size:11px; font-weight:700; text-transform:uppercase;">AUTHORIZED ACTORS</span>
              <div id="stat-actors" style="font-size:26px; font-weight:800; color:var(--color-on-surface); margin-top:2px;">-</div>
            </div>
          </div>
        </div>

        <div class="card" style="background:var(--color-surface); border-radius:16px; overflow:hidden; box-shadow:var(--shadow-card);">
          <div style="display:flex; flex-direction:column; gap:12px; padding:18px 20px; border-bottom:1px solid var(--color-surface-container-high);">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
              <div style="position:relative; max-width:400px; flex:1; min-width:180px;">
                <span class="material-symbols-outlined" style="position:absolute; left:12px; top:50%; transform:translateY(-50%); color:var(--color-on-surface-variant);">search</span>
                <input type="text" id="audit-search-input" class="input" placeholder="Search logs..." style="padding-left:38px; border-radius:99px; height:38px; width:100%;">
              </div>
              <button id="btn-clear-logs" class="btn btn-primary" style="background:#ef4444; color:white; border:none; height:38px; border-radius:99px; padding:0 20px; font-size:13px; font-weight:700; cursor:pointer; flex-shrink:0;">
                <span class="material-symbols-outlined" style="font-size:18px; margin-right:6px; vertical-align:bottom;">delete_forever</span>
                Clear Logs
              </button>
            </div>
            <div id="audit-chip-bar" style="display:flex; flex-wrap:wrap; gap:6px;"></div>
          </div>

          <div class="dash-table-wrap" style="overflow-x:auto; -webkit-overflow-scrolling:touch;">
            <table class="table dash-audit-table" style="width:100%; border-collapse:collapse; font-size:13px; table-layout: fixed;">
              <colgroup>
                <col style="width: 14%;">
                <col style="width: 12%;">
                <col style="width: 10%;">
                <col style="width: 12%;">
                <col style="width: 10%;">
                <col style="width: 18%;">
                <col style="width: 24%;">
              </colgroup>
              <thead>
                <tr style="border-bottom:1px solid var(--color-surface-container-high); text-align:left; background:var(--color-surface-container-lowest);">
                  <th style="padding:14px 18px; font-weight:700; font-size:11px;">TIMESTAMP</th>
                  <th style="padding:14px 18px; font-weight:700; font-size:11px;">ACTION</th>
                  <th style="padding:14px 18px; font-weight:700; font-size:11px;">WORKSPACE</th>
                  <th style="padding:14px 18px; font-weight:700; font-size:11px;">ACTOR</th>
                  <th style="padding:14px 18px; font-weight:700; font-size:11px;">MODULE</th>
                  <th style="padding:14px 18px; font-weight:700; font-size:11px;">TARGET ENTITY</th>
                  <th style="padding:14px 18px; font-weight:700; font-size:11px;">DETAILS</th>
                </tr>
              </thead>
              <tbody id="audit-table-body">
                <tr id="audit-spinner-row">
                  <td colspan="7" style="padding:48px 24px; text-align:center;">
                    <span class="material-symbols-outlined" style="font-size:32px; animation:spin 1s linear infinite;">sync</span>
                    <div style="margin-top:8px;">Loading logs...</div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>

    <!-- Detail expand modal -->
    <div id="audit-detail-modal" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.65); backdrop-filter:blur(4px); z-index:9999; align-items:center; justify-content:center;">
      <div style="background:var(--color-surface-container); border-radius:16px; padding:28px; max-width:600px; width:90%; box-shadow:0 24px 80px rgba(0,0,0,0.5); position:relative;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
          <span style="font-weight:800; font-size:16px;">Event Details</span>
          <button id="audit-detail-close" style="background:none; border:none; cursor:pointer; color:var(--color-on-surface); font-size:24px; line-height:1;">✕</button>
        </div>
        <pre id="audit-detail-body" style="font-size:13px; white-space:pre-wrap; word-break:break-all; color:var(--color-on-surface-variant); max-height:500px; overflow-y:auto; background:var(--color-surface-container-low); padding:16px; border-radius:12px;"></pre>
      </div>
    </div>
  `;

  const actionBadges = {
    REFUND: { class: 'chip chip--cancelled' },
    FAILED_LOGIN: { class: 'chip chip--cancelled' },
    VOID: { class: 'chip chip--cancelled' },
    DISCOUNT: { class: 'chip chip--walk-in' },
    PAYMENT: { class: 'chip chip--ready' },
    ORDER_CREATED: { class: 'chip chip--ready' },
    ORDER_APPENDED: { class: 'chip chip--ready' },
    RECEIPT_REPRINT: { class: 'chip chip--exclusive' },
    PRICE_OVERRIDE: { class: 'chip chip--exclusive' },
    INVENTORY_ADJUSTMENT: { class: 'chip chip--exclusive' },
    INVENTORY_SPOILAGE: { class: 'chip chip--exclusive' },
    INVENTORY_DELETED: { class: 'chip chip--cancelled' },
    STAFF_CREATED: { class: 'chip chip--preparing' },
    STAFF_UPDATED: { class: 'chip chip--preparing' },
    STAFF_DELETED: { class: 'chip chip--cancelled' },
    CLOCK_IN: { class: 'chip chip--ready' },
    CLOCK_OUT: { class: 'chip chip--raw' },
    KDS_STATUS_UPDATE: { class: 'chip chip--raw' },
    SETTINGS_CHANGED: { class: 'chip chip--preparing' },
    TABLE_LOCKED: { class: 'chip chip--cancelled' },
    TABLE_UNLOCKED: { class: 'chip chip--ready' },
    LOGIN: { class: 'chip chip--raw' },
  };

  function humanizeDetails(action, rawDetails) {
    if (!rawDetails) return 'System action executed';
    try {
      const p = JSON.parse(rawDetails);
      switch (action) {
        case 'PAYMENT':
          return `Processed ${p.method || 'Payment'}: ₦${(p.amount || 0).toLocaleString('en', { minimumFractionDigits: 2 })} for order ${p.order_id || ''}`;
        case 'REFUND':
          return `Refund issued by ${p.manager || 'Manager'} — Tx ${p.tx_id || ''}`;
        case 'DISCOUNT':
          return `${p.discountValue ? '₦' + Number(p.discountValue).toLocaleString('en', { minimumFractionDigits: 2 }) : ''} ${p.discountType || ''} discount on order ${p.order_id || p.tx_id || ''}`;
        case 'VOID':
          if (p.name) return `Voided ${p.quantity}× ${p.name} from order ${p.order_id}`;
          return `Voided order ${p.order_id}${p.reason ? ' — ' + p.reason : ''}`;
        case 'STAFF_CREATED':
          return `Created new staff member: ${p.name} (${p.role}).`;
        case 'STAFF_UPDATED':
          return p.new_role ? `Updated staff role to ${p.new_role}.` : `Updated staff details.`;
        case 'STAFF_DELETED':
          return `Removed staff record (ID: ${p.target_user_id}).`;
        case 'SETTINGS_CHANGED':
          const keys = Array.isArray(p.keys) ? p.keys.join(', ') : 'system settings';
          return `Modified ${keys} within the ${p.target_entity || 'configuration module'}.`;
        case 'ORDER_CREATED':
          return `Created new order ${p.order_id || ''}.`;
        case 'CLOCK_IN':
          return `Clocked in for shift.`;
        case 'CLOCK_OUT':
          return `Clocked out of shift.`;
        case 'LOGIN':
          return `User logged into the system.`;
        default:
          if (typeof p === 'object' && !Array.isArray(p)) {
            const pairs = Object.entries(p).filter(([k, v]) => k !== 'module' && k !== 'target_entity');
            if (pairs.length > 0) {
              return `Action performed: ` + pairs.map(([k, v]) => `${k.replace(/_/g, ' ')} was set to ${v}`).join(', ') + '.';
            }
            return `Action performed on ${p.target_entity || 'system entity'}.`;
          }
      }
    } catch (e) { }
    return rawDetails;
  }

  function extractModuleAndTarget(action, rawDetails) {
    let mod = 'System';
    let target = 'System';
    try {
      const p = JSON.parse(rawDetails || '{}');
      if (p.module) mod = p.module;
      else if (['PAYMENT', 'REFUND', 'RECEIPT_REPRINT'].includes(action)) {
        mod = 'Orders [Transactions]';
      } else if (['ORDER_CREATED', 'ORDER_APPENDED', 'DISCOUNT', 'VOID', 'PRICE_OVERRIDE'].includes(action)) {
        mod = 'Orders [POS]';
      } else if (['INVENTORY_ADJUSTMENT', 'INVENTORY_SPOILAGE', 'INVENTORY_DELETED'].includes(action)) {
        mod = 'Inventory [Inventory]';
      } else if (['STAFF_CREATED', 'STAFF_UPDATED', 'STAFF_DELETED', 'CLOCK_IN', 'CLOCK_OUT', 'LOGIN', 'FAILED_LOGIN'].includes(action)) {
        mod = 'System [Staff]';
      } else if (action === 'SETTINGS_CHANGED') {
        mod = 'System [Settings]';
      } else if (['TABLE_LOCKED', 'TABLE_UNLOCKED'].includes(action)) {
        mod = 'System [Tables]';
      } else if (action === 'KDS_STATUS_UPDATE') {
        mod = 'System [KDS]';
      }

      if (p.target_entity) {
        target = p.target_entity;
      } else if (mod.includes('Orders')) {
        target = p.order_id ? 'Order ' + p.order_id : (p.tx_id ? 'Tx ' + p.tx_id : 'Order');
      } else if (mod.includes('Inventory')) {
        target = p.name ? 'Item: ' + p.name : (p.itemId ? 'Item: ' + p.itemId : 'Inventory Item');
      } else if (mod.includes('Staff')) {
        target = p.name ? 'Staff: ' + p.name : (p.target_user_id ? 'Staff: ' + p.target_user_id : (p.staff_id ? 'Staff: ' + p.staff_id : 'Staff Member'));
      } else if (mod.includes('Settings')) {
        target = p.keys ? 'Config Keys: ' + p.keys.join(',') : 'Global POS Config';
      } else if (mod.includes('Tables')) {
        target = p.table_id ? 'Table ' + p.table_id : 'Table';
      } else if (mod.includes('Auth')) {
        target = p.user_id ? 'User ID: ' + p.user_id : (p.username ? 'User: ' + p.username : 'User');
      } else if (mod.includes('KDS')) {
        target = p.order_id ? 'Ticket ' + p.order_id : 'Ticket';
      }
    } catch (e) { }
    return { mod, target };
  }

  function renderRows(logs) {
    const tbody = container.querySelector('#audit-table-body');
    if (!tbody) return;
    if (!logs || logs.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="padding:48px 24px; text-align:center; color:var(--color-on-surface-variant);">No matching events found.</td></tr>`;
      return;
    }
    let html = '';
    for (const log of logs) {
      const action = log?.action || 'OVERRIDE';
      const rawDetail = log?.details || log?.context || '';
      const niceDetail = humanizeDetails(action, rawDetail);
      const { mod, target } = extractModuleAndTarget(action, rawDetail);
      const actorName = log?.user_name || log?.manager_name || 'System';
      const b = actionBadges[action] || { class: 'chip chip--raw' };
      const ts = log?.timestamp && !String(log.timestamp).startsWith('0001')
        ? new Date(log.timestamp).toLocaleString('en-US', { hour12: false }) : 'N/A';

      const isSecurityAlert = ['VOID', 'REFUND', 'FAILED_LOGIN', 'STAFF_DELETED', 'INVENTORY_DELETED', 'RECEIPT_REPRINT', 'PRICE_OVERRIDE'].includes(action);
      html += `
        <tr ${isSecurityAlert ? 'data-is-alert="true"' : ''} style="border-bottom:1px solid var(--color-surface-container-high); transition: background-color 0.5s;">
          <td style="padding:12px 18px; font-size:12px; color:var(--color-on-surface-variant);">${ts}</td>
          <td style="padding:12px 18px;">
            <span class="${b.class}" style="display:inline-flex; align-items:center; padding:3px 8px; border-radius:6px; font-size:11px; font-weight:800; border:none;">
              ${b.icon || ''}${action.replace(/_/g, ' ')}
            </span>
          </td>
          <td style="padding:12px 18px; font-size:12px;">${log?.workspace_id || 'SYSTEM'}</td>
          <td style="padding:12px 18px; font-weight:700;">${actorName}</td>
          <td style="padding:12px 18px;">${mod}</td>
          <td class="audit-target-cell" style="padding:12px 18px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:0; cursor:pointer;" title="Click to expand">${target}</td>
          <td style="padding:12px 18px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:0; cursor:pointer; color:var(--color-on-surface-variant);" 
              title="Click to view full details"
              data-nice="${encodeURIComponent(niceDetail)}"
              class="audit-detail-cell">${niceDetail}</td>
        </tr>
      `;
    }
    tbody.innerHTML = html;

    tbody.querySelectorAll('.audit-detail-cell').forEach(cell => {
      cell.addEventListener('click', () => {
        const modal = document.getElementById('audit-detail-modal');
        const body = document.getElementById('audit-detail-body');
        if (!modal || !body) return;
        const niceText = decodeURIComponent(cell.dataset.nice || '');
        body.innerHTML = '';
        const pTag = document.createElement('p');
        pTag.style.fontFamily = 'var(--font-sans)';
        pTag.style.fontSize = '15px';
        pTag.style.lineHeight = '1.6';
        pTag.style.color = 'var(--color-on-surface)';
        pTag.textContent = niceText || '(no details)';
        body.appendChild(pTag);
        modal.style.display = 'flex';
      });
    });

    tbody.querySelectorAll('.audit-target-cell').forEach(cell => {
      cell.addEventListener('click', () => {
        const isNormal = cell.style.whiteSpace === 'normal';
        cell.style.whiteSpace = isNormal ? 'nowrap' : 'normal';
        cell.style.wordBreak = isNormal ? 'normal' : 'break-all';
      });
    });
  }

  try {
    const response = await fetch('/api/v1/overrides?limit=200', {
      headers: { 'Authorization': 'Bearer ' + (safeGetStorage('rms_auth_token') || '') }
    });
    if (!response.ok) throw new Error(`API Error: ${response.status}`);
    const rawLogs = await response.json();
    const allLogs = Array.isArray(rawLogs) ? rawLogs : (rawLogs?.data || rawLogs?.logs || []);

    allLogs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    let securityAlerts = 0;
    const uniqueActors = new Set();
    const uniqueActions = new Set();
    for (const log of allLogs) {
      const action = log?.action || 'OVERRIDE';
      if (['VOID', 'REFUND', 'FAILED_LOGIN', 'STAFF_DELETED', 'INVENTORY_DELETED', 'RECEIPT_REPRINT', 'PRICE_OVERRIDE'].includes(action)) securityAlerts++;
      uniqueActors.add(log?.user_name || log?.manager_name || 'System');
      uniqueActions.add(action);
    }

    const totalEl = container.querySelector('#stat-total');
    const alertsEl = container.querySelector('#stat-alerts');
    const actorsEl = container.querySelector('#stat-actors');
    const realTotal = (rawLogs && typeof rawLogs === 'object' && rawLogs.total !== undefined) ? rawLogs.total : allLogs.length;
    if (totalEl) totalEl.textContent = realTotal;
    if (alertsEl) alertsEl.textContent = securityAlerts;
    if (actorsEl) actorsEl.textContent = uniqueActors.size;

    const securityAlertsCard = container.querySelector('#card-security-alerts');
    if (securityAlertsCard) {
      securityAlertsCard.addEventListener('click', () => {
        const unviewedAlertRows = container.querySelectorAll('tr[data-is-alert="true"]:not(.viewed-alert)');
        if (unviewedAlertRows.length === 0) {
          showToast('No new security alerts to view', 'info');
          return;
        }

        const targetRow = unviewedAlertRows[0];
        targetRow.scrollIntoView({ behavior: 'smooth', block: 'center' });

        targetRow.classList.add('viewed-alert');

        const originalBg = targetRow.style.backgroundColor;
        targetRow.style.backgroundColor = 'rgba(255, 183, 3, 0.3)';
        setTimeout(() => {
          targetRow.style.backgroundColor = originalBg || 'transparent';
        }, 1500);

        if (alertsEl) {
          let currentCount = parseInt(alertsEl.textContent, 10);
          if (!isNaN(currentCount) && currentCount > 0) {
            alertsEl.textContent = currentCount - 1;
          }
        }
      });
    }

    const chipBar = container.querySelector('#audit-chip-bar');
    if (chipBar) {
      let activeFilter = 'ALL';
      const chipStyle = (active) => `cursor:pointer; padding:6px 14px; border-radius:99px; font-size:11px; font-weight:700; border:none; transition:all 0.2s; ${active ? 'background:var(--color-primary); color:var(--color-on-primary);' : 'background:var(--color-surface-container-high); color:var(--color-on-surface-variant);'}`;

      const buildChips = () => {
        const chips = ['ALL', ...Array.from(uniqueActions).sort()];
        chipBar.innerHTML = chips.map(a =>
          `<button class="audit-chip" data-action="${a}" style="${chipStyle(a === activeFilter)}">${a.replace(/_/g, ' ')}</button>`
        ).join('');
        chipBar.querySelectorAll('.audit-chip').forEach(btn => {
          btn.addEventListener('click', () => {
            activeFilter = btn.dataset.action;
            buildChips();
            applyFilters();
          });
        });
      };

      const searchInput = container.querySelector('#audit-search-input');
      const applyFilters = () => {
        const q = (searchInput?.value || '').toLowerCase().trim();
        const filtered = allLogs.filter(log => {
          const matchAction = activeFilter === 'ALL' || log?.action === activeFilter;
          if (!matchAction) return false;
          if (!q) return true;
          return [log?.action, log?.workspace_id, log?.user_name, log?.manager_name, log?.details, log?.context, log?.operator_name]
            .some(f => f && String(f).toLowerCase().includes(q));
        });
        renderRows(filtered);
      };

      if (searchInput) {
        searchInput.addEventListener('input', applyFilters);
      }

      buildChips();
      renderRows(allLogs);

      const btnClearLogs = container.querySelector('#btn-clear-logs');
      if (btnClearLogs) {
        btnClearLogs.addEventListener('click', () => {
          requestManagerApproval({
            action: 'SECURITY_OVERRIDE',
            title: 'Clear Audit Logs',
            details: 'This will permanently delete all audit logs. Superadmin PIN required.',
            onApproved: async (managerData) => {
              if (managerData.manager.role !== 'SUPERADMIN') {
                showToast('Only Superadmin can clear logs', 'error');
                return;
              }
              try {
                const res = await fetch('/api/v1/audit/logs', {
                  method: 'DELETE',
                  headers: {
                    'Authorization': `Bearer ${getToken()}`,
                    'Content-Type': 'application/json'
                  }
                });
                if (!res.ok) throw new Error('Failed to clear logs');

                showToast('Audit logs cleared', 'success');
                allLogs.length = 0;
                renderRows([]);

                if (totalEl) totalEl.textContent = '0';
                if (alertsEl) alertsEl.textContent = '0';
                if (actorsEl) actorsEl.textContent = '0';

                buildChips();
              } catch (err) {
                showToast(err.message, 'error');
              }
            }
          });
        });
      }
    }

  } catch (err) {
    console.error('Audit logs error:', err);
    const tbody = container.querySelector('#audit-table-body');
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="6" style="padding:48px 24px; text-align:center; color:#EF4444;">Error loading logs: ${err.message}</td></tr>`;
    }
  } finally {
    const spinnerRow = container.querySelector('#audit-spinner-row');
    if (spinnerRow) spinnerRow.remove();
  }

  const closeBtn = container.querySelector('#audit-detail-close');
  const modal = document.getElementById('audit-detail-modal');
  if (closeBtn && modal) {
    closeBtn.addEventListener('click', () => { modal.style.display = 'none'; });
    modal.addEventListener('click', (e) => { if (e.target === modal) modal.style.display = 'none'; });
  }
}





/* ──────────────────────────────────────────────────────────────────────────
   TAB: Z-REPORTS
   ────────────────────────────────────────────────────────────────────────── */
async function renderZReportsTab(container) {
  container.innerHTML = `<div style="padding: 24px; text-align: center;"><div class="spinner"></div><p>Loading Shift Audits...</p></div>`;

  try {
    const workspaceID = getWorkspaceId() || 'ALL';
    const reports = await api.get(`/audit/z-reports?workspace_id=${workspaceID}`);

    if (!reports || reports.length === 0) {
      container.innerHTML = `<div style="padding:48px; text-align:center; color:var(--color-on-surface-variant);"><span class="material-symbols-outlined" style="font-size:48px; margin-bottom:16px;">receipt_long</span><h3 class="text-headline-md">No Shift Audits Found</h3><p>Closed shift Z-Reports appear here.</p></div>`;
      return;
    }

    // Inject workspaceID so print tools can load the correct business name
    reports.forEach(r => r.workspaceId = r.workspaceId || workspaceID);

    let html = `
      <div style="padding: 24px;">
        <h2 class="text-headline-md mb-4">Shift Audits (Z-Reports)</h2>
        <div style="overflow-x:auto; background:var(--color-surface-container); border-radius:12px; border:1px solid var(--color-surface-container-high);">
          <table class="table" style="width:100%; border-collapse:collapse; font-size:13px; text-align:left; min-width:1000px;">
            <thead>
              <tr style="border-bottom:1px solid var(--color-surface-container-high); text-align:left; background:var(--color-surface-container-lowest);">
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Report #</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Shift Date</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Submitted At</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Cashier</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Approved By</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Opening Float</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Gross Sales</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Net Sales</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Expected Cash</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Actual Cash</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Variance</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Status</th>
                <th style="padding:14px 18px; font-weight:700; font-size:11px; text-transform:uppercase;">Action</th>
              </tr>
            </thead>
            <tbody>
    `;

    reports.forEach(r => {
      const isShort = r.varianceStatus === 'SHORT';
      const isOver = r.varianceStatus === 'OVER';
      let statusBg, statusColor, statusBorder, statusIcon;
      if (isShort) {
        statusBg = 'rgba(239, 68, 68, 0.16)';
        statusColor = '#F87171';
        statusBorder = 'rgba(239, 68, 68, 0.4)';
        statusIcon = 'trending_down';
      } else if (isOver) {
        statusBg = 'rgba(255, 184, 0, 0.16)';
        statusColor = '#FFB703';
        statusBorder = 'rgba(255, 184, 0, 0.4)';
        statusIcon = 'trending_up';
      } else {
        statusBg = 'rgba(74, 207, 142, 0.16)';
        statusColor = '#4ACF8E';
        statusBorder = 'rgba(74, 207, 142, 0.4)';
        statusIcon = 'check_circle';
      }
      const varColor = isShort ? '#F87171' : isOver ? '#FFB703' : '#4ACF8E';

      html += `
        <tr style="border-bottom:1px solid var(--color-surface-container-high); transition:background 0.2s;" onmouseover="this.style.background='var(--color-surface-container-highest)'" onmouseout="this.style.background='transparent'">
          <td style="padding:14px 18px; font-weight:700; font-family:var(--font-mono);">Z-${r.reportNumber}</td>
          <td style="padding:14px 18px; color:var(--color-on-surface-variant);">${r.openedAt ? new Date(r.openedAt).toLocaleString() : '—'}</td>
          <td style="padding:14px 18px; color:var(--color-on-surface); font-weight:600;">${r.closedAt ? new Date(r.closedAt).toLocaleString() : '—'}</td>
          <td style="padding:14px 18px;">${r.cashierName}</td>
          <td style="padding:14px 18px;">${r.managerName}</td>
          <td style="padding:14px 18px; font-family:var(--font-mono); font-weight:600; color:#FFB703;">${formatCurrency(r.openingFloat || 0)}</td>
          <td style="padding:14px 18px; font-family:var(--font-mono);">${formatCurrency(r.grossSales)}</td>
          <td style="padding:14px 18px; font-family:var(--font-mono);">${formatCurrency(r.netSales)}</td>
          <td style="padding:14px 18px; font-family:var(--font-mono);">${formatCurrency(r.expectedCash)}</td>
          <td style="padding:14px 18px; font-family:var(--font-mono);">${formatCurrency(r.actualCash)}</td>
          <td style="padding:14px 18px; font-family:var(--font-mono); color:${varColor}; font-weight:600;">${r.variance > 0 ? '+' : ''}${formatCurrency(r.variance)}</td>
          <td style="padding:14px 18px;">
            <span style="background:${statusBg}; color:${statusColor}; border:1px solid ${statusBorder}; font-weight:700; font-size:11px; padding:4px 10px; border-radius:6px; display:inline-flex; align-items:center; gap:5px; letter-spacing:0.04em;">
              <span class="material-symbols-outlined" style="font-size:13px;">${statusIcon}</span>
              ${r.varianceStatus || 'BALANCED'}
            </span>
          </td>
          <td style="padding:14px 18px; display:flex; gap:8px; align-items:center;">
            <button class="btn btn-secondary js-view-zreport" data-z-id="${r.id}" style="padding:4px 10px; min-height:30px; font-size:12px; gap:4px;">
              <span class="material-symbols-outlined" style="font-size:15px;">visibility</span> View
            </button>
            <button class="btn btn-secondary js-reprint-zreport" data-z-id="${r.id}" style="padding:4px 10px; min-height:30px; font-size:12px; gap:4px;">
              <span class="material-symbols-outlined" style="font-size:15px;">print</span> Print
            </button>
            <button class="btn js-delete-zreport" data-z-id="${r.id}" data-report-no="${r.reportNumber}" style="padding:4px 10px; min-height:30px; font-size:12px; gap:4px; background:rgba(239,68,68,0.12); color:#F87171; border:1px solid rgba(239,68,68,0.3); border-radius:var(--radius-md); cursor:pointer; transition:all 0.15s ease;" onmouseover="this.style.background='rgba(239,68,68,0.24)'" onmouseout="this.style.background='rgba(239,68,68,0.12)'">
              <span class="material-symbols-outlined" style="font-size:15px;">delete</span> Delete
            </button>
          </td>
        </tr>
      `;
    });

    html += `</tbody></table></div></div>`;
    container.innerHTML = html;

    // Bind view events
    container.querySelectorAll('.js-view-zreport').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.zId;
        const rep = reports.find(x => x.id === id);
        if (rep) {
          try {
            const rp = await import('../receiptPrinter.js');
            const html = await rp.printZReport({ ...rep, _returnHtmlOnly: true });
            if (html) {
              const w = window.open('', '_blank', 'width=400,height=800,menubar=no,toolbar=no,location=no');
              w.document.write(html);
              w.document.close();
            } else {
              // Fallback
              const dataStr = JSON.stringify(rep, null, 2);
              const w = window.open('', '_blank', 'width=500,height=800,menubar=no,toolbar=no,location=no');
              w.document.write('<pre style="font-family: monospace; font-size: 14px;">' + dataStr + '</pre>');
              w.document.close();
            }
          } catch(e) { console.error(e); }
        }
      });
    });

    // Bind reprint events
    container.querySelectorAll('.js-reprint-zreport').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.zId;
        const rep = reports.find(x => x.id === id);
        if (rep) {
          try {
            const rp = await import('../receiptPrinter.js');
            rp.printZReport && rp.printZReport(rep);
            showToast('Reprinting Z-Report...', 'info');
          } catch(e) { console.error(e); }
        }
      });
    });

    // Bind delete events
    container.querySelectorAll('.js-delete-zreport').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.zId;
        const reportNo = btn.dataset.reportNo;
        const ok = await showConfirm(
          `Delete Z-Report #Z-${reportNo}?`,
          btn,
          { danger: true, okLabel: 'Delete' }
        );
        if (!ok) return;

        try {
          btn.disabled = true;
          btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:14px; animation:spin 1s linear infinite;">progress_activity</span>';
          await api.delete('/audit/z-reports/' + encodeURIComponent(id));
          showToast(`Z-Report #Z-${reportNo} deleted`, 'success');
          renderZReportsTab(container).catch(e => console.error(e));
        } catch (err) {
          console.error('Failed to delete Z-Report:', err);
          showToast(`Failed to delete Z-Report: ${err.message || err}`, 'error');
          btn.disabled = false;
          btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:15px;">delete</span> Delete';
        }
      });
    });

  } catch (err) {
    console.error('Z-Reports fetch error:', err);
    container.innerHTML = `<div style="padding:24px; color:var(--color-error);">Failed to load Z-Reports.</div>`;
  }
}
