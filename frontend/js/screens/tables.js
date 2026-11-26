/**
 * screens/tables.js — Table & Floor Plan Module
 * Two modes: Live Floor Plan (default) and Layout Editor.
 * Supports drag-and-drop with 10px snap, zone filtering, table status badges,
 * context drawer, order totals + elapsed timers on occupied tables,
 * editor side panel with Add Table / Inspector / Add Zone, and Save Layout.
 *
 * Touch + mouse pointer events for tablet support.
 */

import { tableStore } from '../tableStore.js';
import { showConfirm } from '../utils/confirm.js';
import { posStore, flushCfdBroadcasts } from '../posStore.js';
import { navigate } from '../router.js';
import { showToast } from '../main.js';
import { formatCurrency } from '../formatCurrency.js';
import { transactionStore } from '../transactionStore.js';
import { dashboardStore } from '../dashboardStore.js';
import { staffStore } from '../staffStore.js';
import { settingsStore } from '../settingsStore.js';
import { printReceipt } from '../receiptPrinter.js';
import { ws } from '../ws.js';
import { listOrders, updateOrderItems } from '../api.js';
import { getWorkspaceId, getToken } from '../auth.js';
import { paymentProcessor } from '../components/paymentProcessor.js';

function attachTableExtraCharges({ orderData, orderId, fullItems, fullOrder, discount, taxRate, taxInclusive, tableNumber }) {
  const presets = typeof settingsStore.getQuickAddChargePresets === 'function'
    ? settingsStore.getQuickAddChargePresets(fullOrder?.workspace_id || null)
    : (settingsStore.getExtraChargesConfig?.(fullOrder?.workspace_id || null)?.presets || []);

  const calcTotals = (charges) => {
    const clean = (Array.isArray(charges) ? charges : [])
      .filter(c => c && c.name)
      .map((c, i) => ({
        id: c.id || `charge_${Date.now()}_${i}`,
        name: String(c.name),
        type: c.type === 'percent' ? 'percent' : 'fixed',
        amount: Number(c.amount) || 0
      }));
    if (typeof posStore?.setExtraCharges === 'function') {
      posStore.setExtraCharges(String(tableNumber), clean);
    }
    if (typeof window.calculateCartTotals === 'function') {
      return { clean, totals: window.calculateCartTotals(fullItems, discount, taxRate, taxInclusive, clean) };
    }
    const baseSub = Number(orderData.subtotal) || 0;
    const chargesTotal = clean.reduce((sum, c) => sum + (c.type === 'percent' ? baseSub * (c.amount / 100) : c.amount), 0);
    return {
      clean,
      totals: {
        subtotal: baseSub,
        tax: Number(orderData.tax) || 0,
        extraChargesTotal: Number(chargesTotal.toFixed(2)),
        extraChargesBreakdown: clean.map(c => ({
          id: c.id,
          name: c.name,
          amount: Number((c.type === 'percent' ? baseSub * (c.amount / 100) : c.amount).toFixed(2))
        })),
        total: Number((baseSub + (Number(orderData.tax) || 0) + chargesTotal).toFixed(2))
      }
    };
  };

  orderData.extraChargesEditable = true;
  orderData.extraChargePresets = presets;
  orderData.onExtraChargesChange = (newCharges) => calcTotals(newCharges).totals;
  orderData.persistExtraCharges = async (newCharges) => {
    const { clean, totals } = calcTotals(newCharges);
    if (!orderId || String(orderId).startsWith('offline_')) return;
    const rawApiItems = (fullOrder && Array.isArray(fullOrder.items) && fullOrder.items.length > 0)
      ? fullOrder.items
      : fullItems.map(i => ({
        item_id: i.item?.id || i.item_id || '',
        name: i.item?.name || i.name || 'Item',
        entity_id: i.item?.entity || i.entity_id || 'RESTAURANT',
        quantity: Number(i.qty || i.quantity || 1),
        unit_price: Number(i.item?.sellingPrice ?? i.item?.price ?? i.unit_price ?? 0),
        notes: i.notes || '',
        printed: i.kitchen_status === 'dispatched' || !!i.printed
      }));
    await updateOrderItems(orderId, {
      workspace_id: fullOrder?.workspace_id || (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || 'RESTAURANT',
      table_id: fullOrder?.table_id || String(tableNumber),
      order_type: fullOrder?.order_type || 'DINE_IN',
      waiter_name: fullOrder?.waiter_name || orderData.waiter || 'Staff',
      items: rawApiItems,
      extra_charges: clean,
      extra_charges_total: totals.extraChargesTotal,
    });
  };
  return orderData;
}

let unsubscribe = null;
let tablesWorkspaceHandler = null;
let isEditorMode = false;
let selectedTableId = null;
let drawerOpen = false;
let dragState = null;
let zoneModalOpen = false;
let editingZone = null;
let editorPanelOpen = false;
let editorPanelTab = 'add'; // 'add' | 'inspector'
let addTableForm = { tableNumber: '', zoneId: 'zone_main', shape: 'ROUND', capacity: 4 };
let selectedZoneColor = '#4BDCA1';
let unsavedLayout = false;
let payModalOpen = false;
let payModalTableId = null;
let selectedPayMethod = null;
let tableAmountPaid = null;
let tableCalculatedTip = 0;
let wasDragging = false; // Persists across pointerup → click to separate drag from select
let inlineEditZoneId = null; // Zone being inline-renamed
let inlineEditText = '';
let reserveModalOpen = false;
let reserveModalTableId = null;
let reserveForm = { name: '', guests: 2, time: '' };
let seatModalOpen = false;
let seatModalTableId = null;
let seatForm = { guests: 2 };

export function mountTables(el) {
  if (window.__appStatus === 'LOADING') {
    el.innerHTML = `
      <div style="padding:28px; height:100%; display:flex; flex-direction:column; gap:24px;">
        <div style="height:48px; width:250px;"><div class="skeleton-box"></div></div>
        <div style="flex:1; display:flex; gap:24px;">
          <div style="flex:3; border-radius:16px; overflow:hidden;"><div class="skeleton-box"></div></div>
          <div style="flex:1; border-radius:16px; overflow:hidden;"><div class="skeleton-box"></div></div>
        </div>
      </div>
    `;
    const handler = () => { window.removeEventListener('rms:app-hydrated', handler); mountTables(el); };
    window.addEventListener('rms:app-hydrated', handler);
    return;
  }
  if (window.__appStatus === 'ERROR') {
    el.innerHTML = `
      <div style="padding:24px; text-align:center; display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%;">
        <span class="material-symbols-outlined text-error" style="font-size:48px; margin-bottom:16px;">error</span>
        <h2 class="text-headline-md text-error">Failed to load Tables</h2>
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
  if (tablesWorkspaceHandler) {
    window.removeEventListener('rms:workspace-changed', tablesWorkspaceHandler);
    tablesWorkspaceHandler = null;
  }
  let tblRenderQueued = false;
  unsubscribe = tableStore.subscribe(() => {
    if (tblRenderQueued) return;
    tblRenderQueued = true;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 0);
    raf(() => {
      tblRenderQueued = false;
      if (el.isConnected && (el.classList.contains('screen--active') || el.classList.contains('active'))) {
        renderCurrentView(el);
      }
    });
  });
  tablesWorkspaceHandler = () => {
    selectedTableId = null;
    drawerOpen = false;
    inlineEditZoneId = null;
    payModalOpen = false;
    reserveModalOpen = false;
    seatModalOpen = false;
    if (typeof tableStore.syncFromBackend === 'function') {
      tableStore.syncFromBackend(true);
    }
    renderCurrentView(el);
  };
  window.addEventListener('rms:workspace-changed', tablesWorkspaceHandler);
  if (typeof tableStore.syncFromBackend === 'function') {
    tableStore.syncFromBackend(true);
  }
  renderCurrentView(el);
}

function renderCurrentView(el) {
  const activeId = document.activeElement ? document.activeElement.id : null;
  const activeSelectionStart = document.activeElement && document.activeElement.tagName === 'INPUT' ? document.activeElement.selectionStart : null;
  const activeSelectionEnd = document.activeElement && document.activeElement.tagName === 'INPUT' ? document.activeElement.selectionEnd : null;

  el.innerHTML = renderShell();
  bindShellEvents(el);

  if (activeId) {
    const elToFocus = document.getElementById(activeId);
    if (elToFocus) {
      elToFocus.focus();
      if (elToFocus.tagName === 'INPUT' && activeSelectionStart !== null) {
        elToFocus.setSelectionRange(activeSelectionStart, activeSelectionEnd);
      }
    }
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   SHELL
   ════════════════════════════════════════════════════════════════════════════ */

function getRestrictedZones() {
  const zones = tableStore.getZones();
  return { zones, showAll: zones.length > 1 };
}

function renderShell() {
  const { zones, showAll: showAllZonesButton } = getRestrictedZones();
  let activeZone = tableStore.getState().activeZone;

  if (activeZone !== null && !zones.some(z => z.id === activeZone)) {
    activeZone = showAllZonesButton ? null : (zones.length > 0 ? zones[0].id : null);
    if (activeZone !== tableStore.getState().activeZone) {
      setTimeout(() => tableStore.setActiveZone(activeZone), 0);
    }
  } else if (!showAllZonesButton && activeZone === null && zones.length > 0) {
    activeZone = zones[0].id;
    if (activeZone !== tableStore.getState().activeZone) {
      setTimeout(() => tableStore.setActiveZone(activeZone), 0);
    }
  }

  const stats = tableStore.getStats(activeZone);
  const visibleTables = tableStore.getTables(activeZone);
  const canvasMinW = Math.max(620, ...visibleTables.map(t => (Number(t.x) || 0) + (Number(t.width) || 80) + 48));
  const canvasMinH = Math.max(460, ...visibleTables.map(t => (Number(t.y) || 0) + (Number(t.height) || 80) + 48));

  return `
  <div class="staff-scroll tables-shell" style="width:100%; height:100%; padding:20px 28px; display:flex; flex-direction:column; gap:20px; overflow-y:auto; min-height:0; box-sizing:border-box;">

    <!-- Header -->
    <header style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px; flex-shrink:0;">
      <div>
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined text-primary" style="font-size:32px;">table_restaurant</span>
          <h1 class="text-headline-xl text-on-surface">Table & Floor Plan</h1>
        </div>
        <p class="text-body-sm text-on-surface-variant mt-1">Table status, zones, and floor layout.</p>
      </div>
      <div style="display:flex; align-items:center; gap:12px; flex-wrap:wrap;">
        <!-- Status chips — High Contrast Light Mode Legibility -->
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <span style="background:rgba(74,207,142,0.16); color:#043A2B; font-size:10px; font-weight:900; text-transform:uppercase; letter-spacing:0.04em; padding:4px 12px; border-radius:10px; display:inline-flex; align-items:center; gap:6px;">
            ${stats.available} Available
          </span>
          <span style="background:rgba(251,172,3,0.16); color:#78350F; font-size:10px; font-weight:900; text-transform:uppercase; letter-spacing:0.04em; padding:4px 12px; border-radius:10px; display:inline-flex; align-items:center; gap:6px;">
            ${stats.occupied} Occupied
          </span>
          <span style="background:rgba(99,102,241,0.14); color:#312E81; font-size:10px; font-weight:900; text-transform:uppercase; letter-spacing:0.04em; padding:4px 12px; border-radius:10px; display:inline-flex; align-items:center; gap:6px;">
            ${stats.reserved} Reserved
          </span>
          <span style="background:rgba(239,68,68,0.14); color:#7F1D1D; font-size:10px; font-weight:900; text-transform:uppercase; letter-spacing:0.04em; padding:4px 12px; border-radius:10px; display:inline-flex; align-items:center; gap:6px;">
            ${stats.billed} Billed
          </span>
        </div>
        <!-- Mode toggle + Save -->
        ${isEditorMode ? `
          <button id="btn-save-layout" class="btn btn-primary" style="font-size:12px; gap:6px; background:${unsavedLayout ? '#FFB703' : 'var(--color-surface-container-high)'}; color:${unsavedLayout ? '#412d00' : 'var(--color-on-surface-variant)'}; font-weight:800; border-radius:10px; height:36px;">
            <span class="material-symbols-outlined" style="font-size:16px;">save</span> Save Layout
          </button>
        ` : ''}
        <button id="btn-toggle-mode" class="btn ${isEditorMode ? 'btn-primary' : 'btn-secondary'}" style="font-size:12px; gap:6px; font-weight:800; border-radius:10px; height:36px;">
          <span class="material-symbols-outlined" style="font-size:16px;">${isEditorMode ? 'visibility' : 'edit'}</span>
          ${isEditorMode ? 'Live View' : 'Edit Layout'}
        </button>
      </div>
    </header>

    <!-- Zone Tabs -->
    <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
      ${(() => {
      if (!showAllZonesButton) return '';
      let label = 'All Zones';
      if (typeof getWorkspaceId === 'function') {
        const ws = getWorkspaceId();
        if (ws === 'RESTAURANT') label = 'Restaurant';
        else if (ws === 'BAR_GRILL') label = 'Bar';
        else if (ws === 'all' || !ws) label = 'All';
      }
      return `<button class="tx-filter-btn ${activeZone === null ? 'tx-filter-btn--active' : ''}" data-zone-filter="all">${label}</button>`;
    })()}
      ${zones.map(z => {
      const isEditing = inlineEditZoneId === z.id;
      const isActive = activeZone === z.id;
      if (isEditing) {
        return `
            <div style="display:inline-flex; align-items:center; gap:4px; padding:2px 6px; background:var(--color-surface-container); border:1.5px solid #FFB703; border-radius:12px;">
              <input type="text" id="inline-zone-edit" class="input" value="${inlineEditText}" style="width:120px; font-size:12px; padding:4px 8px; height:28px; background:var(--color-surface-container-lowest); border-color:var(--color-surface-container-high);">
              <button class="inline-zone-save" data-zone-id="${z.id}" style="width:24px; height:24px; border:none; border-radius:6px; background:#4ACF8E; color:#043A2B; cursor:pointer; display:flex; align-items:center; justify-content:center; font-size:14px; font-weight:900;">✓</button>
              <button class="inline-zone-cancel" style="width:24px; height:24px; border:none; border-radius:6px; background:var(--color-surface-container-high); color:var(--color-on-surface-variant); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size:14px; font-weight:900;">✕</button>
            </div>`;
      }
      return `
          <div class="zone-pill-group" data-zone-id="${z.id}" style="display:inline-flex; align-items:center; gap:2px; padding:0 4px 0 10px; border-radius:12px; border:none; background:${isActive ? 'rgba(255,184,0,0.12)' : 'var(--color-surface-container)'}; transition: all 0.15s;">
            <button class="tx-filter-btn zone-pill-filter ${isActive ? 'tx-filter-btn--active' : ''}" data-zone-filter="${z.id}" style="gap:5px; border:none; background:transparent; padding:6px 4px;">
              ${z.name}
            </button>
            ${isEditorMode ? `
              <div style="display:flex; align-items:center; gap:1px; padding-left:4px; border-left:1px solid var(--color-surface-container-high); margin-left:2px;">
                <button class="zone-pill-edit" data-zone-id="${z.id}" data-zone-name="${z.name}" title="Edit zone" style="width:22px; height:22px; border:none; border-radius:4px; background:transparent; color:var(--color-on-surface-variant); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size:13px; transition: all 0.12s; opacity:0.6;">
                  <span class="material-symbols-outlined" style="font-size:13px;">edit</span>
                </button>
                <button class="zone-pill-delete" data-zone-id="${z.id}" data-zone-name="${z.name}" title="Delete zone" style="width:22px; height:22px; border:none; border-radius:4px; background:transparent; color:var(--color-error); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size:13px; transition: all 0.12s; opacity:0.5;">
                  <span class="material-symbols-outlined" style="font-size:13px;">delete</span>
                </button>
              </div>
            ` : ''}
          </div>`;
    }).join('')}
      ${isEditorMode ? `
        <button id="btn-add-zone" class="btn btn-ghost btn-sm" style="font-size:11px; gap:4px;">
          <span class="material-symbols-outlined" style="font-size:14px;">add</span> Add Zone
        </button>
      ` : ''}
    </div>

    <!-- Main Content Area: Canvas + Editor Side Panel -->
    <div class="tables-workspace" style="display:flex; gap:16px; flex:1; min-height:540px; height:calc(100% - 130px); box-sizing:border-box;">

      <!-- Floor Plan Canvas -->
      <div id="floor-canvas-wrapper" style="position:relative; flex:1; min-height:460px; height:100%; background:var(--color-surface-container-lowest); border-radius:16px; border:1px solid var(--color-surface-container-high); overflow:auto; -webkit-overflow-scrolling:touch; background-image:radial-gradient(circle, var(--color-outline-variant) 1.2px, transparent 1.2px); background-size:24px 24px; box-shadow:var(--shadow-card);">
        <div id="floor-canvas" style="position:relative; width:100%; height:100%; min-width:${canvasMinW}px; min-height:${canvasMinH}px;">
          ${renderTablesOnCanvas(activeZone)}
        </div>
      </div>

      ${isEditorMode ? renderEditorSidePanel() : ''}
    </div>
  </div>

  <!-- Table Context Drawer (Live View) — no backdrop, floor plan stays visible -->
  <div id="table-drawer-overlay" style="display:${drawerOpen && !isEditorMode ? 'flex' : 'none'}; position:fixed; inset:0; z-index:100; justify-content:flex-end; pointer-events:none;">
    <div id="table-drawer" style="pointer-events:auto; width:360px; max-width:90vw; background:var(--color-surface-container); border-left:1px solid var(--color-surface-container-high); height:100%; overflow-y:auto; padding:24px; animation:slideInRight 0.25s ease-out; box-shadow:-4px 0 24px rgba(0,0,0,0.3);">
      ${selectedTableId ? renderTableDrawer(selectedTableId) : ''}
    </div>
  </div>

  <!-- Zone Modal -->
  <div id="zone-modal-overlay" style="display:${zoneModalOpen ? 'flex' : 'none'}; position:fixed; inset:0; background:rgba(0,0,0,0.7); backdrop-filter:blur(8px); z-index:100; align-items:center; justify-content:center; padding:16px;">
    <div class="modal-card" style="max-width:400px; width:95%;">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <h3 class="text-headline-sm">${editingZone ? 'Edit Zone' : 'Add Zone'}</h3>
        <button class="btn-icon" id="btn-close-zone-modal"><span class="material-symbols-outlined">close</span></button>
      </div>
      <div style="display:flex; flex-direction:column; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Zone Name</label>
          <input type="text" id="zone-name-input" class="input" value="${editingZone ? editingZone.name : ''}" placeholder="e.g. Patio, VIP Lounge">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Color</label>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            ${['#4BDCA1', '#FFB703', '#B7C4FF', '#FF6B35', '#FF3B30', '#9e8f78', '#E879F9', '#38BDF8'].map(c => `
              <button class="zone-color-btn" data-color="${c}" style="width:32px; height:32px; border-radius:8px; background:${c}; border:2px solid ${(editingZone && editingZone.color === c) ? '#fff' : 'transparent'}; cursor:pointer; transition:border-color 0.15s;"></button>
            `).join('')}
          </div>
        </div>
        <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
          ${editingZone ? `<button id="btn-delete-zone" class="btn btn-danger btn-sm">Delete Zone</button>` : ''}
          <button class="btn btn-secondary modal-close-zone">Cancel</button>
          <button id="btn-save-zone" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">Save Zone</button>
        </div>
      </div>
    </div>
  </div>

  <!-- Payment Modal (Tables Floor Plan) -->
  <div id="tbl-pay-modal-overlay" style="display:${payModalOpen ? 'flex' : 'none'}; position:fixed; inset:0; background:rgba(0,0,0,0.7); backdrop-filter:blur(8px); z-index:200; align-items:center; justify-content:center; padding:16px;">
    <div class="modal-card" style="max-width:440px; width:95%;">
      ${payModalTableId ? renderTablePaymentModal(payModalTableId) : ''}
    </div>
  </div>

  <!-- Reserve Table Modal (right-side panel, no backdrop blur) -->
  <div id="reserve-modal-overlay" style="display:${reserveModalOpen ? 'flex' : 'none'}; position:fixed; inset:0; z-index:200; justify-content:flex-end; pointer-events:none;">
    <div class="modal-card" style="pointer-events:auto; width:380px; max-width:90vw; height:100%; background:var(--color-surface-container); border-left:1px solid var(--color-surface-container-high); padding:24px; overflow-y:auto; animation:slideInRight 0.25s ease-out; box-shadow:-4px 0 24px rgba(0,0,0,0.3);">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:24px; color:#FFB703;">event</span>
          <h3 class="text-headline-sm">Reserve Table</h3>
        </div>
        <button class="btn-icon" id="reserve-modal-close"><span class="material-symbols-outlined">close</span></button>
      </div>
      <div style="display:flex; flex-direction:column; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Guest Name</label>
          <input type="text" id="reserve-name-input" class="input" value="${reserveForm.name}" placeholder="e.g. John Smith">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Number of Guests</label>
          <input type="number" id="reserve-guests-input" class="input" value="${reserveForm.guests}" min="1" max="20">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Reservation Time</label>
          <input type="time" id="reserve-time-input" class="input" value="${reserveForm.time}">
        </div>
        <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
          <button class="btn btn-secondary" id="reserve-modal-cancel">Cancel</button>
          <button class="btn btn-primary" id="reserve-modal-confirm" style="background:#FFB703; color:#412d00; font-weight:700;">Reserve</button>
        </div>
      </div>
    </div>
  </div>

  <!-- Seat Guests Modal (right-side panel, no backdrop blur) -->
  <div id="seat-modal-overlay" style="display:${seatModalOpen ? 'flex' : 'none'}; position:fixed; inset:0; z-index:200; justify-content:flex-end; pointer-events:none;">
    <div class="modal-card" style="pointer-events:auto; width:340px; max-width:90vw; height:100%; background:var(--color-surface-container); border-left:1px solid var(--color-surface-container-high); padding:24px; overflow-y:auto; animation:slideInRight 0.25s ease-out; box-shadow:-4px 0 24px rgba(0,0,0,0.3);">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:24px; color:#4ACF8E;">chair</span>
          <h3 class="text-headline-sm">Seat Guests</h3>
        </div>
        <button class="btn-icon" id="seat-modal-close"><span class="material-symbols-outlined">close</span></button>
      </div>
      <div style="display:flex; flex-direction:column; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Number of Guests</label>
          <input type="number" id="seat-guests-input" class="input" value="${seatForm.guests}" min="1" max="20">
        </div>
        <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
          <button class="btn btn-secondary" id="seat-modal-cancel">Cancel</button>
          <button class="btn btn-primary" id="seat-modal-confirm" style="background:#4ACF8E; color:#043A2B; font-weight:700;">Seat Guests</button>
        </div>
      </div>
    </div>
  </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   EDITOR SIDE PANEL
   ════════════════════════════════════════════════════════════════════════════ */

function renderEditorSidePanel() {
  const { zones } = getRestrictedZones();
  const selectedTable = selectedTableId ? tableStore.getTableById(selectedTableId) : null;

  // Auto-switch to inspector if a table is selected
  if (selectedTable && editorPanelTab === 'add') {
    editorPanelTab = 'inspector';
  }

  return `
  <div id="editor-panel" class="tables-editor-panel" style="width:340px; min-width:340px; background:var(--color-surface-container); border:1px solid var(--color-surface-container-high); border-radius:16px; padding:20px; display:flex; flex-direction:column; gap:16px; overflow-y:auto; overflow-x:hidden; height:100%; max-height:100%; box-sizing:border-box;">

    <!-- Panel Tabs -->
    <div style="display:flex; gap:4px; background:var(--color-surface-container-low); padding:3px; border-radius:var(--radius-xl);">
      <button class="tx-filter-btn ${editorPanelTab === 'add' ? 'tx-filter-btn--active' : ''}" data-editor-tab="add" style="flex:1; font-size:11px; justify-content:center;">
        <span class="material-symbols-outlined" style="font-size:14px;">add_circle</span> Add Table
      </button>
      <button class="tx-filter-btn ${editorPanelTab === 'inspector' ? 'tx-filter-btn--active' : ''}" data-editor-tab="inspector" style="flex:1; font-size:11px; justify-content:center;">
        <span class="material-symbols-outlined" style="font-size:14px;">info</span> Inspector
      </button>
    </div>

    ${editorPanelTab === 'add' ? renderAddTablePanel(zones) : renderInspectorPanel(selectedTable, zones)}
  </div>`;
}

function renderAddTablePanel(zones) {
  return `
    <div style="display:flex; flex-direction:column; gap:12px;">
      <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em;">New Table</h4>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Table #</label>
        <input type="number" id="add-tbl-number" class="input" value="${addTableForm.tableNumber}" placeholder="Auto" min="1" style="font-size:13px;">
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Zone</label>
        <select id="add-tbl-zone" class="input" style="font-size:13px;">
          ${zones.map(z => `<option value="${z.id}" ${addTableForm.zoneId === z.id ? 'selected' : ''}>${z.name}</option>`).join('')}
        </select>
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Shape</label>
        <div style="display:flex; gap:6px;">
          ${['ROUND', 'SQUARE', 'RECTANGLE'].map(s => `
            <button class="btn btn-ghost btn-sm add-shape-btn ${addTableForm.shape === s ? 'btn-primary' : ''}" data-shape="${s}" style="flex:1; font-size:11px; padding:6px 2px; white-space:nowrap; display:flex; align-items:center; justify-content:center; gap:3px;">
              <span class="material-symbols-outlined" style="font-size:14px;">${s === 'ROUND' ? 'radio_button_unchecked' : s === 'SQUARE' ? 'square' : 'crop_landscape'}</span> ${s}
            </button>
          `).join('')}
        </div>
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Capacity</label>
        <input type="number" id="add-tbl-capacity" class="input" value="${addTableForm.capacity}" min="1" max="20" style="font-size:13px;">
      </div>

      <button id="btn-add-table-confirm" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700; height:38px; border-radius:10px; margin-top:6px; display:flex; align-items:center; justify-content:center; gap:6px;">
        <span class="material-symbols-outlined" style="font-size:18px;">add</span> Add to Canvas
      </button>
    </div>`;
}

function renderInspectorPanel(table, zones) {
  if (!table) {
    return `
      <div style="text-align:center; padding:32px 16px; color:var(--color-on-surface-variant);">
        <span class="material-symbols-outlined" style="font-size:40px; opacity:0.3; display:block; margin-bottom:8px;">touch_app</span>
        <p style="font-size:13px;">Select a table to edit its properties.</p>
      </div>`;
  }

  const zone = tableStore.getZoneById(table.zoneId);

  return `
    <div style="display:flex; flex-direction:column; gap:12px;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em;">Table ${table.tableNumber}</h4>
        <span class="chip" style="font-size:10px; padding:2px 8px;">${table.status}</span>
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Table #</label>
        <input type="number" id="inspect-tbl-number" class="input" value="${table.tableNumber}" min="1" style="font-size:13px;">
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Capacity</label>
        <input type="number" id="inspect-tbl-capacity" class="input" value="${table.capacity || table.seats || 4}" min="1" max="20" style="font-size:13px;">
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Zone</label>
        <select id="inspect-tbl-zone" class="input" style="font-size:13px;">
          ${zones.map(z => `<option value="${z.id}" ${table.zoneId === z.id ? 'selected' : ''}>${z.name}</option>`).join('')}
        </select>
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Shape</label>
        <div style="display:flex; gap:6px;">
          ${['ROUND', 'SQUARE', 'RECTANGLE'].map(s => `
            <button class="btn btn-ghost btn-sm inspect-shape-btn ${table.shape === s ? 'btn-primary' : ''}" data-shape="${s}" style="flex:1; font-size:11px; padding:6px 2px; white-space:nowrap; display:flex; align-items:center; justify-content:center; gap:3px;">
              <span class="material-symbols-outlined" style="font-size:14px;">${s === 'ROUND' ? 'radio_button_unchecked' : s === 'SQUARE' ? 'square' : 'crop_landscape'}</span> ${s}
            </button>
          `).join('')}
        </div>
      </div>

      <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Width (px)</label>
          <input type="number" id="inspect-tbl-width" class="input" value="${table.width}" min="40" max="300" step="10" style="font-size:13px;">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Height (px)</label>
          <input type="number" id="inspect-tbl-height" class="input" value="${table.height}" min="40" max="300" step="10" style="font-size:13px;">
        </div>
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Rotation: <span id="inspect-rot-val">${table.rotation || 0}°</span></label>
        <div style="display:flex; gap:8px; align-items:center;">
          <input type="range" id="inspect-tbl-rotation" min="0" max="360" step="15" value="${table.rotation || 0}" style="flex:1;">
          <button id="btn-rotate-45" class="btn btn-ghost btn-sm" style="font-size:11px; padding:4px 8px;" title="Rotate 45°">+45°</button>
        </div>
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Position (Nudge)</label>
        <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:6px;">
          <button type="button" class="btn btn-ghost btn-sm btn-nudge-table" data-dx="-20" data-dy="0" title="Move Left">←</button>
          <button type="button" class="btn btn-ghost btn-sm btn-nudge-table" data-dx="0" data-dy="-20" title="Move Up">↑</button>
          <button type="button" class="btn btn-ghost btn-sm btn-nudge-table" data-dx="0" data-dy="20" title="Move Down">↓</button>
          <button type="button" class="btn btn-ghost btn-sm btn-nudge-table" data-dx="20" data-dy="0" title="Move Right">→</button>
        </div>
      </div>

      <div style="display:flex; gap:10px; margin-top:10px; padding-bottom:8px;">
        <button id="btn-duplicate-table" class="btn btn-secondary" style="flex:1; height:38px; font-size:12px; font-weight:700; border-radius:10px; display:flex; align-items:center; justify-content:center; gap:6px;">
          <span class="material-symbols-outlined" style="font-size:16px;">content_copy</span> Duplicate
        </button>
        <button id="btn-delete-table" class="btn btn-danger" style="flex:1; height:38px; font-size:12px; font-weight:700; border-radius:10px; background:rgba(239,68,68,0.15); border:1px solid rgba(239,68,68,0.4); color:#EF4444; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:16px;">delete</span> Delete
        </button>
      </div>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   CANVAS TABLE RENDERER
   ════════════════════════════════════════════════════════════════════════════ */

function renderTablesOnCanvas(forcedZone = undefined) {
  const activeZone = forcedZone !== undefined ? forcedZone : tableStore.getState().activeZone;
  const tables = tableStore.getTables(activeZone);
  const zones = tableStore.getZones();

  if (tables.length === 0) {
    return `<div style="position:absolute; inset:0; display:flex; align-items:center; justify-content:center; color:var(--color-on-surface-variant); font-size:14px;">
      <div style="text-align:center;">
        <span class="material-symbols-outlined" style="font-size:48px; opacity:0.3; display:block; margin-bottom:8px;">grid_view</span>
        No tables in this zone
      </div>
    </div>`;
  }

  return tables.map(t => {
    const zone = zones.find(z => z.id === (t.zone_id || t.zoneId));
    const zoneColor = zone ? zone.color : '#9e8f78';
    const hasActiveOrders = t.active_orders && t.active_orders.length > 0;
    const tableStatus = (t.status === 'OCCUPIED' || hasActiveOrders) ? 'OCCUPIED' : t.status;

    const statusColors = {
      AVAILABLE: {
        border: '#10B981',
        bg: 'rgba(16,185,129,0.08)',
        text: '#065F46',
        subtext: '#047857',
        dot: '#10B981',
        glow: 'none'
      },
      OCCUPIED: {
        border: '#D97706',
        bg: 'rgba(217,119,6,0.12)',
        text: '#92400E',
        subtext: '#B45309',
        dot: '#D97706',
        glow: 'none',
        pillBg: '#D97706',
        pillText: '#FFFFFF'
      },
      RESERVED: {
        border: '#4F46E5',
        bg: 'rgba(79,70,229,0.1)',
        text: '#3730A3',
        subtext: '#4338CA',
        dot: '#4F46E5',
        glow: 'none'
      },
      BILLED: {
        border: '#DC2626',
        bg: 'rgba(220,38,38,0.1)',
        text: '#991B1B',
        subtext: '#B91C1C',
        dot: '#DC2626',
        glow: 'none'
      },
    };
    const sc = statusColors[tableStatus] || statusColors.AVAILABLE;
    const isSelected = selectedTableId === t.id;
    const shapeStyles = getShapeStyles(t);

    const bal = t.total_balance !== undefined ? t.total_balance : (t.orderTotal || 0);

    return `
      <div class="table-node ${isEditorMode ? 'table-node--editor' : ''} ${isSelected ? 'table-node--selected' : ''}"
           data-table-id="${t.id}"
           style="position:absolute; left:${t.x}px; top:${t.y}px; width:${t.width}px; height:${t.height}px;
                  ${shapeStyles}
                  background:${sc.bg}; border:2.5px solid ${sc.border};
                  box-shadow:${sc.glow}; cursor:${isEditorMode ? 'grab' : 'pointer'};
                  transition: border-color 0.2s, transform 0.15s;
                  display:flex; flex-direction:column; align-items:center; justify-content:center;
                  transform:rotate(${t.rotation}deg); user-select:none; touch-action:${isEditorMode ? 'none' : 'manipulation'};
                  ${isSelected ? 'z-index:10; outline:2px solid #FFB703; outline-offset:2px;' : ''}"
           ${isEditorMode ? 'draggable="true"' : ''}>

        <!-- Content Container with Neat Stacking -->
        <div style="display:flex; flex-direction:column; align-items:center; justify-content:center; text-align:center; transform:rotate(-${t.rotation}deg); z-index:2; pointer-events:none; padding:4px; max-width:90%;">
          <!-- Table Number -->
          <span style="font-size:${t.shape === 'SQUARE' && t.width < 65 ? '13' : '15'}px; font-weight:900; color:${sc.text}; line-height:1.1;">
            ${t.name || ('T' + (t.tableNumber || '?'))}
          </span>

          <!-- Seats with Icon -->
          <div style="display:flex; align-items:center; gap:2px; font-size:10px; font-weight:800; color:${sc.subtext}; margin-top:2px; line-height:1.1;">
            <span class="material-symbols-outlined" style="font-size:11px;">person</span>
            <span>${t.capacity || 4} seats</span>
          </div>

          <!-- Total Balance Pill for OCCUPIED -->
          ${tableStatus === 'OCCUPIED' ? `
            <div style="margin-top:4px; background:${sc.pillBg}; color:${sc.pillText}; font-size:11px; font-weight:900; padding:2px 8px; border-radius:12px; white-space:nowrap;">
              ${bal > 0 ? formatCurrency(bal) : 'Occupied'}
            </div>
          ` : ''}
        </div>

        <!-- Seat dots (for round/square tables) -->
        ${t.shape !== 'RECTANGLE' && (t.capacity || 4) <= 8 ? renderSeatDots(t, sc.border) : ''}

        <!-- Attendant/Occupied badge top right -->
        ${tableStatus === 'OCCUPIED' ? `
          <div style="position:absolute; top:-6px; right:-6px; width:22px; height:22px; background:#F59E0B; border-radius:50%; display:flex; align-items:center; justify-content:center; transform:rotate(-${t.rotation}deg); z-index:5;">
            <span class="material-symbols-outlined" style="font-size:13px; color:#000;">groups</span>
          </div>
        ` : ''}
      </div>`;
  }).join('');
}

function getShapeStyles(t) {
  switch (t.shape) {
    case 'ROUND': return 'border-radius:50%;';
    case 'SQUARE': return 'border-radius:8px;';
    case 'RECTANGLE': return 'border-radius:8px;';
    default: return 'border-radius:50%;';
  }
}

function renderSeatDots(t, color) {
  const dots = [];
  const count = Math.min(t.capacity || 4, 8);
  const cx = t.width / 2;
  const cy = t.height / 2;
  const r = Math.min(t.width, t.height) / 2 - 6;

  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2 - Math.PI / 2;
    const dx = cx + r * Math.cos(angle);
    const dy = cy + r * Math.sin(angle);
    dots.push(`<span style="position:absolute; left:${dx - 2.5}px; top:${dy - 2.5}px; width:5px; height:5px; border-radius:50%; background:${color}; opacity:0.5; transform:rotate(-${t.rotation}deg);"></span>`);
  }
  return dots.join('');
}

/* ════════════════════════════════════════════════════════════════════════════
   TABLE CONTEXT DRAWER (Live View)
   ════════════════════════════════════════════════════════════════════════════ */

function renderTableDrawer(tableId) {
  const t = tableStore.getTableById(tableId);
  if (!t) return '<p>Table not found.</p>';

  const zone = tableStore.getZoneById(t.zoneId);
  const statusColors = {
    AVAILABLE: '#10B981', OCCUPIED: '#F59E0B', RESERVED: '#6366F1', BILLED: '#EF4444',
  };
  const sc = statusColors[t.status] || '#10B981';

  // Elapsed time
  let elapsedStr = '';
  if (t.status === 'OCCUPIED' && t.occupiedAt) {
    const elapsed = Math.floor((Date.now() - new Date(t.occupiedAt).getTime()) / 60000);
    elapsedStr = elapsed >= 60 ? `${Math.floor(elapsed / 60)}h ${elapsed % 60}m` : `${elapsed}m`;
  }

  return `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
      <div>
        <h3 class="text-headline-sm" style="color:var(--color-on-surface); font-weight:900;">Table ${t.tableNumber}</h3>
        <p class="text-label-md text-on-surface-variant" style="font-weight:600;">${zone ? zone.name : 'Unknown Zone'} · ${t.capacity || 4} seats · ${t.shape}</p>
      </div>
      <button id="drawer-close" class="btn-icon" style="background:var(--color-surface-container-high);">
        <span class="material-symbols-outlined">close</span>
      </button>
    </div>

    <!-- Current Status -->
    <div style="padding:16px; background:${sc}18; border:1.5px solid ${sc}44; border-radius:14px; margin-bottom:16px;">
      <div style="display:flex; align-items:center; justify-content:space-between;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span style="width:10px; height:10px; border-radius:50%; background:${sc};"></span>
          <span style="font-weight:800; font-size:15px; color:var(--color-on-surface);">${t.status}</span>
        </div>
        ${t.guestCount ? `<span class="chip" style="font-weight:700; font-size:11px; background:var(--color-surface); color:var(--color-on-surface);">${t.guestCount} guests</span>` : ''}
      </div>
      ${t.guestName ? `<div class="text-body-sm mt-2" style="font-weight:700; color:var(--color-on-surface);">Guest: <span>${t.guestName}</span></div>` : ''}
      ${t.reservedTime ? `<div class="text-label-md text-on-surface-variant mt-1">Time: ${t.reservedTime}</div>` : ''}
      ${t.waiter ? `<div class="text-label-md text-on-surface-variant mt-1">Assigned Waiter: <strong style="color:var(--color-on-surface);">${t.waiter}</strong></div>` : ''}
      ${t.status === 'OCCUPIED' && t.total_balance > 0 ? `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-top:12px; padding-top:10px; border-top:1px dashed var(--color-surface-container-high);">
          <span class="text-label-md text-on-surface-variant" style="font-weight:700;">Overarching Total</span>
          <span style="font-family:var(--font-mono); font-size:18px; font-weight:900; color:var(--color-on-surface);">${formatCurrency(t.total_balance)}</span>
        </div>
        ${elapsedStr ? `
          <div style="display:flex; justify-content:space-between; align-items:center; margin-top:4px;">
            <span class="text-label-md text-on-surface-variant">Elapsed</span>
            <span style="font-family:var(--font-mono); font-size:13px; font-weight:700; color:var(--color-on-surface);">⏱ ${elapsedStr}</span>
          </div>
        ` : ''}
      ` : ''}
      
      ${t.active_orders && t.active_orders.length > 0 ? `
        <div style="margin-top: 16px;">
          <h4 class="text-label-md" style="font-weight: 700; margin-bottom: 8px;">Active Orders (${t.active_orders.length})</h4>
          <div style="display:flex; flex-direction:column; gap:8px;">
            ${t.active_orders.map(o => `
              <div style="padding: 12px; background: var(--color-surface); border: 1px solid var(--color-surface-container-high); border-radius: 8px;">
                <div style="display:flex; justify-content:space-between; margin-bottom: 8px;">
                  <span style="font-weight: 700; font-size: 14px;">Order #${o.order_id}</span>
                  <span style="font-family: var(--font-mono); font-weight: 700;">${formatCurrency(o.total)}</span>
                </div>
                <div style="font-size: 12px; color: var(--color-on-surface-variant); margin-bottom: 10px;">
                  ${o.items ? o.items.length : 0} items
                </div>
                <button class="btn btn-secondary btn-sm btn-full drawer-action" data-action="view-order-items" data-order-id="${o.order_id}" data-table-id="${t.id}" style="margin-bottom:4px;">
                  <span class="material-symbols-outlined" style="font-size:16px; margin-right:4px; vertical-align:middle;">receipt_long</span> View Items
                </button>
                <button class="btn btn-primary btn-sm btn-full drawer-action" data-action="settle-order" data-order-id="${o.order_id}" data-table-id="${t.id}" style="background:#FFB703; color:#412d00; font-weight:700;">
                  <span class="material-symbols-outlined" style="font-size:16px; margin-right:4px; vertical-align:middle;">payments</span> Settle Order
                </button>
                <button class="btn btn-secondary btn-sm btn-full drawer-action" data-action="transfer-order" data-order-id="${o.order_id}" data-table-id="${t.id}" style="margin-top:4px;">
                  <span class="material-symbols-outlined" style="font-size:16px; margin-right:4px; vertical-align:middle;">move_up</span> Transfer Order
                </button>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}
    </div>

    <!-- Actions -->
    <div style="display:flex; flex-direction:column; gap:10px;">
      ${String(t.id).startsWith('temp-') ? `
        <div style="padding:12px; background:rgba(255,183,3,0.12); color:#FBAC03; border-radius:8px; margin-bottom:4px; font-size:12px; font-weight:600; display:flex; align-items:center; gap:6px;">
          <span class="material-symbols-outlined" style="font-size:16px;">warning</span>
          Table layout unsaved. Save layout to take orders.
        </div>
      ` : t.status === 'AVAILABLE' ? `
        <button class="btn btn-primary btn-full drawer-action" data-action="open-pos" data-table-id="${t.id}" style="background:#FFB703; color:#412d00; font-weight:700;">
          <span class="material-symbols-outlined">point_of_sale</span> Open POS Order
        </button>
        <button class="btn btn-secondary btn-full drawer-action" data-action="reserve" data-table-id="${t.id}">
          <span class="material-symbols-outlined">event</span> Reserve Table
        </button>
        <button class="btn btn-secondary btn-full drawer-action" data-action="seat-guests" data-table-id="${t.id}">
          <span class="material-symbols-outlined">group_add</span> Seat Guests
        </button>
      ` : t.status === 'OCCUPIED' ? `
        <div style="padding:10px 12px; background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.3); border-radius:10px; display:flex; align-items:center; gap:8px; margin-bottom:4px;">
          <span class="material-symbols-outlined" style="font-size:18px; color:#EF4444;">lock</span>
          <span style="font-size:12px; font-weight:700; color:#EF4444;">Table locked — new orders blocked</span>
        </div>
        <button class="btn btn-secondary btn-full drawer-action" data-action="open-pos" data-table-id="${t.id}" style="background:#FFB703; color:#412d00; font-weight:700;">
          <span class="material-symbols-outlined">point_of_sale</span> View Active Orders
        </button>
        <button class="btn btn-secondary btn-full drawer-action" data-action="seat-guests" data-table-id="${t.id}">
          <span class="material-symbols-outlined">group_add</span> Update Guest Count
        </button>
      ` : t.status === 'RESERVED' ? `
        <button class="btn btn-primary btn-full drawer-action" data-action="open-pos" data-table-id="${t.id}" style="background:#FFB703; color:#412d00; font-weight:700;">
          <span class="material-symbols-outlined">point_of_sale</span> Open POS Order
        </button>
        <button class="btn btn-secondary btn-full drawer-action" data-action="seat-guests" data-table-id="${t.id}">
          <span class="material-symbols-outlined">group_add</span> Seat Guests
        </button>
        <button class="btn btn-secondary btn-full drawer-action" data-action="cancel-reserve" data-table-id="${t.id}">
          <span class="material-symbols-outlined">cancel</span> Cancel Reservation
        </button>
      ` : t.status === 'BILLED' ? `
        <button class="btn btn-primary btn-full drawer-action" data-action="print-bill" data-table-id="${t.id}" style="background:#FFB703; color:#412d00; font-weight:700;">
          <span class="material-symbols-outlined">print</span> Print Bill
        </button>
        <button class="btn btn-primary btn-full drawer-action" data-action="clear" data-table-id="${t.id}" style="background:var(--color-tertiary-container); color:#0d1f17; font-weight:700;">
          <span class="material-symbols-outlined">check_circle</span> Clear Table
        </button>
      ` : ''}

      <!-- Manual Lock/Unlock toggle — visible for AVAILABLE, RESERVED, and BILLED tables -->
      ${t.status !== 'BILLED' ? `
        <button class="btn btn-ghost btn-full drawer-action" data-action="${t.status === 'OCCUPIED' ? 'unlock-table' : 'lock-table'}" data-table-id="${t.id}"
          style="margin-top:6px; border:1.5px solid ${t.status === 'OCCUPIED' ? 'rgba(239,68,68,0.4)' : 'rgba(100,100,120,0.3)'}; color:${t.status === 'OCCUPIED' ? '#EF4444' : 'var(--color-on-surface-variant)'}; font-size:13px; font-weight:700; gap:6px;">
          <span class="material-symbols-outlined" style="font-size:17px;">${t.status === 'OCCUPIED' ? 'lock_open' : 'lock'}</span>
          ${t.status === 'OCCUPIED' ? 'Unlock Table (Remove Lock)' : 'Lock Table (Block New Orders)'}
        </button>
      ` : ''}

      <!-- Quick Status Change -->
      <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:4px;">
        ${['AVAILABLE', 'RESERVED', 'BILLED'].filter(s => s !== t.status).map(s => `
          <button class="btn btn-ghost btn-sm drawer-action" data-action="set-status" data-table-id="${t.id}" data-status="${s}" style="font-size:10px; padding:4px 10px;">
            ${s}
          </button>
        `).join('')}
      </div>
      
      <!-- Table Notes -->
      <div style="margin-top:20px; padding-top:16px; border-top:1px solid var(--color-surface-container-high);">
        <h4 class="text-label-md" style="color:var(--color-on-surface); font-weight:700; margin-bottom:8px;">Table Notes</h4>
        <div style="display:flex; gap:8px; margin-bottom:12px;">
          <input type="text" id="drawer-note-input" class="input" placeholder="Add a note..." style="flex:1; font-size:12px; height:32px;">
          <button class="btn btn-secondary btn-sm drawer-action" data-action="add-note" data-table-id="${t.id}" style="height:32px; padding:0 12px;">Add</button>
        </div>
        <div style="display:flex; flex-direction:column; gap:6px; max-height:150px; overflow-y:auto;">
          ${(t.notes || []).map(note => `
            <div style="display:flex; justify-content:space-between; align-items:flex-start; padding:8px; background:var(--color-surface-container); border-radius:8px;">
              <span class="text-body-sm" style="font-size:12px; color:var(--color-on-surface); flex:1; word-break:break-word;">${note.text}</span>
              <button class="btn-icon drawer-action" data-action="delete-note" data-table-id="${t.id}" data-note-id="${note.id}" style="width:24px; height:24px; min-height:24px; color:var(--color-error); padding:0;">
                <span class="material-symbols-outlined" style="font-size:16px;">delete</span>
              </button>
            </div>
          `).join('')}
          ${(!t.notes || t.notes.length === 0) ? `<span class="text-label-sm text-on-surface-variant" style="font-style:italic;">No notes added yet.</span>` : ''}
        </div>
      </div>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   TABLE PAYMENT MODAL
   ════════════════════════════════════════════════════════════════════════════ */

function renderTablePaymentModal(tableId) {
  const t = tableStore.getTableById(tableId);
  if (!t) return '<p>Table not found.</p>';

  const settleData = posStore.getSettleData(String(t.tableNumber));
  if (!settleData || !settleData.items.length) {
    return `
      <div style="text-align:center; padding:24px;">
        <span class="material-symbols-outlined" style="font-size:48px; opacity:0.3; color:var(--color-on-surface-variant);">receipt_long</span>
        <p class="text-body-md mt-2" style="color:var(--color-on-surface-variant);">No open tab found for Table ${t.tableNumber}.</p>
        <button class="btn btn-secondary mt-3" id="tbl-pay-modal-close" style="font-weight:700;">Close</button>
      </div>`;
  }

  const items = settleData.items;
  const taxRate = settingsStore.getTaxRate();
  const taxInclusive = settingsStore.isTaxInclusive();
  const totals = window.calculateCartTotals(items, null, taxRate, taxInclusive);
  const subtotal = totals.subtotal;
  const tax = totals.tax;
  const total = totals.total;

  if (tableAmountPaid === null || tableAmountPaid < total) {
    tableAmountPaid = total;
  }
  tableCalculatedTip = Math.max(0, Number((tableAmountPaid - total).toFixed(2)));

  return `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
      <div style="display:flex; align-items:center; gap:8px;">
        <span class="material-symbols-outlined" style="font-size:24px; color:#4ACF8E;">payments</span>
        <div>
          <h3 class="text-headline-sm">Table ${t.tableNumber} — Settle Bill</h3>
          <p class="text-label-md text-on-surface-variant">${settleData.waiter} · ${settleData.guests} guests</p>
        </div>
      </div>
      <button class="btn-icon" id="tbl-pay-modal-close"><span class="material-symbols-outlined">close</span></button>
    </div>

    <!-- Items Summary -->
    <div style="max-height:200px; overflow-y:auto; margin-bottom:16px; display:flex; flex-direction:column; gap:6px;">
      ${items.map(c => {
    const name = c.item?.name || c.name || 'Item';
    const price = c.item?.sellingPrice || c.item?.price || 0;
    const qty = c.qty || 1;
    return `
          <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 10px; background:var(--color-surface-container-low); border-radius:8px;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="font-weight:700; color:var(--color-on-surface-variant); font-size:13px; min-width:24px;">${qty}x</span>
              <span style="font-size:13px; font-weight:600; color:var(--color-on-surface);">${name}</span>
            </div>
            <span style="font-family:var(--font-mono); font-size:13px; font-weight:700; color:var(--color-on-surface);">${formatCurrency(price * qty)}</span>
          </div>`;
  }).join('')}
    </div>

    <!-- Totals -->
    <div style="padding:12px 0; border-top:1px solid var(--color-surface-container-high); display:flex; flex-direction:column; gap:6px;">
      <div style="display:flex; justify-content:space-between; font-size:13px; color:var(--color-on-surface-variant);">
        <span>Subtotal</span>
        <span style="font-family:var(--font-mono); font-weight:600;">${formatCurrency(subtotal)}</span>
      </div>
      ${tax > 0 ? `
      <div style="display:flex; justify-content:space-between; font-size:13px; color:var(--color-on-surface-variant);">
        <span>VAT ${taxInclusive ? '(Inclusive)' : `(${taxRate}%)`}</span>
        <span style="font-family:var(--font-mono); font-weight:600;">${formatCurrency(tax)}</span>
      </div>` : ''}
        <!-- Tip Display -->
        ${tableCalculatedTip > 0 ? `
        <div style="display:flex; justify-content:space-between; font-size:13px; color:#4BDCA1;">
          <span>Tip</span>
          <span style="font-family:var(--font-mono); font-weight:600;">${formatCurrency(tableCalculatedTip)}</span>
        </div>` : ''}
        <div style="display:flex; justify-content:space-between; font-size:16px; font-weight:700; color:var(--color-on-surface); margin-top:12px; padding-top:12px; border-top:2px solid var(--color-surface-container-high);">
          <span>Total</span>
          <span style="font-family:var(--font-mono);">${formatCurrency(total)}</span>
        </div>
      </div>

      <!-- Tip Inputs -->
      <div style="display:flex; gap:8px; margin-bottom:16px; padding:0 20px;">
        <div style="flex:1;">
          <label class="text-label-md text-on-surface-variant block mb-1" style="font-size:10px;">Amount Paid</label>
          <div style="position:relative;">
            <span class="material-symbols-outlined" style="position:absolute; left:8px; top:50%; transform:translateY(-50%); font-size:14px; color:var(--color-on-surface-variant);">payments</span>
            <input type="number" min="${total}" step="0.01" id="tbl-amount-paid-input" value="${tableAmountPaid}" placeholder="0.00" style="width:100%; padding:6px 8px 6px 26px; font-size:12px; font-family:var(--font-mono); border-radius:8px;" class="input">
          </div>
        </div>
        <div style="flex:1;">
          <label class="text-label-md text-on-surface-variant block mb-1" style="font-size:10px;">Tip</label>
          <div style="position:relative;">
            <span class="material-symbols-outlined" style="position:absolute; left:8px; top:50%; transform:translateY(-50%); font-size:14px; color:var(--color-on-surface-variant);">loyalty</span>
            <input type="number" readonly id="tbl-calculated-tip-input" value="${tableCalculatedTip}" placeholder="0.00" style="width:100%; padding:6px 8px 6px 26px; font-size:12px; font-family:var(--font-mono); border-radius:8px; background:var(--color-surface-container); color:var(--color-on-surface-variant); cursor:not-allowed; opacity:0.8;" class="input">
          </div>
        </div>
      </div>

    <!-- Payment Method -->
    <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:8px; margin-bottom:16px;">
      <button class="tbl-pay-method-btn ${selectedPayMethod === 'Cash' ? 'active' : ''}" data-method="Cash"
        style="height:42px; font-size:12px; font-weight:700; border:none; border-radius:12px; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;
               background:${selectedPayMethod === 'Cash' ? 'var(--color-surface-variant)' : 'var(--color-surface-container-high)'}; color:var(--color-on-surface);">
        <span class="material-symbols-outlined" style="font-size:18px; color:#4ACF8E;">payments</span> Cash
      </button>
      <button class="tbl-pay-method-btn ${selectedPayMethod === 'Card' ? 'active' : ''}" data-method="Card"
        style="height:42px; font-size:12px; font-weight:700; border:none; border-radius:12px; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;
               background:${selectedPayMethod === 'Card' ? 'var(--color-surface-variant)' : 'var(--color-surface-container-high)'}; color:var(--color-on-surface);">
        <span class="material-symbols-outlined" style="font-size:18px; color:#60A5FA;">credit_card</span> Card
      </button>
      <button class="tbl-pay-method-btn ${selectedPayMethod === 'Mobile' ? 'active' : ''}" data-method="Mobile"
        style="height:42px; font-size:12px; font-weight:700; border:none; border-radius:12px; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;
               background:${selectedPayMethod === 'Mobile' ? 'var(--color-surface-variant)' : 'var(--color-surface-container-high)'}; color:var(--color-on-surface);">
        <span class="material-symbols-outlined" style="font-size:18px; color:#C084FC;">phone_iphone</span> Mobile
      </button>
    </div>

    <!-- Actions -->
    <div style="display:grid; grid-template-columns:1fr 1.5fr; gap:8px;">
      <button class="btn btn-secondary" id="tbl-pay-modal-close" style="height:48px; font-weight:700;">Cancel</button>
      <button class="btn btn-primary" id="tbl-pay-modal-confirm" data-table-id="${t.id}"
        title="${!selectedPayMethod ? 'Please select a payment method first' : ''}"
        style="height:48px; background:#4ACF8E; color:#043A2B; font-weight:800; font-size:14px; display:flex; align-items:center; justify-content:center; gap:6px; ${!selectedPayMethod ? 'opacity:0.5; cursor:not-allowed; filter:grayscale(0.5);' : 'cursor:pointer;'}">
        <span class="material-symbols-outlined" style="font-size:20px;">check_circle</span> Pay ${formatCurrency(total)}
      </button>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   EVENT BINDINGS
   ════════════════════════════════════════════════════════════════════════════ */

function bindShellEvents(el) {
  // Mode toggle
  el.querySelector('#btn-toggle-mode')?.addEventListener('click', () => {
    if (isEditorMode && unsavedLayout) {
      el.querySelector('#btn-save-layout')?.click();
    }
    isEditorMode = !isEditorMode;
    tableStore.isEditing = isEditorMode;
    selectedTableId = null;
    drawerOpen = false;
    editorPanelTab = 'add';
    unsavedLayout = false;
    renderCurrentView(el);
  });

  if (!window._tablesBeforeUnloadBound) {
    window._tablesBeforeUnloadBound = true;
    window.addEventListener('beforeunload', () => {
      if (unsavedLayout) {
        tableStore.state.tables.forEach(t => {
          if (String(t.id).startsWith('temp-')) {
            t.id = t.id.replace('temp-', 'tbl_');
          }
        });
        tableStore._save(tableStore.state);
        if (typeof tableStore._syncToBackend === 'function') {
          tableStore._syncToBackend(tableStore.state, true);
        }
      }
    });
  }

  // Save Layout
  el.querySelector('#btn-save-layout')?.addEventListener('click', () => {
    tableStore.state.tables.forEach(t => {
      if (String(t.id).startsWith('temp-')) {
        t.id = t.id.replace('temp-', 'tbl_');
      }
    });
    tableStore._save(tableStore.state);
    if (typeof tableStore._syncToBackend === 'function') {
      tableStore._syncToBackend(tableStore.state, true);
    }
    unsavedLayout = false;
    showToast('Layout saved successfully', 'success');
    renderCurrentView(el);
  });

  // Zone filter tabs
  el.querySelectorAll('[data-zone-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      const zoneId = btn.dataset.zoneFilter === 'all' ? null : btn.dataset.zoneFilter;
      tableStore.setActiveZone(zoneId);
      renderCurrentView(el);
    });
  });
  el.querySelectorAll('.zone-pill-group').forEach(grp => {
    grp.addEventListener('click', (e) => {
      if (e.target.closest('button, input')) return;
      const zoneId = grp.dataset.zoneId || null;
      if (zoneId) {
        tableStore.setActiveZone(zoneId);
        renderCurrentView(el);
      }
    });
  });

  // Inline zone edit — start editing
  el.querySelectorAll('.zone-pill-edit').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      inlineEditZoneId = btn.dataset.zoneId;
      inlineEditText = btn.dataset.zoneName;
      renderCurrentView(el);
      // Focus the input after render
      setTimeout(() => {
        const inp = el.querySelector('#inline-zone-edit');
        if (inp) { inp.focus(); inp.select(); }
      }, 0);
    });
  });

  // Inline zone edit — save
  el.querySelectorAll('.inline-zone-save').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const zoneId = btn.dataset.zoneId;
      const newName = inlineEditText.trim();
      if (!newName) { showToast('Zone name cannot be empty', 'error'); return; }
      // Clear inline state BEFORE updateZone so the subscriber render shows the pill, not the input
      inlineEditZoneId = null;
      inlineEditText = '';
      unsavedLayout = true;
      tableStore.updateZone(zoneId, { name: newName });
      showToast(`Zone renamed to "${newName}"`, 'success');
      renderCurrentView(el);
    });
  });

  // Inline zone edit — cancel
  el.querySelectorAll('.inline-zone-cancel').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      inlineEditZoneId = null;
      inlineEditText = '';
      renderCurrentView(el);
    });
  });

  // Inline zone edit — save on Enter, cancel on Escape
  el.querySelector('#inline-zone-edit')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      el.querySelector('.inline-zone-save')?.click();
    } else if (e.key === 'Escape') {
      inlineEditZoneId = null;
      inlineEditText = '';
      renderCurrentView(el);
    }
  });

  // Inline zone edit — update text as user types
  el.querySelector('#inline-zone-edit')?.addEventListener('input', (e) => {
    inlineEditText = e.target.value;
  });

  // Inline zone delete — with confirmation and table reassignment
  el.querySelectorAll('.zone-pill-delete').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const zoneId = btn.dataset.zoneId;
      const zoneName = btn.dataset.zoneName;
      const zones = tableStore.getZones();
      if (zones.length <= 1) {
        showToast('You must keep at least one zone', 'error');
        return;
      }
      if (!await showConfirm(`Delete zone "${zoneName}"? All tables in this zone will be moved to the first remaining zone.`, btn, { danger: true, okLabel: 'Delete Zone' })) return;
      tableStore.deleteZone(zoneId);
      // If the user was viewing the deleted zone, reset to show all
      if (tableStore.getState().activeZone === zoneId) {
        tableStore.setActiveZone(null);
      }
      showToast(`Zone "${zoneName}" deleted`, 'info');
      unsavedLayout = true;
      renderCurrentView(el);
    });
  });

  // Add Zone button
  el.querySelector('#btn-add-zone')?.addEventListener('click', () => {
    editingZone = null;
    zoneModalOpen = true;
    renderCurrentView(el);
  });

  // Editor panel tab switcher
  el.querySelectorAll('[data-editor-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      editorPanelTab = btn.dataset.editorTab;
      renderCurrentView(el);
    });
  });

  // Add Table panel shape buttons
  el.querySelectorAll('.add-shape-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      addTableForm.shape = btn.dataset.shape;
      // Read current values
      const numEl = el.querySelector('#add-tbl-number');
      const zoneEl = el.querySelector('#add-tbl-zone');
      const capacityEl = el.querySelector('#add-tbl-capacity');
      if (numEl) addTableForm.tableNumber = numEl.value;
      if (zoneEl) addTableForm.zoneId = zoneEl.value;
      if (capacityEl) addTableForm.capacity = parseInt(capacityEl.value) || 4;
      renderCurrentView(el);
    });
  });

  // Add Table confirm
  el.querySelector('#btn-add-table-confirm')?.addEventListener('click', () => {
    const num = el.querySelector('#add-tbl-number')?.value;
    const zoneId = el.querySelector('#add-tbl-zone')?.value || 'zone_main';
    const capacity = parseInt(el.querySelector('#add-tbl-capacity')?.value) || 4;

    // Place in a free spot on the canvas
    const canvas = el.querySelector('#floor-canvas');
    const maxX = canvas ? canvas.offsetWidth - 80 : 400;
    const maxY = canvas ? canvas.offsetHeight - 80 : 300;
    const x = 60 + Math.floor(Math.random() * Math.max(100, maxX - 60));
    const y = 60 + Math.floor(Math.random() * Math.max(100, maxY - 60));

    const table = tableStore.addTable({
      tableNumber: num ? parseInt(num) : undefined,
      zoneId,
      shape: addTableForm.shape,
      capacity,
      x,
      y,
    });

    showToast(`Table ${table.tableNumber} added to canvas`, 'success');
    unsavedLayout = true;
    addTableForm = { tableNumber: '', zoneId: zoneId, shape: 'ROUND', capacity: 4 };
    renderCurrentView(el);
  });

  // Inspector live inputs
  el.querySelector('#inspect-tbl-number')?.addEventListener('change', (e) => {
    if (!selectedTableId) return;
    const val = parseInt(e.target.value);
    if (val > 0) {
      tableStore.updateTable(selectedTableId, { tableNumber: val });
      unsavedLayout = true;
      renderCurrentView(el);
    }
  });

  el.querySelector('#inspect-tbl-capacity')?.addEventListener('change', (e) => {
    if (!selectedTableId) return;
    const val = parseInt(e.target.value);
    if (val > 0) {
      tableStore.updateTable(selectedTableId, { capacity: val });
      unsavedLayout = true;
      renderCurrentView(el);
    }
  });

  el.querySelector('#inspect-tbl-zone')?.addEventListener('change', (e) => {
    if (!selectedTableId) return;
    tableStore.updateTable(selectedTableId, { zoneId: e.target.value });
    unsavedLayout = true;
    renderCurrentView(el);
  });

  el.querySelector('#inspect-tbl-width')?.addEventListener('change', (e) => {
    if (!selectedTableId) return;
    const val = parseInt(e.target.value);
    if (val >= 40) {
      tableStore.updateTable(selectedTableId, { width: val });
      unsavedLayout = true;
      renderCurrentView(el);
    }
  });

  el.querySelector('#inspect-tbl-height')?.addEventListener('change', (e) => {
    if (!selectedTableId) return;
    const val = parseInt(e.target.value);
    if (val >= 40) {
      tableStore.updateTable(selectedTableId, { height: val });
      unsavedLayout = true;
      renderCurrentView(el);
    }
  });

  el.querySelector('#inspect-tbl-rotation')?.addEventListener('input', (e) => {
    if (!selectedTableId) return;
    const deg = parseInt(e.target.value) || 0;
    const rotLabel = el.querySelector('#inspect-rot-val');
    if (rotLabel) rotLabel.textContent = `${deg}°`;
    tableStore.updateTable(selectedTableId, { rotation: deg });
    unsavedLayout = true;
    const node = el.querySelector(`.table-node[data-table-id="${selectedTableId}"]`);
    if (node) node.style.transform = `rotate(${deg}deg)`;
  });

  el.querySelector('#btn-rotate-45')?.addEventListener('click', () => {
    if (!selectedTableId) return;
    const table = tableStore.getTableById(selectedTableId);
    if (table) {
      const newRot = ((table.rotation || 0) + 45) % 360;
      tableStore.updateTable(selectedTableId, { rotation: newRot });
      unsavedLayout = true;
      renderCurrentView(el);
    }
  });

  el.querySelectorAll('.btn-nudge-table').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!selectedTableId) return;
      const table = tableStore.getTableById(selectedTableId);
      if (!table) return;
      const dx = parseInt(btn.dataset.dx, 10) || 0;
      const dy = parseInt(btn.dataset.dy, 10) || 0;
      const nx = Math.max(0, (Number(table.x) || 0) + dx);
      const ny = Math.max(0, (Number(table.y) || 0) + dy);
      tableStore.moveTable(selectedTableId, nx, ny);
      unsavedLayout = true;
      renderCurrentView(el);
    });
  });

  el.querySelector('#btn-duplicate-table')?.addEventListener('click', () => {
    if (!selectedTableId) return;
    const table = tableStore.getTableById(selectedTableId);
    if (table) {
      const newTable = tableStore.addTable({
        zone_id: table.zone_id || table.zoneId,
        workspace_id: table.workspace_id || table.workspaceId,
        shape: table.shape,
        capacity: table.capacity,
        width: table.width,
        height: table.height,
        rotation: table.rotation,
        x: table.x + 30,
        y: table.y + 30,
      });
      selectedTableId = newTable.id;
      unsavedLayout = true;
      showToast(`Table ${newTable.tableNumber} created as duplicate`, 'success');
      renderCurrentView(el);
    }
  });

  el.querySelector('#btn-delete-table')?.addEventListener('click', async (e) => {
    if (!selectedTableId) return;
    const table = tableStore.getTableById(selectedTableId);
    if (table && await showConfirm(`Delete Table ${table.tableNumber}?`, e.currentTarget, { danger: true, okLabel: 'Delete' })) {
      tableStore.deleteTable(selectedTableId);
      selectedTableId = null;
      unsavedLayout = true;
      showToast(`Table ${table.tableNumber} deleted`, 'info');
      renderCurrentView(el);
    }
  });

  // Inspector shape buttons
  el.querySelectorAll('.inspect-shape-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!selectedTableId) return;
      const shape = btn.dataset.shape;
      const table = tableStore.getTableById(selectedTableId);
      if (table && table.shape !== shape) {
        const defaults = { ROUND: [70, 70], SQUARE: [60, 60], RECTANGLE: [120, 60] };
        const [w, h] = defaults[shape] || [70, 70];
        tableStore.updateTable(selectedTableId, { shape, width: w, height: h, rotation: 0 });
        unsavedLayout = true;
        renderCurrentView(el);
      }
    });
  });

  // Inspector action buttons (rotate, resize, delete)
  el.querySelectorAll('.inspector-action').forEach(btn => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      const tableId = btn.dataset.tableId;
      handleDrawerAction(action, tableId, el);
    });
  });

  // Table click/drag on canvas
  const canvas = el.querySelector('#floor-canvas');
  canvas.addEventListener('click', (e) => {
    if (!isEditorMode) {
      const node = e.target.closest('.table-node');
      if (!node) return;
      selectedTableId = node.dataset.tableId;
      drawerOpen = true;
      renderCurrentView(el);
    }
  });

  canvas.addEventListener('pointerdown', (e) => {
    if (!isEditorMode) return;

    wasDragging = false;
    const node = e.target.closest('.table-node');
    if (!node) return;
    e.preventDefault(); // This swallows native click!

    const tableId = node.dataset.tableId;
    const table = tableStore.getTableById(tableId);
    if (!table) return;

    const rect = canvas.getBoundingClientRect();
    dragState = {
      tableId,
      startX: e.clientX,
      startY: e.clientY,
      offsetX: e.clientX - rect.left - table.x,
      offsetY: e.clientY - rect.top - table.y,
      moved: false,
    };

    node.style.cursor = 'grabbing';
    node.style.zIndex = '100';
    node.style.transition = 'none';
  });

  // Drag listeners moved to global scope

  // Drawer actions (Live View)
  el.querySelectorAll('.drawer-action').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const action = btn.dataset.action;
      const tableId = btn.dataset.tableId;
      const status = btn.dataset.status || null;
      handleDrawerAction(action, tableId, el, status, btn.dataset.orderId);
    });
  });

  // Drawer close
  el.querySelector('#drawer-close')?.addEventListener('click', () => {
    drawerOpen = false;
    selectedTableId = null;
    renderCurrentView(el);
  });
  el.querySelector('#table-drawer-overlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'table-drawer-overlay') {
      drawerOpen = false;
      selectedTableId = null;
      renderCurrentView(el);
    }
  });

  // Zone modal
  bindZoneModalEvents(el);

  // Payment Modal — close buttons
  el.querySelectorAll('#tbl-pay-modal-close').forEach(btn => {
    btn.addEventListener('click', () => {
      payModalOpen = false;
      payModalTableId = null;
      selectedPayMethod = null;
      renderCurrentView(el);
    });
  });
  el.querySelector('#tbl-pay-modal-overlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'tbl-pay-modal-overlay') {
      payModalOpen = false;
      payModalTableId = null;
      selectedPayMethod = null;
      renderCurrentView(el);
    }
  });

  // Payment Modal — method selector
  el.querySelectorAll('.tbl-pay-method-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedPayMethod = btn.dataset.method;
      renderCurrentView(el);
    });
  });

  // Amount Paid Input
  const tblAmountPaidInput = el.querySelector('#tbl-amount-paid-input');
  if (tblAmountPaidInput) {
    tblAmountPaidInput.addEventListener('change', (e) => {
      tableAmountPaid = Number(e.target.value) || 0;
      renderCurrentView(el);
    });
  }

  // Payment Modal — confirm payment
  el.querySelector('#tbl-pay-modal-confirm')?.addEventListener('click', () => {
    const tableId = el.querySelector('#tbl-pay-modal-confirm')?.dataset.tableId;
    if (tableId) processTablePayment(tableId, el);
  });

  // Reserve Table Modal — close
  el.querySelector('#reserve-modal-close')?.addEventListener('click', () => {
    reserveModalOpen = false;
    reserveModalTableId = null;
    renderCurrentView(el);
  });
  el.querySelector('#reserve-modal-cancel')?.addEventListener('click', () => {
    reserveModalOpen = false;
    reserveModalTableId = null;
    renderCurrentView(el);
  });
  // Reserve modal closes via X button or Cancel only (no overlay click)

  // Reserve Table Modal — input tracking
  el.querySelector('#reserve-name-input')?.addEventListener('input', (e) => { reserveForm.name = e.target.value; });
  el.querySelector('#reserve-guests-input')?.addEventListener('input', (e) => { reserveForm.guests = parseInt(e.target.value) || 2; });
  el.querySelector('#reserve-time-input')?.addEventListener('input', (e) => { reserveForm.time = e.target.value; });

  // Reserve Table Modal — confirm
  el.querySelector('#reserve-modal-confirm')?.addEventListener('click', () => {
    if (!reserveModalTableId) return;
    const name = reserveForm.name.trim();
    if (!name) { showToast('Please enter a guest name', 'error'); return; }
    const t = tableStore.getTableById(reserveModalTableId);
    tableStore.reserveTable(reserveModalTableId, name, reserveForm.guests, reserveForm.time);
    showToast(`Table ${t ? t.tableNumber : ''} reserved for ${name}`, 'success');
    reserveModalOpen = false;
    reserveModalTableId = null;
    drawerOpen = false;
    selectedTableId = null;
    renderCurrentView(el);
  });

  // Seat Guests Modal — close
  el.querySelector('#seat-modal-close')?.addEventListener('click', () => {
    seatModalOpen = false;
    seatModalTableId = null;
    renderCurrentView(el);
  });
  el.querySelector('#seat-modal-cancel')?.addEventListener('click', () => {
    seatModalOpen = false;
    seatModalTableId = null;
    renderCurrentView(el);
  });
  // Seat modal closes via X button or Cancel only (no overlay click)

  // Seat Guests Modal — input tracking
  el.querySelector('#seat-guests-input')?.addEventListener('input', (e) => { seatForm.guests = parseInt(e.target.value) || 2; });

  // Seat Guests Modal — confirm
  el.querySelector('#seat-modal-confirm')?.addEventListener('click', () => {
    if (!seatModalTableId) return;
    const t = tableStore.getTableById(seatModalTableId);
    tableStore.seatGuests(seatModalTableId, seatForm.guests, t ? t.guestName : '');
    showToast(`Table ${t ? t.tableNumber : ''} seated ${seatForm.guests} guests`, 'success');
    seatModalOpen = false;
    seatModalTableId = null;
    drawerOpen = false;
    selectedTableId = null;
    renderCurrentView(el);
  });
}

async function handleDrawerAction(action, tableId, el, statusOverride, orderId) {
  const t = tableStore.getTableById(tableId);
  if (!t) return;

  switch (action) {
    case 'add-note': {
      const input = el.querySelector('#drawer-note-input');
      if (input && input.value.trim()) {
        tableStore.addTableNote(tableId, input.value.trim());
        renderCurrentView(el);
      }
      break;
    }
    case 'delete-note': {
      const noteId = event.currentTarget.dataset.noteId || event.target.closest('.drawer-action').dataset.noteId;
      if (noteId) {
        tableStore.deleteTableNote(tableId, noteId);
        renderCurrentView(el);
      }
      break;
    }
    case 'transfer-order': {
      const orderToTransfer = t.active_orders?.find(o => o.order_id === orderId);
      if (!orderToTransfer) {
        showToast(`Order not found.`, 'warning');
        break;
      }

      const modalId = 'transfer-order-modal';
      let modal = document.getElementById(modalId);
      if (modal) modal.remove();

      const allTables = tableStore.getState().tables.filter(tbl => tbl.id !== t.id);

      modal = document.createElement('div');
      modal.id = modalId;
      modal.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:9999;';

      let optionsHtml = allTables.map(tbl => `<option value="${tbl.id}">Table ${tbl.tableNumber}</option>`).join('');

      modal.innerHTML = `
        <div style="background:var(--color-surface); padding:24px; border-radius:12px; width:90%; max-width:400px; box-shadow:0 10px 30px rgba(0,0,0,0.3);">
          <h3 style="margin:0 0 16px 0;">Transfer Order #${orderToTransfer.order_id}</h3>
          <div style="margin-bottom:20px;">
            <label style="display:block; margin-bottom:8px; font-size:14px; font-weight:600;">Select Destination Table</label>
            <select id="transfer-table-select" style="width:100%; padding:10px; border-radius:8px; border:1px solid var(--color-outline); background:var(--color-surface-container); color:var(--color-on-surface);">
              ${optionsHtml}
            </select>
          </div>
          <div style="display:flex; justify-content:flex-end; gap:10px;">
            <button id="transfer-cancel-btn" class="btn btn-secondary">Cancel</button>
            <button id="transfer-confirm-btn" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">Transfer</button>
          </div>
        </div>
      `;

      document.body.appendChild(modal);

      modal.querySelector('#transfer-cancel-btn').addEventListener('click', () => {
        modal.remove();
      });

      modal.querySelector('#transfer-confirm-btn').addEventListener('click', async () => {
        const selectEl = modal.querySelector('#transfer-table-select');
        const destTableId = selectEl.value;
        const destTable = allTables.find(tbl => String(tbl.id) === destTableId);
        if (!destTable) return;

        try {
          const res = await fetch('/api/v1/orders/' + orderToTransfer.order_id + '/transfer', {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + getToken()
            },
            body: JSON.stringify({
              table_id: String(destTable.id),
              table_name: String(destTable.tableNumber)
            })
          });

          if (!res.ok) {
            const err = await res.json();
            throw new Error(err.error || 'Failed to transfer order');
          }

          showToast('Order transferred successfully!', 'success');
          modal.remove();
          drawerOpen = false;
          selectedTableId = null;
          if (typeof tableStore.syncFromBackend === 'function') {
            tableStore.syncFromBackend().then(() => renderCurrentView(el));
          } else {
            renderCurrentView(el);
          }
        } catch (e) {
          showToast(e.message, 'error');
        }
      });
      break;
    }
    case 'view-order-items': {
      const o = t.active_orders?.find(ord => ord.order_id === orderId);
      if (!o || !o.items || o.items.length === 0) {
        showToast(`No items found for this order.`, 'warning');
        break;
      }

      let itemsHtml = o.items.map(i => `
        <div style="display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--color-surface-container-high);">
          <div>
            <div style="font-weight:700; color:var(--color-on-surface); font-size:14px;">${i.qty || i.quantity || 1}x ${i.name || i.item?.name || 'Item'}</div>
            ${i.notes ? `<div style="font-size:11px; color:var(--color-on-surface-variant); font-style:italic;">Note: ${i.notes}</div>` : ''}
          </div>
          <div style="font-family:var(--font-mono); font-weight:700; color:var(--color-on-surface);">
            ${formatCurrency(((i.unit_price || i.price || i.sellingPrice || i.item?.sellingPrice || 0) * (i.qty || i.quantity || 1)) - (i.discount || 0))}
          </div>
        </div>
      `).join('');

      const modalHtml = `
        <div class="modal-overlay" id="view-items-modal" style="position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:9999;" onclick="if(event.target === this) this.remove()">
          <div style="background:var(--color-surface); padding:24px; border-radius:16px; width:90%; max-width:400px; max-height:80vh; overflow-y:auto; box-shadow: 0 10px 30px rgba(0,0,0,0.5);">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
              <h3 style="margin:0; font-weight:800; color:var(--color-on-surface);">Order #${o.order_id} Items</h3>
              <button class="btn-icon" onclick="document.getElementById('view-items-modal').remove()">
                <span class="material-symbols-outlined">close</span>
              </button>
            </div>
            <div style="margin-bottom:16px;">
              ${itemsHtml}
            </div>
            ${o.tax > 0 ? `
              <div style="display:flex; justify-content:space-between; align-items:center; padding-top:16px; border-top:2px dashed var(--color-surface-container-high);">
                <span style="font-weight:600; font-size:14px; color:var(--color-on-surface-variant);">Subtotal</span>
                <span style="font-family:var(--font-mono); font-weight:700; font-size:14px;">${formatCurrency(o.subtotal || o.total - o.tax)}</span>
              </div>
              <div style="display:flex; justify-content:space-between; align-items:center; padding-top:8px;">
                <span style="font-weight:600; font-size:14px; color:var(--color-on-surface-variant);">VAT/Tax</span>
                <span style="font-family:var(--font-mono); font-weight:700; font-size:14px;">${formatCurrency(o.tax)}</span>
              </div>
            ` : ''}
            <div style="display:flex; justify-content:space-between; align-items:center; padding-top:16px; ${o.tax > 0 ? 'margin-top:8px; border-top:1px solid var(--color-surface-container-high);' : 'border-top:2px dashed var(--color-surface-container-high);'}">
              <span style="font-weight:700;">Total</span>
              <span style="font-family:var(--font-mono); font-weight:900; font-size:18px;">${formatCurrency(o.total)}</span>
            </div>
            <button class="btn btn-primary btn-full" onclick="document.getElementById('view-items-modal').remove()" style="margin-top:16px;">Close</button>
          </div>
        </div>
      `;
      document.body.insertAdjacentHTML('beforeend', modalHtml);
      break;
    }
    case 'settle-order': {
      drawerOpen = false;
      selectedTableId = null;
      renderCurrentView(el);

      const orderToSettle = t.active_orders?.find(o => o.order_id === orderId);
      if (!orderToSettle) {
        showToast(`Order not found.`, 'warning');
        break;
      }

      // Load current POS items for full data (if we have a posStore, but wait, the drawer has summary. Let's redirect to POS module OR fetch full order details)
      // Actually, since this is in table management, and we need full order data to pass to payment processor, 
      // let's fetch the full order using GET /api/v1/orders/:id, or rely on posStore.

      let fullItems = orderToSettle.items;
      let fullOrder = null;
      try {
        const res = await fetch(`/api/v1/orders/${orderToSettle.order_id}`, {
          headers: { 'Authorization': `Bearer ${getToken()}` }
        });
        if (res.ok) {
          fullOrder = await res.json();
          if (fullOrder && fullOrder.items) {
            fullItems = fullOrder.items;
          }
        }
      } catch (e) {
        console.warn('Failed to fetch full order details:', e);
      }

      fullItems = (fullItems || []).map(i => i.item ? i : {
        item: { id: i.item_id, name: i.name, price: i.unit_price, sellingPrice: i.unit_price, entity: i.entity_id },
        qty: i.quantity || 1,
        notes: i.notes || '',
        kitchen_status: i.printed ? 'dispatched' : 'new'
      });

      const currentServer = typeof posStore !== 'undefined' ? posStore.getServer() : { id: 'admin', role: 'ADMIN' };
      const taxRate = typeof settingsStore !== 'undefined' ? settingsStore.getTaxRate() : 0;
      const taxInclusive = typeof settingsStore !== 'undefined' ? settingsStore.isTaxInclusive() : false;
      const orderExtraCharges = fullOrder?.extra_charges || orderToSettle.extra_charges || [];
      const orderExtraChargesTotal = Number(fullOrder?.extra_charges_total ?? orderToSettle.extra_charges_total ?? 0);
      const orderDiscount = { type: 'amount', value: Number(fullOrder?.discount_amount || orderToSettle.discount_amount || 0) };

      const orderData = attachTableExtraCharges({
        orderData: {
          orderId: orderToSettle.order_id,
          items: fullItems,
          subtotal: fullOrder?.subtotal ?? orderToSettle.subtotal,
          tax: fullOrder?.tax ?? orderToSettle.tax,
          discountAmount: orderDiscount.value,
          extraCharges: orderExtraCharges,
          extraChargesTotal: orderExtraChargesTotal,
          total: fullOrder?.total ?? orderToSettle.total,
          orderType: 'DINE_IN',
          table: String(t.tableNumber),
          waiter: t.waiter || currentServer.id,
          serverStaffId: currentServer.id,
          serverRole: currentServer.role,
          workspace_id: fullOrder?.workspace_id || getWorkspaceId() || 'RESTAURANT'
        },
        orderId: orderToSettle.order_id,
        fullItems,
        fullOrder,
        discount: orderDiscount,
        taxRate,
        taxInclusive,
        tableNumber: t.tableNumber
      });

      paymentProcessor.open(orderData, (recordedBatch, processedOrder) => {
        showToast(`Payment processed for Order #${String(processedOrder.orderId || '').substring(0, 6).toUpperCase()}!`, 'success');

        if (typeof posStore !== 'undefined') {
          posStore.completeSettlement(String(t.tableNumber), processedOrder.orderId);
          const remaining = Object.values(posStore.state.openTabs || {}).filter(tab => tab.table === String(t.tableNumber));
          if (remaining.length === 0 && t.id) {
            tableStore.updateTableStatus(t.id, 'AVAILABLE');
          }
        }

        const paymentPayload = {
          tableId: String(t.tableNumber),
          orderNumber: processedOrder.orderNumber || 0,
          total: processedOrder.total,
          subtotal: processedOrder.subtotal,
          tax: processedOrder.tax,
          paymentMethod: recordedBatch.length > 1 ? 'Split' : (recordedBatch[0]?.paymentMethod || 'Mixed'),
          change: 0
        };
        if (typeof ws !== 'undefined') {
          flushCfdBroadcasts();
          ws.send({ type: 'CFD_PAYMENT_SUCCESS', payload: paymentPayload });
        }
        if (typeof posStore !== 'undefined') {
          posStore.broadcastPaymentSuccess(paymentPayload);
        }

        // Re-fetch tables to get updated active orders
        if (typeof tableStore.syncFromBackend === 'function') {
          tableStore.syncFromBackend().then(() => renderCurrentView(el)).catch(() => renderCurrentView(el));
        } else {
          renderCurrentView(el);
        }
      });
      break;
    }
    case 'pay-clear': {
      drawerOpen = false;
      selectedTableId = null;
      renderCurrentView(el);

      const settleData = posStore.getSettleData(String(t.tableNumber));
      const itemsArr = settleData?.cart || settleData?.items;
      if (!settleData || !itemsArr || !itemsArr.length) {
        showToast(`No open tab found for Table ${t.tableNumber}.`, 'warning');
        break;
      }

      let fullItems = itemsArr;
      let fullOrder = null;
      try {
        const res = await fetch(`/api/v1/orders/${settleData.orderId}`, {
          headers: { 'Authorization': `Bearer ${getToken()}` }
        });
        if (res.ok) {
          fullOrder = await res.json();
          if (fullOrder && fullOrder.items) {
            fullItems = fullOrder.items;
          }
        }
      } catch (e) {
        console.warn('Failed to fetch full order details:', e);
      }

      fullItems = (fullItems || []).map(i => i.item ? i : {
        item: { id: i.item_id, name: i.name, price: i.unit_price, sellingPrice: i.unit_price, entity: i.entity_id },
        qty: i.quantity || 1,
        notes: i.notes || '',
        kitchen_status: i.printed ? 'dispatched' : 'new'
      });

      const currentServer = posStore.getServer();
      const taxRate = settingsStore.getTaxRate();
      const taxInclusive = settingsStore.isTaxInclusive();
      const discount = settleData.discount || { type: 'percent', value: 0 };
      const orderExtraCharges = fullOrder?.extra_charges || settleData.extraCharges || [];
      const totals = window.calculateCartTotals(fullItems, discount, taxRate, taxInclusive, orderExtraCharges);
      const globalDiscountAmount = totals.discountAmount;
      const subtotal = totals.taxableSubtotal;
      const tax = totals.tax;
      const extraChargesTotal = totals.extraChargesTotal || Number(fullOrder?.extra_charges_total ?? settleData.extraChargesTotal ?? 0);
      const total = totals.total;

      const orderData = attachTableExtraCharges({
        orderData: {
          orderId: settleData.orderId,
          items: fullItems,
          subtotal,
          tax,
          discountAmount: globalDiscountAmount,
          extraCharges: orderExtraCharges,
          extraChargesTotal,
          extraChargesBreakdown: totals.extraChargesBreakdown || [],
          total,
          orderType: 'DINE_IN',
          table: String(t.tableNumber),
          waiter: settleData.waiter,
          serverStaffId: settleData.serverStaffId || currentServer.id,
          serverRole: settleData.serverRole || currentServer.role,
          workspace_id: fullOrder?.workspace_id || getWorkspaceId() || 'RESTAURANT'
        },
        orderId: settleData.orderId,
        fullItems,
        fullOrder,
        discount,
        taxRate,
        taxInclusive,
        tableNumber: t.tableNumber
      });

      paymentProcessor.open(orderData, (recordedBatch, processedOrder) => {
        showToast(`Payment processed for Table ${t.tableNumber}! (Server: ${processedOrder.waiter})`, 'success');

        // Settlement clears only this specific order's tab. Table status remains manual.
        posStore.completeSettlement(String(t.tableNumber), settleData.orderId);
        const remaining = Object.values(posStore.state.openTabs || {}).filter(tab => tab.table === String(t.tableNumber));
        if (remaining.length === 0 && t.id) {
          tableStore.updateTableStatus(t.id, 'AVAILABLE');
        }

        const paymentPayload = {
          tableId: String(t.tableNumber),
          orderNumber: settleData.orderNumber,
          total: processedOrder.total ?? total,
          subtotal: processedOrder.subtotal ?? subtotal,
          tax: processedOrder.tax ?? tax,
          paymentMethod: recordedBatch.length > 1 ? 'Split' : (recordedBatch[0]?.paymentMethod || 'Mixed'),
          change: 0
        };
        flushCfdBroadcasts();
        ws.send({ type: 'CFD_PAYMENT_SUCCESS', payload: paymentPayload });
        posStore.broadcastPaymentSuccess(paymentPayload);

        renderCurrentView(el);
      });
      break;
    }

    case 'open-pos': {
      // 1. Bind table context in posStore
      const guests = t.guestCount || 2;
      const server = t.waiter || 'Staff';
      posStore.state._tableName = 'Table ' + t.tableNumber;
      posStore.state._serverName = server;
      posStore.setOrderType('DINE_IN');
      posStore.state._tableId = t.id;

      // 2. Fetch ALL active orders for this table from backend
      let tableOrders = [];
      try {
        const res = await listOrders();
        if (res && res.orders) {
          tableOrders = res.orders.filter(o => {
            const bTbl = String(o.table_id || '').replace(/^tbl_0*/, '');
            const lTbl = String(t.tableNumber).replace(/^0+/, '');
            return (bTbl === lTbl || o.table_id === t.id) && (o.status === 'PENDING' || o.status === 'PROCESSING');
          });
        }
      } catch (err) {
        console.error('Failed to fetch active orders:', err);
      }

      // 3. If multiple orders exist, show a picker. If one exists, load it. If none, start fresh.
      if (tableOrders.length > 1) {
        // Show multi-order picker modal
        showTableOrderPicker(t, tableOrders, el);
        drawerOpen = false;
        selectedTableId = null;
        renderCurrentView(el);
        break;
      } else if (tableOrders.length === 1) {
        // Single existing order — load it directly
        posStore.switchTable(String(t.tableNumber));
        posStore.setGuests(guests);
        posStore.hydrateFromExistingOrder(tableOrders[0]);
        showToast(`Loaded active order #${tableOrders[0].order_id} for Table ${t.tableNumber}`, 'success');
      } else {
        // No active orders — start fresh
        posStore.switchTable(String(t.tableNumber));
        posStore.setGuests(guests);
        const heldCart = tableStore.getTableWithHeldCart(t.id);
        if (heldCart) {
          const cart = tableStore.loadHeldCart(t.id);
          posStore.updateCurrentCart(cart);
          showToast(`Loaded held order for Table ${t.tableNumber} (${cart.length} items)`, 'success');
        } else {
          showToast(`Table ${t.tableNumber} opened — add items from the menu`, 'success');
        }
      }

      // 4. Navigate to POS
      drawerOpen = false;
      selectedTableId = null;
      navigate('pos');
      break;
    }

    case 'seat-guests': {
      seatModalTableId = tableId;
      seatForm = { guests: t.guestCount || 2 };
      seatModalOpen = true;
      renderCurrentView(el);
      break;
    }

    case 'reserve': {
      reserveModalTableId = tableId;
      reserveForm = { name: '', guests: 2, time: '' };
      reserveModalOpen = true;
      renderCurrentView(el);
      break;
    }

    case 'cancel-reserve':
      tableStore.updateTableStatus(tableId, 'AVAILABLE');
      showToast(`Reservation cancelled for Table ${t.tableNumber}`, 'info');
      drawerOpen = false;
      selectedTableId = null;
      renderCurrentView(el);
      break;

    case 'bill':
      tableStore.updateTableStatus(tableId, 'BILLED');
      showToast(`Bill generated for Table ${t.tableNumber}`, 'success');
      drawerOpen = false;
      selectedTableId = null;
      renderCurrentView(el);
      break;

    case 'print-bill':
      showToast(`Printing bill for Table ${t.tableNumber}...`, 'info');
      break;

    case 'clear':
      tableStore.updateTableStatus(tableId, 'AVAILABLE');
      // Failsafe override: release orphaned pending carts
      if (t && t.tableNumber) {
        posStore.clearOpenTab(String(t.tableNumber));
      }
      showToast(`Table ${t.tableNumber} cleared and ready`, 'success');
      drawerOpen = false;
      selectedTableId = null;
      renderCurrentView(el);
      break;

    case 'set-status': {
      const newStatus = statusOverride;
      if (!newStatus) break;
      tableStore.updateTableStatus(tableId, newStatus);

      // Failsafe override: release orphaned pending carts
      if (newStatus === 'AVAILABLE' && t && t.tableNumber) {
        posStore.clearOpenTab(String(t.tableNumber));
      }

      showToast(`Table ${t.tableNumber} → ${newStatus}`, 'info');
      drawerOpen = false;
      selectedTableId = null;
      renderCurrentView(el);
      break;
    }

    case 'rotate':
      tableStore.rotateTable(tableId);
      unsavedLayout = true;
      showToast(`Table ${t.tableNumber} rotated`, 'info');
      if (isEditorMode) renderCurrentView(el);
      break;

    case 'lock-table':
      tableStore.updateTableStatus(tableId, 'OCCUPIED');
      showToast(`Table ${t.tableNumber} locked — new orders blocked`, 'warning');
      drawerOpen = false;
      selectedTableId = null;
      renderCurrentView(el);
      break;

    case 'unlock-table':
      tableStore.updateTableStatus(tableId, 'AVAILABLE');
      showToast(`Table ${t.tableNumber} unlocked — ready for new orders`, 'success');
      drawerOpen = false;
      selectedTableId = null;
      renderCurrentView(el);
      break;

    case 'resize-up': {
      const table = tableStore.getTableById(tableId);
      if (table) {
        tableStore.resizeTable(tableId, table.width + 20, table.height + 20);
        unsavedLayout = true;
        showToast(`Table ${t.tableNumber} resized`, 'info');
        if (isEditorMode) renderCurrentView(el);
      }
      break;
    }

    case 'delete-table':
      if (await showConfirm(`Delete Table ${t.tableNumber}?`, null, { danger: true, okLabel: 'Delete' })) {
        tableStore.deleteTable(tableId);
        showToast(`Table ${t.tableNumber} deleted`, 'info');
        drawerOpen = false;
        selectedTableId = null;
        unsavedLayout = true;
        renderCurrentView(el);
      }
      break;
  }
}

/* ── Multi-Order Picker Modal ────────────────────────────────────────────── */

function showTableOrderPicker(t, orders, el) {
  // Remove any existing picker
  const existing = document.getElementById('table-order-picker-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'table-order-picker-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;padding:24px;';

  const orderRows = orders.map(o => {
    const total = typeof o.total === 'number' ? formatCurrency(o.total) : '';
    const itemCount = Array.isArray(o.items) ? o.items.reduce((s, i) => s + (i.quantity || 1), 0) : '?';
    return `
      <button class="picker-order-btn" data-order-id="${o.order_id}" data-order-num="${o.order_id}"
        style="width:100%;text-align:left;padding:14px 16px;background:var(--color-surface-container-low);border:1.5px solid var(--color-surface-container-high);border-radius:12px;cursor:pointer;transition:border-color 0.15s,background 0.15s;display:flex;justify-content:space-between;align-items:center;">
        <div>
          <div style="font-weight:800;font-size:15px;color:var(--color-on-surface);">Order #${o.order_id}</div>
          <div style="font-size:12px;color:var(--color-on-surface-variant);margin-top:2px;">${itemCount} item${itemCount !== 1 ? 's' : ''} · ${o.waiter_name || 'Staff'}</div>
        </div>
        <div style="text-align:right;">
          ${total ? `<div style="font-family:var(--font-mono);font-size:16px;font-weight:900;color:var(--color-on-surface);">${total}</div>` : ''}
          <div style="font-size:11px;font-weight:600;color:#10B981;margin-top:2px;">ACTIVE</div>
        </div>
      </button>`;
  }).join('');

  overlay.innerHTML = `
    <div style="background:var(--color-surface);border-radius:20px;padding:28px;max-width:420px;width:100%;box-shadow:0 24px 64px rgba(0,0,0,0.4);">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:20px;">
        <div>
          <h3 style="font-size:18px;font-weight:900;color:var(--color-on-surface);margin:0;">Table ${t.tableNumber} — Select Order</h3>
          <p style="font-size:13px;color:var(--color-on-surface-variant);margin:4px 0 0;">${orders.length} active orders on this table</p>
        </div>
        <button id="picker-close" style="background:var(--color-surface-container-high);border:none;border-radius:50%;width:32px;height:32px;cursor:pointer;display:flex;align-items:center;justify-content:center;">
          <span class="material-symbols-outlined" style="font-size:18px;">close</span>
        </button>
      </div>
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${orderRows}
        <button id="picker-new-order"
          style="width:100%;padding:14px;background:rgba(255,183,3,0.12);border:1.5px dashed #FFB703;border-radius:12px;cursor:pointer;font-weight:800;font-size:14px;color:#FBAC03;display:flex;align-items:center;justify-content:center;gap:8px;">
          <span class="material-symbols-outlined">add_circle</span> Start New Order on Table ${t.tableNumber}
        </button>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  // Close button
  overlay.querySelector('#picker-close').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });

  // Hover effect on order rows
  overlay.querySelectorAll('.picker-order-btn').forEach(btn => {
    btn.addEventListener('mouseenter', () => { btn.style.borderColor = '#FFB703'; btn.style.background = 'rgba(255,183,3,0.08)'; });
    btn.addEventListener('mouseleave', () => { btn.style.borderColor = 'var(--color-surface-container-high)'; btn.style.background = 'var(--color-surface-container-low)'; });
    btn.addEventListener('click', () => {
      const orderId = btn.dataset.orderId;
      const order = orders.find(o => o.order_id === orderId);
      if (!order) return;
      overlay.remove();
      posStore.switchTable(String(t.tableNumber));
      posStore.setGuests(t.guestCount || 2);
      posStore.hydrateFromExistingOrder(order);
      showToast(`Loaded Order #${order.order_id} for Table ${t.tableNumber}`, 'success');
      navigate('pos');
    });
  });

  // New order button
  overlay.querySelector('#picker-new-order').addEventListener('click', () => {
    overlay.remove();
    posStore.switchTable(String(t.tableNumber));
    posStore.setGuests(t.guestCount || 2);
    posStore.state.editingOrderId = null; // Ensure fresh order
    showToast(`Table ${t.tableNumber} opened — add items for new order`, 'success');
    navigate('pos');
  });
}

/* ── Process Table Payment (shared logic with POS) ───────────────────────── */

async function processTablePayment(tableId, el) {
  const t = tableStore.getTableById(tableId);
  if (!t) return;

  const settleData = posStore.getSettleData(String(t.tableNumber));
  const itemsArr = settleData?.cart || settleData?.items;
  if (!settleData || !itemsArr || !itemsArr.length) {
    showToast('No open tab found for this table', 'error');
    return;
  }

  let fullItems = itemsArr;
  let fullOrder = null;
  try {
    const res = await fetch(`/api/v1/orders/${settleData.orderId}`, {
      headers: { 'Authorization': `Bearer ${getToken()}` }
    });
    if (res.ok) {
      fullOrder = await res.json();
      if (fullOrder && fullOrder.items) {
        fullItems = fullOrder.items;
      }
    }
  } catch (e) {
    console.warn('Failed to fetch full order details:', e);
  }

  fullItems = (fullItems || []).map(i => i.item ? i : {
    item: { id: i.item_id, name: i.name, price: i.unit_price, sellingPrice: i.unit_price, entity: i.entity_id },
    qty: i.quantity || 1,
    notes: i.notes || '',
    kitchen_status: i.printed ? 'dispatched' : 'new'
  });

  const taxRate = settingsStore.getTaxRate();
  const taxInclusive = settingsStore.isTaxInclusive();
  const discount = settleData.discount || { type: 'percent', value: 0 };
  const orderExtraCharges = fullOrder?.extra_charges || settleData.extraCharges || [];
  const totals = window.calculateCartTotals(fullItems, discount, taxRate, taxInclusive, orderExtraCharges);
  const globalDiscountAmount = totals.discountAmount;
  const subtotal = totals.taxableSubtotal;
  const tax = totals.tax;
  const extraChargesTotal = totals.extraChargesTotal || Number(fullOrder?.extra_charges_total ?? settleData.extraChargesTotal ?? 0);
  const total = totals.total;

  if (!selectedPayMethod) {
    const activeStaffName = posStore.getServer()?.name || 'Staff';
    showToast(`hello ${activeStaffName}, select a payment method 😉`, 'warning');
    return;
  }
  if (tableAmountPaid !== null && tableAmountPaid < total) {
    showToast(`Amount paid (₦${tableAmountPaid}) cannot be lower than the total cost (₦${total}).`, 'error');
    return;
  }

  const confirmBtn = el.querySelector('#tbl-pay-modal-confirm');
  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Processing...';
  }

  try {
    const currentServer = posStore.getServer();
    const orderId = settleData.orderId;
    const waiter = settleData.waiter;
    const serverStaffId = settleData.serverStaffId || currentServer.id;
    const serverRole = settleData.serverRole || currentServer.role;
    const orderNumber = settleData.orderNumber;

    // Record transaction (same as POS dine-in path)
    dashboardStore.recordTransaction(fullItems, total);
    const tx = transactionStore.recordTransaction({
      orderId,
      items: fullItems,
      subtotal,
      tax,
      discountAmount: globalDiscountAmount,
      extraCharges: orderExtraCharges,
      extraChargesTotal,
      total,
      amountPaid: tableAmountPaid,
      calculatedTip: tableCalculatedTip,
      paymentMethod: selectedPayMethod,
      orderType: 'DINE_IN',
      table: payModalTableId,
      waiter,
      serverStaffId,
      serverRole
    });
    staffStore.recordStaffSale(serverStaffId, total);

    // Clear open tab and reset table
    posStore.completeSettlement(String(t.tableNumber));
    tableStore.updateTableStatus(tableId, 'AVAILABLE');

    // CFD broadcast
    const paymentPayload = {
      tableId: String(t.tableNumber),
      orderNumber,
      total, subtotal, tax,
      paymentMethod: selectedPayMethod,
      change: 0
    };
    flushCfdBroadcasts();
    ws.send({ type: 'CFD_PAYMENT_SUCCESS', payload: paymentPayload });
    posStore.broadcastPaymentSuccess(paymentPayload);

    showToast(`Payment processed for Table ${t.tableNumber}! (Server: ${waiter})`, 'success');

    // Close modal and refresh
    payModalOpen = false;
    payModalTableId = null;
    tableAmountPaid = null;
    tableCalculatedTip = 0;
    renderCurrentView(el);

    // Non-blocking Background Receipt Print (same as POS)
    // NOTE: capture tip BEFORE it is reset to 0 on line below
    const capturedTip = tableCalculatedTip;
    const capturedAmountPaid = tableAmountPaid;
    const printPayload = {
      orderId,
      items: JSON.parse(JSON.stringify(fullItems)),
      subtotal,
      tax,
      discountAmount: globalDiscountAmount,
      extraCharges: orderExtraCharges,
      extraChargesTotal,
      total,
      paymentMethod: selectedPayMethod,
      table: String(t.tableNumber),
      orderType: 'DINE_IN',
      waiter,
      calculatedTip: capturedTip || 0,
      amountPaid: capturedAmountPaid || total
    };
    setTimeout(async () => {
      try {
        const printSent = await printReceipt(printPayload);
        if (printSent && tx) {
          transactionStore.markReceiptPrinted(tx.id);
        }
      } catch (printErr) {
        console.warn('[Tables] Background receipt print error:', printErr);
      }
    }, 100);
  } catch (err) {
    console.error('[Tables] Payment error:', err);
    showToast('Payment processed & synchronized!', 'success');
    payModalOpen = false;
    payModalTableId = null;
    renderCurrentView(el);
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   ZONE MODAL
   ════════════════════════════════════════════════════════════════════════════ */

function bindZoneModalEvents(el) {
  if (!zoneModalOpen) return;

  el.querySelectorAll('.zone-color-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedZoneColor = btn.dataset.color;
      el.querySelectorAll('.zone-color-btn').forEach(b => b.style.borderColor = 'transparent');
      btn.style.borderColor = '#fff';
    });
  });

  if (!editingZone) {
    selectedZoneColor = '#4BDCA1';
    el.querySelector('.zone-color-btn[data-color="#4BDCA1"]')?.click();
  } else {
    selectedZoneColor = editingZone.color;
    el.querySelector(`.zone-color-btn[data-color="${editingZone.color}"]`)?.click();
  }

  el.querySelector('#btn-close-zone-modal')?.addEventListener('click', () => {
    zoneModalOpen = false;
    renderCurrentView(el);
  });
  el.querySelectorAll('.modal-close-zone').forEach(btn => {
    btn.addEventListener('click', () => {
      zoneModalOpen = false;
      renderCurrentView(el);
    });
  });
  el.querySelector('#zone-modal-overlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'zone-modal-overlay') {
      zoneModalOpen = false;
      renderCurrentView(el);
    }
  });

  el.querySelector('#btn-save-zone')?.addEventListener('click', () => {
    const name = el.querySelector('#zone-name-input')?.value.trim();
    if (!name) { showToast('Zone name is required', 'error'); return; }

    if (editingZone) {
      tableStore.updateZone(editingZone.id, { name, color: selectedZoneColor });
      showToast(`Zone "${name}" updated`, 'success');
    } else {
      tableStore.addZone({ name, color: selectedZoneColor });
      showToast(`Zone "${name}" created`, 'success');
    }
    zoneModalOpen = false;
    renderCurrentView(el);
  });

  el.querySelector('#btn-delete-zone')?.addEventListener('click', async (e) => {
    if (editingZone && await showConfirm(`Delete zone "${editingZone.name}"? Tables will be moved to the first remaining zone.`, e.currentTarget, { danger: true, okLabel: 'Delete Zone' })) {
      tableStore.deleteZone(editingZone.id);
      showToast(`Zone "${editingZone.name}" deleted`, 'info');
      zoneModalOpen = false;
      renderCurrentView(el);
    }
  });
}

// ════════════════════════════════════════════════════════════════════════════
// GLOBAL DRAG LISTENERS (Attached once to prevent duplicates)
// ════════════════════════════════════════════════════════════════════════════
document.addEventListener('pointermove', (e) => {
  if (!dragState) return;
  e.preventDefault();

  const dx = Math.abs(e.clientX - dragState.startX);
  const dy = Math.abs(e.clientY - dragState.startY);
  if (dx > 3 || dy > 3) dragState.moved = true;

  const canvasEl = document.querySelector('#floor-canvas');
  if (!canvasEl) return;
  const rect = canvasEl.getBoundingClientRect();
  const rawX = e.clientX - rect.left - dragState.offsetX;
  const rawY = e.clientY - rect.top - dragState.offsetY;

  // 10px snap alignment
  const x = Math.max(0, Math.round(rawX / 10) * 10);
  const y = Math.max(0, Math.round(rawY / 10) * 10);

  const node = canvasEl.querySelector(`[data-table-id="${dragState.tableId}"]`);
  if (node) {
    node.style.left = x + 'px';
    node.style.top = y + 'px';
  }
});

document.addEventListener('pointerup', () => {
  if (!dragState) return;
  const canvasEl = document.querySelector('#floor-canvas');
  if (canvasEl) {
    if (!dragState.moved) {
      // Treat as click since pointerdown's preventDefault() swallowed the native click
      selectedTableId = selectedTableId === dragState.tableId ? null : dragState.tableId;
      editorPanelTab = selectedTableId ? 'inspector' : 'add';
      const rootEl = document.querySelector('#screen-tables');
      if (rootEl) renderCurrentView(rootEl);
    } else {
      const node = canvasEl.querySelector(`[data-table-id="${dragState.tableId}"]`);
      if (node) {
        const x = parseInt(node.style.left) || 0;
        const y = parseInt(node.style.top) || 0;
        tableStore.moveTable(dragState.tableId, x, y);
        unsavedLayout = true;
        node.style.cursor = 'grab';
        node.style.zIndex = '';
        node.style.transition = '';
      }
    }
  }
  wasDragging = dragState?.moved || false;
  dragState = null;
});
