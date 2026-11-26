/**
 * screens/inventory.js — Comprehensive Inventory Management Module
 * Supports Bar / Grill / Kitchen / Raw Ingredients tabs, SKU/Barcode scanning,
 * Image Uploads, Low Stock Threshold alerts, UOMs, and Recipe Ingredient Mapping.
 */

import { inventoryStore } from '../inventoryStore.js';
import { showToast }      from '../main.js';
import { formatCurrency, getActiveCurrencySymbol } from '../formatCurrency.js';
import { getWorkspaceId, getRole, Roles } from '../auth.js';
import { showConfirm } from '../utils/confirm.js';
import { resolveItemImage, imgErrorHandler } from '../utils/itemImage.js';
import { escapeHtml } from '../utils/helpers.js';
import { safeGetStorage, safeSetStorage } from '../utils/storage.js';
import { getAIMenuAvailability, setAIMenuItemAvailability, bulkSetAIMenuAvailability } from '../api.js';
import { openAIMenuAvailabilityModal } from '../components/aiMenuAvailabilityModal.js';

const INV_TAB_KEY = 'rms_inv_active_tab';
const VALID_INV_TABS = ['ALL', 'BAR', 'GRILL', 'FOOD', 'DRINKS', 'STANDARD', 'RAW_INGREDIENTS', 'AI_MENU'];
const FAST_UOM_CHIPS = [
  { value: 'pcs', label: 'pcs' },
  { value: 'bottles', label: 'bottles' },
  { value: 'plate', label: 'plate' },
  { value: 'portions', label: 'portions' },
  { value: 'bowl', label: 'bowl' },
  { value: 'kg', label: 'kg' },
];
const INV_QUICK_QTY_DELTAS = [1, 5, 10, 24];

function isSuperAdminUser() {
  return getRole() === Roles.SUPERADMIN;
}

let aiAvailMap = {};
let aiAvailLoaded = false;

async function loadAIAvailabilityMap(el) {
  if (!isSuperAdminUser()) return;
  try {
    const res = await getAIMenuAvailability('');
    const next = {};
    for (const item of (res?.items || [])) {
      next[item.id] = item.ai_available !== false;
    }
    aiAvailMap = next;
    aiAvailLoaded = true;
    if (el && el.isConnected) {
      renderTableBody(el);
    }
  } catch (err) {
    console.warn('[Inventory] Failed to load AI menu availability:', err);
  }
}

function saveActiveInvTab(tab) {
  try { safeSetStorage(INV_TAB_KEY, tab); } catch (_) {}
  try { sessionStorage.setItem(INV_TAB_KEY, tab); } catch (_) {}
}

function readActiveInvTab() {
  let saved = '';
  try { saved = safeGetStorage(INV_TAB_KEY) || ''; } catch (_) {}
  if (!saved) {
    try { saved = sessionStorage.getItem(INV_TAB_KEY) || ''; } catch (_) {}
  }
  return VALID_INV_TABS.includes(saved) ? saved : 'ALL';
}

function normalizeInvTabForWorkspace(tab, ws) {
  if (tab === 'AI_MENU' && !isSuperAdminUser()) return 'ALL';
  if (tab === 'ALL' || tab === 'STANDARD' || tab === 'RAW_INGREDIENTS' || tab === 'AI_MENU') return tab;
  if (ws === 'BAR_GRILL' && (tab === 'FOOD' || tab === 'DRINKS')) return 'ALL';
  if (ws === 'RESTAURANT' && (tab === 'BAR' || tab === 'GRILL')) return 'ALL';
  return tab;
}

let aiMenuSubWorkspace = 'RESTAURANT';

let activeTab = readActiveInvTab(); // 'ALL' | 'BAR' | 'GRILL' | 'FOOD' | 'DRINKS' | 'STANDARD' | 'RAW_INGREDIENTS'
let invWorkspaceHandler = null;
let searchQuery = '';
let filterLowStockOnly = false;
let filterOutOfStockOnly = false;
let currentEditItem = null;
let unsubscribe = null;
let currentWorkspace = '';

// ── Global Barcode Scanner Listener (activates when modal is open) ──
let invBarcodeBuffer = '';
let invBarcodeLastKeyTime = 0;
let invBarcodeTimeout = null;
let invModalOpen = false;
let invRootElement = null;

/** Start listening for barcode scanner input globally when modal is open */
function startInventoryBarcodeListener(el) {
  invRootElement = el;
  invModalOpen = true;
  invBarcodeBuffer = '';
}

/** Stop listening when modal closes */
function stopInventoryBarcodeListener() {
  invModalOpen = false;
  invRootElement = null;
  invBarcodeBuffer = '';
  if (invBarcodeTimeout) { clearTimeout(invBarcodeTimeout); invBarcodeTimeout = null; }
}

/** Handle raw keydown for barcode scanner detection + modal shortcuts */
function handleInventoryBarcodeKeydown(e) {
  if (!invModalOpen || !invRootElement || !e || typeof e.key !== 'string') return;
  try {
    const activeEl = document.activeElement;

    if (e.key === 'Escape') {
      e.preventDefault();
      closeModal(invRootElement);
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      saveItemForm(invRootElement);
      return;
    }

    // Don't intercept Tab, Shift, Ctrl, Alt, Escape, arrow keys, or F-keys
    const skipKeys = ['Tab', 'Shift', 'Control', 'Alt', 'Escape', 'Meta',
      'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
      'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'];
    if (skipKeys.includes(e.key)) return;

    const now = Date.now();
    const gap = now - invBarcodeLastKeyTime;

    // Reset buffer if typing gap > 120ms (human typing speed)
    if (gap > 120) {
      invBarcodeBuffer = '';
    }
    invBarcodeLastKeyTime = now;

    // Auto-clear buffer after 200ms of inactivity
    if (invBarcodeTimeout) clearTimeout(invBarcodeTimeout);
    invBarcodeTimeout = setTimeout(() => { invBarcodeBuffer = ''; }, 200);

    const isTypingInOtherInput = activeEl &&
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName) &&
      activeEl.id !== 'form-item-sku';

    if (e.key === 'Enter' && invBarcodeBuffer.length >= 3) {
      if (isTypingInOtherInput && (gap > 45 || invBarcodeBuffer.length < 5)) {
        invBarcodeBuffer = '';
        return;
      }
      // Scanner detected — populate SKU field and move focus
      e.preventDefault();
      const skuInput = invRootElement.querySelector('#form-item-sku');
      if (skuInput) {
        skuInput.value = invBarcodeBuffer.trim();
        showToast(`Barcode "${invBarcodeBuffer.trim()}" scanned`, 'info');
        syncFastModalDerivedUI(invRootElement);
        // Move focus to the next logical field (Cost Price)
        const costInput = invRootElement.querySelector('#form-cost-price');
        if (costInput) costInput.focus();
      }
      invBarcodeBuffer = '';
      return;
    }

    // Append printable characters to buffer
    if (e.key.length === 1) {
      invBarcodeBuffer += e.key;
    }
  } catch (_) {
    invBarcodeBuffer = '';
  }
}

/** Paste product image directly from clipboard (Ctrl+V) while modal is open */
function handleInventoryModalPaste(e) {
  if (!invModalOpen || !invRootElement || !e?.clipboardData?.items) return;
  const items = Array.from(e.clipboardData.items);
  const imgItem = items.find(it => it.type && it.type.startsWith('image/'));
  if (!imgItem) return;
  const file = imgItem.getAsFile();
  if (file) {
    e.preventDefault();
    handleFile(file, invRootElement);
    showToast('Product photo pasted from clipboard', 'info');
  }
}

export function mountInventory(el) {
  if (window.__appStatus === 'LOADING') {
    el.innerHTML = `
      <div style="padding:28px; height:100%; display:flex; flex-direction:column; gap:24px;">
        <div style="height:48px; width:200px;"><div class="skeleton-box"></div></div>
        <div style="display:grid; grid-template-columns:repeat(4,1fr); gap:20px; height:100px;">
          <div><div class="skeleton-box"></div></div>
          <div><div class="skeleton-box"></div></div>
          <div><div class="skeleton-box"></div></div>
          <div><div class="skeleton-box"></div></div>
        </div>
        <div style="flex:1;"><div class="skeleton-box"></div></div>
      </div>
    `;
    const handler = () => { window.removeEventListener('rms:app-hydrated', handler); mountInventory(el); };
    window.addEventListener('rms:app-hydrated', handler);
    return;
  }
  if (window.__appStatus === 'ERROR') {
    el.innerHTML = `
      <div style="padding:24px; text-align:center; display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%;">
        <span class="material-symbols-outlined text-error" style="font-size:48px; margin-bottom:16px;">error</span>
        <h2 class="text-headline-md text-error">Failed to load Inventory</h2>
        <p class="text-body-md text-on-surface-variant mt-2 mb-4">${window.__appError || 'Unknown error'}</p>
        <button class="btn btn-primary" id="btn-retry-inventory">Retry</button>
      </div>
    `;
    return;
  }

  if (unsubscribe) unsubscribe();
  if (invWorkspaceHandler) {
    window.removeEventListener('rms:workspace-changed', invWorkspaceHandler);
    invWorkspaceHandler = null;
  }
  stopInventoryBarcodeListener();
  document.removeEventListener('keydown', handleInventoryBarcodeKeydown);
  document.removeEventListener('paste', handleInventoryModalPaste);
  
  // Get current workspace scope
  currentWorkspace = getWorkspaceId() || '';
  
  if (sessionStorage.getItem('inv_out_of_stock_filter') === 'true') {
    filterOutOfStockOnly = true;
    filterLowStockOnly = false;
    activeTab = 'ALL';
    saveActiveInvTab(activeTab);
    sessionStorage.removeItem('inv_out_of_stock_filter');
  } else {
    activeTab = normalizeInvTabForWorkspace(readActiveInvTab(), currentWorkspace);
  }

  unsubscribe = inventoryStore.subscribe(() => {
    renderTableBody(el);
    renderMetrics(el);
  });

  el.innerHTML = renderInventoryShell();
  bindEvents(el);
  
  // Attach retry button listener if present
  const retryBtn = el.querySelector('#btn-retry-inventory');
  if (retryBtn) {
    retryBtn.addEventListener('click', () => location.reload());
  }

  renderTableBody(el);
  renderMetrics(el);
  loadAIAvailabilityMap(el);
  
  // Listen for workspace changes to update tab visibility
  invWorkspaceHandler = () => {
    console.log('[Inventory] Workspace changed, refreshing inventory...');
    currentWorkspace = getWorkspaceId() || '';
    activeTab = normalizeInvTabForWorkspace(activeTab, currentWorkspace);
    saveActiveInvTab(activeTab);
    // Force sync with backend to get fresh data for the new workspace
    inventoryStore.syncWithBackend(true);
    // Re-render the shell to update tab visibility
    el.innerHTML = renderInventoryShell();
    bindEvents(el);
    renderTableBody(el);
    renderMetrics(el);
  };
  window.addEventListener('rms:workspace-changed', invWorkspaceHandler);
}

/* ── Product Group Helpers ─────────────────────────────────────────────── */

/**
 * Returns <option> HTML for the Product Group dropdown based on the
 * selected workspace value from the Workspace dropdown.
 *
 * Workspace values:
 *   'BAR_GRILL'  → Bar (cocktails/beer), Grill (grilled food), Drinks (soft drinks), Raw Ingredients
 *   'RESTAURANT' → Food (main courses), Drinks (soft drinks), Raw Ingredients
 *   'STANDARD'   → Standard (shared/exclusive — shown in both POS screens, fulfilled by Kitchen)
 *   ''           → All of the above
 */
function getProductGroupOptions(workspaceValue) {
  const groups = {
    // Bar & Grill workspace → Bar, Grill, Raw Ingredients (no Drinks)
    BAR_GRILL: [
      { value: 'BAR',             label: 'Bar (Cocktails / Beer)' },
      { value: 'GRILL',           label: 'Grill (Grilled Food)' },
      { value: 'RAW_INGREDIENTS', label: 'Raw Ingredients (Prep Only)' },
    ],
    // Restaurant workspace → Food, Drinks, Raw Ingredients
    RESTAURANT: [
      { value: 'FOOD',            label: 'Food (Main Course / Dessert)' },
      { value: 'DRINKS',          label: 'Drinks (Soft Drinks / Wine)' },
      { value: 'RAW_INGREDIENTS', label: 'Raw Ingredients (Prep Only)' },
    ],
    // Exclusive / Shared → Standard + Raw Ingredients only (both workspaces)
    STANDARD: [
      { value: 'STANDARD',        label: 'Standard (Shared — both POS screens)' },
      { value: 'RAW_INGREDIENTS', label: 'Raw Ingredients (Prep Only)' },
    ],
    // 'EXCLUSIVE' is the workspace dropdown's option value — alias to STANDARD rules
    EXCLUSIVE: [
      { value: 'STANDARD',        label: 'Standard (Shared — both POS screens)' },
      { value: 'RAW_INGREDIENTS', label: 'Raw Ingredients (Prep Only)' },
    ],
  };
  const opts = groups[workspaceValue] || [
    { value: 'FOOD',            label: 'Food (Restaurant)' },
    { value: 'BAR',             label: 'Bar (Bar & Grill)' },
    { value: 'GRILL',           label: 'Grill (Bar & Grill)' },
    { value: 'DRINKS',          label: 'Drinks' },
    { value: 'RAW_INGREDIENTS', label: 'Raw Ingredients (Prep Only)' },
    { value: 'STANDARD',        label: 'Standard (Shared / Exclusive)' },
  ];
  return opts.map(o => `<option value="${o.value}">${o.label}</option>`).join('');
}

/**
 * Optional culinary / beverage section selector for WhatsApp AI menu presentation.
 * When left empty (""), the backend & WhatsApp agent auto-classify by item name & group.
 */
function getMenuSegmentOptions() {
  return `
    <option value="">Auto-Detect (Optional)</option>
    <optgroup label="Restaurant / Food Sections">
      <option value="Swallow">Swallow</option>
      <option value="Soup & Stews">Soup & Stews</option>
      <option value="Rice & Pasta">Rice & Pasta</option>
      <option value="Protein">Protein</option>
      <option value="Sides & Extras">Sides & Extras</option>
      <option value="Grill & Platters">Grill & Platters</option>
      <option value="Special Dish">Special Dish</option>
    </optgroup>
    <optgroup label="Drinks & Bar Sections">
      <option value="Soft Drinks & Non-Alcoholic">Soft Drinks & Non-Alcoholic</option>
      <option value="Drinks">Drinks</option>
      <option value="Beer">Beer</option>
      <option value="Alcoholic Drinks">Alcoholic Drinks</option>
    </optgroup>
  `;
}

/* ── Render Shell ────────────────────────────────────────────────────────── */

function renderInventoryShell() {
  return `
  <div class="staff-scroll" style="width:100%; padding:20px 28px; display:flex; flex-direction:column; gap:24px; overflow-y:auto; flex: 1; min-height: 0;">
    
    <!-- Top Header -->
    <header style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px;">
      <div>
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined text-primary" style="font-size:32px;">inventory_2</span>
          <h1 class="text-headline-xl text-on-surface">Inventory Management</h1>
          ${(() => {
            const scopeWs = getWorkspaceId ? getWorkspaceId() : (currentWorkspace || '');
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
        <p class="text-body-sm text-on-surface-variant mt-1">Stock levels, recipes, and SKU catalog.</p>
      </div>
      
      <div style="display:flex; gap:12px; flex-wrap:wrap;">
        ${isSuperAdminUser() ? `
        <button id="btn-ai-menu-availability-modal" class="btn btn-secondary" style="font-weight:700; border:none; color:var(--wa-amber, #f59e0b);">
          <span class="material-symbols-outlined">restaurant_menu</span>
          <span>AI Daily Menu List</span>
        </button>
        ` : ''}
        <button id="btn-receive-stock" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">
          <span class="material-symbols-outlined">add_box</span>
          <span>+ Receive Stock / Add Item</span>
        </button>
      </div>
    </header>

    <!-- Top KPI Metric Cards -->
    <section class="grid-4" id="inv-metrics-container">
      <!-- Populated dynamically -->
    </section>

    <!-- Navigation Tabs & Search Controls -->
    <div class="card" style="background:var(--color-surface); padding:16px 20px; border-radius:16px; display:flex; flex-direction:column; gap:16px; width:100%; flex-shrink: 0;">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:16px;">
        
        <!-- Entity Tabs: rendered dynamically per workspace -->
        <div style="display:flex; gap:8px; background:var(--color-surface-container-low); padding:4px; border-radius:var(--radius-xl); border:1px solid var(--color-surface-container-high);">
          <!-- ALL is always shown -->
          <button class="inv-tab-btn ${activeTab === 'ALL' ? 'inv-tab-btn--active' : ''}" data-tab="ALL">All Items</button>

          ${(() => {
            const ws = currentWorkspace;
            const tabs = [];

            if (ws === '' || ws === 'BAR_GRILL') {
              tabs.push(`<button class="inv-tab-btn ${activeTab === 'BAR' ? 'inv-tab-btn--active' : ''}" data-tab="BAR"><span class="material-symbols-outlined" style="font-size:16px;">local_bar</span> Bar</button>`);
              tabs.push(`<button class="inv-tab-btn ${activeTab === 'GRILL' ? 'inv-tab-btn--active' : ''}" data-tab="GRILL"><span class="material-symbols-outlined" style="font-size:16px;">outdoor_grill</span> Grill</button>`);
            }

            if (ws === '' || ws === 'RESTAURANT') {
              tabs.push(`<button class="inv-tab-btn ${activeTab === 'FOOD' ? 'inv-tab-btn--active' : ''}" data-tab="FOOD"><span class="material-symbols-outlined" style="font-size:16px;">restaurant</span> Food</button>`);
            }

            // Drinks shown only for Restaurant and All (admin) — not Bar & Grill
            if (ws === '' || ws === 'RESTAURANT') {
              tabs.push(`<button class="inv-tab-btn ${activeTab === 'DRINKS' ? 'inv-tab-btn--active' : ''}" data-tab="DRINKS"><span class="material-symbols-outlined" style="font-size:16px;">local_cafe</span> Drinks</button>`);
            }

            // Standard / Exclusive always shown
            tabs.push(`<button class="inv-tab-btn ${activeTab === 'STANDARD' ? 'inv-tab-btn--active' : ''}" data-tab="STANDARD"><span class="material-symbols-outlined" style="font-size:16px;">lock</span> Exclusive</button>`);

            // Raw Ingredients always shown
            tabs.push(`<button class="inv-tab-btn ${activeTab === 'RAW_INGREDIENTS' ? 'inv-tab-btn--active' : ''}" data-tab="RAW_INGREDIENTS"><span class="material-symbols-outlined" style="font-size:16px;">egg_alt</span> Raw Ingredients</button>`);

            if (isSuperAdminUser()) {
              tabs.push(`<button class="inv-tab-btn ${activeTab === 'AI_MENU' ? 'inv-tab-btn--active' : ''}" data-tab="AI_MENU"><span class="material-symbols-outlined" style="font-size:16px;">smart_toy</span> AI Daily Menu</button>`);
            }

            return tabs.join('');
          })()}
        </div>

        <!-- Search & Filter Bar -->
        <div style="display:flex; align-items:center; gap:12px; flex:1; max-width:480px; justify-content:flex-end;">
          <div style="position:relative; width:100%;">
            <span class="material-symbols-outlined" style="position:absolute; left:12px; top:50%; transform:translateY(-50%); color:var(--color-on-surface-variant); font-size:18px;">search</span>
            <input type="text" id="inv-search-input" class="input" placeholder="Search by name, SKU, or barcode..." style="padding-left:38px; border-radius:99px; height:40px;" value="${searchQuery}">
          </div>
          
          <div style="display:flex; gap:8px;">
            <button id="btn-toggle-outstock" class="btn ${filterOutOfStockOnly ? 'btn-primary' : 'btn-secondary'}" style="white-space:nowrap; height:40px; border-radius:99px; font-size:13px; ${filterOutOfStockOnly ? 'background:#DC2626; color:white;' : ''}" title="Show only out of stock items">
              <span class="material-symbols-outlined" style="font-size:16px;">block</span> Out of Stock
            </button>
            <button id="btn-toggle-lowstock" class="btn ${filterLowStockOnly ? 'btn-primary' : 'btn-secondary'}" style="white-space:nowrap; height:40px; border-radius:99px; font-size:13px;" title="Show only low stock items">
              <span class="material-symbols-outlined" style="font-size:16px;">warning</span> Low Stock
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Data Table Card -->
    <div class="card" style="background:var(--color-surface); padding:0; border-radius:16px; overflow:hidden; box-shadow:var(--shadow-card); width:100%; display:flex; flex-direction:column; border:1px solid var(--color-surface-container-high); flex: 1; min-height: 0;">
      <div class="staff-scroll" style="overflow-x:auto; overflow-y:auto; width:100%; flex: 1; min-height: 0;">
        <table class="responsive-card-table" style="width:100%; border-collapse:collapse; text-align:left; font-size:var(--text-body-sm-size);">
          <thead style="position:sticky; top:0; z-index:10;">
            <tr style="background:var(--color-surface-container-high); color:var(--color-on-surface); font-family:var(--font-mono); text-transform:uppercase; font-size:11px; font-weight:800; letter-spacing:0.06em; border-bottom:2px solid var(--color-surface-container-highest);">
              <th style="padding:14px 20px; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800;">Product</th>
              <th style="padding:14px 12px; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800;">Category / SKU</th>
              <th style="padding:14px 12px; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800;">Cost Price</th>
              <th style="padding:14px 12px; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800;">Selling Price</th>
              <th style="padding:14px 12px; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800;">Stock Level</th>
              <th style="padding:14px 12px; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800;">Status</th>
              <th style="padding:14px 12px; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800;">Recipe Mapping</th>
              <th style="padding:14px 12px; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800;">Last Restocked/Updated</th>
              ${isSuperAdminUser() ? `<th style="padding:14px 12px; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800;">AI Menu</th>` : ''}
              <th style="padding:14px 20px; text-align:right; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800;">Actions</th>
            </tr>
          </thead>
          <tbody id="inv-table-body">
            <!-- Populated dynamically -->
          </tbody>
        </table>
      </div>
      ${isSuperAdminUser() ? `
      <div id="inv-ai-menu-toolbar" style="display:none; padding:12px 20px; border-top:none; background:var(--color-surface-container-low); align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px;">
        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
          <span style="font-size:12px; font-weight:800; color:var(--color-on-surface);">AI Served Menu Today:</span>
          <div id="inv-ai-ws-switcher" style="display:flex; gap:4px; background:var(--color-surface); padding:3px; border-radius:8px; border:none;">
            <button type="button" class="inv-ai-ws-btn" data-ws="RESTAURANT" style="padding:5px 12px; border:none; border-radius:6px; font-size:11.5px; font-weight:700; cursor:pointer;">🍽️ Restaurant</button>
            <button type="button" class="inv-ai-ws-btn" data-ws="BAR_GRILL" style="padding:5px 12px; border:none; border-radius:6px; font-size:11.5px; font-weight:700; cursor:pointer;">🍸 Bar &amp; Grill</button>
          </div>
          <span id="inv-ai-menu-summary" style="font-size:12px; font-weight:600; color:var(--color-on-surface-variant);"></span>
        </div>
        <div style="display:flex; gap:8px;">
          <button type="button" id="btn-inv-ai-enable-all" class="btn btn-secondary btn-sm" style="height:32px; font-size:11.5px; font-weight:700; border:none;">Enable All Shown</button>
          <button type="button" id="btn-inv-ai-disable-all" class="btn btn-ghost btn-sm" style="height:32px; font-size:11.5px; font-weight:700; border:none; color:var(--wa-red-text, #ef4444);">Turn All Off</button>
        </div>
      </div>
      ` : ''}
    </div>

  </div>

  <!-- Receive Stock / Add Item Modal -->
  <div id="inv-modal-overlay" class="modal-overlay" style="display:none;">
    <div class="modal-card inv-modal-card" style="max-width:780px; width:95%; max-height:92vh; overflow-y:auto;">
      <div class="inv-modal-header" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:14px;">
        <div style="display:flex; align-items:center; gap:10px; min-width:0;">
          <span class="material-symbols-outlined text-primary" style="font-size:26px;">add_box</span>
          <h2 class="text-headline-sm" id="inv-modal-title">Receive Stock / Add Item</h2>
        </div>
        <button type="button" class="btn-icon" id="btn-close-modal" title="Close (Esc)"><span class="material-symbols-outlined">close</span></button>
      </div>

      <div id="inv-sku-match-banner" class="inv-sku-match-banner" style="display:none;"></div>

      <form id="inv-item-form" style="display:flex; flex-direction:column; gap:16px;">
        <input type="hidden" id="form-item-id" value="">

        <!-- Identity, Categorization & Meta -->
        <div class="inv-form-fields-grid">
          <div class="inv-field inv-field-name">
            <label class="text-label-md text-on-surface-variant block mb-1">Item / Product Name *</label>
            <input type="text" id="form-item-name" class="input" required placeholder="e.g. Truffle Angus Burger" autocomplete="off" tabindex="1">
          </div>

          <div class="inv-field inv-field-sku">
            <label class="text-label-md text-on-surface-variant block mb-1">
              Barcode / SKU <span class="inv-fast-tag">Scanner</span>
            </label>
            <div style="position:relative;">
              <span class="material-symbols-outlined" style="position:absolute; left:10px; top:50%; transform:translateY(-50%); color:var(--color-on-surface-variant); font-size:18px; pointer-events:none;">barcode_scanner</span>
              <input type="text" id="form-item-sku" class="input" placeholder="Scan barcode or SKU..." autocomplete="off" style="padding-left:36px; padding-right:30px; font-family:var(--font-mono);" tabindex="2">
              <button type="button" id="btn-clear-sku" class="inv-input-clear" title="Clear barcode / SKU" style="display:none;">
                <span class="material-symbols-outlined" style="font-size:15px;">close</span>
              </button>
            </div>
          </div>

          <div class="inv-field inv-field-entity">
            <label class="text-label-md text-on-surface-variant block mb-1">Workspace *</label>
            <div id="inv-workspace-pills" class="inv-pill-group" role="radiogroup" aria-label="Workspace"></div>
            <select id="form-item-entity" class="input" style="display:none;" tabindex="-1" aria-hidden="true">
              ${(() => {
                if (currentWorkspace === 'BAR_GRILL') {
                  return `
                    <option value="BAR_GRILL">Bar & Grill</option>
                    <option value="EXCLUSIVE">Exclusive (both workspaces)</option>
                  `;
                } else if (currentWorkspace === 'RESTAURANT') {
                  return `
                    <option value="RESTAURANT">Restaurant</option>
                    <option value="EXCLUSIVE">Exclusive (both workspaces)</option>
                  `;
                } else {
                  return `
                    <option value="BAR_GRILL">Bar & Grill</option>
                    <option value="RESTAURANT">Restaurant</option>
                    <option value="EXCLUSIVE">Exclusive (both workspaces)</option>
                  `;
                }
              })()}
            </select>
          </div>

          <div class="inv-field inv-field-pg">
            <label class="text-label-md text-on-surface-variant block mb-1">Product Group</label>
            <div id="inv-pg-pills" class="inv-pill-group" role="radiogroup" aria-label="Product Group"></div>
            <select id="form-item-product-group" class="input" style="display:none;" tabindex="-1" aria-hidden="true">
              ${getProductGroupOptions(currentWorkspace)}
            </select>
          </div>

          <div class="inv-field inv-field-uom">
            <label class="text-label-md text-on-surface-variant block mb-1">Unit of Measure (UOM)</label>
            <div class="inv-uom-control">
              <div id="inv-uom-quick-bar" class="inv-uom-chips"></div>
              <select id="form-item-uom" class="input inv-uom-select" style="background:var(--color-surface-container-low);" tabindex="3">
                <option value="pcs">Pieces (pcs)</option>
                <option value="kg">Kilograms (kg)</option>
                <option value="g">Grams (g)</option>
                <option value="L">Liters (L)</option>
                <option value="ml">Milliliters (ml)</option>
                <option value="bottles">Bottles</option>
                <option value="portions">Portions</option>
                <option value="plate">Plate</option>
                <option value="bowl">Bowl</option>
                <option value="scoop">Scoop</option>
                <option value="bags">Bags</option>
                <option value="cartons">Cartons (ctn)</option>
                <option value="packs">Packs (pk)</option>
                <option value="crates">Crates</option>
                <option value="sacks">Sacks</option>
                <option value="cans">Cans / Tins</option>
                <option value="kegs">Kegs</option>
                <option value="slices">Slices</option>
                <option value="gallons">Gallons</option>
              </select>
            </div>
          </div>

          <div class="inv-field inv-field-segment">
            <label class="text-label-md text-on-surface-variant block mb-1">AI Menu Section</label>
            <select id="form-item-menu-segment" class="input" style="background:var(--color-surface-container-low);" tabindex="4">
              ${getMenuSegmentOptions()}
            </select>
            <span id="inv-segment-raw-hint" style="display:none; font-size:11px; color:var(--color-on-surface-variant); margin-top:4px;">Not shown on AI menu (raw ingredient)</span>
          </div>
        </div>

        <!-- Pricing & Stock -->
        <div class="inv-form-pricing-grid">
          <div class="inv-field inv-field-cost">
            <label class="text-label-md text-on-surface-variant block mb-1">Cost Price (${getActiveCurrencySymbol()}) *</label>
            <input type="number" step="0.01" min="0.01" id="form-cost-price" class="input" placeholder="0.00" required tabindex="5">
          </div>
          <div class="inv-field inv-field-selling">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; margin-bottom:4px;">
              <label class="text-label-md text-on-surface-variant" style="margin:0;">Selling Price (${getActiveCurrencySymbol()})</label>
              <span id="inv-margin-badge" class="inv-margin-badge"></span>
            </div>
            <input type="number" step="0.01" min="0" id="form-selling-price" class="input" placeholder="0.00" tabindex="6">
          </div>
          <div class="inv-field inv-field-qty">
            <label class="text-label-md text-on-surface-variant block mb-1">Stock Quantity *</label>
            <input type="number" step="any" min="0" id="form-quantity" class="input" placeholder="0" required tabindex="7">
            <div id="inv-qty-quick-row" class="inv-qty-quick-row">
              ${INV_QUICK_QTY_DELTAS.map(d => `<button type="button" class="inv-qty-chip" data-delta="${d}">+${d}</button>`).join('')}
              <button type="button" class="inv-qty-chip inv-qty-chip--reset" data-delta="reset" title="Reset quantity to 0">0</button>
            </div>
          </div>
          <div class="inv-field inv-field-threshold">
            <label class="text-label-md text-on-surface-variant block mb-1">Min Threshold</label>
            <input type="number" step="any" min="0" id="form-min-threshold" class="input" placeholder="5" value="5" tabindex="8">
          </div>
        </div>

        <!-- Image Upload & Recipe Mapping -->
        <div class="inv-media-recipe-grid">
          <div class="inv-field inv-field-photo">
            <label class="text-label-md text-on-surface-variant block mb-1">
              Product Picture <span style="opacity:0.75; font-weight:500;">(Optional &middot; Drop / Ctrl+V)</span>
            </label>
            <div id="dropzone" tabindex="-1" style="border:2px dashed rgba(255,184,0,0.3); border-radius:12px; background:var(--color-surface-container-lowest); cursor:pointer; transition:border-color 0.2s; position:relative;">
              <div id="dropzone-preview-container" style="display:none;">
                <img id="form-image-preview" src="" style="width:44px; height:44px; object-fit:cover; border-radius:8px; border:1px solid #FFB703;">
                <span style="font-size:12px; font-weight:600; color:var(--color-on-surface-variant);">Photo attached &middot; Click to replace</span>
              </div>
              <div id="dropzone-prompt">
                <span class="material-symbols-outlined text-primary" style="font-size:24px;">cloud_upload</span>
                <p class="text-body-sm text-on-surface">Drag &amp; drop product photo or <span class="text-primary font-bold">Browse</span></p>
              </div>
              <button type="button" id="btn-clear-image" class="inv-clear-img-btn" title="Remove photo" style="display:none;">
                <span class="material-symbols-outlined" style="font-size:15px;">close</span>
              </button>
              <input type="file" id="form-file-input" accept="image/*" style="display:none;">
              <input type="hidden" id="form-image-data" value="">
            </div>
          </div>

          <!-- Recipe / Ingredient Mapping Section -->
          <div class="inv-field inv-field-recipe">
            <label class="text-label-md text-on-surface-variant block mb-1">Ingredients / Recipe <span style="opacity:0.75; font-weight:500;">(Optional)</span></label>
            <div id="recipe-builder-section" style="background:var(--color-surface-container-low); border-radius:12px; border:1px solid var(--color-surface-container-high);">
              <div class="inv-recipe-head" style="display:flex; justify-content:space-between; align-items:center; gap:10px;">
                <div class="text-body-md font-bold text-on-surface flex align-center gap-1" style="white-space:nowrap;">
                  <span class="material-symbols-outlined text-primary" style="font-size:18px;">set_meal</span>
                  <span>Recipe Mapping</span>
                  <span id="inv-recipe-count-badge" class="inv-recipe-badge" style="display:none;"></span>
                </div>
                <button type="button" id="btn-add-ingredient-row" class="btn btn-secondary btn-sm" style="flex-shrink:0;">
                  <span class="material-symbols-outlined" style="font-size:16px;">add</span> Add Ingredient
                </button>
              </div>
              
              <div id="recipe-rows-container" style="display:flex; flex-direction:column; gap:8px;">
                <!-- Dynamic Recipe Rows -->
              </div>
            </div>
          </div>
        </div>

        <!-- Modal Actions -->
        <div class="inv-modal-footer" style="display:flex; justify-content:space-between; align-items:center; gap:12px; margin-top:6px; border-top:1px solid var(--color-surface-container-high); padding-top:14px;">
          <span class="inv-kbd-hints">Enter: Next &middot; Ctrl+&#8629;: Save</span>
          <div style="display:flex; justify-content:flex-end; align-items:center; gap:10px; margin-left:auto; flex-shrink:0;">
            <button type="button" id="btn-cancel-modal" class="btn btn-ghost" style="white-space:nowrap;">Cancel</button>
            <button type="button" id="btn-save-add-another" class="btn btn-secondary" style="font-weight:700; gap:6px; white-space:nowrap; flex-shrink:0;">
              <span class="material-symbols-outlined" style="font-size:17px;">playlist_add</span> Save &amp; + Another
            </button>
            <button type="submit" id="btn-save-item" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700; padding:0 22px; white-space:nowrap; flex-shrink:0;">
              Save Item &amp; Stock
            </button>
          </div>
        </div>
      </form>
    </div>
  </div>

  <!-- Quick Restock Modal -->
  <div id="restock-modal-overlay" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:400px; width:90%;">
      <h3 class="text-headline-sm mb-2" id="restock-modal-item-name">Quick Restock</h3>
      <p class="text-body-sm text-on-surface-variant mb-4">Add quantity to current stock.</p>
      
      <div style="display:flex; flex-direction:column; gap:16px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Add Quantity</label>
          <input type="number" id="restock-qty-input" class="input" min="1" value="10">
        </div>
        <div style="display:flex; gap:8px;">
          <button class="btn btn-secondary btn-sm quick-qty-btn" data-qty="5">+5</button>
          <button class="btn btn-secondary btn-sm quick-qty-btn" data-qty="10">+10</button>
          <button class="btn btn-secondary btn-sm quick-qty-btn" data-qty="25">+25</button>
          <button class="btn btn-secondary btn-sm quick-qty-btn" data-qty="50">+50</button>
        </div>
        <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
          <button id="btn-cancel-restock" class="btn btn-ghost">Cancel</button>
          <button id="btn-confirm-restock" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">Confirm Restock</button>
        </div>
      </div>
    </div>
  </div>
  `;
}

/* ── Render KPI Metrics ─────────────────────────────────────────────────── */

function renderMetrics(el) {
  const container = el.querySelector('#inv-metrics-container');
  if (!container) return;
  
  currentWorkspace = getWorkspaceId() || '';
  const m = inventoryStore.getMetrics(currentWorkspace);
  
  container.innerHTML = `
    <!-- Total Items -->
    <div class="stat-card" style="background:var(--color-surface); border:1px solid var(--color-surface-container-high); border-radius:16px; padding:18px 20px; box-shadow:var(--shadow-card);">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:10px;">
        <span class="stat-card__label" style="font-weight:800; font-size:11px; text-transform:uppercase; letter-spacing:0.05em; color:var(--color-on-surface-variant);">Total Tracked SKUs</span>
        <span class="material-symbols-outlined" style="background:rgba(100,116,139,0.12); color:var(--color-on-surface); border:1px solid rgba(100,116,139,0.25); padding:6px; border-radius:8px; font-size:18px;">inventory_2</span>
      </div>
      <div class="stat-card__value" style="font-weight:900; font-size:28px; color:var(--color-on-surface);">${m.totalItems}</div>
      <p class="text-label-md mt-1" style="font-weight:600; font-size:12px; color:var(--color-on-surface-variant);">Active catalog & ingredients</p>
    </div>

    <!-- Low Stock -->
    <div class="stat-card" style="background:var(--color-surface); border:1px solid var(--color-surface-container-high); border-radius:16px; padding:18px 20px; box-shadow:var(--shadow-card);">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:10px;">
        <span class="stat-card__label" style="font-weight:800; font-size:11px; text-transform:uppercase; letter-spacing:0.05em; color:#78350F;">Low Stock Alerts</span>
        <span class="material-symbols-outlined" style="color:#78350F; background:rgba(251,172,3,0.16); border:1px solid rgba(251,172,3,0.35); padding:6px; border-radius:8px; font-size:18px;">warning</span>
      </div>
      <div class="stat-card__value" style="font-weight:900; font-size:28px; color:#78350F;">${m.lowStockCount}</div>
      <p class="text-label-md mt-1" style="font-weight:600; font-size:12px; color:#78350F;">Items below threshold</p>
    </div>

    <!-- Out of Stock -->
    <div class="stat-card out-of-stock-trigger" style="background:var(--color-surface); border:1px solid ${m.outOfStockCount > 0 ? 'rgba(239,68,68,0.45)' : 'var(--color-surface-container-high)'}; border-radius:16px; padding:18px 20px; box-shadow:var(--shadow-card); cursor:pointer;" title="Click to view out of stock items">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:10px;">
        <span class="stat-card__label" style="font-weight:800; font-size:11px; text-transform:uppercase; letter-spacing:0.05em; color:#7F1D1D;">Out of Stock</span>
        <span class="material-symbols-outlined" style="color:#7F1D1D; background:rgba(239,68,68,0.14); border:1px solid rgba(239,68,68,0.35); padding:6px; border-radius:8px; font-size:18px;">block</span>
      </div>
      <div class="stat-card__value" style="font-weight:900; font-size:28px; color:#7F1D1D;">${m.outOfStockCount}</div>
      <p class="text-label-md mt-1" style="font-weight:600; font-size:12px; color:#7F1D1D;">Immediate restock required</p>
    </div>

    <!-- Inventory Valuation -->
    <div class="stat-card" style="background:var(--color-surface); border:1px solid var(--color-surface-container-high); border-radius:16px; padding:18px 20px; box-shadow:var(--shadow-card);">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:10px;">
        <span class="stat-card__label" style="font-weight:800; font-size:11px; text-transform:uppercase; letter-spacing:0.05em; color:#043A2B;">Total Stock Value</span>
        <span class="material-symbols-outlined" style="color:#043A2B; background:rgba(74,207,142,0.16); border:1px solid rgba(74,207,142,0.35); padding:6px; border-radius:8px; font-size:18px;">payments</span>
      </div>
      <div class="stat-card__value" style="font-weight:900; font-size:28px; color:#043A2B; font-family:var(--font-mono);">${formatCurrency(m.totalValuation)}</div>
      <p class="text-label-md mt-1" style="font-weight:600; font-size:12px; color:var(--color-on-surface-variant);">Based on cost prices</p>
    </div>
  `;
}

/* ── Render Table Rows ───────────────────────────────────────────────────── */

function renderTableBody(el) {
  const tbody = el.querySelector('#inv-table-body');
  if (!tbody) return;

  currentWorkspace = getWorkspaceId() || '';
  let items = inventoryStore.getScopedAll(currentWorkspace);

  // Tab Filtering — uses new product group constants
  const pg = i => (i.productGroup || i.product_group || '');
  const isRaw = i => i.isRawIngredient || pg(i) === 'RAW_INGREDIENTS';
  const isStandard = i => {
    const itemWs = (i.workspace_id || i.workspace || '').toUpperCase();
    if (itemWs === 'RESTAURANT' || itemWs === 'BAR_GRILL') return false;
    return pg(i) === 'STANDARD' || pg(i) === 'EXCLUSIVE' || i.entity === 'KITCHEN' || (i.sku && i.sku.toUpperCase().startsWith('EXCL-')) || (i.id && String(i.id).toLowerCase().startsWith('exclusive_'));
  };

  const aiToolbar = el.querySelector('#inv-ai-menu-toolbar');
  if (aiToolbar) {
    aiToolbar.style.display = (isSuperAdminUser() && activeTab === 'AI_MENU') ? 'flex' : 'none';
  }

  if (activeTab === 'AI_MENU' && isSuperAdminUser()) {
    const scopeWs = (currentWorkspace === 'RESTAURANT' || currentWorkspace === 'BAR_GRILL')
      ? currentWorkspace
      : aiMenuSubWorkspace;
    const swWrap = el.querySelector('#inv-ai-ws-switcher');
    if (swWrap) {
      swWrap.style.display = (currentWorkspace === 'RESTAURANT' || currentWorkspace === 'BAR_GRILL') ? 'none' : 'flex';
      swWrap.querySelectorAll('.inv-ai-ws-btn').forEach(btn => {
        const isSel = btn.dataset.ws === scopeWs;
        btn.style.background = isSel ? '#FFB703' : 'transparent';
        btn.style.color = isSel ? '#412d00' : 'var(--color-on-surface-variant)';
      });
    }
    const upper = v => String(v || '').toUpperCase();
    if (scopeWs === 'BAR_GRILL') {
      items = items.filter(i => {
        if (isRaw(i)) return false;
        const g = upper(pg(i));
        const e = upper(i.entity || i.entity_id);
        const w = upper(i.workspace_id || i.workspace);
        return g === 'BAR' || g === 'GRILL' || e === 'BAR' || e === 'GRILL' || e === 'BAR_GRILL' || w === 'BAR_GRILL' || isStandard(i);
      });
    } else {
      items = items.filter(i => {
        if (isRaw(i)) return false;
        const g = upper(pg(i));
        const e = upper(i.entity || i.entity_id);
        const w = upper(i.workspace_id || i.workspace);
        return g === 'FOOD' || g === 'DRINKS' || e === 'RESTAURANT' || w === 'RESTAURANT' || isStandard(i);
      });
    }
    const summaryEl = el.querySelector('#inv-ai-menu-summary');
    if (summaryEl) {
      const enabledCount = items.filter(i => aiAvailMap[i.item_id || i.id] !== false).length;
      summaryEl.textContent = `${enabledCount} / ${items.length} enabled for AI`;
    }
  } else if (activeTab === 'RAW_INGREDIENTS') {
    items = items.filter(i => isRaw(i));
  } else if (activeTab === 'STANDARD') {
    items = items.filter(i => isStandard(i) && !isRaw(i));
  } else if (activeTab === 'BAR') {
    items = items.filter(i => pg(i) === 'BAR' && !isRaw(i) && !isStandard(i));
  } else if (activeTab === 'GRILL') {
    items = items.filter(i => pg(i) === 'GRILL' && !isRaw(i) && !isStandard(i));
  } else if (activeTab === 'FOOD') {
    items = items.filter(i => pg(i) === 'FOOD' && !isRaw(i) && !isStandard(i));
  } else if (activeTab === 'DRINKS') {
    items = items.filter(i => pg(i) === 'DRINKS' && !isRaw(i) && !isStandard(i));
  }
  // activeTab === 'ALL' → no filter

  // Low / Out of Stock Filter Toggle
  if (filterOutOfStockOnly) {
    items = items.filter(i => i.quantity <= 0);
  } else if (filterLowStockOnly) {
    items = items.filter(i => i.quantity <= (i.minThreshold || 5));
  }

  // Search Filter
  if (searchQuery.trim()) {
    const q = searchQuery.trim().toLowerCase();
    items = items.filter(i => 
      i.name.toLowerCase().includes(q) || 
      (i.sku && i.sku.toLowerCase().includes(q))
    );
  }

  if (items.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="${isSuperAdminUser() ? 10 : 9}" style="padding:48px; text-align:center; color:var(--color-on-surface-variant);">
          <span class="material-symbols-outlined" style="font-size:48px; opacity:0.35;">inventory</span>
          <p class="text-body-md mt-2" style="font-weight:600;">No inventory items match the current filters.</p>
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = items.map(item => {
    const isOutOfStock = item.quantity <= 0;
    const isLowStock = item.quantity > 0 && item.quantity <= (item.minThreshold || 5);
    const displayQty = Math.max(0, Number(item.quantity) || 0);
    
    let statusChip = `
      <span class="chip" style="background:rgba(74,207,142,0.16); color:#043A2B; border:1px solid rgba(74,207,142,0.35); font-weight:800; font-size:11px; padding:3px 10px; border-radius:6px; display:inline-flex; align-items:center; gap:5px; text-transform:uppercase; letter-spacing:0.03em;">
        In Stock
      </span>
    `;
    if (isOutOfStock) {
      statusChip = `
        <span class="chip" style="background:rgba(239,68,68,0.14); color:#7F1D1D; border:1px solid rgba(239,68,68,0.35); font-weight:800; font-size:11px; padding:3px 10px; border-radius:6px; display:inline-flex; align-items:center; gap:5px; text-transform:uppercase; letter-spacing:0.03em;">
          Out of Stock
        </span>
      `;
    } else if (isLowStock) {
      statusChip = `
        <span class="chip" style="background:rgba(251,172,3,0.16); color:#78350F; border:1px solid rgba(251,172,3,0.35); font-weight:800; font-size:11px; padding:3px 10px; border-radius:6px; display:inline-flex; align-items:center; gap:5px; text-transform:uppercase; letter-spacing:0.03em;">
          Low Stock (≤ ${item.minThreshold || 5})
        </span>
      `;
    }

    const marginPct = item.sellingPrice > 0 
      ? Math.round(((item.sellingPrice - item.costPrice) / item.sellingPrice) * 100)
      : null;

    const recipeCount = Array.isArray(item.recipe) ? item.recipe.length : 0;

    return `
      <tr class="inv-table-row" data-item-id="${item.item_id || item.id}" style="border-bottom:1px solid var(--color-surface-container-high); transition:background 0.15s;">
        
        <!-- Product Thumbnail & Name -->
        <td data-label="Product" style="padding:14px 20px;">
          <div style="display:flex; align-items:center; gap:12px;">
            <img src="${resolveItemImage(item.image, item.name)}" ${imgErrorHandler(item.name)} style="width:44px; height:44px; border-radius:8px; object-fit:cover; border:1px solid var(--color-surface-container-highest);">
            <div>
              <div style="font-weight:800; color:var(--color-on-surface); font-size:14px;">${item.name}</div>
              ${item.isRawIngredient ? `<span class="chip" style="background:rgba(74,207,142,0.15); color:#043A2B; font-weight:700; font-size:10px; padding:1px 6px; border-radius:4px; margin-top:3px; display:inline-block;">Raw Prep Ingredient</span>` : ''}
            </div>
          </div>
        </td>

        <td data-label="Category / SKU" style="padding:14px 12px;">
          <div style="display:flex; flex-direction:column; gap:4px;">
            ${(() => {
              const g = isStandard(item) ? 'STANDARD' : (item.productGroup || item.product_group || '');
              const chipStyles = {
                BAR:             { cls: 'chip--bar',        label: 'Bar' },
                GRILL:           { cls: 'chip--bar',        label: 'Grill' },
                DRINKS:          { cls: 'chip--restaurant', label: 'Drinks' },
                FOOD:            { cls: 'chip--restaurant', label: 'Food' },
                STANDARD:        { cls: 'chip--exclusive',  label: 'Exclusive' },
                RAW_INGREDIENTS: { cls: 'chip--raw',        label: 'Raw Ingredient' },
              };
              const s = chipStyles[g] || { cls: '', label: g || item.entity || '—' };
              return `<span class="chip ${s.cls}" style="align-self:flex-start; font-size:10px; font-weight:800; text-transform:uppercase;">${s.label}</span>`;
            })()}
            ${(item.menuSegment || item.menu_segment) ? `<span style="font-size:11px; color:var(--color-primary); font-weight:700;">AI: ${item.menuSegment || item.menu_segment}</span>` : ''}
            <span style="font-family:var(--font-mono); font-size:12px; color:var(--color-on-surface-variant); font-weight:600;">${item.sku || '—'}</span>
          </div>
        </td>

        <!-- Cost Price -->
        <td data-label="Cost Price" style="padding:14px 12px; font-family:var(--font-mono); color:var(--color-on-surface-variant); font-weight:700; font-size:13px;">
          ${formatCurrency(item.costPrice || 0)}
        </td>

        <!-- Selling Price & Margin -->
        <td data-label="Selling Price" style="padding:14px 12px;">
          ${item.isRawIngredient ? '<span class="text-label-md text-on-surface-variant" style="font-weight:600;">—</span>' : `
            <div style="font-family:var(--font-mono); font-weight:800; color:var(--color-on-surface); font-size:14px;">${formatCurrency(item.sellingPrice || 0)}</div>
            ${marginPct !== null ? `<span class="chip" style="background:rgba(74,207,142,0.14); color:#043A2B; font-weight:800; font-size:10px; padding:1px 6px; border-radius:4px; margin-top:2px; display:inline-block;">${marginPct}% margin</span>` : ''}
          `}
        </td>

        <!-- Stock Level & UOM -->
        <td data-label="Stock" style="padding:14px 12px;">
          <div style="font-family:var(--font-mono); font-weight:900; font-size:15px; color:${isOutOfStock ? '#7F1D1D' : isLowStock ? '#78350F' : 'var(--color-on-surface)'};">
            ${displayQty} <span style="font-size:12px; font-weight:600; color:var(--color-on-surface-variant);">${item.uom || 'pcs'}</span>
          </div>
        </td>

        <!-- Status Chip -->
        <td data-label="Status" style="padding:14px 12px;">
          ${statusChip}
        </td>

        <!-- Recipe Mapping Indicator -->
        <td data-label="Recipe" style="padding:14px 12px;">
          ${recipeCount > 0 ? `
            <span class="chip" style="background:rgba(251,172,3,0.16); color:#78350F; border:1px solid rgba(251,172,3,0.35); font-weight:800; font-size:11px; padding:3px 8px; border-radius:6px; display:inline-flex; align-items:center; gap:4px;">
              <span class="material-symbols-outlined" style="font-size:13px;">restaurant_menu</span> ${recipeCount} Ingred.
            </span>
          ` : '<span class="text-label-md text-on-surface-variant" style="font-weight:600;">—</span>'}
        </td>

        <!-- Last Restocked -->
        <td data-label="Last Restocked/Updated" style="padding:14px 12px;">
          ${item.lastRestocked ? `
            <div style="font-size:12px; font-weight:600; color:var(--color-on-surface); white-space:nowrap;">
              ${new Date(item.lastRestocked).toLocaleDateString(undefined, {month:'short', day:'numeric', year:'numeric'})}
              <span style="color:var(--color-on-surface-variant); font-size:11px; margin-left:4px;">${new Date(item.lastRestocked).toLocaleTimeString(undefined, {hour:'2-digit', minute:'2-digit'})}</span>
            </div>
          ` : '<span class="text-label-md text-on-surface-variant" style="font-weight:600;">—</span>'}
        </td>

        ${isSuperAdminUser() ? (() => {
          const itemId = item.item_id || item.id;
          const aiOn = aiAvailMap[itemId] !== false;
          if (item.isRawIngredient) {
            return `<td data-label="AI Menu" style="padding:14px 12px;"><span class="text-label-md text-on-surface-variant">—</span></td>`;
          }
          return `
            <td data-label="AI Menu" style="padding:14px 12px;">
              <label style="display:inline-flex; align-items:center; gap:8px; cursor:pointer; padding:4px 10px; border-radius:999px; background:${aiOn ? 'rgba(16,185,129,0.12)' : 'rgba(239,68,68,0.10)'}; border:none;" title="Toggle whether the AI assistant serves this item today">
                <input type="checkbox" class="inv-ai-avail-toggle" data-id="${itemId}" data-name="${item.name}" ${aiOn ? 'checked' : ''} style="width:16px; height:16px; accent-color:var(--wa-accent, #00a884); cursor:pointer;" />
                <span style="font-size:11px; font-weight:800; color:${aiOn ? 'var(--wa-green-text, #15803d)' : 'var(--wa-red-text, #b91c1c)'};">${aiOn ? 'On' : 'Off'}</span>
              </label>
            </td>
          `;
        })() : ''}

        <!-- Actions -->
        <td data-label="Actions" style="padding:14px 20px; text-align:right;">
          <div style="display:inline-flex; gap:6px;">
            <button class="btn btn-sm btn-quick-restock" data-id="${item.id}" data-name="${item.name}" title="Restock quantity" style="height:32px; padding:0 10px; background:rgba(251,172,3,0.16); border:1px solid rgba(251,172,3,0.35); color:#78350F; font-weight:800; font-size:11px; border-radius:8px; display:inline-flex; align-items:center; gap:4px; cursor:pointer;">
              <span class="material-symbols-outlined" style="font-size:15px; color:#B45309;">add</span> Restock
            </button>
            <button class="btn-icon btn-edit-item" data-id="${item.id}" title="Edit Item" style="width:32px; height:32px; border-radius:8px; color:var(--color-on-surface-variant); cursor:pointer;">
              <span class="material-symbols-outlined" style="font-size:16px;">edit</span>
            </button>
            <button class="btn-icon btn-delete-item" data-id="${item.id}" title="Delete Item" style="width:32px; height:32px; border-radius:8px; color:#DC2626; cursor:pointer;">
              <span class="material-symbols-outlined" style="font-size:16px;">delete</span>
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

/* ── Event Bindings ──────────────────────────────────────────────────────── */

function bindEvents(el) {
  // Tab Switcher
  el.querySelectorAll('.inv-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.tab;
      saveActiveInvTab(activeTab);
      el.querySelectorAll('.inv-tab-btn').forEach(b => b.classList.remove('inv-tab-btn--active'));
      btn.classList.add('inv-tab-btn--active');
      renderTableBody(el);
    });
  });

  // Search input
  const searchInput = el.querySelector('#inv-search-input');
  searchInput.addEventListener('input', (e) => {
    searchQuery = e.target.value;
    renderTableBody(el);
  });

  // Low Stock Toggle
  const lowStockBtn = el.querySelector('#btn-toggle-lowstock');
  lowStockBtn.addEventListener('click', () => {
    filterLowStockOnly = !filterLowStockOnly;
    if (filterLowStockOnly) filterOutOfStockOnly = false;
    
    lowStockBtn.classList.toggle('btn-primary', filterLowStockOnly);
    lowStockBtn.classList.toggle('btn-secondary', !filterLowStockOnly);
    
    const outStockBtn = el.querySelector('#btn-toggle-outstock');
    if (outStockBtn) {
      outStockBtn.classList.remove('btn-primary');
      outStockBtn.classList.add('btn-secondary');
      outStockBtn.style.background = '';
      outStockBtn.style.color = '';
    }
    renderTableBody(el);
  });

  // Out of Stock Toggle
  const outStockBtn = el.querySelector('#btn-toggle-outstock');
  if (outStockBtn) {
    outStockBtn.addEventListener('click', () => {
      filterOutOfStockOnly = !filterOutOfStockOnly;
      if (filterOutOfStockOnly) filterLowStockOnly = false;
      
      outStockBtn.classList.toggle('btn-primary', filterOutOfStockOnly);
      outStockBtn.classList.toggle('btn-secondary', !filterOutOfStockOnly);
      if (filterOutOfStockOnly) {
        outStockBtn.style.background = '#DC2626';
        outStockBtn.style.color = 'white';
      } else {
        outStockBtn.style.background = '';
        outStockBtn.style.color = '';
      }
      
      lowStockBtn.classList.remove('btn-primary');
      lowStockBtn.classList.add('btn-secondary');
      renderTableBody(el);
    });
  }

  const outStockTriggers = el.querySelectorAll('.out-of-stock-trigger');
  outStockTriggers.forEach(t => {
    t.addEventListener('click', () => {
      if (!filterOutOfStockOnly && outStockBtn) {
        outStockBtn.click();
      }
    });
  });

  // Modal Open (Add new)
  el.querySelector('#btn-receive-stock').addEventListener('click', () => {
    currentEditItem = null;
    openItemModal(el, null);
  });

  // SuperAdmin AI Daily Menu Modal & Toolbar Controls
  el.querySelector('#btn-ai-menu-availability-modal')?.addEventListener('click', () => {
    const ws = getWorkspaceId() || currentWorkspace || 'RESTAURANT';
    openAIMenuAvailabilityModal(ws === 'BAR_GRILL' ? 'BAR_GRILL' : 'RESTAURANT');
  });

  el.querySelectorAll('.inv-ai-ws-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      aiMenuSubWorkspace = btn.dataset.ws === 'BAR_GRILL' ? 'BAR_GRILL' : 'RESTAURANT';
      renderTableBody(el);
    });
  });

  const handleBulkAIToggle = async (available) => {
    const visibleToggles = Array.from(el.querySelectorAll('.inv-ai-avail-toggle'));
    const ids = visibleToggles.map(cb => cb.dataset.id).filter(Boolean);
    if (ids.length === 0) return;
    ids.forEach(id => { aiAvailMap[id] = available; });
    renderTableBody(el);
    try {
      await bulkSetAIMenuAvailability({ item_ids: ids, available });
      showToast(`${ids.length} AI menu items turned ${available ? 'on' : 'off'}`, 'success');
    } catch (err) {
      showToast(err.message || 'Bulk AI menu update failed', 'error');
      await loadAIAvailabilityMap(el);
    }
  };
  el.querySelector('#btn-inv-ai-enable-all')?.addEventListener('click', () => handleBulkAIToggle(true));
  el.querySelector('#btn-inv-ai-disable-all')?.addEventListener('click', () => handleBulkAIToggle(false));

  // Modal Close
  el.querySelector('#btn-close-modal').addEventListener('click', () => closeModal(el));
  el.querySelector('#btn-cancel-modal').addEventListener('click', () => closeModal(el));

  // Global barcode scanner + paste listeners (active while modal is open)
  document.addEventListener('keydown', handleInventoryBarcodeKeydown);
  document.addEventListener('paste', handleInventoryModalPaste);

  // Dropzone Image Upload Handling
  const dropzone = el.querySelector('#dropzone');
  const fileInput = el.querySelector('#form-file-input');
  
  dropzone.addEventListener('click', () => fileInput.click());
  
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.style.borderColor = '#FFB703';
  });
  dropzone.addEventListener('dragleave', () => {
    dropzone.style.borderColor = 'rgba(255,184,0,0.3)';
  });
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.style.borderColor = 'rgba(255,184,0,0.3)';
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleFile(e.dataTransfer.files[0], el);
    }
  });

  fileInput.addEventListener('change', (e) => {
    if (e.target.files && e.target.files[0]) {
      handleFile(e.target.files[0], el);
    }
  });

  el.querySelector('#btn-clear-image')?.addEventListener('click', (e) => {
    e.stopPropagation();
    clearModalImage(el);
  });

  // Quick Entry Controls (pills, quick UOM, quick stock steppers, SKU clear, live margin, Enter-next)
  el.querySelector('#btn-clear-sku')?.addEventListener('click', () => {
    const skuInput = el.querySelector('#form-item-sku');
    if (skuInput) {
      skuInput.value = '';
      skuInput.focus();
      syncFastModalDerivedUI(el);
    }
  });

  el.querySelector('#form-item-sku')?.addEventListener('input', () => syncFastModalDerivedUI(el));
  el.querySelector('#form-cost-price')?.addEventListener('input', () => syncFastModalDerivedUI(el));
  el.querySelector('#form-selling-price')?.addEventListener('input', () => syncFastModalDerivedUI(el));
  el.querySelector('#form-item-uom')?.addEventListener('change', () => renderUOMQuickBar(el));
  el.querySelector('#form-item-product-group')?.addEventListener('change', () => {
    renderProductGroupPills(el);
    syncFastModalDerivedUI(el);
  });

  el.querySelector('#inv-qty-quick-row')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.inv-qty-chip');
    if (!btn) return;
    const qtyInput = el.querySelector('#form-quantity');
    if (!qtyInput) return;
    const delta = btn.dataset.delta;
    if (delta === 'reset') {
      qtyInput.value = '0';
    } else {
      const current = parseFloat(qtyInput.value) || 0;
      const add = parseFloat(delta) || 0;
      const next = Math.round((current + add) * 1000) / 1000;
      qtyInput.value = String(next);
    }
    qtyInput.focus();
  });

  el.querySelector('#inv-sku-match-banner')?.addEventListener('click', (e) => {
    const btn = e.target.closest('#btn-load-sku-match');
    if (!btn) return;
    const matched = inventoryStore.getById(btn.dataset.matchId);
    if (matched) openItemModal(el, matched);
  });

  // Smooth Enter progression (respects barcode scanner e.defaultPrevented)
  const modalForm = el.querySelector('#inv-item-form');
  modalForm.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.defaultPrevented || e.ctrlKey || e.metaKey) return;
    const target = e.target;
    if (!target || target.tagName !== 'INPUT') return;
    const id = target.id;
    const isRaw = el.querySelector('#form-item-product-group')?.value === 'RAW_INGREDIENTS';
    const nextMap = {
      'form-item-name': '#form-cost-price',
      'form-item-sku': '#form-cost-price',
      'form-cost-price': isRaw ? '#form-quantity' : '#form-selling-price',
      'form-selling-price': '#form-quantity',
    };
    if (nextMap[id]) {
      e.preventDefault();
      const nextEl = el.querySelector(nextMap[id]);
      if (nextEl) {
        nextEl.focus();
        if (typeof nextEl.select === 'function') nextEl.select();
      }
    }
  });

  // Recipe Builder Add Row
  el.querySelector('#btn-add-ingredient-row').addEventListener('click', () => {
    addRecipeRow(el);
  });

  // Form Submit (Save Item / Save & + Another)
  modalForm.addEventListener('submit', (e) => {
    e.preventDefault();
    saveItemForm(el, { addAnother: false });
  });
  el.querySelector('#btn-save-add-another')?.addEventListener('click', () => {
    if (modalForm.reportValidity()) {
      saveItemForm(el, { addAnother: true });
    }
  });
  // Table row hover effects using event delegation
  const tbody = el.querySelector('#inv-table-body');
  if (tbody) {
    tbody.addEventListener('mouseover', (e) => {
      const row = e.target.closest('.inv-table-row');
      if (row) row.style.background = 'var(--color-surface-container-low)';
    });
    tbody.addEventListener('mouseout', (e) => {
      const row = e.target.closest('.inv-table-row');
      if (row) row.style.background = 'transparent';
    });
  }

  // Table Action Event Delegation
  if (tbody) {
    tbody.addEventListener('change', async (e) => {
      const toggle = e.target.closest('.inv-ai-avail-toggle');
      if (!toggle) return;
      const itemId = toggle.dataset.id;
      const itemName = toggle.dataset.name || 'Item';
      const nextVal = !!toggle.checked;
      const prevVal = aiAvailMap[itemId] !== false;
      aiAvailMap[itemId] = nextVal;
      renderTableBody(el);
      try {
        await setAIMenuItemAvailability(itemId, nextVal);
        showToast(`${itemName} ${nextVal ? 'enabled on' : 'hidden from'} today's AI menu`, 'success');
      } catch (err) {
        aiAvailMap[itemId] = prevVal;
        renderTableBody(el);
        showToast(err.message || 'Failed to update AI menu status', 'error');
      }
    });

    tbody.addEventListener('click', async (e) => {
      // Quick Restock
      const restockBtn = e.target.closest('.btn-quick-restock');
      if (restockBtn) {
        openRestockModal(el, restockBtn.dataset.id, restockBtn.dataset.name);
        return;
      }

      // Edit Item
      const editBtn = e.target.closest('.btn-edit-item');
      if (editBtn) {
        const item = inventoryStore.getById(editBtn.dataset.id);
        if (item) openItemModal(el, item);
        return;
      }

    // Delete Item
    const deleteBtn = e.target.closest('.btn-delete-item');
    if (deleteBtn) {
      e.preventDefault();
      const ok = await showConfirm('Delete this inventory item?', deleteBtn, { danger: true, okLabel: 'Delete' });
      if (ok) {
        try {
          await inventoryStore.deleteItem(deleteBtn.dataset.id);
          showToast('Item removed from inventory', 'info');
        } catch (err) {
          showToast(`Delete failed: ${err.message || 'Server error'}`, 'error');
        }
      }
      return;
    }
  });
  }

  // Quick Restock Modal Handlers
  const restockModal = el.querySelector('#restock-modal-overlay');
  let targetRestockId = null;

  el.querySelectorAll('.quick-qty-btn').forEach(b => {
    b.addEventListener('click', () => {
      el.querySelector('#restock-qty-input').value = b.dataset.qty;
    });
  });

  el.querySelector('#btn-cancel-restock').addEventListener('click', () => {
    restockModal.style.display = 'none';
  });

  el.querySelector('#btn-confirm-restock').addEventListener('click', async () => {
    const qty = Number(el.querySelector('#restock-qty-input').value) || 0;
    if (qty > 0 && targetRestockId) {
      const confirmBtn = el.querySelector('#btn-confirm-restock');
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Saving...';
      try {
        await inventoryStore.restock(targetRestockId, qty);
        showToast(`Restocked +${qty} units successfully`, 'success');
        restockModal.style.display = 'none';
      } catch (err) {
        console.error('Restock failed:', err);
        showToast(`Restock failed: ${err.message || 'Server error'}`, 'error');
      } finally {
        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Confirm Restock';
      }
    }
  });

  function openRestockModal(rootEl, id, name) {
    targetRestockId = id;
    rootEl.querySelector('#restock-modal-item-name').textContent = `Restock: ${name}`;
    rootEl.querySelector('#restock-qty-input').value = '10';
    restockModal.style.display = 'flex';
  }
}

/* ── Modal Helpers ──────────────────────────────────────────────────────── */

function shortWorkspacePillLabel(val, fallback) {
  if (val === 'BAR_GRILL') return 'Bar & Grill';
  if (val === 'RESTAURANT') return 'Restaurant';
  if (val === 'EXCLUSIVE' || val === 'STANDARD') return 'Exclusive';
  return fallback || val;
}

function shortGroupPillLabel(val, fullLabel) {
  if (val === 'RAW_INGREDIENTS') return 'Raw Prep';
  if (val === 'STANDARD') return 'Shared';
  const clean = String(fullLabel || val || '').split('(')[0].trim();
  return clean || val;
}

function renderWorkspacePills(el) {
  const wrap = el.querySelector('#inv-workspace-pills');
  const select = el.querySelector('#form-item-entity');
  if (!wrap || !select) return;
  wrap.innerHTML = Array.from(select.options).map(opt => {
    const active = opt.value === select.value;
    return `<button type="button" class="inv-pill-btn${active ? ' inv-pill-btn--active' : ''}" data-value="${escapeHtml(opt.value)}">${escapeHtml(shortWorkspacePillLabel(opt.value, opt.textContent))}</button>`;
  }).join('');
  wrap.onclick = (e) => {
    const btn = e.target.closest('.inv-pill-btn');
    if (!btn) return;
    select.value = btn.dataset.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    renderWorkspacePills(el);
  };
}

function renderProductGroupPills(el) {
  const wrap = el.querySelector('#inv-pg-pills');
  const select = el.querySelector('#form-item-product-group');
  if (!wrap || !select) return;
  wrap.innerHTML = Array.from(select.options).map(opt => {
    const active = opt.value === select.value;
    return `<button type="button" class="inv-pill-btn${active ? ' inv-pill-btn--active' : ''}" data-value="${escapeHtml(opt.value)}">${escapeHtml(shortGroupPillLabel(opt.value, opt.textContent))}</button>`;
  }).join('');
  wrap.onclick = (e) => {
    const btn = e.target.closest('.inv-pill-btn');
    if (!btn) return;
    select.value = btn.dataset.value;
    renderProductGroupPills(el);
    syncFastModalDerivedUI(el);
  };
}

function renderUOMQuickBar(el) {
  const bar = el.querySelector('#inv-uom-quick-bar');
  const select = el.querySelector('#form-item-uom');
  if (!bar || !select) return;
  const current = select.value || 'pcs';
  const inQuickList = FAST_UOM_CHIPS.some(u => u.value === current);
  const chips = [...FAST_UOM_CHIPS];
  if (!inQuickList && current) {
    chips.push({ value: current, label: current });
  }
  bar.innerHTML = chips.map(u => {
    const active = u.value === current;
    return `<button type="button" class="inv-uom-chip${active ? ' inv-uom-chip--active' : ''}" data-uom="${escapeHtml(u.value)}">${escapeHtml(u.label)}</button>`;
  }).join('');
  bar.onclick = (e) => {
    const btn = e.target.closest('.inv-uom-chip');
    if (!btn) return;
    select.value = btn.dataset.uom;
    renderUOMQuickBar(el);
  };
}

function syncFastModalDerivedUI(el) {
  const pg = el.querySelector('#form-item-product-group')?.value || '';
  const isRaw = pg === 'RAW_INGREDIENTS';
  const cost = parseFloat(el.querySelector('#form-cost-price')?.value) || 0;
  const sell = parseFloat(el.querySelector('#form-selling-price')?.value) || 0;
  const sku = (el.querySelector('#form-item-sku')?.value || '').trim();
  const itemId = el.querySelector('#form-item-id')?.value || '';
  const sym = getActiveCurrencySymbol();

  // Clear SKU button
  const clearSkuBtn = el.querySelector('#btn-clear-sku');
  if (clearSkuBtn) {
    clearSkuBtn.style.display = sku ? 'inline-flex' : 'none';
  }

  // Raw Ingredient hints (no selling price, no AI menu segment, no recipe required)
  const segSelect = el.querySelector('#form-item-menu-segment');
  const segHint = el.querySelector('#inv-segment-raw-hint');
  if (segSelect) {
    segSelect.disabled = isRaw;
    segSelect.style.opacity = isRaw ? '0.55' : '';
  }
  if (segHint) {
    segHint.style.display = isRaw ? 'block' : 'none';
  }
  const sellingField = el.querySelector('.inv-field-selling');
  if (sellingField) {
    sellingField.classList.toggle('is-raw-exempt', isRaw);
  }
  const recipeSection = el.querySelector('#recipe-builder-section');
  const recipeRows = el.querySelectorAll('#recipe-rows-container .recipe-row');
  if (recipeSection) {
    recipeSection.classList.toggle('has-recipe-rows', recipeRows.length > 0);
    recipeSection.classList.toggle('is-raw-exempt', isRaw && recipeRows.length === 0);
  }
  const recipeBadge = el.querySelector('#inv-recipe-count-badge');
  if (recipeBadge) {
    recipeBadge.textContent = recipeRows.length > 0 ? `${recipeRows.length} linked` : '';
    recipeBadge.style.display = recipeRows.length > 0 ? 'inline-flex' : 'none';
  }

  // Live profit / margin indicator
  const marginBadge = el.querySelector('#inv-margin-badge');
  if (marginBadge) {
    if (isRaw) {
      marginBadge.textContent = 'Optional for raw prep';
      marginBadge.className = 'inv-margin-badge inv-margin-badge--muted';
    } else if (sell > 0 && cost > 0) {
      const diff = sell - cost;
      const pct = Math.round((diff / sell) * 100);
      if (diff < 0) {
        marginBadge.textContent = `Below cost (-${sym}${Math.abs(diff).toFixed(0)})`;
        marginBadge.className = 'inv-margin-badge inv-margin-badge--loss';
      } else {
        marginBadge.textContent = `+${pct}% (+${sym}${diff.toFixed(0)})`;
        marginBadge.className = 'inv-margin-badge inv-margin-badge--profit';
      }
    } else {
      marginBadge.textContent = '';
      marginBadge.className = 'inv-margin-badge';
    }
  }

  // Existing Barcode / SKU quick detector when creating a new item
  const banner = el.querySelector('#inv-sku-match-banner');
  if (banner) {
    const matched = (!itemId && sku.length >= 3) ? inventoryStore.getBySku(sku) : null;
    if (matched) {
      banner.style.display = 'flex';
      banner.innerHTML = `
        <span class="material-symbols-outlined" style="font-size:18px; flex-shrink:0;">qr_code_2</span>
        <span style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
          Barcode matches <strong>${escapeHtml(matched.name)}</strong> (${Number(matched.quantity) || 0} ${escapeHtml(matched.uom || 'pcs')} in stock)
        </span>
        <button type="button" id="btn-load-sku-match" class="btn btn-sm btn-secondary" data-match-id="${escapeHtml(matched.id || matched.item_id)}" style="height:28px; font-size:11.5px; font-weight:700; flex-shrink:0;">
          Edit / Add Stock
        </button>
      `;
    } else {
      banner.style.display = 'none';
      banner.innerHTML = '';
    }
  }

  // Clear image button visibility
  const hasImg = !!(el.querySelector('#form-image-data')?.value);
  const clearImgBtn = el.querySelector('#btn-clear-image');
  if (clearImgBtn) {
    clearImgBtn.style.display = hasImg ? 'inline-flex' : 'none';
  }

  // Save & + Another only shown while creating new items
  const addAnotherBtn = el.querySelector('#btn-save-add-another');
  if (addAnotherBtn) {
    addAnotherBtn.style.display = itemId ? 'none' : '';
  }
}

function clearModalImage(el) {
  const previewContainer = el.querySelector('#dropzone-preview-container');
  const previewImg = el.querySelector('#form-image-preview');
  const promptText = el.querySelector('#dropzone-prompt');
  const imageDataInput = el.querySelector('#form-image-data');
  const fileInput = el.querySelector('#form-file-input');
  if (previewImg) previewImg.src = '';
  if (previewContainer) previewContainer.style.display = 'none';
  if (promptText) promptText.style.display = '';
  if (imageDataInput) imageDataInput.value = '';
  if (fileInput) fileInput.value = '';
  syncFastModalDerivedUI(el);
}

function openItemModal(el, item) {
  const modal = el.querySelector('#inv-modal-overlay');
  const title = el.querySelector('#inv-modal-title');
  const form = el.querySelector('#inv-item-form');
  
  form.reset();
  el.querySelector('#recipe-rows-container').innerHTML = '';
  
  const previewContainer = el.querySelector('#dropzone-preview-container');
  const previewImg = el.querySelector('#form-image-preview');
  const promptText = el.querySelector('#dropzone-prompt');
  const imageDataInput = el.querySelector('#form-image-data');

  if (item) {
    title.textContent = 'Edit Inventory Item';
    el.querySelector('#form-item-id').value = item.id;
    el.querySelector('#form-item-name').value = item.name;
    // Map backend entity → workspace dropdown value
    const pg = item.productGroup || item.product_group || '';
    const entity = (item.entity || item.entity_id || '').toUpperCase();
    const sku = (item.sku || '').toUpperCase();
    const id = String(item.id || item.item_id || '').toLowerCase();
    const itemWs = (item.workspace_id || item.workspace || '').toUpperCase();
    const isExcl = (itemWs !== 'RESTAURANT' && itemWs !== 'BAR_GRILL') &&
      (pg === 'STANDARD' || pg === 'EXCLUSIVE' || entity === 'KITCHEN' || sku.startsWith('EXCL-') || id.startsWith('exclusive_'));
    let wsVal = itemWs || item.entity || '';
    if (isExcl) {
      wsVal = 'EXCLUSIVE'; // Exclusive items show as "Exclusive (both workspaces)"
    } else if (itemWs === 'BAR_GRILL' || (['BAR', 'GRILL', 'DRINKS', 'RAW_INGREDIENTS'].includes(pg) &&
               (entity === 'BAR' || entity === 'GRILL' || entity === 'BAR_GRILL'))) {
      wsVal = 'BAR_GRILL';
    } else if (itemWs === 'RESTAURANT' || (['FOOD', 'DRINKS', 'RAW_INGREDIENTS'].includes(pg) &&
               entity === 'RESTAURANT')) {
      wsVal = 'RESTAURANT';
    }
    el.querySelector('#form-item-entity').value = wsVal;
    // Product group will be set after refreshProductGroups() is called below
    el.querySelector('#form-item-sku').value = item.sku || '';
    el.querySelector('#form-item-uom').value = item.uom || 'pcs';
    const segSelect = el.querySelector('#form-item-menu-segment');
    if (segSelect) {
      const savedSeg = item.menuSegment || item.menu_segment || '';
      if (savedSeg && !segSelect.querySelector(`option[value="${savedSeg}"]`)) {
        const opt = document.createElement('option');
        opt.value = savedSeg;
        opt.textContent = savedSeg;
        segSelect.appendChild(opt);
      }
      segSelect.value = savedSeg;
    }
    el.querySelector('#form-cost-price').value = item.costPrice || 0;
    el.querySelector('#form-selling-price').value = item.sellingPrice || 0;
    el.querySelector('#form-quantity').value = item.quantity || 0;
    el.querySelector('#form-min-threshold').value = item.minThreshold || 5;
    
    if (item.image) {
      previewImg.src = item.image;
      previewContainer.style.display = '';
      promptText.style.display = 'none';
      imageDataInput.value = item.image;
    } else {
      previewContainer.style.display = 'none';
      promptText.style.display = '';
    }

    // Populate Recipe
    if (Array.isArray(item.recipe) && item.recipe.length > 0) {
      item.recipe.forEach(r => addRecipeRow(el, r));
    }
  } else {
    title.textContent = 'Receive Stock / Add Item';
    el.querySelector('#form-item-id').value = '';
    
    currentWorkspace = getWorkspaceId() || '';
    // Default workspace to current if not ALL
    if (currentWorkspace === 'BAR_GRILL' || currentWorkspace === 'RESTAURANT') {
      el.querySelector('#form-item-entity').value = currentWorkspace;
    } else if (activeTab === 'FOOD' || activeTab === 'DRINKS') {
      el.querySelector('#form-item-entity').value = 'RESTAURANT';
    } else if (activeTab === 'BAR' || activeTab === 'GRILL') {
      el.querySelector('#form-item-entity').value = 'BAR_GRILL';
    } else if (activeTab === 'STANDARD') {
      el.querySelector('#form-item-entity').value = 'EXCLUSIVE';
    }

    previewContainer.style.display = 'none';
    promptText.style.display = '';
    imageDataInput.value = '';
    const segSelect = el.querySelector('#form-item-menu-segment');
    if (segSelect) segSelect.value = '';
  }

  modal.style.display = 'flex';

  // ── Wire workspace → product group cascade ────────────────────────────────
  const entitySelect = el.querySelector('#form-item-entity');
  const pgSelect     = el.querySelector('#form-item-product-group');

  function refreshProductGroups() {
    const ws = entitySelect.value;
    pgSelect.innerHTML = getProductGroupOptions(ws);
    renderWorkspacePills(el);
    renderProductGroupPills(el);
    syncFastModalDerivedUI(el);
  }

  // Remove any previously attached listener before re-adding (avoid duplicates)
  entitySelect.removeEventListener('change', entitySelect._pgListener);
  entitySelect._pgListener = refreshProductGroups;
  entitySelect.addEventListener('change', entitySelect._pgListener);

  // Seed correct options for the initial workspace value shown in the select
  refreshProductGroups();

  // When editing, restore the saved product group after options are refreshed
  if (item) {
    const itemWs = (item.workspace_id || item.workspace || '').toUpperCase();
    const isExcl = (itemWs !== 'RESTAURANT' && itemWs !== 'BAR_GRILL') &&
      (item.productGroup === 'STANDARD' || item.product_group === 'STANDARD' || (item.entity && item.entity.toUpperCase() === 'KITCHEN') || (item.sku && item.sku.toUpperCase().startsWith('EXCL-')) || (item.id && String(item.id).toLowerCase().startsWith('exclusive_')));
    const savedPg = isExcl ? 'STANDARD' : (item.productGroup || item.product_group || '');
    if (savedPg && pgSelect.querySelector(`option[value="${savedPg}"]`)) {
      pgSelect.value = savedPg;
    }
  }

  renderWorkspacePills(el);
  renderProductGroupPills(el);
  renderUOMQuickBar(el);
  syncFastModalDerivedUI(el);

  // Start global barcode scanner listener while modal is open
  startInventoryBarcodeListener(el);
  // Focus first input for immediate data entry
  const firstInput = el.querySelector('#form-item-name');
  if (firstInput) firstInput.focus();
}

function closeModal(el) {
  el.querySelector('#inv-modal-overlay').style.display = 'none';
  stopInventoryBarcodeListener();
}

function handleFile(file, el) {
  if (!file.type.startsWith('image/')) {
    showToast('Please upload an image file (PNG, JPG, WebP)', 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = (e) => {
    const dataUrl = e.target.result;
    el.querySelector('#form-image-preview').src = dataUrl;
    el.querySelector('#dropzone-preview-container').style.display = '';
    el.querySelector('#dropzone-prompt').style.display = 'none';
    el.querySelector('#form-image-data').value = dataUrl;
    syncFastModalDerivedUI(el);
  };
  reader.readAsDataURL(file);
}

function addRecipeRow(el, existingData = null) {
  const container = el.querySelector('#recipe-rows-container');
  const rawIngredients = inventoryStore.getRawIngredients();
  
  if (rawIngredients.length === 0) {
    showToast('No raw ingredients registered yet. Create items with category "Raw Ingredient" first.', 'info');
    return;
  }

  const row = document.createElement('div');
  row.className = 'recipe-row';
  row.style.cssText = 'display:flex; align-items:center; gap:8px;';
  
  row.innerHTML = `
    <select class="input recipe-ingredient-select" style="flex:2; height:36px; background:var(--color-surface-container);">
      ${rawIngredients.map(raw => `
        <option value="${raw.id}" ${existingData && existingData.ingredientId === raw.id ? 'selected' : ''}>
          ${raw.name} (${raw.uom})
        </option>
      `).join('')}
    </select>
    <input type="number" step="any" min="0.001" class="input recipe-qty-input" placeholder="Qty (e.g. 1)" style="flex:1; height:36px;" value="${existingData ? existingData.quantity : 1}">
    <button type="button" class="btn-icon btn-remove-recipe-row" style="color:var(--color-error); width:32px; height:32px;">
      <span class="material-symbols-outlined" style="font-size:18px;">close</span>
    </button>
  `;

  row.querySelector('.btn-remove-recipe-row').addEventListener('click', () => {
    row.remove();
    syncFastModalDerivedUI(el);
  });
  container.appendChild(row);
  syncFastModalDerivedUI(el);
}

async function saveItemForm(el, options = {}) {
  const addAnother = !!options.addAnother;
  const id = el.querySelector('#form-item-id').value;
  const name = el.querySelector('#form-item-name').value.trim();
  const entityVal = el.querySelector('#form-item-entity').value;
  const sku = el.querySelector('#form-item-sku').value.trim();
  const uom = el.querySelector('#form-item-uom').value;
  const menuSegment = (el.querySelector('#form-item-menu-segment')?.value || '').trim();
  const costPrice = parseFloat(el.querySelector('#form-cost-price').value) || 0;
  const sellingPrice = parseFloat(el.querySelector('#form-selling-price').value) || 0;
  const quantity = parseFloat(el.querySelector('#form-quantity').value) || 0;
  const minThreshold = parseFloat(el.querySelector('#form-min-threshold').value) || 5;
  const image = el.querySelector('#form-image-data').value || undefined;

  const productGroupVal = el.querySelector('#form-item-product-group').value;
  const isRaw = productGroupVal === 'RAW_INGREDIENTS';

  // Validate prices — all items must have both cost and selling price > 0, EXCEPT raw ingredients
  if (costPrice <= 0) {
    showToast('Cost Price must be greater than zero', 'error');
    el.querySelector('#form-cost-price').focus();
    return;
  }
  
  if (!isRaw) {
    if (sellingPrice <= 0) {
      showToast('Selling Price must be greater than zero', 'error');
      el.querySelector('#form-selling-price').focus();
      return;
    }
    if (sellingPrice < costPrice) {
      showToast('Warning: Selling Price is lower than Cost Price', 'error');
      el.querySelector('#form-selling-price').focus();
      return;
    }
  }
  let entity = entityVal;
  let product_group = productGroupVal;
  let workspace_id = '';

  // Map workspace selector values to real entity IDs and product groups
  if (entityVal === 'EXCLUSIVE' || entityVal === 'STANDARD') {
    // Exclusive / shared item - routes to Kitchen
    entity = 'KITCHEN';
    product_group = 'STANDARD';
    workspace_id = '';
  } else if (entityVal === 'BAR_GRILL') {
    workspace_id = 'BAR_GRILL';
    // BAR_GRILL workspace — entity depends on sub-group
    if (productGroupVal === 'BAR' || productGroupVal === 'DRINKS') {
      entity = 'BAR';
    } else {
      entity = 'GRILL';
    }
  } else if (entityVal === 'RESTAURANT') {
    workspace_id = 'RESTAURANT';
    entity = 'RESTAURANT';
  }

  // Collect recipe rows
  const recipe = [];
  el.querySelectorAll('#recipe-rows-container .recipe-row').forEach(row => {
    const ingredientId = row.querySelector('.recipe-ingredient-select').value;
    const qty = parseFloat(row.querySelector('.recipe-qty-input').value) || 1;
    recipe.push({ ingredientId, quantity: qty });
  });

  const itemData = {
    id: id || undefined,
    name,
    entity,
    workspace_id,
    productGroup: product_group,
    product_group: product_group,
    menuSegment,
    menu_segment: menuSegment,
    sku: sku || undefined,
    uom,
    costPrice,
    sellingPrice,
    quantity,
    minThreshold,
    image,
    isRawIngredient: isRaw,
    recipe
  };

  const saveBtn = el.querySelector('#btn-save-item') || el.querySelector('#inv-item-form button[type="submit"]');
  const addAnotherBtn = el.querySelector('#btn-save-add-another');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving...'; }
  if (addAnotherBtn) { addAnotherBtn.disabled = true; }
  try {
    await inventoryStore.saveItem(itemData);
    if (addAnother && !id) {
      showToast(`Saved "${name}" — ready for next item`, 'success');
      el.querySelector('#form-item-id').value = '';
      el.querySelector('#form-item-name').value = '';
      el.querySelector('#form-item-sku').value = '';
      el.querySelector('#form-item-menu-segment').value = '';
      el.querySelector('#form-cost-price').value = '';
      el.querySelector('#form-selling-price').value = '';
      el.querySelector('#form-quantity').value = '';
      el.querySelector('#recipe-rows-container').innerHTML = '';
      clearModalImage(el);
      syncFastModalDerivedUI(el);
      el.querySelector('#form-item-name')?.focus();
    } else {
      showToast(`Item "${name}" saved successfully`, 'success');
      closeModal(el);
    }
  } catch (err) {
    console.error('Save item failed:', err);
    showToast(`Save failed: ${err.message || 'Server error'}`, 'error');
  } finally {
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Item & Stock'; }
    if (addAnotherBtn) { addAnotherBtn.disabled = false; }
  }
}
