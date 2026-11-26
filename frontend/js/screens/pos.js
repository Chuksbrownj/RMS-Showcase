/**
 * screens/pos.js — Waitstaff POS Screen
 * Dynamic inventory integration, live stock indicators, Out-of-Stock protection,
 * Barcode Scanner listener, Table Draft Auto-Saving, and Hold / Resume Order system.
 */

import { api, createOrder, sendKitchenPrint, sendGrillPrint, appendToOrder, updateOrderItems, commitInventory, fulfillOrder } from '../api.js';
import { showConfirm } from '../utils/confirm.js';
import { ws } from '../ws.js';
import { showToast } from '../main.js';
import { inventoryStore } from '../inventoryStore.js';
import { staffStore } from '../staffStore.js';
import { getRole, getWorkspaceId, getCurrentUser } from '../auth.js';
import { dashboardStore } from '../dashboardStore.js';
import { kdsStore } from '../kdsStore.js';
import { posStore, triggerDirectPoleDisplay, flushCfdBroadcasts } from '../posStore.js';
import { resolveItemImage, imgErrorHandler } from '../utils/itemImage.js';
import { resolveItemCategory } from '../utils/categoryHelper.js';
import { transactionStore } from '../transactionStore.js';
import { tableStore } from '../tableStore.js';
import { settingsStore } from '../settingsStore.js';
import { printReceipt } from '../receiptPrinter.js';
import { paymentProcessor } from '../components/paymentProcessor.js';
import { formatCurrency } from '../formatCurrency.js';
import { biometricStore } from '../biometricStore.js';
import { navigate } from '../router.js';
import { getInitials, escapeHtml } from '../utils/helpers.js';
import { openChangeCalculator } from '../components/changeCalculator.js';
import { requestManagerApproval } from '../components/managerApproval.js';
import { openCashDrawerAuditModal } from '../components/cashDrawerAuditModal.js';
import { auditStore } from '../auditStore.js';
import { openRefundManager } from '../components/refundManager.js';
import { safeGetStorage, safeSetStorage } from '../utils/storage.js';
import { openCraveyOrdersModal, getCraveyCounts, refreshCraveyOrders } from '../craveyPanel.js';

let craveyCountListener = null;

export function canUserSetOpeningFloat(activeServerId) {
  const sId = activeServerId || posStore.getServer()?.id || (typeof getCurrentUser === 'function' ? getCurrentUser()?.id : '');
  if (sId && typeof staffStore.isCashHandler === 'function') {
    return staffStore.isCashHandler(sId);
  }
  return false;
}

function requestManagerRefundApproval(orderId) {
  if (typeof window.openRefundManagerModal === 'function') {
    window.openRefundManagerModal(orderId);
  } else {
    showToast('Refund Manager not loaded.', 'error');
  }
}

function openPrintOptionsModal(printPayload, txId) {
  const modalHtml = `
    <div id="pos-print-options-modal" class="modal-overlay" style="display:flex; z-index:9999;">
      <div class="modal-content" style="max-width:400px; text-align:center; padding:24px;">
        <div class="modal-header" style="justify-content:center; margin-bottom:16px;">
          <h2 class="text-headline-sm" style="margin:0;">Print Receipt?</h2>
        </div>
        <div class="modal-body" style="display:flex; flex-direction:column; gap:12px;">
          <button class="btn btn-primary btn-full" id="pos-print-master" style="height:54px; font-size:15px; font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:20px; margin-right:8px;">receipt_long</span> Master Receipt
          </button>
          <button class="btn btn-secondary btn-full" id="pos-print-individual" style="height:54px; font-size:15px; font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:20px; margin-right:8px;">receipt</span> Individual Receipt
          </button>
          <button class="btn btn-ghost btn-full" id="pos-no-receipt" style="height:54px; font-size:15px; font-weight:700; color:var(--color-on-surface-variant);">
            No Receipt / Done
          </button>
        </div>
      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', modalHtml);
  const modalEl = document.getElementById('pos-print-options-modal');

  const close = () => {
    if (modalEl) modalEl.remove();
  };

  const handlePrint = async () => {
    try {
      const printSent = await printReceipt(printPayload);
      if (printSent && txId) {
        import('../transactionStore.js').then(module => module.transactionStore.markReceiptPrinted(txId));
      } else if (!printSent) {
        showToast('Printer not connected — receipt skipped', 'warning');
      }
    } catch (err) {
      showToast('Printer not connected — receipt skipped', 'warning');
      console.warn('[POS] Manual receipt print error:', err);
    }
    close();
  };

  modalEl.querySelector('#pos-no-receipt').addEventListener('click', close);
  modalEl.querySelector('#pos-print-master').addEventListener('click', handlePrint);
  modalEl.querySelector('#pos-print-individual').addEventListener('click', handlePrint);
}

let activeCategory = 'All Items';
let catalogViewMode = safeGetStorage('rms_catalog_view') || 'grid';
let searchQuery = '';        // live search query — drives the grid when non-empty
let _posRootEl = null;       // cached root element for external grid triggers
let _searchDebounceTimer = null;
let unsubscribeInventory = null;
let unsubscribePos = null;
let unsubscribeStaff = null;
let unsubscribeAudit = null;
let currentWorkspace = '';
let posWorkspaceHandler = null;
let optionsDropdownOutsideHandler = null;
let posClickHandler = null;
let posFocusInHandler = null;
let posChangeHandler = null;
let posKeyDownHandler = null;
let posInputHandler = null;
let barcodeBuffer = '';
let lastKeyTime = 0;
let lastScannedItemId = null;
let cameraStream = null;
let cameraScanInterval = null;
let orderNote = '';
let customerInfo = { name: '', phone: '' };
let activeDiscount = { type: 'percent', value: 0 };  // type: 'percent' | 'flat'
let selectedPaymentMethod = null;
let amountPaid = null;
let calculatedTip = 0;
// Fingerprint of the bill list as last drawn in the Active Dine-in Bills drawer.
// The drawer now refreshes itself when a bill appears from elsewhere (the
// WhatsApp assistant taking an order at the table), and posStore notifies on
// every cart keystroke — so without this the list would be rebuilt constantly
// while someone was in the middle of settling a bill.
let lastRenderedBillsSignature = '';

/** Generate a 6-character uppercase alphanumeric ID (e.g. "9F2A7B") */
function generateShortId() {
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let id = '';
  for (let i = 0; i < 6; i++) id += chars[Math.floor(Math.random() * chars.length)];
  return id;
}

/** Canonical display form of an order ID (same as KDS, Pending Bills, Transactions, receipts). */
function toDisplayOrderNo(id) {
  return String(id || '').substring(0, 6).toUpperCase();
}


const CATEGORIES = [
  { name: 'All Items', icon: 'apps', color: '#202020', text: '#FFFFFF', scope: 'GLOBAL' },
  { name: 'Food', icon: 'restaurant', color: '#2A3F1D', text: '#A3E635', scope: 'RESTAURANT' },
  { name: 'Drinks', icon: 'local_cafe', color: '#1B2C4F', text: '#60A5FA', scope: 'RESTAURANT' },
  { name: 'Bar', icon: 'local_bar', color: '#4A122E', text: '#F472B6', scope: 'BAR_GRILL' },
  { name: 'Grill', icon: 'outdoor_grill', color: '#4A2511', text: '#F97316', scope: 'BAR_GRILL' },
  { name: 'Exclusive', icon: 'stars', color: '#4A1515', text: 'var(--color-error)', scope: 'ALL' },
];

/* ── Resizable Cart Constants & Helpers ───────────────────────────────────── */

const MIN_CART_WIDTH = 280;
const MAX_CART_WIDTH = 750;
const DEFAULT_CART_WIDTH = 480;   // Wider default – better for tablets/APK
const STORAGE_CART_WIDTH_KEY = 'rms_pos_cart_width';

function getSavedCartWidth() {
  try {
    let saved = safeGetStorage(STORAGE_CART_WIDTH_KEY);
    if (!saved && typeof localStorage !== 'undefined') {
      saved = localStorage.getItem(STORAGE_CART_WIDTH_KEY);
    }
    if (saved) {
      const val = parseInt(saved, 10);
      if (!isNaN(val) && val >= MIN_CART_WIDTH && val <= MAX_CART_WIDTH) {
        if (typeof document !== 'undefined' && document.documentElement) {
          document.documentElement.style.setProperty('--pos-cart-width', `${val}px`);
        }
        return val;
      }
    }
  } catch (_) { }
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.style.setProperty('--pos-cart-width', `${DEFAULT_CART_WIDTH}px`);
  }
  return DEFAULT_CART_WIDTH;
}

/* ── Audio Feedback ──────────────────────────────────────────────────────── */

function getSharedAudioContext() {
  try {
    if (typeof window.getRMSAudioContext === 'function') {
      return window.getRMSAudioContext();
    }
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!window.__rmsAudioContext) {
      window.__rmsAudioContext = new AudioContextClass();
    }
    if (window.__rmsAudioContext.state === 'suspended') {
      window.__rmsAudioContext.resume().catch(() => { });
    }
    return window.__rmsAudioContext;
  } catch (err) {
    return null;
  }
}

function playScanBeep() {
  try {
    const ctx = getSharedAudioContext();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(1400, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(1800, ctx.currentTime + 0.08);

    gain.gain.setValueAtTime(0.25, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.12);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start();
    osc.stop(ctx.currentTime + 0.12);
  } catch (err) {
    console.warn('AudioContext not allowed or unavailable', err);
  }
}

/* ── Public Search → Grid Bridge ────────────────────────────────────────── */

/**
 * Called by main.js whenever the top search input changes.
 * Updates the module-level searchQuery and re-renders the grid immediately.
 * @param {string} q - raw query string (will be trimmed + lowercased internally)
 * @param {Element} [rootEl] - optional root element override
 */
export function setGridSearch(q, rootEl) {
  searchQuery = (q || '').trim().toLowerCase();
  const el = rootEl || _posRootEl;
  if (!el) return;
  renderGrid(el);
  // Update section header to reflect search vs category state
  const catLabel = el.querySelector('#pos-active-cat');
  if (catLabel) {
    if (searchQuery) {
      catLabel.innerHTML = `Search Results <span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:20px;background:rgba(255,183,3,0.18);color:#FFB703;font-size:12px;font-weight:700;margin-left:8px;vertical-align:middle;">"${q.trim()}"</span>`;
    } else {
      catLabel.textContent = activeCategory;
    }
  }
}

/* ── Public Cart Helper (Used by Top Search) ─────────────────────────────── */

export function addItemToActiveCart(item) {
  if (!item) return;

  const curWs = (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || currentWorkspace;
  const isAll = !curWs || curWs === 'ALL' || curWs === 'GLOBAL';
  if (isAll) {
    showToast('Orders cannot be created in "All" view. Switch to Restaurant or Bar & Grill.', 'warning');
    return;
  }

  const activeServerId = posStore.getServer()?.id;
  const isCash = canUserSetOpeningFloat(activeServerId);
  if (isCash && !auditStore.isShiftOpen()) {
    showToast('Please set opening float before starting or processing orders for this shift.', 'error');
    const floatModal = document.querySelector('#pos-float-modal');
    if (floatModal) floatModal.style.display = 'flex';
    return;
  }

  if (item.quantity <= 0) {
    showToast(`Item "${item.name}" is out of stock!`, 'error');
    return;
  }

  const cart = posStore.getCurrentCart();
  const existing = cart.find(c => c.item.id === item.id);
  if (existing && existing.qty >= item.quantity) {
    showToast(`Item "${item.name}" is at maximum available stock limit`, 'error');
    return;
  }

  posStore.addToCart(item);
  lastScannedItemId = item.id;
  playScanBeep();
  showToast(`Added: ${item.name}`, 'success');

  const screenPos = document.getElementById('screen-pos');
  if (screenPos && screenPos.classList.contains('screen--active')) {
    updateCardDOM(screenPos, item.id);
    renderCart(screenPos);
  }
}

/* ── Mount ───────────────────────────────────────────────────────────────── */

export function mountPos(el) {
  _posRootEl = el;        // cache for setGridSearch() cross-module calls
  searchQuery = '';       // clear any stale search from previous mount
  if (unsubscribeInventory) unsubscribeInventory();
  if (unsubscribePos) unsubscribePos();
  if (unsubscribeStaff) unsubscribeStaff();
  if (unsubscribeAudit) unsubscribeAudit();
  if (posWorkspaceHandler) {
    window.removeEventListener('rms:workspace-changed', posWorkspaceHandler);
    posWorkspaceHandler = null;
  }

  // Get current workspace scope
  currentWorkspace = getWorkspaceId() || '';

  // Clean up any stale order from a different workspace
  if (posStore && posStore.state && posStore.state.editingOrderId) {
    const orderWs = posStore.state.orderWorkspace;
    if (orderWs && currentWorkspace && orderWs !== currentWorkspace) {
      console.warn(`[mountPos] Resetting cross-workspace editingOrderId (${posStore.state.editingOrderId}, ws=${orderWs}) for active workspace ${currentWorkspace}`);
      posStore.state.editingOrderId = null;
      posStore.state.orderWorkspace = currentWorkspace;
    }
  }

  unsubscribeInventory = inventoryStore.subscribe(() => {
    renderGrid(el);
    renderCart(el);
  });

  unsubscribeAudit = auditStore.subscribe(() => {
    if (el) {
      renderCart(el);
      updateTableInfo(el);
      const floatModal = el.querySelector('#pos-float-modal');
      const waitModal = el.querySelector('#pos-float-wait-modal');
      if (!auditStore.isFloatPending()) {
        if (floatModal) floatModal.style.display = 'none';
        if (waitModal) waitModal.style.display = 'none';
      }
    }
  });

  unsubscribePos = posStore.subscribe(() => {
    updateGridHighlights(el);
    renderCart(el);
    updateHeldOrdersCount(el);
    updatePendingBillsCount(el);
    updateTableInfo(el);
    updateOrderTypeBadge(el);

    // An order placed from another source — the WhatsApp assistant taking it
    // from a guest at the table — lands in the store without anyone clicking
    // anything, so the drawer has to pick it up on its own.
    //
    // Gated on the drawer being open AND the set of bills having actually
    // changed. posStore notifies on every cart keystroke, and rebuilding this
    // list each time would be both wasteful and visibly disruptive to someone
    // halfway through settling the bill they are looking at.
    const pendingOverlay = el.querySelector('#pos-pending-bills-modal-overlay');
    if (pendingOverlay && pendingOverlay.style.display !== 'none') {
      const tabs = posStore.state?.openTabs || {};
      const signature = Object.keys(tabs)
        .map(k => `${k}:${tabs[k]?.cart?.length ?? 0}`)
        .sort()
        .join('|');
      if (signature !== lastRenderedBillsSignature) {
        lastRenderedBillsSignature = signature;
        renderPendingBillsModal(el);
      }
    }
  });

  unsubscribeStaff = staffStore.subscribe(() => {
    // Re-render POS when permissions change (e.g., discount toggle)
    el.innerHTML = renderPos();
    bindEvents(el);
    renderGrid(el);
    renderCart(el);
  });

  // Listen for workspace changes and refresh POS data
  const saveActivePosCategory = (cat) => {
    try { safeSetStorage('rms_pos_active_category', cat); } catch (_) { }
    try { sessionStorage.setItem('rms_pos_active_category', cat); } catch (_) { }
  };

  const handleWorkspaceChange = () => {
    currentWorkspace = getWorkspaceId() || '';
    // Re-fetch inventory with new scoped JWT (overwrites existing state)
    if (typeof inventoryStore.syncWithBackend === 'function') inventoryStore.syncWithBackend();
    // Update active category based on workspace scope (preserve Exclusive across workspaces)
    if (currentWorkspace === 'RESTAURANT' && (activeCategory === 'Bar' || activeCategory === 'Grill')) {
      activeCategory = 'Food';
    } else if (currentWorkspace === 'BAR_GRILL' && (activeCategory === 'Food' || activeCategory === 'Drinks')) {
      activeCategory = 'Bar';
    }
    saveActivePosCategory(activeCategory);
    el.innerHTML = renderPos();
    bindEvents(el);
    renderGrid(el);
    renderCart(el);
    updateTableInfo(el);
    updateOrderTypeBadge(el);
    updateHeldOrdersCount(el);
    updatePendingBillsCount(el);
    updateOrderNumberDisplay(el);
  };
  posWorkspaceHandler = handleWorkspaceChange;
  window.addEventListener('rms:workspace-changed', posWorkspaceHandler);

  // Set initial active category based on saved state or workspace scope
  let savedCategory = safeGetStorage('rms_pos_active_category');
  if (!savedCategory) {
    try { savedCategory = sessionStorage.getItem('rms_pos_active_category'); } catch (_) { }
  }
  if (savedCategory && CATEGORIES.some(c => c.name === savedCategory)) {
    activeCategory = savedCategory;
    saveActivePosCategory(activeCategory);
  } else if (currentWorkspace === 'RESTAURANT') {
    activeCategory = 'Food';
    saveActivePosCategory(activeCategory);
  } else if (currentWorkspace === 'BAR_GRILL') {
    activeCategory = 'Bar';
    saveActivePosCategory(activeCategory);
  }

  el.innerHTML = renderPos();
  bindEvents(el);
  renderGrid(el);
  renderCart(el);
  updateTableInfo(el);
  updateOrderTypeBadge(el);
  updateHeldOrdersCount(el);
  updatePendingBillsCount(el);
  updateOrderNumberDisplay(el);

  // Send cart updates to CFD
  ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: posStore.getCurrentTable(), items: posStore.getCurrentCart() } });

  // Ensure inventory and shift state are freshly synced from backend on mount
  if (typeof inventoryStore.syncWithBackend === 'function') {
    inventoryStore.syncWithBackend().catch(() => { });
  }
  if (typeof auditStore.syncCurrentShiftFromBackend === 'function') {
    auditStore.syncCurrentShiftFromBackend().then(() => {
      const floatModal = el.querySelector('#pos-float-modal');
      const waitModal = el.querySelector('#pos-float-wait-modal');
      if (!auditStore.isFloatPending()) {
        if (floatModal) floatModal.style.display = 'none';
        if (waitModal) waitModal.style.display = 'none';
      }
      renderCart(el);
    }).catch(() => { });
  }
}

function getFilteredItems() {
  // Workspace-scoped items (current workspace + EXCLUSIVE)
  let allItems = inventoryStore.getByWorkspace();

  // Strict Ingredient Exclusion Rule: NEVER show raw ingredients on POS
  allItems = allItems.filter(i => {
    if (i.isRawIngredient || i.is_raw_ingredient === true) return false;
    const pg = (i.productGroup || i.product_group || '').toUpperCase();
    if (pg === 'RAW_INGREDIENTS') return false;
    return true;
  });

  // ── Search mode: query overrides category filter ───────────────────────
  if (searchQuery) {
    const q = searchQuery; // already lowercased
    const matches = [];
    const rest = [];
    for (const item of allItems) {
      const name = (item.name || '').toLowerCase();
      const sku = (item.sku || '').toLowerCase();
      if (name.includes(q) || sku.includes(q)) {
        // Rank: exact match → starts-with → contains
        const score = name === q ? 0 : name.startsWith(q) || sku.startsWith(q) ? 1 : 2;
        matches.push({ item, score });
      } else {
        rest.push(item);
      }
    }
    // Sort matched items by score (exact first, then starts-with, then contains)
    matches.sort((a, b) => a.score - b.score);
    // Return matched items first, then unmatched below
    return [...matches.map(m => m.item), ...rest];
  }

  // ── Normal category mode ───────────────────────────────────────────────
  if (activeCategory === 'All Items') return allItems;
  if (activeCategory === 'Exclusive') return allItems.filter(i => resolveItemCategory(i) === 'EXCLUSIVE');
  if (activeCategory === 'Food') return allItems.filter(i => resolveItemCategory(i) === 'FOOD');
  if (activeCategory === 'Drinks') return allItems.filter(i => resolveItemCategory(i) === 'DRINKS');
  if (activeCategory === 'Bar') return allItems.filter(i => resolveItemCategory(i) === 'BAR');
  if (activeCategory === 'Grill') return allItems.filter(i => resolveItemCategory(i) === 'GRILL');

  return allItems;
}

/**
 * True when this cash handler is the only cash handler currently clocked in, i.e.
 * they are the one responsible for submitting the Z-Report. If another cash
 * handler is still on shift this is false (it is a handoff: they just log out).
 */
function isLastCashHandler(serverId) {
  if (!staffStore.isCashHandler(serverId)) return false;
  const clockedIn = staffStore.getState().clockedInStaff || {};
  const others = Object.entries(clockedIn)
    .filter(([id, data]) => id !== serverId && !data.clockOutTime && data.status !== 'CLOSED')
    .filter(([id]) => staffStore.isCashHandler(id));
  return others.length === 0;
}

function renderPos() {
  const curTable = posStore.getCurrentTable();
  const guests = posStore.getGuests();
  const heldCount = posStore.getHeldCount();
  const pendingCount = posStore.getPendingBillsCount();
  const craveyStagedCount = getCraveyCounts().staged || 0;
  const canOverridePrices = staffStore.hasPermission(getRole(), 'Override Prices');
  const cartWidth = getSavedCartWidth();
  const activeServer = posStore.getServer();
  const shiftSales = staffStore.getStaffShiftSales(activeServer.id);
  const isBioEnrolled = biometricStore.isEnrolled(activeServer.id);

  return `
  <div class="split-pane" id="pos-split-pane">
    <div class="split-pane__left">
      
      <!-- Top Header, Scanner Indicators & Held/Pending Orders Triggers -->
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:10px;">
        <div>
          <h2 class="text-headline-sm">Categories</h2>
        </div>
        
        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
          <!-- Active Server & Live Shift Sales Pill -->
          <button id="btn-pos-server-switcher" class="btn btn-secondary btn-sm" style="border-radius:99px; height:36px; padding:0 12px; background:var(--color-surface-container); border:1px solid var(--color-surface-container-high); font-weight:600; display:flex; align-items:center; gap:8px; cursor:pointer;" title="Tap to switch server or log out">
            <span class="avatar avatar--sm avatar--initials" style="width:24px; height:24px; font-size:10px; background:rgba(255,183,3,0.18); color:var(--color-primary);">${getInitials(activeServer.name)}</span>
            <span style="font-size:12px; color:var(--color-on-surface); font-weight:600;">${activeServer.name.split(' ')[0]}</span>
            <span class="chip" style="font-size:10px; padding:1px 6px; background:var(--color-tertiary-container); color:var(--color-on-tertiary-container); font-weight:700;">${formatCurrency(shiftSales)}</span>
          </button>

          <!-- Pending Bills Pill Trigger -->
          <button id="btn-open-pending-bills" class="btn btn-secondary btn-sm" style="border-radius:99px; height:36px; padding:0 14px; background:var(--color-tertiary-container); color:var(--color-on-tertiary-container); border:1px solid var(--color-tertiary-container); font-weight:600; display:flex; align-items:center; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:18px;">receipt_long</span>
            <span id="pos-pending-bills-count-label">Pending Bills (${pendingCount})</span>
          </button>

          <!-- Cravey App Orders Pill Trigger -->
          <button id="btn-open-cravey-orders" class="btn btn-secondary btn-sm" style="border-radius:99px; height:36px; padding:0 14px; background:${craveyStagedCount > 0 ? 'rgba(245,158,11,0.18)' : 'var(--color-surface-container)'}; color:${craveyStagedCount > 0 ? '#F59E0B' : 'var(--color-on-surface)'}; border:1.5px solid ${craveyStagedCount > 0 ? '#F59E0B' : 'var(--color-surface-container-highest)'}; font-weight:700; display:flex; align-items:center; gap:6px; cursor:pointer;" title="Verify Cravey customer app transfers & orders">
            <span class="material-symbols-outlined" style="font-size:18px;">storefront</span>
            <span id="pos-cravey-count-label">Cravey (${craveyStagedCount})</span>
          </button>

          <!-- Held Orders Pill Trigger -->
          <button id="btn-open-held-orders" class="btn btn-secondary btn-sm" style="border-radius:99px; height:36px; padding:0 14px; background:rgba(26,26,26,0.85); color:#FBAC03; border:1.5px solid #FBAC03; font-weight:700; display:flex; align-items:center; gap:6px; cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:18px; color:#FBAC03;">pause_circle</span>
            <span id="pos-held-count-label">Held Orders (${heldCount})</span>
          </button>
        </div>
      </div>

      <div class="grid-4 mb-6" id="pos-categories">
        ${CATEGORIES.filter(c => {
      // Always show 'All Items' (GLOBAL) and 'Exclusive' (ALL)
      if (c.scope === 'GLOBAL' || c.scope === 'ALL') return true;
      // For workspace-scoped users, only show their workspace's categories
      if (currentWorkspace === 'RESTAURANT' && c.scope === 'RESTAURANT') return true;
      if (currentWorkspace === 'BAR_GRILL' && c.scope === 'BAR_GRILL') return true;
      // Global users see all categories
      if (currentWorkspace === '') return true;
      return false;
    }).map(c => {
      const isActive = c.name === activeCategory;
      return `
            <button class="card pos-cat-btn ${isActive ? 'card--active' : ''}" data-cat="${c.name}" style="display:flex;align-items:center;gap:12px;padding:12px;cursor:pointer;background:var(--color-surface);border-radius:12px;transition:all 0.2s;">
              <div style="width:40px;height:40px;border-radius:8px;background:${c.color};color:${c.text};display:flex;align-items:center;justify-content:center;flex-shrink:0;">
                <span class="material-symbols-outlined">${c.icon}</span>
              </div>
              <div style="text-align:left;">
                <div class="text-body-md pos-cat-label" style="font-weight:600;font-size:14px;color:${isActive ? '#FFB703' : 'var(--color-on-surface)'};letter-spacing:-0.01em;">${c.name}</div>
              </div>
            </button>
          `;
    }).join('')}
      </div>
      
      <!-- Section Title & Inline Search / View Toggle -->
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:10px;">
        <h2 class="text-headline-sm" id="pos-active-cat">${activeCategory}</h2>
        <div style="display:flex;gap:8px;align-items:center;">
          <!-- POS Menu Item Search Toggle -->
          <button type="button" id="pos-inline-search-btn" title="Search menu items" aria-label="Search menu items" aria-expanded="false"
            style="width:36px; height:32px; border-radius:99px; border:none; background:var(--color-surface-container); color:var(--color-on-surface); cursor:pointer; display:inline-flex; align-items:center; justify-content:center;">
            <span class="material-symbols-outlined" style="font-size:18px;pointer-events:none;">search</span>
          </button>
          <!-- View Toggle -->
          <div id="pos-view-toggle" style="display:flex; background:var(--color-surface-container); border:none; border-radius:99px; overflow:hidden;">
            <button type="button" class="btn-view-toggle ${catalogViewMode === 'grid' ? 'active' : ''}" data-view="grid" style="padding:4px 12px; border:none; background:${catalogViewMode === 'grid' ? 'var(--color-surface-container-highest)' : 'transparent'}; color:${catalogViewMode === 'grid' ? 'var(--color-on-surface)' : 'var(--color-on-surface-variant)'}; cursor:pointer; display:flex; align-items:center; justify-content:center;" title="Grid View">
              <span class="material-symbols-outlined" style="font-size:18px;">grid_view</span>
            </button>
            <button type="button" class="btn-view-toggle ${catalogViewMode === 'list' ? 'active' : ''}" data-view="list" style="padding:4px 12px; border:none; background:${catalogViewMode === 'list' ? 'var(--color-surface-container-highest)' : 'transparent'}; color:${catalogViewMode === 'list' ? 'var(--color-on-surface)' : 'var(--color-on-surface-variant)'}; cursor:pointer; display:flex; align-items:center; justify-content:center;" title="List View">
              <span class="material-symbols-outlined" style="font-size:18px;">view_list</span>
            </button>
          </div>
        </div>
      </div>

      <!-- Expandable POS Item Search Bar -->
      <div id="pos-inline-search-bar" style="display:${searchQuery ? 'flex' : 'none'}; align-items:center; gap:8px; margin-bottom:14px; padding:6px 12px; border-radius:12px; background:var(--color-surface-container); border:1px solid var(--color-outline-variant);">
        <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-on-surface-variant); flex-shrink:0;">search</span>
        <input type="search" id="pos-inline-search-input" placeholder="Search items by name or SKU..." autocomplete="off"
          value="${searchQuery ? searchQuery.replace(/"/g, '&quot;') : ''}"
          style="flex:1; min-width:0; border:none; background:transparent; color:var(--color-on-surface); font-size:14px; outline:none;">
        <button type="button" id="pos-inline-search-close" title="Clear search" aria-label="Clear search"
          style="background:transparent; border:none; color:var(--color-on-surface-variant); cursor:pointer; padding:4px; display:inline-flex; align-items:center; justify-content:center; flex-shrink:0;">
          <span class="material-symbols-outlined" style="font-size:18px;pointer-events:none;">close</span>
        </button>
      </div>

      <!-- Menu Grid -->
      <div class="grid-4" id="pos-items-grid"></div>
    </div>
    
    <!-- Draggable Resizer Edge -->
    <div id="pos-cart-resizer" class="pos-cart-resizer" title="Drag to resize cart sidebar (Double-click to reset)">
      <div class="pos-cart-resizer__handle"></div>
    </div>

    <!-- Right Cart Panel -->
    <div class="split-pane__right" id="pos-cart-panel" style="width:${cartWidth}px; flex:0 0 ${cartWidth}px;">
      <div class="order-panel">
        <div class="order-panel__header" style="position:relative;">

          <!-- Row 1: Order number + Badge -->
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <div style="display:flex; align-items:center; gap:8px;">
              <h2 style="font-size:18px; font-weight:900; color:var(--color-on-surface); letter-spacing:-0.02em; margin:0;">
                Order <span id="pos-order-number-display">(New)</span>
              </h2>
              <span id="pos-order-type-badge" class="chip chip--dine-in" style="font-size:10px; font-weight:900; background:#FBAC03; border:1px solid #FBAC03; color:#241C06;">DINE-IN</span>
            </div>
            <!-- Options Button -->
            <div style="position:relative;">
              <button id="btn-pos-options" class="btn btn-secondary btn-sm" title="More Options" style="background:var(--color-surface-container-high); border:none; border-radius:10px; color:var(--color-on-surface-variant); height:36px; width:36px; padding:0; display:flex; align-items:center; justify-content:center; cursor:pointer;">
                <span class="material-symbols-outlined" style="font-size:18px;">more_vert</span>
              </button>
              <!-- Dropdown Menu -->
              <div id="pos-options-dropdown" style="display:none; position:absolute; top:calc(100% + 6px); right:0; min-width:210px; background:var(--color-surface-container-highest); border:none; border-radius:12px; box-shadow:0 12px 32px rgba(0,0,0,0.6); z-index:999; overflow:hidden;">
                <button class="pos-options-action" data-action="note" style="display:flex; align-items:center; gap:10px; width:100%; padding:12px 16px; background:none; border:none; cursor:pointer; color:var(--color-on-surface); font-size:13px; font-weight:600; text-align:left; transition:background 0.15s;" onmouseover="this.style.background='rgba(255,255,255,0.06)'" onmouseout="this.style.background='none'">
                  <span class="material-symbols-outlined" style="font-size:18px; color:#FFB703;">edit_note</span> Add Order Note
                </button>
                <button class="pos-options-action" data-action="customer" style="display:flex; align-items:center; gap:10px; width:100%; padding:12px 16px; background:none; border:none; cursor:pointer; color:var(--color-on-surface); font-size:13px; font-weight:600; text-align:left; transition:background 0.15s;" onmouseover="this.style.background='rgba(255,255,255,0.06)'" onmouseout="this.style.background='none'">
                  <span class="material-symbols-outlined" style="font-size:18px; color:#60A5FA;">person_add</span> Add Customer Info
                </button>
                <button class="pos-options-action" data-action="extra-charges" style="display:flex; align-items:center; gap:10px; width:100%; padding:12px 16px; background:none; border:none; cursor:pointer; color:var(--color-on-surface); font-size:13px; font-weight:600; text-align:left; transition:background 0.15s;" onmouseover="this.style.background='rgba(255,255,255,0.06)'" onmouseout="this.style.background='none'">
                  <span class="material-symbols-outlined" style="font-size:18px; color:#FFB703;">local_shipping</span> Extra Charges & Delivery
                </button>
                ${getRole() === 'STAFF' ? '' : `
                <button class="pos-options-action" data-action="discount" style="display:flex; align-items:center; gap:10px; width:100%; padding:12px 16px; background:none; border:none; cursor:pointer; color:var(--color-on-surface); font-size:13px; font-weight:600; text-align:left; transition:background 0.15s;" onmouseover="this.style.background='rgba(255,255,255,0.06)'" onmouseout="this.style.background='none'">
                  <span class="material-symbols-outlined" style="font-size:18px; color:#4ACF8E;">sell</span> Apply Discount
                </button>
                `}
                <button class="pos-options-action" data-action="no-sale" style="display:flex; align-items:center; gap:10px; width:100%; padding:12px 16px; background:none; border:none; cursor:pointer; color:var(--color-on-surface); font-size:13px; font-weight:600; text-align:left; transition:background 0.15s;" onmouseover="this.style.background='rgba(255,255,255,0.06)'" onmouseout="this.style.background='none'">
                  <span class="material-symbols-outlined" style="font-size:18px; color:#FFB703;">point_of_sale</span> Open Cash Drawer (No Sale)
                </button>
                <button class="pos-options-action" data-action="audit-modal" style="display:flex; align-items:center; gap:10px; width:100%; padding:12px 16px; background:none; border:none; cursor:pointer; color:var(--color-on-surface); font-size:13px; font-weight:600; text-align:left; transition:background 0.15s;" onmouseover="this.style.background='rgba(255,255,255,0.06)'" onmouseout="this.style.background='none'">
                  <span class="material-symbols-outlined" style="font-size:18px; color:#4ACF8E;">account_balance</span> Cash Drawer Audit & Reports
                </button>
              </div>
            </div>
          </div>

          <!-- Row 2: Sub-header Metadata -->
          <div style="display:flex; justify-content:space-between; align-items:center; font-size:12px; color:var(--color-on-surface-variant); font-weight:500; margin-bottom:12px; width:100%;">
            <div style="display:flex; align-items:center; gap:5px;">
              <span class="material-symbols-outlined" style="font-size:15px; color:var(--color-on-surface-variant); opacity:0.8;">person</span>
              <span id="pos-header-table-info">${posStore.getOrderType() === 'WALK_IN' || String(curTable).startsWith('Walk-in') ? 'Takeout' : `Table ${curTable} • ${guests} Guest${guests !== 1 ? 's' : ''}`}</span>
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="color:var(--color-on-surface-variant);">Server: <strong id="pos-header-server-name" style="color:var(--color-on-surface); font-weight:700;">${activeServer.name}</strong></span>
              <button id="btn-quick-switch-table" class="chip" ${posStore.state.editingOrderId ? 'disabled' : ''} style="background:var(--color-surface-container-high); border:1px solid var(--color-surface-container-high); ${posStore.state.editingOrderId ? 'opacity:0.5; cursor:not-allowed;' : 'cursor:pointer;'} font-size:10px; font-weight:700; color:#FFB703; padding:2px 8px; border-radius:8px; text-transform:uppercase; letter-spacing:0.04em;" title="${posStore.state.editingOrderId ? 'Table is locked for existing orders' : 'Switch Table'}">Switch Table</button>
            </div>
          </div>

          <!-- Row 3: Action bar -->
          <div style="display:grid; grid-template-columns:1fr auto auto; gap:8px;">
            <button id="btn-hold-active-order" class="btn btn--hold-order" style="height:38px; font-weight:700; font-size:12px; border-radius:99px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
              <span class="material-symbols-outlined" style="font-size:16px; color:#FBAC03;">pause_circle</span> Hold Order
            </button>
            <button id="btn-cart-calculator" class="btn" style="height:38px; width:38px; padding:0; font-weight:700; background:var(--color-surface-container-high); border:none; border-radius:10px; color:#FFB703; display:flex; align-items:center; justify-content:center; cursor:pointer;" title="Quick Change Calculator">
              <span class="material-symbols-outlined" style="font-size:18px;">calculate</span>
            </button>
            <button id="btn-clear-cart" class="btn" style="height:38px; font-weight:700; font-size:12px; background:rgba(255,107,107,0.15); border:none; border-radius:10px; color:#FF6B6B; display:flex; align-items:center; justify-content:center; gap:4px; padding:0 12px; cursor:pointer;" title="Clear Cart">
              <span class="material-symbols-outlined" style="font-size:16px;">delete_sweep</span> Clear
            </button>
          </div>

          <!-- Exclusive Printer Offline Banner (shown only when isExclusivePrinterOffline is true) -->
          <div id="pos-exclusive-printer-offline-banner" style="display:none; margin-top:10px; padding:8px 12px; background:rgba(255,107,107,0.15); border:1px solid rgba(255,107,107,0.4); border-radius:10px; display:none; align-items:center; gap:8px;">
            <span class="material-symbols-outlined" style="font-size:18px; color:#FF6B6B; flex-shrink:0;">print_disabled</span>
            <span style="font-size:12px; font-weight:600; color:#FF6B6B; flex:1;">Exclusive printer offline — KOTs are routing to workspace printer.</span>
            <button id="btn-retry-exclusive-printer" style="font-size:11px; font-weight:700; color:#FFB703; background:none; border:1px solid #FFB703; border-radius:6px; padding:3px 10px; cursor:pointer; white-space:nowrap;">Retry Connection</button>
          </div>
        </div>
        
        <div class="order-panel__items" id="pos-cart-list"></div>
        
        <div class="order-panel__footer" id="pos-cart-footer">
          <!-- Totals rendered here -->
        </div>
      </div>
    </div>
  </div>

  <!-- Unified Printer Reroute Modal (handles: no printer configured + printer unreachable) -->
  <div id="pos-fallback-printer-modal" class="modal-overlay" style="display:none; z-index:10000;">
    <div class="modal-card" style="max-width:420px; text-align:center;">
      <span id="pos-fallback-printer-icon" class="material-symbols-outlined" style="font-size:48px; color:#FFB703; margin-bottom:16px;">print_disabled</span>
      <h3 id="pos-fallback-printer-title" class="text-headline-sm text-on-surface" style="margin-bottom:8px;">Printer Issue</h3>
      <p id="pos-fallback-printer-message" class="text-body-md text-on-surface-variant" style="margin-bottom:16px;">
        There is no exclusive printer set up for this workspace. Would you like to route this kitchen ticket to another available printer?
      </p>
      <div style="text-align:left; margin-bottom:24px;">
        <label class="text-label-sm text-on-surface-variant" style="margin-bottom:8px; display:block;">Select Fallback Printer</label>
        <select id="pos-fallback-printer-select" style="width:100%; height:44px; border-radius:8px; border:1px solid var(--color-outline-variant); padding:0 12px; background:var(--color-surface-container); color:var(--color-on-surface);">
          <!-- Populated dynamically -->
        </select>
      </div>
      <div style="display:flex; gap:12px;">
        <button id="btn-fallback-printer-cancel" class="btn btn-secondary" style="flex:1;">Skip KOT</button>
        <button id="btn-fallback-printer-confirm" class="btn btn-primary" style="flex:1;">Reroute &amp; Print</button>
      </div>
    </div>
  </div>

  <!-- Post-Kitchen Choice Modal -->
  <div id="pos-post-kitchen-modal" class="modal-overlay" style="display:none; z-index:9999;">
    <div class="modal-card" style="max-width:400px; text-align:center;">
      <span class="material-symbols-outlined" style="font-size:48px; color:#4BDCA1; margin-bottom:16px;">soup_kitchen</span>
      <h3 class="text-headline-sm text-on-surface" style="margin-bottom:8px;">Order Sent to Kitchen</h3>
      <p class="text-body-md text-on-surface-variant" style="margin-bottom:24px;">The tab has been saved and the unprinted items were sent to the kitchen. What's next?</p>
      
      <div style="display:flex; flex-direction:column; gap:12px;">
        <button id="btn-post-kitchen-settle" class="btn" style="background:#FFB703; color:#1E1200; font-weight:700; height:48px; border-radius:12px; border:none; display:flex; justify-content:center; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:20px;">payments</span> Settle Bill Now
        </button>
        <button id="btn-post-kitchen-pending" class="btn btn-secondary" style="background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:700; height:48px; border-radius:12px; display:flex; justify-content:center; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:20px;">receipt_long</span> Send to Pending Bills
        </button>
      </div>
    </div>
  </div>

  <!-- Pending Bills / Active Tabs Modal Drawer -->
  <div id="pos-pending-bills-modal-overlay" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:700px; width:95%; max-height:85vh; display:flex; flex-direction:column;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:24px; color:#4BDCA1;">receipt_long</span>
          <div>
            <h3 class="text-headline-sm">Active Pending Bills & Orders</h3>
            <p class="text-label-md text-on-surface-variant">Orders awaiting settlement or service fulfillment</p>
          </div>
        </div>
        <button class="btn-icon" id="btn-close-pending-bills-modal"><span class="material-symbols-outlined">close</span></button>
      </div>

      <div id="pos-pending-bills-list" style="flex:1; overflow-y:auto; display:flex; flex-direction:column; gap:12px; padding:4px 0;">
        <!-- Populated dynamically -->
      </div>
    </div>
  </div>

  <!-- Held Orders Drawer / Modal -->
  <div id="pos-held-modal-overlay" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:540px; width:95%; max-height:85vh; display:flex; flex-direction:column;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined text-primary" style="font-size:24px;">pause_circle</span>
          <h3 class="text-headline-sm">Held / Paused Orders</h3>
        </div>
        <button class="btn-icon" id="btn-close-held-modal"><span class="material-symbols-outlined">close</span></button>
      </div>

      <div id="pos-held-orders-list" style="flex:1; overflow-y:auto; display:flex; flex-direction:column; gap:12px; padding:4px 0;">
        <!-- Populated dynamically -->
      </div>
    </div>
  </div>

  <!-- Switch Table Modal -->
  <div id="pos-table-modal-overlay" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:420px; width:90%;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
        <h3 class="text-headline-sm">Select Active Table</h3>
        <button class="btn-icon" id="btn-close-table-modal"><span class="material-symbols-outlined">close</span></button>
      </div>
      <p class="text-body-sm text-on-surface-variant mb-4">Draft carts are auto-saved per table.</p>
      
      <div id="pos-table-grid" style="display:grid; grid-template-columns:repeat(3, 1fr); gap:10px; margin-bottom:16px;">
        <!-- Populated dynamically -->
      </div>
    </div>
  </div>

  <!-- Scan Barcode Modal -->
  <div id="pos-scanner-modal-overlay" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:480px; width:95%;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined text-primary" style="font-size:24px;">qr_code_scanner</span>
          <h3 class="text-headline-sm">Scan Barcode / SKU</h3>
        </div>
        <button class="btn-icon" id="btn-close-scanner-modal"><span class="material-symbols-outlined">close</span></button>
      </div>

      <form id="pos-manual-barcode-form" style="display:flex; flex-direction:column; gap:16px; margin-bottom:20px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Enter / Scan Barcode SKU</label>
          <div style="display:flex; gap:8px;">
            <div style="position:relative; flex:1;">
              <span class="material-symbols-outlined" style="position:absolute; left:12px; top:50%; transform:translateY(-50%); color:var(--color-on-surface-variant); font-size:18px;">barcode</span>
              <input type="text" id="pos-scanner-manual-input" class="input" placeholder="e.g. BAR-001-IPA" style="padding-left:38px; font-family:var(--font-mono);">
            </div>
            <button type="submit" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">Add to Cart</button>
          </div>
        </div>
      </form>

      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <span class="text-body-sm font-bold text-on-surface flex align-center gap-1">
            <span class="material-symbols-outlined" style="font-size:18px;">photo_camera</span> Camera Scanner
          </span>
          <button id="btn-toggle-camera-scanner" class="btn btn-secondary btn-sm" style="font-size:12px;">
            Start Camera
          </button>
        </div>

        <div id="camera-viewfinder-container" style="display:none;">
          <div class="scanner-viewfinder">
            <video id="camera-scanner-video" autoplay playsinline muted></video>
            <div class="scanner-laser"></div>
            <div class="scanner-guide-box"></div>
          </div>
          <p class="text-label-md text-on-surface-variant text-center mt-2">Align the product barcode within the frame</p>
        </div>
      </div>
    </div>
  </div>

  <!-- Order Note Modal -->
  <div id="pos-note-modal" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:440px; width:95%;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined text-primary" style="font-size:22px;">edit_note</span>
          <h3 class="text-headline-sm">Add Order Note</h3>
        </div>
        <button class="btn-icon pos-close-modal" data-modal="pos-note-modal"><span class="material-symbols-outlined">close</span></button>
      </div>
      <p class="text-body-sm text-on-surface-variant mb-3">This note will be visible to the kitchen staff on the ticket.</p>
      <textarea id="pos-note-textarea" data-gramm="false" data-gramm_editor="false" spellcheck="false" class="input" rows="4" placeholder="e.g. Customer has a peanut allergy. No sesame oil." style="width:100%; resize:vertical; font-size:14px;"></textarea>
      <div style="display:flex; gap:10px; margin-top:16px;">
        <button class="btn btn-secondary btn-full pos-close-modal" data-modal="pos-note-modal">Cancel</button>
        <button id="pos-save-note-btn" class="btn btn-primary btn-full" style="background:#FFB703; color:#412d00; font-weight:700;">Save Note</button>
      </div>
    </div>
  </div>

  <!-- Customer Info Modal -->
  <div id="pos-customer-modal" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:440px; width:95%;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined text-primary" style="font-size:22px;">person_add</span>
          <h3 class="text-headline-sm">Customer Info</h3>
        </div>
        <button class="btn-icon pos-close-modal" data-modal="pos-customer-modal"><span class="material-symbols-outlined">close</span></button>
      </div>
      <div style="display:flex; flex-direction:column; gap:12px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Customer Name</label>
          <input id="pos-customer-name" data-gramm="false" data-gramm_editor="false" spellcheck="false" type="text" class="input" placeholder="e.g. John Adeyemi" style="width:100%;">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Phone Number</label>
          <input id="pos-customer-phone" type="tel" class="input" placeholder="e.g. +234 801 234 5678" style="width:100%;">
        </div>
      </div>
      <div style="display:flex; gap:10px; margin-top:16px;">
        <button class="btn btn-secondary btn-full pos-close-modal" data-modal="pos-customer-modal">Cancel</button>
        <button id="pos-save-customer-btn" class="btn btn-primary btn-full" style="background:#FFB703; color:#412d00; font-weight:700;">Attach to Order</button>
      </div>
    </div>
  </div>

  <!-- Discount Modal -->
  <div id="pos-discount-modal" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:380px; width:95%;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:22px; color:#4BDCA1;">sell</span>
          <h3 class="text-headline-sm">Apply Discount</h3>
        </div>
        <button class="btn-icon pos-close-modal" data-modal="pos-discount-modal"><span class="material-symbols-outlined">close</span></button>
      </div>
      <div id="pos-discount-items-container" style="max-height: 400px; overflow-y: auto; margin-bottom: 16px; display:flex; flex-direction:column; gap:8px;">
        <!-- Dynamic item discount rows -->
      </div>
      <div style="display:flex; gap:10px; margin-top:16px;">
        <button class="btn btn-secondary btn-full pos-close-modal" data-modal="pos-discount-modal">Cancel</button>
        <button id="pos-apply-discount-btn" class="btn btn-primary btn-full" style="background:#4BDCA1; color:#0d1f17; font-weight:700;">Apply Discount</button>
      </div>
    </div>
  </div>

  <!-- Extra Charges & Delivery Fees Modal -->
  <div id="pos-extra-charges-modal" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:460px; width:95%;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:22px; color:#FFB703;">local_shipping</span>
          <h3 class="text-headline-sm" style="margin:0; font-size:17px; font-weight:800;">Extra Charges & Delivery</h3>
        </div>
        <button class="btn-icon pos-close-modal" data-modal="pos-extra-charges-modal"><span class="material-symbols-outlined">close</span></button>
      </div>

      <!-- Quick Preset Selector & Chips -->
      <div style="margin-bottom:16px;">
        <div style="font-size:11px; font-weight:700; text-transform:uppercase; color:var(--color-on-surface-variant); margin-bottom:8px; letter-spacing:0.5px;">Quick Add (Delivery &amp; Charges)</div>
        <select id="pos-charges-preset-select" class="form-input" style="width:100%; height:38px; border-radius:8px; margin-bottom:10px; font-size:13px; font-weight:600; cursor:pointer; display:none;">
          <option value="">Select a delivery / charge preset to quick-add...</option>
        </select>
        <div id="pos-charges-presets-list" style="display:flex; flex-wrap:wrap; gap:8px;">
          <!-- Dynamically populated from settings -->
        </div>
      </div>

      <!-- Custom Surcharge / Fee Form -->
      <div style="background:var(--color-surface-container); border-radius:12px; padding:12px; margin-bottom:16px; border:1px solid var(--color-surface-container-high);">
        <div style="font-size:11px; font-weight:700; text-transform:uppercase; color:var(--color-on-surface-variant); margin-bottom:8px; letter-spacing:0.5px;">Add Custom Fee / Material</div>
        <div style="display:grid; grid-template-columns:1fr 105px auto; gap:8px; align-items:center;">
          <input type="text" id="pos-custom-charge-name" class="input" placeholder="e.g. Express Rider, Foil Bowl" style="font-size:13px; height:38px;" />
          <input type="number" id="pos-custom-charge-amount" class="input" placeholder="Amount" min="0" step="50" style="font-size:13px; height:38px;" />
          <button id="pos-add-custom-charge-btn" class="btn btn-primary" style="height:38px; padding:0 14px; background:#FFB703; color:#1E1200; font-weight:800; font-size:12px; cursor:pointer;">+ Add</button>
        </div>
      </div>

      <!-- Active Charges on this Order -->
      <div>
        <div style="font-size:11px; font-weight:700; text-transform:uppercase; color:var(--color-on-surface-variant); margin-bottom:8px; letter-spacing:0.5px;">Applied to this Order</div>
        <div id="pos-active-charges-list" style="max-height:160px; overflow-y:auto; display:flex; flex-direction:column; gap:6px;">
          <!-- Dynamic active list -->
        </div>
      </div>

      <div style="display:flex; gap:10px; margin-top:18px;">
        <button class="btn btn-primary btn-full pos-close-modal" data-modal="pos-extra-charges-modal" style="background:#FFB703; color:#1E1200; font-weight:800; height:44px; border-radius:12px; cursor:pointer;">Done</button>
      </div>
    </div>
  </div>

  <!-- Fast Server Switcher & Shift Clock-Out Modal -->
  <div id="pos-server-switcher-modal" class="modal-overlay" style="display:none; position:fixed; inset:0; background:transparent; z-index:999;">
    <div class="modal-card" id="pos-server-switcher-card" style="position:absolute; max-width:440px; width:95%; background:var(--color-surface); border-radius:20px; padding:24px; border:1px solid var(--color-surface-container-high); box-shadow:0 10px 40px rgba(0,0,0,0.5);">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined text-primary" style="font-size:24px;">fingerprint</span>
          <div>
            <h3 class="text-headline-sm" style="font-size:18px;">Active Server & Shift</h3>
            <p class="text-body-sm text-on-surface-variant" style="font-size:12px;">Switch active cashier or log out</p>
          </div>
        </div>
        <button class="btn-icon" id="btn-close-server-modal"><span class="material-symbols-outlined">close</span></button>
      </div>

      <!-- Current Active Server Card -->
      <div id="pos-active-server-card" style="background:var(--color-surface-container); border-radius:14px; padding:14px 16px; margin-bottom:18px; border:1px solid var(--color-primary);">
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
          <div style="display:flex; align-items:center; gap:12px;">
            <div class="avatar avatar--md avatar--initials" style="background:rgba(255,183,3,0.18); color:var(--color-primary);" id="pos-current-server-avatar">${getInitials(activeServer.name)}</div>
            <div>
              <div style="font-weight:700; color:var(--color-on-surface); font-size:14px;" id="pos-current-server-name">${activeServer.name} <span class="chip chip--ready" style="font-size:9px; padding:1px 5px;">Active</span></div>
              <div class="text-label-md text-on-surface-variant" style="font-size:11px;" id="pos-current-server-sales">Role: ${activeServer.role} · Shift Sales: <strong class="text-primary">${formatCurrency(shiftSales)}</strong></div>
            </div>
          </div>
        </div>
        ${(() => {
      const isCash = staffStore.isCashHandler(activeServer?.id);
      // Last cash handler: one button only. Closing the shift IS the way out —
      // afterwards the only step left is the fingerprint scanner.
      if (isCash && isLastCashHandler(activeServer.id)) {
        return `
          <button id="btn-server-end-shift-audit" class="btn btn-primary btn-sm btn-full" style="border-radius:8px; font-size:13px; height:42px; background:#FFB703; color:#141210; font-weight:700; display:flex; align-items:center; justify-content:center; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:18px;">account_balance</span>
            Close Shift (Z-Report)
          </button>`;
      }
      return `
          <button id="btn-server-end-shift-audit" class="btn btn-primary btn-sm btn-full" style="border-radius:8px; font-size:13px; height:42px; background:#FFB703; color:#141210; font-weight:700; display:flex; align-items:center; justify-content:center; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:18px;">account_balance</span>
            ${isCash ? 'Audit & Close (Z-Report)' : 'My Shift Summary'}
          </button>`;
    })()}
        ${staffStore.isCashHandler(activeServer?.id) ? `
        <div style="margin-top:8px;">
          <button id="btn-server-set-float" class="btn btn-secondary btn-sm btn-full" style="border-radius:8px; font-size:11px; font-weight:600; display:flex; align-items:center; justify-content:center; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:15px;">payments</span>
            Set Opening Float (${auditStore.isFloatPending() ? 'Not set' : 'Current: ' + formatCurrency(auditStore.getOpeningFloat())})
          </button>
        </div>` : ''}
      </div>



    </div>
  </div>

  <!-- Custom Float Input Modal (Visible ONLY to Cash Handlers & Super Admins) -->
  <div id="pos-float-modal" class="modal-overlay" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.5); backdrop-filter:blur(3px); z-index:1060; align-items:center; justify-content:center; padding:16px;">
    <div class="modal-card" style="width:360px; max-width:92vw; background:var(--color-surface); border-radius:18px; padding:24px; border:1px solid var(--color-surface-container-high); box-shadow:0 12px 40px rgba(0,0,0,0.55);">
      <div style="display:flex; align-items:center; gap:10px; margin-bottom:12px;">
        <div style="width:38px; height:38px; border-radius:10px; background:rgba(255,183,3,0.18); display:flex; align-items:center; justify-content:center;">
          <span class="material-symbols-outlined" style="font-size:22px; color:#FFB703;">payments</span>
        </div>
        <div>
          <h3 class="text-headline-sm" style="margin:0; font-size:17px; font-weight:700;">Set Opening Float</h3>
          <span style="font-size:11px; color:var(--color-primary); font-weight:600;">Cash Handler / Admin Authorization</span>
        </div>
      </div>
      <p class="text-body-sm text-on-surface-variant" style="margin-bottom:16px;">Enter new opening float for this shift:</p>
      <input type="number" id="pos-float-input" class="input" style="width:100%; font-size:18px; font-family:var(--font-mono); font-weight:700; padding:12px; margin-bottom:20px;" placeholder="0.00" min="0" step="0.01">
      <div style="display:flex; gap:10px; justify-content:flex-end;">
        <button id="pos-float-cancel" class="btn btn-secondary btn-sm" style="min-width:85px;">Cancel</button>
        <button id="pos-float-confirm" class="btn btn-primary btn-sm" style="min-width:95px; background:#FFB703; color:#141210; font-weight:700;">Set Float</button>
      </div>
    </div>
  </div>

  <!-- Informational Notice for Non-Cash Handlers: Opening Float Pending -->
  <div id="pos-float-wait-modal" class="modal-overlay" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.5); backdrop-filter:blur(3px); z-index:1060; align-items:center; justify-content:center; padding:16px;">
    <div class="modal-card" style="width:380px; max-width:92vw; background:var(--color-surface); border-radius:20px; padding:28px 24px; border:1px solid var(--color-surface-container-high); box-shadow:0 16px 48px rgba(0,0,0,0.6); text-align:center;">
      <div style="width:60px; height:60px; border-radius:50%; background:rgba(255,183,3,0.15); display:flex; align-items:center; justify-content:center; margin:0 auto 16px;">
        <span class="material-symbols-outlined" style="font-size:32px; color:#FFB703;">lock_clock</span>
      </div>
      <h3 class="text-headline-sm" style="margin-bottom:10px; font-size:18px; font-weight:700; color:var(--color-on-surface);">Opening Float Required</h3>
      <p class="text-body-sm text-on-surface-variant" style="margin-bottom:22px; line-height:1.5;">
        Opening float has not been set for this shift yet.<br>
        Please <strong>meet your Cash Handler or Super Admin</strong> to set the opening float before orders can be placed.
      </p>
      <div style="display:flex; gap:10px; justify-content:center;">
        <button id="pos-float-wait-refresh" class="btn btn-primary btn-sm" style="min-width:160px; background:#FFB703; color:#141210; font-weight:700; display:flex; align-items:center; justify-content:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:18px;">sync</span> Check Float Status
        </button>
      </div>
    </div>
  </div>

  `;
}

function updateServerPill(el) {
  const pill = el.querySelector('#btn-pos-server-switcher');
  if (!pill) return;
  const activeServer = posStore.getServer();
  const shiftSales = staffStore.getStaffShiftSales(activeServer.id);

  pill.innerHTML = `
    <span class="avatar avatar--sm avatar--initials" style="width:24px; height:24px; font-size:10px; background:rgba(255,183,3,0.18); color:var(--color-primary);">${getInitials(activeServer.name)}</span>
    <span style="font-size:12px; color:var(--color-on-surface); font-weight:600;">${activeServer.name.split(' ')[0]}</span>
    <span class="chip" style="font-size:10px; padding:1px 6px; background:rgba(75,220,161,0.12); color:#4BDCA1; font-weight:700;">${formatCurrency(shiftSales)}</span>
  `;
}

function updateTableInfo(targetEl) {
  const container = targetEl || document;
  const curTable = posStore.getCurrentTable();
  const guests = posStore.getGuests();
  const infoEl = container.querySelector('#pos-header-table-info');
  const serverEl = container.querySelector('#pos-header-server-name');
  const isWalkInTable = String(curTable).startsWith('Walk-in');
  const activeServer = posStore.getServer();
  const orderType = posStore.getOrderType();

  if (infoEl) {
    if (orderType === 'DELIVERY') {
      infoEl.textContent = 'Delivery';
    } else if (orderType === 'WALK_IN' || isWalkInTable) {
      infoEl.textContent = 'Takeout';
    } else {
      // Use resolved table name from context (avoids showing UUID)
      const ctx = posStore.getTableContext();
      const displayName = (ctx.tableName && !ctx.tableName.match(/^Table [a-z0-9]{6,}$/i))
        ? ctx.tableName
        : getDisplayTableName(curTable, ctx.tableName);
      infoEl.textContent = `${displayName} • ${guests} Guest${guests !== 1 ? 's' : ''}`;
    }
  }
  if (serverEl) {
    serverEl.textContent = activeServer.name;
  }
}

function updateOrderTypeBadge(container = document) {
  if (!container || typeof container.querySelector !== 'function') {
    container = document;
  }
  const badge = container.querySelector('#pos-order-type-badge, [data-order-type-badge]');
  if (!badge) return;
  const currentOrderType = posStore.getOrderType();
  if (currentOrderType === 'DELIVERY') {
    badge.textContent = 'Delivery';
    badge.className = 'chip chip--delivery';
  } else if (currentOrderType === 'WALK_IN') {
    badge.textContent = 'Walk-in';
    badge.className = 'chip chip--walk-in';
  } else {
    badge.textContent = 'Dine-in';
    badge.className = 'chip chip--dine-in';
  }
  badge.style.background = '';
  badge.style.color = '';
  badge.style.border = '';
  badge.style.fontWeight = '800';
  badge.style.fontSize = '10px';
}

function updateOrderNumberDisplay(el) {
  const numEl = el.querySelector('#pos-order-number-display');
  if (numEl) {
    const settleData = posStore.getSettleData(posStore.getCurrentTable());
    const existingOrderId = posStore.state.editingOrderId || (settleData ? settleData.orderId : null);
    if (existingOrderId) {
      numEl.textContent = `#${toDisplayOrderNo(existingOrderId)}`;
    } else {
      numEl.textContent = `(New)`;
    }
  }
}

function updateHeldOrdersCount(el) {
  const count = posStore.getHeldCount();
  const label = el.querySelector('#pos-held-count-label');
  if (label) label.textContent = `Held Orders (${count})`;
}

function updatePendingBillsCount(el) {
  const count = posStore.getPendingBillsCount();
  const label = el.querySelector('#pos-pending-bills-count-label');
  if (label) label.textContent = `Pending Bills (${count})`;
}

function updateGridHighlights(el) {
  const grid = el.querySelector('#pos-items-grid');
  if (!grid) return;
  const cart = posStore.getCurrentCart();
  const cartIds = new Set(cart.map(c => String(c.item?.id)));

  // Include item quantities in the signature so switching tables or order types
  // refreshes both card highlight state and the on-card quantity controls.
  const idSignature = cart.map(c => `${c.item?.id}:${c.qty}`).sort().join('|');
  if (grid.dataset.cartIdSig === idSignature) return;
  grid.dataset.cartIdSig = idSignature;

  grid.querySelectorAll('[data-item-id]').forEach(card => {
    const itemId = card.dataset.itemId;
    if (!itemId) return;
    const isActive = cartIds.has(String(itemId));
    const wasActive = card.classList.contains('card--active');
    if (isActive !== wasActive || isActive) {
      updateCardDOM(el, itemId);
    }
  });
}

/**
 * Surgical DOM Update: Refreshes a single item card without re-rendering the full grid.
 * Fixes massive performance jank on low-end Android tablets.
 */
function updateCardDOM(el, id) {
  const card = el.querySelector(`[data-item-id="${id}"]`);
  if (!card) return;
  const item = inventoryStore.getById(id);
  if (!item) return;

  const cart = posStore.getCurrentCart();
  const inCart = cart.find(c => String(c.item?.id) === String(id));
  const isOutOfStock = item.quantity <= 0;

  if (inCart) card.classList.add('card--active');
  else card.classList.remove('card--active');

  const setDisplayVal = (targetEl, val) => {
    if (!targetEl) return;
    if (targetEl.tagName === 'INPUT') {
      if (document.activeElement !== targetEl) {
        targetEl.value = val;
      }
    } else {
      targetEl.textContent = val;
    }
  };

  if (card.classList.contains('list-item')) {
    const qtyDisplay = card.querySelector('.qty-display');
    const plusBtn = card.querySelector('.pos-inc-btn');
    setDisplayVal(qtyDisplay, inCart ? inCart.qty : '0');
    if (plusBtn) {
      if (isOutOfStock || (inCart && inCart.qty >= item.quantity)) {
        plusBtn.disabled = true;
        plusBtn.style.opacity = '0.4';
      } else {
        plusBtn.disabled = false;
        plusBtn.style.opacity = '1';
      }
    }
  } else {
    const outBtn = card.querySelector('.pos-out-btn');
    const addBtn = card.querySelector('.pos-add-btn');
    const qtyCounter = card.querySelector('.qty-counter');
    const qtyDisplay = card.querySelector('.qty-display');
    const plusBtn = card.querySelector('.pos-inc-btn');

    if (isOutOfStock) {
      if (outBtn) outBtn.style.display = 'block';
      if (addBtn) addBtn.style.display = 'none';
      if (qtyCounter) qtyCounter.style.display = 'none';
    } else if (inCart) {
      if (outBtn) outBtn.style.display = 'none';
      if (addBtn) addBtn.style.display = 'none';
      if (qtyCounter) qtyCounter.style.display = 'flex';
      setDisplayVal(qtyDisplay, inCart.qty);
      if (plusBtn) {
        if (inCart.qty >= item.quantity) {
          plusBtn.disabled = true;
          plusBtn.style.opacity = '0.4';
        } else {
          plusBtn.disabled = false;
          plusBtn.style.opacity = '1';
        }
      }
    } else {
      if (outBtn) outBtn.style.display = 'none';
      if (qtyCounter) qtyCounter.style.display = 'none';
      if (addBtn) addBtn.style.display = 'block';
      setDisplayVal(qtyDisplay, '1');
    }
  }
}

function renderGrid(el) {
  const grid = el.querySelector('#pos-items-grid');
  if (!grid) return;

  const items = getFilteredItems();
  const cart = posStore.getCurrentCart();
  const cartMap = new Map(cart.map(c => [c.item?.id, c]));

  if (items.length === 0) {
    grid.innerHTML = searchQuery
      ? `<div class="empty-state" style="grid-column:1 / -1;"><span class="material-symbols-outlined">search_off</span><p>No items match "${searchQuery}"</p></div>`
      : '<div class="empty-state" style="grid-column:1 / -1;"><span class="material-symbols-outlined">restaurant</span><p>No items found in this category.</p></div>';
    return;
  }

  // ── In search mode, compute match count for the header badge ───────────
  let matchCount = 0;
  if (searchQuery) {
    const q = searchQuery;
    const allItems = inventoryStore.getByWorkspace();
    matchCount = allItems.filter(i =>
      (i.name || '').toLowerCase().includes(q) ||
      (i.sku || '').toLowerCase().includes(q)
    ).length;
    // Update match count in section header
    const catLabel = el.querySelector('#pos-active-cat');
    if (catLabel) {
      catLabel.innerHTML = `Search Results <span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:20px;background:rgba(255,183,3,0.18);color:#FFB703;font-size:12px;font-weight:700;margin-left:8px;vertical-align:middle;">"${searchQuery}" · ${matchCount} found</span>`;
    }
  }

  // ── Render Mode Branching ─────────────────────────────────────────────
  if (catalogViewMode === 'list') {
    grid.style.display = 'flex';
    grid.style.flexDirection = 'column';
    grid.style.gap = '8px';

    grid.innerHTML = items.map((item, idx) => {
      const divider = (searchQuery && matchCount > 0 && idx === matchCount)
        ? `<div style="display:flex;align-items:center;gap:12px;margin:8px 0 4px;opacity:0.5;">
             <div style="flex:1;height:1px;background:var(--color-outline);"></div>
             <span style="font-size:11px;color:var(--color-on-surface-variant);font-weight:600;white-space:nowrap;letter-spacing:0.04em;">OTHER ITEMS</span>
             <div style="flex:1;height:1px;background:var(--color-outline);"></div>
           </div>`
        : '';

      const inCart = cartMap.get(item.id);
      const isOutOfStock = item.quantity <= 0;
      const isLowStock = item.quantity > 0 && item.quantity <= (item.minThreshold || 6);
      const uomDisplay = (item.uom || 'pcs').toUpperCase();

      return `${divider}
        <div class="list-item ${inCart ? 'card--active' : ''}" data-item-id="${item.id}" style="display:flex; justify-content:space-between; align-items:center; padding: 12px; background:var(--color-surface); border-radius: 8px; border:none; ${isOutOfStock ? 'opacity:0.5; filter:grayscale(0.8);' : ''}">
          <div style="flex:1; display:flex; flex-direction:column; justify-content:center;">
            <div style="font-weight:600; font-size:15px; color:var(--color-on-surface); display:flex; align-items:center; gap:6px;">
              ${item.name}
              ${isOutOfStock ? `<span class="stock-badge stock-badge--out" style="font-size:9px; padding:2px 6px;">OUT OF STOCK</span>` : isLowStock ? `<span class="stock-badge stock-badge--low" style="font-size:9px; padding:2px 6px;">LOW: ${item.quantity} ${uomDisplay}</span>` : `<span class="stock-badge stock-badge--standard" style="font-size:9px; padding:2px 6px;">${item.quantity} ${uomDisplay}</span>`}
            </div>
            <div style="font-size:12px; color:var(--color-on-surface-variant);">${item.sku || ''}</div>
          </div>
          
          <div style="font-weight:700; color:var(--color-primary); width: 80px; text-align:right; margin-right:16px;">${formatCurrency(item.sellingPrice || item.price || 0)}</div>
          
          <div class="qty-controller" style="display:flex; align-items:center; gap:8px; background:var(--color-surface-container-high); border-radius:99px; padding:4px;">
            <button type="button" class="qty-counter__btn qty-counter__btn--minus pos-dec-btn" data-id="${item.id}" ${isOutOfStock ? 'disabled' : ''} style="width:28px;height:28px;border-radius:50%;border:none;display:flex;align-items:center;justify-content:center;cursor:pointer;"><span class="material-symbols-outlined" style="font-size:16px;">remove</span></button>
            <input type="number" min="1" max="${item.quantity}" class="qty-display pos-qty-input" data-id="${item.id}" value="${inCart ? inCart.qty : 1}" style="width:36px; height:28px; text-align:center; font-weight:800; font-size:14px; background:transparent; border:none; color:var(--color-on-surface); outline:none; -moz-appearance:textfield;" />
            <button type="button" class="qty-counter__btn qty-counter__btn--plus pos-inc-btn" data-id="${item.id}" ${isOutOfStock || (inCart && inCart.qty >= item.quantity) ? 'disabled style="opacity:0.4;"' : ''} style="width:28px;height:28px;border-radius:50%;border:none;display:flex;align-items:center;justify-content:center;cursor:pointer;"><span class="material-symbols-outlined" style="font-size:16px;">add</span></button>
          </div>
        </div>`;
    }).join('');
  } else {
    // ── Grid mode (Default)
    grid.style.display = 'grid';
    grid.style.flexDirection = '';
    grid.style.gap = '';

    grid.innerHTML = items.map((item, idx) => {
      // ── Search mode: insert divider between matched and unmatched ───────
      const divider = (searchQuery && matchCount > 0 && idx === matchCount)
        ? `<div style="grid-column:1/-1;display:flex;align-items:center;gap:12px;margin:8px 0 4px;opacity:0.5;">
           <div style="flex:1;height:1px;background:var(--color-outline);"></div>
           <span style="font-size:11px;color:var(--color-on-surface-variant);font-weight:600;white-space:nowrap;letter-spacing:0.04em;">OTHER ITEMS</span>
           <div style="flex:1;height:1px;background:var(--color-outline);"></div>
         </div>`
        : '';

      const inCart = cartMap.get(item.id);
      // Zero OR negative stock is out of stock — never render a negative count.
      const isOutOfStock = item.quantity <= 0;
      const isLowStock = item.quantity > 0 && item.quantity <= (item.minThreshold || 6);
      const uomDisplay = (item.uom || 'pcs').toUpperCase();

      // ── Workspace / Product-group awareness ─────────────────────────────
      const productGroup = (item.productGroup || item.product_group || item.entity || '').toUpperCase();
      const isExclusive = productGroup === 'EXCLUSIVE';
      const wsChipConfig = {
        RESTAURANT: { label: 'Restaurant', color: '#4BDCA1', bg: 'rgba(75,220,161,0.14)', border: 'rgba(75,220,161,0.35)', icon: 'restaurant' },
        BAR_GRILL: { label: 'Bar & Grill', color: '#FFB703', bg: 'rgba(255,184,3,0.14)', border: 'rgba(255,184,3,0.35)', icon: 'local_bar' },
        EXCLUSIVE: { label: 'Exclusive', color: '#EF4444', bg: 'rgba(239,68,68,0.14)', border: 'rgba(239,68,68,0.35)', icon: 'stars' },
      };
      const wsChip = wsChipConfig[productGroup];

      return `${divider}
      <div class="card pos-item-card ${inCart ? 'card--active' : ''}" data-item-id="${item.id}" style="display:flex; flex-direction:column; gap:12px; position:relative; min-width:0; width:100%; max-width:100%; overflow:hidden; box-sizing:border-box; ${isOutOfStock ? 'opacity:0.5; filter:grayscale(0.8);' : ''}">
        
        <!-- Product Thumbnail & Badges -->
        <div class="pos-item-thumb">
          <img src="${resolveItemImage(item.image, item.name)}" ${imgErrorHandler(item.name)} loading="lazy" decoding="async" style="width:100%;height:100%;object-fit:cover;" />
          
          <!-- Out of Stock Badge Overlay -->
          ${isOutOfStock ? `
            <div style="position:absolute; inset:0; background:rgba(0,0,0,0.75); display:flex; align-items:center; justify-content:center; z-index:2;">
              <span class="stock-badge stock-badge--out" style="font-size:11px; letter-spacing:0.05em; padding:4px 12px;">OUT OF STOCK</span>
            </div>
          ` : isLowStock ? `
            <div style="position:absolute; top:8px; left:8px; z-index:2;">
              <span class="stock-badge stock-badge--low">
                LOW: ${item.quantity} ${uomDisplay}
              </span>
            </div>
          ` : `
            <div style="position:absolute; top:8px; left:8px; z-index:2;">
              <span class="stock-badge stock-badge--standard">
                ${item.quantity} ${uomDisplay}
              </span>
            </div>
          `}
          
          <!-- SKU Badge -->
          ${item.sku ? `
            <div style="position:absolute; bottom:6px; right:6px; z-index:2;">
              <span class="stock-badge stock-badge--sku">
                ${item.sku}
              </span>
            </div>
          ` : ''}

          <!-- EXCLUSIVE Kitchen badge (top-right, above SKU) -->
          ${isExclusive ? `
            <div style="position:absolute; top:6px; right:6px; z-index:3;">
              <span style="display:inline-flex; align-items:center; gap:2px; padding:2px 6px; border-radius:4px; font-size:9px; font-weight:900; letter-spacing:0.06em; text-transform:uppercase; background:rgba(239,68,68,0.85); color:#fff; border:1px solid rgba(239,68,68,0.5); backdrop-filter:blur(4px);">
                <span class="material-symbols-outlined" style="font-size:10px;">stars</span> EXCL
              </span>
            </div>
          ` : ''}
        </div>

        <!-- Details -->
        <div class="pos-item-details" style="min-width:0; width:100%; max-width:100%; overflow:hidden;">
          <div class="text-body-sm pos-item-title" style="font-weight:600;">${item.name}</div>
          ${wsChip && (activeCategory === 'All Items' || searchQuery) ? `
            <div style="margin-top:3px;">
              <span class="ws-scope-pill ${productGroup === 'RESTAURANT' ? 'ws-scope-pill--restaurant' : (productGroup === 'BAR_GRILL' ? 'ws-scope-pill--bar' : '')}" style="display:inline-flex; align-items:center; gap:3px; padding:1px 6px; border-radius:3px; font-size:9px; font-weight:700; letter-spacing:0.04em; text-transform:uppercase; background:${wsChip.bg}; color:${wsChip.color}; border:1px solid ${wsChip.border}; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                <span class="material-symbols-outlined" style="font-size:10px;">${wsChip.icon}</span>${wsChip.label}
              </span>
            </div>
          ` : ''}
          <div class="text-price text-primary mt-1 pos-item-price">${formatCurrency(item.sellingPrice || item.price || 0)}</div>
        </div>

        <!-- Add Button / Qty Stepper -->
        <div style="margin-top:auto; min-width:0; width:100%;" class="card-bottom-actions">
          <button class="btn btn-secondary btn-full pos-out-btn" disabled style="display:${isOutOfStock ? 'block' : 'none'}; opacity:0.4; cursor:not-allowed; font-size:13px;">Add to Order</button>
          <div class="qty-counter" style="width:100%; justify-content:space-between; display:${(!isOutOfStock && inCart) ? 'flex' : 'none'};">
             <button class="qty-counter__btn qty-counter__btn--minus pos-dec-btn" data-id="${item.id}">-</button>
             <input type="number" min="1" max="${item.quantity}" class="qty-counter__input qty-display pos-qty-input" data-id="${item.id}" value="${inCart ? inCart.qty : 1}" />
             <button class="qty-counter__btn qty-counter__btn--plus pos-inc-btn" data-id="${item.id}" ${inCart && inCart.qty >= item.quantity ? 'disabled style="opacity:0.4;"' : ''}>+</button>
          </div>
          <button class="btn btn-secondary btn-full pos-add-btn" data-id="${item.id}" style="display:${(!isOutOfStock && !inCart) ? 'block' : 'none'};">Add to Order</button>
        </div>
      </div>
    `;
    }).join('');
  }
}

function buildCartRenderSignature(curTable, cart, hasOpenTab) {
  const itemSig = cart.map(c => {
    const unitPrice = c.item?.sellingPrice ?? c.item?.price ?? 0;
    return [
      c.item?.id ?? '',
      c.item?.name ?? '',
      c.qty ?? 0,
      unitPrice,
      c.notes ?? '',
      c.discount ?? 0,
      c.item?.quantity ?? '',
      c.kitchen_status ?? ''
    ].join('\u001f');
  }).join('\u001e');

  const state = posStore.getState();
  const server = posStore.getServer();
  return [
    curTable,
    state.editingOrderId || '',
    posStore.getOrderType(),
    posStore.getCartStatus(curTable),
    itemSig,
    lastScannedItemId || '',
    selectedPaymentMethod || '',
    orderNote || '',
    customerInfo?.name || '',
    currentWorkspace || '',
    auditStore.isShiftOpen() ? '1' : '0',
    canUserSetOpeningFloat(server?.id) ? '1' : '0',
    server?.id || '',
    settingsStore.getTaxRate(),
    settingsStore.isTaxInclusive() ? '1' : '0',
    hasOpenTab ? '1' : '0'
  ].join('\u001d');
}

function renderCart(targetEl) {
  const container = targetEl || document.getElementById('pos-cart') || document;
  const list = container.querySelector('#pos-cart-list');
  const footer = container.querySelector('#pos-cart-footer');
  if (!list || !footer) return;

  // Keep the "Order #" header in sync with the store (fresh number after settle/send)
  updateOrderNumberDisplay(container);

  const cart = posStore.getCurrentCart();
  const curTable = posStore.getCurrentTable();
  const hasOpenTab = posStore.getState().openTabs?.[curTable]?.length > 0;

  // posStore notifies on every cart click, and several callers also render
  // directly. A signature on the list node (which is replaced when the whole
  // screen re-renders) makes duplicate renders a no-op without hiding genuine
  // state changes.
  const renderSignature = buildCartRenderSignature(curTable, cart, hasOpenTab);
  if (list.dataset.posRenderSig === renderSignature) return;

  if (cart.length === 0) {
    // Reset tip and amount but do NOT auto-select a payment method.
    // Staff must always choose manually before checkout.
    selectedPaymentMethod = null;
    amountPaid = null;
    calculatedTip = 0;

    list.innerHTML = '<div class="empty-state" style="padding:32px 0;"><span class="material-symbols-outlined" style="font-size:40px;">shopping_cart</span><p style="font-size:14px;margin-top:8px;">Cart is empty for this table.</p></div>';
    footer.innerHTML = `
      <!-- Order Type Toggle -->
      ${renderOrderTypeToggle()}
      <button class="btn btn-primary btn-full" disabled style="opacity:0.5;cursor:not-allowed;height:52px;">No Items in Cart</button>
      ${hasOpenTab ? `<button id="pos-settle-bill-btn" class="btn btn-secondary btn-full" style="margin-top:8px; color:#FFB703; border-color:rgba(255,184,0,0.4);"><span class="material-symbols-outlined" style="font-size:18px;">receipt_long</span> Settle Open Bill</button>` : ''}
    `;
    bindFooterEvents(footer, container);
    triggerDirectPoleDisplay("0.00");
    // Recompute after clearing the payment/tip selection so the next duplicate
    // render for the same empty cart is a no-op.
    list.dataset.posRenderSig = buildCartRenderSignature(curTable, cart, hasOpenTab);
    return;
  }

  list.innerHTML = cart.map(c => {
    const itemPrice = c.item.sellingPrice || c.item.price || 0;
    const isHighlighted = lastScannedItemId === c.item.id;
    const itemDiscount = c.discount || 0;
    return `
      <div class="cart-entry-card ${isHighlighted ? 'cart-item--highlight' : ''}">
        <div style="display:flex; align-items:center; gap:12px;">
          <input type="number" min="1" max="${c.item.quantity || 9999}" class="cart-entry-card__qty pos-cart-qty-input" data-id="${c.item.id}" value="${c.qty}" title="Click or tap to edit quantity" />
          <div>
            <div class="cart-entry-card__name">${c.item.name}</div>
            ${c.notes ? `<div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">${c.notes}</div>` : ''}
            ${itemDiscount > 0 ? `<div style="font-size:11px; color:var(--color-error); margin-top:2px; font-weight:700;">Discount: -${formatCurrency(itemDiscount)}</div>` : ''}
          </div>
        </div>
        <div class="cart-entry-card__price">
          ${itemDiscount > 0 ? `<div style="font-size:10px; text-decoration:line-through; color:var(--color-on-surface-variant); margin-bottom:2px;">${formatCurrency(itemPrice * c.qty)}</div>` : ''}
          <div>${formatCurrency((itemPrice * c.qty) - itemDiscount)}</div>
        </div>
      </div>
    `;
  }).join('');

  if (lastScannedItemId) {
    setTimeout(() => { lastScannedItemId = null; }, 1000);
  }

  const taxRate = settingsStore.getTaxRate();
  const taxInclusive = settingsStore.isTaxInclusive();
  const extraCharges = posStore.getExtraCharges(curTable);
  const totals = (typeof window.calculateCartTotals === 'function')
    ? window.calculateCartTotals(cart, null, taxRate, taxInclusive, extraCharges)
    : null;
  const subtotal = totals ? totals.subtotal : cart.reduce((sum, c) => sum + ((c.item?.sellingPrice || c.item?.price || 0) * c.qty), 0);
  const discountAmount = totals ? totals.discountAmount : cart.reduce((sum, c) => sum + (c.discount || 0), 0);
  const discounted = totals ? totals.taxableSubtotal : (subtotal - discountAmount);
  const tax = totals ? totals.tax : (taxInclusive ? 0 : Number((discounted * (taxRate / 100)).toFixed(2)));
  const extraChargesTotal = totals ? totals.extraChargesTotal : extraCharges.reduce((sum, c) => sum + (Number(c.amount) || 0), 0);
  const total = totals ? totals.total : Number((discounted + tax + extraChargesTotal).toFixed(2));

  // Direct hardware pole display update for local EPOS station
  const pStr = total > 0 ? total.toFixed(2) : (cart.length === 0 ? "0.00" : String(total || "0.00"));
  triggerDirectPoleDisplay(pStr);

  if (amountPaid === null || amountPaid < total) {
    amountPaid = total;
  }
  calculatedTip = Math.max(0, Number((amountPaid - total).toFixed(2)));

  let cartStatus = posStore.getCartStatus(curTable);
  const orderType = posStore.getOrderType();
  const isWalkIn = orderType === 'WALK_IN';
  const isDelivery = orderType === 'DELIVERY';
  const isDirectCheckout = isWalkIn || isDelivery;

  if (isDirectCheckout) {
    cartStatus = 'new';
  }

  // Order meta badges (note, customer, discount active, extra charges)
  const metaBadges = [
    orderNote ? `<span class="chip" style="background:rgba(255,184,0,0.15); color:#FFB703; font-size:10px; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; border:none;" title="${orderNote}">📝 ${orderNote.slice(0, 24)}${orderNote.length > 24 ? '…' : ''}</span>` : '',
    customerInfo.name ? `<span class="chip" style="background:rgba(74,207,142,0.15); color:#4ACF8E; font-size:10px; border:none;">👤 ${customerInfo.name}</span>` : '',
    discountAmount > 0 ? `<span class="chip" style="background:rgba(147,0,10,0.2); color:var(--color-error); font-size:10px; border:none;">🏷 -${formatCurrency(discountAmount)}</span>` : '',
    extraChargesTotal > 0 ? `<span class="chip" style="background:rgba(74,207,142,0.15); color:#4ACF8E; font-size:10px; border:none;">🛵 +${formatCurrency(extraChargesTotal)}</span>` : '',
  ].filter(Boolean).join('');

  const disabledStyle = !selectedPaymentMethod ? 'opacity:0.5; cursor:not-allowed; filter:grayscale(0.5);' : 'cursor:pointer;';

  let primaryCta = '';

  // ── Workspace Guard: Block order creation in "All" (consolidated) view ──
  const isAllWorkspaceView = !currentWorkspace || currentWorkspace === '' || currentWorkspace === 'ALL';
  if (isAllWorkspaceView) {
    primaryCta = `
      <div style="
        background: rgba(239,68,68,0.12);
        border: 1.5px solid rgba(239,68,68,0.4);
        border-radius: 14px;
        padding: 14px 16px;
        display: flex;
        align-items: center;
        gap: 12px;
        margin-top: 4px;
      ">
        <span class="material-symbols-outlined" style="font-size:24px; color:#EF4444; flex-shrink:0;">warning</span>
        <div>
          <div style="font-size:13px; font-weight:800; color:#EF4444; margin-bottom:2px;">Orders disabled in "All" view</div>
          <div style="font-size:11px; color:var(--color-on-surface-variant); line-height:1.4;">Switch to a specific workspace (Restaurant or Bar &amp; Grill) before placing an order.</div>
        </div>
      </div>`;
  } else if (canUserSetOpeningFloat(posStore.getServer()?.id) && !auditStore.isShiftOpen()) {
    primaryCta = `
      <button class="btn btn-full" id="pos-shift-closed-btn" style="
        height: 52px;
        font-size: 14px;
        background: rgba(239, 68, 68, 0.15);
        color: #EF4444;
        border: 1.5px solid rgba(239, 68, 68, 0.4);
        font-weight: 800;
        border-radius: 16px;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        cursor: pointer;
      ">
        <span class="material-symbols-outlined" style="font-size:20px;">lock_clock</span>
        Shift Closed — Set Opening Float to Order
      </button>`;
  } else if (isDirectCheckout && cartStatus === 'new') {
    const ctaLabel = isDelivery ? 'Checkout (Delivery)' : 'Checkout';
    primaryCta = `<button class="btn btn-full" id="pos-place-order" style="height:52px; font-size:15px; background:#FFB703; color:#1E1200; font-weight:800; border-radius:16px; border:none; box-shadow:0 4px 14px rgba(255,183,3,0.25); display:flex; align-items:center; justify-content:center; gap:8px; ${disabledStyle}" title="${!selectedPaymentMethod ? 'Please select a payment method first' : ''}">
           <span class="material-symbols-outlined" style="font-size:20px;">${isDelivery ? 'local_shipping' : 'shopping_cart_checkout'}</span> ${ctaLabel}
         </button>`;
  } else if (isDirectCheckout && cartStatus === 'dispatched') {
    primaryCta = `<button class="btn btn-full" id="pos-place-order" style="height:52px; font-size:15px; background:#4ACF8E; color:#043A2B; font-weight:800; border-radius:16px; border:none; box-shadow:0 4px 14px rgba(74,207,142,0.25); display:flex; align-items:center; justify-content:center; gap:8px; ${disabledStyle}" title="${!selectedPaymentMethod ? 'Please select a payment method first' : ''}">
           <span class="material-symbols-outlined" style="font-size:20px;">payments</span> Process Payment ${formatCurrency(total)}
         </button>`;
  } else if (!isDirectCheckout && cartStatus === 'dirty') {
    primaryCta = `<button class="btn btn-full" id="pos-place-order" style="height:52px; font-size:15px; background:#FFB703; color:#1E1200; font-weight:800; border-radius:16px; border:none; box-shadow:0 4px 14px rgba(255,183,3,0.25); display:flex; align-items:center; justify-content:center; gap:8px; cursor:pointer;">
           <span class="material-symbols-outlined" style="font-size:20px;">update</span> Update Tab &amp; Send to Kitchen
         </button>`;
  } else if (!isDirectCheckout && cartStatus === 'dispatched') {
    primaryCta = `<button class="btn btn-full" id="pos-place-order" style="height:52px; font-size:15px; background:#4ACF8E; color:#043A2B; font-weight:800; border-radius:16px; border:none; box-shadow:0 4px 14px rgba(74,207,142,0.25); display:flex; align-items:center; justify-content:center; gap:8px; ${disabledStyle}" title="${!selectedPaymentMethod ? 'Please select a payment method first' : ''}">
           <span class="material-symbols-outlined" style="font-size:20px;">payments</span> Settle Bill ${formatCurrency(total)}
         </button>`;
  } else {
    primaryCta = `<button class="btn btn-full" id="pos-place-order" style="height:52px; font-size:15px; background:#FFB703; color:#1E1200; font-weight:800; border-radius:16px; border:none; box-shadow:0 4px 14px rgba(255,183,3,0.25); display:flex; align-items:center; justify-content:center; gap:8px; cursor:pointer;">
           <span class="material-symbols-outlined" style="font-size:20px;">soup_kitchen</span> Send to Kitchen (Save Tab)
         </button>`;
  }

  footer.innerHTML = `
    <!-- Order Type Toggle -->
    ${renderOrderTypeToggle()}

    <!-- Meta Badges: Note / Customer / Discount -->
    ${metaBadges ? `<div style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:12px;">${metaBadges}</div>` : ''}

    <!-- Financial Breakdown Container (Elevated Borderless Box) -->
    <div class="pos-totals-box">
      <div class="pos-totals-row">
        <span>Subtotal</span>
        <span class="pos-totals-row__val">${formatCurrency(subtotal)}</span>
      </div>
      ${discountAmount > 0 ? `
      <div class="pos-totals-row" style="color:var(--color-error);">
        <span style="color:var(--color-error);">Discounts (Item-Level)</span>
        <span class="pos-totals-row__val" style="color:var(--color-error);">-${formatCurrency(discountAmount)}</span>
      </div>` : ''}
      ${taxRate > 0 ? `
      <div class="pos-totals-row">
        <span>VAT ${taxInclusive ? '(Inclusive)' : `(${taxRate}%)`}</span>
        <span class="pos-totals-row__val">${formatCurrency(tax)}</span>
      </div>` : ''}

      <!-- Itemized Extra Charges (Post-tax, VAT-exempt) -->
      ${extraCharges.map(charge => `
        <div class="pos-totals-row" style="color:#4ACF8E; font-size:12px;">
          <span style="display:flex; align-items:center; gap:5px;">
            <button class="pos-remove-charge-btn" data-id="${charge.id}" style="background:none; border:none; color:var(--color-error); cursor:pointer; font-weight:800; font-size:12px; padding:0 3px;" title="Remove ${escapeHtml(charge.name)}">✕</button>
            ${charge.type === 'percent' ? '🧾' : (charge.name.toLowerCase().includes('delivery') ? '🛵' : '📦')} ${escapeHtml(charge.name)}
          </span>
          <span class="pos-totals-row__val" style="color:#4ACF8E; font-weight:700;">+${formatCurrency(charge.type === 'percent' ? (discounted * (charge.amount / 100)) : charge.amount)}</span>
        </div>
      `).join('')}

      <!-- Add Extra Charge / Delivery Action Row -->
      <div class="pos-totals-row" id="pos-open-charges-btn" style="cursor:pointer; padding:6px 0; border-top:1px dashed rgba(255,183,3,0.3); margin-top:4px;" title="Add Delivery Fee, Packaging or Custom Surcharge">
        <span style="color:#FFB703; font-weight:700; display:flex; align-items:center; gap:6px; font-size:12px;">
          <span class="material-symbols-outlined" style="font-size:16px;">local_shipping</span> Extra Charges / Delivery
        </span>
        <span class="pos-totals-row__val" style="color:#FFB703; font-weight:800; font-size:12px;">
          ${extraChargesTotal > 0 ? `+${formatCurrency(extraChargesTotal)}` : '+ Add'}
        </span>
      </div>

      <!-- Tip Display Removed -->
      <div class="pos-total-highlight">
        <span class="pos-total-highlight__label">Total</span>
        <span class="pos-total-highlight__val">${formatCurrency(total)}</span>
      </div>
    </div>
    
    <!-- Tip Inputs Removed for Checkout Refactor -->

    <!-- Payment Method Row (Visible for Walk-in or when Dispatched ready for payment) -->
    ${(isDirectCheckout || cartStatus === 'dispatched') ? `
    <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:8px; margin-bottom:12px;">
      <button class="btn pos-pay-method ${selectedPaymentMethod === 'Cash' ? 'active' : ''}" data-method="cash" style="height:42px; font-size:12px; font-weight:700; background:${selectedPaymentMethod === 'Cash' ? 'var(--color-surface-variant)' : 'var(--color-surface-container-high)'}; color:var(--color-on-surface); border:none; border-radius:12px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
        <span class="material-symbols-outlined" style="font-size:18px; color:#4ACF8E;">payments</span> Cash
      </button>
      <button class="btn pos-pay-method ${selectedPaymentMethod === 'Card' ? 'active' : ''}" data-method="card" style="height:42px; font-size:12px; font-weight:700; background:${selectedPaymentMethod === 'Card' ? 'var(--color-surface-variant)' : 'var(--color-surface-container-high)'}; color:var(--color-on-surface); border:none; border-radius:12px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
        <span class="material-symbols-outlined" style="font-size:18px; color:#60A5FA;">credit_card</span> Card
      </button>
      <button class="btn pos-pay-method ${selectedPaymentMethod === 'Mobile' ? 'active' : ''}" data-method="mobile" style="height:42px; font-size:12px; font-weight:700; background:${selectedPaymentMethod === 'Mobile' ? 'var(--color-surface-variant)' : 'var(--color-surface-container-high)'}; color:var(--color-on-surface); border:none; border-radius:12px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
        <span class="material-symbols-outlined" style="font-size:18px; color:#C084FC;">phone_iphone</span> Mobile
      </button>
    </div>` : ''}

    <!-- Primary CTA -->
    ${primaryCta}

    <!-- Settle Bill — visible for Dine-in when open tab exists and active cart is not already that tab -->
    ${(!isWalkIn && hasOpenTab && cartStatus === 'new')
      ? `<button id="pos-settle-bill-btn" class="btn btn-secondary btn-full" style="margin-top:8px; height:42px; color:#FFB703; background:var(--color-surface-container-high); border:none; border-radius:12px; font-size:13px; font-weight:700; cursor:pointer;">
           <span class="material-symbols-outlined" style="font-size:16px;">receipt_long</span> Settle Bill
         </button>`
      : ''
    }
  `;

  bindFooterEvents(footer, container);
  list.dataset.posRenderSig = renderSignature;
}

function renderOrderTypeToggle() {
  const currentOrderType = posStore.getOrderType();
  const isWalkIn = currentOrderType === 'WALK_IN';
  const isDelivery = currentOrderType === 'DELIVERY';
  const isDineIn = !isWalkIn && !isDelivery;
  const isEditing = !!posStore.state.editingOrderId;
  const disabledAttr = isEditing ? 'disabled' : '';
  const cursorStyle = isEditing ? 'cursor:not-allowed;' : 'cursor:pointer;';
  const opacityStyle = isEditing ? 'opacity:0.5;' : '';

  const btnStyle = (active, color = '#FFB703') => `
    height:36px; border-radius:10px; border:none; ${cursorStyle}
    font-weight:800; font-size:12px; transition:all 0.15s;
    display:flex; align-items:center; justify-content:center; gap:6px;
    background:${active ? color : 'transparent'};
    color:${active ? '#1E1200' : 'var(--color-on-surface-variant)'};
    box-shadow:${active ? '0 2px 6px rgba(0,0,0,0.2)' : 'none'};`;

  return `
    <div style="display:flex; gap:8px; margin-bottom:14px;" title="${isEditing ? 'Cannot change order type of an existing order' : ''}">
      <div style="flex:1; display:grid; grid-template-columns:1fr 1fr 1fr; gap:4px; background:var(--color-surface-container-high); border-radius:14px; padding:4px; ${opacityStyle}">
        <button class="pos-order-type-btn" data-type="WALK_IN" ${disabledAttr} title="Takeaway / counter sale"
          style="${btnStyle(isWalkIn, '#FFB703')}">
          <span class="material-symbols-outlined" style="font-size:16px;">shopping_bag</span> Walk-In
        </button>
        <button class="pos-order-type-btn" data-type="DINE_IN" ${disabledAttr} title="Guest seated at a table"
          style="${btnStyle(isDineIn, '#FBAC03')}">
          <span class="material-symbols-outlined" style="font-size:16px;">restaurant</span> Dine-in
        </button>
        <button class="pos-order-type-btn" data-type="DELIVERY" ${disabledAttr} title="Home delivery — rider dispatch"
          style="${btnStyle(isDelivery, '#4ACF8E')}">
          <span class="material-symbols-outlined" style="font-size:16px;">local_shipping</span> Delivery
        </button>
      </div>
    </div>
  `;
}

function openExtraChargesModal(el) {
  const modal = el.querySelector('#pos-extra-charges-modal') || document.querySelector('#pos-extra-charges-modal');
  if (!modal) return;
  const curTbl = posStore.getCurrentTable();
  const presetsContainer = modal.querySelector('#pos-charges-presets-list');
  const presetSelect = modal.querySelector('#pos-charges-preset-select');
  const activeContainer = modal.querySelector('#pos-active-charges-list');

  function getModalPresets() {
    if (typeof settingsStore.getQuickAddChargePresets === 'function') {
      return settingsStore.getQuickAddChargePresets() || [];
    }
    if (typeof settingsStore.getExtraChargesConfig === 'function') {
      return settingsStore.getExtraChargesConfig()?.presets || [];
    }
    return [];
  }

  function togglePresetCharge(preset) {
    if (!preset || !preset.name) return;
    const charges = posStore.getExtraCharges(curTbl);
    const exists = charges.find(c => String(c.name || '').toLowerCase() === String(preset.name).toLowerCase());
    if (exists) {
      posStore.removeExtraCharge(curTbl, exists.id);
    } else {
      posStore.addExtraCharge(curTbl, {
        id: preset.id || `charge_${Date.now()}`,
        name: preset.name,
        type: preset.type || 'fixed',
        amount: Number(preset.amount) || 0
      });
    }
    renderModalContent();
    renderCart(el);
  }

  function renderModalContent() {
    const currentCharges = posStore.getExtraCharges(curTbl);
    const presets = getModalPresets();

    if (presetSelect) {
      if (presets.length > 0) {
        presetSelect.style.display = 'block';
        presetSelect.innerHTML = `<option value="">Select a delivery / charge preset to quick-add...</option>` +
          presets.map((p, idx) => {
            const isApplied = currentCharges.some(c => String(c.name || '').toLowerCase() === String(p.name || '').toLowerCase());
            const label = p.type === 'percent' ? `${p.name} (${p.amount}%)` : `${p.name} (${formatCurrency(p.amount)})`;
            return `<option value="${idx}">${isApplied ? '✓ ' : '+ '}${escapeHtml(label)}${isApplied ? ' — Applied (select to remove)' : ''}</option>`;
          }).join('');
        presetSelect.onchange = () => {
          const idx = parseInt(presetSelect.value, 10);
          presetSelect.value = '';
          if (!isNaN(idx) && presets[idx]) togglePresetCharge(presets[idx]);
        };
      } else {
        presetSelect.style.display = 'none';
      }
    }

    // 1. Render Preset Chips
    if (presetsContainer) {
      if (presets.length > 0) {
        presetsContainer.innerHTML = presets.map((p, idx) => {
          const isApplied = currentCharges.some(c => String(c.name || '').toLowerCase() === String(p.name || '').toLowerCase());
          const icon = p.icon || (p.type === 'percent' ? '🧾' : (p.name.toLowerCase().includes('delivery') ? '🛵' : '📦'));
          const label = p.type === 'percent' ? `${p.name} (${p.amount}%)` : `${p.name} (${formatCurrency(p.amount)})`;
          return `
            <button class="chip pos-preset-charge-btn" data-preset-idx="${idx}"
              style="cursor:pointer; font-weight:700; font-size:12px; padding:6px 12px; border-radius:20px; transition:all 0.15s; display:flex; align-items:center; gap:6px;
                     background:${isApplied ? '#4ACF8E' : 'var(--color-surface-container-high)'};
                     color:${isApplied ? '#043A2B' : 'var(--color-on-surface)'};
                     border:1.5px solid ${isApplied ? '#4ACF8E' : 'var(--color-surface-container-highest)'};">
              <span>${icon}</span>
              <span>${label}</span>
              ${isApplied ? '<span class="material-symbols-outlined" style="font-size:14px; margin-left:2px;">check</span>' : ''}
            </button>
          `;
        }).join('');

        presetsContainer.querySelectorAll('.pos-preset-charge-btn').forEach(btn => {
          btn.onclick = () => {
            const p = presets[parseInt(btn.dataset.presetIdx, 10)];
            if (p) togglePresetCharge(p);
          };
        });
      } else {
        presetsContainer.innerHTML = `<span style="font-size:12px; color:var(--color-on-surface-variant); font-style:italic;">No preset charges configured. Configure them in Settings or add a custom fee below.</span>`;
      }
    }

    // 2. Render Active Charges List
    if (activeContainer) {
      if (currentCharges.length === 0) {
        activeContainer.innerHTML = `<div style="text-align:center; padding:12px; font-size:12px; color:var(--color-on-surface-variant); font-style:italic;">No extra charges applied yet.</div>`;
      } else {
        activeContainer.innerHTML = currentCharges.map(c => `
          <div style="display:flex; justify-content:space-between; align-items:center; background:var(--color-surface-container); border:1px solid var(--color-surface-container-high); padding:8px 12px; border-radius:8px;">
            <div style="font-size:13px; font-weight:700; color:var(--color-on-surface); display:flex; align-items:center; gap:6px;">
              <span>${c.type === 'percent' ? '🧾' : (c.name.toLowerCase().includes('delivery') ? '🛵' : '📦')}</span>
              <span>${escapeHtml(c.name)}</span>
            </div>
            <div style="display:flex; align-items:center; gap:10px;">
              <span style="font-size:13px; font-weight:800; color:#4ACF8E;">
                +${c.type === 'percent' ? `${c.amount}%` : formatCurrency(c.amount)}
              </span>
              <button class="btn-icon pos-modal-remove-charge" data-id="${c.id}" style="color:var(--color-error); padding:2px; cursor:pointer;" title="Remove">
                <span class="material-symbols-outlined" style="font-size:18px;">delete</span>
              </button>
            </div>
          </div>
        `).join('');

        activeContainer.querySelectorAll('.pos-modal-remove-charge').forEach(b => {
          b.onclick = () => {
            posStore.removeExtraCharge(curTbl, b.dataset.id);
            renderModalContent();
            renderCart(el);
          };
        });
      }
    }
  }

  // Bind Custom Charge Add Button (once)
  const customAddBtn = modal.querySelector('#pos-add-custom-charge-btn');
  if (customAddBtn && !customAddBtn._bound) {
    customAddBtn._bound = true;
    customAddBtn.onclick = () => {
      const nameInput = modal.querySelector('#pos-custom-charge-name');
      const amtInput = modal.querySelector('#pos-custom-charge-amount');
      const name = nameInput ? nameInput.value.trim() : '';
      const amount = parseFloat(amtInput ? amtInput.value : '0') || 0;
      if (!name) {
        showToast('Please enter a charge name (e.g. Express Rider)', 'warning');
        return;
      }
      if (amount <= 0) {
        showToast('Please enter a valid amount', 'warning');
        return;
      }
      posStore.addExtraCharge(posStore.getCurrentTable(), {
        name,
        type: 'fixed',
        amount
      });
      if (nameInput) nameInput.value = '';
      if (amtInput) amtInput.value = '';
      renderModalContent();
      renderCart(el);
      showToast(`Added ${name} (+${formatCurrency(amount)})`, 'success');
    };
  }

  renderModalContent();
  modal.style.display = 'flex';
}

function bindFooterEvents(footer, el) {
  // Order type toggle
  footer.querySelectorAll('.pos-order-type-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const newType = btn.dataset.type;
      const prevTable = posStore.getCurrentTable();
      const currentCart = [...posStore.getCurrentCart()];
      const isPrevOpenTab = !!(posStore.state.editingOrderId || posStore.getOpenTab(prevTable));

      const switchAndKeepCart = (targetTable) => {
        if (!targetTable) return;
        const cleanTarget = String(targetTable).replace(/^tbl_0*/, '');
        posStore.switchTable(cleanTarget);
        if (currentCart.length > 0) {
          if (!isPrevOpenTab && prevTable && String(prevTable) !== cleanTarget && posStore.state.tableDrafts) {
            posStore.state.tableDrafts[prevTable] = [];
          }
          posStore.updateCurrentCart(currentCart);
        }
      };

      posStore.setOrderType(newType);

      if (newType === 'WALK_IN') {
        const curTable = posStore.getCurrentTable();
        const isAlreadyWalkIn = String(curTable).toLowerCase().startsWith('walk-in') || String(curTable).toLowerCase() === 'takeout';
        if (!isAlreadyWalkIn) {
          let uniqueId = typeof posStore.getActiveWalkInKey === 'function' ? posStore.getActiveWalkInKey() : null;
          if (!uniqueId) {
            uniqueId = `Walk-in-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 1000)}`;
            if (typeof posStore.getActiveWalkInKey === 'function') {
              posStore.state.activeWalkInKey = uniqueId;
              posStore._save();
            }
          }
          switchAndKeepCart(uniqueId);
        } else if (currentCart.length > 0 && posStore.getCurrentCart().length === 0) {
          posStore.updateCurrentCart(currentCart);
        }
        posStore.setOrderType('WALK_IN');
        posStore.state._tableName = 'Walk-in';
      }

      // Delivery: own cart key + the workspace's default delivery fee applied up
      // front, so the rider charge cannot be forgotten before checkout.
      if (newType === 'DELIVERY') {
        const curTable = posStore.getCurrentTable();
        if (!String(curTable).startsWith('Delivery')) {
          const deliveryKey = typeof posStore.getActiveDeliveryKey === 'function'
            ? posStore.getActiveDeliveryKey()
            : `Delivery-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 1000)}`;
          switchAndKeepCart(deliveryKey);
        } else if (currentCart.length > 0 && posStore.getCurrentCart().length === 0) {
          posStore.updateCurrentCart(currentCart);
        }
        posStore.setOrderType('DELIVERY');
        posStore.state._tableName = 'Delivery';

        try {
          const cfg = settingsStore.getExtraChargesConfig();
          const preset = (cfg.presets || []).find(p => p.id === cfg.defaultDeliveryPresetId);
          if (preset && preset.name) {
            const tbl = posStore.getCurrentTable();
            const charges = posStore.getExtraCharges(tbl);
            const alreadyApplied = charges.some(c => String(c.name).toLowerCase() === String(preset.name).toLowerCase());
            if (!alreadyApplied) {
              const amount = Number(preset.amount) || 0;
              posStore.setExtraCharges(tbl, [...charges, {
                id: preset.id,
                name: preset.name,
                type: preset.type || 'fixed',
                amount
              }]);
              showToast(`${preset.name} applied to this delivery (${formatCurrency(amount)})`, 'info', 3000);
            }
          }
        } catch (err) {
          console.warn('[POS] Could not apply the default delivery charge:', err);
        }

        updateOrderTypeBadge(document);
        updateTableInfo(document);
        renderCart(el);
        updateGridHighlights(el);
        return;
      }

      // Auto-assign a table when switching to Dine-in from a Walk-in or Delivery placeholder.
      if (newType === 'DINE_IN') {
        const curTable = posStore.getCurrentTable();
        const isOnPlaceholder = String(curTable).startsWith('Walk-in')
          || String(curTable).startsWith('Delivery')
          || String(curTable).toLowerCase() === 'takeout';
        if (isOnPlaceholder) {
          import('../tableStore.js').then(({ tableStore }) => {
            const ws = (typeof getWorkspaceId === 'function') ? getWorkspaceId() : null;
            const allTables = ws
              ? tableStore.getTablesForWorkspace(ws)
              : tableStore.getTables();
            const available = allTables.filter(t => t.status === 'AVAILABLE');
            const lastTblNum = posStore.state.lastDineInTable;
            const preferred = lastTblNum
              ? available.find(t => String(t.tableNumber) === String(lastTblNum) || String(t.tableNumber).padStart(2, '0') === String(lastTblNum).padStart(2, '0'))
              : null;
            const pick = preferred || (available.length > 0 ? available[Math.floor(Math.random() * available.length)] : null);
            if (pick) {
              switchAndKeepCart(String(pick.tableNumber));
              posStore.setOrderType('DINE_IN');
              // Persist table context so the UI shows the correct table label
              posStore.state._tableName = `Table ${pick.tableNumber}`;
              posStore.state._tableId = pick.id;
              if (!preferred) {
                showToast(`Auto-assigned Table ${pick.tableNumber} 🍽️`, 'info');
              }
            } else {
              const fallbackTbl = lastTblNum || (allTables[0] ? String(allTables[0].tableNumber) : '01');
              if (!posStore.getOpenTab(fallbackTbl)) {
                switchAndKeepCart(fallbackTbl);
              } else if (currentCart.length > 0) {
                posStore.updateCurrentCart(currentCart);
              }
              posStore.setOrderType('DINE_IN');
              showToast('No available tables right now — please select one manually.', 'warning');
            }
            updateOrderTypeBadge(document);
            updateTableInfo(document);
            renderCart(el);
            updateGridHighlights(el);
          });
          return; // renderCart will be called inside the import callback
        }
      }

      updateOrderTypeBadge(document);
      updateTableInfo(document);
      renderCart(el);
      updateGridHighlights(el);
    });
  });

  // Notepad Button
  const notepadBtn = footer.querySelector('#pos-notepad-btn');
  if (notepadBtn) {
    notepadBtn.addEventListener('click', () => {
      const curTable = posStore.getCurrentTable();
      const isWalkIn = posStore.getOrderType() === 'WALK_IN';
      const settleData = isWalkIn ? null : posStore.getSettleData(curTable);

      let oId = posStore.state.editingOrderId || `ord_${Date.now()}`;
      let currentNotes = orderNote; // global in pos.js
      let tId = curTable;

      if (!isWalkIn && settleData) {
        oId = settleData.orderId;
        currentNotes = settleData.notes || orderNote;
      }

      import('../components/notepadDialog.js').then(({ notepadDialog }) => {
        notepadDialog.open(oId, currentNotes, tId);
      });
    });
  }

  // Amount Paid Input removed for Checkout Refactor

  // Settle Bill — load saved tab into cart for payment
  const settleBillBtn = footer.querySelector('#pos-settle-bill-btn');
  if (settleBillBtn) {
    settleBillBtn.addEventListener('click', () => {
      const curTable = posStore.getCurrentTable();
      const tabData = posStore.loadOpenTabIntoCart(curTable);
      if (tabData) {
        updateOrderTypeBadge(el);
        updateTableInfo(el);
        renderCart(el);
        renderGrid(el);
        showToast(`Loaded open tab for Table ${curTable} — ready to settle`, 'info');
      } else {
        showToast('No open tab for this table', 'info');
      }
    });
  }

  const shiftClosedBtn = footer.querySelector('#pos-shift-closed-btn');
  if (shiftClosedBtn) {
    shiftClosedBtn.addEventListener('click', () => {
      const canSet = canUserSetOpeningFloat(posStore.getServer()?.id);
      if (canSet) {
        showToast('Shift is closed. Please enter opening float to begin taking orders.', 'info');
        const floatModal = document.querySelector('#pos-float-modal');
        if (floatModal) floatModal.style.display = 'flex';
      } else {
        showToast('Opening float has not been set for this shift. Please meet your Cash Handler or Super Admin.', 'warning');
        const waitModal = document.querySelector('#pos-float-wait-modal');
        if (waitModal) waitModal.style.display = 'flex';
      }
    });
  }

  // Extra Charges Button in Totals Box
  const openChargesBtn = footer.querySelector('#pos-open-charges-btn');
  if (openChargesBtn) {
    openChargesBtn.addEventListener('click', () => {
      openExtraChargesModal(el);
    });
  }

  // Remove Extra Charge Buttons in Totals Box
  footer.querySelectorAll('.pos-remove-charge-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const chargeId = btn.dataset.id;
      const curTable = posStore.getCurrentTable();
      posStore.removeExtraCharge(curTable, chargeId);
      renderCart(el);
      showToast('Charge removed', 'info');
    });
  });
}

/* ── Pending Bills Modal Renderer ─────────────────────────────────────────── */

/**
 * Resolve any table identifier to a human-readable display name.
 * Works with UUIDs, padded numbers ("03"), raw numbers ("3"), or "tbl_XX" format.
 */
function getDisplayTableName(tableId, fallbackName) {
  if (fallbackName && /pick[\s-]?up/i.test(fallbackName)) return 'Pickup';
  if (fallbackName && !fallbackName.match(/^Table [a-z0-9]{6,}$/i)) return fallbackName; // already clean
  // An order with no table is a takeaway, not an unknown. Labelling it
  // "Unknown" told staff the bill had lost its table when in fact the guest
  // never gave one, and it buried the takeaway bills inside a panel titled
  // "Active Dine-in Bills" where they do not belong.
  if (!tableId) return fallbackName || 'Takeout / Walk-In';
  const s = String(tableId);
  if (s.toLowerCase().startsWith('walk-in') || s === 'Takeout') return s;
  // Try tableStore lookup: UUID → tbl_XX → numeric
  if (window.tableStore) {
    let tbl = tableStore.getTableById(s);
    if (!tbl) {
      const n = parseInt(s.replace(/^tbl_0*/, ''), 10);
      if (!isNaN(n)) {
        tbl = tableStore.getTableById(`tbl_${String(n).padStart(2, '0')}`) || tableStore.getTableByNumber(n);
      }
    }
    if (tbl) return `Table ${String(tbl.tableNumber).padStart(2, '0')}`;
  }
  // Numeric fallback: "03" → "Table 03", "3" → "Table 03"
  const n = parseInt(s.replace(/^tbl_0*/, ''), 10);
  if (!isNaN(n)) return `Table ${String(n).padStart(2, '0')}`;
  // Last resort — if it's a raw UUID or anything unknown, just label it as Unknown Table
  return fallbackName || 'Table';
}

/** Compute the cart subtotal + VAT total from tab.cart items and extra charges. */
function computeTabTotal(tab) {
  if (tab && tab.total && Number(tab.total) > 0) return Number(tab.total);
  const items = Array.isArray(tab?.cart) ? tab.cart : [];
  const subtotal = items.reduce((sum, c) => sum + ((c.item?.sellingPrice || c.item?.price || 0) * (c.qty || 1)), 0);
  const vatRate = (settingsStore?.getTaxRate() ?? 5) / 100;
  const extraTotal = Number(tab?.extraChargesTotal) || (Array.isArray(tab?.extraCharges) ? tab.extraCharges.reduce((s, c) => s + (Number(c.amount) || 0), 0) : 0);
  return (subtotal * (1 + vatRate)) + extraTotal;
}

function renderPendingBillsModal(el) {
  const container = el.querySelector('#pos-pending-bills-list');
  if (!container) return;

  const openTabs = posStore.getOpenTabsList();

  if (openTabs.length === 0) {
    container.innerHTML = `
      <div class="empty-state" style="padding:36px 0; text-align:center;">
        <span class="material-symbols-outlined" style="font-size:48px; opacity:0.4; color:#4BDCA1;">check_circle</span>
        <p class="text-headline-sm mt-2">All Bills Settled</p>
        <p class="text-body-sm text-on-surface-variant">No active dine-in orders currently awaiting payment.</p>
      </div>
    `;
    return;
  }

  const groupedTabs = {};
  openTabs.forEach(tab => {
    // Resolve display name for the table
    let displayName = getDisplayTableName(tab.table, tab.tableName);
    if (!displayName || typeof displayName !== 'string') {
      displayName = 'Takeout / Walk-In';
    }
    displayName = displayName.trim();

    // Standardize numeric table formats e.g. "Table 1" -> "Table 01"
    const tableMatch = displayName.match(/^table\s+(\d+)$/i);
    if (tableMatch) {
      const num = parseInt(tableMatch[1], 10);
      if (!isNaN(num)) {
        displayName = `Table ${String(num).padStart(2, '0')}`;
      }
    } else if (/^table\s+/i.test(displayName)) {
      displayName = displayName.replace(/^table\s+/i, 'Table ');
    }

    // Critical: Sanitize the table name during the grouping phase by using .trim().toUpperCase()
    // so that "Table 01", "table 01", and "Table 01 " all resolve to the exact same grouping key
    const groupKey = displayName.trim().toUpperCase();

    if (!groupedTabs[groupKey]) {
      groupedTabs[groupKey] = {
        tableName: displayName,
        tableKeys: new Set(),
        tabs: []
      };
    }
    if (tab.table) {
      groupedTabs[groupKey].tableKeys.add(String(tab.table).trim().toUpperCase());
    }
    groupedTabs[groupKey].tabs.push(tab);
  });

  const curTableRaw = String(posStore.getCurrentTable() || '').trim().toUpperCase();

  container.innerHTML = Object.keys(groupedTabs).map(groupKey => {
    const group = groupedTabs[groupKey];
    const isCurrent = groupKey === curTableRaw ||
      group.tableKeys.has(curTableRaw) ||
      group.tabs.some(t => String(t.table || '').trim().toUpperCase() === curTableRaw);

    return `
      <div style="margin-bottom: 24px;">
        <h4 style="font-size: 16px; font-weight: 800; color: var(--color-on-surface); margin-bottom: 12px; padding-bottom: 8px; border-bottom: 2px solid var(--color-surface-container-high);">
          ${group.tableName}
        </h4>
        <div style="display: flex; flex-direction: column; gap: 12px;">
          ${group.tabs.map(tab => {
      const items = Array.isArray(tab.cart) ? tab.cart : [];
      let itemsListHtml = items.map(c => `
                <div style="display:flex; justify-content:space-between; margin-bottom:4px; font-size:13px;">
                  <span>${c.qty || 1}x ${c.item?.name || c.name || 'Item'}</span>
                  <span style="font-weight:600;">${formatCurrency((c.item?.sellingPrice || 0) * (c.qty || 1))}</span>
                </div>
              `).join('');

      const extraCharges = Array.isArray(tab.extraCharges) ? tab.extraCharges : [];
      if (extraCharges.length > 0) {
        itemsListHtml += extraCharges.map(ec => `
                <div style="display:flex; justify-content:space-between; margin-bottom:4px; font-size:12px; color:var(--color-primary, #4BDCA1); opacity:0.9;">
                  <span>+ ${ec.name || 'Extra Charge'}</span>
                  <span style="font-weight:600;">${formatCurrency(Number(ec.amount) || 0)}</span>
                </div>
              `).join('');
      }

      const scrollableItems = `
                <div style="max-height: 120px; overflow-y: auto; padding-right: 8px; margin: 12px 0; border-top: 1px solid var(--color-surface-container-high); border-bottom: 1px solid var(--color-surface-container-high); padding-top: 8px; padding-bottom: 8px;">
                    ${itemsListHtml || '<div style="color:var(--color-on-surface-variant); font-size:13px; font-style:italic;">No items</div>'}
                </div>
              `;

      const isPaid = !!tab.isPaid;
      const isWhatsApp = String(tab.source || '').toUpperCase().includes('WHATSAPP');
      const isPickup = /pick[\s-]?up/i.test(String(tab.tableName || tab.table || '')) ||
        (String(tab.orderType || '').toUpperCase() === 'WALK_IN' && String(tab.serverNotes || '').toLowerCase().includes('pickup'));
      return `
              <div class="card" style="background:var(--color-surface); border:1px solid ${isCurrent ? '#4BDCA1' : 'var(--color-surface-container-high)'}; border-radius:12px; padding:16px; display:flex; justify-content:space-between; align-items:flex-start; gap:14px; width:100%;">
                <div style="flex:1;">
                  <div style="display:flex; align-items:center; gap:8px; margin-bottom:6px; flex-wrap:wrap;">
                    <span class="chip chip--dine-in pos-nodot-chip" style="font-size:10px; height:20px;">ORDER #${toDisplayOrderNo(tab.orderId) || '---'}</span>
                    ${isWhatsApp ? `<span class="chip pos-nodot-chip pos-whatsapp-chip" style="font-size:10px; height:20px; font-weight:700;">WHATSAPP</span>` : ''}
                    ${isPickup ? `<span class="chip pos-nodot-chip" style="font-size:10px; height:20px; font-weight:800; background:rgba(59,130,246,0.18); color:#60A5FA; border:1px solid rgba(59,130,246,0.35);">🛍️ PICKUP</span>` : ''}
                    ${isPaid ? `<span class="chip pos-nodot-chip pos-paid-service-chip" style="font-size:10px; height:20px; font-weight:700;">${isPickup ? '✓ PAID — AWAITING PICKUP' : '✓ PAID — AWAITING SERVICE'}</span>` : ''}
                    <span style="color:var(--color-on-surface-variant); font-size:12px; display:flex; align-items:center; gap:4px;">
                      <span class="material-symbols-outlined" style="font-size:14px;">person</span> ${tab.guests || 1} Guest${(tab.guests || 1) > 1 ? 's' : ''}
                    </span>
                  </div>
                  <div style="font-size:12px; color:var(--color-on-surface-variant); margin-bottom:4px; display:flex; gap:16px;">
                    <span>Server: ${tab.waiter || 'Staff'}</span>
                    <span style="display:flex; align-items:center; gap:4px;">
                      <span class="material-symbols-outlined" style="font-size:14px;">schedule</span> 
                      ${tab.openedAt ? new Date(tab.openedAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''} 
                      (${tab.openedAt ? Math.max(1, Math.round((Date.now() - tab.openedAt) / (60 * 1000))) : 0}m ago)
                    </span>
                  </div>
                  
                  ${scrollableItems}
                  
                  <div style="font-weight:700; font-size:15px; margin-top:8px;">
                    Total: ${formatCurrency(computeTabTotal(tab))} (${items.reduce((s, c) => s + (c.qty || 1), 0)} items${extraCharges.length > 0 ? ` + ${extraCharges.length} charge${extraCharges.length > 1 ? 's' : ''}` : ''})${isPaid ? ' <span class="pos-pending-paid-label" style="font-size:12px; font-weight:700;">(Paid)</span>' : ''}
                  </div>
                </div>
                <div style="display:flex; flex-direction:column; gap:6px; min-width:152px;">
                  <button class="btn btn-outline btn-sm btn-cancel-pending-bill" data-table="${tab.table}" data-order-id="${tab.orderId}" style="border:1px solid #FF5252; color:#FF5252; font-weight:700; height:36px; padding:0 14px; margin-bottom:2px; display:flex; align-items:center; justify-content:center; gap:6px;">
                    <span class="material-symbols-outlined" style="font-size:18px;">cancel</span> Cancel Order
                  </button>
                  ${isPaid ? `
                  <button class="btn btn-outline btn-sm btn-print-pending-bill" data-table="${tab.table}" data-order-id="${tab.orderId}" style="border:1px solid var(--color-surface-container-highest, #3a3f47); color:var(--color-on-surface); font-weight:600; height:34px; padding:0 12px; display:flex; align-items:center; justify-content:center; gap:6px;">
                    <span class="material-symbols-outlined" style="font-size:17px;">print</span> Print Receipt
                  </button>
                  <button class="btn btn-sm btn-fulfill-pending-bill" data-table="${tab.table}" data-order-id="${tab.orderId}" style="font-weight:700; height:38px; padding:0 14px; display:flex; align-items:center; justify-content:center; gap:6px;">
                    <span class="material-symbols-outlined" style="font-size:18px;">task_alt</span> Mark Fulfilled
                  </button>
                  ` : `
                  <button class="btn btn-primary btn-sm btn-load-pending-bill" data-table="${tab.table}" data-order-id="${tab.orderId}" style="background:#4BDCA1; color:#0d1f17; font-weight:700; height:36px; padding:0 14px; display:flex; align-items:center; justify-content:center; gap:6px;">
                    <span class="material-symbols-outlined" style="font-size:18px;">payments</span> Settle Bill
                  </button>
                  `}
                </div>
              </div>
            `;
    }).join('')}
        </div>
      </div>
    `;
  }).join('');
}

/* ── Held Orders Drawer Renderer ─────────────────────────────────────────── */

function renderHeldOrdersModal(el) {
  const container = el.querySelector('#pos-held-orders-list');
  if (!container) return;

  const heldList = typeof posStore.getHeldOrdersList === 'function' ? posStore.getHeldOrdersList() : (posStore.getState().heldOrders || []);

  if (heldList.length === 0) {
    container.innerHTML = `
      <div class="empty-state" style="padding:32px 0;">
        <span class="material-symbols-outlined" style="font-size:48px; opacity:0.4;">pause_circle</span>
        <p class="text-body-md mt-2">No held orders currently paused.</p>
      </div>
    `;
    return;
  }

  const timeAgo = (ts) => {
    if (!ts) return 'Just now';
    const diff = Date.now() - ts;
    if (diff < 60000) return 'Just now';
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  };

  container.innerHTML = heldList.map(h => {
    const totalItems = h.cart.reduce((sum, c) => sum + (c.qty || 1), 0);
    const preview = h.cart.map(c => `${c.qty}x ${c.item.name}`).join(', ');
    const displayTable = h.table && h.table.startsWith('Walk-in-') ? 'Table: Takeout' : `Table ${h.table}`;

    return `
      <div class="card" style="background:var(--color-surface); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:14px; display:flex; justify-content:space-between; align-items:center; gap:12px;">
        <div style="flex:1;">
          <div style="display:flex; align-items:center; gap:8px; margin-bottom:4px;">
            <span style="font-weight:700; color:var(--color-primary); font-size:15px;">${displayTable}</span>
            ${(h.customerName && h.customerName !== `Table ${h.table}` && h.customerName !== h.table) ? `<span class="chip" style="font-size:10px; background:var(--color-surface-container);">${h.customerName}</span>` : ''}
            <span class="text-label-md text-on-surface-variant time-ago-text" data-timestamp="${h.timestamp}">${timeAgo(h.timestamp)}</span>
          </div>
          <div class="text-label-md text-on-surface-variant" style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:320px;">
            ${preview}
          </div>
          <div class="text-price text-on-surface mt-1" style="font-size:14px;">
            Total: <span class="text-primary font-bold">${formatCurrency(h.total)}</span> (${totalItems} items)
          </div>
        </div>

        <div style="display:flex; flex-direction:column; gap:6px;">
          <button class="btn btn-primary btn-sm btn-resume-held" data-id="${h.id}" style="background:#FFB703; color:#412d00; font-weight:700; height:32px;">
            <span class="material-symbols-outlined" style="font-size:16px;">play_arrow</span> Resume
          </button>
          <button class="btn btn-ghost btn-sm btn-delete-held" data-id="${h.id}" style="color:var(--color-error); height:28px; font-size:11px;">
            Cancel / Delete
          </button>
        </div>
      </div>
    `;
  }).join('');

  if (window.heldOrdersInterval) clearInterval(window.heldOrdersInterval);
  window.heldOrdersInterval = setInterval(() => {
    container.querySelectorAll('.time-ago-text').forEach(el => {
      const ts = parseInt(el.getAttribute('data-timestamp'));
      if (ts) el.textContent = timeAgo(ts);
    });
  }, 20000);
}

/* ── Events & Barcode Handlers ───────────────────────────────────────────── */

function triggerScannerBadgeFlash() {
  const badge = document.getElementById('pos-scanner-ready-badge');
  const dot = document.getElementById('pos-scanner-dot');
  if (badge && dot) {
    badge.style.background = 'rgba(75,220,161,0.25)';
    badge.style.borderColor = '#4BDCA1';
    dot.style.transform = 'scale(1.5)';
    setTimeout(() => {
      badge.style.background = 'var(--color-surface-container)';
      badge.style.borderColor = 'var(--color-surface-container-high)';
      dot.style.transform = 'scale(1)';
    }, 600);
  }
}

function bindEvents(el) {
  // Prevent handler stacking: remove previous click handler before adding new one
  if (posClickHandler) el.removeEventListener('click', posClickHandler);
  if (posFocusInHandler) el.removeEventListener('focusin', posFocusInHandler);
  if (posChangeHandler) el.removeEventListener('change', posChangeHandler);
  if (posKeyDownHandler) el.removeEventListener('keydown', posKeyDownHandler);
  if (posInputHandler) el.removeEventListener('input', posInputHandler);

  // Category switching
  posClickHandler = (e) => {
    const inlineSearchBtn = e.target.closest('#pos-inline-search-btn');
    if (inlineSearchBtn) {
      e.stopPropagation();
      const bar = el.querySelector('#pos-inline-search-bar');
      const input = el.querySelector('#pos-inline-search-input');
      if (bar) {
        const willOpen = bar.style.display === 'none';
        bar.style.display = willOpen ? 'flex' : 'none';
        inlineSearchBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
        inlineSearchBtn.style.background = willOpen ? 'var(--color-primary-container)' : 'var(--color-surface-container)';
        inlineSearchBtn.style.color = willOpen ? 'var(--color-on-primary-fixed)' : 'var(--color-on-surface)';
        if (willOpen && input) {
          setTimeout(() => input.focus(), 30);
        } else if (!willOpen) {
          if (input) input.value = '';
          const topSearch = document.getElementById('top-search-input');
          if (topSearch) topSearch.value = '';
          setGridSearch('', el);
        }
      }
      return;
    }

    const inlineCloseBtn = e.target.closest('#pos-inline-search-close');
    if (inlineCloseBtn) {
      e.stopPropagation();
      const bar = el.querySelector('#pos-inline-search-bar');
      const input = el.querySelector('#pos-inline-search-input');
      const toggleBtn = el.querySelector('#pos-inline-search-btn');
      if (input) input.value = '';
      if (bar) bar.style.display = 'none';
      if (toggleBtn) {
        toggleBtn.setAttribute('aria-expanded', 'false');
        toggleBtn.style.background = 'var(--color-surface-container)';
        toggleBtn.style.color = 'var(--color-on-surface)';
      }
      const topSearch = document.getElementById('top-search-input');
      if (topSearch) topSearch.value = '';
      setGridSearch('', el);
      return;
    }

    const qtyInput = e.target.closest('.pos-qty-input, .pos-cart-qty-input');
    if (qtyInput) return;
    const catBtn = e.target.closest('.pos-cat-btn');
    if (catBtn) {
      activeCategory = catBtn.dataset.cat;
      searchQuery = '';
      const inlineInput = el.querySelector('#pos-inline-search-input');
      if (inlineInput) inlineInput.value = '';
      const topSearch = document.getElementById('top-search-input');
      if (topSearch) topSearch.value = '';
      try { safeSetStorage('rms_pos_active_category', activeCategory); } catch (_) { }
      try { sessionStorage.setItem('rms_pos_active_category', activeCategory); } catch (_) { }
      el.querySelectorAll('.pos-cat-btn').forEach(b => {
        b.classList.remove('card--active');
        const lbl = b.querySelector('.pos-cat-label');
        if (lbl) lbl.style.color = '#FFFFFF';
      });
      catBtn.classList.add('card--active');
      const activeLbl = catBtn.querySelector('.pos-cat-label');
      if (activeLbl) activeLbl.style.color = '#FFB703';
      el.querySelector('#pos-active-cat').textContent = activeCategory;
      renderGrid(el);
    }

    // Toggle View Mode
    const viewBtn = e.target.closest('.btn-view-toggle');
    if (viewBtn) {
      e.stopPropagation();
      const mode = viewBtn.dataset.view;
      if (mode && catalogViewMode !== mode) {
        catalogViewMode = mode;
        safeSetStorage('rms_catalog_view', mode);

        // Update view toggle button styles explicitly 
        el.querySelectorAll('.btn-view-toggle').forEach(b => {
          if (b.dataset.view === mode) {
            b.classList.add('active');
            b.style.background = 'var(--color-surface-container-highest)';
            b.style.color = 'var(--color-on-surface)';
          } else {
            b.classList.remove('active');
            b.style.background = 'transparent';
            b.style.color = 'var(--color-on-surface-variant)';
          }
        });

        renderGrid(el);
      }
      return;
    }

    // Add to cart
    const addBtn = e.target.closest('.pos-add-btn');
    if (addBtn) {
      e.stopPropagation();
      const isAll = !currentWorkspace || currentWorkspace === '' || currentWorkspace === 'ALL' || currentWorkspace === 'GLOBAL';
      if (isAll) {
        showToast('Orders cannot be created in "All" view. Switch to Restaurant or Bar & Grill.', 'warning');
        return;
      }
      const activeServerId = posStore.getServer()?.id;
      const isCash = canUserSetOpeningFloat(activeServerId);
      if (isCash && !auditStore.isShiftOpen()) {
        showToast('Please set opening float before starting or processing orders for this shift.', 'error');
        const floatModal = document.querySelector('#pos-float-modal');
        if (floatModal) floatModal.style.display = 'flex';
        return;
      }
      const id = addBtn.dataset.id;
      const item = inventoryStore.getById(id);
      if (item && item.quantity > 0) {
        posStore.addToCart(item);
        updateCardDOM(el, id);
      }
    }

    // Inc/Dec
    else if (e.target.closest('.pos-inc-btn')) {
      const incBtn = e.target.closest('.pos-inc-btn');
      e.stopPropagation();
      const isAll = !currentWorkspace || currentWorkspace === '' || currentWorkspace === 'ALL' || currentWorkspace === 'GLOBAL';
      if (isAll) {
        showToast('Orders cannot be created in "All" view. Switch to Restaurant or Bar & Grill.', 'warning');
        return;
      }
      const activeServerId = posStore.getServer()?.id;
      const isCash = canUserSetOpeningFloat(activeServerId);
      if (isCash && !auditStore.isShiftOpen()) {
        showToast('Please set opening float before starting or processing orders for this shift.', 'error');
        const floatModal = document.querySelector('#pos-float-modal');
        if (floatModal) floatModal.style.display = 'flex';
        return;
      }
      const id = incBtn.dataset.id;
      const cart = posStore.getCurrentCart();
      const c = cart.find(x => String(x.item.id) === String(id));
      const liveItem = inventoryStore.getById(id) || (c ? c.item : null);
      if (!liveItem) return;

      if (!c) {
        // Not in cart yet (clicked + from List View)
        if (liveItem.quantity > 0) {
          posStore.addToCart(liveItem);
          updateCardDOM(el, id);
        }
        return;
      }

      // Pass the LIVE inventory record — the cart copy can go stale after another
      // terminal sells units, and addToCart enforces the current stock limit itself.
      posStore.addToCart(liveItem);
      updateCardDOM(el, id);
    }

    else if (e.target.closest('.pos-dec-btn')) {
      const decBtn = e.target.closest('.pos-dec-btn');
      e.stopPropagation();
      const id = decBtn.dataset.id;
      posStore.decrementItem(id);
      updateCardDOM(el, id);
    }

    const removeBtn = e.target.closest('.pos-remove-btn');
    if (removeBtn) {
      const id = removeBtn.dataset.id;
      posStore.removeFromCart(id);
      updateCardDOM(el, id); // Just update the one card if it's currently on screen!
    }

    // Payment Method Toggle
    const payMethodBtn = e.target.closest('.pos-pay-method');
    if (payMethodBtn) {
      selectedPaymentMethod = payMethodBtn.textContent.trim().split(' ').pop();
      renderCart(el); // Re-render to update selected state and button disabled logic
    }

    // Place Order & Pay
    const orderBtn = e.target.closest('#pos-place-order');
    if (orderBtn) submitOrder(el);
  };
  el.addEventListener('click', posClickHandler);

  // Helper to commit direct manual quantity changes
  const commitQtyInput = (input) => {
    const itemId = input.dataset.id;
    if (!itemId) return;

    const rawVal = input.value.trim();
    if (rawVal === '') {
      const cart = posStore.getCurrentCart();
      const existing = cart.find(x => String(x.item.id) === String(itemId));
      input.value = existing ? existing.qty : 1;
      return;
    }

    const newQty = parseInt(rawVal, 10);
    if (isNaN(newQty)) {
      const cart = posStore.getCurrentCart();
      const existing = cart.find(x => String(x.item.id) === String(itemId));
      input.value = existing ? existing.qty : 1;
      return;
    }

    posStore.setItemQty(itemId, newQty);

    // Sync input value with store's actual resulting quantity (e.g. if capped by available stock)
    const cart = posStore.getCurrentCart();
    const existing = cart.find(x => String(x.item.id) === String(itemId));
    if (existing) {
      input.value = existing.qty;
    }

    updateCardDOM(el, itemId);
    renderCart(el);
  };

  // Auto-select text on focus so user can type e.g. "22" without having to backspace "1"
  posFocusInHandler = (e) => {
    const input = e.target.closest('.pos-qty-input, .pos-cart-qty-input');
    if (input) {
      setTimeout(() => {
        try {
          input.select();
        } catch (_) {
          try { input.setSelectionRange(0, input.value.length); } catch (_) { }
        }
      }, 30);
    }
  };
  el.addEventListener('focusin', posFocusInHandler);

  // Commit manual quantity edits on change (blur or enter)
  posChangeHandler = (e) => {
    const input = e.target.closest('.pos-qty-input, .pos-cart-qty-input');
    if (input) {
      commitQtyInput(input);
    }
  };
  el.addEventListener('change', posChangeHandler);

  // Keyboard navigation for quantity inputs & POS inline search
  posKeyDownHandler = (e) => {
    const searchEl = e.target.closest('#pos-inline-search-input');
    if (searchEl) {
      if (e.key === 'Escape') {
        e.preventDefault();
        searchEl.value = '';
        const bar = el.querySelector('#pos-inline-search-bar');
        const btn = el.querySelector('#pos-inline-search-btn');
        if (bar) bar.style.display = 'none';
        if (btn) {
          btn.setAttribute('aria-expanded', 'false');
          btn.style.background = 'var(--color-surface-container)';
          btn.style.color = 'var(--color-on-surface)';
        }
        setGridSearch('', el);
        searchEl.blur();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        setGridSearch(searchEl.value || '', el);
        searchEl.blur();
      }
      return;
    }

    const input = e.target.closest('.pos-qty-input, .pos-cart-qty-input');
    if (!input) return;

    if (e.key === 'Enter') {
      e.preventDefault();
      input.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      const itemId = input.dataset.id;
      const cart = posStore.getCurrentCart();
      const existing = cart.find(x => String(x.item.id) === String(itemId));
      input.value = existing ? existing.qty : 1;
      input.blur();
    }
  };
  el.addEventListener('keydown', posKeyDownHandler);

  // Live filter menu grid from POS inline item search
  posInputHandler = (e) => {
    const searchEl = e.target.closest('#pos-inline-search-input');
    if (!searchEl) return;
    const rawVal = searchEl.value || '';
    const topSearch = document.getElementById('top-search-input');
    if (topSearch && topSearch.value !== rawVal) {
      topSearch.value = rawVal;
    }
    clearTimeout(_searchDebounceTimer);
    if (!rawVal.trim()) {
      setGridSearch('', el);
      return;
    }
    _searchDebounceTimer = setTimeout(() => setGridSearch(rawVal, el), 140);
  };
  el.addEventListener('input', posInputHandler);

  // Hold Active Order Button
  el.querySelector('#btn-hold-active-order').addEventListener('click', () => {
    const cart = posStore.getCurrentCart();
    if (cart.length === 0) {
      showToast('Cannot hold an empty cart', 'info');
      return;
    }

    const orderType = posStore.getOrderType();
    const currTable = posStore.getCurrentTable();
    const defaultName = orderType === 'WALK_IN' ? 'Table: Takeout' : `Table ${currTable}`;

    const modalId = 'hold-order-modal';
    let modal = document.getElementById(modalId);
    if (modal) modal.remove();

    modal = document.createElement('div');
    modal.id = modalId;
    modal.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:9999;';

    modal.innerHTML = `
      <div style="background:var(--color-surface); padding:24px; border-radius:12px; width:90%; max-width:400px; box-shadow:0 10px 30px rgba(0,0,0,0.3);">
        <h3 style="margin:0 0 16px 0;">Hold Order</h3>
        <div style="margin-bottom:20px;">
          <label style="display:block; margin-bottom:8px; font-size:14px; font-weight:600;">Optional reference name/note for this held tab:</label>
          <input type="text" id="hold-order-name" value="" style="width:100%; padding:10px; border-radius:8px; border:1px solid var(--color-outline); background:var(--color-surface-container); color:var(--color-on-surface);" />
        </div>
        <div style="display:flex; justify-content:flex-end; gap:10px;">
          <button id="hold-cancel-btn" class="btn btn-secondary">Cancel</button>
          <button id="hold-confirm-btn" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">OK</button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    // Auto focus the input so they can just type
    setTimeout(() => {
      const input = modal.querySelector('#hold-order-name');
      if (input) input.focus();
    }, 10);

    modal.querySelector('#hold-cancel-btn').addEventListener('click', () => {
      modal.remove();
      // abort holding order
      return;
    });

    modal.querySelector('#hold-confirm-btn').addEventListener('click', () => {
      const nameInput = modal.querySelector('#hold-order-name').value.trim();
      modal.remove();

      const held = posStore.holdCurrentOrder(nameInput);
      if (held) {
        // Sync held cart to the table store so Floor Plan can resume it
        const ctx = posStore.getTableContext();
        if (ctx.tableId) {
          tableStore.saveHeldCart(ctx.tableId, held.cart, held.total);
          tableStore.updateTable(ctx.tableId, {
            guestCount: held.guests || posStore.getGuests(),
            waiter: ctx.serverName || 'Staff',
          });
        }

        showToast(`Order for ${held.table} held successfully!`, 'success');
        renderGrid(el);
        renderCart(el);
        updateHeldOrdersCount(el);
        ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: posStore.getCurrentTable(), items: [] } });
      }
    });
  });

  // Clear Cart Button — full order reset
  el.querySelector('#btn-clear-cart').addEventListener('click', () => {
    if (posStore.getCurrentCart().length > 0) {
      const modalId = 'clear-order-modal';
      let modal = document.getElementById(modalId);
      if (modal) modal.remove();

      modal = document.createElement('div');
      modal.id = modalId;
      modal.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:9999;';

      modal.innerHTML = `
        <div style="background:var(--color-surface); padding:24px; border-radius:12px; width:90%; max-width:400px; box-shadow:0 10px 30px rgba(0,0,0,0.3);">
          <h3 style="margin:0 0 16px 0;">Clear Order</h3>
          <p style="margin:0 0 24px 0; font-size:15px; color:var(--color-on-surface-variant);">Clear current order and start fresh?</p>
          <div style="display:flex; justify-content:flex-end; gap:10px;">
            <button id="clear-cancel-btn" class="btn btn-secondary">Cancel</button>
            <button id="clear-confirm-btn" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">OK</button>
          </div>
        </div>
      `;

      document.body.appendChild(modal);

      modal.querySelector('#clear-cancel-btn').addEventListener('click', () => {
        modal.remove();
      });

      modal.querySelector('#clear-confirm-btn').addEventListener('click', () => {
        modal.remove();

        // Forcefully reset every piece of POS state
        const newOrderNum = posStore.resetOrderState();
        if (typeof posStore.clearCart === 'function') {
          posStore.clearCart(); // Explicitly clear the cart array
        }
        posStore.setOrderType('WALK_IN', true); // Reset order types back to default

        // Clear pending/completed flags if they exist
        if (posStore.state && posStore.state.cartStatus) {
          posStore.state.cartStatus[posStore.getCurrentTable()] = 'new';
        }

        orderNote = '';
        customerInfo = { name: '', phone: '' };
        activeDiscount = { type: 'percent', value: 0 };
        selectedPaymentMethod = null;
        amountPaid = null;
        calculatedTip = 0;

        renderGrid(el);
        renderCart(el);
        updateTableInfo(el);
        updateOrderTypeBadge(el);
        updateOrderNumberDisplay(el);
        showToast(`Order cleared — new Order #${newOrderNum} started`, 'info');
        ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: posStore.getCurrentTable(), items: [] } });
      });
    }
  });

  // ── Ellipsis Options Dropdown ────────────────────────────────────────────
  const optionsBtn = el.querySelector('#btn-pos-options');
  const optionsDropdown = el.querySelector('#pos-options-dropdown');

  if (optionsBtn && optionsDropdown) {
    optionsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = optionsDropdown.style.display !== 'none';
      optionsDropdown.style.display = isOpen ? 'none' : 'block';
    });

    // Close on outside click (deduplicated)
    if (optionsDropdownOutsideHandler) {
      document.removeEventListener('click', optionsDropdownOutsideHandler);
    }
    optionsDropdownOutsideHandler = () => {
      optionsDropdown.style.display = 'none';
    };
    document.addEventListener('click', optionsDropdownOutsideHandler);
  }

  // Options dropdown actions
  el.querySelectorAll('.pos-options-action').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (optionsDropdown) optionsDropdown.style.display = 'none';
      const action = btn.dataset.action;
      if (action === 'note') {
        const noteModal = el.querySelector('#pos-note-modal');
        const noteTextarea = el.querySelector('#pos-note-textarea');
        if (noteTextarea) noteTextarea.value = orderNote;
        if (noteModal) noteModal.style.display = 'flex';
      } else if (action === 'customer') {
        const customerModal = el.querySelector('#pos-customer-modal');
        const nameInput = el.querySelector('#pos-customer-name');
        const phoneInput = el.querySelector('#pos-customer-phone');
        if (nameInput) nameInput.value = customerInfo.name;
        if (phoneInput) phoneInput.value = customerInfo.phone;
        if (customerModal) customerModal.style.display = 'flex';
      } else if (action === 'discount') {
        const discountModal = el.querySelector('#pos-discount-modal');
        const listContainer = el.querySelector('#pos-discount-items-container');
        const currentCart = posStore.getCurrentCart();

        if (listContainer) {
          listContainer.innerHTML = currentCart.map((c, i) => `
            <div style="display:flex; justify-content:space-between; align-items:center; background:var(--color-surface-container); border:1px solid var(--color-surface-container-high); padding:10px 12px; border-radius:8px;">
              <div>
                <div style="font-size:13px; font-weight:700; color:var(--color-on-surface);">${c.qty}x ${c.item.name}</div>
                <div style="font-size:11px; color:var(--color-on-surface-variant);">${formatCurrency(c.item.sellingPrice || c.item.price)}</div>
              </div>
              <div style="display:flex; align-items:center; gap:8px;">
                <span style="font-size:12px; color:var(--color-on-surface-variant); font-weight:600;">-₦</span>
                <input type="number" min="0" step="1" class="input pos-item-discount-input" data-index="${i}" value="${c.discount || ''}" placeholder="0" style="width:80px; text-align:center; padding:6px; font-weight:700; background:rgba(0,0,0,0.2); border:1px solid var(--color-primary);">
              </div>
            </div>
          `).join('');
          if (currentCart.length === 0) {
            listContainer.innerHTML = `<div style="text-align:center; font-size:12px; color:var(--color-on-surface-variant); padding:20px;">Cart is empty</div>`;
          }
        }

        if (discountModal) discountModal.style.display = 'flex';
      } else if (action === 'calculator') {
        openChangeCalculator();
      } else if (action === 'no-sale') {
        const activeServer = posStore.getServer();
        requestManagerApproval({
          action: 'NO_SALE_DRAWER',
          title: 'Authorize Cash Drawer Open',
          details: `Manual cash drawer open (No Sale) requested by ${activeServer.name}`,
          requesterName: activeServer.name,
          requesterId: activeServer.id,
          onApproved: () => {
            showToast('Cash drawer opened', 'success');
          }
        });
      } else if (action === 'audit-modal') {
        openCashDrawerAuditModal({ mode: 'Z_REPORT' });
      } else if (action === 'extra-charges') {
        openExtraChargesModal(el);
      }
    });
  });

  // Generic close modals
  el.querySelectorAll('.pos-close-modal').forEach(btn => {
    btn.addEventListener('click', () => {
      const modalId = btn.dataset.modal;
      const modal = el.querySelector(`#${modalId}`);
      if (modal) modal.style.display = 'none';
    });
  });
  el.querySelectorAll('#pos-note-modal, #pos-customer-modal, #pos-discount-modal, #pos-extra-charges-modal').forEach(overlay => {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.style.display = 'none';
    });
  });

  // Save Order Note
  const saveNoteBtn = el.querySelector('#pos-save-note-btn');
  if (saveNoteBtn) {
    saveNoteBtn.addEventListener('click', () => {
      const textarea = el.querySelector('#pos-note-textarea');
      orderNote = textarea ? textarea.value.trim() : '';
      el.querySelector('#pos-note-modal').style.display = 'none';
      showToast(orderNote ? 'Order note saved!' : 'Note cleared.', 'success');
      renderCart(el);
    });
  }

  // Save Customer Info
  const saveCustomerBtn = el.querySelector('#pos-save-customer-btn');
  if (saveCustomerBtn) {
    saveCustomerBtn.addEventListener('click', () => {
      const nameInput = el.querySelector('#pos-customer-name');
      const phoneInput = el.querySelector('#pos-customer-phone');
      customerInfo.name = nameInput ? nameInput.value.trim() : '';
      customerInfo.phone = phoneInput ? phoneInput.value.trim() : '';
      el.querySelector('#pos-customer-modal').style.display = 'none';
      showToast(customerInfo.name ? `Attached: ${customerInfo.name}` : 'Customer info cleared.', 'success');
      renderCart(el);
    });
  }

  // Discount type toggle
  el.querySelectorAll('.pos-discount-type-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      activeDiscount.type = btn.dataset.dtype;
      el.querySelectorAll('.pos-discount-type-btn').forEach(b => {
        const isPercent = b.dataset.dtype === 'percent';
        const isActive = b.dataset.dtype === activeDiscount.type;
        b.style.background = isActive ? (isPercent ? 'rgba(75,220,161,0.15)' : 'rgba(255,184,0,0.15)') : '';
        b.style.borderColor = isActive ? (isPercent ? '#4BDCA1' : '#FFB703') : '';
        b.style.color = isActive ? (isPercent ? '#4BDCA1' : '#FFB703') : '';
      });
      const label = el.querySelector('#pos-discount-label');
      if (label) label.textContent = activeDiscount.type === 'percent' ? 'Discount (%)' : 'Discount ($ amount)';
    });
  });

  // Apply Item-Level Discount
  const applyDiscountBtn = el.querySelector('#pos-apply-discount-btn');
  if (applyDiscountBtn) {
    applyDiscountBtn.addEventListener('click', () => {
      const inputs = el.querySelectorAll('.pos-item-discount-input');
      const currentCart = posStore.getCurrentCart();
      let totalDiscountApplied = 0;

      inputs.forEach(input => {
        const idx = parseInt(input.dataset.index, 10);
        const val = parseFloat(input.value) || 0;
        if (currentCart[idx] && val >= 0) {
          currentCart[idx].discount = val;
          totalDiscountApplied += val;
        }
      });

      el.querySelector('#pos-discount-modal').style.display = 'none';
      if (totalDiscountApplied > 0) {
        showToast(`Item discounts applied!`, 'success');
      }
      renderCart(el);
    });
  }

  // Post-Kitchen Modal Handlers
  const postKitchenSettleBtn = el.querySelector('#btn-post-kitchen-settle');
  const postKitchenPendingBtn = el.querySelector('#btn-post-kitchen-pending');
  const postKitchenModal = el.querySelector('#pos-post-kitchen-modal');

  if (postKitchenSettleBtn) {
    postKitchenSettleBtn.addEventListener('click', () => {
      postKitchenModal.style.display = 'none';
      // Explicitly force the cart UI state to dispatched to bypass 'Update Tab'
      if (typeof posStore !== 'undefined' && posStore.setCartStatus) {
        posStore.setCartStatus(posStore.getCurrentTable(), 'dispatched');
      }
      renderCart(el);
    });
  }

  if (postKitchenPendingBtn) {
    postKitchenPendingBtn.addEventListener('click', () => {
      postKitchenModal.style.display = 'none';
      // Clear cart from UI safely (it is already saved in posStore)
      posStore.resetOrderState();
      updateTableInfo(el);
      updateOrderTypeBadge(el);
      renderCart(el);
      updateOrderNumberDisplay(el);
      renderGrid(el);
      // Open Pending Bills modal
      renderPendingBillsModal(el);
      const pendingModal = el.querySelector('#pos-pending-bills-modal-overlay');
      if (pendingModal) pendingModal.style.display = 'flex';
    });
  }

  // Pending Bills Modal Drawer Handlers
  const pendingModal = el.querySelector('#pos-pending-bills-modal-overlay');
  const openPendingBtn = el.querySelector('#btn-open-pending-bills');
  if (openPendingBtn && pendingModal) {
    openPendingBtn.addEventListener('click', () => {
      // Force a fresh draw: the signature may be unchanged since the drawer was
      // last closed, but the bill may have been settled while it was shut.
      lastRenderedBillsSignature = '';
      renderPendingBillsModal(el);
      pendingModal.style.display = 'flex';
    });
  }

  const openCraveyBtn = el.querySelector('#btn-open-cravey-orders');
  if (openCraveyBtn) {
    openCraveyBtn.addEventListener('click', () => {
      openCraveyOrdersModal();
    });
  }
  if (craveyCountListener) {
    window.removeEventListener('rms:cravey_count', craveyCountListener);
  }
  craveyCountListener = (ev) => {
    const staged = Number(ev?.detail?.staged || 0);
    const lbl = el.querySelector('#pos-cravey-count-label');
    const btn = el.querySelector('#btn-open-cravey-orders');
    if (lbl) lbl.textContent = `Cravey (${staged})`;
    if (btn) {
      btn.style.background = staged > 0 ? 'rgba(245,158,11,0.18)' : 'var(--color-surface-container)';
      btn.style.color = staged > 0 ? '#F59E0B' : 'var(--color-on-surface)';
      btn.style.borderColor = staged > 0 ? '#F59E0B' : 'var(--color-surface-container-highest)';
    }
  };
  window.addEventListener('rms:cravey_count', craveyCountListener);
  refreshCraveyOrders();

  const closePendingBtn = el.querySelector('#btn-close-pending-bills-modal');
  if (closePendingBtn && pendingModal) {
    closePendingBtn.addEventListener('click', () => {
      pendingModal.style.display = 'none';
    });
  }

  // Load and Settle Pending Bill
  const pendingList = el.querySelector('#pos-pending-bills-list');
  if (pendingList && pendingModal) {
    pendingList.addEventListener('click', (e) => {
      const cancelBtn = e.target.closest('.btn-cancel-pending-bill');
      if (cancelBtn) {
        const table = cancelBtn.dataset.table;
        const orderId = cancelBtn.dataset.orderId || table;
        const tab = posStore.getOpenTab(orderId);
        if (!tab) return;
        const orderNum = String(tab.orderId || tab.orderNumber || '').substring(0, 6).toUpperCase() || table;

        // Require manager override for cancellation
        requestManagerApproval({
          action: 'VOID_ORDER',
          title: 'Authorize Order Cancellation',
          details: `Cancel Order #${orderNum} for Table ${table}?\nThis will notify the KDS and restore inventory.`,
          requesterName: posStore.getServer()?.name || 'Staff',
          requesterId: posStore.getServer()?.id || '',
          onApproved: async ({ manager, reason }) => {
            try {
              // Cancel on the server FIRST, then update the screen.
              //
              // Doing it the other way round made a failed cancel look exactly
              // like a successful one: the bill vanished from the list, the
              // stock was handed back locally, and the operator carried on —
              // while the server still held the order and the kitchen still had
              // it. A manager PIN that is wrong, or belongs to someone without
              // the authority to void, is a common enough case that this had to
              // stop lying about it.
              await posStore.cancelOrder(orderId, {
                overridePin: manager.pin || '',
                overrideApproval: manager.approval || '',
                reason,
              });

              updatePendingBillsCount(el);
              renderPendingBillsModal(el);
              renderGrid(el);

              if (posStore.getCurrentTable() === String(table)) {
                posStore.resetOrderState();
              }
              showToast(`Order #${orderNum} cancelled by ${manager.name}`, 'success');
            } catch (err) {
              // Put the screen back in step with the server rather than leaving
              // a bill that is still open hidden from view.
              console.error('[POS] Cancel order failed:', err);
              updatePendingBillsCount(el);
              renderPendingBillsModal(el);
              renderGrid(el);
              showToast(`Cancel failed: ${err.message}`, 'error');
            }
          }
        });
        return;
      }

      const printBtn = e.target.closest('.btn-print-pending-bill');
      if (printBtn) {
        const orderId = printBtn.dataset.orderId || printBtn.dataset.table;
        const tab = posStore.getOpenTab(orderId);
        if (!tab) return;
        const items = Array.isArray(tab.cart) ? tab.cart : [];
        const total = computeTabTotal(tab);
        printReceipt({
          orderId: tab.orderId,
          orderNumber: tab.orderNumber,
          table: getDisplayTableName(tab.table, tab.tableName),
          waiter: tab.waiter || posStore.getServer()?.name || 'Staff',
          items: items.map(c => ({
            name: c.item?.name || c.name || 'Item',
            qty: c.qty || 1,
            price: c.item?.sellingPrice || c.item?.price || 0
          })),
          extraCharges: tab.extraCharges || [],
          extraChargesTotal: tab.extraChargesTotal || 0,
          discountAmount: tab.discountAmount || 0,
          subtotal: tab.subtotal || items.reduce((s, c) => s + ((c.item?.sellingPrice || 0) * (c.qty || 1)), 0),
          tax: tab.tax || 0,
          total,
          paymentMethod: 'WhatsApp Prepaid',
          amountTendered: total,
          changeDue: 0
        }).then(ok => {
          if (ok) showToast(`Receipt sent to printer for #${toDisplayOrderNo(tab.orderId)}`, 'success');
          else showToast('Printer not connected — could not print receipt', 'warning');
        }).catch(() => {
          showToast('Printer not connected — could not print receipt', 'warning');
        });
        return;
      }

      const fulfillBtn = e.target.closest('.btn-fulfill-pending-bill');
      if (fulfillBtn) {
        const table = fulfillBtn.dataset.table;
        const orderId = fulfillBtn.dataset.orderId || table;
        const displayNo = toDisplayOrderNo(orderId) || orderId;
        fulfillBtn.disabled = true;
        fulfillBtn.textContent = 'Completing...';
        fulfillOrder(orderId)
          .then(() => {
            posStore.completeSettlement(table, orderId);
            updatePendingBillsCount(el);
            renderPendingBillsModal(el);
            renderGrid(el);
            showToast(`Order #${displayNo} marked as fulfilled!`, 'success');
          })
          .catch((err) => {
            console.error('[POS] Fulfill order failed:', err);
            fulfillBtn.disabled = false;
            fulfillBtn.innerHTML = `<span class="material-symbols-outlined" style="font-size:18px;">task_alt</span> Mark Fulfilled`;
            showToast(`Could not fulfill order: ${err.message || err}`, 'error');
          });
        return;
      }

      const loadBtn = e.target.closest('.btn-load-pending-bill');
      if (loadBtn) {
        const table = loadBtn.dataset.table;
        const orderId = loadBtn.dataset.orderId || table;
        const tab = posStore.loadOpenTabIntoCart(orderId);
        if (tab) {
          if (tab.discount) {
            activeDiscount = { ...tab.discount };
          } else {
            activeDiscount = { type: 'percent', value: 0 };
          }
          const settleDisplayName = getDisplayTableName(table, tab.tableName);
          const settleTotal = computeTabTotal(tab);
          showToast(`Loaded ${settleDisplayName} bill (${formatCurrency(settleTotal)}) — ready to settle`, 'success');
          pendingModal.style.display = 'none';
          renderGrid(el);
          renderCart(el);
          updateTableInfo(el);
          updateOrderTypeBadge(el);
          updatePendingBillsCount(el);
          ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: table, items: posStore.getCurrentCart() } });
        }
      }
    });
  }

  // Held Orders Modal Drawer Handlers
  const heldModal = el.querySelector('#pos-held-modal-overlay');
  el.querySelector('#btn-open-held-orders')?.addEventListener('click', () => {
    renderHeldOrdersModal(el);
    heldModal.style.display = 'flex';
  });

  el.querySelector('#btn-close-held-modal')?.addEventListener('click', () => {
    heldModal.style.display = 'none';
  });

  // Generic backdrop click-to-close for all modals
  el.querySelectorAll('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', (e) => {
      // Ensure we are clicking the overlay itself, not a child
      if (e.target === overlay) {
        overlay.style.display = 'none';
      }
    });

    const card = overlay.querySelector('.modal-card');
    if (card) {
      card.addEventListener('click', (e) => {
        e.stopPropagation();
      });
    }
  });

  // Quick-Access Change Calculator Handlers
  el.querySelector('#btn-open-change-calculator')?.addEventListener('click', () => {
    openChangeCalculator();
  });
  el.querySelector('#btn-cart-calculator')?.addEventListener('click', () => {
    openChangeCalculator();
  });

  // Resume or Delete Held Order
  el.querySelector('#pos-held-orders-list').addEventListener('click', (e) => {
    const resumeBtn = e.target.closest('.btn-resume-held');
    if (resumeBtn) {
      const heldId = resumeBtn.dataset.id;
      const resumed = posStore.resumeOrder(heldId);
      if (resumed) {
        // Clear the held cart from the table store
        try {
          const tbl = tableStore.getTableByNumber(Number(resumed.table));
          if (tbl) {
            tableStore.updateTable(tbl.id, {
              guestCount: resumed.guests,
              heldCart: null,
            });
          }
        } catch (e) { /* silent */ }

        showToast(`Resumed order for Table ${resumed.table}`, 'success');
        heldModal.style.display = 'none';
        renderGrid(el);
        renderCart(el);
        updateTableInfo(el);
        updateHeldOrdersCount(el);
        ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: posStore.getCurrentTable(), items: posStore.getCurrentCart() } });
      }
      return;
    }

    const deleteBtn = e.target.closest('.btn-delete-held');
    if (deleteBtn) {
      const heldId = deleteBtn.dataset.id;
      const activeServer = posStore.getServer();
      const isManager = ['SUPERADMIN', 'ADMIN', 'MANAGER'].includes(activeServer.role);

      const executeVoid = () => {
        posStore.deleteHeldOrder(heldId);
        renderHeldOrdersModal(el);
        updateHeldOrdersCount(el);
        showToast('Held order cancelled', 'info');
      };

      if (!isManager) {
        requestManagerApproval({
          action: 'VOID_ORDER',
          title: 'Authorize Order Void / Cancellation',
          details: `Permanently cancel held ticket #${heldId}`,
          requesterName: activeServer.name,
          requesterId: activeServer.id,
          onApproved: () => {
            executeVoid();
          }
        });
        return;
      }

      executeVoid();
    }
  });

  // Quick Switch Table Modal
  const tableModal = el.querySelector('#pos-table-modal-overlay');
  el.querySelector('#btn-quick-switch-table').addEventListener('click', () => {
    const grid = el.querySelector('#pos-table-grid');
    if (grid) {
      const ws = (typeof getWorkspaceId === 'function') ? getWorkspaceId() : null;
      let allTables = ws ? tableStore.getTablesForWorkspace(ws) : tableStore.getTables();

      allTables = allTables.filter(t => t.status === 'AVAILABLE' && !String(t.id).startsWith('temp-'));
      const dynamicTables = allTables.map(t => {
        const numStr = String(t.tableNumber);
        return numStr.match(/^\d+$/) ? numStr.padStart(2, '0') : numStr;
      });
      const tablesList = [...dynamicTables, 'Takeout'];
      const curTable = posStore.getCurrentTable();

      grid.innerHTML = tablesList.map(t => {
        const isSelected = t === curTable;
        return `
            <button class="btn ${isSelected ? 'btn-primary' : 'btn-secondary'} pos-select-table-btn" data-table="${t}" style="height:48px; font-weight:700;">
              ${t.startsWith('Bar') || t === 'Takeout' ? t : `Table ${t}`}
            </button>
          `;
      }).join('');
    }
    tableModal.style.display = 'flex';
  });

  el.querySelector('#btn-close-table-modal').addEventListener('click', () => {
    tableModal.style.display = 'none';
  });

  // Event delegation for dynamically generated table buttons
  const gridContainer = el.querySelector('#pos-table-grid');
  if (gridContainer) {
    gridContainer.addEventListener('click', (e) => {
      const btn = e.target.closest('.pos-select-table-btn');
      if (!btn) return;
      const newTbl = btn.dataset.table;
      const oldTbl = posStore.getCurrentTable();
      const isPrevOpenTab = !!(posStore.state.editingOrderId || posStore.getOpenTab(oldTbl));
      const currentCart = [...posStore.getCurrentCart()]; // clone to avoid reference loss
      posStore.switchTable(newTbl);

      if (currentCart.length > 0) {
        const cleanNew = String(newTbl).replace(/^tbl_0*/, '');
        if (!isPrevOpenTab && oldTbl && String(oldTbl) !== cleanNew && posStore.state.tableDrafts) {
          posStore.state.tableDrafts[oldTbl] = [];
        }
        posStore.updateCurrentCart(currentCart);
      }
      showToast(`Switched to ${newTbl === 'Takeout' ? 'Takeout' : `Table ${newTbl}`}`, 'info');
      tableModal.style.display = 'none';
      renderGrid(el);
      renderCart(el);
      updateTableInfo(el);
      updateOrderTypeBadge(el);
      try { ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: newTbl, items: posStore.getCurrentCart() } }); } catch (err) { }
    });
  }

  // Modal Scanner Triggers
  const scannerModal = el.querySelector('#pos-scanner-modal-overlay');
  const manualInput = el.querySelector('#pos-scanner-manual-input');

  el.querySelector('#btn-open-scanner-modal')?.addEventListener('click', () => {
    scannerModal.style.display = 'flex';
    manualInput.value = '';
    manualInput.focus();
  });

  el.querySelector('#btn-close-scanner-modal').addEventListener('click', () => {
    stopCameraScanner(el);
    scannerModal.style.display = 'none';
  });

  // Manual Scanner Form Submission
  el.querySelector('#pos-manual-barcode-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const sku = manualInput.value.trim();
    if (sku) {
      handleScannedBarcode(sku, el);
      manualInput.value = '';
      manualInput.focus();
    }
  });

  // Camera Scanner Toggle
  const cameraBtn = el.querySelector('#btn-toggle-camera-scanner');
  cameraBtn.addEventListener('click', () => {
    if (cameraStream) {
      stopCameraScanner(el);
    } else {
      startCameraScanner(el);
    }
  });

  // Hardware Scanner Listener (USB / Bluetooth Keydown Buffer)
  window.onkeydown = (e) => {
    if (!e || typeof e.key !== 'string') return;
    const activeEl = document.activeElement;
    if (activeEl && activeEl.tagName === 'INPUT' && activeEl.id !== 'pos-scanner-manual-input') {
      return;
    }

    const now = Date.now();
    if (now - lastKeyTime > 120) {
      barcodeBuffer = '';
    }
    lastKeyTime = now;

    if (e.key === 'Enter') {
      if (barcodeBuffer.length >= 2) {
        e.preventDefault();
        handleScannedBarcode(barcodeBuffer.trim(), el);
        barcodeBuffer = '';
      }
    } else if (e.key.length === 1) {
      barcodeBuffer += e.key;
    }
  };

  // Server Switcher Modal Triggers & Event Handlers
  const serverSwitcherBtn = el.querySelector('#btn-pos-server-switcher');
  const serverModal = el.querySelector('#pos-server-switcher-modal');
  const closeServerModalBtn = el.querySelector('#btn-close-server-modal');
  if (serverSwitcherBtn && serverModal) {
    serverSwitcherBtn.addEventListener('click', () => {
      const rect = serverSwitcherBtn.getBoundingClientRect();
      const card = serverModal.querySelector('#pos-server-switcher-card');
      if (card) {
        card.style.top = (rect.bottom + 8) + 'px';
        card.style.left = rect.left + 'px';
      }
      serverModal.style.display = 'block';
    });
    serverModal.addEventListener('click', (e) => {
      if (e.target === serverModal) serverModal.style.display = 'none';
    });
  }

  if (closeServerModalBtn && serverModal) {
    closeServerModalBtn.addEventListener('click', () => {
      serverModal.style.display = 'none';
    });
  }

  const clockoutBtn = el.querySelector('#btn-server-clockout');
  if (clockoutBtn) {
    clockoutBtn.addEventListener('click', async (e) => {
      const activeServer = posStore.getServer();
      const blockers = posStore.getLogoutBlockers();

      const isCashManager = staffStore.isCashHandler(activeServer.id);

      if (isCashManager) {
        // Check if last clocked-in cash handler (in this workspace)
        const clockedIn = staffStore.getState().clockedInStaff || {};
        const activeCashHandlers = Object.entries(clockedIn)
          .filter(([id, data]) => !data.clockOutTime && data.status !== 'CLOSED')
          .filter(([id]) => staffStore.isCashHandler(id))
          .map(([id]) => id);

        if (activeCashHandlers.length <= 1 && activeCashHandlers.includes(activeServer.id)) {
          // Only force the Z-Report while one is actually owed. Once Audit & Close
          // has been submitted there are no unreported sales, so they may log out
          // and finish with the fingerprint scanner.
          if (auditStore.hasUnreportedSales()) {
            showToast("You are the last Z-Report Manager on duty. You must use 'Audit & Close (Z-Report)' to submit the Z-Report and end your shift.", "error");
            return;
          }
          // Z-Report is done: make sure the server actually has it, because it
          // refuses the fingerprint clock-out until it does.
          const stillUnsynced = await auditStore.retryUnsyncedZReports();
          if (stillUnsynced > 0) {
            showToast("Your Z-Report has not reached the server yet. Check the connection and try again.", "error");
            return;
          }
        }
      }

      const totalPending = blockers.pendingCount + blockers.heldCount;
      if (totalPending > 0) {
        if (!await showConfirm(`shea you no go clear those bills first? You have ${totalPending} pending/held orders. If you log out now, they will remain active for the rest of the team.`, e.currentTarget, { okLabel: 'I go run am later', cancelLabel: 'Cancel' })) {
          return;
        }
      } else {
        if (!await showConfirm(`Log out ${activeServer.name}?`, e.currentTarget, { okLabel: 'Log Out' })) {
          return;
        }
      }

      // The "Log Out" button on POS just locks the session, but we do NOT clock them out 
      // of attendance because attendance uses fingerprint. We just clear the active server.
      // However, we still need to clear their local session summary.
      const summary = staffStore.clockOut(activeServer.id);
      const earnedSales = summary ? summary.shiftSales : 0;
      showToast(`${activeServer.name} logged out of terminal (${formatCurrency(earnedSales)} session sales). Scan fingerprint to clock out of attendance.`, 'info', 6000);
      serverModal.style.display = 'none';
      posStore.clearServer();
      updateServerPill(el);
      updateTableInfo(el);
    });
  }

  const endShiftAuditBtn = el.querySelector('#btn-server-end-shift-audit');
  if (endShiftAuditBtn) {
    endShiftAuditBtn.addEventListener('click', () => {
      serverModal.style.display = 'none';
      const activeServer = posStore.getServer();
      const isCashManager = staffStore.isCashHandler(activeServer?.id);

      openCashDrawerAuditModal({
        mode: isCashManager ? 'Z_REPORT' : 'X_REPORT',
        onComplete: async (zReport) => {
          // The audit modal shows the single "Shift closed — place your finger on
          // the scanner" screen. Underneath it, we clear the active server and stay on POS.
          posStore.clearServer();
          updateServerPill(el);
          updateTableInfo(el);
        }
      });
    });
  }

  const setFloatBtn = el.querySelector('#btn-server-set-float');
  const floatModal = el.querySelector('#pos-float-modal');
  const floatInput = el.querySelector('#pos-float-input');
  const waitModal = el.querySelector('#pos-float-wait-modal');

  if (setFloatBtn && floatModal && floatInput) {
    // When true the float modal cannot be dismissed: the cash handler must enter
    // the opening float (0 is allowed) before using the register.
    let floatMandatory = false;
    const floatCancelBtn = el.querySelector('#pos-float-cancel');
    const floatTitle = floatModal.querySelector('h3');
    const floatDesc = floatModal.querySelector('p');

    const showFloatModal = (mandatory) => {
      floatMandatory = mandatory;
      serverModal.style.display = 'none';
      if (waitModal) waitModal.style.display = 'none';
      floatInput.value = mandatory ? '' : (auditStore.getOpeningFloat() || '');
      if (floatCancelBtn) floatCancelBtn.style.display = mandatory ? 'none' : '';
      if (floatTitle) floatTitle.textContent = mandatory ? 'Enter Opening Float' : 'Set Opening Float';
      if (floatDesc) {
        floatDesc.textContent = mandatory
          ? 'Enter the cash in the drawer to start this shift (enter 0 if the drawer is empty):'
          : 'Enter new opening float for this shift:';
      }
      floatModal.style.display = 'flex';
      setTimeout(() => floatInput.focus(), 100);
    };

    const updateFloatModalsVisibility = () => {
      const isAllWsView = !currentWorkspace || currentWorkspace === '' || currentWorkspace === 'ALL' || currentWorkspace === 'GLOBAL';
      if (isAllWsView || !auditStore.isFloatPending()) {
        if (floatModal) floatModal.style.display = 'none';
        if (waitModal) waitModal.style.display = 'none';
        return;
      }

      const activeServerId = posStore.getServer()?.id;
      const canSet = canUserSetOpeningFloat(activeServerId);
      if (canSet) {
        if (waitModal) waitModal.style.display = 'none';
        showFloatModal(true);
      } else {
        // Do not stop other users who are not cash handlers from taking/processing orders
        if (floatModal) floatModal.style.display = 'none';
        if (waitModal) waitModal.style.display = 'none';
      }
    };

    const doSetFloat = () => showFloatModal(false);

    setFloatBtn.addEventListener('click', () => {
      if (auditStore.isFloatSetManually()) {
        requestManagerApproval({
          action: 'SECURITY_OVERRIDE',
          title: 'Manager Approval Required',
          details: 'Authorize changing the opening float mid-shift',
          onApproved: () => doSetFloat()
        });
      } else {
        showFloatModal(true);
      }
    });

    floatCancelBtn?.addEventListener('click', () => {
      if (floatMandatory) return;
      floatModal.style.display = 'none';
    });

    const confirmFloat = () => {
      const num = parseFloat(floatInput.value);
      if (!isNaN(num) && num >= 0) {
        auditStore.setOpeningFloat(num, posStore.getServer()?.id);
        showToast(`Opening float set to ${formatCurrency(num)}`, 'success');
        floatMandatory = false;
        if (floatModal) floatModal.style.display = 'none';
        if (waitModal) waitModal.style.display = 'none';

        // Also update the button text if server modal is reopened
        if (setFloatBtn) {
          setFloatBtn.innerHTML = `<span class="material-symbols-outlined" style="font-size:15px;">payments</span> Set Opening Float (Current: ${formatCurrency(num)})`;
        }
        renderCart(el);
      } else {
        showToast("Enter the opening float amount (0 or more)", "error");
      }
    };
    el.querySelector('#pos-float-confirm').addEventListener('click', confirmFloat);
    floatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); confirmFloat(); }
    });

    floatModal.addEventListener('click', (e) => {
      if (e.target === floatModal && !floatMandatory) floatModal.style.display = 'none';
    });

    const waitRefreshBtn = el.querySelector('#pos-float-wait-refresh');
    if (waitRefreshBtn) {
      waitRefreshBtn.addEventListener('click', async () => {
        waitRefreshBtn.disabled = true;
        const originalHtml = waitRefreshBtn.innerHTML;
        waitRefreshBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px; animation:spin 1s linear infinite;">sync</span> Checking...';
        try {
          await auditStore.syncCurrentShiftFromBackend();
          if (!auditStore.isFloatPending()) {
            showToast('Opening float is active! You can now take orders.', 'success');
            updateFloatModalsVisibility();
            renderCart(el);
          } else {
            showToast('Opening float has not been set yet. Please meet Cash Handler or Super Admin.', 'info');
          }
        } catch (err) {
          showToast('Could not check float status. Check connection.', 'error');
        } finally {
          waitRefreshBtn.disabled = false;
          waitRefreshBtn.innerHTML = originalHtml;
        }
      });
    }

    // Only Cash Handlers and Super Admins see the float input modal;
    // other users see an informational notice telling them to meet the Cash Handler or Super Admin.
    updateFloatModalsVisibility();
  }

  // Initialize Draggable Resizer Edge
  initCartResizer(el);
}

/* ── Resizable Cart Drag Logic ───────────────────────────────────────────── */

function initCartResizer(el) {
  const resizer = el.querySelector('#pos-cart-resizer');
  const cartPanel = el.querySelector('#pos-cart-panel');
  if (!resizer || !cartPanel) return;

  const splitPane = el.querySelector('#pos-split-pane') || cartPanel.closest('.split-pane');
  const MIN_LEFT_PANE_WIDTH = 240;

  const getZoomFactor = () => {
    const ref = splitPane || cartPanel;
    if (ref && ref.clientWidth > 0) {
      const z = ref.getBoundingClientRect().width / ref.clientWidth;
      if (z > 0.25 && z < 4) return z;
    }
    return 1;
  };

  const isSideBySideMode = () => {
    if (!splitPane || !document.body.contains(cartPanel)) return false;
    const cs = window.getComputedStyle(cartPanel);
    return cs.position !== 'fixed' && window.getComputedStyle(splitPane).flexDirection === 'row';
  };

  const getCartBounds = () => {
    const paneCssWidth = splitPane && splitPane.clientWidth > 0
      ? splitPane.clientWidth
      : Math.floor(window.innerWidth / getZoomFactor());
    const maxByLeftSpace = Math.max(200, paneCssWidth - MIN_LEFT_PANE_WIDTH);
    const maxByRatio = Math.floor(paneCssWidth * 0.68);
    const maxAllowed = Math.min(MAX_CART_WIDTH, maxByLeftSpace, maxByRatio);
    const minAllowed = Math.min(MIN_CART_WIDTH, maxAllowed);
    return { minAllowed, maxAllowed };
  };

  const syncCartLayoutWidth = () => {
    if (!isSideBySideMode()) {
      cartPanel.style.width = '';
      cartPanel.style.flex = '';
      if (document.documentElement) {
        document.documentElement.style.removeProperty('--pos-cart-width');
      }
      return;
    }
    const { minAllowed, maxAllowed } = getCartBounds();
    const clamped = Math.min(Math.max(getSavedCartWidth(), minAllowed), maxAllowed);
    cartPanel.style.width = `${clamped}px`;
    cartPanel.style.flex = `0 0 ${clamped}px`;
    document.documentElement.style.setProperty('--pos-cart-width', `${clamped}px`);
  };

  // Immediately apply clamped width on mount & re-clamp on viewport/orientation resize
  syncCartLayoutWidth();
  const onViewportResize = () => {
    if (!document.body.contains(cartPanel)) {
      window.removeEventListener('resize', onViewportResize);
      return;
    }
    syncCartLayoutWidth();
  };
  window.addEventListener('resize', onViewportResize);

  let isDragging = false;
  let startX = 0;
  let startWidth = 0;
  let lastDragWidth = 0; // tracks the last width computed during drag move
  let hasMoved = false;  // guards against pointercancel saving startWidth as 'dragged' width
  let activePointerId = null;

  const persistWidth = (widthToSave) => {
    const finalWidth = Math.min(Math.max(Math.round(widthToSave), MIN_CART_WIDTH), MAX_CART_WIDTH);
    cartPanel.style.width = `${finalWidth}px`;
    cartPanel.style.flex = `0 0 ${finalWidth}px`;
    if (document.documentElement) {
      document.documentElement.style.setProperty('--pos-cart-width', `${finalWidth}px`);
    }
    try {
      safeSetStorage(STORAGE_CART_WIDTH_KEY, String(finalWidth));
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_CART_WIDTH_KEY, String(finalWidth));
      }
    } catch (_) { }
    return finalWidth;
  };

  const onDragMove = (clientX) => {
    if (!isDragging || !isSideBySideMode()) return;
    const zoom = getZoomFactor();
    const deltaX = (startX - clientX) / zoom;
    const { minAllowed, maxAllowed } = getCartBounds();
    const newWidth = Math.min(Math.max(startWidth + deltaX, minAllowed), maxAllowed);
    lastDragWidth = persistWidth(newWidth); // always store what we actually rendered
    hasMoved = true;
  };

  const onGlobalPointerMove = (e) => {
    if (!isDragging) return;
    if (e.cancelable) e.preventDefault();
    onDragMove(e.clientX);
  };

  const onGlobalTouchMove = (e) => {
    if (!isDragging) return;
    if (e.touches && e.touches[0]) {
      if (e.cancelable) e.preventDefault();
      onDragMove(e.touches[0].clientX);
    }
  };

  const cleanupListeners = () => {
    window.removeEventListener('pointermove', onGlobalPointerMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onPointerCancel);
    window.removeEventListener('touchmove', onGlobalTouchMove);
    window.removeEventListener('touchend', onDragEnd);
    window.removeEventListener('touchcancel', onDragEnd);
    window.removeEventListener('mousemove', onGlobalPointerMove);
    window.removeEventListener('mouseup', onDragEnd);
  };

  const commitDrag = () => {
    resizer.classList.remove('pos-cart-resizer--dragging');
    document.body.classList.remove('pos-resizing');
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = false;

    if (activePointerId !== null && resizer.releasePointerCapture) {
      try { resizer.releasePointerCapture(activePointerId); } catch (_) { }
    }
    activePointerId = null;
    cleanupListeners();

    // Prefer lastDragWidth (set during move), then panel's actual rendered width.
    // NEVER fall back to startWidth – that would silently undo the drag.
    const zoom = getZoomFactor();
    const saveWidth = hasMoved ? lastDragWidth
      : (cartPanel.offsetWidth || (cartPanel.getBoundingClientRect().width / zoom) || getSavedCartWidth());
    persistWidth(saveWidth);
    hasMoved = false;
  };

  const onDragEnd = () => {
    if (!isDragging) return;
    isDragging = false;
    commitDrag();
  };

  // pointercancel: only commit the drag if actual movement happened;
  // otherwise restore the saved width (the finger never reached the handle).
  const onPointerCancel = () => {
    if (!isDragging) return;
    isDragging = false;
    resizer.classList.remove('pos-cart-resizer--dragging');
    document.body.classList.remove('pos-resizing');
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = false;
    if (activePointerId !== null && resizer.releasePointerCapture) {
      try { resizer.releasePointerCapture(activePointerId); } catch (_) { }
    }
    activePointerId = null;
    cleanupListeners();
    if (hasMoved && lastDragWidth >= MIN_CART_WIDTH) {
      // Real drag that was cancelled mid-air – save what we have
      persistWidth(lastDragWidth);
    } else {
      // No real movement – cancel silently, restore visual state
      syncCartLayoutWidth();
    }
    hasMoved = false;
  };

  const onDragStart = (clientX, pointerId, e) => {
    // Guard: prevent double-firing from simultaneous pointerdown + touchstart on Android
    if (isDragging) return;
    if (e && e.cancelable) e.preventDefault();
    isDragging = true;
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = true;
    hasMoved = false;
    lastDragWidth = 0;
    startX = clientX;
    startWidth = cartPanel.offsetWidth || getSavedCartWidth();
    activePointerId = pointerId !== undefined ? pointerId : null;

    resizer.classList.add('pos-cart-resizer--dragging');
    document.body.classList.add('pos-resizing');

    if (pointerId !== undefined && resizer.setPointerCapture) {
      try { resizer.setPointerCapture(pointerId); } catch (_) { }
    }

    // Attach to window so drag movements and releases anywhere on screen are captured
    window.addEventListener('pointermove', onGlobalPointerMove, { passive: false });
    window.addEventListener('pointerup', onDragEnd);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('touchmove', onGlobalTouchMove, { passive: false });
    window.addEventListener('touchend', onDragEnd);
    window.addEventListener('touchcancel', onDragEnd);
    window.addEventListener('mousemove', onGlobalPointerMove);
    window.addEventListener('mouseup', onDragEnd);
  };

  // On Android WebView, a finger touch fires BOTH pointerdown AND touchstart.
  // We only need one – pointer events subsume touch events on modern browsers.
  // Using pointerdown alone prevents the double-start guard from being needed
  // for the typical Android case; touchstart is kept as fallback for older WebViews.
  resizer.addEventListener('pointerdown', (e) => {
    // For pointer events generated by touch, e.pointerType === 'touch'.
    // We handle it here; suppress the subsequent touchstart.
    onDragStart(e.clientX, e.pointerId, e);
  });

  // Fallback: handle touchstart only if pointerdown did NOT already start a drag
  // (i.e., on very old WebViews that don't support pointer events for touch).
  resizer.addEventListener('touchstart', (e) => {
    if (isDragging) return; // pointerdown already handled it
    if (e.touches && e.touches[0]) {
      onDragStart(e.touches[0].clientX, undefined, e);
    }
  }, { passive: false });

  resizer.addEventListener('mousedown', (e) => {
    onDragStart(e.clientX, undefined, e);
  });

  // Double-click or double-tap to reset to default width
  resizer.addEventListener('dblclick', () => {
    persistWidth(DEFAULT_CART_WIDTH);
    showToast(`Cart sidebar reset to ${DEFAULT_CART_WIDTH}px`, 'info');
  });
}

/* ── Barcode Processing Logic ────────────────────────────────────────────── */

function handleScannedBarcode(sku, el) {
  const item = inventoryStore.getBySku(sku);

  // 1. Barcode not recognized
  if (!item) {
    showToast(`Barcode not recognized: "${sku}"`, 'error');
    return;
  }

  // 2. Out of stock check
  if (item.quantity <= 0) {
    showToast(`Item "${item.name}" is out of stock!`, 'error');
    return;
  }

  // 3. Match & Append to active cart
  const cart = posStore.getCurrentCart();
  const existing = cart.find(c => c.item.id === item.id);
  if (existing) {
    if (existing.qty < item.quantity) {
      existing.qty++;
      lastScannedItemId = item.id;
      playScanBeep();
      triggerScannerBadgeFlash();
      posStore.updateCurrentCart(cart);
      showToast(`Scanned: ${item.name} (+1)`, 'success');
    } else {
      showToast(`Item "${item.name}" is at maximum available stock limit`, 'error');
      return;
    }
  } else {
    cart.push({ item, qty: 1, notes: '' });
    lastScannedItemId = item.id;
    playScanBeep();
    triggerScannerBadgeFlash();
    posStore.updateCurrentCart(cart);
    showToast(`Scanned: ${item.name}`, 'success');
  }

  renderGrid(el);
  renderCart(el);
}

/* ── Camera Scanner Implementation ───────────────────────────────────────── */

async function startCameraScanner(el) {
  const container = el.querySelector('#camera-viewfinder-container');
  const video = el.querySelector('#camera-scanner-video');
  const btn = el.querySelector('#btn-toggle-camera-scanner');

  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }
    });
    video.srcObject = cameraStream;
    container.style.display = 'block';
    btn.textContent = 'Stop Camera';
    btn.classList.add('btn-primary');

    if ('BarcodeDetector' in window) {
      const detector = new window.BarcodeDetector({ formats: ['qr_code', 'ean_13', 'ean_8', 'code_128', 'code_39', 'upc_a'] });
      cameraScanInterval = setInterval(async () => {
        try {
          const barcodes = await detector.detect(video);
          if (barcodes.length > 0) {
            const raw = barcodes[0].rawValue;
            handleScannedBarcode(raw, el);
            stopCameraScanner(el);
            el.querySelector('#pos-scanner-modal-overlay').style.display = 'none';
          }
        } catch (err) {
          // Frame error ignored
        }
      }, 400);
    }
  } catch (err) {
    showToast('Camera permission denied or camera not available', 'error');
    stopCameraScanner(el);
  }
}

function stopCameraScanner(el) {
  if (cameraScanInterval) {
    clearInterval(cameraScanInterval);
    cameraScanInterval = null;
  }
  if (cameraStream) {
    cameraStream.getTracks().forEach(track => track.stop());
    cameraStream = null;
  }
  const container = el.querySelector('#camera-viewfinder-container');
  const btn = el.querySelector('#btn-toggle-camera-scanner');
  if (container) container.style.display = 'none';
  if (btn) {
    btn.textContent = 'Start Camera';
    btn.classList.remove('btn-primary');
  }
}

/* ── Submit Order & End-to-End State Sync ─────────────────────────────────── */

/* ── Quick repeat-order guard ─────────────────────────────────────────────
 * Ringing the exact same items seconds after placing an order is nearly always
 * a double-tap or a guest repeating themselves, not a second sale. We ask
 * before billing twice; declining reopens the original bill so the guest pays
 * the order that already exists. Payment is never inferred from the guest —
 * only staff confirming in the payment modal settles an order.
 */
const RECENT_ORDER_STORAGE_KEY = 'rms.pos.recentOrders';
const REPEAT_ORDER_WINDOW_MS = 2 * 60 * 1000;

function cartSignature(cart) {
  return (Array.isArray(cart) ? cart : [])
    .map(c => [
      String(c.item?.id || c.item?.name || ''),
      Number(c.qty) || 0,
      Number(c.discount) || 0,
      String(c.notes || '')
    ].join(':'))
    .sort()
    .join('|');
}

function readRecentOrders() {
  try {
    const list = JSON.parse(window.localStorage.getItem(RECENT_ORDER_STORAGE_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function writeRecentOrders(list) {
  try {
    window.localStorage.setItem(RECENT_ORDER_STORAGE_KEY, JSON.stringify(list.slice(-20)));
  } catch { /* storage full / unavailable — the guard simply stays quiet */ }
}

function rememberRecentOrder(entry) {
  const list = readRecentOrders().filter(r => r.orderId !== entry.orderId);
  list.push(entry);
  writeRecentOrders(list);
}

function forgetRecentOrder(orderId) {
  if (!orderId) return;
  writeRecentOrders(readRecentOrders().filter(r => r.orderId !== orderId));
}

async function submitOrder(el) {
  const isAll = !currentWorkspace || currentWorkspace === '' || currentWorkspace === 'ALL' || currentWorkspace === 'GLOBAL';
  if (isAll) {
    showToast('Orders cannot be created in "All" view. Switch to Restaurant or Bar & Grill.', 'warning');
    return;
  }

  const activeServerId = posStore.getServer()?.id;
  const isCash = canUserSetOpeningFloat(activeServerId);
  if (isCash && !auditStore.isShiftOpen()) {
    showToast('Please enter opening float before processing orders for this shift.', 'error');
    const floatModal = document.querySelector('#pos-float-modal');
    if (floatModal) floatModal.style.display = 'flex';
    return;
  }

  const cart = posStore.getCurrentCart();
  if (cart.length === 0) return;

  const orderBtn = el.querySelector('#pos-place-order');
  const currentTable = posStore.getCurrentTable();
  const taxRate = settingsStore.getTaxRate();
  const taxInclusive = settingsStore.isTaxInclusive();
  const extraCharges = posStore.getExtraCharges(currentTable);
  const totals = (typeof window.calculateCartTotals === 'function')
    ? window.calculateCartTotals(cart, activeDiscount, taxRate, taxInclusive, extraCharges)
    : { subtotal: 0, discountAmount: 0, taxableSubtotal: 0, tax: 0, extraChargesTotal: 0, total: 0 };
  const subtotal = totals.subtotal;
  const discountAmount = totals.discountAmount;
  const discounted = totals.taxableSubtotal;
  const tax = totals.tax;
  const extraChargesTotal = totals.extraChargesTotal;
  const total = totals.total;
  const orderType = posStore.getOrderType();
  const isWalkIn = orderType === 'WALK_IN';
  const isDelivery = orderType === 'DELIVERY';
  const isDineIn = !isWalkIn && !isDelivery;
  const isDirectCheckout = isWalkIn || isDelivery;
  let cartStatus = posStore.getCartStatus(currentTable);

  // Dine-in Table Validation
  if (isDineIn && (String(currentTable).startsWith('Walk-in') || String(currentTable) === 'Takeout' || String(currentTable) === 'Delivery')) {
    showToast("Please select a table for this Dine-in order first.", "warning");
    if (orderBtn) {
      orderBtn.disabled = false;
      orderBtn.textContent = 'Send to Kitchen';
    }
    return;
  }

  // Checkout Validation — payment method must be manually selected
  if (!isDineIn || cartStatus === 'dispatched') {
    if (!selectedPaymentMethod) {
      showToast(`Select a payment method first. Sodiq! ☺`, 'warning');
      return;
    }
  }

  // ── Repeat-order guard ───────────────────────────────────────────────────
  // Only when this click would CREATE a new bill. Re-sending an existing tab
  // (dirty / dispatched) is an update, not a duplicate.
  const guardSettle = posStore.getSettleData(currentTable);
  const guardIsNewBill = !posStore.state.editingOrderId && !(cartStatus === 'dirty' && guardSettle?.orderId);
  if (guardIsNewBill) {
    const signature = cartSignature(cart);
    const now = Date.now();
    const previous = readRecentOrders()
      .filter(r => r.signature === signature &&
        r.orderType === orderType &&
        (now - (r.at || 0)) <= REPEAT_ORDER_WINDOW_MS)
      .sort((a, b) => (b.at || 0) - (a.at || 0))[0];

    if (previous) {
      const agoSeconds = Math.max(1, Math.round((now - (previous.at || now)) / 1000));
      const previousNo = toDisplayOrderNo(previous.orderId);
      const proceed = await showConfirm(
        `Order #${previousNo} with these exact same items was placed ${agoSeconds}s ago.\n\nProcess this as a NEW order? Choose "Open #${previousNo}" to take payment on the original instead.`,
        orderBtn,
        { okLabel: 'Process Again', cancelLabel: `Open #${previousNo}` }
      );

      if (!proceed) {
        const originalTab = posStore.getOpenTab(previous.orderId);
        if (originalTab) {
          posStore.loadOpenTabIntoCart(previous.orderId);
          updateOrderTypeBadge(el);
          updateTableInfo(el);
          renderGrid(el);
          renderCart(el);
          showToast(`Original order #${previousNo} re-opened — collect payment to close it. A guest saying they paid is not a payment; staff must confirm it here.`, 'info', 7000);
        } else {
          showToast(`Order #${previousNo} is already settled. Only place another order once the guest confirms they want it.`, 'warning', 7000);
        }
        if (orderBtn) {
          orderBtn.disabled = false;
          orderBtn.textContent = isDirectCheckout
            ? (isDelivery ? 'Checkout (Delivery)' : 'Checkout')
            : (cartStatus === 'dirty' ? 'Update Tab & Send to Kitchen' : 'Send to Kitchen');
        }
        return;
      }
    }
  }

  if (orderBtn) {
    orderBtn.disabled = true;
    orderBtn.textContent = 'Processing...';
  }

  // Get existing orderId for dirty tabs to avoid duplicating orders on update
  const settleData = posStore.getSettleData(currentTable);
  const existingOrderId = settleData?.orderId;
  const targetOrderId = posStore.state.editingOrderId || ((cartStatus === 'dirty' && existingOrderId) ? existingOrderId : generateShortId());

  // Enforce locking the current table to this order if it's already editing
  if (posStore.state.editingOrderId) {
    posStore.state.editingOrderId = targetOrderId;
  }

  const isBrandNewOrder = !posStore.state.editingOrderId && !(cartStatus === 'dirty' && existingOrderId);
  const orderNumber = 0;

  // Get workspace from user's JWT context
  const workspaceId = getWorkspaceId();
  function generateUUID() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  let actualTableId = currentTable;
  if (!isWalkIn) {
    const effectiveWs = posStore.state.orderWorkspace || workspaceId || null;
    let tObj = null;
    if (posStore.state._tableId) {
      const t = tableStore.getTableById(posStore.state._tableId);
      if (t && (!effectiveWs || (t.workspace_id || t.workspaceId) === effectiveWs)) {
        tObj = t;
      }
    }
    if (!tObj) {
      tObj = tableStore.getTableByNumber(Number(currentTable), effectiveWs) ||
        tableStore.getTableByNumber(String(currentTable).replace(/^0+/, ''), effectiveWs) ||
        tableStore.getTableById(currentTable);
    }
    if (tObj) {
      actualTableId = tObj.id;
    } else if (posStore.state.originalTableId) {
      actualTableId = posStore.state.originalTableId;
    } else if (!isNaN(Number(currentTable))) {
      actualTableId = 'tbl_' + String(currentTable).padStart(4, '0');
    }
  }

  const req = {
    order_id: targetOrderId,
    idempotency_key: generateUUID(),
    workspace_id: posStore.state.orderWorkspace || workspaceId || '',
    source: 'WAITSTAFF_TABLET',
    order_type: orderType,
    table_id: isDineIn ? actualTableId : (isDelivery ? 'Delivery' : (String(currentTable).startsWith('Walk-in') || currentTable === 'Takeout' ? currentTable : 'Takeout')),
    extra_charges: extraCharges,
    extra_charges_total: extraChargesTotal,
    table_label: (() => {
      const ctx = posStore.getTableContext();
      // Use resolved name if clean, else build from tableNumber
      if (ctx.tableName && !ctx.tableName.match(/^Table [a-z0-9]{6,}$/i)) return ctx.tableName;
      if (isDineIn) {
        const effectiveWs = posStore.state.orderWorkspace || workspaceId || null;
        const tObj = tableStore.getTableByNumber(Number(currentTable), effectiveWs) ||
          tableStore.getTableByNumber(Number(String(currentTable).replace(/^0+/, '')), effectiveWs) ||
          tableStore.getTableById(currentTable);
        if (tObj) return `Table ${String(tObj.tableNumber).padStart(2, '0')}`;
        const n = parseInt(currentTable, 10);
        if (!isNaN(n)) return `Table ${String(n).padStart(2, '0')}`;
      }
      return isDelivery ? 'Delivery' : (isWalkIn ? (currentTable || 'Takeout') : `Table ${currentTable}`);
    })(),
    order_number: orderNumber,
    guests: posStore.getGuests() || 2,
    waiter_name: posStore.getServer()?.name || 'Staff',
    defer_inventory: !isDineIn,
    items: cart.map(c => ({
      item_id: c.item.id,
      name: c.item.name,
      entity_id: c.item.entity || 'RESTAURANT',
      product_group: (c.item.productGroup || c.item.product_group || c.product_group || '').toUpperCase(),
      quantity: c.qty,
      discount: c.discount || 0,
      notes: c.notes,
      printed: (c.kitchen_status === 'dispatched' || c.kitchen_status === 'PRINTED' || c.kitchen_status === 'PRINTED_SILENTLY' || c.printed === true)
    }))
  };

  // ─── Kitchen Print Dispatch ───────────────────────────────────────────────
  //
  // Walk-in only: dispatches EXCLUSIVE items immediately on "Checkout" so the
  // kitchen gets its ticket before the payment modal opens. Normal items never
  // need a KOT for walk-ins (they have no KDS entity). Dine-in orders have their
  // sub-tickets generated by the backend inside CreateOrder — this function is
  // intentionally NOT called for dine-in (see guard at the call site).
  //
  // Printer-failure logic:
  //  1. If the exclusive printer is already flagged offline (from a previous
  //     failure), always show the reroute modal so the manager can confirm before
  //     every KOT (option a: "always prompt until manager resets").
  //  2. On a fresh dispatch, if no exclusive printer is mapped → show modal.
  //  3. If the API call returns PRINTER_UNREACHABLE (500) → show modal AND set
  //     the offline flag so future orders are also prompted.
  //
  const triggerKitchenPrint = async (cart, orderId, orderNumber) => {
    // Only care about items not yet dispatched to kitchen
    const unprintedItems = cart.filter(i => i.kitchen_status === 'PENDING_PRINT' || !i.kitchen_status);

    // Only EXCLUSIVE items need a KOT for walk-in orders
    // Use toUpperCase() comparison so casing differences never silently break this
    const exclusiveItems = unprintedItems.filter(
      i => ((i.item?.productGroup || i.item?.product_group || i.product_group) || '').toUpperCase() === 'EXCLUSIVE' || ((i.item?.productGroup || i.item?.product_group || i.product_group) || '').toUpperCase() === 'STANDARD'
    );

    console.log('[KOT] triggerKitchenPrint called. orderId:', orderId, 'cart:', cart.map(i => ({ name: i.item?.name, pg: i.item?.productGroup || i.item?.product_group })));
    console.log('[KOT] unprintedItems:', unprintedItems.length, ' exclusiveItems:', exclusiveItems.length);

    if (exclusiveItems.length === 0) {
      // Scenario 1: Normal items only — no KOT needed, proceed silently
      console.warn('[KOT] No exclusive items found in cart — skipping KOT. Cart productGroups:', cart.map(i => i.item?.productGroup || i.item?.product_group || i.product_group || '(none)'));
      return false;
    }

    const activeWs = getWorkspaceId();

    // Check offline session flag (from a previous failure this session)
    const offlineState = settingsStore.getExclusivePrinterOffline();

    // Determine if we need the reroute modal before even trying the API:
    //  - Printer was already flagged offline this session
    //  - No exclusive printer is mapped for this workspace
    const hw = settingsStore.getHardware();
    const mappings = hw.exclusivePrinters || {};
    const hasExclusiveMapping = (mappings[activeWs] || []).length > 0;

    // Auto-reset the offline flag if an exclusive printer is now properly assigned.
    // This prevents a stale offline flag from permanently blocking auto-dispatch
    // after the printer is reconnected or reconfigured.
    if (hasExclusiveMapping && offlineState.offline) {
      const mappedIds = mappings[activeWs] || [];
      const dbPrinters = settingsStore._dbPrinters || [];
      const exclusivePrinterInDB = dbPrinters.some(p => mappedIds.includes(p.id) && p.enabled !== false);
      // Also accept if any enabled printer exists in this workspace (fallback)
      const anyPrinterInWs = dbPrinters.some(p => p.workspace_id === activeWs && p.enabled !== false);
      if (exclusivePrinterInDB || anyPrinterInWs) {
        settingsStore.setExclusivePrinterOffline(false, null);
        offlineState.offline = false;
      }
    }

    const needsModal = offlineState.offline || !hasExclusiveMapping;

    // Helper: show banner and wire retry button
    const showOfflineBanner = () => {
      const banner = el.querySelector('#pos-exclusive-printer-offline-banner');
      if (banner) {
        banner.style.display = 'flex';
        // Wire the retry button (replace to clear old listeners)
        const retryBtn = banner.querySelector('#btn-retry-exclusive-printer');
        if (retryBtn) {
          const freshBtn = retryBtn.cloneNode(true);
          retryBtn.replaceWith(freshBtn);
          freshBtn.addEventListener('click', () => {
            settingsStore.setExclusivePrinterOffline(false, null);
            banner.style.display = 'none';
            showToast('Exclusive printer reset — next KOT will try it again.', 'info', 3000);
          });
        }
      }
    };

    // Helper: show the unified reroute modal, resolve with chosen printer ID or null
    const showRerouteModal = (cause) => new Promise((resolve) => {
      console.log("showRerouteModal V3 loaded");

      const escapeHtml = (unsafe) => {
        if (!unsafe) return '';
        return String(unsafe)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#039;");
      };

      const modal = el.querySelector('#pos-fallback-printer-modal');
      const iconEl = el.querySelector('#pos-fallback-printer-icon');
      const titleEl = el.querySelector('#pos-fallback-printer-title');
      const msgEl = el.querySelector('#pos-fallback-printer-message');
      const selectEl = el.querySelector('#pos-fallback-printer-select');

      // Adapt look & message based on cause
      if (cause === 'unreachable') {
        iconEl.style.color = '#FF6B6B';
        titleEl.textContent = 'Exclusive Printer Unreachable';
        msgEl.textContent = 'The exclusive kitchen printer could not be reached. Reroute this ticket to the main workspace printer?';
      } else {
        iconEl.style.color = '#FFB703';
        const wsName = activeWs === 'BAR_GRILL' ? 'Bar & Grill' : 'Restaurant';
        titleEl.textContent = 'No Exclusive Printer Configured';
        msgEl.textContent = `There is no exclusive printer set up for ${wsName}. Route this kitchen ticket to another available printer?`;
      }

      // Populate fallback printer list
      const available = (settingsStore._dbPrinters || []).filter(p => p.workspace_id === activeWs);
      if (available.length === 0) {
        selectEl.innerHTML = '<option value="">No printers available in this workspace</option>';
      } else {
        selectEl.innerHTML = available.map(p =>
          `<option value="${p.id}">${escapeHtml(p.name)} (${p.transport})</option>`
        ).join('');
      }

      modal.style.display = 'flex';

      const cancelBtn = el.querySelector('#btn-fallback-printer-cancel');
      const confirmBtn = el.querySelector('#btn-fallback-printer-confirm');

      const cleanup = () => {
        modal.style.display = 'none';
        cancelBtn.replaceWith(cancelBtn.cloneNode(true));
        confirmBtn.replaceWith(confirmBtn.cloneNode(true));
      };

      el.querySelector('#btn-fallback-printer-cancel').addEventListener('click', () => {
        cleanup();
        resolve(null); // User skipped KOT
      });

      el.querySelector('#btn-fallback-printer-confirm').addEventListener('click', () => {
        const chosenId = el.querySelector('#pos-fallback-printer-select').value;
        cleanup();
        resolve(chosenId || null);
      });
    });

    // Helper: actually call the API
    const doDispatch = async (fallbackPrinterId) => {
      const payload = {
        order_id: orderId,
        workspace_id: activeWs,
        fallback_printer_id: fallbackPrinterId || '',
        items: exclusiveItems.map(c => ({
          item_id: c.item.id,
          entity_id: c.item.entity || 'RESTAURANT',
          name: c.item.name,
          unit_price: c.item.sellingPrice || c.item.price || 0,
          quantity: c.qty,
          product_group: (c.item.productGroup || c.item.product_group || c.product_group || '').toUpperCase(),
          notes: c.notes || ''
        }))
      };

      let printerUnreachable = false;
      try {
        const result = await sendKitchenPrint(payload);
        console.log('[KOT] sendKitchenPrint success:', result);
        showToast(`Kitchen Ticket #${toDisplayOrderNo(orderId)} sent to exclusive printer.`, 'success', 3000);
      } catch (err) {
        console.error('[POS] Kitchen print API error:', err);
        const msg = (err && err.message) || '';
        // Backend returns 500 with message containing 'PRINTER_UNREACHABLE' or 'exclusive printer failed'
        if (/printer_unreachable|exclusive printer failed|printer.*fail|unreachable/i.test(msg)) {
          printerUnreachable = true;
        } else {
          // Non-printer error (network, auth, etc.) — toast and continue
          showToast('Kitchen notification failed — order saved but printer may be offline.', 'error');
        }
      }

      if (printerUnreachable) {
        // Set the session offline flag and show the banner for future orders
        settingsStore.setExclusivePrinterOffline(true, null);
        showOfflineBanner();
        // Show the modal so the user can reroute THIS ticket
        const reroutePrinterId = await showRerouteModal('unreachable');
        if (reroutePrinterId) {
          // Retry the dispatch via the chosen fallback printer
          const retryPayload = { ...payload, fallback_printer_id: reroutePrinterId };
          try {
            await sendKitchenPrint(retryPayload);
            // Record the fallback printer ID in the offline state
            settingsStore.setExclusivePrinterOffline(true, reroutePrinterId);
            showToast(`Kitchen Ticket #${toDisplayOrderNo(orderId)} rerouted to fallback printer.`, 'success', 3000);
          } catch (retryErr) {
            console.error('[POS] Reroute print also failed:', retryErr);
            showToast('Reroute also failed — KDS was notified but no physical ticket printed.', 'error');
          }
        } else {
          showToast('KOT skipped. KDS was still notified.', 'info', 2500);
        }
      }

      // Mark items as printed in local cart state without triggering dirty delta tracking
      exclusiveItems.forEach(c => { c.kitchen_status = 'PRINTED'; });
      if (typeof posStore !== 'undefined') {
        posStore._save(posStore.state, true);
        posStore._notify('CFD_CART_UPDATE', {}, true);
      }
      return true;
    };

    // ── Main dispatch decision tree ──
    if (needsModal) {
      const available = (settingsStore._dbPrinters || []).filter(p => p.workspace_id === activeWs);
      const autoFallback = available.length > 0 ? available[0].id : null;
      if (autoFallback) {
        return await doDispatch(autoFallback);
      }
      return await doDispatch(null);
    } else {
      // Exclusive printer is configured and believed online — try direct dispatch
      return await doDispatch(null);
    }
  };

  const triggerGrillPrint = async (cart, orderId, orderNumber) => {
    const unprintedItems = cart.filter(i => i.kitchen_status === 'PENDING_PRINT' || !i.kitchen_status);
    const grillItems = unprintedItems.filter(
      i => ((i.item?.productGroup || i.item?.product_group || i.product_group) || '').toUpperCase() === 'GRILL'
    );
    if (grillItems.length === 0) return false;

    const activeWs = getWorkspaceId();

    // Check offline session flag
    const offlineState = settingsStore.getGrillPrinterOffline();

    const dbPrinters = settingsStore._dbPrinters || [];
    const hasGrillMapping = dbPrinters.some(p => p.workspace_id === activeWs && p.role === 'GRILL' && p.enabled !== false);

    // Auto-reset the offline flag if a grill printer is now properly assigned in DB.
    // This prevents a stale offline flag from permanently blocking auto-dispatch.
    if (hasGrillMapping && offlineState.offline) {
      settingsStore.setGrillPrinterOffline(false, null);
      offlineState.offline = false;
    }

    const needsModal = offlineState.offline || !hasGrillMapping;

    const showRerouteModalGrill = (cause) => new Promise((resolve) => {
      const escapeHtml = (unsafe) => {
        if (!unsafe) return '';
        return String(unsafe).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
      };

      const modal = el.querySelector('#pos-fallback-printer-modal');
      const iconEl = el.querySelector('#pos-fallback-printer-icon');
      const titleEl = el.querySelector('#pos-fallback-printer-title');
      const msgEl = el.querySelector('#pos-fallback-printer-message');
      const selectEl = el.querySelector('#pos-fallback-printer-select');

      if (cause === 'unreachable') {
        iconEl.style.color = '#FF6B6B';
        titleEl.textContent = 'Grill Printer Unreachable';
        msgEl.textContent = 'The grill printer could not be reached. Reroute this ticket to another workspace printer?';
      } else {
        iconEl.style.color = '#FFB703';
        const wsName = activeWs === 'BAR_GRILL' ? 'Bar & Grill' : 'Restaurant';
        titleEl.textContent = 'No Grill Printer Configured';
        msgEl.textContent = `There is no grill printer set up for ${wsName}. Route this grill ticket to another available printer?`;
      }

      const available = dbPrinters.filter(p => p.workspace_id === activeWs);
      if (available.length === 0) {
        selectEl.innerHTML = '<option value="">No printers available in this workspace</option>';
      } else {
        selectEl.innerHTML = available.map(p => `<option value="${p.id}">${escapeHtml(p.name)} (${p.transport})</option>`).join('');
      }

      modal.style.display = 'flex';

      const cancelBtn = el.querySelector('#btn-fallback-printer-cancel');
      const confirmBtn = el.querySelector('#btn-fallback-printer-confirm');

      const cleanup = () => {
        modal.style.display = 'none';
        cancelBtn.replaceWith(cancelBtn.cloneNode(true));
        confirmBtn.replaceWith(confirmBtn.cloneNode(true));
      };

      el.querySelector('#btn-fallback-printer-cancel').addEventListener('click', () => {
        cleanup();
        resolve(null);
      });

      el.querySelector('#btn-fallback-printer-confirm').addEventListener('click', () => {
        const chosenId = el.querySelector('#pos-fallback-printer-select').value;
        cleanup();
        resolve(chosenId || null);
      });
    });

    const doDispatch = async (fallbackPrinterId) => {
      const payload = {
        order_id: orderId,
        workspace_id: activeWs,
        fallback_printer_id: fallbackPrinterId || '',
        items: grillItems.map(c => ({
          item_id: c.item.id,
          entity_id: c.item.entity || 'GRILL',
          name: c.item.name,
          unit_price: c.item.sellingPrice || c.item.price || 0,
          quantity: c.qty,
          product_group: 'GRILL',
          notes: c.notes || ''
        }))
      };

      let printerUnreachable = false;
      try {
        await sendGrillPrint(payload);
        console.log('[GRILL] sendGrillPrint success');
        // Clear offline flag — printer is reachable
        settingsStore.setGrillPrinterOffline(false, null);
        showToast(`Grill Ticket #${toDisplayOrderNo(orderId)} sent to grill printer.`, 'success', 3000);
      } catch (err) {
        console.error('[POS] Grill print API error:', err);
        const msg = (err && err.message) || '';
        if (/printer_unreachable|printer failed|printer.*fail|unreachable/i.test(msg)) {
          printerUnreachable = true;
        } else {
          showToast('Grill notification failed — order saved but printer may be offline.', 'error');
        }
      }

      if (printerUnreachable) {
        settingsStore.setGrillPrinterOffline(true, null);
        const reroutePrinterId = await showRerouteModalGrill('unreachable');
        if (reroutePrinterId) {
          const retryPayload = { ...payload, fallback_printer_id: reroutePrinterId };
          try {
            await sendGrillPrint(retryPayload);
            settingsStore.setGrillPrinterOffline(true, reroutePrinterId);
            showToast(`Grill Ticket #${toDisplayOrderNo(orderId)} rerouted to fallback printer.`, 'success', 3000);
          } catch (retryErr) {
            console.error('[POS] Grill reroute print also failed:', retryErr);
            showToast('Grill reroute also failed — KDS was notified but no physical ticket printed.', 'error');
          }
        } else {
          showToast('Grill KOT skipped. KDS was still notified.', 'info', 2500);
        }
      }

      grillItems.forEach(c => { c.kitchen_status = 'PRINTED'; });
      if (typeof posStore !== 'undefined') {
        posStore._save(posStore.state, true);
        posStore._notify('CFD_CART_UPDATE', {}, true);
      }
      return true;
    };

    if (needsModal) {
      const available = (settingsStore._dbPrinters || []).filter(p => p.workspace_id === activeWs);
      const autoFallback = available.length > 0 ? available[0].id : null;
      if (autoFallback) {
        return await doDispatch(autoFallback);
      }
      return await doDispatch(offlineState.fallbackId);
    } else {
      return await doDispatch(offlineState.fallbackId);
    }
  };

  // Wire the retry-connection button for any pre-rendered banner (if page was not re-rendered)
  (() => {
    const retryBtn = el.querySelector('#btn-retry-exclusive-printer');
    if (retryBtn) {
      retryBtn.addEventListener('click', () => {
        settingsStore.setExclusivePrinterOffline(false, null);
        const banner = el.querySelector('#pos-exclusive-printer-offline-banner');
        if (banner) banner.style.display = 'none';
        showToast('Exclusive printer reset — next KOT will try it again.', 'info', 3000);
      });
    }
  })();

  try {
    const currentServer = posStore.getServer();
    let finalOrderId = targetOrderId;

    // Only dispatch to API and KDS if it's new or dirty
    if (cartStatus === 'new' || cartStatus === 'dirty') {
      try {
        let createdOrder;
        const orderIdToUpdate = posStore.state.editingOrderId || (cartStatus === 'dirty' && existingOrderId ? existingOrderId : null);

        if (orderIdToUpdate) {
          // Edit/Append mode: Send the full updated cart to the diffing engine
          const appendReq = {
            ...req, items: cart.map(c => ({
              item_id: c.item.id,
              name: c.item.name,
              entity_id: c.item.entity || 'RESTAURANT',
              product_group: (c.item.productGroup || c.item.product_group || c.product_group || '').toUpperCase(),
              quantity: c.qty,
              discount: c.discount || 0,
              notes: c.notes,
              printed: (c.kitchen_status === 'dispatched' || c.kitchen_status === 'PRINTED' || c.kitchen_status === 'PRINTED_SILENTLY' || c.printed === true)
            }))
          };
          createdOrder = await updateOrderItems(orderIdToUpdate, appendReq);
        } else {
          createdOrder = await createOrder(req);
        }

        if (createdOrder && createdOrder.order_id) {
          finalOrderId = createdOrder.order_id;
        } else {
          throw new Error("Invalid response from server");
        }
      } catch (err) {
        console.error("Order creation failed", err);
        const message = (err && err.message) ? err.message : '';
        // A stock conflict (409) means another terminal just took the last unit — refresh
        // inventory so the sold-out item greys out, then explain why the order was blocked.
        if (/insufficient|sold out|out of stock|stock/i.test(message)) {
          showToast(message, 'error');
          inventoryStore.syncWithBackend().catch(() => { });
          if (orderBtn) {
            orderBtn.disabled = false;
            orderBtn.textContent = isDirectCheckout ? (isDelivery ? 'Checkout (Delivery)' : 'Checkout') : (cartStatus === 'dirty' ? 'Update Tab & Send to Kitchen' : 'Send to Kitchen');
          }
          renderGrid(el);
          renderCart(el);
          return;
        }

        // Offline / Network Failure fallback
        if (!navigator.onLine || /failed to fetch|network error|timeout/i.test(message)) {
          const orderIdToUpdate = posStore.state.editingOrderId || (cartStatus === 'dirty' && existingOrderId ? existingOrderId : null);
          const payload = orderIdToUpdate ? {
            ...req, items: cart.map(c => ({
              item_id: c.item.id,
              name: c.item.name,
              entity_id: c.item.entity || 'RESTAURANT',
              product_group: c.item.productGroup || '',
              quantity: c.qty,
              discount: c.discount || 0,
              notes: c.notes,
              printed: (c.kitchen_status === 'dispatched' || c.kitchen_status === 'PRINTED' || c.kitchen_status === 'PRINTED_SILENTLY' || c.printed === true)
            }))
          } : req;

          payload._offlineType = orderIdToUpdate ? 'APPEND' : 'CREATE';
          payload._offlineTargetId = orderIdToUpdate;
          finalOrderId = orderIdToUpdate || `offline_${Date.now()}`;

          import('../ws.js').then(({ queueOrderOffline }) => {
            queueOrderOffline(payload).catch(e => console.error("Failed to queue offline", e));
          });

          showToast("Offline mode. Order saved locally.", "info");
          // Proceed with local depletion and rendering so the POS isn't blocked
        } else {
          showToast(message || "Failed to save order to database", "error");
          if (orderBtn) {
            orderBtn.disabled = false;
            orderBtn.textContent = isDirectCheckout ? (isDelivery ? 'Checkout (Delivery)' : 'Checkout') : (cartStatus === 'dirty' ? 'Update Tab & Send to Kitchen' : 'Send to Kitchen');
          }
          renderGrid(el);
          renderCart(el);
          return;
        }
      }

      // Lock the POS session to this specific order ID to prevent duplicates on subsequent updates
      if (typeof posStore !== 'undefined') {
        posStore.state.editingOrderId = finalOrderId;
      }

      // Remember this bill so an identical cart rung up moments later is
      // questioned instead of silently charged twice.
      if (isBrandNewOrder) {
        rememberRecentOrder({
          orderId: finalOrderId,
          signature: cartSignature(cart),
          orderType,
          total,
          at: Date.now()
        });
      }

      // Offline fallback: Only deplete unprinted items if the tab was dirty to avoid double-deducting inventory.
      // In online mode, the backend atomically deducts SQLite stock and broadcasts INVENTORY_UPDATED to all clients.
      if (String(finalOrderId).startsWith('offline_')) {
        const itemsToDeplete = cartStatus === 'dirty'
          ? cart.filter(i => i.kitchen_status === 'PENDING_PRINT' || !i.kitchen_status)
          : cart;

        if (!isDirectCheckout) {
          inventoryStore.depleteOrder(itemsToDeplete);
        }
      }

      // ── Walk-In / Delivery Stage 1: Checkout (cartStatus === 'new') ──────────────────
      // Fire exclusive KOT asynchronously in background so checkout modal opens INSTANTLY
      if (isDirectCheckout && (cartStatus === 'new' || cartStatus === 'dirty')) {
        console.log('[POS] Walk-in / Delivery Stage 1 — firing KOT in background. isDirectCheckout:', isDirectCheckout, 'orderId:', finalOrderId);

        (async () => {
          try {
            await Promise.allSettled([
              triggerKitchenPrint(cart, finalOrderId, orderNumber),
              triggerGrillPrint(cart, finalOrderId, orderNumber)
            ]);

            const syncReq = {
              ...req,
              items: cart.map(c => ({
                item_id: c.item.id,
                name: c.item.name,
                entity_id: c.item.entity || 'RESTAURANT',
                product_group: (c.item.productGroup || c.item.product_group || c.product_group || '').toUpperCase(),
                quantity: c.qty,
                discount: c.discount || 0,
                notes: c.notes,
                printed: (c.kitchen_status === 'dispatched' || c.kitchen_status === 'PRINTED' || c.kitchen_status === 'PRINTED_SILENTLY' || c.printed === true)
              }))
            };
            updateOrderItems(finalOrderId, syncReq).catch(e => console.warn('Failed to sync printed flags', e));
          } catch (e) {
            console.warn('[POS] Background KOT dispatch error:', e);
          }
        })();

        // Persist orderId so Stage 2 knows which order to settle
        const ctx = posStore.getTableContext();
        posStore.saveOpenTab(currentTable, cart, {
          tableName: ctx.tableName || (isDelivery ? 'Delivery' : 'Takeout'),
          waiter: ctx.serverName || posStore.getServer()?.name || 'Staff',
          guests: posStore.getGuests() || 1,
          orderNumber,
          orderId: finalOrderId,
          orderType: orderType
        });
        posStore.setCartStatus(currentTable, 'dispatched');

        ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: currentTable, orderNumber: toDisplayOrderNo(finalOrderId), items: cart } });

        if (orderBtn) {
          orderBtn.disabled = false;
          orderBtn.textContent = isDelivery ? 'Checkout (Delivery)' : 'Checkout';
        }

        // Fast-track: automatically proceed to payment processing
        cartStatus = 'dispatched';
      }
    }

    // ── Walk-In Stage 2 / Dine-In Settlement ────────────────────────────────
    if (cartStatus === 'dispatched') {
      let pOrderId = posStore.state.editingOrderId || finalOrderId;
      let pWaiter = currentServer.name;
      let pStaffId = currentServer.id;
      let pStaffRole = currentServer.role;

      if (!isDirectCheckout) {
        pOrderId = posStore.state.editingOrderId || existingOrderId || targetOrderId;
        pWaiter = settleData?.waiter || currentServer.name;
        pStaffId = settleData?.serverStaffId || currentServer.id;
        pStaffRole = settleData?.serverRole || currentServer.role;
      } else {
        const walkInSettle = posStore.getSettleData(currentTable);
        if (posStore.state.editingOrderId) {
          pOrderId = posStore.state.editingOrderId;
        } else if (walkInSettle?.orderId) {
          pOrderId = walkInSettle.orderId;
        }
        pWaiter = walkInSettle?.waiter || currentServer.name;
        pStaffId = walkInSettle?.serverStaffId || currentServer.id;
        pStaffRole = walkInSettle?.serverRole || currentServer.role;
      }

      // Delivery fees are chosen at the counter, so the payment modal is also the
      // place to enter them. Recalculation needs the live cart, discount and tax
      // settings, so it is done here and handed to the modal.
      const checkoutExtraChargePresets = (() => {
        try {
          if (typeof settingsStore.getQuickAddChargePresets === 'function') {
            return settingsStore.getQuickAddChargePresets() || [];
          }
          return settingsStore.getExtraChargesConfig()?.presets || [];
        } catch { return []; }
      })();
      const applyCheckoutCharges = (newCharges) => {
        const clean = (Array.isArray(newCharges) ? newCharges : [])
          .filter(c => c && c.name)
          .map((c, i) => ({
            id: c.id || `charge_${Date.now()}_${i}`,
            name: String(c.name),
            type: c.type === 'percent' ? 'percent' : 'fixed',
            amount: Number(c.amount) || 0
          }));
        posStore.setExtraCharges(currentTable, clean);

        if (typeof window.calculateCartTotals === 'function') {
          return window.calculateCartTotals(cart, activeDiscount, taxRate, taxInclusive, clean);
        }
        const chargesTotal = clean.reduce((sum, c) => sum + (c.type === 'percent' ? discounted * (c.amount / 100) : c.amount), 0);
        return {
          subtotal,
          discountAmount,
          taxableSubtotal: discounted,
          tax,
          extraChargesTotal: Number(chargesTotal.toFixed(2)),
          extraChargesBreakdown: clean.map(c => ({
            id: c.id,
            name: c.name,
            amount: Number((c.type === 'percent' ? discounted * (c.amount / 100) : c.amount).toFixed(2))
          })),
          total: Number((discounted + tax + chargesTotal).toFixed(2))
        };
      };

      const orderData = {
        orderId: pOrderId,
        items: cart,
        subtotal,
        discountAmount,
        tax,
        extraCharges,
        extraChargesTotal,
        extraChargesBreakdown: totals.extraChargesBreakdown || [],
        total,
        // Allow quick-adding or adjusting extra/delivery charges directly inside the payment modal
        extraChargesEditable: isDelivery || checkoutExtraChargePresets.length > 0 || extraCharges.length > 0,
        extraChargePresets: checkoutExtraChargePresets,
        onExtraChargesChange: applyCheckoutCharges,
        persistExtraCharges: async (newCharges) => {
          const next = applyCheckoutCharges(newCharges);
          // Offline orders settle locally and are queued separately.
          if (!pOrderId || String(pOrderId).startsWith('offline_')) return;
          // A fresh idempotency key: reusing the create call's key would make the
          // server replay the cached create response and silently drop the charges.
          const { idempotency_key: _ignoredKey, ...baseReq } = req;
          await updateOrderItems(pOrderId, {
            ...baseReq,
            idempotency_key: generateUUID(),
            extra_charges: (Array.isArray(newCharges) ? newCharges : []).map(c => ({
              id: c.id,
              name: c.name,
              type: c.type === 'percent' ? 'percent' : 'fixed',
              amount: Number(c.amount) || 0
            })),
            extra_charges_total: next.extraChargesTotal,
            items: req.items
          });
        },
        orderType: orderType,
        table: isDineIn ? currentTable : (isDelivery ? 'Delivery' : (String(currentTable).startsWith('Walk-in') || currentTable === 'Takeout' ? currentTable : 'Takeout')),
        waiter: pWaiter,
        serverStaffId: pStaffId,
        serverRole: pStaffRole,
        initialPaymentMethod: selectedPaymentMethod,
        startTime: new Date().toISOString(),
        date: new Date().toISOString(),
        created_at: new Date().toISOString()
      };

      if (orderBtn) {
        orderBtn.disabled = false;
        orderBtn.textContent = isDirectCheckout ? (isDelivery ? 'Checkout (Delivery)' : 'Checkout') : 'Settle Bill';
      }

      paymentProcessor.open(orderData, async (recordedBatch, processedOrder) => {
        // This bill is paid now, so a later identical order is a genuine new one.
        forgetRecentOrder(processedOrder.orderId || pOrderId);

        if (isDirectCheckout) {
          commitInventory(finalOrderId).catch(err => {
            console.warn('Failed to commit backend inventory for Walk-in / Delivery:', err);
            if (String(finalOrderId).startsWith('offline_')) {
              inventoryStore.depleteOrder(cart);
            }
          });
        }

        showToast(`Order paid & processed! (Server: ${processedOrder.waiter})`, 'success');

        amountPaid = null;
        calculatedTip = 0;

        let didPrintKitchen = false;

        if (!isWalkIn) {
          // Settlement clears only this specific order's tab.
          const ctx = posStore.getTableContext();
          const settledOrderId = posStore.state.editingOrderId || finalOrderId || null;
          posStore.completeSettlement(currentTable, settledOrderId);

          // Auto-clear table if no orders remain
          const remaining = Object.values(posStore.state.openTabs || {}).filter(tab => tab.table === String(currentTable));
          if (remaining.length === 0) {
            const num = parseInt(currentTable, 10);
            const tbl = !isNaN(num) ? tableStore.getTableByNumber(num) : null;
            if (tbl && tbl.id) tableStore.updateTableStatus(tbl.id, 'AVAILABLE');
          }

          updatePendingBillsCount(el);
          renderPendingBillsModal(el);
        } else {
          // Backend auto-prints kitchen tickets sequentially before receipts
        }

        posStore.resetOrderState();
        updateTableInfo(el);
        updateOrderTypeBadge(el);
        updateServerPill(el);
        renderCart(el);
        renderGrid(el);

        const paymentPayload = {
          tableId: processedOrder.table,
          orderNumber: toDisplayOrderNo(processedOrder.orderId || pOrderId),
          total: processedOrder.total,
          subtotal: processedOrder.subtotal,
          tax: processedOrder.tax,
          paymentMethod: recordedBatch.length > 1 ? 'Split' : (recordedBatch[0]?.paymentMethod || 'Mixed'),
          change: 0
        };
        flushCfdBroadcasts();
        ws.send({ type: 'CFD_PAYMENT_SUCCESS', payload: paymentPayload });
        posStore.broadcastPaymentSuccess(paymentPayload);
        ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: processedOrder.table, orderNumber: paymentPayload.orderNumber, items: [] } });

        return didPrintKitchen;
      });

      if (orderBtn) {
        orderBtn.disabled = false;
        orderBtn.textContent = 'Place Order & Pay';
      }
    } else {
      // Dine-in: Save as open tab (new or dirty)
      // 1) Backend automatically prints kitchen tickets for new items synchronously

      // 2) Save tab state and update floor plan
      const ctx = posStore.getTableContext();
      posStore.saveOpenTab(currentTable, cart, {
        tableName: ctx.tableName || `Table ${currentTable}`,
        waiter: ctx.serverName || 'Staff',
        guests: posStore.getGuests() || 2,
        orderNumber,
        orderId: finalOrderId
      });
      posStore.setCartStatus(currentTable, 'dispatched');

      // Mark Table OCCUPIED with live order total & server on floor plan
      const num = parseInt(currentTable, 10);
      const tbl = (!isNaN(num) ? tableStore.getTableByNumber(num) : null) || (ctx.tableId ? tableStore.getTableById(ctx.tableId) : null);
      if (tbl) {
        tableStore.updateTable(tbl.id, {
          currentOrderId: finalOrderId,
          orderTotal: total,
          waiter: ctx.serverName || 'Staff',
          guestCount: posStore.getGuests() || 2
        });
      } else {
        console.warn(`[POS] Order saved but Table ${currentTable} could not be resolved in the floor plan. Order ID: ${finalOrderId}`);
        showToast(`Order saved, but Table ${currentTable} isn't on the floor plan — check Pending Bills to manage it.`, 'warning');
      }

      ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: currentTable, orderNumber: toDisplayOrderNo(finalOrderId), items: cart } });

      // 3) Immediately trigger KOT in background for any unprinted exclusive items
      const unprintedKOTs = cart.filter(
        i => (i.kitchen_status === 'PENDING_PRINT' || !i.kitchen_status) &&
          (((i.item?.productGroup || i.item?.product_group || i.product_group) || '').toUpperCase() === 'EXCLUSIVE' ||
            ((i.item?.productGroup || i.item?.product_group || i.product_group) || '').toUpperCase() === 'STANDARD' ||
            ((i.item?.productGroup || i.item?.product_group || i.product_group) || '').toUpperCase() === 'GRILL')
      );

      if (unprintedKOTs.length > 0) {
        console.log('[POS] Dine-in Stage — firing KOT in background.');
        (async () => {
          try {
            await Promise.allSettled([
              triggerKitchenPrint(cart, finalOrderId, orderNumber),
              triggerGrillPrint(cart, finalOrderId, orderNumber)
            ]);

            const syncReq = {
              ...req,
              items: cart.map(c => ({
                item_id: c.item.id,
                name: c.item.name,
                entity_id: c.item.entity || 'RESTAURANT',
                product_group: (c.item.productGroup || c.item.product_group || c.product_group || '').toUpperCase(),
                quantity: c.qty,
                discount: c.discount || 0,
                notes: c.notes,
                printed: (c.kitchen_status === 'dispatched' || c.kitchen_status === 'PRINTED' || c.kitchen_status === 'PRINTED_SILENTLY' || c.printed === true)
              }))
            };
            updateOrderItems(finalOrderId, syncReq).catch(e => console.warn('Failed to sync printed flags', e));
          } catch (e) {
            console.warn('[POS] Background dine-in KOT error:', e);
          }
        })();
      }

      // 4) Now show the post-kitchen modal (Settle / Pending Bills) INSTANTLY
      const modal = el.querySelector('#pos-post-kitchen-modal');
      if (modal) {
        const orderNumEl = modal.querySelector('#pos-modal-order-number');
        if (orderNumEl) orderNumEl.textContent = toDisplayOrderNo(finalOrderId);
        modal.style.display = 'flex';
      }
      if (orderBtn) {
        orderBtn.disabled = false;
        orderBtn.textContent = 'Send to Kitchen';
      }
    }

    renderGrid(el);
    renderCart(el);
    updatePendingBillsCount(el);
    updateTableInfo(el);
  } catch (err) {
    console.error('[POS] submitOrder failed:', err);
    showToast('Order failed to process. Please try again.', 'error');
    if (orderBtn) {
      orderBtn.disabled = false;
      orderBtn.textContent = isWalkIn ? 'Checkout' : 'Send to Kitchen';
    }
  }
}

/* -- Mobile Cart FAB & Drawer Logic ---------------------------------------- */

setTimeout(() => {
  const fab = document.getElementById("mobile-cart-fab");
  if (fab) {
    fab.addEventListener("click", () => {
      document.body.classList.add("cart-drawer-open");
    });

    document.addEventListener("click", (e) => {
      if (document.body.classList.contains("cart-drawer-open")) {
        const drawer = document.querySelector(".split-pane__right");
        // Close if clicking outside the drawer and not on the FAB itself
        if (drawer && !drawer.contains(e.target) && !fab.contains(e.target)) {
          document.body.classList.remove("cart-drawer-open");
        }
      }
    });

    // Update FAB text when cart changes
    posStore.subscribe(() => {
      const cart = posStore.getCurrentCart();
      const itemsCount = cart.reduce((sum, c) => sum + c.qty, 0);
      let subtotal = 0;
      cart.forEach(c => { subtotal += c.qty * (c.item?.sellingPrice || c.item?.price || 0); });

      const fabText = document.getElementById("mobile-cart-fab-text");
      if (fabText) {
        fabText.textContent = `View Cart (${itemsCount}) · ${formatCurrency(subtotal)}`;
      }

      if (itemsCount === 0) {
        document.body.classList.remove("cart-drawer-open");
      }
    });
  }
}, 500);

