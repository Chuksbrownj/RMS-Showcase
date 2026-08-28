import { kdsStore }            from '../kdsStore.js';
import { updateSubTicketStatus } from '../api.js';
import { ws }                  from '../ws.js';
import { staffStore }          from '../staffStore.js';
import { getRole }             from '../auth.js';
import { formatCurrency }      from '../formatCurrency.js';
import { transactionStore }    from '../transactionStore.js';
import { posStore }            from '../posStore.js';
import { auditLogStore }       from '../utils/auditLogStore.js';
import { showToast }           from '../main.js';

let unsubscribe = null;
let timerInterval = null;

/* ── Helpers ─────────────────────────────────────────────────────────────── */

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
  if (unsubscribe) unsubscribe();
  if (timerInterval) clearInterval(timerInterval);

  unsubscribe = kdsStore.subscribe(() => {
    renderKanban(el);
    bindEvents(el);
  });

  renderKanban(el);
  bindEvents(el);

  // Tick timers every second without full re-render
  timerInterval = setInterval(() => updateTimers(el), 1000);
}

/* ── Kanban Renderer ─────────────────────────────────────────────────────── */

function renderKanban(el) {
  const { pending, preparing, ready } = kdsStore.getState();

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
        <div style="text-align:center;">
          <div style="font-size:22px; font-weight:900; color:#DC2626;">${pending.length}</div>
          <div class="text-label-md" style="color:var(--color-on-surface-variant); font-weight:700; text-transform:uppercase; font-size:10px;">Pending</div>
        </div>
        <div style="text-align:center;">
          <div style="font-size:22px; font-weight:900; color:#B45309;">${preparing.length}</div>
          <div class="text-label-md" style="color:var(--color-on-surface-variant); font-weight:700; text-transform:uppercase; font-size:10px;">Preparing</div>
        </div>
        <div style="text-align:center;">
          <div style="font-size:22px; font-weight:900; color:#047857;">${ready.length}</div>
          <div class="text-label-md" style="color:var(--color-on-surface-variant); font-weight:700; text-transform:uppercase; font-size:10px;">Ready</div>
        </div>
      </div>
    </div>

    <!-- Kanban Columns -->
    <div class="kanban" style="flex:1; overflow:hidden;">
      <!-- Pending -->
      <div class="kanban__col">
        <div class="kanban__col-header" style="border-top:3px solid #DC2626;">
          <h3 class="kanban__col-title" style="color:var(--color-on-surface); font-weight:800;">🕐 Pending</h3>
          <span class="kanban__count kanban__count--pending">${pending.length}</span>
        </div>
        <div class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          ${pending.length === 0 
            ? `<div class="empty-state" style="padding:24px 0;"><span class="material-symbols-outlined" style="font-size:36px; opacity:0.3;">check_circle</span><p style="font-size:13px; font-weight:600;">Queue is clear</p></div>`
            : pending.map(t => renderTicketCard(t)).join('')
          }
        </div>
      </div>

      <!-- Preparing -->
      <div class="kanban__col">
        <div class="kanban__col-header" style="border-top:3px solid #FBAC03;">
          <h3 class="kanban__col-title" style="color:var(--color-on-surface); font-weight:800;">🔥 Preparing</h3>
          <span class="kanban__count kanban__count--preparing">${preparing.length}</span>
        </div>
        <div class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          ${preparing.length === 0
            ? `<div class="empty-state" style="padding:24px 0;"><span class="material-symbols-outlined" style="font-size:36px; opacity:0.3;">soup_kitchen</span><p style="font-size:13px; font-weight:600;">Nothing cooking</p></div>`
            : preparing.map(t => renderTicketCard(t)).join('')
          }
        </div>
      </div>

      <!-- Ready -->
      <div class="kanban__col">
        <div class="kanban__col-header" style="border-top:3px solid #4ACF8E;">
          <h3 class="kanban__col-title" style="color:var(--color-on-surface); font-weight:800;">✅ Ready</h3>
          <span class="kanban__count kanban__count--ready">${ready.length}</span>
        </div>
        <div class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          ${ready.length === 0
            ? `<div class="empty-state" style="padding:24px 0;"><span class="material-symbols-outlined" style="font-size:36px; opacity:0.3;">emoji_food_beverage</span><p style="font-size:13px; font-weight:600;">Nothing ready yet</p></div>`
            : ready.map(t => renderTicketCard(t)).join('')
          }
        </div>
      </div>
    </div>
  </div>

  <!-- Ticket Detail Modal -->
  <div id="kds-ticket-modal" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:480px; width:95%; max-height:85vh; overflow-y:auto;">
      <div id="kds-ticket-modal-content"></div>
    </div>
  </div>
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
              <span class="text-headline-sm" style="color:var(--color-on-surface); font-weight:900; font-size:18px;">#${ticket.orderId.split('_').pop()}</span>
              ${statusBadge}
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
            ${isPaid ? 'Cancel & Refund' : 'Cancel Order'}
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
        <div class="text-headline-sm" style="color:var(--color-on-surface); font-weight:900;">Order #${ticket.orderId.split('_').pop()} — ${orderTypeLabel}</div>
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
        ${isPaid ? 'Cancel & Refund' : 'Cancel Order'}
      </button>
    </div>
  `;
}

/* ── Cancel Order Handler ────────────────────────────────────────────────── */

function handleCancelOrder(ticketId, orderId, isPaid) {
  const orderNum = orderId.split('_').pop();
  const confirmMsg = isPaid
    ? `Are you sure you want to cancel Order #${orderNum}?\n\nThis order has already been PAID and will automatically trigger a refund in the transaction ledger.`
    : `Are you sure you want to cancel Order #${orderNum}?`;

  if (!window.confirm(confirmMsg)) return;

  try {
    // 1. Remove ticket from KDS queue
    const removed = kdsStore.removeTicket(ticketId);

    // 2. If paid, trigger refund in transaction ledger
    if (isPaid) {
      transactionStore.refundTransaction(orderId, 'Order cancelled from KDS');
    }

    // 3. Clear open tab from POS store if table tab exists
    if (removed?.table) {
      posStore.clearCart(removed.table);
    }

    // 4. Update backend API & broadcast cancellation via WebSocket
    updateSubTicketStatus(orderId, ticketId, 'CANCELLED').catch(console.error);
    ws.send({
      type: 'ORDER_CANCELLED',
      payload: {
        order_id: orderId,
        sub_ticket_id: ticketId,
        refunded: isPaid,
        timestamp: Date.now()
      }
    });

    // 5. Log audit mutation
    auditLogStore.logMutation({
      action: isPaid ? 'REFUND' : 'DELETE',
      module: 'ROSTER',
      actor: 'Kitchen Staff',
      target: `Order #${orderNum}`,
      details: isPaid 
        ? `Cancelled and refunded Order #${orderNum} from KDS` 
        : `Cancelled Order #${orderNum} from KDS`
    });

    showToast(`Order #${orderNum} ${isPaid ? 'cancelled & refunded' : 'cancelled'}`, 'success');
  } catch (err) {
    console.error('Failed to cancel order:', err);
    showToast('Failed to cancel order', 'error');
  }
}

/* ── Event Bindings ──────────────────────────────────────────────────────── */

function bindEvents(el) {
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
