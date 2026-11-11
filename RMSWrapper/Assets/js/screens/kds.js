import { kdsStore } from '../kdsStore.js';
import { updateSubTicketStatus, retrySubTicketPrint } from '../api.js';
import { showConfirm } from '../utils/confirm.js';
import { ws } from '../ws.js';
import { staffStore } from '../staffStore.js';
import { getRole, getWorkspaceId } from '../auth.js';
import { formatCurrency } from '../formatCurrency.js';
import { transactionStore } from '../transactionStore.js';
import { tableStore } from '../tableStore.js';
import { posStore } from '../posStore.js';
import { auditLogStore } from '../utils/auditLogStore.js';
import { showToast } from '../main.js';
import { resolveItemCategory, isKdsEligibleItem } from '../utils/categoryHelper.js';

let unsubscribe = null;
let timerInterval = null;
let soundEnabled = true;
let prevPendingCount = 0;
let selectedStation = 'ALL';
let _pendingUpdate = null;
let activeRejectData = null;
// Ticket id whose Reject Order button has been swapped to the inline
// Trash / Restock choice. null = no ticket is awaiting an inventory decision.
let rejectPromptTicketId = null;

const STATIONS = [
  { id: 'ALL', label: 'All', icon: 'apps' },
  { id: 'RESTAURANT', label: 'Restaurant', icon: 'restaurant' },
  { id: 'BAR_GRILL', label: 'Bar & Grill', icon: 'local_bar' },
  { id: 'EXCLUSIVE', label: 'Exclusive', icon: 'stars' },
];

/** Check if a ticket has any KDS-eligible (Exclusive or Grill) items matching the selected station */
function ticketMatchesStation(ticket, station) {
  const eligible = (ticket.items || []).filter(isKdsEligibleItem);
  if (eligible.length === 0) return false;
  if (station === 'ALL') return true;
  const origin = ticket.originWorkspace || ticket.origin_workspace || ticket.workspace || '';
  return eligible.some(i => {
    const cat = resolveItemCategory(i);
    // KDS strictly displays Exclusive (Restaurant/Bar&Grill) and Grill items
    if (station === 'RESTAURANT') return (cat === 'EXCLUSIVE' && origin !== 'BAR_GRILL') || (cat === 'GRILL' && origin === 'RESTAURANT');
    if (station === 'BAR_GRILL')  return cat === 'GRILL' || (cat === 'EXCLUSIVE' && origin === 'BAR_GRILL');
    if (station === 'EXCLUSIVE')  return cat === 'EXCLUSIVE';
    return cat === station;
  });
}

/**
 * Human-readable table label for a ticket.
 * Walk-in orders show "Takeout"; dine-in orders show the table number that was
 * actually selected when the order was placed (e.g. "Table 5") — never the raw
 * table UUID.
 */
function tableLabel(ticket) {
  let label = String(ticket.tableLabel || ticket.table_label || '');
  // Walk-in orders are packaged as takeouts — never expose the internal
  // "Walk-in-<uuid>" placeholder to the kitchen.
  if (/^walk-in/i.test(label)) return 'Takeout';
  if (label) return label;
  if (ticket.orderType === 'WALK_IN') return 'Takeout';
  const id = String(ticket.table || '');
  if (/^walk-in/i.test(id)) return 'Takeout';
  // Resolve the real table number from the table registry.
  try {
    if (typeof tableStore !== 'undefined' && typeof tableStore.getTableById === 'function') {
      const tbl = tableStore.getTableById(id);
      if (tbl && tbl.tableNumber) return `Table ${parseInt(tbl.tableNumber, 10)}`;
    }
  } catch (_) {}
  const m = id.match(/^tbl_(\d+)$/);
  if (m) return `Table ${parseInt(m[1], 10)}`;
  // UUID-style ids are walk-in/takeout placeholder tables.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id)) return 'Takeout';
  return id ? `Table ${id}` : 'Takeout';
}

/** The workspace this KDS terminal is currently scoped to. Empty = global (show everything). */
function activeWorkspace() {
  try { return (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || ''; } catch (_) { return ''; }
}

/**
 * Workspace scoping for the KDS board.
 * A terminal scoped to a workspace only shows tickets that originate from that
 * workspace — including its exclusive orders. Another workspace's exclusive
 * orders must never leak onto this board. A global/unscoped terminal sees all.
 */
function ticketInActiveWorkspace(ticket) {
  const ws = activeWorkspace();
  if (!ws) return true;
  const origin = ticket.originWorkspace || ticket.origin_workspace || ticket.workspace || '';
  return origin === ws;
}

/** Get the primary station for a ticket (most items) */
function getTicketStation(ticket) {
  const counts = {};
  (ticket.items || []).forEach(i => {
    const cat = resolveItemCategory(i);
    counts[cat] = (counts[cat] || 0) + (i.qty || 1);
  });
  let max = 0, primary = 'KITCHEN';
  for (const [cat, count] of Object.entries(counts)) {
    if (count > max) { max = count; primary = cat; }
  }
  return primary;
}

/* ── Helpers ─────────────────────────────────────────────────────────────── */

function playNewTicketSound() {
  if (!soundEnabled) return;
  try {
    let ctx = null;
    if (typeof window.getRMSAudioContext === 'function') {
      ctx = window.getRMSAudioContext();
    } else {
      const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtxClass) return;
      if (!window.__rmsAudioContext) window.__rmsAudioContext = new AudioCtxClass();
      ctx = window.__rmsAudioContext;
    }
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});

    // Two-tone ascending chime (ding-dong)
    const now = ctx.currentTime;

    // Tone 1 — high ding
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(880, now);       // A5
    gain1.gain.setValueAtTime(0.35, now);
    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
    osc1.connect(gain1).connect(ctx.destination);
    osc1.start(now);
    osc1.stop(now + 0.25);

    // Tone 2 — higher dong (300ms later)
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(1174.66, now + 0.15); // D6
    gain2.gain.setValueAtTime(0, now);
    gain2.gain.setValueAtTime(0.35, now + 0.15);
    gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.45);
    osc2.connect(gain2).connect(ctx.destination);
    osc2.start(now + 0.15);
    osc2.stop(now + 0.45);

    // Tone 3 — resolving E6 (450ms later)
    const osc3 = ctx.createOscillator();
    const gain3 = ctx.createGain();
    osc3.type = 'sine';
    osc3.frequency.setValueAtTime(1318.51, now + 0.3); // E6
    gain3.gain.setValueAtTime(0, now);
    gain3.gain.setValueAtTime(0.3, now + 0.3);
    gain3.gain.exponentialRampToValueAtTime(0.001, now + 0.65);
    osc3.connect(gain3).connect(ctx.destination);
    osc3.start(now + 0.3);
    osc3.stop(now + 0.65);
  } catch (err) {
    console.warn('[KDS] Audio alert failed:', err);
  }
}

function elapsedLabel(ms) {
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60).toString().padStart(2, '0');
  const s = (totalSec % 60).toString().padStart(2, '0');
  return `${m}m ${s}s`;
}

function isUrgent(ticket) {
  if (ticket.status !== 'PREPARING') return false;
  const elapsed = Date.now() - (ticket.prepStartTime || Date.now());
  return elapsed > 12 * 60 * 1000; // > 12 mins in prep is urgent
}

function ticketTotal(ticket) {
  return (ticket.items || [])
    .filter(isKdsEligibleItem)
    .reduce((sum, i) => sum + ((i.price || 0) * (i.qty || 1)), 0);
}

/* ── Mount ───────────────────────────────────────────────────────────────── */

export function mountKds(el) {
  isInitialKdsRender = true;
  document.title = 'RMS';
  if (unsubscribe) unsubscribe();
  if (timerInterval) clearInterval(timerInterval);

  prevPendingCount = kdsStore.getState().pending.length;

  // Always rebuild skeleton to ensure correct column layout
  renderKanbanSkeleton(el);
  bindEvents(el);

  updateKanban(el);

  // Debounced subscribe — coalesces rapid state mutations into one pass
  unsubscribe = kdsStore.subscribe(() => {
    if (_pendingUpdate) return;
    _pendingUpdate = setTimeout(() => {
      _pendingUpdate = null;
      checkNewTickets();
      updateKanban(el);
      
    }, 0);
  });

  timerInterval = setInterval(() => updateTimers(el), 1000);
}

function checkNewTickets() {
  const { pending, preparing, ready } = kdsStore.getState();
  let newArrived = false;
  pending.forEach(t => {
    if (!seenTicketIds.has(t.id)) {
      seenTicketIds.add(t.id);
      if (!isInitialKdsRender) newArrived = true;
    }
  });
  preparing.forEach(t => seenTicketIds.add(t.id));
  ready.forEach(t => seenTicketIds.add(t.id));
  if (newArrived) playNewTicketSound();
  isInitialKdsRender = false;
}

let seenTicketIds = new Set();
let isInitialKdsRender = true;

/* ── Kanban Renderer ─────────────────────────────────────────────────────── */

function renderKanbanSkeleton(el) {
  el.innerHTML = `
  <div class="kds-root" style="display:flex; flex-direction:column; height:100%; width:100%; min-height:0; flex:1; padding-top:0;">
    <!-- KDS Top Bar -->
    <div style="display:flex; align-items:center; justify-content:space-between; padding:12px 20px 10px; border-bottom:1px solid var(--color-surface-container-high); background:var(--color-surface); flex-shrink:0;">
      <div style="display:flex; align-items:center; gap:12px;">
        <span class="material-symbols-outlined text-primary" style="font-size:28px;">restaurant</span>
        <div>
          <div class="text-headline-sm" style="color:var(--color-on-surface); font-weight:800;">Kitchen Display</div>
          <div class="text-label-md text-on-surface-variant" style="font-weight:600;">Live ticket pipeline</div>
        </div>
      </div>
      <div style="display:flex; gap:16px; align-items:center;">
        <button id="kds-sound-toggle" class="btn btn-secondary btn-sm" style="border-radius:99px; height:32px; padding:0 12px; font-size:11px; font-weight:700; display:flex; align-items:center; gap:5px; cursor:pointer; background:var(--color-surface-container); color:var(--color-on-surface-variant); border:1px solid var(--color-surface-container-high);">
          <span class="material-symbols-outlined" style="font-size:16px;">notifications_active</span> Sound On
        </button>
        
        <div style="width:1px; height:24px; background:var(--color-surface-container-high);"></div>
        <div style="text-align:center;">
          <div id="kds-top-pending-count" style="font-size:22px; font-weight:900; color:#DC2626;">0</div>
          <div class="text-label-md" style="color:var(--color-on-surface-variant); font-weight:700; text-transform:uppercase; font-size:10px;">Pending</div>
        </div>
        <div style="text-align:center;">
          <div id="kds-top-preparing-count" style="font-size:22px; font-weight:900; color:#B45309;">0</div>
          <div class="text-label-md" style="color:var(--color-on-surface-variant); font-weight:700; text-transform:uppercase; font-size:10px;">Preparing</div>
        </div>
        <div style="text-align:center;">
          <div id="kds-top-ready-count" style="font-size:22px; font-weight:900; color:#047857;">0</div>
          <div class="text-label-md" style="color:var(--color-on-surface-variant); font-weight:700; text-transform:uppercase; font-size:10px;">Ready</div>
        </div>
      </div>
    </div>
    <!-- Station Filter Bar -->
    <div style="display:flex; align-items:center; gap:10px; padding:10px 20px; border-bottom:1px solid var(--color-surface-container-high); background:var(--color-surface); flex-shrink:0;">
      <span class="material-symbols-outlined" style="font-size:16px; color:var(--color-on-surface-variant);">filter_list</span>
      <div id="kds-station-filters" style="display:flex; gap:6px;"></div>
    </div>
    <!-- Kanban Board (Full Height Stretch) -->
    <div style="flex:1; min-height:0; height:calc(100% - 105px); display:flex; background:var(--color-surface-container-lowest); overflow-x:auto;">
      <div class="kanban__col" style="flex:1; min-width:300px; height:100%; max-height:none; border-radius:0; border-right:1px dashed var(--color-surface-container-high); display:flex; flex-direction:column; background:rgba(220,38,38,0.02);">
        <div class="kanban__col-header" style="padding:14px 20px; border-bottom:2px solid #DC2626; display:flex; align-items:center; justify-content:space-between; background:var(--color-surface);">
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="material-symbols-outlined" style="color:#DC2626; font-size:20px;">receipt_long</span>
            <span class="text-title-md" style="color:var(--color-on-surface); font-weight:800;">Pending</span>
          </div>
          <span id="kds-col-pending-header-count" class="chip" style="background:#DC2626; color:#FFF; font-weight:800;">0</span>
          <style>#kds-col-pending-header-count::before, #kds-col-preparing-header-count::before, #kds-col-ready-header-count::before, #kds-col-history-header-count::before { display:none !important; }</style>
        </div>
        <div id="kds-col-pending-body" class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          <div id="kds-col-pending-empty" style="display:none; text-align:center; padding:40px 20px; color:var(--color-on-surface-variant);">
            <span class="material-symbols-outlined" style="font-size:48px; opacity:0.2; margin-bottom:12px;">task_alt</span>
            <div id="kds-col-pending-empty-text" class="text-title-md" style="font-weight:700;">Queue is clear</div>
          </div>
        </div>
      </div>
      <div class="kanban__col" style="flex:1; min-width:300px; height:100%; max-height:none; border-radius:0; border-right:1px dashed var(--color-surface-container-high); display:flex; flex-direction:column; background:rgba(245,158,11,0.02);">
        <div class="kanban__col-header" style="padding:14px 20px; border-bottom:2px solid #F59E0B; display:flex; align-items:center; justify-content:space-between; background:var(--color-surface);">
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="material-symbols-outlined" style="color:#F59E0B; font-size:20px;">outdoor_grill</span>
            <span class="text-title-md" style="color:var(--color-on-surface); font-weight:800;">Preparing</span>
          </div>
          <span id="kds-col-preparing-header-count" class="chip" style="background:#F59E0B; color:#043A2B; font-weight:800;">0</span>
        </div>
        <div id="kds-col-preparing-body" class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          <div id="kds-col-preparing-empty" style="display:none; text-align:center; padding:40px 20px; color:var(--color-on-surface-variant);">
            <span class="material-symbols-outlined" style="font-size:48px; opacity:0.2; margin-bottom:12px;">soup_kitchen</span>
            <div id="kds-col-preparing-empty-text" class="text-title-md" style="font-weight:700;">Nothing cooking</div>
          </div>
        </div>
      </div>
      <div class="kanban__col" style="flex:1; min-width:300px; height:100%; max-height:none; border-radius:0; border-right:1px dashed var(--color-surface-container-high); display:flex; flex-direction:column; background:rgba(16,185,129,0.02);">
        <div class="kanban__col-header" style="padding:14px 20px; border-bottom:2px solid #10B981; display:flex; align-items:center; justify-content:space-between; background:var(--color-surface);">
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="material-symbols-outlined" style="color:#10B981; font-size:20px;">room_service</span>
            <span class="text-title-md" style="color:var(--color-on-surface); font-weight:800;">Ready</span>
          </div>
          <span id="kds-col-ready-header-count" class="chip" style="background:#10B981; color:#043A2B; font-weight:800;">0</span>
        </div>
        <div id="kds-col-ready-body" class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          <div id="kds-col-ready-empty" style="display:none; text-align:center; padding:40px 20px; color:var(--color-on-surface-variant);">
            <span class="material-symbols-outlined" style="font-size:48px; opacity:0.2; margin-bottom:12px;">check_circle</span>
            <div id="kds-col-ready-empty-text" class="text-title-md" style="font-weight:700;">Nothing ready yet</div>
          </div>
        </div>
      </div>
      <div class="kanban__col" style="flex:1; min-width:300px; height:100%; max-height:none; border-radius:0; display:flex; flex-direction:column; background:rgba(0,0,0,0.02);">
        <div class="kanban__col-header" style="padding:14px 20px; border-bottom:2px solid var(--color-surface-container-highest); display:flex; align-items:center; justify-content:space-between; background:var(--color-surface);">
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="material-symbols-outlined" style="color:var(--color-on-surface-variant); font-size:20px;">history</span>
            <span class="text-title-md" style="color:var(--color-on-surface); font-weight:800;">History</span>
            <button id="kds-clear-history" class="btn btn-secondary btn-sm" style="margin-left:8px; height:24px; padding:0 8px; font-size:10px; color:#DC2626; border-color:rgba(220,38,38,0.2); background:rgba(220,38,38,0.05);">Clear All</button>
          </div>
          <span id="kds-col-history-header-count" class="chip" style="background:var(--color-surface-container-highest); color:var(--color-on-surface); font-weight:800;">0</span>
        </div>
        <div id="kds-col-history-body" class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px; opacity:0.8;">
          <div id="kds-col-history-empty" style="display:none; text-align:center; padding:40px 20px; color:var(--color-on-surface-variant);">
            <span class="material-symbols-outlined" style="font-size:48px; opacity:0.2; margin-bottom:12px;">history</span>
            <div id="kds-col-history-empty-text" class="text-title-md" style="font-weight:700;">No history today</div>
          </div>
        </div>
      </div>
    </div>
    <!-- Modals & Drawers -->
    <div id="kds-ticket-modal" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.5); z-index:200; align-items:center; justify-content:center; padding:20px;">
      <div id="kds-ticket-modal-content" style="background:var(--color-surface); border-radius:16px; width:100%; max-width:480px; max-height:90vh; overflow-y:auto; box-shadow:var(--shadow-xl);"></div>
    </div>
    <!-- Decision Modal -->
    <div id="kds-decision-modal" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.5); z-index:210; align-items:center; justify-content:center; padding:20px;">
      <div style="background:var(--color-surface); border-radius:16px; width:100%; max-width:320px; box-shadow:var(--shadow-xl); padding:20px;">
        <h3 class="text-title-md" style="margin-bottom:16px; font-weight:800; color:var(--color-on-surface);">Reject Order</h3>
        <p style="font-size:13px; color:var(--color-on-surface-variant); margin-bottom:20px;">How would you like to handle the items?</p>
        <div style="display:flex; flex-direction:column; gap:8px;">
          <button id="kds-decision-restock" class="btn btn-full" style="height:44px; background:rgba(74,207,142,0.12); color:#043A2B; font-weight:800; border-radius:10px; font-size:14px; border:1px solid rgba(74,207,142,0.3); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:18px;">inventory_2</span> Restock Items
          </button>
          <button id="kds-decision-trash" class="btn btn-full" style="height:44px; background:rgba(239,68,68,0.12); color:#7F1D1D; font-weight:800; border-radius:10px; font-size:14px; border:1px solid rgba(239,68,68,0.3); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:18px;">delete</span> Trash Items
          </button>
          <button id="kds-decision-cancel" class="btn btn-full" style="height:44px; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800; border-radius:10px; font-size:14px; border:1px solid var(--color-surface-container-highest); cursor:pointer;">
            Cancel
          </button>
        </div>
      </div>
    </div>
  </div>`;
}

function updateKanban(el) {
  const { pending, preparing, ready } = kdsStore.getState();
  const fulfilledToday = kdsStore.getHistory();

  const fP = pending.filter(t => ticketInActiveWorkspace(t) && ticketMatchesStation(t, selectedStation));
  const fPr = preparing.filter(t => ticketInActiveWorkspace(t) && ticketMatchesStation(t, selectedStation));
  const fR = ready.filter(t => ticketInActiveWorkspace(t) && ticketMatchesStation(t, selectedStation));
  const fH = kdsStore.getHistory().filter(t => ticketInActiveWorkspace(t) && ticketMatchesStation(t, selectedStation));

  const soundBtn = el.querySelector('#kds-sound-toggle');
  if (soundBtn) {
    soundBtn.style.background = soundEnabled ? 'rgba(74,207,142,0.15)' : 'var(--color-surface-container)';
    soundBtn.style.color = soundEnabled ? '#4ACF8E' : 'var(--color-on-surface-variant)';
    soundBtn.style.border = soundEnabled ? '1px solid rgba(74,207,142,0.35)' : '1px solid var(--color-surface-container-high)';
    soundBtn.innerHTML = `<span class="material-symbols-outlined" style="font-size:16px;">${soundEnabled ? 'notifications_active' : 'notifications_off'}</span> ${soundEnabled ? 'Sound On' : 'Muted'}`;
  }

  const dot = el.querySelector('#kds-history-dot');
  if (dot) {
    dot.textContent = fulfilledToday.length;
    dot.style.display = fulfilledToday.length > 0 ? 'flex' : 'none';
  }


  const topPending = el.querySelector('#kds-top-pending-count');
  if (topPending) topPending.textContent = fP.length;
  const topPreparing = el.querySelector('#kds-top-preparing-count');
  if (topPreparing) topPreparing.textContent = fPr.length;
  const topReady = el.querySelector('#kds-top-ready-count');
  if (topReady) topReady.textContent = fR.length;

  const filterContainer = el.querySelector('#kds-station-filters');
  if (filterContainer) {
    // A workspace-scoped terminal only shows its own workspace's tab — the other
    // workspace's tab is hidden entirely rather than shown with a zero count.
    const wsScope = activeWorkspace();
    if (wsScope === 'RESTAURANT' && selectedStation === 'BAR_GRILL') selectedStation = 'ALL';
    if (wsScope === 'BAR_GRILL' && selectedStation === 'RESTAURANT') selectedStation = 'ALL';
    const visibleStations = STATIONS.filter(s => {
      if (!wsScope) return true;
      if (wsScope === 'RESTAURANT' && s.id === 'BAR_GRILL') return false;
      if (wsScope === 'BAR_GRILL' && s.id === 'RESTAURANT') return false;
      return true;
    });
    let filterHtml = '';
    visibleStations.forEach(s => {
      const isActive = selectedStation === s.id;
      const bg = isActive ? 'rgba(255,184,0,0.15)' : 'transparent';
      const color = isActive ? '#FFB703' : 'var(--color-on-surface-variant)';
      const border = isActive ? '1px solid rgba(255,184,0,0.4)' : '1px solid transparent';
      const count = [...pending, ...preparing, ...ready]
        .filter(t => ticketInActiveWorkspace(t) && ticketMatchesStation(t, s.id))
        .length;
      filterHtml += `<button class="kds-station-filter" data-station="${s.id}" style="display:inline-flex; align-items:center; gap:5px; padding:5px 12px; border-radius:99px; font-size:11px; font-weight:${isActive ? '800' : '600'}; background:${bg}; color:${color}; border:${border}; cursor:pointer; transition:all 0.15s;"><span class="material-symbols-outlined" style="font-size:14px;">${s.icon}</span>${s.label}<span style="background:${isActive ? 'rgba(255,184,0,0.25)' : 'var(--color-surface-container-high)'}; padding:1px 6px; border-radius:99px; font-size:10px; font-weight:800; font-family:var(--font-mono);">${count}</span></button>`;
    });
    filterContainer.innerHTML = filterHtml;
  }

  const columns = [
    { list: fP, colId: 'kds-col-pending-body', emptyId: 'kds-col-pending-empty', countId: 'kds-col-pending-header-count', emptyMsg: 'Queue is clear' },
    { list: fPr, colId: 'kds-col-preparing-body', emptyId: 'kds-col-preparing-empty', countId: 'kds-col-preparing-header-count', emptyMsg: 'Nothing cooking' },
    { list: fR, colId: 'kds-col-ready-body', emptyId: 'kds-col-ready-empty', countId: 'kds-col-ready-header-count', emptyMsg: 'Nothing ready yet' },
    { list: fH, colId: 'kds-col-history-body', emptyId: 'kds-col-history-empty', countId: 'kds-col-history-header-count', emptyMsg: 'No history today' }
  ];

  const validIds = new Set();

  columns.forEach(col => {
    const bodyEl = document.getElementById(col.colId);
    const emptyEl = document.getElementById(col.emptyId);
    const emptyText = el.querySelector(`#${col.emptyId}-text`);
    const countEl = el.querySelector(`#${col.countId}`);

    if (!bodyEl) return;
    if (countEl) countEl.textContent = col.list.length;
    if (emptyText) emptyText.textContent = col.emptyMsg;
    if (emptyEl) emptyEl.style.display = col.list.length === 0 ? 'block' : 'none';

    col.list.forEach((ticket, idx) => {
      validIds.add(ticket.id);
      const tx = transactionStore.getByOrderId(ticket.orderId);
      const isPaid = !!(tx && tx.status !== 'REFUNDED') || !!ticket.isPaid;
      const hash = String(ticket.status) + String(ticket.items.length) + String(isUrgent(ticket)) + String(isPaid) + String(rejectPromptTicketId === ticket.id);

      let cardEl = el.querySelector('.kds-root').querySelector(`[data-ticket-id="${ticket.id}"]`);

      if (!cardEl) {
        const wrapper = document.createElement('div');
        wrapper.innerHTML = renderTicketCard(ticket);
        cardEl = wrapper.firstElementChild;
        cardEl.dataset.ticketHash = hash;
      } else if (cardEl.dataset.ticketHash !== hash) {
        const wrapper = document.createElement('div');
        wrapper.innerHTML = renderTicketCard(ticket);
        const newCard = wrapper.firstElementChild;
        newCard.dataset.ticketHash = hash;
        cardEl.replaceWith(newCard);
        cardEl = newCard;
      }

      // Move card to correct column if status changed
      if (cardEl.parentElement !== bodyEl) bodyEl.appendChild(cardEl);

      // Maintain display order
      const expectedIdx = emptyEl ? idx + 1 : idx;
      const actualIdx = Array.from(bodyEl.children).indexOf(cardEl);
      if (actualIdx !== expectedIdx) {
        const refNode = bodyEl.children[expectedIdx] || null;
        if (refNode !== cardEl) bodyEl.insertBefore(cardEl, refNode);
      }
    });
  });

  // Remove stale cards (fulfilled / cancelled tickets)
  el.querySelectorAll('.ticket-card').forEach(card => {
    if (!validIds.has(card.dataset.ticketId)) card.remove();
  });
}

/* ── Ticket Card ─────────────────────────────────────────────────────────── */

function renderTicketCard(ticket) {
  const elapsed = (ticket.status === 'FULFILLED' || ticket.status === 'REJECTED') ? (ticket.totalPrepMs ? elapsedLabel(ticket.totalPrepMs) : null) : (ticket.prepStartTime ? elapsedLabel(Date.now() - ticket.prepStartTime) : null);
  const arrivedElapsed = ticket.arrivedAt ? elapsedLabel(Date.now() - ticket.arrivedAt) : ticket.time;
  const urgent = isUrgent(ticket);
  const total = ticketTotal(ticket);
  const canFulfill = staffStore.hasPermission(getRole(), 'Fulfill Orders');

  // Check if order was paid in transactionStore or ticket metadata
  const tx = transactionStore.getByOrderId(ticket.orderId);
  const isPaid = !!(tx && tx.status !== 'REFUNDED') || !!ticket.isPaid;

  let accentColor = '#EF4444'; // pending = red
  let statusBadge = '';
  let actionBtns = '';
  let borderStyle = urgent
    ? 'border: 2px solid #EF4444; box-shadow: 0 0 0 1px rgba(239,68,68,0.3);'
    : 'border: 1px solid var(--color-surface-container-high);';

  if (ticket.status === 'FULFILLED' || ticket.status === 'REJECTED') {
    accentColor = ticket.status === 'REJECTED' ? '#DC2626' : '#9CA3AF';
    borderStyle = 'border: 1px solid var(--color-surface-container-high); opacity: 0.85; filter: grayscale(40%);';
    const tagText = ticket.status === 'REJECTED' ? 'REJECTED' : 'FULFILLED';
    const tagColor = ticket.status === 'REJECTED' ? '#DC2626' : '#6B7280';
    statusBadge = `<span class="chip" style="background:var(--color-surface-container-highest); color:${tagColor}; font-size:10px; font-weight:900; padding:2px 8px; border-radius:6px; display:inline-flex; align-items:center; gap:5px; text-transform:uppercase;">${tagText}</span>`;
    actionBtns = '';
  } else if (ticket.status === 'PENDING') {
    // No status tag on the card — the Pending column header already says it.
    accentColor = '#EF4444';
    actionBtns = `
      <button class="btn btn-full kds-action-btn" data-id="${ticket.id}" data-action="PREPARING" data-order="${ticket.orderId}"
        style="height:38px; font-weight:900; font-size:13px; background:#FBAC03; color:#141210; border:none; border-radius:8px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer; box-shadow:0 2px 6px rgba(251,172,3,0.3);">
        <span class="material-symbols-outlined" style="font-size:18px;">play_arrow</span> Start Preparing
      </button>
    `;
  } else if (ticket.status === 'PREPARING') {
    accentColor = '#FBAC03';
    borderStyle = urgent
      ? 'border: 2px solid #EF4444; animation: pulse-border 1.5s infinite;'
      : 'border: 1.5px solid rgba(251,172,3,0.5);';
    statusBadge = '';
    actionBtns = `
      <button class="btn btn-full kds-action-btn" data-id="${ticket.id}" data-action="READY" data-order="${ticket.orderId}"
        style="height:38px; font-weight:900; font-size:13px; background:#4ACF8E; color:#043A2B; border:none; border-radius:8px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer; box-shadow:0 2px 6px rgba(74,207,142,0.3);">
        <span class="material-symbols-outlined" style="font-size:18px;">check_circle</span> Mark Ready
      </button>
    `;
  } else if (ticket.status === 'READY') {
    accentColor = '#4ACF8E';
    borderStyle = 'border: 1.5px solid rgba(74,207,142,0.5);';
    statusBadge = '';
    actionBtns = canFulfill ? `
      <button class="btn btn-full kds-action-btn" data-id="${ticket.id}" data-action="FULFILLED" data-order="${ticket.orderId}"
        style="height:38px; font-weight:800; font-size:13px; background:var(--color-surface-container-high); color:var(--color-on-surface); border:1px solid var(--color-surface-container-highest); border-radius:8px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
        <span class="material-symbols-outlined" style="font-size:18px;">clear_all</span> Clear / Served
      </button>
    ` : '';
  }

  const orderTypeLabel = tableLabel(ticket);
  const orderTypeIcon = ticket.orderType === 'WALK_IN' ? 'directions_walk' : 'table_bar';

  // Workspace origin badge for Kitchen KDS — shows where the order came from
  const workspaceOrigin = ticket.originWorkspace || ticket.origin_workspace || ticket.workspace || '';
  const isRestaurant = workspaceOrigin !== 'BAR_GRILL';
  const wsLabel = workspaceOrigin ? (isRestaurant ? 'Restaurant' : 'Bar & Grill') : 'Restaurant';
  const wsBg = isRestaurant ? 'rgba(75,220,161,0.16)' : 'rgba(255,184,3,0.16)';
  const wsBorder = isRestaurant ? 'rgba(75,220,161,0.35)' : 'rgba(255,184,3,0.35)';
  const wsColor = isRestaurant ? '#4BDCA1' : '#FFB703';
  const wsIcon = isRestaurant ? 'restaurant' : 'local_bar';
  const workspaceBadge = `
    <span class="chip kds-ws-badge pos-nodot-chip ws-scope-pill ${isRestaurant ? 'ws-scope-pill--restaurant' : 'ws-scope-pill--bar'}" style="background:${wsBg}; border:1px solid ${wsBorder}; color:${wsColor}; font-size:9px; font-weight:900; padding:1px 6px; border-radius:4px; display:inline-flex; align-items:center; gap:3px; text-transform:uppercase;">
      <span class="material-symbols-outlined" style="font-size:11px;">${wsIcon}</span>
      ${wsLabel}
    </span>
  `;

  return `
    <div class="ticket-card shadow-card kds-ticket-expand" data-ticket-id="${ticket.id}"
      style="position:relative; cursor:pointer; ${borderStyle} border-radius:14px; overflow:hidden; background:var(--color-surface); flex-shrink:0; min-height:120px; box-shadow:var(--shadow-card);">

      <!-- Color Accent Bar -->
      <div class="ticket-card__accent" style="background:${accentColor}; height:4px;"></div>

      <div style="padding:16px 16px 12px; display:flex; flex-direction:column; gap:10px;">
        <!-- Header Row -->
        <div style="display:flex; justify-content:space-between; align-items:flex-start;">
          <div>
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:4px; flex-wrap:wrap;">
              <span class="text-headline-sm" style="color:var(--color-on-surface); font-weight:900; font-size:18px;">#${String(ticket.orderId || '').substring(0, 6).toUpperCase()}</span>
              ${statusBadge}
              ${workspaceBadge}
              ${urgent ? `<span class="chip" style="background:rgba(239,68,68,0.2); color:#DC2626; font-size:10px; font-weight:900; animation: pulse-text 1s infinite; padding:2px 6px; border-radius:4px;">⚠ URGENT</span>` : ''}
            </div>
            <div style="display:flex; align-items:center; gap:5px; color:var(--color-on-surface-variant); font-size:12px; font-weight:600;">
              <span class="material-symbols-outlined" style="font-size:15px; color:var(--color-on-surface-variant);">${orderTypeIcon}</span>
              <span>${orderTypeLabel}</span>
            </div>
          </div>

          <!-- Timer -->
          <div style="text-align:right;">
            ${elapsed
      ? `<div class="kds-prep-timer" data-ticket-id="${ticket.id}" style="font-family:var(--font-mono); font-size:16px; font-weight:900; color:${urgent ? '#DC2626' : '#B45309'};">
                   ${elapsed}
                 </div>
                 <div class="text-label-md" style="color:var(--color-on-surface-variant); font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em;">prep time</div>`
      : `<div style="font-family:var(--font-mono); font-size:14px; font-weight:800; color:var(--color-on-surface);">${arrivedElapsed}</div>
                 <div class="text-label-md" style="color:var(--color-on-surface-variant); font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em;">waiting</div>`
    }
          </div>
        </div>

        <!-- Items Summary -->
        <div style="border-top:1px solid var(--color-surface-container-high); padding-top:10px; display:flex; flex-direction:column; gap:6px;">
          ${(ticket.items || []).filter(isKdsEligibleItem).map(item => `
            <div style="display:flex; justify-content:space-between; align-items:flex-start; font-size:13px;">
              <span class="text-body-sm ${item.strike ? 'text-on-surface-variant' : 'text-on-surface'}" style="${item.strike ? 'text-decoration:line-through;' : 'font-weight:700; color:var(--color-on-surface);'}">
                <span style="color:var(--color-on-surface-variant); font-weight:800; margin-right:4px;">${item.qty}×</span> ${item.name}
              </span>
              ${item.notes ? `<span class="chip" style="background:rgba(251,172,3,0.12); color:#78350F; font-size:10px; font-weight:700; padding:1px 6px; border-radius:4px; font-style:italic;">${item.notes}</span>` : ''}
            </div>
          `).join('')}
        </div>

        <!-- Total & View Details -->
        <div style="display:flex; align-items:center; justify-content:space-between; padding-top:8px; border-top:1px dashed var(--color-surface-container-high); margin-top:2px;">
          <div class="text-price" style="font-size:13px; font-weight:700; color:var(--color-on-surface-variant); display:flex; align-items:center; gap:6px;">
            Total: <span style="font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">${formatCurrency(total)}</span>
            ${isPaid ? `<span class="chip" style="background:rgba(74,207,142,0.18); border:1px solid rgba(74,207,142,0.4); color:#043A2B; font-size:9px; font-weight:900; padding:1px 6px; border-radius:4px; text-transform:uppercase;">PAID</span>` : ''}
          </div>
          <button class="kds-open-details-btn" style="display:inline-flex; align-items:center; gap:3px; color:#B45309; font-size:11px; font-weight:800; background:none; border:none; cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:14px;">open_in_new</span> View details
          </button>
        </div>

        <!-- Action Buttons Footer -->
        <div style="display:flex; flex-direction:column; gap:6px; margin-top:4px;">
          ${actionBtns}
          ${(ticket.status === 'FULFILLED' || ticket.status === 'REJECTED') ? '' : (
            rejectPromptTicketId === ticket.id ? `
            <!-- Inline inventory decision (replaces the Reject Order button) -->
            <div class="kds-reject-prompt" data-id="${ticket.id}" style="display:flex; flex-direction:column; gap:6px; padding:8px; border-radius:8px; background:rgba(239,68,68,0.06); border:1px dashed rgba(239,68,68,0.35);">
              <div style="font-size:10px; font-weight:900; text-transform:uppercase; letter-spacing:0.05em; color:#DC2626; text-align:center;">Handle rejected items</div>
              <button class="kds-reject-action" data-decision="restock" data-id="${ticket.id}" data-order="${ticket.orderId}" data-paid="${isPaid ? '1' : '0'}"
                style="width:100%; height:32px; background:rgba(74,207,142,0.14); border:1px solid rgba(74,207,142,0.4); color:#043A2B; font-weight:800; font-size:11px; border-radius:8px; display:flex; align-items:center; justify-content:center; gap:5px; cursor:pointer; transition:all var(--duration-fast);" onmouseover="this.style.background='rgba(74,207,142,0.24)'" onmouseout="this.style.background='rgba(74,207,142,0.14)'">
                <span class="material-symbols-outlined" style="font-size:15px; color:#059669;">inventory_2</span>
                Restock Items
              </button>
              <button class="kds-reject-action" data-decision="trash" data-id="${ticket.id}" data-order="${ticket.orderId}" data-paid="${isPaid ? '1' : '0'}"
                style="width:100%; height:32px; background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.25); color:#7F1D1D; font-weight:800; font-size:11px; border-radius:8px; display:flex; align-items:center; justify-content:center; gap:5px; cursor:pointer; transition:all var(--duration-fast);" onmouseover="this.style.background='rgba(239,68,68,0.18)'" onmouseout="this.style.background='rgba(239,68,68,0.1)'">
                <span class="material-symbols-outlined" style="font-size:15px; color:#DC2626;">delete</span>
                Trash Items
              </button>
              <button class="kds-reject-cancel" data-id="${ticket.id}"
                style="width:100%; height:28px; background:transparent; border:1px solid var(--color-surface-container-high); color:var(--color-on-surface-variant); font-weight:700; font-size:11px; border-radius:8px; cursor:pointer; transition:all var(--duration-fast);">
                Cancel
              </button>
            </div>
            ` : `
            <!-- Cancel / Refund Action Button -->
            <button class="kds-cancel-btn" data-id="${ticket.id}" data-order="${ticket.orderId}" data-paid="${isPaid ? '1' : '0'}"
              style="width:100%; height:32px; background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.25); color:#7F1D1D; font-weight:800; font-size:11px; border-radius:8px; display:flex; align-items:center; justify-content:center; gap:5px; cursor:pointer; transition:all var(--duration-fast);" onmouseover="this.style.background='rgba(239,68,68,0.18)'" onmouseout="this.style.background='rgba(239,68,68,0.1)'">
              <span class="material-symbols-outlined" style="font-size:15px; color:#DC2626;">cancel</span>
              Reject Order
            </button>`
          )}
        </div>
      </div>
    </div>
  `;
}

/* ── Live Timer Update (no re-render) ────────────────────────────────────── */

function updateTimers(el) {
  const { preparing } = kdsStore.getState();
  preparing.forEach(ticket => {
    if (!ticket.prepStartTime) return;
    const timerEl = el.querySelector(`.kds-prep-timer[data-ticket-id="${ticket.id}"]`);
    if (timerEl) {
      timerEl.textContent = elapsedLabel(Date.now() - ticket.prepStartTime);
      if (isUrgent(ticket)) timerEl.style.color = '#DC2626';
    }
  });
}

/* ── Ticket Detail Modal ─────────────────────────────────────────────────── */

function renderTicketModal(ticket) {
  const elapsed = ticket.prepStartTime ? elapsedLabel(Date.now() - ticket.prepStartTime) : null;
  const total = ticketTotal(ticket);
  const orderTypeLabel = tableLabel(ticket);
  const canFulfillModal = staffStore.hasPermission(getRole(), 'Fulfill Orders');
  const tx = transactionStore.getByOrderId(ticket.orderId);
  const isPaid = !!(tx && tx.status !== 'REFUNDED') || !!ticket.isPaid;

  return `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
      <div>
        <div class="text-headline-sm" style="color:var(--color-on-surface); font-weight:900;">Order #${String(ticket.orderId || '').substring(0, 6).toUpperCase()} — ${orderTypeLabel}</div>
        <div class="text-label-md text-on-surface-variant mt-1" style="font-weight:600;">
          ${(ticket.items || []).filter(isKdsEligibleItem).length} items
          ${elapsed ? ` · Prep time: <strong style="color:#B45309;">${elapsed}</strong>` : ''}
          ${isPaid ? ` · <span style="color:#043A2B; font-weight:900; background:rgba(74,207,142,0.18); padding:1px 6px; border-radius:4px;">PAID</span>` : ''}
        </div>
      </div>
      <button class="btn-icon" id="kds-modal-close"><span class="material-symbols-outlined">close</span></button>
    </div>

    <!-- Full Item List -->
    <div style="display:flex; flex-direction:column; gap:10px; margin-bottom:20px;">
      ${(ticket.items || []).filter(isKdsEligibleItem).map((item, i) => `
        <div style="display:flex; justify-content:space-between; align-items:flex-start; padding:12px; border-radius:10px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high);">
          <div style="display:flex; gap:12px; align-items:flex-start;">
            <div style="width:28px; height:28px; border-radius:6px; background:#FBAC03; color:#141210; display:flex; align-items:center; justify-content:center; font-weight:900; font-size:13px; flex-shrink:0;">
              ${item.qty}
            </div>
            <div>
              <div class="text-body-md ${item.strike ? 'text-on-surface-variant' : ''}" style="${item.strike ? 'text-decoration:line-through;' : 'font-weight:700; color:var(--color-on-surface);'}">
                ${item.name}
              </div>
              ${item.notes ? `
                <div class="text-label-md mt-1" style="color:#B45309; font-style:italic; font-weight:700;">
                  <span class="material-symbols-outlined" style="font-size:13px; vertical-align:middle;">edit_note</span>
                  ${item.notes}
                </div>
              ` : ''}
            </div>
          </div>
          <div class="text-price" style="font-size:14px; white-space:nowrap; font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">
            ${formatCurrency((item.price || 0) * (item.qty || 1))}
          </div>
        </div>
      `).join('')}
    </div>

    <!-- Totals -->
    <div style="border-top:1px dashed var(--color-surface-container-high); padding-top:14px; margin-bottom:16px;">
      <div style="display:flex; justify-content:space-between; font-size:16px; font-weight:900;">
        <span style="color:var(--color-on-surface);">Order Total</span>
        <span style="color:var(--color-on-surface); font-family:var(--font-mono);">${formatCurrency(total)}</span>
      </div>
    </div>

    <!-- Status Action & Cancel Buttons -->
    <div style="display:flex; flex-direction:column; gap:8px;">
      ${ticket.status === 'PENDING' ? `
        <button class="btn btn-full kds-modal-action-btn" data-id="${ticket.id}" data-action="PREPARING"
          style="height:44px; background:#FBAC03; color:#141210; font-weight:900; border-radius:10px; font-size:14px; border:none; cursor:pointer; box-shadow:0 2px 8px rgba(251,172,3,0.3);">
          <span class="material-symbols-outlined" style="font-size:18px;">play_arrow</span> Start Preparing
        </button>
      ` : ticket.status === 'PREPARING' ? `
        <button class="btn btn-full kds-modal-action-btn" data-id="${ticket.id}" data-action="READY"
          style="height:44px; background:#4ACF8E; color:#043A2B; font-weight:900; border-radius:10px; font-size:14px; border:none; cursor:pointer; box-shadow:0 2px 8px rgba(74,207,142,0.3);">
          <span class="material-symbols-outlined" style="font-size:18px;">check_circle</span> Mark Ready to Serve
        </button>
      ` : canFulfillModal ? `
        <button class="btn btn-full kds-modal-action-btn" data-id="${ticket.id}" data-action="FULFILLED"
          style="height:44px; background:var(--color-surface-container-high); color:var(--color-on-surface); font-weight:800; border-radius:10px; font-size:14px; border:1px solid var(--color-surface-container-highest); cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:18px;">clear_all</span> Clear — Order Served
        </button>
      ` : ''}

      <button class="btn btn-full kds-modal-cancel-btn" id="reject-btn-${ticket.id}" data-id="${ticket.id}" data-order="${ticket.orderId}" data-paid="${isPaid ? '1' : '0'}"
        style="height:40px; background:rgba(239,68,68,0.12); border:1px solid rgba(239,68,68,0.3); color:#7F1D1D; font-weight:800; border-radius:10px; font-size:13px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
        <span class="material-symbols-outlined" style="font-size:18px; color:#DC2626;">cancel</span>
        Reject Order
      </button>

      <button class="btn btn-full kds-modal-retry-print-btn" data-id="${ticket.id}" data-order="${ticket.orderId}"
        style="height:40px; background:rgba(14,165,233,0.12); border:1px solid rgba(14,165,233,0.3); color:#0284C7; font-weight:800; border-radius:10px; font-size:13px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
        <span class="material-symbols-outlined" style="font-size:18px; color:#0284C7;">print</span>
        Retry Print
      </button>
    </div>
  `;
}

/* ── Cancel Order Handler ────────────────────────────────────────────────── */

function handleCancelOrder(ticketId, orderId, isPaid, btnElement, modalElement, inventoryAction) {
  if (btnElement && btnElement.disabled) return;
  const orderNum = String(orderId || '').substring(0, 6).toUpperCase();

  // Leave the inline Trash/Restock prompt state regardless of outcome.
  rejectPromptTicketId = null;

  if (btnElement) {
    btnElement.disabled = true;
    btnElement.innerHTML = `<span class="material-symbols-outlined spinning">hourglass_empty</span> Rejecting...`;
  }

  if (modalElement) {
    modalElement.style.display = 'none';
  }

  try {
    // 1. Remove ticket from KDS queue
    const removed = kdsStore.getTicketById(ticketId);
    kdsStore.updateStatus(ticketId, 'REJECTED');

    // 2. Broadcast rejection via WebSocket
    updateSubTicketStatus(orderId, ticketId, 'REJECTED', inventoryAction).catch(console.error);
    const rejectPayload = {
      order_id: orderId,
      sub_ticket_id: ticketId,
      table: removed?.table,
      isPaid: isPaid,
      timestamp: Date.now(),
      items: removed?.items,
      inventoryAction: inventoryAction
    };
    ws.send({
      type: 'CFD_KITCHEN_REJECT',
      payload: rejectPayload
    });
    if (typeof window.posStore !== 'undefined') {
      window.posStore.addRejectedOrder(rejectPayload);
    }
    if (typeof window.updateNotificationUI === 'function') {
      window.updateNotificationUI();
    }

    // 3. Log audit mutation
    auditLogStore.logMutation({
      action: 'REJECT',
      module: 'ROSTER',
      actor: 'Kitchen Staff',
      target: `Order #${orderNum}`,
      details: `Kitchen rejected Order #${orderNum}, sent alert to POS.`
    });

    const actionText = inventoryAction === 'trash' ? 'Items discarded' : 'Items restocked';
    showToast(`Order #${orderNum} rejected. ${actionText}.`, 'success');
  } catch (err) {
    console.error('Failed to cancel order:', err);
    showToast('Failed to cancel order', 'error');
  }
}

/* ── Event Bindings ──────────────────────────────────────────────────────── */

function bindEvents(el) {
  if (el._kdsEventsBound) return;
  el._kdsEventsBound = true;

  // We use event delegation on the root element for all dynamic clicks
  el.addEventListener('click', async (e) => {
    // 1. Action Button (Start / Ready)
    const actionBtn = e.target.closest('.kds-action-btn');
    if (actionBtn) {
      e.stopPropagation();
      const { id, action, order } = actionBtn.dataset;
      kdsStore.updateStatus(id, action);
      updateSubTicketStatus(order, id, action).catch(console.error);
      ws.send({
        type: 'ORDER_STATUS_CHANGED',
        payload: { order_id: order, sub_ticket_id: id, status: action }
      });
      return;
    }

    // 2. Reject Order → swap the button to the inline Trash/Restock choice
    const cancelBtn = e.target.closest('.kds-cancel-btn');
    if (cancelBtn) {
      e.stopPropagation();
      rejectPromptTicketId = cancelBtn.dataset.id;
      updateKanban(el);
      return;
    }

    // 2b. Inline inventory decision (Trash / Restock) on the ticket card
    const rejectAction = e.target.closest('.kds-reject-action');
    if (rejectAction) {
      e.stopPropagation();
      const decision = rejectAction.dataset.decision; // 'trash' | 'restock'
      const { id, order, paid } = rejectAction.dataset;
      rejectPromptTicketId = null;
      handleCancelOrder(id, order, paid === '1', rejectAction, null, decision);
      return;
    }

    // 2c. Cancel the pending rejection — restore the Reject Order button
    const rejectCancel = e.target.closest('.kds-reject-cancel');
    if (rejectCancel) {
      e.stopPropagation();
      rejectPromptTicketId = null;
      updateKanban(el);
      return;
    }

    // 3. Station Filter
    const filterBtn = e.target.closest('.kds-station-filter');
    if (filterBtn) {
      selectedStation = filterBtn.dataset.station;
      updateKanban(el);
      return;
    }

    // 4. Ticket Expand
    const expandCard = e.target.closest('.kds-ticket-expand');
    if (expandCard && !e.target.closest('button')) {
      const ticket = kdsStore.getTicketById(expandCard.dataset.ticketId);
      if (!ticket) return;

      const modal = el.querySelector('#kds-ticket-modal');
      const content = el.querySelector('#kds-ticket-modal-content');
      content.innerHTML = renderTicketModal(ticket);
      modal.style.display = 'flex';
      return;
    }

    // Modal close button
    const modalClose = e.target.closest('#kds-modal-close');
    if (modalClose) {
      el.querySelector('#kds-ticket-modal').style.display = 'none';
      return;
    }

    // Modal action button
    const modalAction = e.target.closest('.kds-modal-action-btn');
    if (modalAction) {
      const { id, action } = modalAction.dataset;
      const expandCardNode = el.querySelector('#kds-ticket-modal-content .ticket-modal-root');
      const ticketId = expandCardNode ? expandCardNode.dataset.ticketId : null;
      const ticket = ticketId ? kdsStore.getTicketById(ticketId) : null;
      if (ticket) {
        kdsStore.updateStatus(id, action);
        updateSubTicketStatus(ticket.orderId, id, action).catch(console.error);
        ws.send({
          type: 'ORDER_STATUS_CHANGED',
          payload: { order_id: ticket.orderId, sub_ticket_id: id, status: action }
        });
      }
      el.querySelector('#kds-ticket-modal').style.display = 'none';
      return;
    }

    // Modal cancel button (shows the prompt)
    const modalCancel = e.target.closest('.kds-modal-cancel-btn');
    if (modalCancel) {
      activeRejectData = {
        id: modalCancel.dataset.id,
        order: modalCancel.dataset.order,
        paid: modalCancel.dataset.paid
      };
      el.querySelector('#kds-decision-modal').style.display = 'flex';
      return;
    }

    // New decision modal actions
    const decisionRestock = e.target.closest('#kds-decision-restock');
    if (decisionRestock && activeRejectData) {
      handleCancelOrder(activeRejectData.id, activeRejectData.order, activeRejectData.paid === '1', decisionRestock, el.querySelector('#kds-decision-modal'), 'restock');
      activeRejectData = null;
      return;
    }

    const decisionTrash = e.target.closest('#kds-decision-trash');
    if (decisionTrash && activeRejectData) {
      handleCancelOrder(activeRejectData.id, activeRejectData.order, activeRejectData.paid === '1', decisionTrash, el.querySelector('#kds-decision-modal'), 'trash');
      activeRejectData = null;
      return;
    }

    const decisionCancel = e.target.closest('#kds-decision-cancel');
    if (decisionCancel) {
      el.querySelector('#kds-decision-modal').style.display = 'none';
      activeRejectData = null;
      return;
    }

    // Modal retry print
    const modalPrint = e.target.closest('.kds-modal-retry-print-btn');
    if (modalPrint) {
      const { id, order } = modalPrint.dataset;
      const modal = el.querySelector('#kds-ticket-modal');
      (async () => {
        try {
          modalPrint.disabled = true;
          modalPrint.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px; color:#0284C7;">sync</span> Retrying...';
          await retrySubTicketPrint(order, id);
          showToast('Print job sent to printer', 'success');
        } catch (err) {
          console.error('Failed to retry print:', err);
          showToast('Failed to trigger print job', 'error');
        } finally {
          modal.style.display = 'none';
        }
      })();
      return;
    }

    // Clear History Button
    const clearHist = e.target.closest('#kds-clear-history');
    if (clearHist) {
      if (!await showConfirm('Clear all history tickets from this week?', clearHist, { danger: true, okLabel: 'Clear History' })) return;
      kdsStore.clearFulfilled();
      updateKanban(el);
      if (typeof showToast !== 'undefined') showToast('History cleared', 'info');
      return;
    }

    // Sound Toggle
    const soundToggle = e.target.closest('#kds-sound-toggle');
    if (soundToggle) {
      soundEnabled = !soundEnabled;
      updateKanban(el);
      return;
    }

    // Modal backdrop click
    if (e.target.id === 'kds-ticket-modal') {
      e.target.style.display = 'none';
      return;
    }
  });
}

