/**
 * screens/superadmin-dashboard.js — Super Admin Consolidated Business Dashboard
 *
 * Shows combined operational/financial data across Restaurant and Bar & Grill.
 * Provides per-workspace breakdown and consolidated KPIs.
 *
 * IMPORTANT: This is a separate route/screen for Super Admin only.
 * Accessed via #/superadmin-dashboard
 */

import { getToken } from '../auth.js';
import { showToast } from '../main.js';
import { formatCurrency } from '../formatCurrency.js';

const SA_DASH_CACHE_KEY = 'rms_sa_consolidated_cache';

function getCachedConsolidated() {
  try {
    const raw = sessionStorage.getItem(SA_DASH_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

export function mountSuperAdminDashboard(el) {
  const cached = getCachedConsolidated();

  el.innerHTML = `
    <div class="screen sa-dash-shell" style="width:100%; height:100%; display:flex; flex-direction:column; background:var(--color-surface); overflow-y:auto;">
      <!-- Header -->
      <header class="sa-dash-header" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; padding:20px 28px; border-bottom:1px solid var(--color-surface-container-high);">
        <div>
          <div style="display:flex; align-items:center; gap:10px;">
            <span class="material-symbols-outlined text-primary" style="font-size:32px;">admin_panel_settings</span>
            <h1 class="text-headline-xl text-on-surface">Consolidated Dashboard</h1>
          </div>
          <p class="text-body-sm text-on-surface-variant mt-1">Combined metrics across all workspaces.</p>
        </div>
        <div style="display:flex; align-items:center; gap:12px;">
          <span class="chip" style="background:rgba(183,196,255,0.15); color:#B7C4FF; font-size:11px; padding:6px 12px;">
            <span class="material-symbols-outlined" style="font-size:14px;">admin_panel_settings</span> Super Admin
          </span>
        </div>
      </header>

      <!-- Main Content -->
      <div class="sa-dash-body" style="flex:1; padding:24px 28px; display:flex; flex-direction:column; gap:24px;">
        <!-- Loading State -->
        <div id="sa-dashboard-loading" style="display:${cached ? 'none' : 'flex'}; align-items:center; justify-content:center; flex:1;">
          <div style="display:flex; flex-direction:column; align-items:center; gap:16px;">
            <span class="material-symbols-outlined" style="font-size:48px; animation:spin 1s linear infinite; color:var(--color-on-surface-variant);">analytics</span>
            <div class="text-body-md text-on-surface-variant">Loading consolidated data...</div>
          </div>
        </div>

        <!-- Dashboard Content -->
        <div id="sa-dashboard-content" style="display:${cached ? 'flex' : 'none'}; flex-direction:column; gap:24px;">
          <!-- Combined KPIs Row -->
          <section class="dash-kpi-grid" style="display:grid; grid-template-columns:repeat(4, 1fr); gap:20px;">
            <div class="stat-card">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px;">
                <span class="stat-card__label">Combined Revenue</span>
                <span class="material-symbols-outlined" style="background:rgba(255,184,0,0.1);padding:6px;border-radius:6px;font-size:20px;color:var(--color-primary-container);">account_balance_wallet</span>
              </div>
              <div class="stat-card__value" id="sa-combined-revenue">—</div>
            </div>
            <div class="stat-card">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px;">
                <span class="stat-card__label">Combined Orders</span>
                <span class="material-symbols-outlined" style="background:var(--color-surface-bright);padding:6px;border-radius:6px;font-size:20px;color:var(--color-on-surface-variant);">receipt_long</span>
              </div>
              <div class="stat-card__value" id="sa-combined-orders">—</div>
            </div>
            <div class="stat-card">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px;">
                <span class="stat-card__label">Avg Order Value</span>
                <span class="material-symbols-outlined" style="background:var(--color-surface-bright);padding:6px;border-radius:6px;font-size:20px;color:var(--color-on-surface-variant);">point_of_sale</span>
              </div>
              <div class="stat-card__value" id="sa-combined-aov">—</div>
            </div>
            <div class="stat-card">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px;">
                <span class="stat-card__label">Total Payments</span>
                <span class="material-symbols-outlined" style="background:rgba(75,220,161,0.1);padding:6px;border-radius:6px;font-size:20px;color:var(--color-tertiary-container);">payment</span>
              </div>
              <div class="stat-card__value" id="sa-combined-payments" style="color:var(--color-tertiary-container);">—</div>
            </div>
          </section>

          <!-- Per-Workspace Breakdowns -->
          <section class="dash-grid-2" style="display:grid; grid-template-columns:1fr 1fr; gap:20px;">
            <!-- Restaurant Breakdown -->
            <div class="card" style="background:var(--color-surface); border-radius:16px; padding:24px; border-left:4px solid #4BDCA1;">
              <div style="display:flex; align-items:center; gap:10px; margin-bottom:20px;">
                <span class="material-symbols-outlined" style="font-size:24px; color:#4BDCA1;">restaurant</span>
                <h3 class="text-headline-sm text-on-surface">Restaurant</h3>
                <span class="chip" style="background:rgba(75,220,161,0.15); color:#4BDCA1; font-size:10px;">WS-01</span>
              </div>
              <div style="display:grid; grid-template-columns:repeat(2, 1fr); gap:16px; margin-bottom:20px;">
                <div style="background:var(--color-surface-container-low); border-radius:12px; padding:16px; border:1px solid var(--color-surface-container-high);">
                  <div class="text-label-md text-on-surface-variant" style="margin-bottom:8px;">Revenue</div>
                  <div style="font-family:var(--font-mono); font-size:24px; font-weight:700; color:var(--color-on-surface);" id="sa-restaurant-revenue">—</div>
                </div>
                <div style="background:var(--color-surface-container-low); border-radius:12px; padding:16px; border:1px solid var(--color-surface-container-high);">
                  <div class="text-label-md text-on-surface-variant" style="margin-bottom:8px;">Orders</div>
                  <div style="font-family:var(--font-mono); font-size:24px; font-weight:700; color:var(--color-on-surface);" id="sa-restaurant-orders">—</div>
                </div>
                <div style="background:var(--color-surface-container-low); border-radius:12px; padding:16px; border:1px solid var(--color-surface-container-high);">
                  <div class="text-label-md text-on-surface-variant" style="margin-bottom:8px;">Avg Order</div>
                  <div style="font-family:var(--font-mono); font-size:24px; font-weight:700; color:var(--color-primary-container);" id="sa-restaurant-aov">—</div>
                </div>
                <div style="background:var(--color-surface-container-low); border-radius:12px; padding:16px; border:1px solid var(--color-surface-container-high);">
                  <div class="text-label-md text-on-surface-variant" style="margin-bottom:8px;">Payments</div>
                  <div style="font-family:var(--font-mono); font-size:24px; font-weight:700; color:var(--color-tertiary-container);" id="sa-restaurant-payments">—</div>
                </div>
              </div>
              <!-- Restaurant vs Combined comparison -->
              <div style="background:var(--color-surface-container-low); border-radius:12px; padding:16px; border:1px solid var(--color-surface-container-high);">
                <div class="text-label-md text-on-surface-variant" style="margin-bottom:8px;">Share of Combined Revenue</div>
                <div style="display:flex; align-items:center; gap:12px;">
                  <div style="flex:1; height:8px; background:var(--color-surface-container-high); border-radius:4px; overflow:hidden;">
                    <div id="sa-restaurant-share-bar" style="height:100%; background:#4BDCA1; border-radius:4px; transition:width 0.3s ease;"></div>
                  </div>
                  <span class="text-label-md text-on-surface-variant" id="sa-restaurant-share-pct" style="font-family:var(--font-mono);">—</span>
                </div>
              </div>
            </div>

            <!-- Bar & Grill Breakdown -->
            <div class="card" style="background:var(--color-surface); border-radius:16px; padding:24px; border-left:4px solid #FFB703;">
              <div style="display:flex; align-items:center; gap:10px; margin-bottom:20px;">
                <span class="material-symbols-outlined" style="font-size:24px; color:#FFB703;">local_bar</span>
                <h3 class="text-headline-sm text-on-surface">Bar &amp; Grill</h3>
                <span class="chip" style="background:rgba(255,184,0,0.15); color:#FFB703; font-size:10px;">WS-02</span>
              </div>
              <div style="display:grid; grid-template-columns:repeat(2, 1fr); gap:16px; margin-bottom:20px;">
                <div style="background:var(--color-surface-container-low); border-radius:12px; padding:16px; border:1px solid var(--color-surface-container-high);">
                  <div class="text-label-md text-on-surface-variant" style="margin-bottom:8px;">Revenue</div>
                  <div style="font-family:var(--font-mono); font-size:24px; font-weight:700; color:var(--color-on-surface);" id="sa-barGrill-revenue">—</div>
                </div>
                <div style="background:var(--color-surface-container-low); border-radius:12px; padding:16px; border:1px solid var(--color-surface-container-high);">
                  <div class="text-label-md text-on-surface-variant" style="margin-bottom:8px;">Orders</div>
                  <div style="font-family:var(--font-mono); font-size:24px; font-weight:700; color:var(--color-on-surface);" id="sa-barGrill-orders">—</div>
                </div>
                <div style="background:var(--color-surface-container-low); border-radius:12px; padding:16px; border:1px solid var(--color-surface-container-high);">
                  <div class="text-label-md text-on-surface-variant" style="margin-bottom:8px;">Avg Order</div>
                  <div style="font-family:var(--font-mono); font-size:24px; font-weight:700; color:var(--color-primary-container);" id="sa-barGrill-aov">—</div>
                </div>
                <div style="background:var(--color-surface-container-low); border-radius:12px; padding:16px; border:1px solid var(--color-surface-container-high);">
                  <div class="text-label-md text-on-surface-variant" style="margin-bottom:8px;">Payments</div>
                  <div style="font-family:var(--font-mono); font-size:24px; font-weight:700; color:var(--color-tertiary-container);" id="sa-barGrill-payments">—</div>
                </div>
              </div>
              <!-- Bar & Grill vs Combined comparison -->
              <div style="background:var(--color-surface-container-low); border-radius:12px; padding:16px; border:1px solid var(--color-surface-container-high);">
                <div class="text-label-md text-on-surface-variant" style="margin-bottom:8px;">Share of Combined Revenue</div>
                <div style="display:flex; align-items:center; gap:12px;">
                  <div style="flex:1; height:8px; background:var(--color-surface-container-high); border-radius:4px; overflow:hidden;">
                    <div id="sa-barGrill-share-bar" style="height:100%; background:#FFB703; border-radius:4px; transition:width 0.3s ease;"></div>
                  </div>
                  <span class="text-label-md text-on-surface-variant" id="sa-barGrill-share-pct" style="font-family:var(--font-mono);">—</span>
                </div>
              </div>
            </div>
          </section>

          <!-- Settlement Attribution Note -->
          <div class="card" style="background:rgba(183,196,255,0.1); border:1px solid rgba(183,196,255,0.3); border-radius:12px; padding:16px 20px;">
            <div style="display:flex; align-items:flex-start; gap:12px;">
              <span class="material-symbols-outlined" style="font-size:20px; color:#B7C4FF; flex-shrink:0; margin-top:2px;">info</span>
              <div>
                <div class="text-body-sm text-on-surface" style="font-weight:600; margin-bottom:4px;">Settlement Ownership Model</div>
                <div class="text-body-sm text-on-surface-variant" style="line-height:1.5;">
                  Revenue is attributed to the originating workspace. Kitchen fulfillment is shared across workspaces.
                </div>
              </div>
            </div>
          </div>

          <!-- Last Updated -->
          <div style="text-align:right; padding:8px 28px; color:var(--color-on-surface-variant); font-size:11px; font-family:var(--font-mono);">
            <span id="sa-last-updated">Refreshing...</span>
          </div>
        </div>
      </div>
    </div>
  `;

  if (cached) {
    renderDashboard(cached);
  }
  loadConsolidatedDashboard(Boolean(cached));
}

async function loadConsolidatedDashboard(hasCachedRender = false) {
  const loadingEl = document.getElementById('sa-dashboard-loading');
  const token = getToken();
  if (!token) {
    showToast('Session expired. Please log in again.', 'warning');
    return;
  }

  try {
    const response = await fetch('/api/v1/dashboard/consolidated', {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({ error: 'Failed to load dashboard' }));
      throw new Error(errData.error || `HTTP ${response.status}`);
    }
    const data = await response.json();
    try { sessionStorage.setItem(SA_DASH_CACHE_KEY, JSON.stringify(data)); } catch (_) {}
    renderDashboard(data);
  } catch (err) {
    if (err?.name === 'AbortError') return;
    console.error('[SuperAdminDashboard] Failed to load:', err);
    if (hasCachedRender) return; // Keep cached snapshot visible quietly
    showToast('Failed to load consolidated dashboard: ' + err.message, 'error');
    if (loadingEl) {
      loadingEl.innerHTML = `
        <div style="display:flex; flex-direction:column; align-items:center; gap:12px;">
          <span class="material-symbols-outlined" style="font-size:40px; color:#EF4444;">error</span>
          <div class="text-body-md text-error">Failed to load dashboard</div>
          <button class="btn btn-primary">Retry</button>
        </div>
      `;
      loadingEl.querySelector('button')?.addEventListener('click', () => loadConsolidatedDashboard(false));
    }
  }
}

function renderDashboard(data) {
  const loadingEl = document.getElementById('sa-dashboard-loading');
  const contentEl = document.getElementById('sa-dashboard-content');
  if (!contentEl) return;

  if (loadingEl) loadingEl.style.display = 'none';
  contentEl.style.display = 'flex';

  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };

  // Combined KPIs
  setText('sa-combined-revenue', formatCurrency(data.combined?.totalRevenue || 0));
  setText('sa-combined-orders', (data.combined?.totalOrders || 0).toLocaleString());
  setText('sa-combined-aov', formatCurrency(data.combined?.avgOrderValue || 0));
  setText('sa-combined-payments', formatCurrency(data.combined?.totalPayments || 0));

  // Restaurant breakdown
  setText('sa-restaurant-revenue', formatCurrency(data.restaurant?.revenue || 0));
  setText('sa-restaurant-orders', (data.restaurant?.orders || 0).toLocaleString());
  setText('sa-restaurant-aov', formatCurrency(data.restaurant?.avgOrder || 0));
  setText('sa-restaurant-payments', formatCurrency(data.restaurant?.payments || 0));

  // Bar & Grill breakdown
  setText('sa-barGrill-revenue', formatCurrency(data.barGrill?.revenue || 0));
  setText('sa-barGrill-orders', (data.barGrill?.orders || 0).toLocaleString());
  setText('sa-barGrill-aov', formatCurrency(data.barGrill?.avgOrder || 0));
  setText('sa-barGrill-payments', formatCurrency(data.barGrill?.payments || 0));

  // Calculate and display revenue share percentages
  const combinedRevenue = data.combined?.totalRevenue || 0;
  const restBar = document.getElementById('sa-restaurant-share-bar');
  const barBar = document.getElementById('sa-barGrill-share-bar');
  if (combinedRevenue > 0) {
    const restaurantShare = ((data.restaurant?.revenue || 0) / combinedRevenue) * 100;
    const barGrillShare = ((data.barGrill?.revenue || 0) / combinedRevenue) * 100;
    if (restBar) restBar.style.width = `${Math.min(100, restaurantShare)}%`;
    setText('sa-restaurant-share-pct', `${restaurantShare.toFixed(1)}%`);
    if (barBar) barBar.style.width = `${Math.min(100, barGrillShare)}%`;
    setText('sa-barGrill-share-pct', `${barGrillShare.toFixed(1)}%`);
  } else {
    if (restBar) restBar.style.width = '0%';
    setText('sa-restaurant-share-pct', '0%');
    if (barBar) barBar.style.width = '0%';
    setText('sa-barGrill-share-pct', '0%');
  }

  const now = new Date();
  setText('sa-last-updated', `Last updated: ${now.toLocaleString()}`);
}
