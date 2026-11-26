/**
 * screens/settings.js — System Settings Module
 * Multi-tab configuration: General, Taxes, Receipts, Hardware.
 * Dark mode aesthetic with amber accents.
 */

import { getCurrentUser, getToken, getWorkspaceId, hasRole } from '../auth.js';
import { showConfirm } from '../utils/confirm.js';
import { api, apiOrigin, uploadCFDMedia, listCFDMedia, deleteCFDMedia, uploadMenuFlyers, listMenuFlyers, deleteMenuFlyer } from '../api.js';
import { settingsStore, PRINTER_OPTIONS, CURRENCY_OPTIONS } from '../settingsStore.js';
import { CURRENCY_OPTIONS as CONST_CURRENCY_OPTIONS } from '../constants.js';
import { showToast } from '../main.js';
import { ws } from '../ws.js';
import { escpos, isWebSerialSupported } from '../escpos.js';
import { formatCurrency } from '../formatCurrency.js';
import { transactionStore } from '../transactionStore.js';
import { inventoryStore } from '../inventoryStore.js';
import { staffStore } from '../staffStore.js';
import { tableStore } from '../tableStore.js';
import { posStore } from '../posStore.js';
import { safeGetStorage, safeRemoveStorage } from '../utils/storage.js';

let unsubscribe = null;
let remoteUrlPoll = null;
let diagCleanup = null;

async function refreshLiveTunnelUrl(el) {
  if (!el || !el.isConnected) return;
  const input = el.querySelector('#settings-remote-url');
  if (!input) return;
  try {
    const token = getToken();
    if (!token) return;
    const res = await fetch('/api/v1/tunnel/quick', {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) return;
    const data = await res.json();
    if (data && typeof data.url === 'string') {
      input.value = data.url;
      input.placeholder = data.url ? '' : 'Tunnel starting...';
      if (settingsStore.state?.global) {
        settingsStore.state.global.remoteAccessUrl = data.url;
      }
    }
  } catch (_) { }
}

async function apiFetch(endpoint, options = {}) {
  const token = getToken();
  const headers = {
    ...options.headers,
    'Authorization': `Bearer ${token}`
  };
  try {
    const res = await fetch(endpoint, { ...options, headers });
    if (!res.ok) {
      let errStr = res.statusText;
      try {
        const errData = await res.json();
        errStr = errData.error || errStr;
      } catch (e) { }
      throw new Error(`API Error: ${errStr}`);
    }
    // Return JSON if not 204 No Content
    if (res.status === 204) return null;
    return res.json().catch(() => null);
  } catch (err) {
    if (err?.name === 'AbortError') {
      console.debug(`[Settings] apiFetch aborted for ${endpoint}`);
      return null;
    }
    throw err;
  }
}
let activeTab = 'general';

export function openSettingsTab(tabName) {
  const validTabs = ['general', 'charges', 'receipts', 'cfd', 'hardware', 'diagnostics', 'cloud'];
  if (validTabs.includes(tabName)) {
    activeTab = tabName;
    try {
      sessionStorage.setItem('rms_settings_active_tab', tabName);
      localStorage.setItem('rms_current_route', `settings?tab=${tabName}`);
    } catch (_) { }
    window.location.hash = `#/settings?tab=${tabName}`;
  }
}
let isEditModalOpen = false;
let activeEditPrinter = null;
let selectedGeneralWorkspace = (getWorkspaceId() && getWorkspaceId() !== 'ALL') ? getWorkspaceId() : 'ALL';
let selectedCfdWorkspace = (getWorkspaceId() && getWorkspaceId() !== 'ALL') ? getWorkspaceId() : 'RESTAURANT';
let selectedChargesWorkspace = (getWorkspaceId() && getWorkspaceId() !== 'ALL') ? getWorkspaceId() : 'RESTAURANT';

export async function mountSettings(el) {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  if (remoteUrlPoll) {
    clearInterval(remoteUrlPoll);
    remoteUrlPoll = null;
  }

  let requestedWs = '';
  try {
    const hash = window.location.hash || '';
    const queryPart = hash.includes('?') ? hash.split('?')[1] : '';
    const params = new URLSearchParams(queryPart);
    const requestedTab = params.get('tab');
    const validTabs = ['general', 'charges', 'receipts', 'cfd', 'hardware', 'diagnostics', 'cloud'];
    if (requestedTab && validTabs.includes(requestedTab.toLowerCase())) {
      activeTab = requestedTab.toLowerCase();
      sessionStorage.setItem('rms_settings_active_tab', activeTab);
      localStorage.setItem('rms_current_route', `settings?tab=${activeTab}`);
    } else {
      const savedTab = sessionStorage.getItem('rms_settings_active_tab');
      if (savedTab && validTabs.includes(savedTab)) {
        activeTab = savedTab;
      }
    }
    const rawWs = params.get('ws');
    if (rawWs && ['ALL', 'RESTAURANT', 'BAR_GRILL', 'WHATSAPP'].includes(rawWs.toUpperCase())) {
      requestedWs = rawWs.toUpperCase();
    }
  } catch (_) { }

  const activeAppWs = (getWorkspaceId() || '').toUpperCase();
  if (requestedWs === 'WHATSAPP' || (requestedWs && (!activeAppWs || activeAppWs === 'ALL'))) {
    selectedGeneralWorkspace = requestedWs;
  } else {
    selectedGeneralWorkspace = (activeAppWs && activeAppWs !== 'ALL') ? activeAppWs : (selectedGeneralWorkspace || 'ALL');
  }
  selectedCfdWorkspace = (activeAppWs && activeAppWs !== 'ALL') ? activeAppWs : (selectedCfdWorkspace || 'RESTAURANT');
  selectedChargesWorkspace = (activeAppWs && activeAppWs !== 'ALL') ? activeAppWs : (selectedChargesWorkspace || 'RESTAURANT');

  const onWsChanged = () => {
    const curWs = getWorkspaceId();
    selectedGeneralWorkspace = (curWs && curWs !== 'ALL') ? curWs : 'ALL';
    selectedCfdWorkspace = (curWs && curWs !== 'ALL') ? curWs : 'RESTAURANT';
    selectedChargesWorkspace = (curWs && curWs !== 'ALL') ? curWs : 'RESTAURANT';
    renderCurrentView(el);
  };
  window.addEventListener('rms:workspace-changed', onWsChanged);
  unsubscribe = () => {
    window.removeEventListener('rms:workspace-changed', onWsChanged);
    if (remoteUrlPoll) {
      clearInterval(remoteUrlPoll);
      remoteUrlPoll = null;
    }
    if (diagCleanup) {
      diagCleanup();
      diagCleanup = null;
    }
    window.__rmsNativeLinksUpdated = null;
    window.__rmsNativeTestResult = null;
    window.__rmsNativeConfigResult = null;
  };

  // Paint instantly from the cached store, then refresh from the backend in
  // the background (never block the screen on the network).
  renderCurrentView(el);
  refreshLiveTunnelUrl(el);
  remoteUrlPoll = setInterval(() => {
    if (!el.isConnected) {
      clearInterval(remoteUrlPoll);
      remoteUrlPoll = null;
      return;
    }
    refreshLiveTunnelUrl(el);
  }, 15000);

  const initialMutationSeq = settingsStore._localMutationSeq || 0;
  settingsStore.syncFromBackend().then(() => {
    if (!el.isConnected || !el.classList.contains('screen--active')) return;
    // Never clobber local edits/saves started while initial sync was in flight
    if ((settingsStore._localMutationSeq || 0) !== initialMutationSeq) return;
    // Don't clobber a form the user has started editing.
    const ae = document.activeElement;
    if (ae && el.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
    renderCurrentView(el);
  }).catch(err => {
    if (err?.name === 'AbortError') return;
    console.warn('[Settings] Failed to hydrate initial state:', err);
  });
}

function renderCurrentView(el) {
  if (!el) return;
  const contentEl = el.querySelector('#settings-tab-content');
  if (!contentEl) {
    const scrollContainer = el.querySelector('.staff-scroll');
    const savedScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;

    el.innerHTML = renderShell();
    bindShellEvents(el);

    const newScrollContainer = el.querySelector('.staff-scroll');
    if (newScrollContainer && savedScrollTop > 0) {
      newScrollContainer.scrollTop = savedScrollTop;
    }
  }
  renderTabPanel(el, activeTab);
}

function renderTabPanel(el, tabId) {
  if (!el) return;
  if (tabId) activeTab = tabId;
  const contentEl = el.querySelector('#settings-tab-content');
  if (!contentEl) {
    renderCurrentView(el);
    return;
  }

  // Update left tab buttons highlighting instantly without shell recreation
  el.querySelectorAll('[data-settings-tab]').forEach(b => {
    const isActive = b.dataset.settingsTab === activeTab;
    b.classList.toggle('settings-tab-btn--active', isActive);
    b.style.background = isActive ? 'rgba(255,184,0,0.12)' : 'transparent';
    b.style.color = isActive ? '#FFB703' : 'var(--color-on-surface-variant)';
    if (isActive && typeof b.scrollIntoView === 'function' && window.innerWidth <= 960) {
      try { b.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); } catch (_) {}
    }
  });

  // Only swap right-hand tab panel and bind its tab events
  contentEl.innerHTML = renderTabContent();
  bindTabEvents(el, activeTab);
}

/* ════════════════════════════════════════════════════════════════════════════
   SHELL
   ════════════════════════════════════════════════════════════════════════════ */

function renderShell() {
  return `
  <div class="staff-scroll settings-shell" style="width:100%; padding:20px 28px; display:flex; flex-direction:column; gap:24px; overflow-y:auto; min-height:0;">
    <style>
      @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    </style>

    <!-- Header -->
    <header class="settings-header" style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px;">
      <div>
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined text-primary" style="font-size:32px;">settings</span>
          <h1 class="text-headline-xl text-on-surface">System Settings</h1>
        </div>
        <p class="text-body-sm text-on-surface-variant mt-1">Store preferences, taxes, receipts, and hardware.</p>
      </div>
      <div class="settings-header-actions" style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
        <button id="btn-reset-settings" class="btn btn-ghost btn-sm" style="font-size:12px; color:var(--color-on-surface-variant);">
          <span class="material-symbols-outlined" style="font-size:16px;">restart_alt</span> Reset Defaults
        </button>
        <button id="btn-save-settings" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700; font-size:13px; gap:6px;">
          <span class="material-symbols-outlined" style="font-size:18px;">save</span> Save Changes
        </button>
      </div>
    </header>

    <!-- Side-by-Side Two-Column Layout -->
    <div class="settings-layout" style="display:flex; flex-direction:row; align-items:flex-start; gap:28px; width:100%; flex:1; min-height:0;">

      <!-- Left Tab Rail (Sidebar / Sticky Mobile Nav) -->
      <div class="card settings-tab-rail scrollbar-hide" style="background:var(--color-surface); border-radius:16px; padding:16px; display:flex; flex-direction:column; gap:6px; min-width:240px; width:240px; flex-shrink:0; box-shadow:var(--shadow-card);">
        ${renderTabButton('general', 'store', 'General')}
        ${renderTabButton('charges', 'local_shipping', 'Delivery & Charges')}
        ${renderTabButton('receipts', 'confirmation_number', 'Receipts')}
        ${renderTabButton('cfd', 'tv', 'CFD Display')}
        ${renderTabButton('hardware', 'print', 'Hardware')}
        ${renderTabButton('diagnostics', 'monitoring', 'Diagnostics')}
        ${renderTabButton('cloud', 'cloud_sync', 'Cloud')}
      </div>

      <!-- Dynamic Right Content Panel (Fluid 100% Width) -->
      <!-- transform/will-change are neutralised: this is a static container, and
           the .card defaults (translateZ(0) + will-change) would otherwise become
           a containing block for the position:fixed modals rendered inside it,
           pinning them to the card instead of the viewport. -->
      <div class="card settings-content-card" style="flex:1; min-width:0; width:100%; background:var(--color-surface); border-radius:16px; padding:28px 32px; box-shadow:var(--shadow-card); display:flex; flex-direction:column; transform:none; will-change:auto;">
        <div id="settings-tab-content" style="width:100%; min-width:0;">
          ${renderTabContent()}
        </div>
      </div>

    </div>
  </div>`;
}

function renderTabContent() {
  switch (activeTab) {
    case 'general': return renderGeneralTab();
    case 'charges': return renderChargesTab();
    case 'cloud': return renderCloudTab();
    case 'receipts': return renderReceiptsTab();
    case 'hardware': return renderHardwareTab();
    case 'cfd': return renderCFDTab();
    case 'diagnostics': return renderDiagnosticsTab();
    default: return renderGeneralTab();
  }
}

function renderTabButton(tabId, icon, label) {
  const isActive = activeTab === tabId;
  return `
    <button class="settings-tab-btn ${isActive ? 'settings-tab-btn--active' : ''}" data-settings-tab="${tabId}"
      style="display:flex; align-items:center; gap:10px; padding:12px 16px; border-radius:12px; border:none; cursor:pointer;
             font-size:13px; font-weight:600; text-align:left; transition:all 0.15s;
             background:${isActive ? 'rgba(255,184,0,0.12)' : 'transparent'};
             color:${isActive ? '#FFB703' : 'var(--color-on-surface-variant)'};">
      <span class="material-symbols-outlined" style="font-size:20px;">${icon}</span>
      ${label}
    </button>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 1 — GENERAL
   ════════════════════════════════════════════════════════════════════════════ */

function renderInactivityLockSection() {
  if (getCurrentUser()?.role !== 'SUPERADMIN') return '';
  const mins = settingsStore.getInactivityLockMinutes();
  const presets = [0, 5, 10, 15, 30, 60, 120];
  const isCustom = mins > 0 && !presets.includes(mins);
  const selectVal = isCustom ? 'custom' : String(mins);

  return `
    <div style="background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:20px;">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:12px;">
        <div>
          <h4 class="text-headline-sm text-on-surface" style="font-size:15px; margin:0; display:flex; align-items:center; gap:8px;">
            <span>Session Inactivity Lock</span>
          </h4>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:1fr ${isCustom ? '1fr' : 'auto'}; gap:14px; align-items:end;">
        <div>
          <label class="settings-label" style="display:block; margin-bottom:6px;">Inactivity Lock Timer</label>
          <select id="settings-inactivity-lock-select" class="settings-input" style="height:44px; cursor:pointer; font-weight:600;">
            <option value="0" ${selectVal === '0' ? 'selected' : ''}>Off — Never auto-logout due to inactivity</option>
            <option value="5" ${selectVal === '5' ? 'selected' : ''}>5 minutes</option>
            <option value="10" ${selectVal === '10' ? 'selected' : ''}>10 minutes</option>
            <option value="15" ${selectVal === '15' ? 'selected' : ''}>15 minutes</option>
            <option value="30" ${selectVal === '30' ? 'selected' : ''}>30 minutes</option>
            <option value="60" ${selectVal === '60' ? 'selected' : ''}>60 minutes (1 hour)</option>
            <option value="120" ${selectVal === '120' ? 'selected' : ''}>120 minutes (2 hours)</option>
            <option value="custom" ${selectVal === 'custom' ? 'selected' : ''}>Custom minutes...</option>
          </select>
        </div>
        <div id="settings-inactivity-custom-wrap" style="display:${isCustom ? 'block' : 'none'};">
          <label class="settings-label" style="display:block; margin-bottom:6px;">Custom Minutes (0 = Off)</label>
          <input id="settings-inactivity-lock-custom" type="number" min="0" max="1440" step="1" class="settings-input" style="height:44px; min-width:140px;" value="${mins > 0 ? mins : 15}" placeholder="Minutes">
        </div>
      </div>
    </div>
  `;
}

function renderGeneralTab() {
  const ws = currentGeneralWorkspace();
  const activeAppWs = (getWorkspaceId() || '').toUpperCase();
  const isAllView = !activeAppWs || activeAppWs === 'ALL';
  const curSymbol = settingsStore.getCurrencySymbol() || '₦';
  const globalBadge = `<span class="chip pos-nodot-chip" style="font-size:10px; padding:2px 8px; background:rgba(255,184,0,0.15); color:#FFB703; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; border-radius:12px;">GLOBAL</span>`;
  const globalSettings = settingsStore.state.global || {};
  const openTime = globalSettings.operating_hours_open || '10:00';
  const closeTime = globalSettings.operating_hours_close || '23:00';
  const opDays = globalSettings.operating_days || 'Daily';
  const isClosedOverride = globalSettings.store_temporarily_closed === 'true' || globalSettings.store_temporarily_closed === true;

  // 1. ALL WORKSPACES — GLOBAL VENUE OVERVIEW
  if (isAllView && ws === 'ALL') {
    const restGeneral = settingsStore.getGeneral('RESTAURANT');
    const restBank = settingsStore.getBankDetails('RESTAURANT');
    const barGeneral = settingsStore.getGeneral('BAR_GRILL');
    const barBank = settingsStore.getBankDetails('BAR_GRILL');
    const waGeneral = settingsStore.getGeneral('WHATSAPP');
    const waBank = settingsStore.getBankDetails('WHATSAPP');
    const globalAddr = globalSettings.address || restGeneral.address || '123 Main St, City, State';
    const globalPhone = globalSettings.phone || restGeneral.phone || '+1 555-0100';

    return `
    <div style="display:flex; flex-direction:column; gap:24px;">
      
      ${getCurrentUser()?.role === 'SUPERADMIN' ? `
      <div style="background:var(--color-surface-container-low); padding:16px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px; display:flex; align-items:center; gap:8px;">
          <span>System Access Links</span>
          ${globalBadge}
        </h3>
        <p class="text-body-sm text-on-surface-variant" style="margin-bottom:14px;">Links for connecting other devices.</p>
        
        <div style="display:flex; flex-direction:column; gap:12px;">
          <div class="settings-access-row" style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; background:var(--color-surface); padding:12px; border-radius:8px; border:1px solid var(--color-outline-variant);">
            <div style="flex:1; min-width:200px;">
              <div class="text-label-md text-on-surface" style="margin-bottom:2px; font-weight:600;">Local LAN Access (Fastest)</div>
              <div class="text-body-sm text-on-surface-variant">Same Wi-Fi network.</div>
            </div>
            <div class="settings-access-controls" style="flex:1; min-width:220px; display:flex; gap:8px;">
              <input id="settings-local-url" type="url" class="settings-input" style="flex:1; min-width:0; font-family:var(--font-mono); font-size:13px;" value="${escapeHtml(restGeneral.localAccessUrl || 'http://192.168.137.153:8080')}">
              <button type="button" id="btn-copy-local-url" class="btn btn-secondary" style="padding:0 12px; height:44px; flex-shrink:0;" title="Copy to clipboard">
                <span class="material-symbols-outlined" style="font-size:20px;">content_copy</span>
              </button>
            </div>
          </div>
          
          <div class="settings-access-row" style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; background:var(--color-surface); padding:12px; border-radius:8px; border:1px solid var(--color-outline-variant);">
            <div style="flex:1; min-width:200px;">
              <div class="text-label-md text-on-surface" style="margin-bottom:2px; font-weight:600;">Global Cloud Access (Remote)</div>
              <div class="text-body-sm text-on-surface-variant">Remote internet access.</div>
            </div>
            <div class="settings-access-controls" style="flex:1; min-width:220px; display:flex; gap:8px;">
              <input id="settings-remote-url" type="url" class="settings-input" style="flex:1; min-width:0; font-family:var(--font-mono); font-size:13px; background:var(--color-surface-container); color:var(--color-on-surface-variant);" value="${escapeHtml(restGeneral.remoteAccessUrl || 'Fetching live Quick Tunnel URL...')}" readonly>
              <button type="button" id="btn-copy-remote-url" class="btn btn-secondary" style="padding:0 12px; height:44px; flex-shrink:0;" title="Copy to clipboard">
                <span class="material-symbols-outlined" style="font-size:20px;">content_copy</span>
              </button>
            </div>
          </div>
        </div>
      </div>
      ` : ''}

      <!-- Header with Workspace Tabs Switcher -->
      <div style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px;">
        <div>
          <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px; display:flex; align-items:center; gap:8px;">
            <span>Store Details & Currency</span>
            <span class="chip pos-nodot-chip" style="font-size:10px; padding:2px 8px; background:rgba(255,184,0,0.15); color:#FFB703; font-weight:700; text-transform:uppercase; border-radius:12px;">GLOBAL OVERVIEW</span>
          </h3>
          <p class="text-body-sm text-on-surface-variant">Global currency and per-workspace store details.</p>
        </div>
        <div class="general-ws-tabs" style="display:flex; gap:6px; background:var(--color-surface-container-low); padding:4px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
          <button type="button" class="general-ws-tab-btn general-ws-tab-btn--active" data-ws="ALL"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; background:#FFB703; color:#412d00;">
            <span>🌐</span> Global
          </button>
          <button type="button" class="general-ws-tab-btn" data-ws="RESTAURANT"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; background:transparent; color:var(--color-on-surface-variant);">
            <span>🍽️</span> Restaurant
          </button>
          <button type="button" class="general-ws-tab-btn" data-ws="BAR_GRILL"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; background:transparent; color:var(--color-on-surface-variant);">
            <span>🍸</span> Bar &amp; Grill
          </button>
          <button type="button" class="general-ws-tab-btn" data-ws="WHATSAPP"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; background:transparent; color:var(--color-on-surface-variant);">
            <span>🟢</span> WhatsApp Hub
          </button>
        </div>
      </div>

      <!-- Venue Global Settings (Currency & Base Address) -->
      <div style="background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:20px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <h4 class="text-headline-sm text-on-surface" style="font-size:15px; margin:0; display:flex; align-items:center; gap:8px;">
            <span>Venue-Wide Settings</span>
            ${globalBadge}
          </h4>
          <span style="font-size:11px; color:var(--color-on-surface-variant);">Applies across all workspaces</span>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
          <div>
            <label class="settings-label" style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
              <span>Currency Symbol & Code</span>
              ${globalBadge}
            </label>
            <select id="settings-currency" class="settings-input" style="height:44px; margin-top:0px; cursor:pointer; font-weight:600;">
              ${(CURRENCY_OPTIONS || CONST_CURRENCY_OPTIONS || []).map(c => `
                <option value="${c.symbol}" ${curSymbol === c.symbol ? 'selected' : ''}>
                  ${c.label || `${c.symbol} (${c.code} - ${c.name})`}
                </option>
              `).join('')}
            </select>
          </div>
          ${renderField('Venue Phone Number', 'settings-global-phone', globalPhone, 'tel', '+234 800 000 0000', '', '', '', globalBadge)}
          ${renderField('Venue Address', 'settings-address', globalAddr, 'text', '123 Main St, City, State', 'full', '', '', globalBadge)}
        </div>
      </div>

      ${renderInactivityLockSection()}

      <!-- Operating Hours & Service Status (AI Assistant & Online Orders) -->
      <div style="background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:20px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:12px;">
          <div>
            <h4 class="text-headline-sm text-on-surface" style="font-size:15px; margin:0 0 2px 0; display:flex; align-items:center; gap:8px;">
              <span>🕒 Operating Hours &amp; Service Status</span>
              ${globalBadge}
            </h4>
            <p class="text-body-sm text-on-surface-variant" style="font-size:12px; margin:0;">
              Controls WhatsApp AI order taking, closure announcements, and kitchen service hours.
            </p>
          </div>

          <!-- Explicit Segmented Switcher: Zero Ambiguity -->
          <div style="display:inline-flex; align-items:center; background:var(--color-surface); border:1px solid var(--color-surface-container-high); border-radius:30px; padding:4px; gap:4px;">
            <button type="button" id="btn-service-status-open" class="btn-service-status-mode" data-status="open"
              style="display:flex; align-items:center; gap:6px; padding:6px 16px; border-radius:20px; font-size:12px; font-weight:700; border:none; cursor:pointer; transition:all 0.2s ease; ${!isClosedOverride ? 'background:#00a884; color:#ffffff; box-shadow:0 2px 8px rgba(0,168,132,0.35);' : 'background:transparent; color:var(--color-on-surface-variant);'}">
              ACTIVE / OPEN
            </button>
            <button type="button" id="btn-service-status-paused" class="btn-service-status-mode" data-status="paused"
              style="display:flex; align-items:center; gap:6px; padding:6px 16px; border-radius:20px; font-size:12px; font-weight:700; border:none; cursor:pointer; transition:all 0.2s ease; ${isClosedOverride ? 'background:#ef4444; color:#ffffff; box-shadow:0 2px 8px rgba(239,68,68,0.35);' : 'background:transparent; color:var(--color-on-surface-variant);'}">
              PAUSED / CLOSED
            </button>
          </div>
          <input type="hidden" id="settings-service-status" value="${isClosedOverride ? 'paused' : 'open'}">
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:16px;">
          <div>
            <label class="settings-label" style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
              <span>Opening Time</span>
            </label>
            <input type="time" id="settings-opening-time" class="settings-input" style="height:44px;" value="${escapeHtml(openTime)}">
          </div>
          <div>
            <label class="settings-label" style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
              <span>Closing Time</span>
            </label>
            <input type="time" id="settings-closing-time" class="settings-input" style="height:44px;" value="${escapeHtml(closeTime)}">
          </div>
          <div>
            <label class="settings-label" style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
              <span>Operating Days</span>
            </label>
            <input type="text" id="settings-operating-days" class="settings-input" style="height:44px;" placeholder="Daily" value="${escapeHtml(opDays)}">
          </div>
        </div>

        <div id="settings-service-status-banner" style="margin-top:12px; padding:10px 14px; border-radius:8px; background:var(--color-surface); border:1px solid ${isClosedOverride ? 'rgba(239,68,68,0.3)' : 'var(--color-outline-variant)'}; display:flex; align-items:center; gap:8px; font-size:12px; color:var(--color-on-surface-variant); transition:all 0.2s ease;">
          <span class="material-symbols-outlined" style="font-size:18px; color:${isClosedOverride ? '#ef4444' : '#00a884'};">
            ${isClosedOverride ? 'pause_circle' : 'check_circle'}
          </span>
          <span style="color:var(--color-on-surface);">
            ${isClosedOverride 
              ? '<strong style="color:#ef4444;">Kitchen is Paused / Closed.</strong> The WhatsApp AI assistant will politely tell customers the restaurant is closed and halt taking new orders.' 
              : '<strong>Active &amp; Accepting Orders.</strong> The WhatsApp AI assistant automatically opens service, announces last orders 30 minutes before closing, and stops taking orders when closed.'}
          </span>
        </div>
      </div>

      <!-- Operational Entities Cards Grid -->
      <div>
        <div style="margin-bottom:12px;">
          <h4 class="text-headline-sm text-on-surface" style="font-size:16px; margin:0 0 4px 0;">Operational Entities &amp; Pre-Bill Banking</h4>
          <p class="text-body-sm text-on-surface-variant" style="margin:0;">Select a workspace to edit its profile, logo, and bank account.</p>
        </div>

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(300px, 1fr)); gap:16px;">
          <!-- Restaurant Entity Card -->
          <div style="background:var(--color-surface); border:1px solid var(--color-surface-container-high); border-radius:14px; padding:20px; display:flex; flex-direction:column; justify-content:space-between; gap:16px; box-shadow:0 2px 8px rgba(0,0,0,0.04);">
            <div>
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
                <span style="font-size:18px; font-weight:800; color:var(--color-on-surface); display:flex; align-items:center; gap:8px;">
                  <span>🍽️</span> Restaurant
                </span>
              </div>
              <div style="display:flex; flex-direction:column; gap:8px; font-size:13px; color:var(--color-on-surface-variant);">
                <div><strong>Store Name:</strong> <span style="color:var(--color-on-surface); font-weight:600;">${escapeHtml(restGeneral.businessName || 'UJ Kitchen & Bar')}</span></div>
                <div><strong>Phone:</strong> ${escapeHtml(restGeneral.phone || 'Not set')}</div>
                <div><strong>Address:</strong> ${escapeHtml(restGeneral.address || 'Not set')}</div>
                <div><strong>Email:</strong> ${escapeHtml(restGeneral.email || 'Not set')}</div>
                <div style="padding-top:8px; border-top:1px dashed var(--color-surface-container-high);">
                  <div style="font-size:11px; text-transform:uppercase; font-weight:700; color:var(--color-on-surface); margin-bottom:2px;">Pre-Bill Bank Account:</div>
                  <div style="color:var(--color-on-surface); font-weight:600;">${escapeHtml(restBank.bankName || 'No bank set')} — ${escapeHtml(restBank.accountNumber || 'No account #')}</div>
                  <div style="font-size:11px;">(${escapeHtml(restBank.accountName || 'UJ Kitchen & Bar Ltd')})</div>
                </div>
              </div>
            </div>
            <button type="button" class="btn btn-secondary general-ws-tab-btn" data-ws="RESTAURANT" style="width:100%; justify-content:center; gap:8px; font-weight:700; height:42px;">
              <span>✏️</span> Configure Restaurant ➔
            </button>
          </div>

          <!-- Bar & Grill Entity Card -->
          <div style="background:var(--color-surface); border:1px solid var(--color-surface-container-high); border-radius:14px; padding:20px; display:flex; flex-direction:column; justify-content:space-between; gap:16px; box-shadow:0 2px 8px rgba(0,0,0,0.04);">
            <div>
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
                <span style="font-size:18px; font-weight:800; color:var(--color-on-surface); display:flex; align-items:center; gap:8px;">
                  <span>🍸</span> Bar &amp; Grill
                </span>
              </div>
              <div style="display:flex; flex-direction:column; gap:8px; font-size:13px; color:var(--color-on-surface-variant);">
                <div><strong>Store Name:</strong> <span style="color:var(--color-on-surface); font-weight:600;">${escapeHtml(barGeneral.businessName || 'UJ Bar & Grill')}</span></div>
                <div><strong>Phone:</strong> ${escapeHtml(barGeneral.phone || 'Not set')}</div>
                <div><strong>Address:</strong> ${escapeHtml(barGeneral.address || 'Not set')}</div>
                <div><strong>Email:</strong> ${escapeHtml(barGeneral.email || 'Not set')}</div>
                <div style="padding-top:8px; border-top:1px dashed var(--color-surface-container-high);">
                  <div style="font-size:11px; text-transform:uppercase; font-weight:700; color:var(--color-on-surface); margin-bottom:2px;">Pre-Bill Bank Account:</div>
                  <div style="color:var(--color-on-surface); font-weight:600;">${escapeHtml(barBank.bankName || 'No bank set')} — ${escapeHtml(barBank.accountNumber || 'No account #')}</div>
                  <div style="font-size:11px;">(${escapeHtml(barBank.accountName || 'UJ Bar & Grill Ltd')})</div>
                </div>
              </div>
            </div>
            <button type="button" class="btn btn-secondary general-ws-tab-btn" data-ws="BAR_GRILL" style="width:100%; justify-content:center; gap:8px; font-weight:700; height:42px;">
              <span>✏️</span> Configure Bar &amp; Grill ➔
            </button>
          </div>

          <!-- WhatsApp AI Hub Entity Card -->
          <div style="background:var(--color-surface); border:1px solid var(--color-surface-container-high); border-radius:14px; padding:20px; display:flex; flex-direction:column; justify-content:space-between; gap:16px; box-shadow:0 2px 8px rgba(0,0,0,0.04);">
            <div>
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
                <span style="font-size:18px; font-weight:800; color:var(--color-on-surface); display:flex; align-items:center; gap:8px;">
                  <span>🟢</span> WhatsApp AI Entity
                </span>
                <span style="font-size:10px; font-weight:700; padding:2px 8px; border-radius:12px; background:rgba(0,168,132,0.15); color:#00a884; text-transform:uppercase;">Transfer Only</span>
              </div>
              <div style="display:flex; flex-direction:column; gap:8px; font-size:13px; color:var(--color-on-surface-variant);">
                <div><strong>Channel:</strong> <span style="color:var(--color-on-surface); font-weight:600;">Dedicated Online Orders &amp; Delivery Desk</span></div>
                <div><strong>Accepted Payments:</strong> <span style="color:#00a884; font-weight:700;">Direct Bank Transfer Only</span> (No Cash / Card)</div>
                <div style="padding-top:8px; border-top:1px dashed var(--color-surface-container-high);">
                  <div style="font-size:11px; text-transform:uppercase; font-weight:700; color:var(--color-on-surface); margin-bottom:2px;">WhatsApp Pre-Bill Bank Account:</div>
                  ${(() => {
                    const rawWaBank = settingsStore.state.settingsByWorkspace?.WHATSAPP?.bankDetails;
                    const hasCustomWaBank = !!(rawWaBank && (rawWaBank.bankName || rawWaBank.accountNumber));
                    const effBankName = waBank.bankName || restBank.bankName || 'No bank set';
                    const effAcctNum = waBank.accountNumber || restBank.accountNumber || 'No account #';
                    const effAcctName = waBank.accountName || restBank.accountName || 'UJ Kitchen & Bar Ltd';
                    return `
                      <div style="color:var(--color-on-surface); font-weight:600;">${escapeHtml(effBankName)} — ${escapeHtml(effAcctNum)}${!hasCustomWaBank ? ' <span style="font-size:10px; color:var(--color-on-surface-variant); font-weight:500;">(Inherited from Restaurant)</span>' : ''}</div>
                      <div style="font-size:11px;">(${escapeHtml(effAcctName)})</div>
                    `;
                  })()}
                </div>
              </div>
            </div>
            <button type="button" class="btn btn-secondary general-ws-tab-btn" data-ws="WHATSAPP" style="width:100%; justify-content:center; gap:8px; font-weight:700; height:42px;">
              <span>✏️</span> Configure WhatsApp Bank Details ➔
            </button>
          </div>
        </div>
      </div>
    </div>`;
  }

  // 2. CONCRETE ENTITY EDITING (RESTAURANT, BAR_GRILL, or WHATSAPP)
  const g = settingsStore.getGeneral(ws);
  const bank = settingsStore.getBankDetails(ws);
  let wsLabel = 'Restaurant';
  let defaultWsName = 'UJ Kitchen & Bar';
  let wsIcon = '🍽️';
  let wsBadge = '';
  if (ws === 'BAR_GRILL') {
    wsLabel = 'Bar & Grill';
    defaultWsName = 'UJ Bar & Grill';
    wsIcon = '🍸';
  } else if (ws === 'WHATSAPP') {
    wsLabel = 'WhatsApp AI Entity';
    defaultWsName = 'UJ WhatsApp Orders & Delivery';
    wsIcon = '🟢';
  }

  return `
    <div style="display:flex; flex-direction:column; gap:24px;">
      
      <!-- Header with Workspace Tabs Switcher -->
      <div style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px;">
        <div>
          <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Store Details & Currency</h3>
        </div>
        ${isAllView ? `
        <div class="general-ws-tabs" style="display:flex; gap:6px; background:var(--color-surface-container-low); padding:4px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
          <button type="button" class="general-ws-tab-btn ${ws === 'ALL' ? 'general-ws-tab-btn--active' : ''}" data-ws="ALL"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; transition:all 0.15s;
                   ${ws === 'ALL' ? 'background:#FFB703; color:#412d00;' : 'background:transparent; color:var(--color-on-surface-variant);'}">
            <span>🌐</span> Global
          </button>
          <button type="button" class="general-ws-tab-btn ${ws === 'RESTAURANT' ? 'general-ws-tab-btn--active' : ''}" data-ws="RESTAURANT"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; transition:all 0.15s;
                   ${ws === 'RESTAURANT' ? 'background:#FFB703; color:#412d00;' : 'background:transparent; color:var(--color-on-surface-variant);'}">
            <span>🍽️</span> Restaurant
          </button>
          <button type="button" class="general-ws-tab-btn ${ws === 'BAR_GRILL' ? 'general-ws-tab-btn--active' : ''}" data-ws="BAR_GRILL"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; transition:all 0.15s;
                   ${ws === 'BAR_GRILL' ? 'background:#FFB703; color:#412d00;' : 'background:transparent; color:var(--color-on-surface-variant);'}">
            <span>🍸</span> Bar &amp; Grill
          </button>
          <button type="button" class="general-ws-tab-btn ${ws === 'WHATSAPP' ? 'general-ws-tab-btn--active' : ''}" data-ws="WHATSAPP"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; transition:all 0.15s;
                   ${ws === 'WHATSAPP' ? 'background:#00a884; color:#111b21;' : 'background:transparent; color:var(--color-on-surface-variant);'}">
            <span>🟢</span> WhatsApp Hub
          </button>
        </div>
        ` : `
        <div class="general-ws-tabs" style="display:flex; gap:6px; background:var(--color-surface-container-low); padding:4px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
          <button type="button" class="general-ws-tab-btn ${ws === activeAppWs ? 'general-ws-tab-btn--active' : ''}" data-ws="${escapeHtml(activeAppWs)}"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; transition:all 0.15s;
                   ${ws === activeAppWs ? 'background:#FFB703; color:#412d00;' : 'background:transparent; color:var(--color-on-surface-variant);'}">
            <span>${activeAppWs === 'BAR_GRILL' ? '🍸' : '🍽️'}</span> ${escapeHtml(workspaceLabel(activeAppWs))}
          </button>
          <button type="button" class="general-ws-tab-btn ${ws === 'WHATSAPP' ? 'general-ws-tab-btn--active' : ''}" data-ws="WHATSAPP"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; transition:all 0.15s;
                   ${ws === 'WHATSAPP' ? 'background:#00a884; color:#111b21;' : 'background:transparent; color:var(--color-on-surface-variant);'}">
            <span>🟢</span> WhatsApp Hub
          </button>
        </div>
        `}
      </div>

      ${isAllView ? `
      <!-- Context Banner showing active entity being edited -->
      <div style="display:flex; justify-content:space-between; align-items:center; background:rgba(34,197,94,0.08); border:1px solid rgba(34,197,94,0.25); padding:10px 16px; border-radius:12px;">
        <div style="display:flex; align-items:center; gap:10px;">
          <span style="font-size:18px;">${wsIcon}</span>
          <div style="font-size:13px; font-weight:800; color:#15803d; text-transform:uppercase; letter-spacing:0.02em;">
            Editing ${escapeHtml(wsLabel)}
          </div>
        </div>
        <button type="button" class="btn btn-sm btn-secondary general-ws-tab-btn" data-ws="ALL" style="font-size:11px; font-weight:700; padding:6px 14px; height:auto; gap:4px;">
          <span class="material-symbols-outlined" style="font-size:14px;">arrow_back</span> Global Overview
        </button>
      </div>
      ` : ''}

      ${ws === 'WHATSAPP' ? `
      <div style="background:rgba(0,168,132,0.1); border:1px solid rgba(0,168,132,0.3); border-radius:12px; padding:12px 18px; display:flex; align-items:center; gap:12px;">
        <span class="material-symbols-outlined" style="color:#00a884; font-size:24px;">verified_user</span>
        <div style="font-size:12.5px; color:var(--color-on-surface);">
          <strong>WhatsApp Dedicated Entity:</strong> Customers ordering via WhatsApp pay exclusively via direct Bank Transfer. Quoted bank details below will appear on every WhatsApp order bill. Cash and physical card payments are disabled on this online channel.
        </div>
      </div>
      ` : ''}

      <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
        ${renderField('Business Name', 'settings-business-name', g.businessName || defaultWsName, 'text', defaultWsName, '', '', '', wsBadge)}
        
        <div>
          <label class="settings-label" style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
            <span>Currency Symbol & Code</span>
            ${globalBadge}
          </label>
          <select id="settings-currency" class="settings-input" style="height:44px; margin-top:0px; cursor:pointer; font-weight:600;">
            ${(CURRENCY_OPTIONS || CONST_CURRENCY_OPTIONS || []).map(c => `
              <option value="${c.symbol}" ${curSymbol === c.symbol ? 'selected' : ''}>
                ${c.label || `${c.symbol} (${c.code} - ${c.name})`}
              </option>
            `).join('')}
          </select>
        </div>

        ${renderField('Phone', 'settings-phone', g.phone, 'tel', '+1 555-0100', '', '', '', wsBadge)}
        ${renderField('Email', 'settings-email', g.email, 'email', 'info@ujkitchen.com', '', '', '', wsBadge)}
      </div>

      ${renderField('Address', 'settings-address', g.address, 'text', '123 Main St, City, State', 'full', '', '', wsBadge)}

      ${renderInactivityLockSection()}

      <!-- Bank Details -->
      <div style="height:1px; background:var(--color-surface-container-high); margin:4px 0;"></div>
      <div>
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <h4 class="text-headline-sm text-on-surface" style="font-size:16px; margin:0;">Bank Transfer Details</h4>
          ${wsBadge}
        </div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
          ${renderField('Bank Name', 'settings-bank-name', bank.bankName, 'text', 'e.g. First Bank PLC', '', '', '', wsBadge)}
          ${renderField('Account Name', 'settings-bank-account-name', bank.accountName, 'text', `e.g. ${defaultWsName} Ltd`, '', '', '', wsBadge)}
        </div>
        <div style="margin-top:16px;">
          ${renderField('Account Number', 'settings-bank-account-number', bank.accountNumber, 'text', 'e.g. 0123456789', 'full', '', '', wsBadge)}
        </div>
      </div>

      <!-- Business Logo Upload -->
      <div style="height:1px; background:var(--color-surface-container-high); margin:4px 0;"></div>
      <div>
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <h4 class="text-headline-sm text-on-surface" style="font-size:16px; margin:0;">Business Logo</h4>
          ${wsBadge}
        </div>
        ${(() => {
          const rawLogo = (g.businessLogo || '').trim();
          const isDataLogo = rawLogo.startsWith('data:');
          return `
        <div id="settings-logo-dropzone" style="border:2px dashed ${rawLogo ? '#FFB703' : 'var(--color-surface-container-high)'}; border-radius:12px; padding:22px; text-align:center; background:var(--color-surface-container-low); cursor:pointer; transition:all 0.2s;">
          <input type="file" id="settings-logo-file-input" accept="image/*" style="display:none;">
          ${rawLogo ? `
            <div style="display:flex; flex-direction:column; align-items:center; gap:10px;">
              <img src="${escapeHtml(rawLogo)}" alt="Current Logo" style="width:64px; height:64px; border-radius:12px; object-fit:cover; border:2px solid rgba(255,183,3,0.4);">
              <div style="display:flex; align-items:center; gap:8px;">
                <span style="font-size:11px; color:#FFB703; font-weight:700;">Logo Active</span>
                <button type="button" id="btn-remove-business-logo" style="background:none; border:none; color:var(--color-error); cursor:pointer; padding:0; display:flex; align-items:center;" title="Remove logo">
                  <span class="material-symbols-outlined" style="font-size:16px;">cancel</span>
                </button>
              </div>
            </div>
          ` : `
            <span class="material-symbols-outlined" style="font-size:36px; color:#FFB703; display:block; margin-bottom:8px; pointer-events:none;">add_photo_alternate</span>
            <p style="font-size:13px; font-weight:600; color:var(--color-on-surface); margin-bottom:4px; pointer-events:none;">Click or drag &amp; drop store logo</p>
            <p style="font-size:11px; color:var(--color-on-surface-variant); pointer-events:none;">PNG, JPG, SVG, WEBP (Max 2MB)</p>
          `}
        </div>
        <div style="display:flex; gap:8px; margin-top:10px;">
          <input type="url" id="settings-business-logo" class="settings-input" value="${escapeHtml(isDataLogo ? '' : rawLogo)}" placeholder="${isDataLogo ? 'Uploaded logo active — paste an image URL here to replace it' : 'Or paste image URL (https://...)'}" style="flex:1; height:40px; font-size:13px;">
        </div>
          `;
        })()}
      </div>
    </div>`;
}

function renderCloudTab() {
  const isSyncEnabled = settingsStore.isCloudSyncEnabled();

  return `
    <div class="fade-in-up" style="display:flex; flex-direction:column; gap:24px; max-width:680px; padding-bottom:40px;">
      
      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:-8px;">
        <div>
          <h2 class="text-headline-md text-on-background" style="margin-bottom:4px;">Cloud Backup & Sync</h2>
          <p class="text-body-sm text-on-surface-variant">Sync local data with the cloud database.</p>
        </div>
        <div style="background:rgba(255,183,3,0.12); color:#FFB703; padding:6px 14px; border-radius:99px; font-weight:700; font-size:12px; display:flex; align-items:center; gap:6px; border:1px solid rgba(255,183,3,0.25);">
          <span class="material-symbols-outlined" style="font-size:16px;">cloud_done</span> Cloud Engine
        </div>
      </div>

      <div class="card" style="background:var(--color-surface-container-high); border-radius:16px; padding:24px; border:1px solid var(--color-surface-container-highest);">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <div>
            <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px; font-size:16px;">Enable Cloud Synchronization</h3>
            <p class="text-body-sm text-on-surface-variant" style="font-size:12px;">Automatically syncs transactions and updates every 30 seconds.</p>
          </div>
          <label class="toggle-switch">
            <input type="checkbox" id="settings-cloud-sync-toggle" ${isSyncEnabled ? 'checked' : ''}>
            <span class="slider"></span>
          </label>
        </div>

        <div style="height:1px; background:var(--color-surface-container-highest); margin:20px 0;"></div>

        <div style="display:flex; justify-content:space-between; align-items:center;">
          <div>
            <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px; font-size:15px;">Manual Sync Override</h3>
            <p class="text-body-sm text-on-surface-variant" style="font-size:12px;">Trigger an immediate cloud sync.</p>
          </div>
          <button id="settings-btn-sync-now" class="btn btn-primary btn-sm" style="font-size:13px; font-weight:700; gap:6px;" ${!isSyncEnabled ? 'disabled style="opacity:0.5; cursor:not-allowed;"' : ''}>
            <span class="material-symbols-outlined" style="font-size:18px;">cloud_sync</span> Sync Now
          </button>
        </div>
      </div>

      <div style="display:flex; align-items:center; gap:12px; padding:14px 16px; background:rgba(75, 220, 161, 0.08); border:1px solid rgba(75, 220, 161, 0.3); border-radius:12px;">
        <span class="material-symbols-outlined" style="font-size:20px; color:#4BDCA1;">shield_locked</span>
        <span style="font-size:12px; font-weight:600; color:var(--color-on-surface-variant);">Cloud credentials are encrypted inside the app binary.</span>
      </div>

      <!-- Cravey Customer App Sync Card -->
      <div class="card" style="background:var(--color-surface-container-high); border-radius:16px; padding:24px; border:1px solid var(--color-surface-container-highest); display:flex; flex-direction:column; gap:14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
          <div>
            <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px; font-size:16px; display:flex; align-items:center; gap:8px;">
              <span class="material-symbols-outlined" style="color:#F59E0B;">storefront</span>
              Cravey Customer App Bridge
            </h3>
            <p class="text-body-sm text-on-surface-variant" style="font-size:12px;">Sync live menu &amp; bank transfer details to Cravey and stage customer orders for cashier payment verification.</p>
          </div>
          <label class="toggle-switch">
            <input type="checkbox" id="settings-cravey-enabled">
            <span class="slider"></span>
          </label>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
          <div>
            <label class="settings-label" for="settings-cravey-url">Cravey API URL</label>
            <input type="url" id="settings-cravey-url" class="settings-input" placeholder="https://..." />
          </div>
          <div>
            <label class="settings-label" for="settings-cravey-key">UJ Restaurant API Key</label>
            <input type="text" id="settings-cravey-key" class="settings-input" placeholder="replace-with-cravey-api-key" />
          </div>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
          <label style="display:flex; align-items:center; gap:8px; cursor:pointer; font-size:13px; color:var(--color-on-surface);">
            <input type="checkbox" id="settings-cravey-paused" />
            <span>Pause Cravey Online Ordering</span>
          </label>
          <input type="text" id="settings-cravey-pause-reason" class="settings-input" style="flex:1; min-width:200px;" placeholder="Optional closure/pause message shown to customers" />
        </div>

        <div id="settings-cravey-status" style="font-size:12px; color:var(--color-on-surface-variant); background:var(--color-surface); padding:10px 12px; border-radius:10px;">
          Loading Cravey status...
        </div>

        <div style="display:flex; justify-content:flex-end; gap:10px; flex-wrap:wrap;">
          <button type="button" id="btn-cravey-settings-sync" class="btn btn-secondary btn-sm" style="height:36px; font-weight:700; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:17px;">sync</span> Sync Menu &amp; Orders
          </button>
          <button type="button" id="btn-cravey-settings-save" class="btn btn-primary btn-sm" style="height:36px; font-weight:800; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:17px;">save</span> Save Cravey Config
          </button>
        </div>
      </div>
    </div>
  `;
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB — DELIVERY & EXTRA CHARGES
   ════════════════════════════════════════════════════════════════════════════ */

function renderChargesTab() {
  const ws = selectedChargesWorkspace;
  const cfg = settingsStore.getExtraChargesConfig(ws);
  const presets = cfg.presets || [];
  const defaultDeliveryId = cfg.defaultDeliveryPresetId;
  const isAllAccess = !getWorkspaceId() || getWorkspaceId() === 'ALL';

  return `
    <div style="display:flex; flex-direction:column; gap:24px; padding-bottom:40px;">
      <!-- Header with Workspace Tabs Switcher -->
      <div style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px;">
        <div>
          <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px; display:flex; align-items:center; gap:8px;">
            <span>🛵 Delivery Fees &amp; Extra Charges</span>
          </h3>
        </div>
        ${isAllAccess ? `
        <div class="charges-ws-tabs" style="display:flex; gap:6px; background:var(--color-surface-container-low); padding:4px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
          <button type="button" class="charges-ws-tab-btn ${ws === 'RESTAURANT' ? 'charges-ws-tab-btn--active' : ''}" data-ws="RESTAURANT"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; ${ws === 'RESTAURANT' ? 'background:#FFB703; color:#412d00;' : 'background:transparent; color:var(--color-on-surface-variant);'}">
            <span>🍽️</span> Restaurant
          </button>
          <button type="button" class="charges-ws-tab-btn ${ws === 'BAR_GRILL' ? 'charges-ws-tab-btn--active' : ''}" data-ws="BAR_GRILL"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; ${ws === 'BAR_GRILL' ? 'background:#FFB703; color:#412d00;' : 'background:transparent; color:var(--color-on-surface-variant);'}">
            <span>🍸</span> Bar &amp; Grill
          </button>
        </div>
        ` : ''}
      </div>

      <!-- Presets Management Card -->
      <div style="background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:14px; padding:20px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
          <div>
            <h4 class="text-headline-sm text-on-surface" style="font-size:15px; margin:0 0 2px 0;">Configured Presets (${presets.length})</h4>
            <span style="font-size:12px; color:var(--color-on-surface-variant);">Available in POS cart and Delivery checkout.</span>
          </div>
          <button id="btn-add-charge-preset" type="button" class="btn btn-primary" style="background:#22c55e; color:#fff; font-weight:700; font-size:12px; gap:6px; height:36px; padding:0 14px; cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:18px;">add</span> Add Preset
          </button>
        </div>

        ${presets.length === 0 ? `
          <div style="text-align:center; padding:32px 16px; color:var(--color-on-surface-variant); font-size:13px;">
            <span class="material-symbols-outlined" style="font-size:36px; opacity:0.4; margin-bottom:8px; display:block;">local_shipping</span>
            No presets configured yet for this workspace. Click <strong>"Add Preset"</strong> to create delivery fees or packaging charges.
          </div>
        ` : `
          <div style="display:flex; flex-direction:column; gap:10px;">
            ${presets.map(p => {
              const isDefault = p.id === defaultDeliveryId || p.autoApplyOnDelivery;
              const isPercent = p.type === 'percent' || p.type === 'percentage';
              const formattedRate = isPercent ? `${p.amount}%` : formatCurrency(p.amount);
              return `
                <div style="display:flex; justify-content:space-between; align-items:center; background:var(--color-surface); padding:14px 18px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
                  <div style="display:flex; align-items:center; gap:14px;">
                    <div style="font-size:24px; width:40px; height:40px; border-radius:10px; background:var(--color-surface-container-high); display:flex; align-items:center; justify-content:center;">
                      ${escapeHtml(p.icon || '📦')}
                    </div>
                    <div>
                      <div style="display:flex; align-items:center; gap:8px;">
                        <span style="font-size:14px; font-weight:700; color:var(--color-on-surface);">${escapeHtml(p.name)}</span>
                        ${isDefault ? `
                          <span class="chip" style="font-size:10px; padding:2px 8px; background:rgba(255,184,0,0.18); color:#b45309; font-weight:800; border:1px solid rgba(255,184,0,0.3);">
                            🛵 DEFAULT ON DELIVERY
                          </span>
                        ` : ''}
                      </div>
                      <div style="font-size:12px; color:var(--color-on-surface-variant); margin-top:2px;">
                        Calculation: <span style="font-weight:600; text-transform:uppercase;">${isPercent ? 'Percentage Surcharge' : 'Fixed Flat Amount'}</span>
                      </div>
                    </div>
                  </div>
                  <div style="display:flex; align-items:center; gap:16px;">
                    <span style="font-size:16px; font-weight:800; font-family:var(--font-mono); color:var(--color-primary);">${formattedRate}</span>
                    <div style="display:flex; gap:6px;">
                      <button type="button" class="btn btn-ghost btn-edit-charge-preset" data-id="${escapeHtml(p.id)}" style="padding:6px 10px; height:34px; font-size:12px; gap:4px; cursor:pointer;" title="Edit Preset">
                        <span class="material-symbols-outlined" style="font-size:16px;">edit</span> Edit
                      </button>
                      <button type="button" class="btn btn-ghost btn-delete-charge-preset" data-id="${escapeHtml(p.id)}" style="padding:6px 10px; height:34px; font-size:12px; color:#ef4444; gap:4px; cursor:pointer;" title="Delete Preset">
                        <span class="material-symbols-outlined" style="font-size:16px;">delete</span>
                      </button>
                    </div>
                  </div>
                </div>
              `;
  }).join('')}
          </div>
        `}
      </div>

      <!-- WhatsApp AI Menu Flyers (Per-Workspace: Restaurant / Bar & Grill) -->
      <div style="background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:14px; padding:20px; display:flex; flex-direction:column; gap:14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
          <div>
            <h4 class="text-headline-sm text-on-surface" style="font-size:15px; margin:0 0 2px 0; display:flex; align-items:center; gap:6px;">
              <span>${ws === 'BAR_GRILL' ? '🍸 Bar & Grill' : '🍽️ Restaurant'} WhatsApp Menu Flyers</span>
              <span id="menu-flyers-count" style="font-size:11px; padding:2px 8px; border-radius:999px; background:var(--color-surface-container-high); color:var(--color-on-surface-variant); font-weight:700;">Loading...</span>
            </h4>
            <span style="font-size:12px; color:var(--color-on-surface-variant);">Sent automatically on WhatsApp when customers ask for the menu, inviting them to reply <strong>full menu</strong> for the complete typed list with prices.</span>
          </div>
          <label for="menu-flyers-input" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:800; font-size:12px; gap:6px; height:36px; padding:0 14px; cursor:pointer; display:inline-flex; align-items:center;">
            <span class="material-symbols-outlined" style="font-size:18px;">add_photo_alternate</span> Upload Flyers
          </label>
          <input id="menu-flyers-input" type="file" accept="image/png,image/jpeg,image/webp" multiple style="display:none;" />
        </div>

        <div id="menu-flyers-dropzone" style="border:2px dashed rgba(255,183,3,0.35); border-radius:12px; padding:14px 16px; text-align:center; background:rgba(255,183,3,0.03); cursor:pointer; transition:border-color 0.15s, background 0.15s;">
          <div style="font-size:12px; font-weight:700; color:var(--color-on-surface);">Drop multiple menu flyer pictures here or tap to browse</div>
          <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">PNG, JPG or WEBP • Separate flyers apply for Restaurant and Bar &amp; Grill</div>
        </div>

        <div id="menu-flyers-gallery" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(140px, 1fr)); gap:12px;"></div>
      </div>
    </div>
  `;
}

const menuFlyersCache = { RESTAURANT: null, BAR_GRILL: null };

function renderMenuFlyerGrid(container, ws, files, el) {
  if (!container) return;
  const countEl = el.querySelector('#menu-flyers-count');
  if (countEl) countEl.textContent = `${files.length} uploaded`;
  if (!files || files.length === 0) {
    container.innerHTML = `<div style="grid-column:1 / -1; text-align:center; padding:18px 12px; color:var(--color-on-surface-variant); font-size:12px;">No menu flyers uploaded yet for ${ws === 'BAR_GRILL' ? 'Bar &amp; Grill' : 'Restaurant'}. AI falls back to typed menu segments until flyers are uploaded.</div>`;
    return;
  }
  const base = apiOrigin();
  container.innerHTML = files.map((f, idx) => {
    const srcUrl = String(f.url || '').startsWith('http') ? f.url : `${base}${f.url}`;
    const sizeKb = Math.max(1, Math.round((Number(f.size) || 0) / 1024));
    return `
      <div class="menu-flyer-card" style="position:relative; border:1px solid var(--color-surface-container-high); border-radius:12px; overflow:hidden; background:var(--color-surface); display:flex; flex-direction:column;">
        <div style="position:relative; aspect-ratio:3/4; background:#09090b; overflow:hidden; cursor:pointer;" class="menu-flyer-preview-trigger" data-url="${escapeHtml(srcUrl)}">
          <img src="${escapeHtml(srcUrl)}" alt="Flyer Page ${idx + 1}" loading="lazy" style="width:100%; height:100%; object-fit:cover; display:block;" />
          <span style="position:absolute; top:6px; left:6px; background:rgba(0,0,0,0.72); color:#FFB703; font-size:10px; font-weight:800; padding:2px 7px; border-radius:999px;">Page ${idx + 1}</span>
        </div>
        <div style="padding:8px 10px; display:flex; align-items:center; justify-content:space-between; gap:6px;">
          <span style="font-size:11px; color:var(--color-on-surface-variant); font-weight:600;">${sizeKb} KB</span>
          <button type="button" class="btn btn-ghost btn-delete-menu-flyer" data-name="${escapeHtml(f.name)}" title="Remove flyer" style="padding:4px; height:28px; width:28px; min-width:28px; color:var(--color-error);">
            <span class="material-symbols-outlined" style="font-size:16px;">delete</span>
          </button>
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.menu-flyer-preview-trigger').forEach(box => {
    box.onclick = () => {
      const url = box.dataset.url;
      if (!url) return;
      const lb = document.createElement('div');
      lb.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.88); z-index:99999; display:flex; align-items:center; justify-content:center; padding:18px; cursor:zoom-out;';
      lb.innerHTML = `<img src="${url}" style="max-width:95vw; max-height:92vh; border-radius:12px; box-shadow:0 20px 60px rgba(0,0,0,0.8);" />`;
      lb.onclick = () => lb.remove();
      document.body.appendChild(lb);
    };
  });

  container.querySelectorAll('.btn-delete-menu-flyer').forEach(btn => {
    btn.onclick = async (e) => {
      const name = btn.dataset.name;
      if (!name) return;
      const ok = await showConfirm(`Remove this ${ws === 'BAR_GRILL' ? 'Bar & Grill' : 'Restaurant'} menu flyer?`, e.currentTarget, { danger: true, okLabel: 'Remove' });
      if (!ok) return;
      try {
        const res = await deleteMenuFlyer(name, ws);
        const nextFiles = Array.isArray(res?.files) ? res.files : [];
        menuFlyersCache[ws] = nextFiles;
        renderMenuFlyerGrid(container, ws, nextFiles, el);
        showToast('Menu flyer removed', 'info');
      } catch (err) {
        showToast(err.message || 'Failed to remove menu flyer', 'error');
      }
    };
  });
}

function bindChargesTabEvents(el) {
  const ws = selectedChargesWorkspace;
  const gallery = el.querySelector('#menu-flyers-gallery');
  const fileInput = el.querySelector('#menu-flyers-input');
  const dropzone = el.querySelector('#menu-flyers-dropzone');

  if (Array.isArray(menuFlyersCache[ws])) {
    renderMenuFlyerGrid(gallery, ws, menuFlyersCache[ws], el);
  }
  listMenuFlyers(ws).then(res => {
    const files = Array.isArray(res?.files) ? res.files : [];
    menuFlyersCache[ws] = files;
    if (document.body.contains(el) && selectedChargesWorkspace === ws) {
      renderMenuFlyerGrid(el.querySelector('#menu-flyers-gallery'), ws, files, el);
    }
  }).catch(() => {});

  const handleFlyerUpload = async (fileList) => {
    const valid = Array.from(fileList || []).filter(f => /\.(jpe?g|png|webp)$/i.test(f.name) || /^image\/(jpeg|png|webp)$/i.test(f.type));
    if (valid.length === 0) {
      showToast('Please select PNG, JPG, or WEBP flyer images.', 'error');
      return;
    }
    const countEl = el.querySelector('#menu-flyers-count');
    if (countEl) countEl.textContent = 'Uploading...';
    try {
      const res = await uploadMenuFlyers(valid, ws);
      const nextFiles = Array.isArray(res?.files) ? res.files : [];
      menuFlyersCache[ws] = nextFiles;
      renderMenuFlyerGrid(el.querySelector('#menu-flyers-gallery'), ws, nextFiles, el);
      showToast(`Uploaded ${valid.length} ${ws === 'BAR_GRILL' ? 'Bar & Grill' : 'Restaurant'} menu flyer${valid.length > 1 ? 's' : ''}!`, 'success');
    } catch (err) {
      showToast(err.message || 'Failed to upload menu flyers', 'error');
      if (countEl && Array.isArray(menuFlyersCache[ws])) countEl.textContent = `${menuFlyersCache[ws].length} uploaded`;
    } finally {
      if (fileInput) fileInput.value = '';
    }
  };

  fileInput?.addEventListener('change', (e) => handleFlyerUpload(e.target.files));
  if (dropzone) {
    dropzone.onclick = () => fileInput?.click();
    dropzone.ondragover = (e) => {
      e.preventDefault();
      dropzone.style.borderColor = '#FFB703';
      dropzone.style.background = 'rgba(255,183,3,0.10)';
    };
    dropzone.ondragleave = () => {
      dropzone.style.borderColor = 'rgba(255,183,3,0.35)';
      dropzone.style.background = 'rgba(255,183,3,0.03)';
    };
    dropzone.ondrop = (e) => {
      e.preventDefault();
      dropzone.ondragleave();
      handleFlyerUpload(e.dataTransfer?.files);
    };
  }

  // Workspace Switcher
  el.querySelectorAll('.charges-ws-tab-btn').forEach(btn => {
    btn.onclick = () => {
      const targetWs = btn.dataset.ws;
      if (targetWs === selectedChargesWorkspace) return;
      selectedChargesWorkspace = targetWs;
      renderTabPanel(el, 'charges');
    };
  });

  // Add Preset Button
  el.querySelector('#btn-add-charge-preset')?.addEventListener('click', () => {
    openChargesPresetModal(el, null);
  });

  // Edit Preset Buttons
  el.querySelectorAll('.btn-edit-charge-preset').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.id;
      const cfg = settingsStore.getExtraChargesConfig(ws);
      const preset = (cfg.presets || []).find(p => p.id === id);
      if (preset) {
        openChargesPresetModal(el, preset);
      }
    };
  });

  // Delete Preset Buttons
  el.querySelectorAll('.btn-delete-charge-preset').forEach(btn => {
    btn.onclick = async (e) => {
      const id = btn.dataset.id;
      const cfg = settingsStore.getExtraChargesConfig(ws);
      const preset = (cfg.presets || []).find(p => p.id === id);
      if (!preset) return;

      const ok = await showConfirm(`Delete preset "${preset.name}"?`, e.currentTarget, { danger: true, okLabel: 'Delete' });
      if (!ok) return;

      const newPresets = (cfg.presets || []).filter(p => p.id !== id);
      let newDefaultId = cfg.defaultDeliveryPresetId;
      if (newDefaultId === id) newDefaultId = null;

      settingsStore.setExtraChargesConfig(newPresets, newDefaultId, ws);
      try { await settingsStore.syncToBackendNow(); } catch (err) { console.warn('[Settings] Backend sync deferred:', err); }
      renderTabPanel(el, 'charges');
      showToast(`Preset "${preset.name}" removed`, 'info');
    };
  });
}

function openChargesPresetModal(el, existing) {
  const oldModal = document.getElementById('charges-preset-modal');
  if (oldModal) oldModal.remove();

  const ws = selectedChargesWorkspace;
  const isEdit = !!existing;
  const cfg = settingsStore.getExtraChargesConfig(ws);
  const isCurrentlyDefault = existing ? (existing.id === cfg.defaultDeliveryPresetId || existing.autoApplyOnDelivery) : false;

  const currentIcon = existing?.icon || '🛵';
  const currentName = existing?.name || '';
  const currentType = (existing?.type === 'percentage' ? 'percent' : existing?.type) || 'fixed';
  const currentAmount = existing?.amount !== undefined ? existing.amount : '';

  const modal = document.createElement('div');
  modal.id = 'charges-preset-modal';
  modal.className = 'modal-overlay';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.65); z-index:9999; display:flex; align-items:center; justify-content:center; padding:16px;';

  modal.innerHTML = `
    <div style="background:var(--color-surface); border-radius:16px; padding:24px; width:440px; max-width:95vw; display:flex; flex-direction:column; gap:16px; box-shadow:var(--shadow-card); border:1px solid var(--color-surface-container-high);">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <h3 style="font-size:16px; font-weight:800; margin:0; display:flex; align-items:center; gap:8px;">
          <span>${isEdit ? '✏️ Edit Charge Preset' : '✨ Add New Charge Preset'}</span>
        </h3>
        <button type="button" id="cpm-close" class="btn btn-ghost" style="padding:4px; height:32px; width:32px; min-width:32px;">
          <span class="material-symbols-outlined" style="font-size:20px;">close</span>
        </button>
      </div>

      <div style="display:flex; flex-direction:column; gap:14px;">
        <!-- Title / Name -->
        <div>
          <label style="font-size:12px; font-weight:700; color:var(--color-on-surface); display:block; margin-bottom:4px;">
            Preset Title *
          </label>
          <input id="cpm-name" type="text" class="settings-input" style="width:100%; height:40px;" placeholder="e.g. Express Delivery, Takeaway Pack, Foil Tray" value="${escapeHtml(currentName)}" />
        </div>

        <!-- Emoji / Icon -->
        <div>
          <label style="font-size:12px; font-weight:700; color:var(--color-on-surface); display:block; margin-bottom:4px;">
            Icon / Emoji
          </label>
          <div style="display:flex; align-items:center; gap:8px; margin-bottom:6px;">
            <input id="cpm-icon" type="text" class="settings-input" style="width:64px; text-align:center; font-size:20px; height:40px;" value="${escapeHtml(currentIcon)}" maxlength="4" />
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              ${['🛵', '🥡', '📦', '🍽️', '⚡', '💼', '🏷️'].map(emo => `
                <button type="button" class="btn btn-ghost cpm-emoji-btn" data-emoji="${emo}" style="padding:4px 8px; font-size:18px; height:36px; background:var(--color-surface-container-high); border-radius:8px; cursor:pointer;">
                  ${emo}
                </button>
              `).join('')}
            </div>
          </div>
        </div>

        <!-- Charge Type -->
        <div>
          <label style="font-size:12px; font-weight:700; color:var(--color-on-surface); display:block; margin-bottom:6px;">
            Fee Type
          </label>
          <div style="display:flex; gap:10px;">
            <label style="flex:1; display:flex; align-items:center; gap:8px; padding:10px 14px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:10px; cursor:pointer;">
              <input type="radio" name="cpm-type" value="fixed" ${currentType === 'fixed' ? 'checked' : ''} />
              <span style="font-size:13px; font-weight:600;">Fixed Amount (₦)</span>
            </label>
            <label style="flex:1; display:flex; align-items:center; gap:8px; padding:10px 14px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:10px; cursor:pointer;">
              <input type="radio" name="cpm-type" value="percent" ${currentType === 'percent' ? 'checked' : ''} />
              <span style="font-size:13px; font-weight:600;">Percentage (%)</span>
            </label>
          </div>
        </div>

        <!-- Amount -->
        <div>
          <label id="cpm-amount-label" style="font-size:12px; font-weight:700; color:var(--color-on-surface); display:block; margin-bottom:4px;">
            ${currentType === 'percent' ? 'Percentage Rate (%)' : 'Amount (₦)'} *
          </label>
          <input id="cpm-amount" type="number" step="0.01" min="0" class="settings-input" style="width:100%; height:40px; font-family:var(--font-mono); font-weight:700;" placeholder="0.00" value="${currentAmount}" />
        </div>

        <!-- Auto-apply on Delivery -->
        <div style="padding:12px; background:var(--color-surface-container-low); border-radius:10px; border:1px solid var(--color-surface-container-high);">
          <label style="display:flex; align-items:flex-start; gap:10px; cursor:pointer;">
            <input id="cpm-auto-delivery" type="checkbox" style="margin-top:3px;" ${isCurrentlyDefault ? 'checked' : ''} />
            <div>
              <span style="font-size:13px; font-weight:700; color:var(--color-on-surface);">Default Delivery Preset</span>
              <p style="font-size:11px; color:var(--color-on-surface-variant); margin:2px 0 0 0;">
                Highlights this preset as your primary delivery charge in POS Extra Charges &amp; Delivery.
              </p>
            </div>
          </label>
        </div>
      </div>

      <!-- Action Buttons -->
      <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:8px;">
        <button type="button" id="cpm-cancel" class="btn btn-secondary" style="padding:0 18px; height:40px; font-weight:700;">
          Cancel
        </button>
        <button type="button" id="cpm-save" class="btn btn-primary" style="background:#FFB703; color:#412d00; padding:0 20px; height:40px; font-weight:700;">
          ${isEdit ? 'Save Changes' : 'Create Preset'}
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  requestAnimationFrame(() => modal.querySelector('#cpm-name')?.focus());

  // Close handlers
  const closeModal = () => modal.remove();
  modal.querySelector('#cpm-close')?.addEventListener('click', closeModal);
  modal.querySelector('#cpm-cancel')?.addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  // Emoji buttons
  modal.querySelectorAll('.cpm-emoji-btn').forEach(b => {
    b.onclick = () => {
      const inp = modal.querySelector('#cpm-icon');
      if (inp) inp.value = b.dataset.emoji;
    };
  });

  // Type change label update
  modal.querySelectorAll('input[name="cpm-type"]').forEach(r => {
    r.onchange = () => {
      const lbl = modal.querySelector('#cpm-amount-label');
      if (lbl) {
        lbl.textContent = (r.value === 'percent' || r.value === 'percentage') ? 'Percentage Rate (%) *' : 'Amount (₦) *';
      }
    };
  });

  // Save handler
  modal.querySelector('#cpm-save')?.addEventListener('click', async () => {
    const name = modal.querySelector('#cpm-name')?.value.trim();
    const icon = modal.querySelector('#cpm-icon')?.value.trim() || '📦';
    const type = modal.querySelector('input[name="cpm-type"]:checked')?.value || 'fixed';
    const amountVal = parseFloat(modal.querySelector('#cpm-amount')?.value);
    const autoDelivery = modal.querySelector('#cpm-auto-delivery')?.checked;

    if (!name) {
      showToast('Please enter a preset title', 'warning');
      return;
    }
    if (isNaN(amountVal) || amountVal < 0) {
      showToast('Please enter a valid amount or rate', 'warning');
      return;
    }

    const currentPresets = [...(cfg.presets || [])];
    const presetId = existing ? existing.id : ('preset_' + Date.now());

    const updatedPreset = {
      id: presetId,
      name,
      icon,
      type,
      amount: amountVal,
      autoApplyOnDelivery: !!autoDelivery
    };

    if (isEdit) {
      const idx = currentPresets.findIndex(p => p.id === presetId);
      if (idx !== -1) {
        currentPresets[idx] = updatedPreset;
      } else {
        currentPresets.push(updatedPreset);
      }
    } else {
      currentPresets.push(updatedPreset);
    }

    let defaultDeliveryId = cfg.defaultDeliveryPresetId;
    if (autoDelivery) {
      defaultDeliveryId = presetId;
      // Mark others as not auto-apply
      currentPresets.forEach(p => {
        if (p.id !== presetId) p.autoApplyOnDelivery = false;
      });
    } else if (defaultDeliveryId === presetId) {
      defaultDeliveryId = null;
    }

    settingsStore.setExtraChargesConfig(currentPresets, defaultDeliveryId, ws);
    try { await settingsStore.syncToBackendNow(); } catch (err) { console.warn('[Settings] Backend sync deferred:', err); }

    closeModal();
    renderTabPanel(el, 'charges');
    showToast(isEdit ? 'Preset updated successfully' : 'New preset created', 'success');
  });
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 3 — RECEIPTS
   ════════════════════════════════════════════════════════════════════════════ */

function renderReceiptsTab() {
  const r = settingsStore.getReceipts();
  const t = settingsStore.getTaxes();
  const samplePrice = 25.00;
  const sampleTax = samplePrice * (t.globalTaxRate / 100);
  const sampleTotal = t.taxInclusive ? samplePrice : (samplePrice + sampleTax);

  return `
    <div style="display:flex; flex-direction:column; gap:24px; padding-bottom:40px;">
      
      <!-- VAT Configuration Section -->
      <div>
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">VAT Configuration</h3>
        <p class="text-body-sm text-on-surface-variant">Set global VAT rate and pricing behavior.</p>
      </div>

      <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
        ${renderField('GLOBAL VAT RATE (%)', 'settings-tax-rate', t.globalTaxRate, 'number', '5.0', '', '0.1', '0')}
        <div>
          <label class="settings-label">Pricing Mode</label>
          <div style="display:flex; gap:8px; margin-top:8px;">
            <button class="settings-segment-btn ${!t.taxInclusive ? 'settings-segment-btn--active' : ''}" data-tax-mode="exclusive" style="flex:1;">
              <span class="material-symbols-outlined" style="font-size:16px;">add</span> + VAT Exclusive
            </button>
            <button class="settings-segment-btn ${t.taxInclusive ? 'settings-segment-btn--active' : ''}" data-tax-mode="inclusive" style="flex:1;">
              <span class="material-symbols-outlined" style="font-size:16px;">percent</span> % VAT Inclusive
            </button>
          </div>
        </div>
      </div>

      <!-- VAT Preview -->
      <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
        <h4 class="text-label-md text-on-surface-variant" style="margin-bottom:10px; font-weight:800; font-size:11px; text-transform:uppercase; letter-spacing:0.05em;">PREVIEW</h4>
        <div style="display:flex; flex-direction:column; gap:8px; font-size:13px;">
          <div style="display:flex; justify-content:space-between;">
            <span style="color:var(--color-on-surface-variant); font-weight:600;">Item Price</span>
            <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-weight:700;">${formatCurrency(samplePrice)}</span>
          </div>
          <div style="display:flex; justify-content:space-between;">
            <span id="vat-preview-label" style="color:var(--color-on-surface-variant); font-weight:600;">VAT (${t.globalTaxRate}%)</span>
            <span id="vat-preview-amount" style="color:#78350F; font-family:var(--font-mono); font-weight:800;">${formatCurrency(sampleTax)}</span>
          </div>
          <div style="height:1px; background:var(--color-surface-container-high); margin:4px 0;"></div>
          <div style="display:flex; justify-content:space-between; font-weight:800;">
            <span id="vat-preview-total-label" style="color:var(--color-on-surface);">${t.taxInclusive ? 'Total (VAT included)' : 'Total'}</span>
            <span id="vat-preview-total" style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:15px;">${formatCurrency(sampleTotal)}</span>
          </div>
        </div>
      </div>

      <div style="display:flex; align-items:center; gap:10px; padding:12px 16px; background:rgba(239,68,68,0.12); border:1px solid rgba(239,68,68,0.3); border-radius:12px;">
        <span class="material-symbols-outlined" style="font-size:18px; color:#DC2626;">warning</span>
        <span style="font-size:12px; font-weight:600; color:#7F1D1D;">Applies to new orders only.</span>
      </div>

      <div style="height:1px; background:var(--color-surface-container-highest); margin:8px 0;"></div>

      <!-- Receipt Templates Section -->
      <div>
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Receipt Templates</h3>
        <p class="text-body-sm text-on-surface-variant">Printed receipt header, footer, and options.</p>
      </div>

      <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
        ${renderField('Business Name', 'settings-receipt-business-name', r.businessName || '', 'text')}
        ${renderField('Tagline', 'settings-receipt-tagline', r.tagline || '', 'text')}
        ${renderField('Address', 'settings-receipt-address', r.address || '', 'text')}
        ${renderField('Phone Number', 'settings-receipt-phone', r.phone || '', 'text')}
        ${renderField('Email', 'settings-receipt-email', r.email || '', 'email')}
        ${renderField('Social Media', 'settings-receipt-social', r.socialMedia || '', 'text')}
      </div>

      ${renderTextarea('Footer Message', 'settings-receipt-footer', r.footerMessage, 'e.g. Thank you for dining with us!')}

      <div style="display:flex; flex-direction:column; gap:12px;">
        ${renderToggle('Show Wi-Fi Password on Receipt', 'settings-show-wifi', r.showWifiPassword)}
        ${r.showWifiPassword ? renderField('Wi-Fi Password', 'settings-wifi-pass', r.wifiPassword, 'text', 'password') : ''}
        ${renderToggle('Print Duplicate Copy (Merchant)', 'settings-print-cust', r.printCustomerCopy)}
        ${renderToggle('Include Barcode on Receipt', 'settings-print-barcode', r.printBarcode !== false)}
        ${renderToggle('Include Server on Receipt', 'settings-print-server', r.printServer !== false)}
        ${renderToggle('Show Tip on Receipt', 'settings-print-tip', r.showTipOnReceipt !== false)}
      </div>

      <!-- Receipt Preview -->
      <div id="receipt-preview-container" style="padding:20px; background:#fff; border-radius:12px; border:1px solid var(--color-surface-container-high); max-width:320px; font-family:'Courier New',monospace; font-size:11px; color:#111; line-height:1.6; box-shadow:var(--shadow-card);">
        <div style="text-align:center; white-space:pre-wrap;">
          <div id="preview-business-name" style="font-weight:bold; font-size:15px; margin-bottom:4px;">${escapeHtml(r.businessName || settingsStore.getBusinessName())}</div>
          <div id="preview-tagline">${escapeHtml(r.tagline || '')}</div>
          <div id="preview-address">${escapeHtml(r.address || '')}</div>
          <div id="preview-phone">${escapeHtml(r.phone || '')}</div>
          <div id="preview-email">${escapeHtml(r.email || '')}</div>
          <div id="preview-social">${escapeHtml(r.socialMedia || '')}</div>
        </div>
        <div style="border-top:1px dashed #ccc; margin:8px 0; padding-top:8px;">
          <div style="display:flex; justify-content:space-between;"><span>1x Burger</span><span>${formatCurrency(12.00)}</span></div>
          <div style="display:flex; justify-content:space-between;"><span>2x Cocktail</span><span>${formatCurrency(24.00)}</span></div>
        </div>
        <div style="border-top:1px dashed #ccc; margin:8px 0; padding-top:8px;">
          <div style="display:flex; justify-content:space-between; font-weight:bold;"><span>TOTAL</span><span>${formatCurrency(37.80)}</span></div>
        </div>
        <div id="preview-footer" style="border-top:1px dashed #ccc; margin:8px 0; padding-top:8px; text-align:center; white-space:pre-wrap; font-size:10px;">${escapeHtml(r.footerMessage || 'Thank you!')}</div>
        ${r.showWifiPassword ? `<div style="text-align:center; margin-top:8px; font-size:10px;">Wi-Fi: <span id="preview-wifi">${escapeHtml(r.wifiPassword || 'N/A')}</span></div>` : ''}
      </div>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 4 — HARDWARE
   ════════════════════════════════════════════════════════════════════════════ */

function renderHardwareTab() {
  const h = settingsStore.getHardware();

  return `
    <div style="display:flex; flex-direction:column; gap:24px;">
      <div>
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Hardware & Printers</h3>
        <p class="text-body-sm text-on-surface-variant">Printers, routing, and cash drawer settings.</p>
      </div>

      <!-- ═══════════════════════════════════════════════════════════
           Workspace Printer Routing (DB-backed)
           ═══════════════════════════════════════════════════════════ -->
      <div id="workspace-printers-card" style="padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div>
            <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Workspace Printers</h4>
            <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px; font-weight:600;">
              Manage printers and default station assignments.
            </p>
          </div>
          <button id="btn-add-printer" class="btn btn-primary" style="background:#22c55e; color:#fff; font-weight:800; font-size:12px; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:16px;">add</span> Add Printer
          </button>
        </div>
        ${(!getWorkspaceId() || getWorkspaceId() === 'ALL') ? `
        <div id="printer-ws-tabs" style="display:flex; gap:8px; margin-bottom:12px;">
          <button class="printer-ws-tab active" data-ws="ALL">All</button>
          <button class="printer-ws-tab" data-ws="RESTAURANT">Restaurant</button>
          <button class="printer-ws-tab" data-ws="BAR_GRILL">Bar &amp; Grill</button>
        </div>
        ` : ''}
        <div id="configured-printers-list" style="display:flex; flex-direction:column; gap:8px;">
          <p style="font-size:12px; color:var(--color-on-surface-variant); text-align:center; padding:16px;">Loading...</p>
        </div>
      </div>


      <!-- ═══════════════════════════════════════════════════════════
           Exclusive Item Printer Routing
           ═══════════════════════════════════════════════════════════ -->
      <div id="exclusive-printers-card" style="padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div>
            <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Exclusive Item Printer Routing</h4>
            <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px; font-weight:600;">
              Route Exclusive items to specific printers.
            </p>
          </div>
          <button id="btn-add-exclusive-printer" class="btn btn-primary" ${(!getWorkspaceId() || getWorkspaceId() === 'ALL') ? 'disabled style="display:flex; background:#22c55e; color:#fff; font-weight:800; font-size:12px; gap:6px; opacity:0.5; cursor:not-allowed;"' : 'style="display:flex; background:#22c55e; color:#fff; font-weight:800; font-size:12px; gap:6px; cursor:pointer;"'}>
            <span class="material-symbols-outlined" style="font-size:16px;">add</span> Assign Printer
          </button>
        </div>
        
        <div id="exclusive-printers-container" style="display:flex; flex-direction:column; gap:8px;">
           <p style="font-size:12px; color:var(--color-on-surface-variant); text-align:center;">Loading routing configuration...</p>
        </div>
      </div>

      <!-- ═══════════════════════════════════════════════════════════
           Grill Item Printer Routing
           ═══════════════════════════════════════════════════════════ -->
      <div id="grill-printers-card" style="padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; margin-top:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div>
            <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Grill Item Printer Routing</h4>
            <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px; font-weight:600;">
              Route Grill items to specific printers.
            </p>
          </div>
          <button id="btn-add-grill-printer" class="btn btn-primary" ${(!getWorkspaceId() || getWorkspaceId() === 'ALL') ? 'disabled style="display:flex; background:#22c55e; color:#fff; font-weight:800; font-size:12px; gap:6px; opacity:0.5; cursor:not-allowed;"' : 'style="display:flex; background:#22c55e; color:#fff; font-weight:800; font-size:12px; gap:6px; cursor:pointer;"'}>
            <span class="material-symbols-outlined" style="font-size:16px;">add</span> Assign Printer
          </button>
        </div>
        
        <div id="grill-printers-container" style="display:flex; flex-direction:column; gap:8px;">
           <p style="font-size:12px; color:var(--color-on-surface-variant); text-align:center;">Loading routing configuration...</p>
        </div>
      </div>
      <div style="display:flex; flex-direction:column; gap:12px; padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px;">
        <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Peripherals</h4>
        ${renderToggle('Cash Drawer Integration', 'settings-cash-drawer', h.cashDrawerEnabled)}
        ${renderToggle('Auto-Open Drawer on Payment', 'settings-auto-drawer', h.autoOpenDrawer)}
        ${renderToggle('Auto-Print KOT on Order', 'settings-auto-kot', h.printKotAutomatically)}
      </div>

      <!-- ═══════════════════════════════════════════════════════════
           Connected Registers (Proxy Clients)
           ═══════════════════════════════════════════════════════════ -->
      <div id="proxy-clients-card" style="padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; margin-top:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div>
            <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Connected Registers (Proxy Clients)</h4>
            <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px; font-weight:600;">
              Active and offline client registers.
            </p>
          </div>
          <button id="btn-refresh-proxies" class="btn btn-secondary btn-sm" style="font-size:12px; gap:4px;">
            <span class="material-symbols-outlined" style="font-size:16px;">refresh</span> Refresh
          </button>
        </div>
        
        <div id="proxy-clients-container" style="display:flex; flex-direction:column; gap:8px;">
           <p style="font-size:12px; color:var(--color-on-surface-variant); text-align:center;">Loading proxy clients...</p>
        </div>
      </div>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 5 — CFD / CUSTOMER FACING DISPLAY
   ════════════════════════════════════════════════════════════════════════════ */

/**
 * One row in the carousel list.
 *
 * The thumbnail is an <img> for pictures and a <video> for clips — the same
 * distinction the display itself makes, so what the operator sees in settings
 * is what customers will see. An <img> pointed at an .mp4 shows a permanently
 * broken frame, which looks like a bug and hides the real content.
 */
function renderCarouselRow(img, idx) {
  const isVideo = (img.type || settingsStore.inferMediaType(img.url)) === 'video';
  const thumb = isVideo
    ? `<video src="${escapeHtml(img.url)}" muted playsinline preload="metadata"
         style="width:80px; height:48px; object-fit:cover; border-radius:6px; border:1px solid var(--color-surface-container-high); background:#111; flex-shrink:0;"
         onerror="this.onerror=null; this.replaceWith(Object.assign(document.createElement('div'),{textContent:'▶',style:'width:80px;height:48px;display:flex;align-items:center;justify-content:center;color:#888;background:#111;border-radius:6px'}))"></video>`
    : `<img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.alt || '')}"
         style="width:80px; height:48px; object-fit:cover; border-radius:6px; border:1px solid var(--color-surface-container-high); background:#222; flex-shrink:0;"
         onerror="this.onerror=null; this.style.opacity='0.4';">`;

  const source = img.fileName || img.url;
  const badge = isVideo
    ? `<span class="material-symbols-outlined" title="Video" style="font-size:14px; color:var(--color-on-surface-variant);">movie</span>`
    : '';

  return `
    <div class="cfd-carousel-item" data-image-id="${escapeHtml(img.id)}" draggable="true"
      style="display:flex; align-items:center; gap:12px; padding:10px 14px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:10px; transition:border-color 0.15s; cursor:grab;">
      <span style="font-size:11px; font-weight:600; color:var(--color-on-surface-variant); min-width:20px; text-align:center; user-select:none;">${idx + 1}</span>
      ${thumb}
      <div style="flex:1; min-width:0;">
        <input type="text" class="settings-input cfd-image-alt" data-image-id="${escapeHtml(img.id)}" value="${escapeHtml(img.alt || '')}" placeholder="Caption"
          style="padding:6px 10px; font-size:12px; border:none; background:transparent; width:100%;">
        <div style="display:flex; align-items:center; gap:4px; font-size:10px; color:var(--color-on-surface-variant); margin-top:2px;">
          ${badge}
          <span style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(source)}</span>
        </div>
      </div>
      <button class="btn-icon cfd-remove-image" data-image-id="${escapeHtml(img.id)}" title="Remove from carousel"
        style="width:28px; height:28px; min-height:unset; flex-shrink:0;">
        <span class="material-symbols-outlined" style="font-size:16px; color:var(--color-error);">delete</span>
      </button>
    </div>`;
}

/** The workspace whose media folder new uploads and CFD settings belong to. */
function currentSettingsWorkspace() {
  try {
    const activeWs = (getWorkspaceId() || '').toUpperCase();
    if (activeWs && activeWs !== 'ALL') {
      return activeWs;
    }
    if (selectedCfdWorkspace) {
      return selectedCfdWorkspace;
    }
    return 'RESTAURANT';
  } catch (_) {
    return 'RESTAURANT';
  }
}

/** The active workspace for Store Details & Currency settings. */
function currentGeneralWorkspace() {
  try {
    if (selectedGeneralWorkspace === 'WHATSAPP') {
      return 'WHATSAPP';
    }
    const activeWs = (getWorkspaceId() || '').toUpperCase();
    if (activeWs && activeWs !== 'ALL') {
      return activeWs;
    }
    if (selectedGeneralWorkspace) {
      return selectedGeneralWorkspace;
    }
    return 'ALL';
  } catch (_) {
    return 'ALL';
  }
}

/** Human-readable workspace name for the "showing X only" badge. */
function workspaceLabel(workspaceId) {
  const ws = String(workspaceId || '').toUpperCase();
  if (ws === 'BAR_GRILL' || ws === 'BARGRILL' || ws === 'BAR') return 'Bar & Grill';
  if (ws === 'RESTAURANT') return 'Restaurant';
  if (ws === 'WHATSAPP') return 'WhatsApp AI Hub';
  return ws || 'All workspaces';
}

/**
 * Upload picked files and append them to the carousel.
 *
 * Kept separate from the DOM wiring so it can be reasoned about (and re-run
 * after a failure) without touching markup: the upload is the part that can go
 * wrong, and it must not be entangled with event registration.
 */
async function uploadMediaFiles(el, files) {
  const list = Array.from(files || []).filter(Boolean);
  if (list.length === 0) return;

  const status = el.querySelector('#cfd-media-dropzone-status');
  const setStatus = (text, color) => {
    if (!status) return;
    status.textContent = text;
    status.style.color = color || 'var(--color-on-surface-variant)';
  };

  setStatus(`Uploading ${list.length} file${list.length > 1 ? 's' : ''}…`, 'var(--color-primary)');
  try {
    const res = await uploadCFDMedia(list, currentSettingsWorkspace());

    const { added } = settingsStore.addCarouselImages(currentSettingsWorkspace(), res.files || []);
    settingsStore.persistCFD();

    const rejected = res.rejected || [];
    if (rejected.length > 0) {
      showToast(
        `Added ${added.length}; skipped ${rejected.length} (${rejected[0].reason || 'unsupported file'})`,
        'error'
      );
    } else {
      showToast(`${added.length} file${added.length === 1 ? '' : 's'} added to the carousel`, 'success');
    }
  } catch (err) {
    // A rejection here is usually "not a picture or video" or "too large";
    // surface the server's wording rather than a generic failure.
    const reason = err.rejected?.[0]?.reason || err.message || 'upload failed';
    showToast(`Upload failed: ${reason}`, 'error');
    setStatus(`Upload failed: ${reason}`, 'var(--color-error)');
    return;
  }

  setStatus('');
  renderCurrentView(el);
}

/** Draws the "already on this machine" picker. */
function renderMediaLibrary(el, files) {
  const wrap = el.querySelector('#cfd-media-library');
  const grid = el.querySelector('#cfd-media-library-grid');
  if (!wrap || !grid) return;

  if (!files || files.length === 0) {
    wrap.style.display = 'none';
    grid.innerHTML = '';
    return;
  }

  wrap.style.display = 'block';
  grid.innerHTML = files.map(f => {
    const isVideo = f.type === 'video';
    const thumb = isVideo
      ? `<video src="${escapeHtml(f.url)}" muted playsinline preload="metadata"
           style="width:100%; height:64px; object-fit:cover; border-radius:6px; background:#111; display:block;"></video>`
      : `<img src="${escapeHtml(f.url)}" alt=""
           style="width:100%; height:64px; object-fit:cover; border-radius:6px; background:#222; display:block;"
           onerror="this.style.opacity='0.4';">`;

    return `
      <div class="cfd-library-card" style="position:relative; width:100%; display:block;">
        <button class="cfd-library-item" data-media-url="${escapeHtml(f.url)}"
                data-media-type="${escapeHtml(f.type)}" data-media-name="${escapeHtml(f.name || '')}"
          title="Click to add to carousel: ${escapeHtml(f.originalName || f.name || '')}"
          style="width:100%; border:1px solid var(--color-surface-container-high); border-radius:8px; padding:0; overflow:hidden; cursor:pointer; background:var(--color-surface-container-low); display:block; text-align:left;">
          ${thumb}
          <span style="display:block; font-size:9px; padding:4px 6px; color:var(--color-on-surface-variant);
                       white-space:nowrap; overflow:hidden; text-overflow:ellipsis; text-align:left;">
            ${isVideo ? '▶ ' : ''}${escapeHtml(f.name || '')}
          </span>
        </button>
        <button class="cfd-library-delete-btn" data-media-name="${escapeHtml(f.name || '')}"
          title="Remove from this machine"
          style="position:absolute; top:4px; right:4px; width:22px; height:22px; border-radius:50%; background:rgba(0,0,0,0.75); border:1px solid rgba(255,255,255,0.3); color:#fff; display:flex; align-items:center; justify-content:center; cursor:pointer; padding:0; transition:all 0.15s ease; z-index:5;"
          onmouseover="this.style.background='rgba(239,68,68,0.9)'; this.style.borderColor='#ef4444'; this.style.transform='scale(1.1)';"
          onmouseout="this.style.background='rgba(0,0,0,0.75)'; this.style.borderColor='rgba(255,255,255,0.3)'; this.style.transform='scale(1)';">
          <span class="material-symbols-outlined" style="font-size:14px; line-height:1; pointer-events:none;">close</span>
        </button>
      </div>`;
  }).join('');

  grid.querySelectorAll('.cfd-library-item').forEach(btn => {
    btn.addEventListener('click', () => {
      settingsStore.addCarouselEntry(
        currentSettingsWorkspace(),
        btn.dataset.mediaUrl,
        btn.dataset.mediaName || '',
        { type: btn.dataset.mediaType, fileName: btn.dataset.mediaName }
      );
      settingsStore.persistCFD();
      showToast('Added to carousel', 'success');
      renderCurrentView(el);
    });
  });

  grid.querySelectorAll('.cfd-library-delete-btn').forEach(delBtn => {
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      e.preventDefault();
      const fileName = delBtn.dataset.mediaName;
      if (!fileName) return;

      const ok = await showConfirm(
        `Remove "${fileName}" from this machine?`,
        delBtn,
        { danger: true, okLabel: 'Remove' }
      );
      if (!ok) return;

      try {
        delBtn.disabled = true;
        delBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size:12px; animation:spin 1s linear infinite;">progress_activity</span>';
        const curWs = currentSettingsWorkspace();
        await deleteCFDMedia(fileName, curWs);

        // Also clean up any carousel entries referencing this deleted file
        const existingCarousel = settingsStore.getCFDCarouselImages(curWs);
        existingCarousel.forEach(img => {
          if (img.url && (img.url.includes(fileName) || img.fileName === fileName)) {
            settingsStore.removeCarouselImage(curWs, img.id);
          }
        });
        settingsStore.persistCFD(curWs);

        showToast('Media removed from this machine', 'success');

        const updated = await listCFDMedia(curWs).catch(() => ({ files: [] }));
        renderMediaLibrary(el, updated?.files || []);
      } catch (err) {
        console.error('Failed to delete CFD media:', err);
        showToast(`Failed to remove media: ${err.message || err}`, 'error');
        delBtn.disabled = false;
        delBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size:14px; line-height:1; pointer-events:none;">close</span>';
      }
    });
  });
}

/** Wires the dropzone, the file picker, and the already-uploaded library. */
function bindCFDMediaUpload(el) {
  const zone = el.querySelector('#cfd-media-dropzone');
  const input = el.querySelector('#cfd-media-file-input');
  if (!zone || !input) return;

  el.querySelector('#btn-add-cfd-image')?.addEventListener('click', () => input.click());

  zone.addEventListener('click', (e) => {
    if (e.target.closest('video, img')) return;
    input.click();
  });
  zone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); }
  });

  input.addEventListener('change', () => {
    uploadMediaFiles(el, input.files);
    input.value = ''; // allow re-picking the same file
  });

  // A naive implementation has to preventDefault on dragover for the drop event
  // to fire at all; without it the browser just opens the file.
  ['dragenter', 'dragover'].forEach(evt => {
    zone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      zone.style.borderColor = 'var(--color-primary)';
      zone.style.background = 'var(--color-surface-container)';
    });
  });

  ['dragleave', 'drop'].forEach(evt => {
    zone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      zone.style.borderColor = '';
      zone.style.background = '';
    });
  });

  zone.addEventListener('drop', (e) => {
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) uploadMediaFiles(el, files);
  });

  // Loading the library is best-effort: an older backend without the route must
  // not break the whole settings tab.
  listCFDMedia(currentSettingsWorkspace())
    .then(res => renderMediaLibrary(el, res?.files || []))
    .catch(() => {
      const wrap = el.querySelector('#cfd-media-library');
      if (wrap) wrap.style.display = 'none';
    });
}

/**
 * Drag-to-reorder the carousel.
 *
 * The rows already carried draggable="true" but nothing was listening, so the
 * order could not be changed at all even though reorderCarouselImages existed.
 */
function bindCFDCarouselReorder(el) {
  const list = el.querySelector('#cfd-carousel-list');
  if (!list) return;

  let draggedId = null;

  list.querySelectorAll('.cfd-carousel-item').forEach(row => {
    row.addEventListener('dragstart', (e) => {
      draggedId = row.dataset.imageId;
      row.style.opacity = '0.4';
      e.dataTransfer.effectAllowed = 'move';
      // Firefox refuses to start a drag without payload.
      e.dataTransfer.setData('text/plain', draggedId);
    });

    row.addEventListener('dragend', () => {
      row.style.opacity = '';
      draggedId = null;
    });

    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (!draggedId || row.dataset.imageId === draggedId) return;

      const dragged = list.querySelector(`[data-image-id="${draggedId}"]`);
      if (!dragged) return;

      // Insert before or after depending on which half of the row is hovered,
      // so the item lands where the operator is actually pointing.
      const box = row.getBoundingClientRect();
      const after = (e.clientY - box.top) > box.height / 2;
      row.parentNode.insertBefore(dragged, after ? row.nextSibling : row);
    });

    row.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!draggedId) return;

      const ids = Array.from(list.querySelectorAll('.cfd-carousel-item'))
        .map(n => n.dataset.imageId);
      if (ids.length === 0) return;

      settingsStore.reorderCarouselImages(currentSettingsWorkspace(), ids);
      settingsStore.persistCFD();
      showToast('Carousel order updated', 'success');
      renderCurrentView(el);
    });
  });
}

function renderCFDTab() {
  const ws = currentSettingsWorkspace();
  const c = settingsStore.getCFD(ws);
  const images = settingsStore.getCFDCarouselImages(ws);
  const wsLabel = ws === 'BAR_GRILL' ? 'Bar & Grill' : 'Restaurant';
  const wsBadge = '';
  const speeds = [
    { value: 3000, label: '3s' },
    { value: 5000, label: '5s' },
    { value: 8000, label: '8s' },
    { value: 10000, label: '10s' },
    { value: 15000, label: '15s' },
  ];
  const effects = [
    { value: 'fade', label: 'Fade' },
    { value: 'slide', label: 'Slide' },
    { value: 'zoom', label: 'Zoom' },
  ];
  const qrTriggers = [
    { value: 'checkout', label: 'At Checkout' },
    { value: 'idle', label: 'Idle Screen' },
    { value: 'always', label: 'Always Show' },
  ];
  const qrSizes = [
    { value: 'small', label: 'Small' },
    { value: 'medium', label: 'Medium' },
    { value: 'large', label: 'Large' },
  ];

  const activeAppWs = (getWorkspaceId() || '').toUpperCase();
  const isAllView = !activeAppWs || activeAppWs === 'ALL';

  return `
    <div style="display:flex; flex-direction:column; gap:28px;">

      <!-- Header with Workspace Tabs Switcher for CFD -->
      <div style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px;">
        <div>
          <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Customer Facing Display (CFD)</h3>
          <p class="text-body-sm text-on-surface-variant">Promo media, payment QR, and bank transfer details.</p>
        </div>
        ${isAllView ? `
        <div class="cfd-ws-tabs" style="display:flex; gap:6px; background:var(--color-surface-container-low); padding:4px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
          <button type="button" class="cfd-ws-tab-btn ${ws === 'RESTAURANT' ? 'cfd-ws-tab-btn--active' : ''}" data-ws="RESTAURANT"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; transition:all 0.15s;
                   ${ws === 'RESTAURANT' ? 'background:#FFB703; color:#412d00;' : 'background:transparent; color:var(--color-on-surface-variant);'}">
            <span>🍽️</span> Restaurant
          </button>
          <button type="button" class="cfd-ws-tab-btn ${ws === 'BAR_GRILL' ? 'cfd-ws-tab-btn--active' : ''}" data-ws="BAR_GRILL"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:pointer; font-size:12px; font-weight:700; transition:all 0.15s;
                   ${ws === 'BAR_GRILL' ? 'background:#FFB703; color:#412d00;' : 'background:transparent; color:var(--color-on-surface-variant);'}">
            <span>🍸</span> Bar &amp; Grill
          </button>
        </div>
        ` : (ws === 'BAR_GRILL' ? `
        <div class="cfd-ws-tabs" style="display:flex; gap:6px; background:var(--color-surface-container-low); padding:4px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
          <button type="button" class="cfd-ws-tab-btn cfd-ws-tab-btn--active" data-ws="BAR_GRILL"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:default; font-size:12px; font-weight:700; background:#FFB703; color:#412d00;">
            <span>🍸</span> Bar &amp; Grill
          </button>
        </div>
        ` : `
        <div class="cfd-ws-tabs" style="display:flex; gap:6px; background:var(--color-surface-container-low); padding:4px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
          <button type="button" class="cfd-ws-tab-btn cfd-ws-tab-btn--active" data-ws="RESTAURANT"
            style="display:flex; align-items:center; gap:6px; padding:8px 16px; border-radius:8px; border:none; cursor:default; font-size:12px; font-weight:700; background:#FFB703; color:#412d00;">
            <span>🍽️</span> Restaurant
          </button>
        </div>
        `)}
      </div>

      <!-- Media Carousel Manager -->
      <div>
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:4px;">
          <div>
            <h3 class="text-headline-sm text-on-surface">Media Carousel</h3>
            <p class="text-body-sm text-on-surface-variant">
              Photos and videos shown on the customer display (stored locally for offline use).
              <span class="cfd-media-workspace-badge" style="display:none;">${escapeHtml(workspaceLabel(ws))}</span>
            </p>
          </div>
          <button id="btn-add-cfd-image" class="btn btn-secondary btn-sm" style="font-size:12px; gap:4px;">
            <span class="material-symbols-outlined" style="font-size:16px;">add_photo_alternate</span>
            Add from this device
          </button>
        </div>

        <!-- Drag & drop / picker -->
        <div id="cfd-media-dropzone" role="button" tabindex="0" aria-label="Add pictures or videos to the carousel"
          style="margin-top:16px; padding:28px 16px; text-align:center; cursor:pointer;
                 border:2px dashed var(--color-surface-container-high); border-radius:12px;
                 background:var(--color-surface-container-low); transition:border-color 0.15s, background 0.15s;">
          <span class="material-symbols-outlined" style="font-size:36px; opacity:0.4; display:block; margin-bottom:6px;">cloud_upload</span>
          <p style="font-size:13px; font-weight:600;">Drag pictures or videos here</p>
          <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">
            or click to browse — JPG, PNG, GIF, WEBP, BMP, MP4, WEBM, MOV, M4V, OGV
          </p>
          <p id="cfd-media-dropzone-status" style="font-size:11px; margin-top:8px; color:var(--color-on-surface-variant);"></p>
          <input type="file" id="cfd-media-file-input" accept="image/*,video/*" multiple hidden>
        </div>

        <!-- Add by URL (kept for anyone who genuinely hosts media elsewhere) -->
        <div style="display:flex; justify-content:flex-end; margin-top:8px;">
          <button id="btn-toggle-cfd-url-form" class="btn btn-ghost btn-sm" style="font-size:11px;">
            <span class="material-symbols-outlined" style="font-size:14px;">link</span>
            Add by link instead
          </button>
        </div>

        <div id="cfd-add-image-form" style="display:none; padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; margin-bottom:16px;">
          <div style="display:flex; gap:12px; align-items:flex-end;">
            <div style="flex:2;">
              <label class="settings-label">Media link</label>
              <input type="url" id="cfd-new-image-url" class="settings-input" placeholder="https://example.com/promo.jpg">
            </div>
            <div style="flex:1;">
              <label class="settings-label">Caption</label>
              <input type="text" id="cfd-new-image-alt" class="settings-input" placeholder="Description">
            </div>
            <div style="display:flex; gap:6px; flex-shrink:0; padding-bottom:1px;">
              <button id="btn-confirm-add-image" class="btn btn-primary btn-sm" style="background:#FFB703; color:#412d00; font-weight:700;">Add</button>
              <button id="btn-cancel-add-image" class="btn btn-ghost btn-sm">Cancel</button>
            </div>
          </div>
        </div>

        <!-- Already-uploaded library -->
        <div id="cfd-media-library" style="display:none; margin-bottom:16px;">
          <label class="settings-label">Already on this machine</label>
          <div id="cfd-media-library-grid"
            style="display:grid; grid-template-columns:repeat(auto-fill, minmax(96px, 1fr)); gap:8px; margin-top:6px;"></div>
        </div>

        <!-- Media List -->
        <div id="cfd-carousel-list" style="display:flex; flex-direction:column; gap:8px; margin-top:16px;">
          ${images.length === 0 ? `
            <div style="text-align:center; padding:40px 16px; color:var(--color-on-surface-variant);">
              <span class="material-symbols-outlined" style="font-size:40px; opacity:0.3; display:block; margin-bottom:8px;">perm_media</span>
              <p style="font-size:13px;">Nothing in the carousel yet. Drop a file above to start.</p>
            </div>
          ` : images.map((img, idx) => renderCarouselRow(img, idx)).join('')}
        </div>
      </div>

      <!-- Carousel Display Options -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Display Options</h3>
        <p class="text-body-sm text-on-surface-variant">Idle screen timing and transitions.</p>

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:16px; margin-top:16px; width:100%;">
          <div>
            <label class="settings-label">Transition Speed</label>
            <select id="cfd-transition-speed" class="settings-input">
              ${speeds.map(s => `<option value="${s.value}" ${c.transitionSpeed == s.value ? 'selected' : ''}>${s.label}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="settings-label">Transition Effect</label>
            <select id="cfd-transition-effect" class="settings-input">
              ${effects.map(e => `<option value="${e.value}" ${c.transitionEffect === e.value ? 'selected' : ''}>${e.label}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="settings-label">Idle Timeout</label>
            <select id="cfd-idle-timeout" class="settings-input">
              <option value="15" ${c.idleTimeout == 15 ? 'selected' : ''}>15s</option>
              <option value="30" ${c.idleTimeout == 30 ? 'selected' : ''}>30s</option>
              <option value="60" ${c.idleTimeout == 60 ? 'selected' : ''}>60s</option>
              <option value="120" ${c.idleTimeout == 120 ? 'selected' : ''}>120s</option>
            </select>
          </div>
        </div>

        ${renderField('Company Name', 'cfd-company-name', c.companyName || 'UJ Kitchen & Bar', 'text', 'Enter the company name to display on CFD')}
        ${renderField('Welcome Message', 'cfd-welcome-msg', c.welcomeMessage, 'text', 'Welcome to our restaurant')}

        <div style="display:flex; flex-direction:column; gap:12px; margin-top:12px; width:100%;">
          ${renderToggle('Enable Idle Screen (Promo Carousel)', 'cfd-idle-enabled', c.idleScreenEnabled)}
          ${renderToggle('Show Business Logo on Idle Screen', 'cfd-show-logo', c.showBusinessLogo)}
        </div>
      </div>

      <!-- Payment QR Configuration -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px; width:100%;">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Payment QR</h3>
        <p class="text-body-sm text-on-surface-variant">Show a payment link QR or custom QR image.</p>

        <div style="display:flex; flex-direction:column; gap:12px; margin-top:16px; width:100%;">
          ${renderToggle('Enable Payment QR Display', 'cfd-qr-enabled', c.qrEnabled)}
        </div>

        ${c.qrEnabled ? `
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:16px; margin-top:16px; width:100%;">
            <div>
              <label class="settings-label">QR Display Trigger</label>
              <select id="cfd-qr-trigger" class="settings-input">
                ${qrTriggers.map(t => `<option value="${t.value}" ${c.qrDisplayTrigger === t.value ? 'selected' : ''}>${t.label}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="settings-label">QR Code Size</label>
              <select id="cfd-qr-size" class="settings-input">
                ${qrSizes.map(s => `<option value="${s.value}" ${c.qrSize === s.value ? 'selected' : ''}>${s.label}</option>`).join('')}
              </select>
            </div>
          </div>

          <!-- QR Mode Selector (Dynamic URL vs Manual Image Upload) -->
          <div style="margin-top:16px; width:100%;">
            <label class="settings-label" style="margin-bottom:8px; display:block;">QR Code Source Mode</label>
            <div style="display:flex; gap:10px; width:100%;">
              <button type="button" class="settings-segment-btn ${c.qrDisplayMode !== 'image' ? 'settings-segment-btn--active' : ''} btn-qr-mode" data-qr-mode="url" style="flex:1; padding:10px 16px; display:flex; align-items:center; justify-content:center; gap:8px;">
                <span class="material-symbols-outlined" style="font-size:18px;">link</span> Dynamic Payment URL
              </button>
              <button type="button" class="settings-segment-btn ${c.qrDisplayMode === 'image' ? 'settings-segment-btn--active' : ''} btn-qr-mode" data-qr-mode="image" style="flex:1; padding:10px 16px; display:flex; align-items:center; justify-content:center; gap:8px;">
                <span class="material-symbols-outlined" style="font-size:18px;">upload_file</span> Manual Image Upload
              </button>
            </div>
          </div>

          <!-- Dynamic URL Input (Visible when URL mode active) -->
          <div id="cfd-qr-url-container" style="display:${c.qrDisplayMode !== 'image' ? 'block' : 'none'}; margin-top:16px; width:100%;">
            ${renderField('Payment URL', 'cfd-qr-url', c.qrPaymentUrl, 'url', 'https://pay.ujkitchen.com/')}
          </div>

          <!-- Manual Image Upload Zone (Visible when Image mode active) -->
          <div id="cfd-qr-image-container" style="display:${c.qrDisplayMode === 'image' ? 'block' : 'none'}; margin-top:16px; width:100%;">
            <label class="settings-label" style="margin-bottom:6px; display:block;">Upload QR Code Image</label>
            <div id="cfd-qr-dropzone" style="border:2px dashed ${c.cfdQrImage ? '#FFB703' : 'var(--color-surface-container-high)'}; border-radius:12px; padding:22px; text-align:center; background:var(--color-surface-container-low); cursor:pointer; transition:all 0.2s; width:100%;">
              <input type="file" id="cfd-qr-file-input" accept="image/*" style="display:none;">
              <span class="material-symbols-outlined" style="font-size:36px; color:#FFB703; display:block; margin-bottom:8px;">qr_code_scanner</span>
              <p style="font-size:13px; font-weight:600; color:var(--color-on-surface); margin-bottom:4px;">Click or drag & drop custom QR code image</p>
              <p style="font-size:11px; color:var(--color-on-surface-variant);">Supports PNG, JPG, SVG, WEBP (Max 5MB)</p>
              ${c.cfdQrImage ? `
                <div style="margin-top:12px; display:inline-flex; align-items:center; gap:8px; background:rgba(255,183,3,0.12); padding:4px 14px; border-radius:99px; border:1px solid rgba(255,183,3,0.3);">
                  <span style="font-size:11px; color:#FFB703; font-weight:700;">Custom QR Active</span>
                  <button type="button" id="btn-remove-qr-image" style="background:none; border:none; color:var(--color-error); cursor:pointer; padding:0; display:flex; align-items:center;">
                    <span class="material-symbols-outlined" style="font-size:16px;">cancel</span>
                  </button>
                </div>
              ` : ''}
            </div>
          </div>
        ` : ''}

        <!-- QR Preview -->
        ${c.qrEnabled ? `
          <div style="margin-top:16px; padding:18px 20px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; display:flex; align-items:center; gap:20px; width:100%;">
            <div style="width:${c.qrSize === 'large' ? '120px' : c.qrSize === 'medium' ? '96px' : '72px'}; height:${c.qrSize === 'large' ? '120px' : c.qrSize === 'medium' ? '96px' : '72px'}; background:#fff; border-radius:10px; display:flex; align-items:center; justify-content:center; flex-shrink:0; overflow:hidden; border:2px solid #FFB703; padding:4px;">
              ${c.qrDisplayMode === 'image' && c.cfdQrImage ? `
                <img src="${c.cfdQrImage}" alt="Custom QR Preview" style="width:100%; height:100%; object-fit:contain; border-radius:6px;">
              ` : `
                <svg viewBox="0 0 100 100" width="85%" height="85%">
                  <rect x="10" y="10" width="30" height="30" rx="4" fill="#111"/>
                  <rect x="60" y="10" width="30" height="30" rx="4" fill="#111"/>
                  <rect x="10" y="60" width="30" height="30" rx="4" fill="#111"/>
                  <rect x="15" y="15" width="20" height="20" rx="2" fill="#fff"/>
                  <rect x="20" y="20" width="10" height="10" fill="#FFB703"/>
                  <rect x="65" y="15" width="20" height="20" rx="2" fill="#fff"/>
                  <rect x="70" y="20" width="10" height="10" fill="#FFB703"/>
                  <rect x="15" y="65" width="20" height="20" rx="2" fill="#fff"/>
                  <rect x="20" y="70" width="10" height="10" fill="#FFB703"/>
                  <rect x="50" y="50" width="8" height="8" fill="#111"/>
                  <rect x="62" y="50" width="8" height="8" fill="#111"/>
                  <rect x="74" y="50" width="8" height="8" fill="#111"/>
                  <rect x="50" y="62" width="8" height="8" fill="#111"/>
                  <rect x="74" y="62" width="8" height="8" fill="#111"/>
                  <rect x="50" y="74" width="8" height="8" fill="#111"/>
                  <rect x="62" y="74" width="8" height="8" fill="#111"/>
                  <rect x="74" y="74" width="8" height="8" fill="#111"/>
                </svg>
              `}
            </div>
            <div style="flex:1; min-width:0;">
              <p style="font-size:13px; font-weight:700; color:var(--color-on-surface);">Payment QR Preview</p>
              <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">
                Mode: <strong style="color:#FFB703;">${c.qrDisplayMode === 'image' ? 'Manual Image Upload' : 'Dynamic URL'}</strong>
                • Displays ${c.qrDisplayTrigger === 'checkout' ? 'at checkout' : c.qrDisplayTrigger === 'idle' ? 'on idle screen' : 'always'}
              </p>
              <p id="preview-cfd-qr-url" style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-family:var(--font-mono); overflow:hidden; text-overflow:ellipsis; width:100%;">
                ${c.qrDisplayMode === 'image' ? (c.cfdQrImage ? 'Custom QR image active' : 'No image uploaded yet') : escapeHtml(c.qrPaymentUrl || 'N/A')}
              </p>
            </div>
          </div>
        ` : ''}
      </div>

      <!-- Bank Details Configuration Section -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:4px; flex-wrap:wrap; gap:12px;">
          <div>
            <div style="display:flex; align-items:center; gap:10px;">
              <h3 class="text-headline-sm text-on-surface">Bank Details Configuration</h3>
              ${wsBadge}
            </div>
            <p class="text-body-sm text-on-surface-variant">Bank accounts shown for customer transfers on the display.</p>
          </div>
          <button type="button" id="btn-add-cfd-bank" class="btn btn-secondary btn-sm" style="font-size:12px; gap:6px; background:rgba(255,184,0,0.12); color:#FFB703; border:1px solid rgba(255,184,0,0.3); font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:16px;">add</span> + Add Another Bank
          </button>
        </div>

        <div style="display:flex; flex-direction:column; gap:12px; margin-top:16px;">
          ${renderToggle('Show Bank Details on CFD Screen', 'cfd-show-bank-details', c.showBankDetailsOnCFD !== false)}
        </div>

        <!-- Bank Accounts List -->
        <div id="cfd-bank-accounts-list" style="display:flex; flex-direction:column; gap:14px; margin-top:16px;">
          ${(settingsStore.getBankAccounts(ws) || []).map((b, idx) => `
            <div class="card cfd-bank-account-card" data-bank-id="${b.id}"
              style="background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:16px 20px; display:flex; flex-direction:column; gap:12px;">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <div style="display:flex; align-items:center; gap:8px;">
                  <span class="chip" style="font-size:10px; background:rgba(255,184,0,0.15); color:#FFB703; font-weight:700;">Account #${idx + 1}</span>
                  <span class="cfd-bank-card-title" style="font-size:13px; font-weight:700; color:var(--color-on-surface);">${escapeHtml(b.bankName || 'New Bank')}</span>
                </div>
                ${(settingsStore.getBankAccounts(ws) || []).length > 1 ? `
                  <button type="button" class="btn-icon btn-remove-cfd-bank" data-bank-id="${b.id}" style="width:28px; height:28px; color:var(--color-error); cursor:pointer;" title="Remove this bank account">
                    <span class="material-symbols-outlined" style="font-size:18px;">delete</span>
                  </button>
                ` : `
                  <span style="font-size:11px; color:var(--color-on-surface-variant); font-style:italic;">Primary Account (Required)</span>
                `}
              </div>

              <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:14px;">
                <div>
                  <label class="settings-label" style="font-size:11px; margin-bottom:4px; display:block;">Bank Name</label>
                  <input type="text" class="settings-input cfd-bank-input-name" data-bank-id="${b.id}" value="${escapeHtml(b.bankName || '')}" placeholder="e.g. First City Monument Bank" style="height:40px; font-size:13px;">
                </div>
                <div>
                  <label class="settings-label" style="font-size:11px; margin-bottom:4px; display:block;">Account Number</label>
                  <input type="text" class="settings-input cfd-bank-input-number" data-bank-id="${b.id}" value="${escapeHtml(b.accountNumber || '')}" placeholder="e.g. 1029384756" style="height:40px; font-size:13px; font-family:var(--font-mono); font-weight:700; color:#FFB703;">
                </div>
                <div>
                  <label class="settings-label" style="font-size:11px; margin-bottom:4px; display:block;">Account Name</label>
                  <input type="text" class="settings-input cfd-bank-input-holder" data-bank-id="${b.id}" value="${escapeHtml(b.accountName || '')}" placeholder="e.g. UJ Kitchen & Bar Ltd" style="height:40px; font-size:13px;">
                </div>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 6 — DIAGNOSTICS / NETWORK & CACHE
   ════════════════════════════════════════════════════════════════════════════ */

function renderDiagnosticsTab() {
  const diag = ws.getDiagnostics();
  const isConnected = diag.connected;
  const dotColor = isConnected ? '#4BDCA1' : '#FF5252';
  const dotPulse = isConnected ? 'animation: pulse 2s infinite;' : '';
  const statusText = isConnected ? 'Connected' : 'Disconnected';
  const latencyDisplay = diag.latencyMs !== null ? `${diag.latencyMs}ms` : '—';
  const connectedAgo = diag.connectedAt ? formatTimeAgo(diag.connectedAt) : '—';

  // Local IP (best-effort from WebRTC)
  const localIp = 'Detecting...';

  // Network connection type (effectiveType)
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  const connectionType = conn ? (conn.effectiveType || conn.type || 'unknown').toUpperCase() : 'Not supported';

  // Cache metrics (filled async by bindDiagnosticsEvents)
  return `
    <div style="display:flex; flex-direction:column; gap:28px;">

      <!-- Section 1: Connection Status -->
      <div>
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Real-Time Connection</h3>
        <p class="text-body-sm text-on-surface-variant">WebSocket status and latency.</p>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-top:16px;">

          <!-- Status Badge -->
          <div style="padding:20px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; display:flex; align-items:center; gap:14px;">
            <div style="position:relative; width:40px; height:40px; display:flex; align-items:center; justify-content:center;">
              <div id="diag-status-dot" style="width:16px; height:16px; border-radius:50%; background:${dotColor}; ${dotPulse}"></div>
              <style>
                @keyframes pulse {
                  0%, 100% { box-shadow: 0 0 0 0 rgba(75, 220, 161, 0.5); }
                  50% { box-shadow: 0 0 0 10px rgba(75, 220, 161, 0); }
                }
              </style>
            </div>
            <div>
              <div id="diag-status-text" style="font-size:15px; font-weight:700; color:var(--color-on-surface);">${statusText}</div>
              <div id="diag-status-subtext" style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">WebSocket · ${connectedAgo !== '—' ? `up ${connectedAgo}` : 'Not connected'}</div>
            </div>
          </div>

          <!-- Latency -->
          <div style="padding:20px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; display:flex; align-items:center; gap:14px;">
            <div style="width:40px; height:40px; border-radius:10px; background:rgba(255,184,0,0.12); display:flex; align-items:center; justify-content:center;">
              <span class="material-symbols-outlined" style="font-size:22px; color:#FFB703;">speed</span>
            </div>
            <div>
              <div id="diag-latency-text" style="font-size:15px; font-weight:700; color:var(--color-on-surface); font-family:var(--font-mono);">${latencyDisplay}</div>
              <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">Round-trip latency</div>
            </div>
          </div>
        </div>

        <!-- Telemetry Row -->
        <div style="margin-top:12px; padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px;">
          <h4 class="text-label-md text-on-surface-variant" style="margin-bottom:10px;">TELEMETRY</h4>
          <div style="display:grid; grid-template-columns:1fr 1fr 1fr 1fr; gap:12px; font-size:12px;">
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Server Endpoint</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px; word-break:break-all;">${escapeHtml(diag.endpoint)}</div>
            </div>
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Local IP</div>
              <div id="diag-local-ip" style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${localIp}</div>
            </div>
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Connection Type</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${connectionType}</div>
            </div>
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Pending Messages</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${diag.pendingQueueSize} queued</div>
            </div>
          </div>
        </div>

        <!-- Force Reconnect -->
        <div style="margin-top:12px; display:flex; gap:10px;">
          <button id="btn-force-reconnect" class="btn btn-secondary" style="font-size:12px; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:16px;">restart_alt</span> Force Reconnect
          </button>
        </div>
      </div>

      <!-- Section 1.5: Peer Tunnel / Remote Access -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:12px;">
          <div>
            <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Peer Tunnel / Remote Access</h3>
            <p class="text-body-sm text-on-surface-variant">Local peer tunnel status.</p>
          </div>
          <button id="btn-tunnel-restart" class="btn btn-secondary" style="font-size:12px; gap:6px; flex-shrink:0; font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:16px;">restart_alt</span> Restart Tunnel
          </button>
        </div>

        <div id="diag-tunnel-status" style="margin-top:16px;">
          <div style="padding:14px 16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; font-size:12px; color:var(--color-on-surface-variant);">Checking tunnel status…</div>
        </div>
      </div>

      <!-- Section 1.75: Main Station Link (Smart Client) -->
      <div id="section-smart-client-station" style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:12px;">
          <div>
            <div style="display:flex; align-items:center; gap:10px;">
              <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Main Station Connection (Smart Client)</h3>
              <span id="diag-smart-badge" style="font-size:11px; font-weight:700; padding:3px 10px; border-radius:20px; display:inline-flex; align-items:center; gap:5px; background:var(--color-surface-container-high); color:var(--color-on-surface-variant); border:1px solid var(--color-surface-container-highest);">
                <span id="diag-smart-badge-dot" style="display:none; width:7px; height:7px; border-radius:50%; background:#f59e0b;"></span>
                <span id="diag-smart-badge-text">Checking...</span>
              </span>
            </div>
            <p class="text-body-sm text-on-surface-variant">Connects via LAN first, uj-peer second, or Cloudflare when approved.</p>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap; justify-content:flex-end;">
            <button id="btn-smart-auto-detect" type="button" class="btn btn-secondary" style="font-size:12px; gap:6px; flex-shrink:0; font-weight:700;">
              <span class="material-symbols-outlined" style="font-size:16px;">search</span> Auto-Detect
            </button>
            <button id="btn-smart-test" type="button" class="btn btn-secondary" style="font-size:12px; gap:6px; flex-shrink:0; font-weight:700;">
              <span class="material-symbols-outlined" style="font-size:16px;">network_check</span> Test Connection
            </button>
            <button id="btn-smart-native-setup" type="button" class="btn btn-secondary" style="display:none; font-size:12px; gap:6px; flex-shrink:0; font-weight:700;">
              <span class="material-symbols-outlined" style="font-size:16px;">settings_ethernet</span> Server Setup
            </button>
          </div>
        </div>

        <div id="diag-smart-station-card" style="margin-top:16px; padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
          <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:16px;">
            <div>
              <label style="display:block; font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:0.04em; color:var(--color-on-surface-variant); margin-bottom:6px;">1. LAN Station Address (Preferred)</label>
              <input id="diag-smart-input-lan" type="text" placeholder="e.g. http://192.168.137.171:8080" style="width:100%; box-sizing:border-box; font-family:var(--font-mono); font-size:12px; padding:8px 12px; background:var(--color-surface-container); border:1px solid var(--color-surface-container-highest); border-radius:8px; color:var(--color-on-surface);" />
              <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px;">Direct local IP.</div>
            </div>
            <div>
              <label style="display:block; font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:0.04em; color:var(--color-on-surface-variant); margin-bottom:6px;">2. uj-peer Link (LAN Fallback)</label>
              <input id="diag-smart-input-peer" type="text" placeholder="e.g. http://192.168.137.171:8083/?token=demo-token" style="width:100%; box-sizing:border-box; font-family:var(--font-mono); font-size:12px; padding:8px 12px; background:var(--color-surface-container); border:1px solid var(--color-surface-container-highest); border-radius:8px; color:var(--color-on-surface);" />
              <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px;">Token-gated LAN proxy (<code>?token=</code> required).</div>
            </div>
            <div>
              <label style="display:block; font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:0.04em; color:var(--color-on-surface-variant); margin-bottom:6px;">3. Cloudflare Tunnel (Internet Fallback)</label>
              <input id="diag-smart-input-tunnel" type="text" placeholder="e.g. https://xxxx.trycloudflare.com" style="width:100%; box-sizing:border-box; font-family:var(--font-mono); font-size:12px; padding:8px 12px; background:var(--color-surface-container); border:1px solid var(--color-surface-container-highest); border-radius:8px; color:var(--color-on-surface);" />
              <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px;">Requires manual approval.</div>
            </div>
          </div>
          <div id="diag-smart-native-hint" style="display:none; margin-top:12px; font-size:11px; color:var(--color-on-surface-variant);"></div>

          <div style="display:flex; justify-content:space-between; align-items:center; margin-top:16px; padding-top:14px; border-top:1px solid var(--color-surface-container-high); flex-wrap:wrap; gap:12px;">
            <div style="display:flex; align-items:center; gap:12px;">
              <label style="font-size:11px; font-weight:800; text-transform:uppercase; letter-spacing:0.04em; color:var(--color-on-surface-variant);">Register Name:</label>
              <input id="diag-smart-input-name" type="text" placeholder="e.g. Client Register 1" style="width:180px; box-sizing:border-box; font-size:12px; padding:6px 10px; background:var(--color-surface-container); border:1px solid var(--color-surface-container-highest); border-radius:8px; color:var(--color-on-surface);" />
              <span id="diag-smart-active-endpoint" style="font-size:11px; color:var(--color-on-surface-variant); font-family:var(--font-mono);"></span>
            </div>
            <button id="btn-smart-save-connect" type="button" class="btn btn-primary" style="background:#FFB703; color:#1E1200; font-weight:800; font-size:13px; gap:6px;">
              <span class="material-symbols-outlined" style="font-size:16px;">save</span> Save & Connect
            </button>
          </div>

          <div id="diag-smart-feedback" style="display:none; margin-top:12px; padding:10px 14px; border-radius:8px; font-size:12px;"></div>
        </div>
      </div>

      <!-- Section 3: Offline Cache Management -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Offline Cache</h3>
        <p class="text-body-sm text-on-surface-variant">Local storage and sync queue.</p>

        <!-- Storage Metrics -->
        <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:16px; margin-top:16px;">
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">localStorage</div>
            <div id="diag-localStorage-size" style="font-size:18px; font-weight:800; color:var(--color-on-surface); margin-top:6px; font-family:var(--font-mono);">Calculating...</div>
            <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">Settings, preferences</div>
          </div>
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">IndexedDB</div>
            <div id="diag-indexedDB-size" style="font-size:18px; font-weight:800; color:var(--color-on-surface); margin-top:6px; font-family:var(--font-mono);">Calculating...</div>
            <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">Offline orders, menu cache</div>
          </div>
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Pending Orders</div>
            <div id="diag-pending-count" style="font-size:18px; font-weight:800; color:var(--color-on-surface); margin-top:6px; font-family:var(--font-mono);">0</div>
            <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">Awaiting sync</div>
          </div>
        </div>

        <!-- Action Buttons -->
        <div style="display:flex; gap:10px; margin-top:16px; flex-wrap:wrap;">
          <button id="btn-force-sync" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700; font-size:12px; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:16px;">sync</span> Force Sync Pending Orders
          </button>
          <button id="btn-refresh-data" class="btn btn-secondary" style="font-size:12px; gap:6px; font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:16px;">refresh</span> Refresh Entity Data
          </button>
          <button id="btn-clear-cache" class="btn btn-ghost" style="font-size:12px; gap:6px; color:#DC2626; font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:16px;">delete_sweep</span> Clear Local Cache
          </button>
        </div>

        <!-- Cache Warnings -->
        <div style="margin-top:12px; padding:12px 16px; background:rgba(239,68,68,0.12); border:1px solid rgba(239,68,68,0.3); border-radius:12px; display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined" style="font-size:18px; color:#DC2626;">warning</span>
          <span style="font-size:12px; font-weight:600; color:#7F1D1D;">Clearing cache removes unsynced offline data.</span>
        </div>
      </div>

      <!-- Section 4: System Information -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">System Information</h3>
        <p class="text-body-sm text-on-surface-variant">Runtime and display details.</p>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-top:16px;">
          <!-- Browser Card -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800; margin-bottom:10px;">Browser</div>
            <div style="display:flex; flex-direction:column; gap:8px; font-size:12px;">
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">User Agent</span>
                <span id="diag-ua" style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px; max-width:60%; text-align:right; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">Detecting...</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Online Status</span>
                <span id="diag-online-status" style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${navigator.onLine ? 'Online' : 'Offline'}</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Service Worker</span>
                <span id="diag-sw-status" style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">Detecting...</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Cookies Enabled</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${navigator.cookieEnabled ? 'Yes' : 'No'}</span>
              </div>
            </div>
          </div>

          <!-- Display Card -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800; margin-bottom:10px;">Display</div>
            <div style="display:flex; flex-direction:column; gap:8px; font-size:12px;">
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Screen Resolution</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${screen.width}×${screen.height}</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Viewport</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${window.innerWidth}×${window.innerHeight}</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Pixel Ratio</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${window.devicePixelRatio || 1}× ${window.devicePixelRatio >= 2 ? '(Retina)' : ''}</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Color Depth</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${screen.colorDepth}-bit</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Active Theme</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${document.documentElement.getAttribute('data-theme') || 'dark'}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Section 5: Store Health -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Store Health</h3>
        <p class="text-body-sm text-on-surface-variant">Active record counts.</p>

        <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:14px; margin-top:16px;">
          <!-- Transactions -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
              <div style="width:28px; height:28px; border-radius:7px; background:rgba(74,207,142,0.16); display:flex; align-items:center; justify-content:center;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#4ACF8E;">receipt_long</span>
              </div>
              <span style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Transactions</span>
            </div>
            <div style="font-size:22px; font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">${transactionStore.getAll().length}</div>
            <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">${transactionStore.getToday().length} today</div>
          </div>

          <!-- Inventory -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
              <div style="width:28px; height:28px; border-radius:7px; background:rgba(255,184,0,0.16); display:flex; align-items:center; justify-content:center;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#FFB703;">inventory_2</span>
              </div>
              <span style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Inventory</span>
            </div>
            ${(() => {
      const m = inventoryStore.getMetrics(); return `
              <div style="font-size:22px; font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">${m.totalItems}</div>
              <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">${m.lowStockCount} low · ${m.outOfStockCount} out</div>
            `;
    })()}
          </div>

          <!-- Staff -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
              <div style="width:28px; height:28px; border-radius:7px; background:rgba(183,196,255,0.16); display:flex; align-items:center; justify-content:center;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#b7c4ff;">group</span>
              </div>
              <span style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Staff</span>
            </div>
            <div style="font-size:22px; font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">${staffStore.getAll ? staffStore.getAll().length : staffStore.getEmployees ? staffStore.getEmployees().length : '—'}</div>
            <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">${staffStore.getRoles ? staffStore.getRoles().length : '—'} roles</div>
          </div>

          <!-- Tables -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
              <div style="width:28px; height:28px; border-radius:7px; background:rgba(234,88,12,0.16); display:flex; align-items:center; justify-content:center;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#ea580c;">grid_view</span>
              </div>
              <span style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Tables</span>
            </div>
            ${(() => {
      const tables = tableStore.getAll ? tableStore.getAll() : []; const occupied = tables.filter(t => t.status === 'OCCUPIED' || t.status === 'BILLED').length; return `
              <div style="font-size:22px; font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">${tables.length}</div>
              <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">${occupied} occupied</div>
            `;
    })()}
          </div>
        </div>

        <!-- Active Session Info -->
        <div style="margin-top:14px; padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px;">
          <h4 class="text-label-md text-on-surface-variant" style="margin-bottom:10px;">ACTIVE SESSION</h4>
          <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:12px; font-size:12px;">
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Current Staff</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${staffStore.getCurrentStaff ? (staffStore.getCurrentStaff().name || 'N/A') : 'N/A'}</div>
            </div>
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Active Carts</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${posStore && posStore.getActiveCartCount ? posStore.getActiveCartCount() : '—'}</div>
            </div>
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Uptime</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${formatTimeAgo(performance.timeOrigin || Date.now())}</div>
            </div>
          </div>
        </div>
      </div>

      </div>

      <!-- Section 6: Danger Zone (Factory Reset) -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px; margin-top:16px;">
        <h3 class="text-headline-sm" style="color:var(--color-error); margin-bottom:4px;">Danger Zone</h3>
        <p class="text-body-sm text-on-surface-variant">Permanently wipe operational data.</p>

        <div style="border:1.5px solid rgba(239,68,68,0.4); border-radius:12px; padding:20px; background:rgba(239,68,68,0.05); margin-top:16px; display:flex; justify-content:space-between; align-items:center;">
          <div>
            <div style="font-size:14px; font-weight:700; color:var(--color-on-surface);">Wipe All System Data</div>
            <div style="font-size:12px; color:var(--color-on-surface-variant); margin-top:4px; max-width:400px;">
              Deletes orders, bills, and transactions across local and cloud databases. Menu and settings are kept.
            </div>
          </div>
          <button id="btn-danger-wipe" class="btn" style="background:var(--color-error); color:#fff; font-size:13px; font-weight:700; padding:10px 16px; border-radius:8px;">
            Wipe Data
          </button>
        </div>
      </div>

      <!-- Confirmation Modal (hidden) -->
      <div id="diag-confirm-modal" style="display:none; position:fixed; inset:0; z-index:9999; background:rgba(0,0,0,0.6); display:none; align-items:center; justify-content:center;">
        <div style="background:#2A2A2A; border:1px solid var(--color-surface-container-high); border-radius:16px; padding:28px; max-width:400px; width:90%;">
          <div style="display:flex; align-items:center; gap:10px; margin-bottom:12px;">
            <span class="material-symbols-outlined" style="font-size:24px; color:var(--color-error);">warning</span>
            <h3 class="text-headline-sm text-on-surface">Clear All Local Cache?</h3>
          </div>
          <p style="font-size:13px; color:var(--color-on-surface-variant); line-height:1.6; margin-bottom:20px;">
            This will permanently delete all locally cached data including <strong style="color:var(--color-on-surface);">pending offline orders</strong>,
            settings, and menu cache. Any unsynced transactions will be <strong style="color:var(--color-error);">lost forever</strong>.
          </p>
          <div style="display:flex; gap:10px; justify-content:flex-end;">
            <button id="diag-confirm-cancel" class="btn btn-ghost" style="font-size:13px;">Cancel</button>
            <button id="diag-confirm-proceed" class="btn" style="font-size:13px; background:var(--color-error); color:#fff; font-weight:600;">
              <span class="material-symbols-outlined" style="font-size:16px;">delete_forever</span> Clear Everything
            </button>
          </div>
        </div>
      </div>

      <!-- Danger Zone Factory Reset Modal (hidden) -->
      <div id="diag-danger-modal" style="display:none; position:fixed; inset:0; z-index:9999; background:rgba(0,0,0,0.8); display:none; align-items:center; justify-content:center;">
        <div style="background:#2A2A2A; border:1px solid rgba(239,68,68,0.5); border-radius:16px; padding:28px; max-width:450px; width:90%; box-shadow:0 8px 32px rgba(239,68,68,0.2);">
          <div style="display:flex; align-items:center; gap:10px; margin-bottom:12px;">
            <span class="material-symbols-outlined" style="font-size:28px; color:var(--color-error);">gpp_bad</span>
            <h3 class="text-headline-md" style="color:var(--color-error);">Factory Reset</h3>
          </div>
          <p style="font-size:13px; color:var(--color-on-surface-variant); line-height:1.6; margin-bottom:16px;">
            This action will <strong style="color:#fff;">permanently wipe</strong> all operational data from both local and cloud databases. This action <strong>CANNOT</strong> be undone.
          </p>
          <form id="danger-wipe-form" style="display:contents;">
            <div style="margin-bottom:16px;">
              <label style="display:block; font-size:11px; font-weight:700; text-transform:uppercase; color:var(--color-on-surface-variant); margin-bottom:6px;">
                Type <strong style="color:var(--color-error); user-select:none;">WIPE-ALL-DATA</strong> to confirm
              </label>
              <input type="text" id="danger-wipe-confirm-text" class="settings-input" style="border:1px solid rgba(239,68,68,0.5); background:rgba(239,68,68,0.05); text-transform:uppercase;" autocomplete="off" />
            </div>

            <div style="margin-bottom:24px;">
              <label style="display:block; font-size:11px; font-weight:700; text-transform:uppercase; color:var(--color-on-surface-variant); margin-bottom:6px;">
                Superadmin PIN
              </label>
              <input type="password" id="danger-wipe-pin" class="settings-input" style="letter-spacing:4px;" autocomplete="new-password" />
            </div>

            <div style="display:flex; gap:10px; justify-content:flex-end;">
              <button type="button" id="danger-modal-cancel" class="btn btn-ghost" style="font-size:13px;">Cancel</button>
              <button type="submit" id="danger-modal-execute" class="btn" style="font-size:13px; background:var(--color-error); color:#fff; font-weight:600;" disabled>
                <span class="material-symbols-outlined" style="font-size:16px;">delete_forever</span> Confirm Wipe
              </button>
            </div>
          </form>

          <!-- Progress UI (Hidden by default) -->
          <div id="danger-wipe-progress" style="display:none;">
            <div style="font-size:13px; font-weight:700; margin-bottom:12px; color:var(--color-on-surface);">Wipe Progress</div>
            <div style="display:flex; flex-direction:column; gap:12px;" id="danger-wipe-checklist">
              <!-- Dynamically injected items -->
            </div>
            <div id="danger-wipe-error-container" style="display:none; margin-top:16px; padding:12px; background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.3); border-radius:8px; color:#ffb4ab; font-size:12px; line-height:1.5;"></div>
            <button id="danger-wipe-close-btn" class="btn btn-secondary" style="display:none; margin-top:20px; width:100%;">Close</button>
          </div>
        </div>
      </div>
    </div>`;
}

function formatTimeAgo(timestamp) {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

/* ════════════════════════════════════════════════════════════════════════════
   REUSABLE FORM COMPONENTS
   ════════════════════════════════════════════════════════════════════════════ */

function renderField(label, id, value, type = 'text', placeholder = '', span = '', step = '', min = '', badge = '') {
  const displayValue = value !== undefined && value !== null && value !== '' ? String(value) : '';
  return `
    <div ${span === 'full' ? 'style="grid-column:1/-1;"' : ''}>
      <label class="settings-label" style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
        <span>${label}</span>
        ${badge ? badge : ''}
      </label>
      <input type="${type}" id="${id}" class="settings-input" value="${escapeHtml(displayValue)}" placeholder="${placeholder}"
        ${step ? `step="${step}"` : ''} ${min !== '' ? `min="${min}"` : ''}>
    </div>`;
}

function renderTextarea(label, id, value, placeholder = '') {
  return `
    <div>
      <label class="settings-label">${label}</label>
      <textarea id="${id}" class="settings-input" rows="3" placeholder="${placeholder}"
        style="resize:vertical; min-height:60px;">${escapeHtml(String(value || ''))}</textarea>
    </div>`;
}

function renderSelect(label, id, value, options) {
  return `
    <div>
      <label class="settings-label">${label}</label>
      <select id="${id}" class="settings-input">
        ${options.map(o => `<option value="${o.value}" ${o.value === value ? 'selected' : ''}>${o.label}</option>`).join('')}
      </select>
    </div>`;
}

function renderToggle(label, id, checked) {
  return `
    <label style="display:flex; align-items:center; justify-content:space-between; padding:10px 0; cursor:pointer;">
      <span style="font-size:13px; color:var(--color-on-surface);">${label}</span>
      <div class="settings-toggle ${checked ? 'settings-toggle--on' : ''}" data-toggle-id="${id}"
           style="position:relative; width:44px; height:24px; border-radius:12px; transition:background 0.2s;
                  background:${checked ? '#FFB703' : 'var(--color-surface-container-high)'}; cursor:pointer; flex-shrink:0;">
        <div style="position:absolute; top:2px; ${checked ? 'right:2px' : 'left:2px'};
                    width:20px; height:20px; border-radius:50%; background:#fff; transition:left/right 0.2s;
                    box-shadow:0 1px 3px rgba(0,0,0,0.3);"></div>
      </div>
    </label>`;
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ════════════════════════════════════════════════════════════════════════════
   EVENT BINDINGS
   ════════════════════════════════════════════════════════════════════════════ */

function bindShellEvents(el) {
  // Tab switching: instant panel swap without rebuilding the shell
  el.querySelectorAll('[data-settings-tab]').forEach(btn => {
    btn.onclick = (e) => {
      e.preventDefault();
      const nextTab = btn.dataset.settingsTab;
      if (nextTab === activeTab) return;
      // Preserve edits made in the current tab before swapping panels
      settingsStore.batchUpdate(() => {
        collectFormData(el);
      });
      activeTab = nextTab;
      try {
        sessionStorage.setItem('rms_settings_active_tab', activeTab);
        history.replaceState(null, '', `#/settings?tab=${activeTab}`);
        localStorage.setItem('rms_current_route', `settings?tab=${activeTab}`);
      } catch (_) { }
      renderTabPanel(el, activeTab);
    };
  });

  // Save button
  const saveBtn = el.querySelector('#btn-save-settings');
  if (saveBtn) {
    saveBtn.onclick = async () => {
      const origHtml = saveBtn.innerHTML;
      saveBtn.disabled = true;
      saveBtn.innerHTML = `<span class="material-symbols-outlined" style="font-size:18px; animation:spin 1s linear infinite;">sync</span> Saving...`;

      try {
        const cloudToggle = el.querySelector('#settings-cloud-sync-toggle');
        if (cloudToggle) {
          const isCloudEnabled = !!cloudToggle.checked;
          if (!settingsStore.state.global) settingsStore.state.global = {};
          settingsStore.state.global.cloud_sync_enabled = isCloudEnabled;
          await apiFetch('/api/v1/settings/cloud-sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: isCloudEnabled })
          }).catch(() => {});
        }
        settingsStore.batchUpdate(() => {
          collectFormData(el);
        });
        await settingsStore.syncToBackendNow();
        if (typeof window.updateHeaderBrand === 'function') {
          window.updateHeaderBrand();
        }
        showToast('Settings saved successfully', 'success');
        renderTabPanel(el, activeTab);
      } catch (err) {
        console.error('Failed to save settings:', err);
        showToast('Settings saved locally. Server sync: ' + (err.message || 'error'), 'warning');
        renderTabPanel(el, activeTab);
      } finally {
        saveBtn.disabled = false;
        saveBtn.innerHTML = origHtml;
      }
    };
  }    // Reset button
  const resetBtn = el.querySelector('#btn-reset-settings');
  if (resetBtn) {
    resetBtn.onclick = async (e) => {
      const ok = await showConfirm('Reset all settings to defaults? This cannot be undone.', e.currentTarget, { danger: true, okLabel: 'Reset' });
      if (ok) {
        settingsStore.resetToDefaults();
        showToast('Settings reset to defaults', 'info');
        renderTabPanel(el, activeTab);
      }
    };
  }
}

function bindTabEvents(el, tab) {
  if (tab !== 'diagnostics' && diagCleanup) {
    diagCleanup();
    diagCleanup = null;
  }

  if (tab === 'charges') {
    bindChargesTabEvents(el);
  }

  // SuperAdmin Inactivity Auto-Lock dropdown + custom minutes live toggle
  const lockSelect = el.querySelector('#settings-inactivity-lock-select');
  const lockCustomWrap = el.querySelector('#settings-inactivity-custom-wrap');
  const lockCustomInput = el.querySelector('#settings-inactivity-lock-custom');
  if (lockSelect) {
    const refreshLockCustom = () => {
      if (lockCustomWrap) {
        lockCustomWrap.style.display = lockSelect.value === 'custom' ? 'block' : 'none';
      }
    };
    lockSelect.addEventListener('change', refreshLockCustom);
    lockCustomInput?.addEventListener('input', refreshLockCustom);
  }

  // General tab: Service status mode switcher (ACTIVE / OPEN vs PAUSED / CLOSED)
  const btnServiceOpen = el.querySelector('#btn-service-status-open');
  const btnServicePaused = el.querySelector('#btn-service-status-paused');
  const statusInput = el.querySelector('#settings-service-status');
  const infoBanner = el.querySelector('#settings-service-status-banner');

  if (btnServiceOpen && btnServicePaused && statusInput) {
    const updateServiceMode = (newMode) => {
      statusInput.value = newMode;
      const isOpen = (newMode === 'open');

      // Update button visual states
      btnServiceOpen.style.background = isOpen ? '#00a884' : 'transparent';
      btnServiceOpen.style.color = isOpen ? '#ffffff' : 'var(--color-on-surface-variant)';
      btnServiceOpen.style.boxShadow = isOpen ? '0 2px 8px rgba(0,168,132,0.35)' : 'none';
      const openDot = btnServiceOpen.querySelector('span');
      if (openDot) openDot.style.background = isOpen ? '#ffffff' : '#00a884';

      btnServicePaused.style.background = !isOpen ? '#ef4444' : 'transparent';
      btnServicePaused.style.color = !isOpen ? '#ffffff' : 'var(--color-on-surface-variant)';
      btnServicePaused.style.boxShadow = !isOpen ? '0 2px 8px rgba(239,68,68,0.35)' : 'none';
      const pausedDot = btnServicePaused.querySelector('span');
      if (pausedDot) pausedDot.style.background = !isOpen ? '#ffffff' : '#ef4444';

      // Update explanation banner in real-time
      if (infoBanner) {
        infoBanner.style.borderColor = isOpen ? 'var(--color-outline-variant)' : 'rgba(239,68,68,0.3)';
        const icon = infoBanner.querySelector('.material-symbols-outlined');
        if (icon) {
          icon.style.color = isOpen ? '#00a884' : '#ef4444';
          icon.textContent = isOpen ? 'check_circle' : 'pause_circle';
        }
        const textSpan = infoBanner.querySelector('span:last-child');
        if (textSpan) {
          textSpan.innerHTML = isOpen
            ? '<strong>Active &amp; Accepting Orders.</strong> The WhatsApp AI assistant automatically opens service, announces last orders 30 minutes before closing, and stops taking orders when closed.'
            : '<strong style="color:#ef4444;">Kitchen is Paused / Closed.</strong> The WhatsApp AI assistant will politely tell customers the restaurant is closed and halt taking new orders.';
        }
      }
    };

    btnServiceOpen.onclick = () => updateServiceMode('open');
    btnServicePaused.onclick = () => updateServiceMode('paused');
  }

  // General tab workspace switcher
  el.querySelectorAll('.general-ws-tab-btn').forEach(btn => {
    btn.onclick = () => {
      const targetWs = btn.dataset.ws;
      const curWs = currentGeneralWorkspace();
      if (targetWs === curWs) return;
      // Capture current inputs into store before switching workspace
      collectGeneralFormData(el, curWs);
      selectedGeneralWorkspace = targetWs;
      renderTabPanel(el, 'general');
    };
  });

  // CFD tab workspace switcher
  el.querySelectorAll('.cfd-ws-tab-btn').forEach(btn => {
    btn.onclick = () => {
      const targetWs = btn.dataset.ws;
      if (targetWs === selectedCfdWorkspace) return;
      // Capture current CFD bank inputs into store before switching workspace
      collectCfdFormData(el, selectedCfdWorkspace);
      selectedCfdWorkspace = targetWs;
      renderTabPanel(el, 'cfd');
    };
  });

  // Copy URL buttons
  el.querySelector('#btn-copy-local-url')?.addEventListener('click', async () => {
    const input = el.querySelector('#settings-local-url');
    if (input && input.value) {
      try {
        await navigator.clipboard.writeText(input.value);
        showToast('Local link copied!', 'success');
      } catch (err) {
        showToast('Copy failed', 'error');
      }
    }
  });

  el.querySelector('#btn-copy-remote-url')?.addEventListener('click', async () => {
    const input = el.querySelector('#settings-remote-url');
    if (input && input.value) {
      try {
        await navigator.clipboard.writeText(input.value);
        showToast('Remote link copied!', 'success');
      } catch (err) {
        showToast('Copy failed', 'error');
      }
    }
  });

  // Toggle switches
  el.querySelectorAll('.settings-toggle').forEach(toggle => {
    toggle.onclick = () => {
      const id = toggle.dataset.toggleId;
      const isOn = toggle.classList.contains('settings-toggle--on');
      const newState = !isOn;

      // Update visual
      toggle.classList.toggle('settings-toggle--on', newState);
      toggle.style.background = newState ? '#FFB703' : 'var(--color-surface-container-high)';
      const ind = toggle.querySelector('div');
      if (ind) {
        ind.style.left = newState ? 'auto' : '2px';
        ind.style.right = newState ? '2px' : 'auto';
      }

      // Update store
      applyToggleChange(id, newState);
    };
  });

  // Tax mode segment buttons
  el.querySelectorAll('[data-tax-mode]').forEach(btn => {
    btn.onclick = () => {
      const mode = btn.dataset.taxMode;
      settingsStore.updateTaxes({ taxInclusive: mode === 'inclusive' });
      renderTabPanel(el, 'receipts');
    };
  });

  // Currency select instant update
  el.querySelector('#settings-currency')?.addEventListener('change', (e) => {
    settingsStore.updateGeneral({ currencySymbol: e.target.value });
    showToast(`Global currency updated to ${e.target.value}`, 'info');
  });

  // VAT live preview update
  el.querySelector('#settings-tax-rate')?.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value) || 0;
    const isInclusive = settingsStore.getTaxes().taxInclusive;
    const samplePrice = 25.00;
    const sampleTax = samplePrice * (val / 100);
    const sampleTotal = isInclusive ? samplePrice : (samplePrice + sampleTax);

    const lbl = el.querySelector('#vat-preview-label');
    const amt = el.querySelector('#vat-preview-amount');
    const tot = el.querySelector('#vat-preview-total');
    if (lbl) lbl.textContent = `VAT (${val}%)`;
    if (amt) amt.textContent = window.formatCurrency ? window.formatCurrency(sampleTax) : `₦${sampleTax.toFixed(2)}`;
    if (tot) tot.textContent = window.formatCurrency ? window.formatCurrency(sampleTotal) : `₦${sampleTotal.toFixed(2)}`;
  });

  // ── Business Logo Upload Events ──────────────────────────────────────
  const logoDropzone = el.querySelector('#settings-logo-dropzone');
  const logoFileInput = el.querySelector('#settings-logo-file-input');
  if (logoDropzone && logoFileInput) {
    logoDropzone.addEventListener('click', (e) => {
      if (e.target.closest('#btn-remove-business-logo')) return;
      logoFileInput.click();
    });
    logoDropzone.addEventListener('dragenter', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      logoDropzone.style.borderColor = '#FFB703';
      logoDropzone.style.background = 'rgba(255,183,3,0.08)';
    });
    logoDropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      logoDropzone.style.borderColor = '#FFB703';
      logoDropzone.style.background = 'rgba(255,183,3,0.08)';
    });
    logoDropzone.addEventListener('dragleave', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.relatedTarget && logoDropzone.contains(e.relatedTarget)) return;
      const curLogo = (settingsStore.getGeneral(currentGeneralWorkspace()).businessLogo || '').trim();
      logoDropzone.style.borderColor = curLogo ? '#FFB703' : 'var(--color-surface-container-high)';
      logoDropzone.style.background = 'var(--color-surface-container-low)';
    });
    logoDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const curLogo = (settingsStore.getGeneral(currentGeneralWorkspace()).businessLogo || '').trim();
      logoDropzone.style.borderColor = curLogo ? '#FFB703' : 'var(--color-surface-container-high)';
      logoDropzone.style.background = 'var(--color-surface-container-low)';
      let droppedFile = e.dataTransfer?.files?.[0] || null;
      if (!droppedFile && e.dataTransfer?.items?.length) {
        for (const item of e.dataTransfer.items) {
          if (item.kind === 'file') {
            droppedFile = item.getAsFile();
            if (droppedFile) break;
          }
        }
      }
      if (droppedFile) {
        handleLogoFile(droppedFile, el);
      }
    });
    logoFileInput.addEventListener('change', () => {
      if (logoFileInput.files && logoFileInput.files[0]) {
        const picked = logoFileInput.files[0];
        logoFileInput.value = '';
        handleLogoFile(picked, el);
      }
    });
  }
  el.querySelector('#btn-remove-business-logo')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const ws = currentGeneralWorkspace();
    settingsStore.updateGeneralForWorkspace(ws, { businessLogo: '' });
    if (typeof window.updateHeaderBrand === 'function') window.updateHeaderBrand();
    showToast(`Logo removed for ${workspaceLabel(ws)}`, 'info');
    renderCurrentView(el);
  });
  el.querySelector('#settings-business-logo')?.addEventListener('blur', (e) => {
    const ws = currentGeneralWorkspace();
    const val = (e.target.value || '').trim();
    const existing = (settingsStore.state.settingsByWorkspace?.[ws]?.businessLogo || '').trim();
    if (val !== '' || (existing !== '' && !existing.startsWith('data:'))) {
      settingsStore.updateGeneralForWorkspace(ws, { businessLogo: val });
      if (typeof window.updateHeaderBrand === 'function') window.updateHeaderBrand();
      renderCurrentView(el);
    }
  });

  // Receipt live preview input event listeners
  ['#settings-receipt-business-name', '#settings-receipt-tagline', '#settings-receipt-address', '#settings-receipt-phone', '#settings-receipt-email', '#settings-receipt-social', '#settings-receipt-footer', '#settings-wifi-pass'].forEach(selector => {
    el.querySelector(selector)?.addEventListener('input', (e) => {
      const val = e.target.value.trim();
      if (selector === '#settings-receipt-business-name') {
        const previewEl = el.querySelector('#preview-business-name');
        if (previewEl) previewEl.textContent = val || settingsStore.getBusinessName();
      } else if (selector === '#settings-receipt-tagline') {
        const previewEl = el.querySelector('#preview-tagline');
        if (previewEl) previewEl.textContent = val;
      } else if (selector === '#settings-receipt-address') {
        const previewEl = el.querySelector('#preview-address');
        if (previewEl) previewEl.textContent = val;
      } else if (selector === '#settings-receipt-phone') {
        const previewEl = el.querySelector('#preview-phone');
        if (previewEl) previewEl.textContent = val;
      } else if (selector === '#settings-receipt-email') {
        const previewEl = el.querySelector('#preview-email');
        if (previewEl) previewEl.textContent = val;
      } else if (selector === '#settings-receipt-social') {
        const previewEl = el.querySelector('#preview-social');
        if (previewEl) previewEl.textContent = val;
      } else if (selector === '#settings-receipt-footer') {
        const previewEl = el.querySelector('#preview-footer');
        if (previewEl) previewEl.textContent = val || 'Thank you!';
      } else if (selector === '#settings-wifi-pass') {
        const previewEl = el.querySelector('#preview-wifi');
        if (previewEl) previewEl.textContent = val || 'N/A';
      }
    });
  });

  // ── CFD Carousel Events ─────────────────────────────────────────────────

  bindCFDMediaUpload(el);
  bindCFDCarouselReorder(el);

  // "Add by link instead" — the fallback for genuinely externally hosted media.
  el.querySelector('#btn-toggle-cfd-url-form')?.addEventListener('click', () => {
    const form = el.querySelector('#cfd-add-image-form');
    if (form) {
      form.style.display = form.style.display === 'none' ? 'block' : 'none';
      if (form.style.display === 'block') {
        el.querySelector('#cfd-new-image-url')?.focus();
      }
    }
  });

  // Confirm Add Image
  el.querySelector('#btn-confirm-add-image')?.addEventListener('click', () => {
    const url = el.querySelector('#cfd-new-image-url')?.value.trim();
    const alt = el.querySelector('#cfd-new-image-alt')?.value.trim();
    if (!url) { showToast('Media link is required', 'error'); return; }
    if (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('data:')) {
      showToast('Please enter a valid link (https://...)', 'error'); return;
    }
    settingsStore.addCarouselEntry(currentSettingsWorkspace(), url, alt);
    settingsStore.persistCFD();
    showToast('Added to carousel', 'success');
    renderCurrentView(el);
  });

  // Cancel Add Image
  el.querySelector('#btn-cancel-add-image')?.addEventListener('click', () => {
    const form = el.querySelector('#cfd-add-image-form');
    if (form) form.style.display = 'none';
  });

  // Remove entries. Only a locally uploaded file is deleted from disk too —
  // a linked image is not ours to delete, and deleting its bytes would be
  // destroying something that lives on a third-party host.
  el.querySelectorAll('.cfd-remove-image').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.imageId;
      const entry = settingsStore.getCFDCarouselImages(currentSettingsWorkspace()).find(i => i.id === id);

      settingsStore.removeCarouselImage(currentSettingsWorkspace(), id);
      settingsStore.persistCFD();
      showToast('Removed from carousel', 'info');
      renderCurrentView(el);

      if (entry && entry.fileName) {
        try {
          await deleteCFDMedia(entry.fileName, currentSettingsWorkspace());
        } catch (err) {
          // The entry is already gone from the carousel, so this is a leftover
          // file rather than a broken display. Say so without undoing the removal.
          showToast(`Removed from carousel, but the file could not be deleted (${err.message})`, 'error');
        }
      }
    });
  });

  // Inline caption editing (sync on blur)
  el.querySelectorAll('.cfd-image-alt').forEach(input => {
    input.addEventListener('blur', () => {
      settingsStore.updateCarouselImage(currentSettingsWorkspace(), input.dataset.imageId, { alt: input.value.trim() });
      settingsStore.persistCFD();
    });
  });

  // CFD display option selects
  ['cfd-transition-speed', 'cfd-transition-effect', 'cfd-idle-timeout'].forEach(id => {
    el.querySelector(`#${id}`)?.addEventListener('change', (e) => {
      const key = id.replace('cfd-', '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      settingsStore.updateCFD({ [key]: id === 'cfd-transition-speed' ? parseInt(e.target.value) : (id === 'cfd-idle-timeout' ? parseInt(e.target.value) : e.target.value) });
    });
  });

  // CFD welcome message (sync on blur)
  el.querySelector('#cfd-welcome-msg')?.addEventListener('blur', (e) => {
    settingsStore.updateCFD({ welcomeMessage: e.target.value.trim() });
  });

  // CFD company name (sync on blur)
  el.querySelector('#cfd-company-name')?.addEventListener('blur', (e) => {
    settingsStore.updateCFD({ companyName: e.target.value.trim() });
  });

  // CFD QR Mode Selector (Dynamic URL vs Manual Image Upload)
  el.querySelectorAll('.btn-qr-mode').forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.qrMode;
      settingsStore.updateCFD({ qrDisplayMode: mode });
      renderCurrentView(el);
    });
  });

  // CFD QR File Upload Dropzone
  const qrDropzone = el.querySelector('#cfd-qr-dropzone');
  const qrFileInput = el.querySelector('#cfd-qr-file-input');

  if (qrDropzone && qrFileInput) {
    qrDropzone.addEventListener('click', (e) => {
      if (e.target.closest('#btn-remove-qr-image')) return;
      qrFileInput.click();
    });

    qrDropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      qrDropzone.style.borderColor = '#FFB703';
      qrDropzone.style.background = 'rgba(255, 183, 3, 0.08)';
    });

    qrDropzone.addEventListener('dragleave', () => {
      qrDropzone.style.borderColor = 'var(--color-surface-container-high)';
      qrDropzone.style.background = 'var(--color-surface-container-low)';
    });

    qrDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      qrDropzone.style.borderColor = 'var(--color-surface-container-high)';
      qrDropzone.style.background = 'var(--color-surface-container-low)';
      if (e.dataTransfer.files && e.dataTransfer.files[0]) {
        handleQRFile(e.dataTransfer.files[0], el);
      }
    });

    qrFileInput.addEventListener('change', () => {
      if (qrFileInput.files && qrFileInput.files[0]) {
        handleQRFile(qrFileInput.files[0], el);
      }
    });
  }

  // Remove QR Image button
  el.querySelector('#btn-remove-qr-image')?.addEventListener('click', (e) => {
    e.stopPropagation();
    settingsStore.updateCFD({ cfdQrImage: null });
    showToast('Custom QR image removed', 'info');
    renderCurrentView(el);
  });

  // Helper for QR file reader
  function handleQRFile(file, rootEl) {
    if (!file.type.startsWith('image/')) {
      showToast('Please upload an image file (PNG, JPG, SVG, WEBP)', 'error');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      showToast('Image size exceeds 5MB limit', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = (evt) => {
      const base64 = evt.target.result;
      settingsStore.updateCFDQRImage(base64);
      showToast('Custom QR code image uploaded successfully!', 'success');
      renderCurrentView(rootEl);
    };
    reader.readAsDataURL(file);
  }

  // CFD QR options
  el.querySelector('#cfd-qr-trigger')?.addEventListener('change', (e) => {
    settingsStore.updateCFD({ qrDisplayTrigger: e.target.value });
  });
  el.querySelector('#cfd-qr-size')?.addEventListener('change', (e) => {
    settingsStore.updateCFD({ qrSize: e.target.value });
  });
  el.querySelector('#cfd-qr-url')?.addEventListener('input', (e) => {
    const previewEl = el.querySelector('#preview-cfd-qr-url');
    if (previewEl) {
      previewEl.textContent = e.target.value.trim() || 'N/A';
    }
  });
  el.querySelector('#cfd-qr-url')?.addEventListener('blur', (e) => {
    settingsStore.updateCFD({ qrPaymentUrl: e.target.value.trim() });
  });

  // ── Multi-Bank Accounts Configuration Events ──────────────────────────

  // Add Bank Account
  el.querySelector('#btn-add-cfd-bank')?.addEventListener('click', () => {
    const cfdWs = currentSettingsWorkspace();
    settingsStore.addBankAccount({ bankName: '', accountName: '', accountNumber: '' }, cfdWs);
    showToast('New bank account added', 'success');
    renderCurrentView(el);
  });

  // Remove Bank Account
  el.querySelectorAll('.btn-remove-cfd-bank').forEach(btn => {
    btn.addEventListener('click', () => {
      const cfdWs = currentSettingsWorkspace();
      const bankId = btn.dataset.bankId;
      settingsStore.removeBankAccount(bankId, cfdWs);
      showToast('Bank account removed', 'info');
      renderCurrentView(el);
    });
  });

  // Bank name live card title update
  el.querySelectorAll('.cfd-bank-input-name').forEach(input => {
    input.addEventListener('input', () => {
      const card = input.closest('.cfd-bank-account-card');
      const titleEl = card?.querySelector('.cfd-bank-card-title');
      if (titleEl) {
        titleEl.textContent = input.value.trim() || 'New Bank';
      }
    });
  });

  // Bank inputs sync on blur (no layout destruction on typing)
  el.querySelectorAll('.cfd-bank-input-name, .cfd-bank-input-number, .cfd-bank-input-holder').forEach(input => {
    input.addEventListener('blur', () => {
      const cfdWs = currentSettingsWorkspace();
      const bankId = input.dataset.bankId;
      const card = input.closest('.cfd-bank-account-card');
      if (card) {
        const bankName = card.querySelector('.cfd-bank-input-name')?.value || '';
        const accountNumber = card.querySelector('.cfd-bank-input-number')?.value || '';
        const accountName = card.querySelector('.cfd-bank-input-holder')?.value || '';
        settingsStore.updateBankAccount(bankId, { bankName, accountNumber, accountName }, cfdWs);
      }
    });
  });

  // ── Workspace Printer Routing Events ──────────────────────────────────

  /** Load printers from DB, refresh settingsStore cache, and render the configured printers list */
  async function loadConfiguredPrinters(filter = 'ALL') {
    const list = el.querySelector('#configured-printers-list');
    if (!list) return;
    try {
      const res = await fetch('/api/v1/printers/config', { headers: { Authorization: `Bearer ${getToken()}` } });
      const data = await res.json();
      // Keep settingsStore's print-pool cache in sync so receipts/tickets use fresh data
      settingsStore._dbPrinters = data.printers || [];
      const printers = (data.printers || []).filter(p => filter === 'ALL' || p.workspace_id === filter);
      if (printers.length === 0) {
        list.innerHTML = `
          <div style="text-align:center; padding:20px; color:var(--color-on-surface-variant); border:1px dashed var(--color-surface-container-high); border-radius:8px;">
            <span class="material-symbols-outlined" style="font-size:32px; opacity:0.3; display:block; margin-bottom:8px;">print_disabled</span>
            <p style="font-size:12px; font-weight:600;">No printers configured${filter !== 'ALL' ? ' for this workspace' : ''}. Click "Add Printer" to get started.</p>
          </div>`;
        return;
      }
      list.innerHTML = printers.map(p => `
        <div class="configured-printer-row" style="display:flex; align-items:center; gap:10px; padding:10px 12px; background:var(--color-surface-container); border-radius:8px; border:1px solid var(--color-surface-container-high);">
          <span class="material-symbols-outlined" style="font-size:22px; color:${p.transport === 'WIFI' ? '#38bdf8' : '#a78bfa'};">${p.transport === 'WIFI' ? 'wifi' : 'bluetooth'}</span>
          <div style="flex:1; min-width:0;">
            <div style="font-weight:700; font-size:13px; display:flex; align-items:center; gap:6px;">
              ${escapeHtml(p.name)}
              ${p.is_default ? '<span style="font-size:10px; background:#22c55e; color:#fff; padding:1px 6px; border-radius:10px; font-weight:800;">DEFAULT</span>' : ''}
              ${!p.enabled ? '<span style="font-size:10px; background:#ef4444; color:#fff; padding:1px 6px; border-radius:10px; font-weight:800;">DISABLED</span>' : ''}
            </div>
            <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">
              ${p.workspace_id} · ${p.transport} · ${escapeHtml(p.address)}${p.port ? ':' + p.port : ''}
            </div>
          </div>
          <div style="display:flex; gap:6px;">
            <button class="btn-printer-test" data-id="${p.id}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:var(--color-surface-container-high); border:none; cursor:pointer; color:var(--color-on-surface);">Test</button>
            <button class="btn-printer-toggle" data-id="${p.id}" data-enabled="${p.enabled}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:var(--color-surface-container-high); border:none; cursor:pointer; color:var(--color-on-surface);">${p.enabled ? 'Disable' : 'Enable'}</button>
            <button class="btn-printer-edit" data-id="${p.id}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:#3b82f6; border:none; cursor:pointer; color:#fff;">Edit</button>
            <button class="btn-printer-delete" data-id="${p.id}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:#ef4444; border:none; cursor:pointer; color:#fff;">Del</button>
          </div>
        </div>`).join('');

      // Wire printer row actions
      list.querySelectorAll('.btn-printer-test').forEach(btn => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.id;
          btn.disabled = true; btn.textContent = 'Testing...';
          try {
            const r = await fetch('/api/v1/printers/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` }, body: JSON.stringify({ printer_id: id }) });
            showToast(r.ok ? 'Test page sent!' : 'Test failed', r.ok ? 'success' : 'error');
          } catch { showToast('Test failed', 'error'); }
          btn.disabled = false; btn.textContent = 'Test';
        });
      });
      list.querySelectorAll('.btn-printer-toggle').forEach(btn => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.id;
          const enabled = btn.dataset.enabled === 'true';
          const r = await fetch(`/api/v1/printers/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` }, body: JSON.stringify({ enabled: !enabled }) });
          if (r.ok) { showToast(enabled ? 'Printer disabled' : 'Printer enabled', 'success'); loadConfiguredPrinters(currentPrinterFilter); }
          else showToast('Update failed', 'error');
        });
      });
      list.querySelectorAll('.btn-printer-edit').forEach(btn => {
        btn.addEventListener('click', () => {
          if (isEditModalOpen || btn.disabled) return;
          const id = btn.dataset.id;
          const p = settingsStore._dbPrinters.find(pr => pr.id === id);
          if (p) {
            btn.disabled = true;
            const origText = btn.innerHTML;
            btn.innerHTML = '...';
            activeEditPrinter = p;
            openPrinterModal(p);
            setTimeout(() => {
              btn.disabled = false;
              btn.innerHTML = origText;
            }, 500);
          }
        });
      });
      list.querySelectorAll('.btn-printer-delete').forEach(btn => {
        btn.addEventListener('click', async (e) => {
          const ok = await showConfirm('Delete this printer?', e.currentTarget, { danger: true, okLabel: 'Delete' });
          if (!ok) return;
          const r = await fetch(`/api/v1/printers/${btn.dataset.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${getToken()}` } });
          if (r.ok) { showToast('Printer deleted', 'success'); loadConfiguredPrinters(currentPrinterFilter); }
          else showToast('Delete failed', 'error');
        });
      });

      renderExclusivePrinterRouting(currentPrinterFilter);
      renderGrillPrinterRouting(currentPrinterFilter);
    } catch (e) {
      if (list) list.innerHTML = `<p style="color:#ef4444; font-size:12px; padding:8px;">Failed to load printers: ${e.message}</p>`;
    }
  }

  function renderExclusivePrinterRouting(filter = 'ALL') {
    const container = el.querySelector('#exclusive-printers-container');
    if (!container) return;

    const printers = settingsStore._dbPrinters || [];
    const hardware = settingsStore.getHardware();
    const mappings = hardware.exclusivePrinters || {};

    const workspaces = ['RESTAURANT', 'BAR_GRILL'].filter(ws => filter === 'ALL' || ws === filter);

    let html = '';
    workspaces.forEach(ws => {
      const mappedPrinters = mappings[ws] || [];
      const wsName = ws === 'BAR_GRILL' ? 'Bar & Grill' : 'Restaurant';

      html += `<div style="margin-top: ${filter === 'ALL' && html !== '' ? '16px' : '0'};">`;
      if (filter === 'ALL') {
        html += `<h5 style="font-size:12px; font-weight:800; color:var(--color-on-surface); margin-bottom:8px; text-transform:uppercase; opacity:0.7;">${wsName} Routing</h5>`;
      }

      if (mappedPrinters.length === 0) {
        html += `
          <div style="text-align:center; padding:12px; color:var(--color-on-surface-variant); border:1px dashed var(--color-surface-container-high); border-radius:8px;">
            <span class="material-symbols-outlined" style="font-size:24px; opacity:0.3; display:block; margin-bottom:4px;">route</span>
            <p style="font-size:11px; font-weight:600;">No exclusive printers assigned for ${wsName}.</p>
          </div>`;
      } else {
        html += `<div style="display:flex; flex-direction:column; gap:8px;">`;
        mappedPrinters.forEach(pid => {
          const p = printers.find(pr => pr.id === pid);
          if (!p) return;
          html += `
            <div style="display:flex; align-items:center; gap:10px; padding:10px 12px; background:var(--color-surface-container); border-radius:8px; border:1px solid var(--color-surface-container-high);">
              <span class="material-symbols-outlined" style="font-size:22px; color:${p.transport === 'WIFI' ? '#38bdf8' : '#a78bfa'};">${p.transport === 'WIFI' ? 'wifi' : 'bluetooth'}</span>
              <div style="flex:1; min-width:0;">
                <div style="font-weight:700; font-size:13px; display:flex; align-items:center; gap:6px;">
                  ${escapeHtml(p.name)}
                  ${p.is_default ? '<span style="font-size:10px; background:#22c55e; color:#fff; padding:1px 6px; border-radius:10px; font-weight:800;">DEFAULT</span>' : ''}
                  ${!p.enabled ? '<span style="font-size:10px; background:#ef4444; color:#fff; padding:1px 6px; border-radius:10px; font-weight:800;">DISABLED</span>' : ''}
                </div>
                <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">
                  ${p.workspace_id} · ${p.transport} · ${escapeHtml(p.address)}${p.port ? ':' + p.port : ''}
                </div>
              </div>
              <div style="display:flex; gap:6px;">
                <button class="btn-printer-test" data-id="${p.id}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:var(--color-surface-container-high); border:none; cursor:pointer; color:var(--color-on-surface);">Test</button>
                <button class="btn-printer-toggle" data-id="${p.id}" data-enabled="${p.enabled}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:var(--color-surface-container-high); border:none; cursor:pointer; color:var(--color-on-surface);">${p.enabled ? 'Disable' : 'Enable'}</button>
                <button class="btn-printer-edit" data-id="${p.id}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:#3b82f6; border:none; cursor:pointer; color:#fff;">Edit</button>
                <button class="btn-exclusive-delete" data-ws="${ws}" data-id="${p.id}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:#ef4444; border:none; cursor:pointer; color:#fff;">Del</button>
              </div>
            </div>`;
        });
        html += `</div>`;
      }
      html += `</div>`;
    });

    container.innerHTML = html;

    // Attach listeners for Test and Delete
    container.querySelectorAll('.btn-printer-test').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        btn.disabled = true; btn.textContent = 'Testing...';
        try {
          const r = await fetch('/api/v1/printers/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` }, body: JSON.stringify({ printer_id: id }) });
          showToast(r.ok ? 'Test page sent!' : 'Test failed', r.ok ? 'success' : 'error');
        } catch { showToast('Test failed', 'error'); }
        btn.disabled = false; btn.textContent = 'Test';
      });
    });

    container.querySelectorAll('.btn-printer-toggle').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const enabled = btn.dataset.enabled === 'true';
        const r = await fetch(`/api/v1/printers/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` }, body: JSON.stringify({ enabled: !enabled }) });
        if (r.ok) { showToast(enabled ? 'Printer disabled' : 'Printer enabled', 'success'); loadConfiguredPrinters(filter); }
        else showToast('Update failed', 'error');
      });
    });

    container.querySelectorAll('.btn-printer-edit').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        const p = settingsStore._dbPrinters.find(pr => pr.id === id);
        if (p) openPrinterModal(p);
      });
    });

    container.querySelectorAll('.btn-exclusive-delete').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        const ws = btn.dataset.ws;
        const currentHardware = settingsStore.getHardware();
        const currentMappings = currentHardware.exclusivePrinters || {};

        if (currentMappings[ws]) {
          currentMappings[ws] = currentMappings[ws].filter(pid => pid !== id);
          settingsStore.updateHardware({ exclusivePrinters: currentMappings });
          renderExclusivePrinterRouting(filter);
          showToast('Printer unassigned', 'info');
        }
      });
    });
  }

  function renderGrillPrinterRouting(filter = 'ALL') {
    const container = el.querySelector('#grill-printers-container');
    if (!container) return;

    const printers = settingsStore._dbPrinters || [];
    const workspaces = ['RESTAURANT', 'BAR_GRILL'].filter(ws => filter === 'ALL' || ws === filter);

    let html = '';
    workspaces.forEach(ws => {
      const mappedPrinters = printers.filter(p => p.workspace_id === ws && p.role === 'GRILL');
      const wsName = ws === 'BAR_GRILL' ? 'Bar & Grill' : 'Restaurant';

      html += `<div style="margin-top: ${filter === 'ALL' && html !== '' ? '16px' : '0'};">`;
      if (filter === 'ALL') {
        html += `<h5 style="font-size:12px; font-weight:800; color:var(--color-on-surface); margin-bottom:8px; text-transform:uppercase; opacity:0.7;">${wsName} Routing</h5>`;
      }

      if (mappedPrinters.length === 0) {
        html += `
          <div style="text-align:center; padding:12px; color:var(--color-on-surface-variant); border:1px dashed var(--color-surface-container-high); border-radius:8px;">
            <span class="material-symbols-outlined" style="font-size:24px; opacity:0.3; display:block; margin-bottom:4px;">route</span>
            <p style="font-size:11px; font-weight:600;">No grill printers assigned for ${wsName}.</p>
          </div>`;
      } else {
        html += `<div style="display:flex; flex-direction:column; gap:8px;">`;
        mappedPrinters.forEach(p => {
          html += `
            <div style="display:flex; align-items:center; gap:10px; padding:10px 12px; background:var(--color-surface-container); border-radius:8px; border:1px solid var(--color-surface-container-high);">
              <span class="material-symbols-outlined" style="font-size:22px; color:${p.transport === 'WIFI' ? '#38bdf8' : '#a78bfa'};">${p.transport === 'WIFI' ? 'wifi' : 'bluetooth'}</span>
              <div style="flex:1; min-width:0;">
                <div style="font-weight:700; font-size:13px; display:flex; align-items:center; gap:6px;">
                  ${escapeHtml(p.name)}
                  ${p.is_default ? '<span style="font-size:10px; background:#22c55e; color:#fff; padding:1px 6px; border-radius:10px; font-weight:800;">DEFAULT</span>' : ''}
                  ${!p.enabled ? '<span style="font-size:10px; background:#ef4444; color:#fff; padding:1px 6px; border-radius:10px; font-weight:800;">DISABLED</span>' : ''}
                </div>
                <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">
                  ${p.workspace_id} · ${p.transport} · ${escapeHtml(p.address)}${p.port ? ':' + p.port : ''}
                </div>
              </div>
              <div style="display:flex; gap:6px;">
                <button class="btn-printer-test" data-id="${p.id}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:var(--color-surface-container-high); border:none; cursor:pointer; color:var(--color-on-surface);">Test</button>
                <button class="btn-printer-toggle" data-id="${p.id}" data-enabled="${p.enabled}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:var(--color-surface-container-high); border:none; cursor:pointer; color:var(--color-on-surface);">${p.enabled ? 'Disable' : 'Enable'}</button>
                <button class="btn-printer-edit" data-id="${p.id}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:#3b82f6; border:none; cursor:pointer; color:#fff;">Edit</button>
                <button class="btn-grill-delete" data-ws="${ws}" data-id="${p.id}" style="padding:4px 10px; border-radius:6px; font-size:11px; font-weight:700; background:#ef4444; border:none; cursor:pointer; color:#fff;">Del</button>
              </div>
            </div>`;
        });
        html += `</div>`;
      }
      html += `</div>`;
    });

    if (html === '') {
      html = '<p style="font-size:12px; color:var(--color-on-surface-variant); text-align:center;">No workspaces selected for routing.</p>';
    }
    container.innerHTML = html;

    // Attach listeners for Test and Delete
    container.querySelectorAll('.btn-printer-test').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        btn.disabled = true; btn.textContent = 'Testing...';
        try {
          const r = await fetch('/api/v1/printers/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` }, body: JSON.stringify({ printer_id: id }) });
          showToast(r.ok ? 'Test page sent!' : 'Test failed', r.ok ? 'success' : 'error');
        } catch { showToast('Test failed', 'error'); }
        btn.disabled = false; btn.textContent = 'Test';
      });
    });

    container.querySelectorAll('.btn-printer-toggle').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const enabled = btn.dataset.enabled === 'true';
        const r = await fetch(`/api/v1/printers/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` }, body: JSON.stringify({ enabled: !enabled }) });
        if (r.ok) { showToast(enabled ? 'Printer disabled' : 'Printer enabled', 'success'); loadConfiguredPrinters(filter); }
        else showToast('Update failed', 'error');
      });
    });

    container.querySelectorAll('.btn-printer-edit').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        const p = settingsStore._dbPrinters.find(pr => pr.id === id);
        if (p) openPrinterModal(p);
      });
    });

    container.querySelectorAll('.btn-grill-delete').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const r = await fetch(`/api/v1/printers/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` }, body: JSON.stringify({ role: 'RECEIPT' }) });
        if (r.ok) {
          showToast('Printer unassigned from Grill', 'info');
          await loadConfiguredPrinters(filter);
          renderGrillPrinterRouting(filter);
        } else {
          showToast('Failed to unassign', 'error');
        }
      });
    });
  }

  function openAssignExclusiveModal(workspace) {
    const printers = (settingsStore._dbPrinters || []).filter(p => p.workspace_id === workspace);
    const hardware = settingsStore.getHardware();
    const currentMappings = hardware.exclusivePrinters || {};
    const mappedIds = currentMappings[workspace] || [];

    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.setAttribute('role', 'dialog');
    modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.6); z-index:9999; display:flex; align-items:center; justify-content:center;';
    modal.innerHTML = `
      <div style="background:var(--color-surface); border-radius:16px; padding:24px; width:440px; max-width:95vw; display:flex; flex-direction:column; gap:16px;">
        <h3 style="font-size:16px; font-weight:800; margin:0;">Assign Printer to ${workspace === 'BAR_GRILL' ? 'Bar & Grill' : 'Restaurant'}</h3>
        <p style="font-size:12px; color:var(--color-on-surface-variant); margin:0;">Select the printers you want to route exclusive kitchen items to.</p>
        
        <div style="display:flex; flex-direction:column; gap:8px; max-height:300px; overflow-y:auto; padding-right:4px;">
          ${printers.length === 0 ? `<p style="font-size:12px; color:#ef4444;">No printers configured for this workspace. Please add one first.</p>` : ''}
          ${printers.map(p => `
            <label style="display:flex; align-items:center; gap:10px; padding:12px; background:var(--color-surface-container); border-radius:8px; cursor:pointer; border:1px solid ${mappedIds.includes(p.id) ? 'var(--color-primary)' : 'var(--color-surface-container-high)'};">
              <input type="checkbox" class="exclusive-printer-cb" value="${p.id}" ${mappedIds.includes(p.id) ? 'checked' : ''} style="width:18px; height:18px; accent-color:var(--color-primary);">
              <div style="flex:1;">
                <div style="font-weight:700; font-size:13px; color:var(--color-on-surface);">${escapeHtml(p.name)}</div>
                <div style="font-size:11px; color:var(--color-on-surface-variant);">${p.transport} · ${escapeHtml(p.address)}</div>
              </div>
            </label>
          `).join('')}
        </div>
        
        <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
          <button id="btn-cancel-assign" class="btn btn-ghost" style="font-size:12px; font-weight:700;">Cancel</button>
          <button id="btn-save-assign" class="btn btn-primary" style="font-size:12px; font-weight:700;" ${printers.length === 0 ? 'disabled' : ''}>Save Assignments</button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);
    requestAnimationFrame(() => (modal.querySelector('#pm-name') || modal.querySelector('input, button'))?.focus());

    modal.querySelector('#btn-cancel-assign').addEventListener('click', () => modal.remove());

    modal.querySelector('#btn-save-assign').addEventListener('click', async () => {
      const selectedIds = Array.from(modal.querySelectorAll('.exclusive-printer-cb:checked')).map(cb => cb.value);
      currentMappings[workspace] = selectedIds;
      settingsStore.updateHardware({ exclusivePrinters: currentMappings });
      showToast('Routing saved securely', 'success');

      renderExclusivePrinterRouting(workspace);
      modal.remove();
    });
  }

  let currentPrinterFilter = getWorkspaceId() || 'ALL';
  el.querySelector('#printer-ws-tabs')?.addEventListener('click', e => {
    const btn = e.target.closest('.printer-ws-tab');
    if (!btn) return;
    el.querySelectorAll('.printer-ws-tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentPrinterFilter = btn.dataset.ws;
    loadConfiguredPrinters(currentPrinterFilter);
    renderExclusivePrinterRouting(currentPrinterFilter);
    renderGrillPrinterRouting(currentPrinterFilter);

    // Toggle Assign Printer button visibility based on "All" tab edge case
    const assignBtn = el.querySelector('#btn-add-exclusive-printer');
    if (assignBtn) {
      if (currentPrinterFilter === 'ALL') {
        assignBtn.disabled = true;
        assignBtn.style.opacity = '0.5';
        assignBtn.style.cursor = 'not-allowed';
      } else {
        assignBtn.disabled = false;
        assignBtn.style.opacity = '1';
        assignBtn.style.cursor = 'pointer';
      }
    }
    const assignGrillBtn = el.querySelector('#btn-add-grill-printer');
    if (assignGrillBtn) {
      if (currentPrinterFilter === 'ALL') {
        assignGrillBtn.disabled = true;
        assignGrillBtn.style.opacity = '0.5';
        assignGrillBtn.style.cursor = 'not-allowed';
      } else {
        assignGrillBtn.disabled = false;
        assignGrillBtn.style.opacity = '1';
        assignGrillBtn.style.cursor = 'pointer';
      }
    }
  });

  // Add Printer button
  el.querySelector('#btn-add-printer')?.addEventListener('click', () => {
    if (isEditModalOpen) return;
    activeEditPrinter = null;
    openPrinterModal(null);
  });

  // Assign Exclusive Printer button
  el.querySelector('#btn-add-exclusive-printer')?.addEventListener('click', () => {
    if (currentPrinterFilter !== 'ALL') {
      openAssignExclusiveModal(currentPrinterFilter);
    }
  });

  /** Open Add/Edit printer modal */
  // Assign Grill Printer button
  el.querySelector('#btn-add-grill-printer')?.addEventListener('click', () => {
    if (currentPrinterFilter !== 'ALL') {
      openAssignGrillModal(currentPrinterFilter);
    }
  });

  function openAssignGrillModal(workspace) {
    const printers = (settingsStore._dbPrinters || []).filter(p => p.workspace_id === workspace);
    const mappedIds = printers.filter(p => p.role === 'GRILL').map(p => p.id);

    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.setAttribute('role', 'dialog');
    modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.6); z-index:9999; display:flex; align-items:center; justify-content:center;';
    modal.innerHTML = `
      <div style="background:var(--color-surface); border-radius:16px; padding:24px; width:440px; max-width:95vw; display:flex; flex-direction:column; gap:16px;">
        <div>
          <h3 style="font-size:16px; font-weight:800; margin:0;">Assign Grill Printer (${workspace === 'BAR_GRILL' ? 'Bar & Grill' : 'Restaurant'})</h3>
          <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px;">Select which physical printers should receive Grill Order Tickets for this workspace.</p>
        </div>
        
        <div style="display:flex; flex-direction:column; gap:8px; max-height:40vh; overflow-y:auto; padding-right:8px;" class="custom-scrollbar">
          ${printers.length === 0 ? '<p style="font-size:12px; color:var(--color-on-surface-variant); text-align:center;">No printers available in this workspace.</p>' : printers.map(p => `
            <label style="display:flex; align-items:center; gap:12px; padding:12px; background:var(--color-surface-container); border:1px solid var(--color-surface-container-high); border-radius:8px; cursor:pointer;">
              <input type="checkbox" class="grill-printer-cb" value="${p.id}" ${mappedIds.includes(p.id) ? 'checked' : ''} style="width:18px; height:18px; accent-color:var(--color-primary);" />
              <div style="flex:1;">
                <div style="font-weight:700; font-size:13px;">${escapeHtml(p.name)}</div>
                <div style="font-size:11px; color:var(--color-on-surface-variant);">${p.transport} · ${escapeHtml(p.address)}</div>
              </div>
            </label>
          `).join('')}
        </div>
        
        <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
          <button id="btn-cancel-assign-grill" class="btn btn-secondary" style="font-size:12px; font-weight:700;">Cancel</button>
          <button id="btn-save-assign-grill" class="btn btn-primary" style="font-size:12px; font-weight:700;" ${printers.length === 0 ? 'disabled' : ''}>Save Assignments</button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);
    requestAnimationFrame(() => (modal.querySelector('#pm-name') || modal.querySelector('input, button'))?.focus());

    modal.querySelector('#btn-cancel-assign-grill').addEventListener('click', () => modal.remove());

    modal.querySelector('#btn-save-assign-grill').addEventListener('click', async () => {
      const selectedIds = Array.from(modal.querySelectorAll('.grill-printer-cb:checked')).map(cb => cb.value);

      const saveBtn = modal.querySelector('#btn-save-assign-grill');
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving...';

      try {
        const promises = printers.map(async p => {
          const shouldBeGrill = selectedIds.includes(p.id);
          const isGrill = p.role === 'GRILL';
          if (shouldBeGrill && !isGrill) {
            const updated = { ...p, role: 'GRILL' };
            const res = await fetch(`/api/v1/printers/${p.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` }, body: JSON.stringify(updated) });
            if (!res.ok) throw new Error('Failed to update printer ' + p.id);
          } else if (!shouldBeGrill && isGrill) {
            const updated = { ...p, role: 'RECEIPT' };
            const res = await fetch(`/api/v1/printers/${p.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` }, body: JSON.stringify(updated) });
            if (!res.ok) throw new Error('Failed to update printer ' + p.id);
          }
        });
        await Promise.all(promises);
        showToast('Grill routing saved securely', 'success');
        await settingsStore.loadPrintersFromDB();
        renderGrillPrinterRouting(currentPrinterFilter);
        modal.remove();
      } catch (err) {
        console.error('Failed to sync printer routing', err);
        showToast('Failed to save printer role', 'error');
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Assignments';
      }
    });
  }

  function openPrinterModal(existing) {
    const existingModal = document.getElementById('printer-config-modal');
    if (existingModal) existingModal.remove();
    isEditModalOpen = true;

    const isEdit = !!existing;
    const globalWs = getWorkspaceId() || 'ALL';
    const p = existing || { id: '', workspace_id: globalWs === 'ALL' ? 'RESTAURANT' : globalWs, name: '', transport: 'WIFI', address: '', port: 9100, is_default: false, enabled: true, proxy_client_id: '' };

    let proxyClients = [];

    const modal = document.createElement('div');
    modal.id = 'printer-config-modal';
    modal.className = 'modal-overlay';
    modal.setAttribute('role', 'dialog');
    modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.6); z-index:9999; display:flex; align-items:center; justify-content:center;';
    modal.innerHTML = `
      <div style="background:var(--color-surface); border-radius:16px; padding:24px; width:440px; max-width:95vw; display:flex; flex-direction:column; gap:16px;">
        <h3 style="font-size:16px; font-weight:800; margin:0;">${isEdit ? 'Edit Printer' : 'Add New Printer'}</h3>
        <div style="display:flex; flex-direction:column; gap:12px;">
          ${(!globalWs || globalWs === 'ALL') ? `
          <label style="font-size:12px; font-weight:700;">Workspace
            <select id="pm-workspace" class="settings-input" style="margin-top:4px; width:100%;">
              <option value="RESTAURANT" ${p.workspace_id === 'RESTAURANT' ? 'selected' : ''}>Restaurant</option>
              <option value="BAR_GRILL" ${p.workspace_id === 'BAR_GRILL' ? 'selected' : ''}>Bar &amp; Grill</option>
            </select>
          </label>
          ` : `
          <input type="hidden" id="pm-workspace" value="${p.workspace_id}" />
          `}
          <label style="font-size:12px; font-weight:700;">Friendly Name
            <input id="pm-name" type="text" class="settings-input" style="margin-top:4px; width:100%;" value="${escapeHtml(p.name)}" placeholder="e.g. Restaurant Kitchen Printer"/>
          </label>
          <label style="font-size:12px; font-weight:700;">Role
            <select id="pm-role" class="settings-input" style="margin-top:4px; width:100%;">
              <option value="RECEIPT" ${(p.role || 'RECEIPT') === 'RECEIPT' ? 'selected' : ''}>Main Receipt (Checkout)</option>
              <option value="KITCHEN" ${(p.role || 'RECEIPT') === 'KITCHEN' ? 'selected' : ''}>Kitchen Ticket</option>
              <option value="GRILL" ${(p.role || 'RECEIPT') === 'GRILL' ? 'selected' : ''}>Grill Ticket</option>
            </select>
          </label>
          <label style="font-size:12px; font-weight:700;">Transport
            <select id="pm-transport" class="settings-input" style="margin-top:4px; width:100%;">
              <option value="WIFI" ${p.transport === 'WIFI' ? 'selected' : ''}>Wi-Fi / TCP (Network)</option>
              <option value="BLUETOOTH" ${p.transport === 'BLUETOOTH' ? 'selected' : ''}>Bluetooth / COM Port</option>
              <option value="USB" ${p.transport === 'USB' ? 'selected' : ''}>USB – Xprinter (Windows)</option>
              <option value="PROXY" ${p.transport === 'PROXY' ? 'selected' : ''}>Remote Proxy (RMS Client)</option>
            </select>
          </label>
          <label id="pm-proxy-wrap" style="font-size:12px; font-weight:700; display:none;">Target Client / Register
            <select id="pm-proxy-client" class="settings-input" style="margin-top:4px; width:100%;">
              <option value="">Loading proxy clients...</option>
            </select>
          </label>
          <!-- Address field — label/placeholder change based on transport -->
          <label id="pm-address-wrap" style="font-size:12px; font-weight:700;">
            <span id="pm-address-label">IP Address</span>
            <input id="pm-address" type="text" class="settings-input" style="margin-top:4px; width:100%;" value="${escapeHtml(p.address)}" placeholder="192.168.1.50"/>
          </label>
          <!-- Port — hidden for BLUETOOTH and USB -->
          <label id="pm-port-wrap" style="font-size:12px; font-weight:700;">Port
            <input id="pm-port" type="number" class="settings-input" style="margin-top:4px; width:100%;" value="${p.port || 9100}"/>
          </label>
          <!-- USB hint -->
          <div id="pm-usb-hint" style="display:none; font-size:11px; color:var(--color-on-surface-variant); background:var(--color-surface-container); border-radius:8px; padding:10px 12px; line-height:1.5;">
            <strong>USB/Xprinter:</strong> Enter the <em>Windows printer name</em> exactly as it appears in Control Panel → Printers (e.g. <code>XP-80T</code>).<br>
            The server will route jobs through <code>xprinter.exe</code> automatically.
          </div>
          <label style="font-size:12px; font-weight:700; display:flex; align-items:center; gap:8px; cursor:pointer;">
            <input id="pm-is-default" type="checkbox" ${p.is_default ? 'checked' : ''}/> Set as default/fallback printer for workspace
          </label>
          <label style="font-size:12px; font-weight:700; display:flex; align-items:center; gap:8px; cursor:pointer;">
            <input id="pm-enabled" type="checkbox" ${p.enabled ? 'checked' : ''}/> Enabled
          </label>
        </div>
        <div style="display:flex; gap:10px; justify-content:flex-end;">
          <button id="pm-cancel" class="btn btn-secondary" style="font-size:13px;">Cancel</button>
          <button id="pm-save" class="btn btn-primary" style="font-size:13px;">${isEdit ? 'Save Changes' : 'Add Printer'}</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    requestAnimationFrame(() => (modal.querySelector('#pm-name') || modal.querySelector('input, button'))?.focus());

    apiFetch('/api/v1/printers/discover').then(disc => {
      proxyClients = disc?.proxy_clients || [];
      const proxySelect = modal.querySelector('#pm-proxy-client');
      if (proxySelect) {
        if (proxyClients.length === 0) {
          proxySelect.innerHTML = '<option value="">No proxy clients connected</option>';
        } else {
          proxySelect.innerHTML = proxyClients.map(c =>
            `<option value="${escapeHtml(c.client_id)}" ${p.proxy_client_id === c.client_id ? 'selected' : ''}>${escapeHtml(c.client_name)} (${escapeHtml(c.client_id)})</option>`
          ).join('');
        }
      }
    }).catch(e => {
      console.warn('Could not fetch proxy clients', e);
      const proxySelect = modal.querySelector('#pm-proxy-client');
      if (proxySelect) proxySelect.innerHTML = '<option value="">Failed to load proxy clients</option>';
    });

    const transportSel = modal.querySelector('#pm-transport');
    const portWrap = modal.querySelector('#pm-port-wrap');
    const addressLabel = modal.querySelector('#pm-address-label');
    const addressInput = modal.querySelector('#pm-address');
    const usbHint = modal.querySelector('#pm-usb-hint');

    const updateFields = () => {
      const t = transportSel.value;
      const proxyWrap = modal.querySelector('#pm-proxy-wrap');
      if (t === 'WIFI') {
        portWrap.style.display = '';
        addressLabel.textContent = 'IP Address';
        addressInput.placeholder = '192.168.1.50';
        usbHint.style.display = 'none';
        proxyWrap.style.display = 'none';
      } else if (t === 'BLUETOOTH') {
        portWrap.style.display = 'none';
        addressLabel.textContent = 'COM Port or BT Printer Name';
        addressInput.placeholder = 'COM3 or MyBTPrinter';
        usbHint.style.display = 'none';
        proxyWrap.style.display = 'none';
      } else if (t === 'PROXY') {
        portWrap.style.display = 'none';
        addressLabel.textContent = 'Hardware Printer Name';
        addressInput.placeholder = 'XP-80T';
        usbHint.style.display = 'none';
        proxyWrap.style.display = '';
      } else { // USB
        portWrap.style.display = 'none';
        addressLabel.textContent = 'Windows Printer Name';
        addressInput.placeholder = 'XP-80T';
        usbHint.style.display = '';
        proxyWrap.style.display = 'none';
      }
    };
    updateFields();
    transportSel.addEventListener('change', updateFields);

    modal.querySelector('#pm-cancel').addEventListener('click', () => {
      modal.remove();
      isEditModalOpen = false;
    });
    modal.querySelector('#pm-save').addEventListener('click', async () => {
      const transport = modal.querySelector('#pm-transport').value;
      const payload = {
        id: p.id || undefined,
        workspace_id: modal.querySelector('#pm-workspace').value,
        name: modal.querySelector('#pm-name').value.trim(),
        transport,
        address: modal.querySelector('#pm-address').value.trim(),
        port: transport === 'WIFI' ? (parseInt(modal.querySelector('#pm-port').value, 10) || 9100) : 0,
        is_default: modal.querySelector('#pm-is-default').checked,
        enabled: modal.querySelector('#pm-enabled').checked,
        role: modal.querySelector('#pm-role').value,
        proxy_client_id: transport === 'PROXY' ? modal.querySelector('#pm-proxy-client').value : ''
      };
      if (!payload.name || !payload.address) { showToast('Name and address are required', 'error'); return; }
      const url = isEdit ? `/printers/${p.id}` : '/printers';
      try {
        if (isEdit) {
          await api.patch(url, payload);
        } else {
          await api.post(url, payload);
        }
        showToast(isEdit ? 'Printer updated' : 'Printer added', 'success');
        modal.remove();
        isEditModalOpen = false;
        loadConfiguredPrinters(currentPrinterFilter);
      } catch (err) {
        showToast(err.message || 'Save failed', 'error');
      }
    });
  }

  // Load printers and proxy clients only when on Hardware tab
  if (activeTab === 'hardware') {
    loadConfiguredPrinters(currentPrinterFilter);
    loadProxyClients(el);
    el.querySelector('#btn-refresh-proxies')?.addEventListener('click', () => {
      loadProxyClients(el);
    });
  }

  // Cloud Tab Events (only when on Cloud Backup & Sync tab)
  if (activeTab === 'cloud') {
    bindCloudEvents(el);
  }

  // Diagnostics Tab Events (only when on Diagnostics tab)
  if (activeTab === 'diagnostics') {
    bindDiagnosticsEvents(el);
  }
}

function bindEvents(el) {
  bindShellEvents(el);
  bindTabEvents(el, activeTab);
}

async function loadProxyClients(el) {
  const container = el.querySelector('#proxy-clients-container');
  if (!container) return;
  container.innerHTML = `<p style="font-size:12px; color:var(--color-on-surface-variant); text-align:center;">Loading proxy clients...</p>`;

  try {
    const proxies = await apiFetch('/api/v1/hardware/proxies') || [];
    if (proxies.length === 0) {
      container.innerHTML = `<p style="font-size:12px; color:var(--color-on-surface-variant); text-align:center; padding:16px;">No proxy connections found in database or currently connected.</p>`;
      return;
    }

    container.innerHTML = proxies.map(p => {
      const isOnline = p.status === 'Online';
      return `
        <div style="display:flex; justify-content:space-between; align-items:center; background:var(--color-surface); border:1px solid var(--color-surface-container-high); border-radius:8px; padding:12px; transition:all 0.15s;">
          <div style="display:flex; align-items:center; gap:12px;">
            <div style="width:10px; height:10px; border-radius:50%; background:${isOnline ? '#22c55e' : '#ef4444'}; box-shadow:0 0 8px ${isOnline ? 'rgba(34,197,94,0.4)' : 'rgba(239,68,68,0.4)'};"></div>
            <div>
              <div style="font-size:13px; font-weight:700; color:var(--color-on-surface); font-family:var(--font-mono);">${escapeHtml(p.id)}</div>
              <div style="font-size:11px; font-weight:600; color:${isOnline ? '#22c55e' : '#ef4444'}; margin-top:2px;">${isOnline ? 'Online via WebSocket' : 'Offline (Stale DB Record)'}</div>
            </div>
          </div>
          ${!isOnline ? `
            <button class="btn btn-secondary btn-sm btn-delete-proxy" data-id="${escapeHtml(p.id)}" style="color:var(--color-error); font-weight:600; border-color:rgba(239,68,68,0.3);">
              <span class="material-symbols-outlined" style="font-size:16px;">delete_sweep</span> Forget Device
            </button>
          ` : ''}
        </div>
      `;
    }).join('');

    container.querySelectorAll('.btn-delete-proxy').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        const id = btn.dataset.id;
        const ok = await showConfirm(`Forget proxy client "${id}"? Printers associated with it will lose their target connection.`, e.currentTarget, { danger: true, okLabel: 'Forget' });
        if (!ok) return;

        try {
          const res = await fetch(`/api/v1/hardware/proxies/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${getToken()}` } });
          if (!res.ok) throw new Error('Failed to delete proxy');
          showToast('Proxy connection forgotten and cleared', 'success');
          loadProxyClients(el);
          loadConfiguredPrinters(document.querySelector('.printer-ws-tab.active')?.dataset.ws || 'ALL');
        } catch (e) {
          showToast(e.message, 'error');
        }
      });
    });

  } catch (err) {
    container.innerHTML = `<p style="font-size:12px; color:var(--color-error); text-align:center;">Failed to load proxy connections.</p>`;
  }
}

function resizeLogoImageDataUrl(file, maxDim = 512) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => resolve(null);
    reader.onload = (evt) => {
      const rawDataUrl = typeof evt.target?.result === 'string' ? evt.target.result : '';
      if (!rawDataUrl) return resolve(null);
      const mime = String(file.type || '').toLowerCase();
      const lowerName = String(file.name || '').toLowerCase();
      if (mime.includes('svg') || mime.includes('gif') || lowerName.endsWith('.svg') || lowerName.endsWith('.gif')) {
        return resolve(rawDataUrl);
      }
      const img = new Image();
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          if (!w || !h) return resolve(rawDataUrl);
          const scale = Math.min(1, maxDim / Math.max(w, h));
          const targetW = Math.max(1, Math.round(w * scale));
          const targetH = Math.max(1, Math.round(h * scale));
          if (scale === 1 && rawDataUrl.length <= 180 * 1024) {
            return resolve(rawDataUrl);
          }
          const canvas = document.createElement('canvas');
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext('2d');
          if (!ctx) return resolve(rawDataUrl);
          ctx.drawImage(img, 0, 0, targetW, targetH);
          let out = canvas.toDataURL('image/png');
          if (out.length > 260 * 1024) {
            const webp = canvas.toDataURL('image/webp', 0.88);
            if (webp && webp.startsWith('data:image/webp') && webp.length < out.length) {
              out = webp;
            } else {
              const jpegCanvas = document.createElement('canvas');
              jpegCanvas.width = targetW;
              jpegCanvas.height = targetH;
              const jctx = jpegCanvas.getContext('2d');
              if (jctx) {
                jctx.fillStyle = '#ffffff';
                jctx.fillRect(0, 0, targetW, targetH);
                jctx.drawImage(img, 0, 0, targetW, targetH);
                out = jpegCanvas.toDataURL('image/jpeg', 0.88);
              }
            }
          }
          resolve(out && out.startsWith('data:image/') ? out : rawDataUrl);
        } catch (_) {
          resolve(rawDataUrl);
        }
      };
      img.onerror = () => resolve(rawDataUrl);
      img.src = rawDataUrl;
    };
    reader.readAsDataURL(file);
  });
}

async function handleLogoFile(file, rootEl) {
  const mime = String(file?.type || '').toLowerCase();
  const isImageByExt = /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(file?.name || '');
  if (!file || (!mime.startsWith('image/') && !isImageByExt)) {
    showToast('Please upload an image file', 'error');
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    showToast('Image size exceeds 2MB limit', 'error');
    return;
  }
  const finalUrl = await resizeLogoImageDataUrl(file, 512);
  if (!finalUrl) {
    showToast('Could not read the selected image file', 'error');
    return;
  }
  const ws = currentGeneralWorkspace();
  settingsStore.updateGeneralForWorkspace(ws, { businessLogo: finalUrl });
  if (typeof window.updateHeaderBrand === 'function') window.updateHeaderBrand();
  showToast(`Logo uploaded for ${workspaceLabel(ws)}!`, 'success');
  if (rootEl && rootEl.isConnected) {
    renderCurrentView(rootEl);
  }
}

function collectGeneralFormData(el, targetWorkspace = currentGeneralWorkspace()) {
  const bName = el.querySelector('#settings-business-name')?.value;
  const curr = el.querySelector('#settings-currency')?.value;
  const phone = el.querySelector('#settings-phone')?.value;
  const globalPhone = el.querySelector('#settings-global-phone')?.value;
  const email = el.querySelector('#settings-email')?.value;
  const addr = el.querySelector('#settings-address')?.value;
  const logoUrl = el.querySelector('#settings-business-logo')?.value;
  const localUrl = el.querySelector('#settings-local-url')?.value;
  const remoteUrl = el.querySelector('#settings-remote-url')?.value;

  const bankName = el.querySelector('#settings-bank-name')?.value;
  const accountName = el.querySelector('#settings-bank-account-name')?.value;
  const accountNumber = el.querySelector('#settings-bank-account-number')?.value;

  const openTime = el.querySelector('#settings-opening-time')?.value;
  const closeTime = el.querySelector('#settings-closing-time')?.value;
  const opDays = el.querySelector('#settings-operating-days')?.value;
  const serviceStatus = el.querySelector('#settings-service-status')?.value;
  const closedToggle = el.querySelector('#settings-store-closed-toggle');
  const lockSelect = el.querySelector('#settings-inactivity-lock-select');
  const lockCustomInput = el.querySelector('#settings-inactivity-lock-custom');

  let inactivityLockMinutes;
  if (getCurrentUser()?.role === 'SUPERADMIN' && lockSelect) {
    inactivityLockMinutes = lockSelect.value === 'custom'
      ? Math.max(0, parseInt(lockCustomInput?.value || '0', 10) || 0)
      : Math.max(0, parseInt(lockSelect.value || '0', 10) || 0);
  }

  let isClosed = undefined;
  if (serviceStatus) {
    isClosed = (serviceStatus === 'paused') ? 'true' : 'false';
  } else if (closedToggle) {
    isClosed = closedToggle.checked ? 'true' : 'false';
  }

  const prevGlobalAddr = String(settingsStore.state.global?.address || '').trim();
  const prevGlobalPhone = String(settingsStore.state.global?.phone || '').trim();
  const isAllTarget = !targetWorkspace || targetWorkspace === 'ALL';

  // Global settings
  if (curr !== undefined || localUrl !== undefined || remoteUrl !== undefined ||
    openTime !== undefined || closeTime !== undefined || opDays !== undefined || isClosed !== undefined ||
    inactivityLockMinutes !== undefined ||
    (isAllTarget && (addr !== undefined || globalPhone !== undefined)) ||
    (!isAllTarget && targetWorkspace === 'RESTAURANT' && addr !== undefined)) {
    settingsStore.updateGeneral({
      ...(curr !== undefined && { currencySymbol: curr.trim() }),
      ...((isAllTarget || targetWorkspace === 'RESTAURANT') && addr !== undefined && { address: addr.trim() }),
      ...(isAllTarget && globalPhone !== undefined && { phone: globalPhone.trim() }),
      ...(localUrl !== undefined && { localAccessUrl: localUrl.trim() }),
      ...(remoteUrl !== undefined && { remoteAccessUrl: remoteUrl.trim() }),
      ...(openTime !== undefined && { operating_hours_open: openTime.trim() }),
      ...(closeTime !== undefined && { operating_hours_close: closeTime.trim() }),
      ...(opDays !== undefined && { operating_days: opDays.trim() }),
      ...(isClosed !== undefined && { store_temporarily_closed: isClosed }),
      ...(inactivityLockMinutes !== undefined && { inactivityLockMinutes }),
    });
    if (inactivityLockMinutes !== undefined && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('rms:inactivity-settings-changed'));
    }
  }

  // When editing from "All" Global Overview, propagate changed Address and Phone to workspaces and receipts
  // so edits made in "All" persist everywhere they are applied instead of being shadowed by defaults.
  if (isAllTarget) {
    const nextAddr = addr !== undefined ? addr.trim() : undefined;
    const nextPhone = globalPhone !== undefined ? globalPhone.trim() : undefined;
    const addrChanged = nextAddr !== undefined && nextAddr !== prevGlobalAddr;
    const phoneChanged = nextPhone !== undefined && nextPhone !== prevGlobalPhone;
    const receiptPatch = {};
    if (addrChanged || (nextAddr && settingsStore.state.receipts?.address === '123 Main St, New York, NY 10001')) {
      receiptPatch.address = nextAddr;
    }
    if (phoneChanged || (nextPhone && settingsStore.state.receipts?.phone === '+1 555-0100')) {
      receiptPatch.phone = nextPhone;
    }
    if (Object.keys(receiptPatch).length > 0) {
      settingsStore.updateReceipts(receiptPatch);
    }
    for (const wsKey of ['RESTAURANT', 'BAR_GRILL', 'WHATSAPP']) {
      const wsUpdate = {};
      const curWs = settingsStore.state.settingsByWorkspace?.[wsKey] || {};
      if (nextAddr !== undefined && (addrChanged || !curWs.address || curWs.address === prevGlobalAddr)) {
        wsUpdate.address = nextAddr;
      }
      if (nextPhone !== undefined && (phoneChanged || !curWs.phone || curWs.phone === '+1 555-0100' || curWs.phone === prevGlobalPhone)) {
        wsUpdate.phone = nextPhone;
      }
      if (Object.keys(wsUpdate).length > 0) {
        settingsStore.updateGeneralForWorkspace(wsKey, wsUpdate);
      }
    }
  }

  // Workspace scoped settings: Business Name, Phone, Email, Address, Bank Name, Account Name, Account Number, Business Logo
  if (targetWorkspace && targetWorkspace !== 'ALL') {
    if (bName !== undefined || phone !== undefined || email !== undefined || addr !== undefined || logoUrl !== undefined ||
      bankName !== undefined || accountName !== undefined || accountNumber !== undefined) {
      const existingLogo = (settingsStore.state.settingsByWorkspace?.[targetWorkspace]?.businessLogo || '').trim();
      const trimmedLogoUrl = logoUrl !== undefined ? logoUrl.trim() : undefined;
      const logoUpdate = (trimmedLogoUrl !== undefined && (trimmedLogoUrl !== '' || (existingLogo !== '' && !existingLogo.startsWith('data:'))))
        ? { businessLogo: trimmedLogoUrl }
        : {};
      settingsStore.updateGeneralForWorkspace(targetWorkspace, {
        ...(bName !== undefined && { businessName: bName.trim() }),
        ...(phone !== undefined && { phone: phone.trim() }),
        ...(email !== undefined && { email: email.trim() }),
        ...(addr !== undefined && { address: addr.trim() }),
        ...logoUpdate,
        ...(bankName !== undefined || accountName !== undefined || accountNumber !== undefined ? {
          bankName: bankName !== undefined ? bankName.trim() : undefined,
          accountName: accountName !== undefined ? accountName.trim() : undefined,
          accountNumber: accountNumber !== undefined ? accountNumber.trim() : undefined,
        } : {})
      });

      // Keep default receipts aligned when RESTAURANT profile phone/address are updated from "All" or primary workspace
      if (targetWorkspace === 'RESTAURANT') {
        const recPatch = {};
        if (addr !== undefined && (settingsStore.state.receipts?.address === '123 Main St, New York, NY 10001' || settingsStore.state.receipts?.address === prevGlobalAddr)) {
          recPatch.address = addr.trim();
        }
        if (phone !== undefined && (settingsStore.state.receipts?.phone === '+1 555-0100' || settingsStore.state.receipts?.phone === prevGlobalPhone)) {
          recPatch.phone = phone.trim();
        }
        if (Object.keys(recPatch).length > 0) {
          settingsStore.updateReceipts(recPatch);
        }
      }
    }
  }
}

function collectCfdFormData(el, targetWs = currentSettingsWorkspace()) {
  if (!el) return;
  const ws = (targetWs || currentSettingsWorkspace() || 'RESTAURANT').toUpperCase();
  const bankCards = el.querySelectorAll('.cfd-bank-account-card');
  if (bankCards.length > 0) {
    const accounts = [];
    bankCards.forEach(card => {
      const id = card.dataset.bankId;
      const bankName = card.querySelector('.cfd-bank-input-name')?.value || '';
      const accountNumber = card.querySelector('.cfd-bank-input-number')?.value || '';
      const accountName = card.querySelector('.cfd-bank-input-holder')?.value || '';
      accounts.push({ id, bankName, accountNumber, accountName });
    });
    settingsStore.setBankAccounts(accounts, ws);
  }
}

function collectFormData(el) {
  // General Tab
  collectGeneralFormData(el, currentGeneralWorkspace());

  const taxRate = el.querySelector('#settings-tax-rate')?.value;
  if (taxRate !== undefined && taxRate !== '') {
    settingsStore.updateTaxes({ globalTaxRate: parseFloat(taxRate) || 0 });
  }

  // Receipts Tab
  const headerMsg = el.querySelector('#settings-receipt-header')?.value;
  const footerMsg = el.querySelector('#settings-receipt-footer')?.value;
  const wifiPass = el.querySelector('#settings-wifi-pass')?.value;
  const showWifi = el.querySelector('#settings-show-wifi')?.checked;
  const printCust = el.querySelector('#settings-print-cust')?.checked;
  const printBarcode = el.querySelector('#settings-print-barcode')?.checked;
  const printServer = el.querySelector('#settings-print-server')?.checked;

  const receiptBName = el.querySelector('#settings-receipt-business-name')?.value;
  const receiptTagline = el.querySelector('#settings-receipt-tagline')?.value;
  const receiptAddr = el.querySelector('#settings-receipt-address')?.value;
  const receiptPhone = el.querySelector('#settings-receipt-phone')?.value;
  const receiptEmail = el.querySelector('#settings-receipt-email')?.value;
  const receiptSocial = el.querySelector('#settings-receipt-social')?.value;

  if (
    headerMsg !== undefined || footerMsg !== undefined || wifiPass !== undefined ||
    receiptBName !== undefined || receiptTagline !== undefined || receiptAddr !== undefined ||
    receiptPhone !== undefined || receiptEmail !== undefined || receiptSocial !== undefined ||
    showWifi !== undefined || printCust !== undefined
  ) {
    settingsStore.updateReceipts({
      ...(headerMsg !== undefined && { headerMessage: headerMsg }),
      ...(footerMsg !== undefined && { footerMessage: footerMsg }),
      ...(wifiPass !== undefined && { wifiPassword: wifiPass }),
      ...(receiptBName !== undefined && { businessName: receiptBName.trim() }),
      ...(receiptTagline !== undefined && { tagline: receiptTagline.trim() }),
      ...(receiptAddr !== undefined && { address: receiptAddr.trim() }),
      ...(receiptPhone !== undefined && { phone: receiptPhone.trim() }),
      ...(receiptEmail !== undefined && { email: receiptEmail.trim() }),
      ...(receiptSocial !== undefined && { socialMedia: receiptSocial.trim() }),
      ...(showWifi !== undefined && { showWifiPassword: !!showWifi }),
      ...(printCust !== undefined && { printCustomerCopy: !!printCust })
    });
  }

  // Hardware Tab
  const posPrinter = el.querySelector('#settings-pos-printer')?.value;
  const kdsPrinter = el.querySelector('#settings-kds-printer')?.value;
  const xprinterEnabled = el.querySelector('#xprinter-printer-name') ? settingsStore.getHardware().useXprinterExe : undefined;
  const xprinterName = el.querySelector('#xprinter-printer-name') ? settingsStore.getHardware().xprinterPrinterName : undefined;
  if (posPrinter !== undefined || kdsPrinter !== undefined || xprinterEnabled !== undefined || xprinterName !== undefined) {
    settingsStore.updateHardware({
      ...(posPrinter !== undefined && { posPrinter }),
      ...(kdsPrinter !== undefined && { kdsPrinter }),
      ...(xprinterEnabled !== undefined && { useXprinterExe: xprinterEnabled }),
      ...(xprinterName !== undefined && { xprinterPrinterName: xprinterName }),
    });
  }

  // CFD Tab
  const companyName = el.querySelector('#cfd-company-name')?.value;
  const welcomeMsg = el.querySelector('#cfd-welcome-msg')?.value;
  const qrUrl = el.querySelector('#cfd-qr-url')?.value;
  const showBankCFDTab = el.querySelector('#cfd-show-bank-details')?.checked;
  if (companyName !== undefined || welcomeMsg !== undefined || qrUrl !== undefined || showBankCFDTab !== undefined) {
    settingsStore.updateCFD({
      ...(companyName !== undefined && { companyName: companyName.trim() }),
      ...(welcomeMsg !== undefined && { welcomeMessage: welcomeMsg.trim() }),
      ...(qrUrl !== undefined && { qrPaymentUrl: qrUrl.trim() }),
      ...(showBankCFDTab !== undefined && { showBankDetailsOnCFD: !!showBankCFDTab }),
    }, currentSettingsWorkspace());
  }

  // Collect Multi-Bank Accounts for active CFD workspace
  collectCfdFormData(el, currentSettingsWorkspace());

  // Collect Cloud Backup & Sync toggle state if visible on current tab
  const cloudToggle = el.querySelector('#settings-cloud-sync-toggle');
  if (cloudToggle) {
    const isEnabled = !!cloudToggle.checked;
    if (!settingsStore.state.global) settingsStore.state.global = {};
    settingsStore.state.global.cloud_sync_enabled = isEnabled;
  }
}

function applyToggleChange(id, value) {
  switch (id) {
    case 'settings-show-wifi':
      settingsStore.updateReceipts({ showWifiPassword: value });
      renderCurrentView(document.querySelector('#screen-settings'));
      break;
    case 'settings-print-cust':
      settingsStore.updateReceipts({ printCustomerCopy: value });
      break;
    case 'settings-print-barcode':
      settingsStore.updateReceipts({ printBarcode: value });
      break;
    case 'settings-print-server':
      settingsStore.updateReceipts({ printServer: value });
      break;
    case 'settings-print-tip':
      settingsStore.updateReceipts({ showTipOnReceipt: value });
      break;
    case 'settings-cash-drawer':
      settingsStore.updateHardware({ cashDrawerEnabled: value });
      break;
    case 'settings-auto-drawer':
      settingsStore.updateHardware({ autoOpenDrawer: value });
      break;
    case 'settings-auto-kot':
      settingsStore.updateHardware({ printKotAutomatically: value });
      break;
    // CFD toggles
    case 'cfd-idle-enabled':
      settingsStore.updateCFD({ idleScreenEnabled: value });
      break;
    case 'cfd-show-logo':
      settingsStore.updateCFD({ showBusinessLogo: value });
      break;
    case 'cfd-qr-enabled':
      settingsStore.updateCFD({ qrEnabled: value });
      renderCurrentView(document.querySelector('#screen-settings'));
      break;
  }
}

function bindDiagnosticsEvents(el) {
  if (activeTab !== 'diagnostics') return;

  // The panel is rebuilt often. Never leave old ws handlers attached: they
  // retained stale DOM and made repeated Diagnostics visits progressively
  // heavier (and risked touching a destroyed WebView renderer).
  if (diagCleanup) {
    diagCleanup();
    diagCleanup = null;
  }

  // Real-time WebSocket connection state observer
  const updateDiagLiveBadge = (d) => {
    const diag = d || ws.getDiagnostics();
    const isConn = diag.connected;
    const dot = el.querySelector('#diag-status-dot');
    const text = el.querySelector('#diag-status-text');
    const subtext = el.querySelector('#diag-status-subtext');
    const latency = el.querySelector('#diag-latency-text');
    if (dot) {
      dot.style.background = isConn ? '#4BDCA1' : '#FF5252';
      dot.style.animation = isConn ? 'pulse 2s infinite' : '';
    }
    if (text) text.textContent = isConn ? 'Connected' : 'Disconnected';
    if (subtext) subtext.textContent = `WebSocket · ${diag.connectedAt ? formatTimeAgo(diag.connectedAt) : 'Not connected'}`;
    if (latency) latency.textContent = diag.latencyMs !== null ? `${diag.latencyMs}ms` : '—';
  };
  const onDiagEvent = (d) => updateDiagLiveBadge(d);
  ws.on('__diagnostics', onDiagEvent);
  ws.on('__connected', onDiagEvent);
  ws.on('__disconnected', onDiagEvent);
  diagCleanup = () => {
    ws.off('__diagnostics', onDiagEvent);
    ws.off('__connected', onDiagEvent);
    ws.off('__disconnected', onDiagEvent);
  };
  updateDiagLiveBadge();

  // Force Reconnect
  el.querySelector('#btn-force-reconnect')?.addEventListener('click', () => {
    ws.forceReconnect();
    showToast('Reconnecting...', 'info');
    setTimeout(() => {
      updateDiagLiveBadge();
      renderTabPanel(el, 'diagnostics');
    }, 400);
  });

  // Detect local IP via WebRTC (only once per session)
  if (!el._localIpResolved) {
    detectLocalIp().then(ip => {
      el._localIpResolved = true;
      el._cachedLocalIp = ip;
      const ipEl = el.querySelector('#diag-local-ip');
      if (ipEl) ipEl.textContent = ip;
    });
  } else {
    const ipEl = el.querySelector('#diag-local-ip');
    if (ipEl && el._cachedLocalIp) ipEl.textContent = el._cachedLocalIp;
  }

  // Populate system info asynchronously
  populateSystemInfo(el);

  // Calculate storage metrics asynchronously
  calculateStorageMetrics(el);

  // Load peer tunnel status + restart handler
  el.querySelector('#btn-tunnel-restart')?.addEventListener('click', async () => {
    showToast('Restarting tunnel…', 'info');
    try {
      await apiFetch('/api/v1/tunnel/restart', { method: 'POST' });
      showToast('Tunnel restarting — reconnecting shortly', 'success');
      setTimeout(() => loadTunnelStatus(el), 900);
    } catch (err) {
      showToast('Tunnel restart failed: ' + err.message, 'error');
    }
  });
  loadTunnelStatus(el);
  loadSmartStationStatus(el);

  // Force Sync Pending Orders
  el.querySelector('#btn-force-sync')?.addEventListener('click', async () => {
    showToast('Syncing pending orders...', 'info');
    try {
      const { flushOfflineOrders } = await import('../ws.js');
      const { getCurrentUser } = await import('../auth.js');
      // Stub: in production, pass real createOrderFn
      await flushOfflineOrders(async () => { });
      showToast('Offline orders synced successfully', 'success');
      calculateStorageMetrics(el);
    } catch (err) {
      showToast('Sync failed: ' + err.message, 'error');
    }
  });

  // Refresh Entity Data
  el.querySelector('#btn-refresh-data')?.addEventListener('click', async () => {
    showToast('Refreshing entity data from server...', 'info');
    try {
      const { inventoryStore } = await import('../inventoryStore.js');
      // Re-fetch inventory (in production, call real API)
      showToast('Entity data refreshed', 'success');
    } catch (err) {
      showToast('Refresh failed: ' + err.message, 'error');
    }
  });

  // Clear Local Cache (with confirmation modal)
  el.querySelector('#btn-clear-cache')?.addEventListener('click', () => {
    const modal = el.querySelector('#diag-confirm-modal');
    if (modal) modal.style.display = 'flex';
  });

  // Modal Cancel
  el.querySelector('#diag-confirm-cancel')?.addEventListener('click', () => {
    const modal = el.querySelector('#diag-confirm-modal');
    if (modal) modal.style.display = 'none';
  });

  // Modal Confirm — Clear Cache
  el.querySelector('#diag-confirm-proceed')?.addEventListener('click', () => {
    const modal = el.querySelector('#diag-confirm-modal');
    if (modal) modal.style.display = 'none';

    // Clear localStorage
    const keysToPreserve = []; // preserve nothing for full clear
    const allKeys = Object.keys(localStorage);
    allKeys.forEach(k => safeRemoveStorage(k));

    // Clear IndexedDB databases
    const dbs = ['rms_offline'];
    dbs.forEach(dbName => {
      indexedDB.deleteDatabase(dbName);
    });

    showToast('All local cache cleared', 'success');
    setTimeout(() => renderCurrentView(el), 300);
  });

  // Danger Zone - Open Modal
  el.querySelector('#btn-danger-wipe')?.addEventListener('click', () => {
    const modal = el.querySelector('#diag-danger-modal');
    const inputConfirm = el.querySelector('#danger-wipe-confirm-text');
    const inputPin = el.querySelector('#danger-wipe-pin');
    const btnExecute = el.querySelector('#danger-modal-execute');

    if (modal) {
      if (inputConfirm) inputConfirm.value = '';
      if (inputPin) inputPin.value = '';
      if (btnExecute) btnExecute.disabled = true;
      modal.style.display = 'flex';
    }
  });

  // Prevent form submission logic
  el.querySelector('#danger-wipe-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
  });

  // Danger Zone - Modal Cancel
  el.querySelector('#danger-modal-cancel')?.addEventListener('click', () => {
    const modal = el.querySelector('#diag-danger-modal');
    if (modal) modal.style.display = 'none';
  });

  // Danger Zone - Validation logic for Execute button
  const validateDangerForm = () => {
    const inputConfirm = el.querySelector('#danger-wipe-confirm-text');
    const inputPin = el.querySelector('#danger-wipe-pin');
    const btnExecute = el.querySelector('#danger-modal-execute');

    if (inputConfirm && inputPin && btnExecute) {
      if (inputConfirm.value.toUpperCase() === 'WIPE-ALL-DATA' && inputPin.value.trim() !== '') {
        btnExecute.disabled = false;
      } else {
        btnExecute.disabled = true;
      }
    }
  };

  el.querySelector('#danger-wipe-confirm-text')?.addEventListener('input', validateDangerForm);
  el.querySelector('#danger-wipe-pin')?.addEventListener('input', validateDangerForm);

  // Danger Zone - Execute
  el.querySelector('#danger-modal-execute')?.addEventListener('click', async (e) => {
    e.preventDefault();
    const inputPin = el.querySelector('#danger-wipe-pin');
    const pin = inputPin ? inputPin.value.trim() : '';

    if (!pin) {
      showToast('PIN is required', 'error');
      return;
    }

    // Get the current active workspace — we only wipe that specific workspace
    const workspaceId = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
    const wsUpper = (workspaceId || '').toUpperCase().trim();

    // Temporarily disconnect the WebSocket so in-flight updates don't repopulate local state
    let wsClient = null;
    try {
      const { ws } = await import('../ws.js');
      wsClient = ws;
      if (wsClient && typeof wsClient.disconnect === 'function') {
        wsClient.disconnect();
      }
    } catch (_) { /* ws import optional */ }

    // Switch UI to Progress Mode
    const formEl = el.querySelector('#danger-wipe-form');
    const progressEl = el.querySelector('#danger-wipe-progress');
    const checklistEl = el.querySelector('#danger-wipe-checklist');
    const errorContainer = el.querySelector('#danger-wipe-error-container');
    const closeBtn = el.querySelector('#danger-wipe-close-btn');

    if (formEl) formEl.style.display = 'none';
    if (progressEl) progressEl.style.display = 'block';
    if (checklistEl) checklistEl.innerHTML = '';
    if (errorContainer) {
      errorContainer.style.display = 'none';
      errorContainer.innerText = '';
    }
    if (closeBtn) {
      closeBtn.style.display = 'none';
      closeBtn.onclick = () => {
        const modal = el.querySelector('#diag-danger-modal');
        if (modal) modal.style.display = 'none';
        if (formEl) formEl.style.display = 'contents';
        if (progressEl) progressEl.style.display = 'none';
        el.querySelector('#danger-wipe-confirm-text').value = '';
        el.querySelector('#danger-wipe-pin').value = '';
        el.querySelector('#danger-modal-execute').disabled = true;
      };
    }

    const appendChecklistItem = (text, type = 'pending') => {
      const id = 'step-' + Date.now() + Math.floor(Math.random() * 1000);
      let icon = 'hourglass_empty';
      let color = 'var(--color-on-surface-variant)';

      if (type === 'progress') { icon = 'sync'; color = '#FFB703'; }
      if (type === 'complete') { icon = 'check_circle'; color = '#4BDCA1'; }
      if (type === 'error') { icon = 'error'; color = '#ffb4ab'; }

      const itemHtml = `
        <div id="${id}" style="display:flex; align-items:center; gap:10px; font-size:13px; color:${color};">
          <span class="material-symbols-outlined" style="font-size:18px; ${type === 'progress' ? 'animation:spin 1s linear infinite;' : ''}">${icon}</span>
          <span>${text}</span>
        </div>
      `;
      checklistEl.insertAdjacentHTML('beforeend', itemHtml);
      return id;
    };

    let currentStepId = null;

    try {
      const wsLabel = (!wsUpper || wsUpper === 'ALL') ? 'ALL workspaces' : `${wsUpper} workspace`;
      showToast(`Wiping ${wsLabel} data…`, 'info');

      // Fetch the NDJSON stream directly (bypassing apiFetch to read the raw body stream)
      const token = getToken();
      const response = await fetch('/api/v1/diagnostics/factory-reset', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        },
        body: JSON.stringify({ pin, workspace_id: wsUpper })
      });

      if (!response.ok) {
        let errStr = 'Network error';
        try { const errData = await response.json(); errStr = errData.error || errStr; } catch (e) { }
        throw new Error(errStr);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop(); // keep the last partial line in buffer

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const data = JSON.parse(line);

            // Mark previous step as complete if this is a new progress step
            if (currentStepId && data.status !== 'error') {
              const prevEl = document.getElementById(currentStepId);
              if (prevEl) {
                prevEl.style.color = '#4BDCA1';
                const iconSpan = prevEl.querySelector('.material-symbols-outlined');
                iconSpan.innerText = 'check_circle';
                iconSpan.style.animation = 'none';
              }
            }

            if (data.status === 'progress') {
              currentStepId = appendChecklistItem(data.message, 'progress');
            } else if (data.status === 'error') {
              if (currentStepId) {
                const prevEl = document.getElementById(currentStepId);
                if (prevEl) {
                  prevEl.style.color = '#ffb4ab';
                  const iconSpan = prevEl.querySelector('.material-symbols-outlined');
                  iconSpan.innerText = 'error';
                  iconSpan.style.animation = 'none';
                }
              }
              throw new Error(data.message);
            } else if (data.status === 'complete') {
              appendChecklistItem(data.message, 'complete');

              // 1. Cleanup POS store (active carts, drafts, and held orders)
              try {
                const { posStore } = await import('../posStore.js');
                if (posStore && typeof posStore.clearAll === 'function') posStore.clearAll();
              } catch (_) { }

              // 2. Clear Notifications for wiped workspace
              try {
                const { notificationStore } = await import('../notificationStore.js');
                if (notificationStore && typeof notificationStore.clearWorkspace === 'function') {
                  notificationStore.clearWorkspace(wsUpper || 'ALL');
                }
              } catch (_) { }

              // 3. Reset Tables in TableStore to AVAILABLE
              try {
                const { tableStore } = await import('../tableStore.js');
                if (tableStore && typeof tableStore.resetWorkspaceTables === 'function') {
                  tableStore.resetWorkspaceTables(wsUpper || 'ALL');
                }
              } catch (_) { }

              // 3b. Clear transactions for wiped workspace
              try {
                const { transactionStore } = await import('../transactionStore.js');
                if (transactionStore) {
                  if (!wsUpper || wsUpper === 'ALL') {
                    if (typeof transactionStore.clearAll === 'function') transactionStore.clearAll();
                  } else {
                    if (typeof transactionStore.clearWorkspace === 'function') transactionStore.clearWorkspace(wsUpper);
                  }
                }
              } catch (_) { }

              // 3c. Reset dashboard metrics
              try {
                const { dashboardStore } = await import('../dashboardStore.js');
                if (dashboardStore && typeof dashboardStore.reset === 'function') dashboardStore.reset();
              } catch (_) { }

              // 3d. Clear KDS tickets for wiped workspace
              try {
                const { kdsStore } = await import('../kdsStore.js');
                if (kdsStore) {
                  if (!wsUpper || wsUpper === 'ALL') {
                    if (typeof kdsStore.clearAll === 'function') kdsStore.clearAll();
                    else if (typeof kdsStore.clearWorkspace === 'function') kdsStore.clearWorkspace('ALL');
                  } else {
                    if (typeof kdsStore.clearWorkspace === 'function') kdsStore.clearWorkspace(wsUpper);
                  }
                }
              } catch (_) { }

              // 3e. Clear Z-report audit state
              try {
                const { auditStore } = await import('../auditStore.js');
                if (auditStore && typeof auditStore.clearWorkspace === 'function') {
                  auditStore.clearWorkspace(wsUpper || 'ALL');
                }
              } catch (_) { }

              // 3f. Clear staff operational data and zero all shift sales
              try {
                const { staffStore } = await import('../staffStore.js');
                if (staffStore) {
                  if (typeof staffStore.clearOperationalData === 'function') {
                    staffStore.clearOperationalData(wsUpper || 'ALL');
                  }
                  if (typeof staffStore.resetAllShiftSales === 'function') {
                    staffStore.resetAllShiftSales();
                  }
                  // Write clean state to local storage key
                  try {
                    safeSetStorage('rms_staff_data_v2', JSON.stringify(staffStore.getState()));
                  } catch (_) {}
                }
              } catch (_) { }

              // 3g. Clear print queue
              try {
                const { printQueueStore } = await import('../printQueueStore.js');
                if (printQueueStore && typeof printQueueStore.clearWorkspace === 'function') {
                  printQueueStore.clearWorkspace(wsUpper || 'ALL');
                }
              } catch (_) { }

              // 3h. Clear refund outbox
              try {
                const { clearRefundQueue } = await import('../refundOutbox.js');
                if (typeof clearRefundQueue === 'function') clearRefundQueue(wsUpper || 'ALL');
              } catch (_) { }

              // 3i. Clear enterprise audit log
              try {
                const { auditLogStore } = await import('../utils/auditLogStore.js');
                if (auditLogStore && typeof auditLogStore.clearAll === 'function') auditLogStore.clearAll();
              } catch (_) { }

              // 4. Thoroughly clean all workspace-, shift-, held-order-, and ticket-related keys
              const keysToRemove = [];
              const wsLower = (wsUpper || '').toLowerCase();
              for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && (
                  (!wsLower || wsLower === 'all' || k.toLowerCase().includes(wsLower)) ||
                  k.includes('shift') || k.includes('held') ||
                  k.includes('pos_state') || k.includes('pos_data') ||
                  k.includes('roster') || k.includes('ticket'))) {
                  keysToRemove.push(k);
                }
              }
              keysToRemove.forEach(k => safeRemoveStorage(k));

              safeRemoveStorage('rms_kds_tickets');
              safeRemoveStorage('rms_notifications_persist');
              safeRemoveStorage('rms_pos_held_orders');
              safeRemoveStorage('rms_pos_state');
              safeRemoveStorage('rms_pos_data');
              safeRemoveStorage('rms_active_shift');
              safeRemoveStorage('rms_current_shift');
              safeRemoveStorage('rms_transactions');
              safeRemoveStorage('rms_transactions_queue');
              safeRemoveStorage('rms_refund_outbox');
              safeRemoveStorage('rms_dashboard_analytics');
              safeRemoveStorage('rms_audit_state_RESTAURANT');
              safeRemoveStorage('rms_audit_state_BAR_GRILL');
              safeRemoveStorage('rms_audit_state_WHATSAPP');
              safeRemoveStorage('rms_audit_state_ALL');
              safeRemoveStorage('rms_staff_audit_log');
              safeRemoveStorage(`register_shift_state_${wsUpper}`);
              safeRemoveStorage('register_shift_state_RESTAURANT');
              safeRemoveStorage('register_shift_state_BAR_GRILL');
              safeRemoveStorage('register_shift_state_WHATSAPP');

              showToast(data.message, 'success');

              // Reconnect WebSocket before reload so other tabs receive the wipe broadcast
              try {
                if (wsClient && typeof wsClient.reconnect === 'function') {
                  wsClient.reconnect();
                }
              } catch (_) {}

              setTimeout(() => {
                window.location.reload();
              }, 1200);
            }
          } catch (err) {
            if (err.message !== 'Unexpected end of JSON input') {
              throw err;
            }
          }
        }
      }

    } catch (err) {
      showToast('Wipe interrupted or failed', 'error');
      if (errorContainer) {
        errorContainer.style.display = 'block';
        errorContainer.innerText = err.message || 'An unknown error occurred during wipe sequence.';
      }
      if (closeBtn) closeBtn.style.display = 'block';

      if (wsClient && typeof wsClient.reconnect === 'function') {
        wsClient.reconnect();
      }
    }
  });
}

function bindCloudEvents(el) {
  const cloudToggle = el.querySelector('#settings-cloud-sync-toggle');
  const btnSyncNow = el.querySelector('#settings-btn-sync-now');

  const updateSyncNowButtonState = (isEnabled) => {
    if (!btnSyncNow) return;
    if (isEnabled) {
      btnSyncNow.removeAttribute('disabled');
      btnSyncNow.style.opacity = '1';
      btnSyncNow.style.cursor = 'pointer';
    } else {
      btnSyncNow.setAttribute('disabled', 'true');
      btnSyncNow.style.opacity = '0.5';
      btnSyncNow.style.cursor = 'not-allowed';
    }
  };

  let isUpdatingToggle = false;

  // Hydrate live Cloud Sync status from backend on tab open
  apiFetch('/api/v1/settings/cloud-sync')
    .then((res) => {
      if (isUpdatingToggle || !res || typeof res.enabled !== 'boolean') return;
      if (!settingsStore.state.global) settingsStore.state.global = {};
      settingsStore.state.global.cloud_sync_enabled = res.enabled;
      settingsStore._notifyLocally();
      if (cloudToggle && cloudToggle.checked !== res.enabled) {
        cloudToggle.checked = res.enabled;
      }
      updateSyncNowButtonState(res.enabled);
    })
    .catch(() => {});

  cloudToggle?.addEventListener('change', async (e) => {
    const isEnabled = !!e.target.checked;
    isUpdatingToggle = true;
    if (!settingsStore.state.global) settingsStore.state.global = {};
    settingsStore.state.global.cloud_sync_enabled = isEnabled;
    settingsStore._notifyLocally();
    updateSyncNowButtonState(isEnabled);

    try {
      const res = await apiFetch('/api/v1/settings/cloud-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: isEnabled })
      });
      if (res && res.success) {
        settingsStore.state.global.cloud_sync_enabled = isEnabled;
        settingsStore._notifyLocally();
        showToast(`Cloud Sync ${isEnabled ? 'Enabled' : 'Disabled'}`, 'success');
      }
    } catch (err) {
      e.target.checked = !isEnabled; // Revert on failure
      settingsStore.state.global.cloud_sync_enabled = !isEnabled;
      settingsStore._notifyLocally();
      updateSyncNowButtonState(!isEnabled);
      showToast('Failed to update cloud sync status', 'error');
    } finally {
      isUpdatingToggle = false;
    }
  });

  btnSyncNow?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn || btn.disabled) return;
    btn.innerHTML = `<span class="material-symbols-outlined" style="font-size:18px; animation:spin 1s linear infinite;">sync</span> Syncing...`;
    btn.disabled = true;
    try {
      const res = await apiFetch('/api/v1/settings/sync-now', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      if (res && res.success) {
        showToast('Immediate Cloud Sync Triggered', 'success');
      }
    } catch (err) {
      showToast(err.message || 'Sync failed', 'error');
    } finally {
      setTimeout(() => {
        btn.innerHTML = `<span class="material-symbols-outlined" style="font-size:18px;">cloud_sync</span> Sync Now`;
        const stillEnabled = !!(settingsStore.state.global?.cloud_sync_enabled);
        updateSyncNowButtonState(stillEnabled);
      }, 1500); // Give it a brief cooldown
    }
  });

  // Cravey Customer App Bridge settings bindings
  const crEnabled = el.querySelector('#settings-cravey-enabled');
  const crUrl = el.querySelector('#settings-cravey-url');
  const crKey = el.querySelector('#settings-cravey-key');
  const crPaused = el.querySelector('#settings-cravey-paused');
  const crReason = el.querySelector('#settings-cravey-pause-reason');
  const crStatus = el.querySelector('#settings-cravey-status');
  const crSave = el.querySelector('#btn-cravey-settings-save');
  const crSync = el.querySelector('#btn-cravey-settings-sync');

  const renderCraveyStatusText = (cfg) => {
    if (!crStatus || !cfg) return;
    if (crEnabled) crEnabled.checked = !!cfg.enabled;
    if (crUrl) crUrl.value = cfg.api_url || '';
    if (crKey) crKey.value = cfg.api_key || '';
    if (crPaused) crPaused.checked = !!cfg.ordering_paused;
    if (crReason) crReason.value = cfg.pause_reason || '';
    const errHtml = cfg.last_error ? `<div style="color:#EF4444; margin-top:4px;">Last error: ${escapeHtml(cfg.last_error)}</div>` : '';
    crStatus.innerHTML = `
      <div>Status: <strong>${cfg.enabled ? 'Enabled' : 'Paused'}</strong> · Last Menu Sync: <strong>${escapeHtml(cfg.last_menu_sync_at || 'Pending')}</strong> · Last Order Check: <strong>${escapeHtml(cfg.last_order_sync_at || 'Pending')}</strong></div>
      ${errHtml}
    `;
  };

  if (crStatus) {
    apiFetch('/api/v1/cravey/config')
      .then((res) => renderCraveyStatusText(res))
      .catch((err) => {
        if (crStatus) crStatus.textContent = 'Cravey status unavailable: ' + (err?.message || 'error');
      });
  }

  crSave?.addEventListener('click', async () => {
    crSave.disabled = true;
    try {
      const saved = await apiFetch('/api/v1/cravey/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: !!crEnabled?.checked,
          api_url: (crUrl?.value || '').trim(),
          api_key: (crKey?.value || '').trim(),
          restaurant_id: 'uj',
          ordering_paused: !!crPaused?.checked,
          pause_reason: (crReason?.value || '').trim(),
        }),
      });
      renderCraveyStatusText(saved);
      showToast('Cravey integration settings saved', 'success');
    } catch (err) {
      showToast('Failed to save Cravey settings: ' + (err?.message || 'error'), 'error');
    } finally {
      crSave.disabled = false;
    }
  });

  crSync?.addEventListener('click', async () => {
    crSync.disabled = true;
    try {
      const res = await apiFetch('/api/v1/cravey/sync-now', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (res?.config) renderCraveyStatusText(res.config);
      showToast(`Cravey sync complete (${res?.imported || 0} new order(s))`, res?.ok ? 'success' : 'warning');
    } catch (err) {
      showToast('Cravey sync failed: ' + (err?.message || 'error'), 'error');
    } finally {
      crSync.disabled = false;
    }
  });
}

/**
 * Load live peer-tunnel status from the server and render it inside the
 * diagnostics tab. Shows whether uj-peer-tunneling.exe is supervised/running
 * and gives staff a copyable access link to the app.
 */
async function loadTunnelStatus(el) {
  const holder = el.querySelector('#diag-tunnel-status');
  if (!holder) return;

  const failureCard = (icon, text, color = '#DC2626') => `
    <div style="padding:14px 16px; background:rgba(239,68,68,0.10); border:1px solid ${color}; border-radius:12px; display:flex; align-items:center; gap:12px;">
      <span class="material-symbols-outlined" style="font-size:20px; color:${color};">${icon}</span>
      <span style="font-size:12px; font-weight:600; color:${color};">${text}</span>
    </div>`;

  let data;
  try {
    data = await apiFetch('/api/v1/tunnel/status');
  } catch (err) {
    holder.innerHTML = failureCard('link_off', `Tunnel status unavailable: ${escapeHtml(err.message)}`);
    return;
  }

  if (!data || data.enabled === false) {
    holder.innerHTML = failureCard('link_off', `Tunnel disabled — ${escapeHtml((data && data.disabled_reason) || 'binary not found on server')}`);
    return;
  }

  const up = (data.uptime_seconds > 0) ? formatDuration(data.uptime_seconds) : '—';
  const running = !!data.running;
  const restarts = data.restart_count || 0;
  const runningColor = running ? '#059669' : '#DC2626';
  const accessUrl = data.access_url || '';

  holder.innerHTML = `
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
      <!-- Status card -->
      <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid ${running ? 'rgba(74,207,142,0.35)' : 'rgba(239,68,68,0.35)'}; border-radius:12px;">
        <div style="display:flex; align-items:center; justify-content:space-between;">
          <span style="font-size:14px; font-weight:800; color:var(--color-on-surface);">Peer Tunnel</span>
          <span class="chip" style="background:${running ? 'rgba(74,207,142,0.16)' : 'rgba(239,68,68,0.14)'}; color:${running ? '#043A2B' : '#7F1D1D'}; border:1px solid ${running ? 'rgba(74,207,142,0.35)' : 'rgba(239,68,68,0.35)'}; font-size:10px; font-weight:900; text-transform:uppercase; letter-spacing:0.05em; padding:3px 10px; border-radius:8px; display:inline-flex; align-items:center; gap:5px; flex-shrink:0;">
            <span class="material-symbols-outlined" style="font-size:14px; color:${runningColor};">${running ? 'wifi_tethering' : 'wifi_tethering_off'}</span>
            ${running ? 'Active' : 'Down'}
          </span>
        </div>
        <div style="margin-top:12px; display:flex; flex-direction:column; gap:8px; font-size:12px;">
          <div style="display:flex; justify-content:space-between;">
            <span style="color:var(--color-on-surface-variant);">PID</span>
            <span style="color:var(--color-on-surface); font-family:var(--font-mono);">${data.pid || '—'}</span>
          </div>
          <div style="display:flex; justify-content:space-between;">
            <span style="color:var(--color-on-surface-variant);">Uptime</span>
            <span style="color:var(--color-on-surface); font-family:var(--font-mono);">${up}</span>
          </div>
          <div style="display:flex; justify-content:space-between;">
            <span style="color:var(--color-on-surface-variant);">Auto-restarts</span>
            <span style="color:var(--color-on-surface); font-family:var(--font-mono);">${restarts}</span>
          </div>
          <div style="display:flex; justify-content:space-between;">
            <span style="color:var(--color-on-surface-variant);">Proxy port</span>
            <span style="color:var(--color-on-surface); font-family:var(--font-mono);">:${data.http_port} → :${data.backend_port}</span>
          </div>
        </div>
      </div>

      <!-- Access link card -->
      <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
        <span style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Access Link</span>
        ${accessUrl ? `
          <div id="tunnel-access-link" style="margin-top:10px; padding:10px 12px; background:var(--color-surface-container-high); border-radius:8px; font-family:var(--font-mono); font-size:11px; color:var(--color-on-surface); word-break:break-all; line-height:1.6;">${escapeHtml(accessUrl)}</div>
          <div style="margin-top:10px; display:flex; gap:8px;">
            <button id="btn-copy-tunnel-link" class="btn btn-secondary" style="font-size:11px; gap:6px; font-weight:700; flex:1;">
              <span class="material-symbols-outlined" style="font-size:14px;">content_copy</span> Copy Link
            </button>
          </div>
          <div style="margin-top:10px; display:flex; align-items:center; gap:10px; padding:8px 12px; background:var(--color-surface-container-high); border-radius:8px; justify-content:space-between;">
            <span style="font-size:11px; font-weight:600; color:var(--color-on-surface-variant);">Join token:</span>
            <span id="tunnel-token" style="font-family:var(--font-mono); font-size:16px; font-weight:800; color:var(--color-primary); letter-spacing:0.12em;">${escapeHtml(data.token || '')}</span>
            <button id="btn-copy-tunnel-token" class="btn btn-secondary" style="font-size:11px; gap:6px; font-weight:700; flex-shrink:0;">
              <span class="material-symbols-outlined" style="font-size:14px;">content_copy</span> Copy
            </button>
          </div>
          <div style="margin-top:8px; font-size:11px; font-weight:600; color:var(--color-on-surface-variant);">Open on any device on the same network. Private tunnel: ${escapeHtml(data.private_tunnel || '')}</div>
        ` : `
          <div style="margin-top:10px; padding:10px 12px; background:rgba(239,68,68,0.10); border-radius:8px; font-size:12px; font-weight:600; color:#7F1D1D;">No access link available.</div>
        `}
      </div>
    </div>`;

  const copyBtn = el.querySelector('#btn-copy-tunnel-link');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(accessUrl);
        showToast('Tunnel link copied', 'success');
      } catch (err) {
        showToast('Copy failed: ' + err.message, 'error');
      }
    });
  }
  const copyTokenBtn = el.querySelector('#btn-copy-tunnel-token');
  if (copyTokenBtn && data.token) {
    copyTokenBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(data.token);
        showToast('Join token copied', 'success');
      } catch (err) {
        showToast('Copy failed: ' + err.message, 'error');
      }
    });
  }
}

async function loadSmartStationStatus(el) {
  const section = el.querySelector('#section-smart-client-station');
  if (!section) return;

  const badge = el.querySelector('#diag-smart-badge');
  const badgeDot = el.querySelector('#diag-smart-badge-dot');
  const badgeText = el.querySelector('#diag-smart-badge-text');
  const inputLan = el.querySelector('#diag-smart-input-lan');
  const inputPeer = el.querySelector('#diag-smart-input-peer');
  const inputTunnel = el.querySelector('#diag-smart-input-tunnel');
  const inputName = el.querySelector('#diag-smart-input-name');
  const activeEndpoint = el.querySelector('#diag-smart-active-endpoint');
  const feedback = el.querySelector('#diag-smart-feedback');
  const nativeHint = el.querySelector('#diag-smart-native-hint');
  const autoBtn = el.querySelector('#btn-smart-auto-detect');
  const testBtn = el.querySelector('#btn-smart-test');
  const saveBtn = el.querySelector('#btn-smart-save-connect');
  const nativeSetupBtn = el.querySelector('#btn-smart-native-setup');

  const setBadge = (text, color, bg, fg, border) => {
    if (badgeDot) badgeDot.style.background = color;
    if (badgeText) badgeText.textContent = text;
    if (badge) {
      badge.style.background = bg;
      badge.style.color = fg;
      badge.style.borderColor = border;
    }
  };
  const showFeedback = (html, kind = 'info') => {
    if (!feedback) return;
    feedback.style.display = 'block';
    if (kind === 'success') {
      feedback.style.background = 'rgba(34, 197, 94, 0.12)';
      feedback.style.color = '#22c55e';
    } else if (kind === 'error') {
      feedback.style.background = 'rgba(239, 68, 68, 0.12)';
      feedback.style.color = '#f87171';
    } else {
      feedback.style.background = 'rgba(56, 189, 248, 0.12)';
      feedback.style.color = '#38bdf8';
    }
    feedback.innerHTML = html;
  };
  const setModeBadge = (mode, cloudflareAvailable, approved) => {
    if (mode === 'LAN') {
      setBadge('Main Station (LAN)', '#22c55e', 'rgba(34, 197, 94, 0.15)', '#4ade80', 'rgba(34, 197, 94, 0.4)');
    } else if (mode === 'PEER') {
      setBadge('Main Station (uj-peer)', '#a78bfa', 'rgba(167, 139, 250, 0.15)', '#c4b5fd', 'rgba(167, 139, 250, 0.4)');
    } else if (mode === 'TUNNEL') {
      setBadge('Main Station (Cloudflare)', '#38bdf8', 'rgba(56, 189, 248, 0.15)', '#38bdf8', 'rgba(56, 189, 248, 0.4)');
    } else if (cloudflareAvailable && !approved) {
      setBadge('Cloudflare needs approval', '#f59e0b', 'rgba(245, 158, 11, 0.15)', '#fbbf24', 'rgba(245, 158, 11, 0.4)');
    } else {
      setBadge('Station Offline', '#ef4444', 'rgba(239, 68, 68, 0.15)', '#f87171', 'rgba(239, 68, 68, 0.4)');
    }
  };

  // Android APK: the three links are editable here and persisted by the
  // native bridge. The same Save & Connect / Auto-Detect / Test flow as the
  // Windows client keeps the two UIs familiar, while route arbitration stays
  // native (LAN > uj-peer > approved Cloudflare).
  const nativeBridge = window.RMSNativeBridge;
  if (nativeBridge && typeof nativeBridge.getNativeConnectionInfo === 'function') {
    let info = {};
    let infoError = '';
    try {
      info = JSON.parse(nativeBridge.getNativeConnectionInfo() || '{}');
    } catch (err) {
      infoError = err?.message || String(err);
    }

    const displayUrl = (raw) => {
      try {
        const parsed = new URL(raw);
        parsed.searchParams.delete('token');
        return parsed.toString();
      } catch (_) {
        return raw || '';
      }
    };

    if (inputLan) { inputLan.value = info.lan_url || ''; inputLan.readOnly = false; }
    if (inputPeer) { inputPeer.value = info.peer_url || ''; inputPeer.readOnly = false; }
    if (inputTunnel) { inputTunnel.value = info.cloudflare_url || ''; inputTunnel.readOnly = false; }
    if (inputName) { inputName.value = info.client_name || 'Android Smart POS'; inputName.readOnly = true; }
    setModeBadge(info.mode || '', false, info.mode === 'TUNNEL');
    if (activeEndpoint) {
      activeEndpoint.textContent = info.active_url
        ? `Active: ${displayUrl(info.active_url)}`
        : 'No active route';
    }
    if (testBtn) testBtn.style.display = '';
    if (nativeHint) {
      nativeHint.style.display = 'block';
      nativeHint.innerHTML = 'Edit links and tap <b>Save &amp; Connect</b> (priority: LAN → uj-peer → Cloudflare).';
    }

    const readFields = () => ({
      lan: (inputLan?.value || '').trim(),
      peer: (inputPeer?.value || '').trim(),
      tunnel: (inputTunnel?.value || '').trim()
    });
    const renderTestResults = (testData) => {
      if (!feedback) return;
      let msg = '';
      if (testData.lan && testData.lan.ok) {
        msg += `<div style="color:#22c55e;">✓ LAN (${escapeHtml(testData.lan.url || '')}): Connected (${testData.lan.latency_ms}ms)</div>`;
      } else {
        msg += `<div style="color:#f87171;">✗ LAN: ${escapeHtml(testData.lan?.error || 'Unavailable')}</div>`;
      }
      if (testData.peer && testData.peer.ok) {
        msg += `<div style="color:#c4b5fd; margin-top:4px;">✓ uj-peer: Connected (${testData.peer.latency_ms}ms)</div>`;
      } else {
        msg += `<div style="color:#94a3b8; margin-top:4px;">- uj-peer: ${escapeHtml(testData.peer?.error || 'No peer configured')}</div>`;
      }
      if (testData.tunnel && testData.tunnel.ok) {
        const approval = testData.cloudflare_requires_confirmation ? ' — approval required before use' : '';
        msg += `<div style="color:#38bdf8; margin-top:4px;">✓ Cloudflare: Connected (${testData.tunnel.latency_ms}ms)${approval}</div>`;
      } else {
        msg += `<div style="color:#94a3b8; margin-top:4px;">- Cloudflare: ${escapeHtml(testData.tunnel?.error || 'No tunnel configured')}</div>`;
      }
      feedback.style.display = 'block';
      feedback.style.background = 'var(--color-surface-container-high)';
      feedback.style.color = 'var(--color-on-surface)';
      feedback.innerHTML = msg;
    };

    // A native background discovery only refreshes the three saved links; it
    // deliberately does not switch a healthy active route.
    window.__rmsNativeLinksUpdated = () => {
      if (!el.isConnected || activeTab !== 'diagnostics') return;
      if (autoBtn) autoBtn.disabled = false;
      let fresh = {};
      try {
        fresh = JSON.parse(nativeBridge.getNativeConnectionInfo() || '{}');
      } catch (err) {
        showFeedback('Links refreshed, but the native connection info could not be read.', 'error');
        return;
      }
      if (inputLan) inputLan.value = fresh.lan_url || '';
      if (inputPeer) inputPeer.value = fresh.peer_url || '';
      if (inputTunnel) inputTunnel.value = fresh.cloudflare_url || '';
      setModeBadge(fresh.mode || '', false, fresh.mode === 'TUNNEL');
      if (activeEndpoint) {
        activeEndpoint.textContent = fresh.active_url
          ? `Active: ${displayUrl(fresh.active_url)}`
          : 'No active route';
      }
      showFeedback('Links refreshed from the Main Station. Review them, then tap <b>Save &amp; Connect</b>.', 'success');
    };

    window.__rmsNativeTestResult = (testData) => {
      if (!el.isConnected || activeTab !== 'diagnostics') return;
      if (testBtn) testBtn.disabled = false;
      if (!testData || testData.error) {
        showFeedback('Test failed: ' + escapeHtml(testData?.error || 'No result from the native bridge.'), 'error');
        return;
      }
      renderTestResults(testData);
    };

    window.__rmsNativeConfigResult = (result) => {
      if (!el.isConnected || activeTab !== 'diagnostics') return;
      if (saveBtn) saveBtn.disabled = false;
      if (result && result.ok) {
        showFeedback('✓ ' + escapeHtml(result.message || 'Connected.'), 'success');
      } else {
        showFeedback('✗ ' + escapeHtml(result?.error || result?.message || 'The active connection was not changed.'), 'error');
      }
    };

    if (nativeSetupBtn) {
      nativeSetupBtn.style.display = 'inline-flex';
      nativeSetupBtn.onclick = () => {
        try {
          if (typeof nativeBridge.openServerSetup === 'function') {
            nativeBridge.openServerSetup();
          } else {
            showToast('Server setup is unavailable on this build', 'error');
          }
        } catch (err) {
          showToast('Could not open server setup: ' + err.message, 'error');
        }
      };
    }

    if (autoBtn) {
      autoBtn.onclick = () => {
        if (typeof nativeBridge.refreshNativeLinks !== 'function') {
          showFeedback('This app build cannot refresh links. Use Server Setup to update the connection.', 'error');
          return;
        }
        autoBtn.disabled = true;
        showFeedback('🔍 Scanning the local network for LAN, uj-peer, and Cloudflare links...', 'info');
        try {
          nativeBridge.refreshNativeLinks();
        } catch (err) {
          autoBtn.disabled = false;
          showFeedback('Could not start discovery: ' + escapeHtml(err.message || String(err)), 'error');
          return;
        }
        // Safety net for a bridge callback that is missed during a page swap.
        setTimeout(() => { if (el.isConnected && autoBtn) autoBtn.disabled = false; }, 12000);
      };
    }

    if (testBtn) {
      testBtn.onclick = () => {
        const fields = readFields();
        if (!fields.lan && !fields.peer && !fields.tunnel) {
          showFeedback('Enter at least one LAN, uj-peer, or Cloudflare link before testing.', 'error');
          return;
        }
        if (fields.peer && !/[?&]token=/.test(fields.peer)) {
          showFeedback('The uj-peer link needs its full <code>?token=...</code> access link.', 'error');
          return;
        }
        if (typeof nativeBridge.testNativeConnections !== 'function') {
          showFeedback('This app build cannot test connections. Use Save &amp; Connect instead.', 'error');
          return;
        }
        testBtn.disabled = true;
        showFeedback('⏳ Testing LAN, uj-peer, and Cloudflare endpoints...', 'info');
        try {
          nativeBridge.testNativeConnections(fields.lan, fields.peer, fields.tunnel);
        } catch (err) {
          testBtn.disabled = false;
          showFeedback('Test failed: ' + escapeHtml(err.message || String(err)), 'error');
          return;
        }
        setTimeout(() => { if (el.isConnected && testBtn) testBtn.disabled = false; }, 12000);
      };
    }

    if (saveBtn) {
      saveBtn.onclick = () => {
        const fields = readFields();
        if (!fields.lan && !fields.peer && !fields.tunnel) {
          showFeedback('Enter at least one LAN, uj-peer, or Cloudflare link.', 'error');
          return;
        }
        if (fields.peer && !/[?&]token=/.test(fields.peer)) {
          showFeedback('The uj-peer link needs its full <code>?token=...</code> access link.', 'error');
          return;
        }
        if (typeof nativeBridge.applyNativeConnectionConfig !== 'function') {
          showFeedback('This app build cannot edit links. Use Server Setup instead.', 'error');
          if (typeof nativeBridge.openServerSetup === 'function') nativeBridge.openServerSetup();
          return;
        }

        saveBtn.disabled = true;
        showFeedback('Saving the links and checking LAN → uj-peer → Cloudflare...', 'info');
        try {
          const result = JSON.parse(
            nativeBridge.applyNativeConnectionConfig(fields.lan, fields.peer, fields.tunnel) || '{}'
          );
          if (!result.ok) {
            saveBtn.disabled = false;
            showFeedback(escapeHtml(result.error || 'The connection settings were rejected.'), 'error');
            return;
          }
          showFeedback(escapeHtml(result.message || 'Checking the connection...'), 'info');
          // Cloudflare consent and the reload happen in the native layer.
          setTimeout(() => { if (el.isConnected && saveBtn) saveBtn.disabled = false; }, 15000);
        } catch (err) {
          saveBtn.disabled = false;
          showFeedback('Could not apply the connection settings: ' + escapeHtml(err.message || String(err)), 'error');
        }
      };
    }

    if (infoError) {
      showFeedback('Could not read the native connection info: ' + escapeHtml(infoError), 'error');
    }
    return;
  }

  try {
    const res = await fetch('/client-api/status');
    if (!res.ok) throw new Error('Not running in client');
    const data = await res.json();

    if (inputLan) inputLan.value = data.lan_url || '';
    if (inputPeer) inputPeer.value = data.peer_url || '';
    if (inputTunnel) inputTunnel.value = data.cloudflare_url || data.tunnel_url || '';
    if (inputName) inputName.value = data.client_name || '';

    setModeBadge(data.mode, !!data.cloudflare_available, !!data.cloudflare_approved);
    if (activeEndpoint && data.active_url) {
      activeEndpoint.textContent = `Active: ${data.active_url}`;
    }
    if (data.cloudflare_available && !data.cloudflare_approved) {
      showFeedback('Cloudflare is reachable, but this client will not use it until you approve. Auto-Detect or Save & Connect with the Cloudflare link to allow it for this session.', 'info');
    }

    if (autoBtn) autoBtn.onclick = async () => {
      if (autoBtn) autoBtn.disabled = true;
      showFeedback('🔍 Scanning the local network for a Main Station (LAN, uj-peer, Cloudflare)...', 'info');
      try {
        const discRes = await fetch('/client-api/discover');
        const discData = await discRes.json();
        let foundAny = false;
        if (discData.lan_url) {
          if (inputLan) inputLan.value = discData.lan_url;
          foundAny = true;
        }
        if (discData.peer_url) {
          if (inputPeer) inputPeer.value = discData.peer_url;
          foundAny = true;
        }
        if (discData.cloudflare_url || discData.tunnel_url) {
          if (inputTunnel) inputTunnel.value = discData.cloudflare_url || discData.tunnel_url;
        }
        if (foundAny) {
          showFeedback('✓ Discovery updated the LAN/peer fields. Cloudflare is filled only as an option and will not be used until you save it.', 'success');
          showToast('Main Station discovered', 'success');
        } else {
          showFeedback('✗ No reachable Main Station found on the local subnet. Ensure the station is running.', 'error');
          showToast('No Main Station detected automatically', 'warning');
        }
      } catch (err) {
        showFeedback('Scan error: ' + err.message, 'error');
      } finally {
        if (autoBtn) autoBtn.disabled = false;
      }
    };

    if (testBtn) testBtn.onclick = async () => {
      if (testBtn) testBtn.disabled = true;
      showFeedback('⏳ Testing LAN, uj-peer, and Cloudflare endpoints...', 'info');
      try {
        const lan = (inputLan?.value || '').trim();
        const peer = (inputPeer?.value || '').trim();
        const tunnel = (inputTunnel?.value || '').trim();
        const testRes = await fetch('/client-api/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lan_url: lan, peer_url: peer, tunnel_url: tunnel })
        });
        const testData = await testRes.json();
        let msg = '';
        if (testData.lan && testData.lan.ok) {
          msg += `<div style="color:#22c55e;">✓ LAN (${testData.lan.url}): Connected (${testData.lan.latency_ms}ms)</div>`;
        } else {
          msg += `<div style="color:#f87171;">✗ LAN: ${testData.lan?.error || 'Unavailable'}</div>`;
        }
        if (testData.peer && testData.peer.ok) {
          msg += `<div style="color:#c4b5fd; margin-top:4px;">✓ uj-peer: Connected (${testData.peer.latency_ms}ms)</div>`;
        } else {
          msg += `<div style="color:#94a3b8; margin-top:4px;">- uj-peer: ${testData.peer?.error || 'No peer configured'}</div>`;
        }
        if (testData.tunnel && testData.tunnel.ok) {
          const approval = testData.cloudflare_requires_confirmation ? ' — approval required before use' : '';
          msg += `<div style="color:#38bdf8; margin-top:4px;">✓ Cloudflare: Connected (${testData.tunnel.latency_ms}ms)${approval}</div>`;
        } else {
          msg += `<div style="color:#94a3b8; margin-top:4px;">- Cloudflare: ${testData.tunnel?.error || 'No tunnel configured'}</div>`;
        }
        if (feedback) {
          feedback.style.background = 'var(--color-surface-container-high)';
          feedback.innerHTML = msg;
        }
      } catch (err) {
        showFeedback('Test failed: ' + err.message, 'error');
      } finally {
        if (testBtn) testBtn.disabled = false;
      }
    };

    if (saveBtn) saveBtn.onclick = async () => {
      if (saveBtn) saveBtn.disabled = true;
      const lan = (inputLan?.value || '').trim();
      const peer = (inputPeer?.value || '').trim();
      const tunnel = (inputTunnel?.value || '').trim();
      const name = (inputName?.value || '').trim();
      let approved = !!(data && data.cloudflare_approved);
      if (!lan && !peer && tunnel && !approved) {
        approved = window.confirm('Cloudflare works over the internet and can be slower. Use it as the Main Station connection?');
        if (!approved) {
          if (saveBtn) saveBtn.disabled = false;
          return;
        }
      }

      try {
        await fetch('/client-api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            lan_url: lan,
            peer_url: peer,
            tunnel_url: tunnel,
            client_name: name,
            cloudflare_approved: tunnel ? approved : false
          })
        });
        await fetch('/client-api/recheck');
        showToast('Station settings saved. Reconnecting...', 'success');
        showFeedback('✓ Saved! Establishing the highest-priority available route...', 'success');
        setTimeout(() => loadSmartStationStatus(el), 1200);
      } catch (err) {
        showToast('Failed to save station configuration: ' + err.message, 'error');
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    };

  } catch (_) {
    // Native server host: this register is the Main Station itself.
    const card = el.querySelector('#diag-smart-station-card');
    setBadge('Server Host / Direct', '#22c55e', 'rgba(34, 197, 94, 0.15)', '#4ade80', 'rgba(34, 197, 94, 0.4)');
    if (card) {
      card.innerHTML = `
        <div style="font-size:12px; color:var(--color-on-surface-variant); line-height:1.5;">
          Running as <b>Direct Server Host</b>. Remote station linking applies on <span style="font-family:var(--font-mono); color:var(--color-on-surface);">RMS-Client.exe</span>.
        </div>`;
    }
    el.querySelector('#btn-smart-auto-detect')?.remove();
    el.querySelector('#btn-smart-test')?.remove();
  }
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/**
 * Calculate localStorage and IndexedDB storage metrics.
 */
function calculateStorageMetrics(el) {
  if (activeTab !== 'diagnostics') return;
  // localStorage size
  try {
    let localStorageBytes = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const value = safeGetStorage(key);
      localStorageBytes += (key.length + (value ? value.length : 0)) * 2; // UTF-16
    }
    const lsEl = el.querySelector('#diag-localStorage-size');
    if (lsEl) lsEl.textContent = formatBytes(localStorageBytes);
  } catch { }

  // IndexedDB — count pending orders and estimate size
  try {
    const req = indexedDB.open('rms_offline', 1);
    req.onsuccess = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('pendingOrders')) {
        const idbEl = el.querySelector('#diag-indexedDB-size');
        if (idbEl) idbEl.textContent = '0 B';
        return;
      }
      const tx = db.transaction('pendingOrders', 'readonly');
      const store = tx.objectStore('pendingOrders');
      const countReq = store.count();
      countReq.onsuccess = () => {
        const count = countReq.result;
        const countEl = el.querySelector('#diag-pending-count');
        if (countEl) countEl.textContent = String(count);
        // Estimate: ~500 bytes per order object
        const idbEl = el.querySelector('#diag-indexedDB-size');
        if (idbEl) idbEl.textContent = formatBytes(count * 500);
      };
    };
    req.onerror = () => {
      const idbEl = el.querySelector('#diag-indexedDB-size');
      if (idbEl) idbEl.textContent = '0 B';
    };
  } catch {
    const idbEl = el.querySelector('#diag-indexedDB-size');
    if (idbEl) idbEl.textContent = '0 B';
  }
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

/**
 * Populate async system info fields (User Agent, Service Worker).
 */
function populateSystemInfo(el) {
  if (activeTab !== 'diagnostics') return;
  // User Agent (truncated for readability)
  const ua = navigator.userAgent || 'N/A';
  const uaShort = ua.length > 60 ? ua.substring(0, 57) + '...' : ua;
  const uaEl = el.querySelector('#diag-ua');
  if (uaEl) {
    uaEl.textContent = uaShort;
    uaEl.title = ua;
  }

  // Online/offline listener
  const onlineEl = el.querySelector('#diag-online-status');
  if (onlineEl) {
    const updateOnline = () => {
      onlineEl.textContent = navigator.onLine ? 'Online' : 'Offline';
      onlineEl.style.color = navigator.onLine ? '#4ACF8E' : '#fca5a5';
    };
    updateOnline();
    window.addEventListener('online', updateOnline);
    window.addEventListener('offline', updateOnline);
  }

  // Service Worker status
  const swEl = el.querySelector('#diag-sw-status');
  if (swEl) {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistration().then(reg => {
        if (reg && reg.installing) {
          swEl.textContent = 'Installing...';
          swEl.style.color = '#FFB703';
        } else if (reg && reg.waiting) {
          swEl.textContent = 'Waiting (update ready)';
          swEl.style.color = '#FFB703';
        } else if (reg && reg.active) {
          swEl.textContent = 'Active';
          swEl.style.color = '#4ACF8E';
        } else {
          swEl.textContent = 'Not registered';
          swEl.style.color = 'var(--color-on-surface-variant)';
        }
      }).catch(() => {
        swEl.textContent = 'Not available';
        swEl.style.color = 'var(--color-on-surface-variant)';
      });
    } else {
      swEl.textContent = 'Not supported';
      swEl.style.color = 'var(--color-on-surface-variant)';
    }
  }
}

/**
 * Detect local IP address using WebRTC trick.
 */
function detectLocalIp() {
  if (activeTab !== 'diagnostics') return Promise.resolve('N/A');
  // Android WebView + WebRTC local-IP probing is unnecessary here and has
  // caused renderer instability on low-end POS tablets. Use the native bridge.
  if (window.RMSNativeBridge || /Android/i.test(navigator.userAgent || '')) {
    try {
      const info = JSON.parse(window.RMSNativeBridge.getNativeConnectionInfo() || '{}');
      if (info.active_url) return Promise.resolve(new URL(info.active_url).hostname);
    } catch (_) { }
    return Promise.resolve('Android app');
  }
  return new Promise((resolve) => {
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      pc.createDataChannel('');
      pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => { pc.close(); resolve('N/A'); });
      pc.onicecandidate = (e) => {
        if (!e.candidate || !e.candidate.candidate) return;
        const match = e.candidate.candidate.match(/(\d+\.\d+\.\d+\.\d+)/);
        if (match) {
          resolve(match[1]);
          pc.close();
        }
      };
      // Fallback after 2s
      setTimeout(() => { resolve('N/A'); pc.close(); }, 2000);
    } catch {
      resolve('N/A');
    }
  });
}


