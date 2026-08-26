/**
 * screens/kds.js — Kitchen Display System
 * Subscribes to WS for KDS_NEW_SUBTICKET events.
 * Manages Kanban drag-and-drop state.
 */

import { ws } from '../ws.js';
import { updateSubTicketStatus } from '../api.js';

let pending = [];
let preparing = [];
let ready = [];

export function mountKds(el) {
  // Demo initial state
  pending = [
    { id: 'sub_1', orderId: 'ord_1', table: '12', items: [{name: 'Truffle Burger', qty: 1, notes: 'Extra spicy'}], time: '02m 14s', status: 'PENDING' },
    { id: 'sub_2', orderId: 'ord_1', table: '12', items: [{name: 'Garlic Fries', qty: 1}], time: '02m 14s', status: 'PENDING' }
  ];
  preparing = [
    { id: 'sub_3', orderId: 'ord_2', table: '04', items: [{name: 'Ribeye Steak', qty: 2, notes: 'Medium Rare'}], time: '12m 04s', status: 'PREPARING' }
  ];
  ready = [
    { id: 'sub_4', orderId: 'ord_3', table: 'Takeout', items: [{name: 'Vegan Bowl', qty: 1, strike: true}], time: '18m total', status: 'READY' }
  ];

  el.innerHTML = renderKds();
  bindEvents(el);
  
  // Listen for new tickets
  ws.on('KDS_NEW_SUBTICKET', (payload) => {
    pending.push(payload);
    el.innerHTML = renderKds(); // Simple re-render for now
    bindEvents(el);
  });
}

function renderKds() {
  return `
  <div class="kanban" style="height:100vh;padding-top:64px;margin-top:-64px;">
    <!-- Pending -->
    <div class="kanban__col">
      <div class="kanban__col-header">
        <h3 class="kanban__col-title">Pending</h3>
        <span class="kanban__count kanban__count--pending">${pending.length}</span>
      </div>
      <div class="kanban__col-body">
        ${pending.map(renderTicket).join('')}
      </div>
    </div>
    
    <!-- Preparing -->
    <div class="kanban__col">
      <div class="kanban__col-header">
        <h3 class="kanban__col-title">Preparing</h3>
        <span class="kanban__count kanban__count--preparing">${preparing.length}</span>
      </div>
      <div class="kanban__col-body">
        ${preparing.map(renderTicket).join('')}
      </div>
    </div>
    
    <!-- Ready -->
    <div class="kanban__col" style="opacity:0.8;">
      <div class="kanban__col-header">
        <h3 class="kanban__col-title">Ready</h3>
        <span class="kanban__count kanban__count--ready">${ready.length}</span>
      </div>
      <div class="kanban__col-body">
        ${ready.map(renderTicket).join('')}
      </div>
    </div>
  </div>`;
}

function renderTicket(ticket) {
  let cls = 'ticket-card--pending';
  let btnCls = 'btn-secondary';
  let btnText = 'Start Preparing';
  let btnIcon = 'arrow_forward';
  let action = 'start';
  
  if (ticket.status === 'PREPARING') {
    cls = 'ticket-card--preparing';
    btnCls = 'btn-primary';
    btnText = 'Mark Ready';
    btnIcon = 'check_circle';
    action = 'ready';
  } else if (ticket.status === 'READY') {
    cls = 'ticket-card--ready';
    btnCls = 'btn-ghost';
    btnText = 'Clear Order';
    btnIcon = 'clear_all';
    action = 'clear';
  }

  return `
    <div class="ticket-card ${cls} shadow-card">
      <div class="ticket-card__accent"></div>
      <div style="display:flex;justify-content:space-between;margin-top:4px;">
        <div>
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="text-headline-sm text-primary">#${ticket.orderId.split('_').pop() || ticket.orderId}</span>
            ${ticket.status !== 'PENDING' ? `<span class="chip ${ticket.status === 'PREPARING' ? 'chip--preparing' : 'chip--ready'}">${ticket.status}</span>` : ''}
          </div>
          <span class="text-body-sm text-on-surface-variant">Table ${ticket.table}</span>
        </div>
        <div class="chip chip--pending" style="background:var(--color-surface-container);"><span class="material-symbols-outlined" style="font-size:14px;">timer</span> ${ticket.time}</div>
      </div>
      
      <div style="margin:12px 0;">
        ${ticket.items.map(item => `
          <div style="border-bottom:1px solid var(--color-surface-container);padding-bottom:8px;margin-bottom:8px;">
            <div class="text-body-md text-on-surface ${item.strike ? 'line-through' : ''}">${item.qty}x ${item.name}</div>
            ${item.notes ? `<div class="text-label-md text-tertiary-fixed-dim mt-1">${item.notes}</div>` : ''}
          </div>
        `).join('')}
      </div>
      
      <button class="btn ${btnCls} btn-full kds-action-btn" data-id="${ticket.id}" data-action="${action}" data-order="${ticket.orderId}">
        <span>${btnText}</span>
        <span class="material-symbols-outlined">${btnIcon}</span>
      </button>
    </div>
  `;
}

function bindEvents(el) {
  el.querySelectorAll('.kds-action-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const orderId = btn.dataset.order;
      const action = btn.dataset.action;
      
      // Update local state instantly (optimistic)
      let t;
      if (action === 'start') {
        const idx = pending.findIndex(x => x.id === id);
        t = pending.splice(idx, 1)[0];
        t.status = 'PREPARING';
        preparing.push(t);
        updateSubTicketStatus(orderId, id, 'PREPARING').catch(console.error);
      } else if (action === 'ready') {
        const idx = preparing.findIndex(x => x.id === id);
        t = preparing.splice(idx, 1)[0];
        t.status = 'READY';
        ready.push(t);
        updateSubTicketStatus(orderId, id, 'READY').catch(console.error);
      } else if (action === 'clear') {
        const idx = ready.findIndex(x => x.id === id);
        ready.splice(idx, 1);
        updateSubTicketStatus(orderId, id, 'FULFILLED').catch(console.error);
      }
      
      el.innerHTML = renderKds();
      bindEvents(el);
    });
  });
}
