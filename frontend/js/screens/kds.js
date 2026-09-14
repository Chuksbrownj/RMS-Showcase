import { kdsStore }            from '../kdsStore.js';
import { updateSubTicketStatus, retrySubTicketPrint } from '../api.js';
import { ws }                  from '../ws.js';
import { staffStore }          from '../staffStore.js';
import { getRole }             from '../auth.js';
import { formatCurrency }      from '../formatCurrency.js';
import { transactionStore }    from '../transactionStore.js';
import { posStore }            from '../posStore.js';
import { auditLogStore }       from '../utils/auditLogStore.js';
import { showToast }           from '../main.js';
import { resolveItemCategory } from '../utils/categoryHelper.js';

let unsubscribe = null;
let timerInterval = null;
let soundEnabled = true;
let prevPendingCount = 0;
let selectedStation = 'ALL';

const STATIONS = [
  { id: 'ALL',         label: 'All',           icon: 'apps' },
  { id: 'RESTAURANT', label: 'Restaurant',    icon: 'restaurant' },
  { id: 'BAR_GRILL',  label: 'Bar & Grill',   icon: 'local_bar' },
  { id: 'EXCLUSIVE',  label: 'Exclusive',    icon: 'stars' },
];

/** Check if a ticket has any items matching the selected station */
function ticketMatchesStation(ticket, station) {
  if (station === 'ALL') return true;
  return (ticket.items || []).some(i => resolveItemCategory(i) === station);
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

function ticketStationBadge(ticket) {
  const station = getTicketStation(ticket);
  const uCase = String(station).toUpperCase();
  const colors = {
    RESTAURANT: { bg: 'rgba(75,220,161,0.16)', color: '#4BDCA1', border: 'rgba(75,220,161,0.35)' },
    BAR_GRILL:  { bg: 'rgba(255,184,3,0.16)',  color: '#FFB703', border: 'rgba(255,184,3,0.35)' },
    EXCLUSIVE:  { bg: 'rgba(239,68,68,0.16)',  color: '#EF4444', border: 'rgba(239,68,68,0.35)' },
    KITCHEN:    { bg: 'rgba(74,207,142,0.16)', color: '#4ACF8E', border: 'rgba(74,207,142,0.35)' },
  };
  const labelMap = {
    RESTAURANT: 'Restaurant',
    BAR_GRILL:  'Bar & Grill',
    EXCLUSIVE:  'Exclusive',
    KITCHEN:    'Kitchen',
  };
  const iconMap = {
    RESTAURANT: 'restaurant',
    BAR_GRILL:  'local_bar',
    EXCLUSIVE:  'stars',
    KITCHEN:    'soup_kitchen',
  };
  const c = colors[uCase] || colors.KITCHEN;
  const uiLabel = labelMap[uCase] || labelMap.KITCHEN || 'Kitchen';
  const uiIcon = iconMap[uCase] || iconMap.KITCHEN || 'soup_kitchen';
  return `<span class="chip" style="background:${c.bg}; border:1px solid ${c.border}; color:${c.color}; font-size:9px; font-weight:900; padding:1px 6px; border-radius:4px; display:inline-flex; align-items:center; gap:3px; text-transform:uppercase;">
    <span class="material-symbols-outlined" style="font-size:11px;">${uiIcon}</span>
    ${uiLabel}
  </span>`;
}

/* ── Helpers ─────────────────────────────────────────────────────────────── */

function playNewTicketSound() {
  if (!soundEnabled) return;
  try {
    const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtxClass) return;
    const ctx = new AudioCtxClass();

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
  return ticket.items.reduce((sum, i) => sum + ((i.price || 0) * (i.qty || 1)), 0);
}

/* ── Mount ───────────────────────────────────────────────────────────────── */

export function mountKds(el) {
  isInitialKdsRender = true;
  document.title = 'KDS - UJ Kitchen & Bar';
  if (unsubscribe) unsubscribe();
  if (timerInterval) clearInterval(timerInterval);

  unsubscribe = kdsStore.subscribe(() => {
    renderKanban(el);
    bindEvents(el);
  });

  // Initialize prev count from current state
  prevPendingCount = kdsStore.getState().pending.length;

  renderKanban(el);
  bindEvents(el);

  // Tick timers every second without full re-render
  timerInterval = setInterval(() => updateTimers(el), 1000);
}

let seenTicketIds = new Set();
let isInitialKdsRender = true;

/* ── Kanban Renderer ─────────────────────────────────────────────────────── */

function renderKanban(el) {
  const { pending, preparing, ready } = kdsStore.getState();
  const fulfilledToday = kdsStore.getFulfilledToday();

  let newArrived = false;
  
  const processTicket = (t) => {
    if (!seenTicketIds.has(t.id)) {
      seenTicketIds.add(t.id);
      if (!isInitialKdsRender) {
        newArrived = true;
      }
    }
  };

  pending.forEach(processTicket);
  preparing.forEach(t => seenTicketIds.add(t.id));
  ready.forEach(t => seenTicketIds.add(t.id));

  if (newArrived) {
    playNewTicketSound();
  }
  isInitialKdsRender = false;

  el.innerHTML = `
  <div class="kds-root" style="display:flex; flex-direction:column; height:100%; padding-top:0;">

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
        <!-- Sound Toggle -->
        <button id="kds-sound-toggle" class="btn btn-secondary btn-sm" style="border-radius:99px; height:32px; padding:0 12px; font-size:11px; font-weight:700; display:flex; align-items:center; gap:5px; cursor:pointer; background:${soundEnabled ? 'rgba(74,207,142,0.15)' : 'var(--color-surface-container)'}; color:${soundEnabled ? '#4ACF8E' : 'var(--color-on-surface-variant)'}; border:1px solid ${soundEnabled ? 'rgba(74,207,142,0.35)' : 'var(--color-surface-container-high)'};">
          <span class="material-symbols-outlined" style="font-size:16px;">${soundEnabled ? 'notifications_active' : 'notifications_off'}</span>
          ${soundEnabled ? 'Sound On' : 'Muted'}
        </button>

        <!-- History Toggle -->
        <button id="kds-history-toggle" class="btn btn-secondary btn-sm" style="border-radius:99px; height:32px; padding:0 12px; font-size:11px; font-weight:700; display:flex; align-items:center; gap:5px; cursor:pointer; background:var(--color-surface-container); color:var(--color-on-surface-variant); border:1px solid var(--color-surface-container-high); position:relative;">
          <span class="material-symbols-outlined" style="font-size:16px;">history</span>
          History
          ${fulfilledToday.length > 0 ? `<span style="position:absolute; top:-4px; right:-4px; width:18px; height:18px; border-radius:50%; background:#4ACF8E; color:#043A2B; font-size:10px; font-weight:900; display:flex; align-items:center; justify-content:center;">${fulfilledToday.length}</span>` : ''}
        </button>

        <div style="width:1px; height:24px; background:var(--color-surface-container-high);"></div>

        ${(() => {
          const fP = pending.filter(t => ticketMatchesStation(t, selectedStation));
          const fPr = preparing.filter(t => ticketMatchesStation(t, selectedStation));
          const fR = ready.filter(t => ticketMatchesStation(t, selectedStation));
          return `
        <div style="text-align:center;">
          <div style="font-size:22px; font-weight:900; color:#DC2626;">${fP.length}</div>
          <div class="text-label-md" style="color:var(--color-on-surface-variant); font-weight:700; text-transform:uppercase; font-size:10px;">Pending</div>
        </div>
        <div style="text-align:center;">
          <div style="font-size:22px; font-weight:900; color:#B45309;">${fPr.length}</div>
          <div class="text-label-md" style="color:var(--color-on-surface-variant); font-weight:700; text-transform:uppercase; font-size:10px;">Preparing</div>
        </div>
        <div style="text-align:center;">
          <div style="font-size:22px; font-weight:900; color:#047857;">${fR.length}</div>
          <div class="text-label-md" style="color:var(--color-on-surface-variant); font-weight:700; text-transform:uppercase; font-size:10px;">Ready</div>
        </div>
        `; })()}
      </div>
    </div>

    <!-- Station Filter Bar -->
    <div style="display:flex; align-items:center; gap:10px; padding:10px 20px; border-bottom:1px solid var(--color-surface-container-high); background:var(--color-surface); flex-shrink:0;">
      <span class="material-symbols-outlined" style="font-size:16px; color:var(--color-on-surface-variant);">filter_list</span>
      <div style="display:flex; gap:6px;">
        ${STATIONS.map(s => {
          const isActive = selectedStation === s.id;
          const bg = isActive ? 'rgba(255,184,0,0.15)' : 'transparent';
          const color = isActive ? '#FFB703' : 'var(--color-on-surface-variant)';
          const border = isActive ? '1px solid rgba(255,184,0,0.4)' : '1px solid transparent';
          const count = s.id === 'ALL'
            ? (pending.length + preparing.length + ready.length)
            : [...pending, ...preparing, ...ready].filter(t => ticketMatchesStation(t, s.id)).length;
          return `<button class="kds-station-filter" data-station="${s.id}"
            style="display:inline-flex; align-items:center; gap:5px; padding:5px 12px; border-radius:99px; font-size:11px; font-weight:${isActive ? '800' : '600'}; background:${bg}; color:${color}; border:${border}; cursor:pointer; transition:all 0.15s;">
            <span class="material-symbols-outlined" style="font-size:14px;">${s.icon}</span>
            ${s.label}
            <span style="background:${isActive ? 'rgba(255,184,0,0.25)' : 'var(--color-surface-container-high)'}; padding:1px 6px; border-radius:99px; font-size:10px; font-weight:800; font-family:var(--font-mono);">${count}</span>
          </button>`;
        }).join('')}
      </div>
    </div>

    <!-- Kanban Columns -->
    ${(() => {
      const fPending   = pending.filter(t => ticketMatchesStation(t, selectedStation));
      const fPreparing = preparing.filter(t => ticketMatchesStation(t, selectedStation));
      const fReady     = ready.filter(t => ticketMatchesStation(t, selectedStation));
      const noResults  = selectedStation !== 'ALL' && fPending.length === 0 && fPreparing.length === 0 && fReady.length === 0;
      return `
    <div class="kanban" style="flex:1; overflow:hidden;">
      <!-- Pending -->
      <div class="kanban__col">
        <div class="kanban__col-header" style="border-top:3px solid #DC2626;">
          <h3 class="kanban__col-title" style="color:var(--color-on-surface); font-weight:800;">🕐 Pending</h3>
          <span class="kanban__count kanban__count--pending">${fPending.length}</span>
        </div>
        <div class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          ${fPending.length === 0 
            ? `<div class="empty-state" style="padding:24px 0;"><span class="material-symbols-outlined" style="font-size:36px; opacity:0.3;">check_circle</span><p style="font-size:13px; font-weight:600;">${selectedStation !== 'ALL' ? 'No pending ' + selectedStation.toLowerCase() + ' tickets' : 'Queue is clear'}</p></div>`
            : fPending.map(t => renderTicketCard(t)).join('')
          }
        </div>
      </div>

      <!-- Preparing -->
      <div class="kanban__col">
        <div class="kanban__col-header" style="border-top:3px solid #FBAC03;">
          <h3 class="kanban__col-title" style="color:var(--color-on-surface); font-weight:800;">🔥 Preparing</h3>
          <span class="kanban__count kanban__count--preparing">${fPreparing.length}</span>
        </div>
        <div class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          ${fPreparing.length === 0
            ? `<div class="empty-state" style="padding:24px 0;"><span class="material-symbols-outlined" style="font-size:36px; opacity:0.3;">soup_kitchen</span><p style="font-size:13px; font-weight:600;">${selectedStation !== 'ALL' ? 'No ' + selectedStation.toLowerCase() + ' orders cooking' : 'Nothing cooking'}</p></div>`
            : fPreparing.map(t => renderTicketCard(t)).join('')
          }
        </div>
      </div>

      <!-- Ready -->
      <div class="kanban__col">
        <div class="kanban__col-header" style="border-top:3px solid #4ACF8E;">
          <h3 class="kanban__col-title" style="color:var(--color-on-surface); font-weight:800;">✅ Ready</h3>
          <span class="kanban__count kanban__count--ready">${fReady.length}</span>
        </div>
        <div class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          ${fReady.length === 0
            ? `<div class="empty-state" style="padding:24px 0;"><span class="material-symbols-outlined" style="font-size:36px; opacity:0.3;">emoji_food_beverage</span><p style="font-size:13px; font-weight:600;">${selectedStation !== 'ALL' ? 'No ' + selectedStation.toLowerCase() + ' orders ready' : 'Nothing ready yet'}</p></div>`
            : fReady.map(t => renderTicketCard(t)).join('')
          }
        </div>
      </div>
    </div>
    `; })()}
  </div>

  <!-- Ticket Detail Modal -->
  <div id="kds-ticket-modal" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:480px; width:95%; max-height:85vh; overflow-y:auto;">
      <div id="kds-ticket-modal-content"></div>
    </div>
  </div>

  <!-- History Drawer (slide-in from right) -->
  <div id="kds-history-drawer" style="display:none; position:fixed; top:0; right:0; bottom:0; width:420px; max-width:95vw; background:var(--color-surface); border-left:1px solid var(--color-surface-container-high); box-shadow:-8px 0 32px rgba(0,0,0,0.4); z-index:200; display:none; flex-direction:column; overflow:hidden;">
    <!-- Drawer Header -->
    <div style="display:flex; align-items:center; justify-content:space-between; padding:16px 20px; border-bottom:1px solid var(--color-surface-container-high); flex-shrink:0;">
      <div style="display:flex; align-items:center; gap:10px;">
        <span class="material-symbols-outlined" style="font-size:22px; color:#4ACF8E;">history</span>
        <div>
          <h3 class="text-headline-sm" style="font-size:16px;">Fulfilled Today</h3>
          <p class="text-label-md" style="color:var(--color-on-surface-variant); font-size:11px;">${fulfilledToday.length} order${fulfilledToday.length !== 1 ? 's' : ''} completed</p>
        </div>
      </div>
      <div style="display:flex; gap:8px; align-items:center;">
        ${fulfilledToday.length > 0 ? `<button id="kds-clear-history" class="btn btn-ghost btn-sm" style="font-size:11px; color:var(--color-error); gap:4px;">
          <span class="material-symbols-outlined" style="font-size:15px;">delete_sweep</span> Clear
        </button>` : ''}
        <button id="kds-close-history" class="btn-icon" style="width:32px; height:32px;">
          <span class="material-symbols-outlined" style="font-size:20px;">close</span>
        </button>
      </div>
    </div>
    <!-- Drawer Body -->
    <div id="kds-history-list" style="flex:1; overflow-y:auto; padding:12px 16px; display:flex; flex-direction:column; gap:10px;">
      ${fulfilledToday.length === 0
        ? `<div class="empty-state" style="padding:48px 0;"><span class="material-symbols-outlined" style="font-size:48px; opacity:0.25;">check_circle</span><p style="font-size:13px; font-weight:600; color:var(--color-on-surface-variant);">No orders fulfilled yet today.</p></div>`
        : fulfilledToday.map(t => {
            const total = ticketTotal(t);
            const prepTime = t.totalPrepMs ? elapsedLabel(t.totalPrepMs) : '—';
            const totalTime = t.totalWaitMs ? elapsedLabel(t.totalWaitMs) : '—';
            const fulfilledTime = new Date(t.fulfilledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            const orderTypeLabel = t.orderType === 'WALK_IN' ? 'Walk-in' : `Table ${t.table}`;
            return `
            <div style="padding:14px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; border-left:3px solid #4ACF8E;">
              <!-- Header -->
              <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
                <div style="display:flex; align-items:center; gap:8px;">
                  <span style="font-size:15px; font-weight:900; color:var(--color-on-surface);">#${String(t.orderId || '').substring(0, 6).toUpperCase()}</span>
                  <span class="chip" style="background:rgba(74,207,142,0.16); color:#4ACF8E; font-size:9px; font-weight:900; padding:1px 6px; border-radius:4px; text-transform:uppercase;">FULFILLED</span>
                </div>
                <span style="font-size:11px; color:var(--color-on-surface-variant); font-weight:600;">${fulfilledTime}</span>
              </div>
              <!-- Order Type -->
              <div style="font-size:12px; color:var(--color-on-surface-variant); font-weight:600; margin-bottom:6px;">
                <span class="material-symbols-outlined" style="font-size:13px; vertical-align:middle;">${t.orderType === 'WALK_IN' ? 'directions_walk' : 'table_bar'}</span>
                ${orderTypeLabel}
              </div>
              <!-- Items -->
              <div style="display:flex; flex-direction:column; gap:3px; margin-bottom:8px;">
                ${t.items.map(i => `<div style="font-size:12px; color:var(--color-on-surface); font-weight:600;"><span style="color:var(--color-on-surface-variant); font-weight:800;">${i.qty}×</span> ${i.name}</div>`).join('')}
              </div>
              <!-- Timers -->
              <div style="display:flex; gap:12px; padding-top:8px; border-top:1px dashed var(--color-surface-container-high); font-size:11px;">
                <div style="display:flex; align-items:center; gap:4px;">
                  <span class="material-symbols-outlined" style="font-size:13px; color:#B45309;">timer</span>
                  <span style="color:var(--color-on-surface-variant);">Prep:</span>
                  <span style="font-weight:800; color:var(--color-on-surface); font-family:var(--font-mono);">${prepTime}</span>
                </div>
                <div style="display:flex; align-items:center; gap:4px;">
                  <span class="material-symbols-outlined" style="font-size:13px; color:var(--color-on-surface-variant);">schedule</span>
                  <span style="color:var(--color-on-surface-variant);">Total:</span>
                  <span style="font-weight:800; color:var(--color-on-surface); font-family:var(--font-mono);">${totalTime}</span>
                </div>
                <div style="margin-left:auto; font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">
                  ${formatCurrency(total)}
                </div>
              </div>
            </div>
          `;
          }).join('')
      }
    </div>
  </div>

  <!-- History Drawer Backdrop -->
  <div id="kds-history-backdrop" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.5); z-index:199;"></div>
  `;
}

/* ── Ticket Card ─────────────────────────────────────────────────────────── */

function renderTicketCard(ticket) {
  const elapsed = ticket.prepStartTime ? elapsedLabel(Date.now() - ticket.prepStartTime) : null;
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

  if (ticket.status === 'PENDING') {
    accentColor = '#EF4444';
    statusBadge = `
      <span class="chip" style="background:rgba(239,68,68,0.14); border:1px solid rgba(239,68,68,0.35); color:#7F1D1D; font-size:10px; font-weight:900; padding:2px 8px; border-radius:6px; display:inline-flex; align-items:center; gap:5px; text-transform:uppercase; letter-spacing:0.04em;">
        <span style="width:6px; height:6px; border-radius:50%; background:#DC2626; display:inline-block;"></span>
        Pending
      </span>
    `;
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
    statusBadge = `
      <span class="chip" style="background:rgba(251,172,3,0.16); border:1px solid rgba(251,172,3,0.35); color:#78350F; font-size:10px; font-weight:900; padding:2px 8px; border-radius:6px; display:inline-flex; align-items:center; gap:5px; text-transform:uppercase; letter-spacing:0.04em;">
        <span style="width:6px; height:6px; border-radius:50%; background:#FBAC03; display:inline-block;"></span>
        Preparing
      </span>
    `;
    actionBtns = `
      <button class="btn btn-full kds-action-btn" data-id="${ticket.id}" data-action="READY" data-order="${ticket.orderId}"
        style="height:38px; font-weight:900; font-size:13px; background:#4ACF8E; color:#043A2B; border:none; border-radius:8px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer; box-shadow:0 2px 6px rgba(74,207,142,0.3);">
        <span class="material-symbols-outlined" style="font-size:18px;">check_circle</span> Mark Ready
      </button>
    `;
  } else if (ticket.status === 'READY') {
    accentColor = '#4ACF8E';
    borderStyle = 'border: 1.5px solid rgba(74,207,142,0.5);';
    statusBadge = `
      <span class="chip" style="background:rgba(74,207,142,0.16); border:1px solid rgba(74,207,142,0.35); color:#043A2B; font-size:10px; font-weight:900; padding:2px 8px; border-radius:6px; display:inline-flex; align-items:center; gap:5px; text-transform:uppercase; letter-spacing:0.04em;">
        <span style="width:6px; height:6px; border-radius:50%; background:#4ACF8E; display:inline-block;"></span>
        Ready
      </span>
    `;
    actionBtns = canFulfill ? `
      <button class="btn btn-full kds-action-btn" data-id="${ticket.id}" data-action="FULFILLED" data-order="${ticket.orderId}"
        style="height:38px; font-weight:800; font-size:13px; background:var(--color-surface-container-high); color:var(--color-on-surface); border:1px solid var(--color-surface-container-highest); border-radius:8px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
        <span class="material-symbols-outlined" style="font-size:18px;">clear_all</span> Clear / Served
      </button>
    ` : '';
  }

  const orderTypeLabel = ticket.orderType === 'WALK_IN' ? 'Walk-in' : `Table ${ticket.table}`;
  const orderTypeIcon  = ticket.orderType === 'WALK_IN' ? 'directions_walk' : 'table_bar';

  // Workspace origin badge for Kitchen KDS
  const workspaceOrigin = ticket.originWorkspace || ticket.origin_workspace || '';
  const workspaceBadge = workspaceOrigin ? `
    <span class="chip" style="background:${workspaceOrigin === 'RESTAURANT' ? 'rgba(75,220,161,0.16)' : 'rgba(255,184,3,0.16)'}; border:1px solid ${workspaceOrigin === 'RESTAURANT' ? 'rgba(75,220,161,0.35)' : 'rgba(255,184,3,0.35)'}; color:${workspaceOrigin === 'RESTAURANT' ? '#4BDCA1' : '#FFB703'}; font-size:9px; font-weight:900; padding:1px 6px; border-radius:4px; display:inline-flex; align-items:center; gap:3px; text-transform:uppercase;">
      <span class="material-symbols-outlined" style="font-size:11px;">${workspaceOrigin === 'RESTAURANT' ? 'restaurant' : 'local_bar'}</span>
      ${workspaceOrigin === 'RESTAURANT' ? 'Restaurant' : 'Bar & Grill'}
    </span>
  ` : '';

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
              ${ticketStationBadge(ticket)}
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
          ${ticket.items.map(item => `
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
        <div style="display:flex; flex-direction:column; gap:6px; margin-top:4px;" onclick="event.stopPropagation()">
          ${actionBtns}
          <!-- Cancel / Refund Action Button -->
          <button class="kds-cancel-btn" data-id="${ticket.id}" data-order="${ticket.orderId}" data-paid="${isPaid ? '1' : '0'}"
            style="width:100%; height:32px; background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.25); color:#7F1D1D; font-weight:800; font-size:11px; border-radius:8px; display:flex; align-items:center; justify-content:center; gap:5px; cursor:pointer; transition:all var(--duration-fast);" onmouseover="this.style.background='rgba(239,68,68,0.18)'" onmouseout="this.style.background='rgba(239,68,68,0.1)'">
            <span class="material-symbols-outlined" style="font-size:15px; color:#DC2626;">cancel</span>
            Reject Order
          </button>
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
  const orderTypeLabel = ticket.orderType === 'WALK_IN' ? 'Walk-in Customer' : `Table ${ticket.table}`;
  const canFulfillModal = staffStore.hasPermission(getRole(), 'Fulfill Orders');
  const tx = transactionStore.getByOrderId(ticket.orderId);
  const isPaid = !!(tx && tx.status !== 'REFUNDED') || !!ticket.isPaid;

  return `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
      <div>
        <div class="text-headline-sm" style="color:var(--color-on-surface); font-weight:900;">Order #${String(ticket.orderId || '').substring(0, 6).toUpperCase()} — ${orderTypeLabel}</div>
        <div class="text-label-md text-on-surface-variant mt-1" style="font-weight:600;">
          ${ticket.items.length} items
          ${elapsed ? ` · Prep time: <strong style="color:#B45309;">${elapsed}</strong>` : ''}
          ${isPaid ? ` · <span style="color:#043A2B; font-weight:900; background:rgba(74,207,142,0.18); padding:1px 6px; border-radius:4px;">PAID</span>` : ''}
        </div>
      </div>
      <button class="btn-icon" id="kds-modal-close"><span class="material-symbols-outlined">close</span></button>
    </div>

    <!-- Full Item List -->
    <div style="display:flex; flex-direction:column; gap:10px; margin-bottom:20px;">
      ${ticket.items.map((item, i) => `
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

      <button class="btn btn-full kds-modal-cancel-btn" data-id="${ticket.id}" data-order="${ticket.orderId}" data-paid="${isPaid ? '1' : '0'}"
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

function handleCancelOrder(ticketId, orderId, isPaid) {
    const orderNum = String(orderId || '').substring(0, 6).toUpperCase();
    const confirmMsg = `Are you sure you want to REJECT Order #${orderNum}?\n\nThis will remove it from the KDS and alert the POS cashier to handle the refund.`;
  
    if (!window.confirm(confirmMsg)) return;
  
    try {
      // 1. Remove ticket from KDS queue
      const removed = kdsStore.removeTicket(ticketId);
  
      // 2. Broadcast rejection via WebSocket
      updateSubTicketStatus(orderId, ticketId, 'REJECTED').catch(console.error);
      const rejectPayload = {
        order_id: orderId,
        sub_ticket_id: ticketId,
        table: removed?.table,
        isPaid: isPaid,
        timestamp: Date.now(),
        items: removed?.items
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
  
      showToast(`Order #${orderNum} rejected. POS cashier notified.`, 'success');
  } catch (err) {
    console.error('Failed to cancel order:', err);
    showToast('Failed to cancel order', 'error');
  }
}

/* ── Event Bindings ──────────────────────────────────────────────────────── */

function bindEvents(el) {
  // Sound toggle button
  el.querySelector('#kds-sound-toggle')?.addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    renderKanban(el);
    bindEvents(el);
    showToast(soundEnabled ? 'KDS alerts enabled' : 'KDS alerts muted', 'info');
  });

  // History toggle — open drawer
  el.querySelector('#kds-history-toggle')?.addEventListener('click', () => {
    const drawer = document.getElementById('kds-history-drawer');
    const backdrop = document.getElementById('kds-history-backdrop');
    if (drawer) { drawer.style.display = 'flex'; }
    if (backdrop) { backdrop.style.display = 'block'; }
    // Re-render history content
    renderHistoryList(el);
  });

  // History close button
  el.querySelector('#kds-close-history')?.addEventListener('click', () => {
    closeHistoryDrawer();
  });

  // History backdrop click to close
  document.getElementById('kds-history-backdrop')?.addEventListener('click', () => {
    closeHistoryDrawer();
  });

  // Clear history button
  el.querySelector('#kds-clear-history')?.addEventListener('click', () => {
    if (!window.confirm('Clear all fulfilled tickets from today?')) return;
    kdsStore.clearFulfilled();
    closeHistoryDrawer();
    renderKanban(el);
    bindEvents(el);
    showToast('History cleared', 'info');
  });

  // Station filter pills
  el.querySelectorAll('.kds-station-filter').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedStation = btn.dataset.station;
      renderKanban(el);
      bindEvents(el);
    });
  });

  // Kanban action buttons (Start / Mark Ready / Clear)
  el.querySelectorAll('.kds-action-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const { id, action, order } = btn.dataset;
      kdsStore.updateStatus(id, action);
      updateSubTicketStatus(order, id, action).catch(console.error);
      ws.send({
        type: 'ORDER_STATUS_CHANGED',
        payload: { order_id: order, sub_ticket_id: id, status: action }
      });
    });
  });

  // Cancel order button on card
  el.querySelectorAll('.kds-cancel-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const { id, order, paid } = btn.dataset;
      handleCancelOrder(id, order, paid === '1');
    });
  });

  // Card click → open detail modal
  el.querySelectorAll('.kds-ticket-expand').forEach(card => {
    card.addEventListener('click', () => {
      const ticket = kdsStore.getTicketById(card.dataset.ticketId);
      if (!ticket) return;

      const modal = el.querySelector('#kds-ticket-modal');
      const content = el.querySelector('#kds-ticket-modal-content');
      content.innerHTML = renderTicketModal(ticket);
      modal.style.display = 'flex';

      // Close button inside modal
      content.querySelector('#kds-modal-close').addEventListener('click', () => {
        modal.style.display = 'none';
      });

      // Modal action button
      const modalActionBtn = content.querySelector('.kds-modal-action-btn');
      if (modalActionBtn) {
        modalActionBtn.addEventListener('click', () => {
          const { id, action } = modalActionBtn.dataset;
          kdsStore.updateStatus(id, action);
          updateSubTicketStatus(ticket.orderId, id, action).catch(console.error);
          ws.send({
            type: 'ORDER_STATUS_CHANGED',
            payload: { order_id: ticket.orderId, sub_ticket_id: id, status: action }
          });
          modal.style.display = 'none';
        });
      }

      // Modal cancel button
      const modalCancelBtn = content.querySelector('.kds-modal-cancel-btn');
      if (modalCancelBtn) {
        modalCancelBtn.addEventListener('click', () => {
          const { id, order, paid } = modalCancelBtn.dataset;
          modal.style.display = 'none';
          handleCancelOrder(id, order, paid === '1');
        });
      }

      // Retry print button
      const retryPrintBtn = content.querySelector('.kds-modal-retry-print-btn');
      if (retryPrintBtn) {
        retryPrintBtn.addEventListener('click', async () => {
          const { id, order } = retryPrintBtn.dataset;
          try {
            retryPrintBtn.disabled = true;
            retryPrintBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px; color:#0284C7;">sync</span> Retrying...';
            await retrySubTicketPrint(order, id);
            showToast('Print job sent to printer', 'success');
          } catch (err) {
            console.error('Failed to retry print:', err);
            showToast('Failed to trigger print job', 'error');
          } finally {
            modal.style.display = 'none';
          }
        });
      }
    });
  });

  // Close modal on backdrop click
  const modal = el.querySelector('#kds-ticket-modal');
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.style.display = 'none';
    });
  }
}

/* ── History Drawer Helpers ──────────────────────────────────────────────── */

function closeHistoryDrawer() {
  const drawer = document.getElementById('kds-history-drawer');
  const backdrop = document.getElementById('kds-history-backdrop');
  if (drawer) drawer.style.display = 'none';
  if (backdrop) backdrop.style.display = 'none';
}

function renderHistoryList(el) {
  const listEl = document.getElementById('kds-history-list');
  if (!listEl) return;

  const fulfilledToday = kdsStore.getFulfilledToday();
  const clearBtn = el.querySelector('#kds-clear-history');
  if (clearBtn) clearBtn.style.display = fulfilledToday.length > 0 ? 'inline-flex' : 'none';

  if (fulfilledToday.length === 0) {
    listEl.innerHTML = `<div class="empty-state" style="padding:48px 0;"><span class="material-symbols-outlined" style="font-size:48px; opacity:0.25;">check_circle</span><p style="font-size:13px; font-weight:600; color:var(--color-on-surface-variant);">No orders fulfilled yet today.</p></div>`;
    return;
  }

  listEl.innerHTML = fulfilledToday.map(t => {
    const total = ticketTotal(t);
    const prepTime = t.totalPrepMs ? elapsedLabel(t.totalPrepMs) : '—';
    const totalTime = t.totalWaitMs ? elapsedLabel(t.totalWaitMs) : '—';
    const fulfilledTime = new Date(t.fulfilledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const orderTypeLabel = t.orderType === 'WALK_IN' ? 'Walk-in' : `Table ${t.table}`;
    return `
    <div style="padding:14px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; border-left:3px solid #4ACF8E;">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span style="font-size:15px; font-weight:900; color:var(--color-on-surface);">#${String(t.orderId || '').substring(0, 6).toUpperCase()}</span>
          <span class="chip" style="background:rgba(74,207,142,0.16); color:#4ACF8E; font-size:9px; font-weight:900; padding:1px 6px; border-radius:4px; text-transform:uppercase;">FULFILLED</span>
        </div>
        <span style="font-size:11px; color:var(--color-on-surface-variant); font-weight:600;">${fulfilledTime}</span>
      </div>
      <div style="font-size:12px; color:var(--color-on-surface-variant); font-weight:600; margin-bottom:6px;">
        <span class="material-symbols-outlined" style="font-size:13px; vertical-align:middle;">${t.orderType === 'WALK_IN' ? 'directions_walk' : 'table_bar'}</span>
        ${orderTypeLabel}
      </div>
      <div style="display:flex; flex-direction:column; gap:3px; margin-bottom:8px;">
        ${t.items.map(i => `<div style="font-size:12px; color:var(--color-on-surface); font-weight:600;"><span style="color:var(--color-on-surface-variant); font-weight:800;">${i.qty}×</span> ${i.name}</div>`).join('')}
      </div>
      <div style="display:flex; gap:12px; padding-top:8px; border-top:1px dashed var(--color-surface-container-high); font-size:11px;">
        <div style="display:flex; align-items:center; gap:4px;">
          <span class="material-symbols-outlined" style="font-size:13px; color:#B45309;">timer</span>
          <span style="color:var(--color-on-surface-variant);">Prep:</span>
          <span style="font-weight:800; color:var(--color-on-surface); font-family:var(--font-mono);">${prepTime}</span>
        </div>
        <div style="display:flex; align-items:center; gap:4px;">
          <span class="material-symbols-outlined" style="font-size:13px; color:var(--color-on-surface-variant);">schedule</span>
          <span style="color:var(--color-on-surface-variant);">Total:</span>
          <span style="font-weight:800; color:var(--color-on-surface); font-family:var(--font-mono);">${totalTime}</span>
        </div>
        <div style="margin-left:auto; font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">
          ${formatCurrency(total)}
        </div>
      </div>
    </div>
  `;
  }).join('');
}
