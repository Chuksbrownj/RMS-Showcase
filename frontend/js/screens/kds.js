/**
 * screens/kds.js — Kitchen Display System
 * Full Kanban with Pending → Preparing (live prep timer) → Ready pipeline,
 * action buttons per state, ticket expansion modal with full line-item details.
 */

import { kdsStore }            from '../kdsStore.js';
import { updateSubTicketStatus } from '../api.js';
import { ws }                  from '../ws.js';
import { staffStore }          from '../staffStore.js';
import { getRole }             from '../auth.js';
import { formatCurrency }      from '../formatCurrency.js';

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
    <div style="display:flex; align-items:center; justify-content:space-between; padding:12px 20px 10px; border-bottom:1px solid var(--color-surface-container-high); background:var(--color-surface-container); flex-shrink:0;">
      <div style="display:flex; align-items:center; gap:12px;">
        <span class="material-symbols-outlined text-primary" style="font-size:28px;">restaurant</span>
        <div>
          <div class="text-headline-sm">Kitchen Display</div>
          <div class="text-label-md text-on-surface-variant">Live ticket pipeline</div>
        </div>
      </div>
      <div style="display:flex; gap:16px; align-items:center;">
        <div style="text-align:center;">
          <div style="font-size:22px; font-weight:800; color:var(--color-error);">${pending.length}</div>
          <div class="text-label-md text-on-surface-variant">Pending</div>
        </div>
        <div style="text-align:center;">
          <div style="font-size:22px; font-weight:800; color:#FFB703;">${preparing.length}</div>
          <div class="text-label-md text-on-surface-variant">Preparing</div>
        </div>
        <div style="text-align:center;">
          <div style="font-size:22px; font-weight:800; color:#4BDCA1;">${ready.length}</div>
          <div class="text-label-md text-on-surface-variant">Ready</div>
        </div>
      </div>
    </div>

    <!-- Kanban Columns -->
    <div class="kanban" style="flex:1; overflow:hidden;">
      <!-- Pending -->
      <div class="kanban__col">
        <div class="kanban__col-header" style="border-top:3px solid var(--color-error);">
          <h3 class="kanban__col-title">🕐 Pending</h3>
          <span class="kanban__count kanban__count--pending">${pending.length}</span>
        </div>
        <div class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          ${pending.length === 0 
            ? `<div class="empty-state" style="padding:24px 0;"><span class="material-symbols-outlined" style="font-size:36px; opacity:0.3;">check_circle</span><p style="font-size:13px;">Queue is clear</p></div>`
            : pending.map(t => renderTicketCard(t)).join('')
          }
        </div>
      </div>

      <!-- Preparing -->
      <div class="kanban__col">
        <div class="kanban__col-header" style="border-top:3px solid #FFB703;">
          <h3 class="kanban__col-title">🔥 Preparing</h3>
          <span class="kanban__count kanban__count--preparing">${preparing.length}</span>
        </div>
        <div class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          ${preparing.length === 0
            ? `<div class="empty-state" style="padding:24px 0;"><span class="material-symbols-outlined" style="font-size:36px; opacity:0.3;">soup_kitchen</span><p style="font-size:13px;">Nothing cooking</p></div>`
            : preparing.map(t => renderTicketCard(t)).join('')
          }
        </div>
      </div>

      <!-- Ready -->
      <div class="kanban__col">
        <div class="kanban__col-header" style="border-top:3px solid #4BDCA1;">
          <h3 class="kanban__col-title">✅ Ready</h3>
          <span class="kanban__count kanban__count--ready">${ready.length}</span>
        </div>
        <div class="kanban__col-body" style="overflow-y:auto; flex:1; min-height:0; display:flex; flex-direction:column; gap:12px; padding:12px;">
          ${ready.length === 0
            ? `<div class="empty-state" style="padding:24px 0;"><span class="material-symbols-outlined" style="font-size:36px; opacity:0.3;">emoji_food_beverage</span><p style="font-size:13px;">Nothing ready yet</p></div>`
            : ready.map(t => renderTicketCard(t)).join('')
          }
        </div>
      </div>
    </div>
  </div>

  <!-- Ticket Detail Modal -->
  <div id="kds-ticket-modal" class="modal-overlay" style="display:none;">
    <div class="modal-card" style="max-width:480px; width:95%; max-height:80vh; overflow-y:auto;">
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

  let accentColor = '#CF4B4B'; // pending = red
  let statusBadge = '';
  let actionBtns = '';
  let borderStyle = urgent ? 'border:1.5px solid var(--color-error);' : 'border:1px solid var(--color-surface-container-high);';

  if (ticket.status === 'PENDING') {
    accentColor = '#CF4B4B';
    statusBadge = `<span class="chip" style="background:rgba(207,75,75,0.2); color:#ff7b7b; font-size:10px;">PENDING</span>`;
    actionBtns = `
      <button class="btn btn-secondary btn-full kds-action-btn" data-id="${ticket.id}" data-action="PREPARING" data-order="${ticket.orderId}"
        style="height:38px; font-weight:700; border-color:rgba(255,184,0,0.4); color:#FFB703;">
        <span class="material-symbols-outlined" style="font-size:16px;">play_arrow</span> Start Preparing
      </button>
    `;
  } else if (ticket.status === 'PREPARING') {
    accentColor = '#FFB703';
    borderStyle = urgent ? 'border:2px solid var(--color-error); animation: pulse-border 1.5s infinite;' : 'border:1px solid rgba(255,184,0,0.4);';
    statusBadge = `<span class="chip" style="background:rgba(255,184,0,0.2); color:#FFB703; font-size:10px;">🔥 PREPARING</span>`;
    actionBtns = `
      <button class="btn btn-primary btn-full kds-action-btn" data-id="${ticket.id}" data-action="READY" data-order="${ticket.orderId}"
        style="height:38px; font-weight:700; background:#4BDCA1; color:#0d1f17;">
        <span class="material-symbols-outlined" style="font-size:16px;">check_circle</span> Mark Ready
      </button>
    `;
  } else if (ticket.status === 'READY') {
    accentColor = '#4BDCA1';
    borderStyle = 'border:1px solid rgba(75,220,161,0.4);';
    statusBadge = `<span class="chip" style="background:rgba(75,220,161,0.2); color:#4BDCA1; font-size:10px;">✅ READY</span>`;
    actionBtns = canFulfill ? `
      <button class="btn btn-ghost btn-full kds-action-btn" data-id="${ticket.id}" data-action="FULFILLED" data-order="${ticket.orderId}"
        style="height:38px; font-weight:700; color:var(--color-on-surface-variant);">
        <span class="material-symbols-outlined" style="font-size:16px;">clear_all</span> Clear / Served
      </button>
    ` : '';
  }

  const orderTypeLabel = ticket.orderType === 'WALK_IN' ? 'Walk-in' : `Table ${ticket.table}`;
  const orderTypeIcon  = ticket.orderType === 'WALK_IN' ? 'directions_walk' : 'table_bar';

  return `
    <div class="ticket-card shadow-card kds-ticket-expand" data-ticket-id="${ticket.id}"
      style="position:relative; cursor:pointer; ${borderStyle} border-radius:12px; overflow:hidden; background:var(--color-surface-container); flex-shrink:0; min-height:120px;">

      <!-- Color Accent Bar -->
      <div class="ticket-card__accent" style="background:${accentColor};"></div>

      <div style="padding:14px 14px 10px;">
        <!-- Header Row -->
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
          <div>
            <div style="display:flex; align-items:center; gap:6px; margin-bottom:4px;">
              <span class="text-headline-sm text-primary">#${ticket.orderId.split('_').pop()}</span>
              ${statusBadge}
              ${urgent ? `<span class="chip" style="background:rgba(207,75,75,0.3); color:var(--color-error); font-size:10px; animation: pulse-text 1s infinite;">⚠ URGENT</span>` : ''}
            </div>
            <div style="display:flex; align-items:center; gap:6px;" class="text-label-md text-on-surface-variant">
              <span class="material-symbols-outlined" style="font-size:14px;">${orderTypeIcon}</span>
              ${orderTypeLabel}
            </div>
          </div>

          <!-- Timer -->
          <div style="text-align:right;">
            ${elapsed
              ? `<div class="kds-prep-timer" data-ticket-id="${ticket.id}" style="font-family:var(--font-mono); font-size:16px; font-weight:800; color:${urgent ? 'var(--color-error)' : '#FFB703'};">
                   ${elapsed}
                 </div>
                 <div class="text-label-md text-on-surface-variant">prep time</div>`
              : `<div style="font-family:var(--font-mono); font-size:13px; color:var(--color-on-surface-variant);">${arrivedElapsed}</div>
                 <div class="text-label-md text-on-surface-variant">waiting</div>`
            }
          </div>
        </div>

        <!-- Items Summary (all items shown) -->
        <div style="margin-bottom:12px; border-top:1px solid var(--color-surface-container-high); padding-top:10px;">
          ${ticket.items.map(item => `
            <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
              <span class="text-body-sm ${item.strike ? 'text-on-surface-variant' : 'text-on-surface'}" style="${item.strike ? 'text-decoration:line-through;' : 'font-weight:600;'}">
                ${item.qty}× ${item.name}
              </span>
              ${item.notes ? `<span class="text-label-md text-tertiary-fixed-dim" style="font-style:italic; font-size:11px;">${item.notes}</span>` : ''}
            </div>
          `).join('')}
        </div>

        <!-- Total & Action Row -->
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:8px;">
          <div class="text-price text-on-surface" style="font-size:14px;">
            Total: <span style="font-weight:800; color:var(--color-primary);">${formatCurrency(total)}</span>
          </div>
          <div style="display:flex; align-items:center; gap:4px; color:var(--color-on-surface-variant); font-size:11px;">
            <span class="material-symbols-outlined" style="font-size:14px;">open_in_full</span> View details
          </div>
        </div>

        <!-- Action Button (stop propagation so it doesn't trigger modal) -->
        <div onclick="event.stopPropagation()">
          ${actionBtns}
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
      if (isUrgent(ticket)) timerEl.style.color = 'var(--color-error)';
    }
  });
}

/* ── Ticket Detail Modal ─────────────────────────────────────────────────── */

function renderTicketModal(ticket) {
  const elapsed = ticket.prepStartTime ? elapsedLabel(Date.now() - ticket.prepStartTime) : null;
  const total = ticketTotal(ticket);
  const orderTypeLabel = ticket.orderType === 'WALK_IN' ? 'Walk-in Customer' : `Table ${ticket.table}`;
  const canFulfillModal = staffStore.hasPermission(getRole(), 'Fulfill Orders');

  return `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
      <div>
        <div class="text-headline-sm">Order #${ticket.orderId.split('_').pop()} — ${orderTypeLabel}</div>
        <div class="text-label-md text-on-surface-variant mt-1">
          ${ticket.items.length} items
          ${elapsed ? ` · Prep time: <strong style="color:#FFB703;">${elapsed}</strong>` : ''}
        </div>
      </div>
      <button class="btn-icon" id="kds-modal-close"><span class="material-symbols-outlined">close</span></button>
    </div>

    <!-- Full Item List -->
    <div style="display:flex; flex-direction:column; gap:10px; margin-bottom:20px;">
      ${ticket.items.map((item, i) => `
        <div style="display:flex; justify-content:space-between; align-items:flex-start; padding:12px; border-radius:10px; background:${item.strike ? 'rgba(75,220,161,0.05)' : 'var(--color-surface-container)'}; border:1px solid var(--color-surface-container-high);">
          <div style="display:flex; gap:12px; align-items:flex-start;">
            <div style="width:28px; height:28px; border-radius:6px; background:var(--color-primary-container); color:var(--color-on-primary-container); display:flex; align-items:center; justify-content:center; font-weight:800; font-size:14px; flex-shrink:0;">
              ${item.qty}
            </div>
            <div>
              <div class="text-body-md ${item.strike ? 'text-on-surface-variant' : ''}" style="${item.strike ? 'text-decoration:line-through;' : 'font-weight:600;'}">
                ${item.name}
              </div>
              ${item.notes ? `
                <div class="text-label-md mt-1" style="color:#FFB703; font-style:italic;">
                  <span class="material-symbols-outlined" style="font-size:12px; vertical-align:middle;">edit_note</span>
                  ${item.notes}
                </div>
              ` : ''}
            </div>
          </div>
          <div class="text-price text-primary" style="font-size:14px; white-space:nowrap; font-weight:700;">
            ${formatCurrency((item.price || 0) * (item.qty || 1))}
          </div>
        </div>
      `).join('')}
    </div>

    <!-- Totals -->
    <div style="border-top:1px dashed var(--color-surface-container-high); padding-top:14px; margin-bottom:16px;">
      <div style="display:flex; justify-content:space-between;" class="text-headline-sm">
        <span>Order Total</span>
        <span class="text-primary font-bold">${formatCurrency(total)}</span>
      </div>
    </div>

    <!-- Status Action -->
    ${ticket.status === 'PENDING' ? `
      <button class="btn btn-secondary btn-full kds-modal-action-btn" data-id="${ticket.id}" data-action="PREPARING"
        style="height:44px; color:#FFB703; border-color:rgba(255,184,0,0.4); font-weight:700;">
        <span class="material-symbols-outlined" style="font-size:18px;">play_arrow</span> Start Preparing
      </button>
    ` : ticket.status === 'PREPARING' ? `
      <button class="btn btn-primary btn-full kds-modal-action-btn" data-id="${ticket.id}" data-action="READY"
        style="height:44px; background:#4BDCA1; color:#0d1f17; font-weight:700;">
        <span class="material-symbols-outlined" style="font-size:18px;">check_circle</span> Mark Ready to Serve
      </button>
    ` : canFulfillModal ? `
      <button class="btn btn-ghost btn-full kds-modal-action-btn" data-id="${ticket.id}" data-action="FULFILLED"
        style="height:44px; color:var(--color-on-surface-variant); font-weight:700;">
        <span class="material-symbols-outlined" style="font-size:18px;">clear_all</span> Clear — Order Served
      </button>
    ` : ''}
  `;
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
