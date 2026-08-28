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
import { posStore } from '../posStore.js';
import { navigate } from '../router.js';
import { showToast } from '../main.js';
import { formatCurrency } from '../formatCurrency.js';

let unsubscribe = null;
let isEditorMode = false;
let selectedTableId = null;
let drawerOpen = false;
let dragState = null;
let zoneModalOpen = false;
let editingZone = null;
let editorPanelOpen = false;
let editorPanelTab = 'add'; // 'add' | 'inspector'
let addTableForm = { tableNumber: '', zoneId: 'zone_main', shape: 'ROUND', seats: 4 };
let selectedZoneColor = '#4BDCA1';
let unsavedLayout = false;

export function mountTables(el) {
  if (unsubscribe) unsubscribe();
  unsubscribe = tableStore.subscribe(() => renderCurrentView(el));
  renderCurrentView(el);
}

function renderCurrentView(el) {
  el.innerHTML = renderShell();
  bindShellEvents(el);
}

/* ════════════════════════════════════════════════════════════════════════════
   SHELL
   ════════════════════════════════════════════════════════════════════════════ */

function renderShell() {
  const activeZone = tableStore.getState().activeZone;
  const stats = tableStore.getStats(activeZone);
  const zones = tableStore.getZones();

  return `
  <div class="staff-scroll" style="width:100%; padding:20px 28px; display:flex; flex-direction:column; gap:20px; overflow-y:auto; min-height:0;">

    <!-- Header -->
    <header style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px;">
      <div>
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined text-primary" style="font-size:32px;">table_restaurant</span>
          <h1 class="text-headline-xl text-on-surface">Table & Floor Plan</h1>
        </div>
        <p class="text-body-sm text-on-surface-variant mt-1">Manage table statuses, zones, and floor layout.</p>
      </div>
      <div style="display:flex; align-items:center; gap:12px;">
        <!-- Status chips — dynamically filtered by zone -->
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <span class="chip" style="background:rgba(75,220,161,0.15); color:var(--color-tertiary-container); font-size:11px;">
            <span style="width:7px; height:7px; border-radius:50%; background:#4BDCA1;"></span> ${stats.available} Available
          </span>
          <span class="chip" style="background:rgba(255,184,0,0.15); color:var(--color-primary-container); font-size:11px;">
            <span style="width:7px; height:7px; border-radius:50%; background:#FFB703;"></span> ${stats.occupied} Occupied
          </span>
          <span class="chip" style="background:rgba(183,196,255,0.15); color:#B7C4FF; font-size:11px;">
            <span style="width:7px; height:7px; border-radius:50%; background:#B7C4FF;"></span> ${stats.reserved} Reserved
          </span>
          <span class="chip" style="background:rgba(255,107,53,0.15); color:#FF6B35; font-size:11px;">
            <span style="width:7px; height:7px; border-radius:50%; background:#FF6B35;"></span> ${stats.billed} Billed
          </span>
        </div>
        <!-- Mode toggle + Save -->
        ${isEditorMode ? `
          <button id="btn-save-layout" class="btn btn-primary" style="font-size:12px; gap:6px; background:${unsavedLayout ? '#FFB703' : 'var(--color-surface-container-high)'}; color:${unsavedLayout ? '#412d00' : 'var(--color-on-surface-variant)'}; font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:16px;">save</span> Save Layout
          </button>
        ` : ''}
        <button id="btn-toggle-mode" class="btn ${isEditorMode ? 'btn-primary' : 'btn-secondary'}" style="font-size:12px; gap:6px;">
          <span class="material-symbols-outlined" style="font-size:16px;">${isEditorMode ? 'visibility' : 'edit'}</span>
          ${isEditorMode ? 'Live View' : 'Edit Layout'}
        </button>
      </div>
    </header>

    <!-- Zone Tabs -->
    <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
      <button class="tx-filter-btn ${activeZone === null ? 'tx-filter-btn--active' : ''}" data-zone-filter="all">All Zones</button>
      ${zones.map(z => `
        <button class="tx-filter-btn ${activeZone === z.id ? 'tx-filter-btn--active' : ''}" data-zone-filter="${z.id}" style="gap:5px;">
          <span style="width:8px; height:8px; border-radius:50%; background:${z.color};"></span> ${z.name}
        </button>
      `).join('')}
      ${isEditorMode ? `
        <button id="btn-add-zone" class="btn btn-ghost btn-sm" style="font-size:11px; gap:4px;">
          <span class="material-symbols-outlined" style="font-size:14px;">add</span> Add Zone
        </button>
      ` : ''}
    </div>

    <!-- Main Content Area: Canvas + Editor Side Panel -->
    <div style="display:flex; gap:16px; flex:1; min-height:450px;">

      <!-- Floor Plan Canvas -->
      <div id="floor-canvas-wrapper" style="position:relative; flex:1; min-height:450px; background:#111; border-radius:16px; border:1px solid var(--color-surface-container-high); overflow:hidden; ${isEditorMode ? 'background-image:radial-gradient(circle,rgba(81,69,50,0.15) 1px,transparent 1px); background-size:20px 20px;' : ''}">
        <div id="floor-canvas" style="position:relative; width:100%; height:100%; min-height:450px;">
          ${renderTablesOnCanvas()}
        </div>
      </div>

      ${isEditorMode ? renderEditorSidePanel() : ''}
    </div>
  </div>

  <!-- Table Context Drawer (Live View) -->
  <div id="table-drawer-overlay" style="display:${drawerOpen && !isEditorMode ? 'flex' : 'none'}; position:fixed; inset:0; background:rgba(0,0,0,0.6); backdrop-filter:blur(4px); z-index:100; justify-content:flex-end;">
    <div id="table-drawer" style="width:360px; max-width:90vw; background:var(--color-surface-container); border-left:1px solid var(--color-surface-container-high); height:100%; overflow-y:auto; padding:24px; animation:slideInRight 0.25s ease-out;">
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
            ${['#4BDCA1','#FFB703','#B7C4FF','#FF6B35','#FF3B30','#9e8f78','#E879F9','#38BDF8'].map(c => `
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
  </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   EDITOR SIDE PANEL
   ════════════════════════════════════════════════════════════════════════════ */

function renderEditorSidePanel() {
  const zones = tableStore.getZones();
  const selectedTable = selectedTableId ? tableStore.getTableById(selectedTableId) : null;

  // Auto-switch to inspector if a table is selected
  if (selectedTable && editorPanelTab === 'add') {
    editorPanelTab = 'inspector';
  }

  return `
  <div id="editor-panel" style="width:300px; min-width:300px; background:var(--color-surface-container); border:1px solid var(--color-surface-container-high); border-radius:16px; padding:20px; display:flex; flex-direction:column; gap:16px; overflow-y:auto; max-height:600px;">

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
          ${['ROUND','SQUARE','RECTANGLE'].map(s => `
            <button class="btn btn-ghost btn-sm add-shape-btn ${addTableForm.shape === s ? 'btn-primary' : ''}" data-shape="${s}" style="flex:1; font-size:11px;">
              <span class="material-symbols-outlined" style="font-size:14px;">${s === 'ROUND' ? 'radio_button_unchecked' : s === 'SQUARE' ? 'square' : 'crop_landscape'}</span> ${s}
            </button>
          `).join('')}
        </div>
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Seats</label>
        <input type="number" id="add-tbl-seats" class="input" value="${addTableForm.seats}" min="1" max="20" style="font-size:13px;">
      </div>

      <button id="btn-add-table-confirm" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700; margin-top:4px;">
        <span class="material-symbols-outlined" style="font-size:16px;">add</span> Add to Canvas
      </button>
    </div>`;
}

function renderInspectorPanel(table, zones) {
  if (!table) {
    return `
      <div style="text-align:center; padding:32px 16px; color:var(--color-on-surface-variant);">
        <span class="material-symbols-outlined" style="font-size:40px; opacity:0.3; display:block; margin-bottom:8px;">touch_app</span>
        <p style="font-size:13px;">Select a table on the canvas to inspect and edit its properties.</p>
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
        <label class="text-label-md text-on-surface-variant block mb-1">Seats</label>
        <input type="number" id="inspect-tbl-seats" class="input" value="${table.seats}" min="1" max="20" style="font-size:13px;">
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
          ${['ROUND','SQUARE','RECTANGLE'].map(s => `
            <button class="btn btn-ghost btn-sm inspect-shape-btn ${table.shape === s ? 'btn-primary' : ''}" data-shape="${s}" style="flex:1; font-size:11px;">
              <span class="material-symbols-outlined" style="font-size:14px;">${s === 'ROUND' ? 'radio_button_unchecked' : s === 'SQUARE' ? 'square' : 'crop_landscape'}</span> ${s}
            </button>
          `).join('')}
        </div>
      </div>

      <div style="display:flex; gap:6px;">
        <div style="flex:1;">
          <label class="text-label-md text-on-surface-variant block mb-1">Rotation</label>
          <button class="btn btn-secondary btn-sm btn-full inspector-action" data-action="rotate" data-table-id="${table.id}" style="font-size:11px;">
            <span class="material-symbols-outlined" style="font-size:14px;">rotate_right</span> ${table.rotation}° → ${(table.rotation + 90) % 360}°
          </button>
        </div>
        <div style="flex:1;">
          <label class="text-label-md text-on-surface-variant block mb-1">Resize</label>
          <button class="btn btn-secondary btn-sm btn-full inspector-action" data-action="resize-up" data-table-id="${table.id}" style="font-size:11px;">
            <span class="material-symbols-outlined" style="font-size:14px;">aspect_ratio</span> Larger
          </button>
        </div>
      </div>

      <button id="btn-inspect-save" class="btn btn-primary btn-sm btn-full" style="background:#FFB703; color:#412d00; font-weight:700;">
        <span class="material-symbols-outlined" style="font-size:14px;">check</span> Apply Changes
      </button>

      <button class="btn btn-danger btn-sm btn-full inspector-action" data-action="delete-table" data-table-id="${table.id}" style="margin-top:8px;">
        <span class="material-symbols-outlined" style="font-size:14px;">delete</span> Delete Table
      </button>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   CANVAS RENDERING
   ════════════════════════════════════════════════════════════════════════════ */

function renderTablesOnCanvas() {
  const activeZone = tableStore.getState().activeZone;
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
    const zone = zones.find(z => z.id === t.zoneId);
    const zoneColor = zone ? zone.color : '#9e8f78';
    const statusColors = {
      AVAILABLE: { border: '#4BDCA1', bg: 'rgba(75,220,161,0.08)', glow: '0 0 12px rgba(75,220,161,0.2)' },
      OCCUPIED: { border: '#FFB703', bg: 'rgba(255,184,0,0.08)', glow: '0 0 12px rgba(255,184,0,0.2)' },
      RESERVED: { border: '#B7C4FF', bg: 'rgba(183,196,255,0.08)', glow: '0 0 12px rgba(183,196,255,0.2)' },
      BILLED: { border: '#FF6B35', bg: 'rgba(255,107,53,0.08)', glow: '0 0 12px rgba(255,107,53,0.15)' },
    };
    const sc = statusColors[t.status] || statusColors.AVAILABLE;
    const isSelected = selectedTableId === t.id;
    const shapeStyles = getShapeStyles(t);

    // Elapsed time for occupied tables
    let elapsedStr = '';
    let orderTotalStr = '';
    if (t.status === 'OCCUPIED' && t.occupiedAt) {
      const elapsed = Math.floor((Date.now() - new Date(t.occupiedAt).getTime()) / 60000);
      elapsedStr = elapsed >= 60 ? `${Math.floor(elapsed/60)}h ${elapsed%60}m` : `${elapsed}m`;
    }
    if (t.status === 'OCCUPIED' && t.orderTotal > 0) {
      orderTotalStr = formatCurrency(t.orderTotal);
    }

    return `
      <div class="table-node ${isEditorMode ? 'table-node--editor' : ''} ${isSelected ? 'table-node--selected' : ''}"
           data-table-id="${t.id}"
           style="position:absolute; left:${t.x}px; top:${t.y}px; width:${t.width}px; height:${t.height}px;
                  ${shapeStyles}
                  background:${sc.bg}; border:2px solid ${sc.border};
                  box-shadow:${sc.glow}; cursor:${isEditorMode ? 'grab' : 'pointer'};
                  transition: box-shadow 0.2s, border-color 0.2s;
                  display:flex; flex-direction:column; align-items:center; justify-content:center;
                  transform:rotate(${t.rotation}deg); user-select:none;
                  ${t.status === 'BILLED' ? 'animation:pulse-border 2s infinite;' : ''}
                  ${isSelected ? 'z-index:10;' : ''}"
           ${isEditorMode ? 'draggable="true"' : ''}>

        <!-- Table Number -->
        <span style="font-size:${t.shape === 'SQUARE' && t.width < 60 ? '12' : '14'}px; font-weight:700; color:${sc.border}; transform:rotate(-${t.rotation}deg);">${t.tableNumber}</span>

        <!-- Status label -->
        <span style="font-size:9px; font-weight:600; color:${sc.border}; opacity:0.8; transform:rotate(-${t.rotation}deg); margin-top:1px;">
          ${t.status === 'OCCUPIED' ? (t.guestCount ? t.guestCount + ' guests' : 'Occupied') :
            t.status === 'RESERVED' ? (t.guestName || 'Reserved') :
            t.status === 'BILLED' ? 'Billed' : 'Open'}
        </span>

        <!-- Occupied: Order Total + Elapsed Timer -->
        ${t.status === 'OCCUPIED' ? `
          <div style="display:flex; align-items:center; gap:4px; margin-top:2px; transform:rotate(-${t.rotation}deg);">
            ${orderTotalStr ? `<span style="font-family:var(--font-mono); font-size:10px; font-weight:700; color:#FFB703;">${orderTotalStr}</span>` : ''}
            ${elapsedStr ? `<span style="font-size:9px; color:var(--color-on-surface-variant); opacity:0.7;">⏱ ${elapsedStr}</span>` : ''}
          </div>
        ` : ''}

        <!-- Seat dots (for round/square tables) -->
        ${t.shape !== 'RECTANGLE' && t.seats <= 8 ? renderSeatDots(t, sc.border) : ''}

        <!-- Attendant pill badge -->
        ${t.status === 'OCCUPIED' && t.waiter ? `
          <span style="position:absolute; top:-10px; right:-4px; background:#FFB703; color:#1a1200; font-size:10px; font-weight:700; padding:2px 8px; border-radius:99px; transform:rotate(-${t.rotation}deg); box-shadow:0 2px 8px rgba(0,0,0,0.4); white-space:nowrap; z-index:5;">
            ${t.waiter.split(' ')[0]}
          </span>
        ` : ''}
        ${t.status === 'RESERVED' && t.guestName ? `
          <span style="position:absolute; top:-10px; right:-4px; background:#B7C4FF; color:#1a1a3a; font-size:10px; font-weight:700; padding:2px 8px; border-radius:99px; transform:rotate(-${t.rotation}deg); box-shadow:0 2px 8px rgba(0,0,0,0.4); white-space:nowrap; z-index:5;">
            ${t.guestName.split(' ')[0]}
          </span>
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
  const count = Math.min(t.seats, 8);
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
    AVAILABLE: '#4BDCA1', OCCUPIED: '#FFB703', RESERVED: '#B7C4FF', BILLED: '#FF6B35',
  };
  const sc = statusColors[t.status] || '#4BDCA1';

  // Elapsed time
  let elapsedStr = '';
  if (t.status === 'OCCUPIED' && t.occupiedAt) {
    const elapsed = Math.floor((Date.now() - new Date(t.occupiedAt).getTime()) / 60000);
    elapsedStr = elapsed >= 60 ? `${Math.floor(elapsed/60)}h ${elapsed%60}m` : `${elapsed}m`;
  }

  return `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
      <div>
        <h3 class="text-headline-sm" style="color:var(--color-on-surface);">Table ${t.tableNumber}</h3>
        <p class="text-label-md text-on-surface-variant">${zone ? zone.name : 'Unknown Zone'} · ${t.seats} seats · ${t.shape}</p>
      </div>
      <button id="drawer-close" class="btn-icon" style="background:var(--color-surface-container-high);">
        <span class="material-symbols-outlined">close</span>
      </button>
    </div>

    <!-- Current Status -->
    <div style="padding:14px 16px; background:${sc}15; border:1px solid ${sc}33; border-radius:12px; margin-bottom:16px;">
      <div style="display:flex; align-items:center; justify-content:space-between;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span style="width:10px; height:10px; border-radius:50%; background:${sc};"></span>
          <span style="font-weight:600; font-size:14px; color:${sc};">${t.status}</span>
        </div>
        ${t.guestCount ? `<span class="text-label-md text-on-surface-variant">${t.guestCount} guests</span>` : ''}
      </div>
      ${t.guestName ? `<div class="text-label-md text-on-surface-variant" style="margin-top:4px;">Guest: ${t.guestName}</div>` : ''}
      ${t.reservedTime ? `<div class="text-label-md text-on-surface-variant" style="margin-top:2px;">Time: ${t.reservedTime}</div>` : ''}
      ${t.waiter ? `<div class="text-label-md text-on-surface-variant" style="margin-top:2px;">Waiter: ${t.waiter}</div>` : ''}
      ${t.status === 'OCCUPIED' && t.orderTotal > 0 ? `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-top:8px; padding-top:8px; border-top:1px solid var(--color-surface-container-high);">
          <span class="text-label-md text-on-surface-variant">Order Total</span>
          <span style="font-family:var(--font-mono); font-size:16px; font-weight:700; color:#FFB703;">${formatCurrency(t.orderTotal)}</span>
        </div>
        ${elapsedStr ? `
          <div style="display:flex; justify-content:space-between; align-items:center; margin-top:4px;">
            <span class="text-label-md text-on-surface-variant">Elapsed</span>
            <span style="font-family:var(--font-mono); font-size:13px; font-weight:600; color:var(--color-on-surface);">⏱ ${elapsedStr}</span>
          </div>
        ` : ''}
      ` : ''}
    </div>

    <!-- Actions -->
    <div style="display:flex; flex-direction:column; gap:10px;">
      ${t.status === 'AVAILABLE' ? `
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
        <button class="btn btn-primary btn-full drawer-action" data-action="open-pos" data-table-id="${t.id}" style="background:#FFB703; color:#412d00; font-weight:700;">
          <span class="material-symbols-outlined">point_of_sale</span> View / Add to Order
        </button>
        <button class="btn btn-secondary btn-full drawer-action" data-action="bill" data-table-id="${t.id}">
          <span class="material-symbols-outlined">receipt</span> Print Bill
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

      <!-- Quick Status Change -->
      <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:4px;">
        ${['AVAILABLE','OCCUPIED','RESERVED','BILLED'].filter(s => s !== t.status).map(s => `
          <button class="btn btn-ghost btn-sm drawer-action" data-action="set-status" data-table-id="${t.id}" data-status="${s}" style="font-size:10px; padding:4px 10px;">
            ${s}
          </button>
        `).join('')}
      </div>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   EVENT BINDINGS
   ════════════════════════════════════════════════════════════════════════════ */

function bindShellEvents(el) {
  // Mode toggle
  el.querySelector('#btn-toggle-mode')?.addEventListener('click', () => {
    isEditorMode = !isEditorMode;
    selectedTableId = null;
    drawerOpen = false;
    editorPanelTab = 'add';
    unsavedLayout = false;
    renderCurrentView(el);
  });

  // Save Layout
  el.querySelector('#btn-save-layout')?.addEventListener('click', () => {
    tableStore._save(tableStore.state);
    unsavedLayout = false;
    showToast('Layout saved successfully', 'success');
    renderCurrentView(el);
  });

  // Zone filter tabs
  el.querySelectorAll('[data-zone-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      const zoneId = btn.dataset.zoneFilter === 'all' ? null : btn.dataset.zoneFilter;
      tableStore.setActiveZone(zoneId);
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
      const seatsEl = el.querySelector('#add-tbl-seats');
      if (numEl) addTableForm.tableNumber = numEl.value;
      if (zoneEl) addTableForm.zoneId = zoneEl.value;
      if (seatsEl) addTableForm.seats = parseInt(seatsEl.value) || 4;
      renderCurrentView(el);
    });
  });

  // Add Table confirm
  el.querySelector('#btn-add-table-confirm')?.addEventListener('click', () => {
    const num = el.querySelector('#add-tbl-number')?.value;
    const zoneId = el.querySelector('#add-tbl-zone')?.value || 'zone_main';
    const seats = parseInt(el.querySelector('#add-tbl-seats')?.value) || 4;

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
      seats,
      x,
      y,
    });

    showToast(`Table ${table.tableNumber} added to canvas`, 'success');
    unsavedLayout = true;
    addTableForm = { tableNumber: '', zoneId: zoneId, shape: 'ROUND', seats: 4 };
    renderCurrentView(el);
  });

  // Inspector save
  el.querySelector('#btn-inspect-save')?.addEventListener('click', () => {
    if (!selectedTableId) return;
    const num = el.querySelector('#inspect-tbl-number')?.value;
    const seats = parseInt(el.querySelector('#inspect-tbl-seats')?.value);
    const zoneId = el.querySelector('#inspect-tbl-zone')?.value;

    const updates = {};
    if (num) updates.tableNumber = parseInt(num);
    if (seats) updates.seats = seats;
    if (zoneId) updates.zoneId = zoneId;

    tableStore.updateTable(selectedTableId, updates);
    unsavedLayout = true;
    showToast('Table updated', 'success');
    renderCurrentView(el);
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
  if (canvas) {
    canvas.addEventListener('click', (e) => {
      const node = e.target.closest('.table-node');
      if (!node || dragState?.moved) return;
      const tableId = node.dataset.tableId;

      if (isEditorMode) {
        selectedTableId = selectedTableId === tableId ? null : tableId;
        editorPanelTab = selectedTableId ? 'inspector' : 'add';
      } else {
        selectedTableId = tableId;
        drawerOpen = true;
      }
      renderCurrentView(el);
    });

    // Drag handlers (mouse + touch) with 10px snap
    canvas.addEventListener('pointerdown', (e) => {
      if (!isEditorMode) return;
      const node = e.target.closest('.table-node');
      if (!node) return;
      e.preventDefault();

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

    document.addEventListener('pointermove', (e) => {
      if (!dragState) return;
      e.preventDefault();

      const dx = Math.abs(e.clientX - dragState.startX);
      const dy = Math.abs(e.clientY - dragState.startY);
      if (dx > 3 || dy > 3) dragState.moved = true;

      const canvasEl = el.querySelector('#floor-canvas');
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
      const canvasEl = el.querySelector('#floor-canvas');
      if (canvasEl) {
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
      dragState = null;
    });
  }

  // Drawer actions (Live View)
  el.querySelectorAll('.drawer-action').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const action = btn.dataset.action;
      const tableId = btn.dataset.tableId;
      const status = btn.dataset.status || null;
      handleDrawerAction(action, tableId, el, status);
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
}

function handleDrawerAction(action, tableId, el, statusOverride) {
  const t = tableStore.getTableById(tableId);
  if (!t) return;

  switch (action) {
    case 'open-pos': {
      // 1. Bind table context in posStore
      const guests = t.guestCount || 2;
      const server = t.waiter || 'Staff';
      posStore.switchTable(String(t.tableNumber));
      posStore.setGuests(guests);

      // Store server name in posStore state for POS header display
      posStore.state._tableName = 'Table ' + t.tableNumber;
      posStore.state._serverName = server;
      posStore.setOrderType('DINE_IN');
      posStore.state._tableId = t.id;

      // 2. Check if table has a held cart — load it
      const heldCart = tableStore.getTableWithHeldCart(t.id);
      if (heldCart) {
        const cart = tableStore.loadHeldCart(t.id);
        posStore.updateCurrentCart(cart);
        showToast(`Loaded held order for Table ${t.tableNumber} (${cart.length} items)`, 'success');
      } else {
        showToast(`Table ${t.tableNumber} opened — add items from the menu`, 'success');
      }

      // 3. Set table to OCCUPIED if not already
      if (t.status === 'AVAILABLE' || t.status === 'RESERVED') {
        tableStore.updateTableStatus(tableId, 'OCCUPIED', {
          guestCount: guests,
          waiter: server,
        });
      }

      // 4. Navigate to POS
      drawerOpen = false;
      selectedTableId = null;
      navigate('pos');
      break;
    }

    case 'seat-guests': {
      const count = prompt(`How many guests at Table ${t.tableNumber}?`, t.guestCount || 2);
      if (count && !isNaN(parseInt(count))) {
        tableStore.seatGuests(tableId, parseInt(count), t.guestName);
        showToast(`Table ${t.tableNumber} seated ${count} guests`, 'success');
        drawerOpen = false;
        selectedTableId = null;
        renderCurrentView(el);
      }
      break;
    }

    case 'reserve': {
      const name = prompt('Guest name for reservation:');
      if (name) {
        const count = prompt('Number of guests:') || '2';
        const time = prompt('Reservation time (e.g. 19:00):') || '';
        tableStore.reserveTable(tableId, name, Number(count), time);
        showToast(`Table ${t.tableNumber} reserved for ${name}`, 'success');
        drawerOpen = false;
        selectedTableId = null;
        renderCurrentView(el);
      }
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
      showToast(`Table ${t.tableNumber} cleared and ready`, 'success');
      drawerOpen = false;
      selectedTableId = null;
      renderCurrentView(el);
      break;

    case 'set-status': {
      const newStatus = statusOverride;
      if (!newStatus) break;
      tableStore.updateTableStatus(tableId, newStatus);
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
      if (confirm(`Delete Table ${t.tableNumber}?`)) {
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

  el.querySelector('#btn-delete-zone')?.addEventListener('click', () => {
    if (editingZone && confirm(`Delete zone "${editingZone.name}"? Tables will be moved to the first remaining zone.`)) {
      tableStore.deleteZone(editingZone.id);
      showToast(`Zone "${editingZone.name}" deleted`, 'info');
      zoneModalOpen = false;
      renderCurrentView(el);
    }
  });
}
