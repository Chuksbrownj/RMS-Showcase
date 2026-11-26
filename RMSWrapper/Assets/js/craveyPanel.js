/**
 * craveyPanel.js — Cravey Customer App Staged Orders & Fulfillment Drawer
 */

import { api } from './api.js';
import { posStore } from './posStore.js';
import { settingsStore } from './settingsStore.js';
import { formatCurrency } from './formatCurrency.js';

let ordersCache = [];
let activeFilter = 'staged'; // 'staged' | 'active' | 'all'
let isModalOpen = false;
let initialized = false;
let refreshPromise = null;

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toast(msg, type = 'info') {
  if (typeof window.showToast === 'function') {
    window.showToast(msg, type);
  } else {
    console.log(`[Cravey][${type}] ${msg}`);
  }
}

export function getCraveyCounts() {
  let staged = 0;
  let active = 0;
  for (const o of ordersCache) {
    if (o.rms_status === 'AI_STAGED') staged++;
    if (o.rms_status !== 'FULFILLED' && o.rms_status !== 'CANCELLED') active++;
  }
  return { staged, active, total: ordersCache.length };
}

function emitCountUpdate() {
  const counts = getCraveyCounts();
  window.dispatchEvent(new CustomEvent('rms:cravey_count', { detail: counts }));
}

export async function refreshCraveyOrders() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      const res = await api.get('/api/v1/cravey/orders');
      ordersCache = Array.isArray(res?.orders) ? res.orders : [];
      emitCountUpdate();
      if (isModalOpen) renderModalBody();
      return ordersCache;
    } catch (err) {
      console.debug('[Cravey] Failed to fetch Cravey orders:', err?.message || err);
      return ordersCache;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

function filteredOrders() {
  if (activeFilter === 'staged') {
    return ordersCache.filter(o => o.rms_status === 'AI_STAGED');
  }
  if (activeFilter === 'active') {
    return ordersCache.filter(o => o.rms_status !== 'FULFILLED' && o.rms_status !== 'CANCELLED');
  }
  return ordersCache;
}

function ensureModalDOM() {
  let overlay = document.getElementById('rms-cravey-modal-overlay');
  if (overlay) return overlay;

  overlay = document.createElement('div');
  overlay.id = 'rms-cravey-modal-overlay';
  overlay.className = 'modal-overlay';
  overlay.style.display = 'none';
  overlay.style.zIndex = '10020';
  overlay.innerHTML = `
    <div class="modal-card" style="max-width:860px; width:96%; max-height:88vh; display:flex; flex-direction:column; padding:0; overflow:hidden;">
      <div style="display:flex; justify-content:space-between; align-items:center; padding:16px 20px; border-bottom:1px solid var(--color-surface-container-high); background:var(--color-surface-container-low);">
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined" style="font-size:26px; color:#F59E0B;">storefront</span>
          <div>
            <h3 class="text-headline-sm" style="margin:0;">Cravey App Orders</h3>
            <p class="text-label-md text-on-surface-variant" style="margin:0;">Verify customer bank transfers before releasing orders to KDS &amp; kitchen printers</p>
          </div>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          <button type="button" id="btn-cravey-sync-now" class="btn btn-secondary btn-sm" style="height:34px; display:flex; align-items:center; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:17px;">sync</span> Sync Now
          </button>
          <button type="button" id="btn-close-cravey-modal" class="btn-icon" aria-label="Close"><span class="material-symbols-outlined">close</span></button>
        </div>
      </div>

      <div id="cravey-filter-bar" style="display:flex; align-items:center; gap:8px; padding:10px 20px; border-bottom:1px solid var(--color-surface-container-high); background:var(--color-surface); flex-wrap:wrap;">
        <button type="button" class="btn btn-sm cravey-filter-btn" data-filter="staged">Awaiting Verification (<span data-count="staged">0</span>)</button>
        <button type="button" class="btn btn-sm cravey-filter-btn" data-filter="active">Active / Kitchen (<span data-count="active">0</span>)</button>
        <button type="button" class="btn btn-sm cravey-filter-btn" data-filter="all">All (<span data-count="all">0</span>)</button>
      </div>

      <div id="cravey-orders-body" style="flex:1; overflow-y:auto; padding:16px 20px; display:flex; flex-direction:column; gap:14px;">
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeCraveyOrdersModal();
  });
  overlay.querySelector('#btn-close-cravey-modal').addEventListener('click', closeCraveyOrdersModal);
  overlay.querySelector('#btn-cravey-sync-now').addEventListener('click', async () => {
    const btn = overlay.querySelector('#btn-cravey-sync-now');
    btn.disabled = true;
    try {
      const res = await api.post('/api/v1/cravey/sync-now', {});
      await refreshCraveyOrders();
      toast(`Cravey synced (${res?.imported || 0} new)`, res?.ok ? 'success' : 'warning');
    } catch (err) {
      toast(`Sync failed: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });
  overlay.querySelectorAll('.cravey-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      activeFilter = btn.dataset.filter || 'staged';
      renderModalBody();
    });
  });

  return overlay;
}

function statusPillStyle(rmsStatus, paymentStatus) {
  if (rmsStatus === 'AI_STAGED') {
    return { bg: 'rgba(245, 158, 11, 0.16)', fg: '#F59E0B', text: 'Awaiting Payment Check' };
  }
  if (rmsStatus === 'CANCELLED' || paymentStatus === 'rejected') {
    return { bg: 'rgba(239, 68, 68, 0.16)', fg: '#EF4444', text: paymentStatus === 'rejected' ? 'Payment Rejected' : 'Cancelled' };
  }
  if (rmsStatus === 'FULFILLED') {
    return { bg: 'rgba(16, 185, 129, 0.16)', fg: '#10B981', text: 'Delivered / Fulfilled' };
  }
  return { bg: 'rgba(59, 130, 246, 0.16)', fg: '#60A5FA', text: 'Confirmed · In Kitchen' };
}

function openReceiptPreview(dataUrl, refText) {
  let modal = document.getElementById('rms-cravey-receipt-preview');
  if (modal) modal.remove();
  modal = document.createElement('div');
  modal.id = 'rms-cravey-receipt-preview';
  modal.className = 'modal-overlay';
  modal.style.zIndex = '10040';
  modal.innerHTML = `
    <div class="modal-card" style="max-width:520px; width:94%; max-height:88vh; display:flex; flex-direction:column; gap:12px;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <h3 class="text-headline-sm" style="margin:0;">Customer Transfer Receipt</h3>
        <button type="button" id="btn-close-cravey-receipt" class="btn-icon"><span class="material-symbols-outlined">close</span></button>
      </div>
      ${refText ? `<div style="font-size:12px; color:var(--color-on-surface-variant);">Transfer Ref: <strong>${esc(refText)}</strong></div>` : ''}
      <div style="overflow:auto; text-align:center; background:#000; border-radius:10px; padding:8px;">
        <img src="${esc(dataUrl)}" alt="Transfer Receipt" style="max-width:100%; max-height:65vh; object-fit:contain; border-radius:6px;" />
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  modal.querySelector('#btn-close-cravey-receipt').addEventListener('click', () => modal.remove());
}

function renderModalBody() {
  const overlay = ensureModalDOM();
  const counts = getCraveyCounts();
  overlay.querySelector('[data-count="staged"]').textContent = String(counts.staged);
  overlay.querySelector('[data-count="active"]').textContent = String(counts.active);
  overlay.querySelector('[data-count="all"]').textContent = String(counts.total);

  overlay.querySelectorAll('.cravey-filter-btn').forEach(btn => {
    const active = btn.dataset.filter === activeFilter;
    btn.style.background = active ? '#FFB703' : 'var(--color-surface-container-high)';
    btn.style.color = active ? '#1E1200' : 'var(--color-on-surface)';
    btn.style.fontWeight = active ? '800' : '600';
  });

  const body = overlay.querySelector('#cravey-orders-body');
  const list = filteredOrders();
  if (list.length === 0) {
    body.innerHTML = `
      <div style="text-align:center; padding:48px 16px; color:var(--color-on-surface-variant);">
        <span class="material-symbols-outlined" style="font-size:44px; opacity:0.45; display:block; margin-bottom:10px;">inbox</span>
        <div style="font-weight:700; font-size:15px; color:var(--color-on-surface);">No Cravey orders in this view</div>
        <div style="font-size:12px; margin-top:4px;">New orders placed on Cravey Android, iOS PWA, or iOS native app appear here automatically for payment verification.</div>
      </div>
    `;
    return;
  }

  body.innerHTML = list.map(o => {
    const pill = statusPillStyle(o.rms_status, o.payment_status);
    const itemsHtml = (o.items || []).map(it => `
      <div style="display:flex; justify-content:space-between; font-size:13px; padding:3px 0;">
        <span><strong>${it.quantity}×</strong> ${esc(it.name)}</span>
        <span>${formatCurrency((it.unit_price || 0) * (it.quantity || 1))}</span>
      </div>
    `).join('');

    const extrasHtml = (o.extra_charges || []).map(ch => `
      <div style="display:flex; justify-content:space-between; font-size:12px; color:#F59E0B;">
        <span>+ ${esc(ch.name)}</span>
        <span>${ch.type === 'percent' ? `${ch.amount}%` : formatCurrency(ch.amount)}</span>
      </div>
    `).join('');

    const cfg = settingsStore.getExtraChargesConfig ? settingsStore.getExtraChargesConfig(o.workspace_id || 'RESTAURANT') : { presets: [] };
    const defaultDeliveryPreset = (cfg?.presets || []).find(p => p.id === cfg.defaultDeliveryPresetId) || (cfg?.presets || [])[0];
    const defaultFeeVal = defaultDeliveryPreset && defaultDeliveryPreset.type !== 'percent' ? Number(defaultDeliveryPreset.amount || 0) : '';

    return `
      <div class="card cravey-order-card" data-cid="${esc(o.cravey_order_id)}" style="padding:16px; border:1px solid ${o.rms_status === 'AI_STAGED' ? 'rgba(245,158,11,0.45)' : 'var(--color-surface-container-highest)'}; border-radius:14px; background:var(--color-surface-container-low); display:flex; flex-direction:column; gap:10px;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:8px;">
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <span style="font-weight:800; font-size:16px; color:var(--color-on-surface);">#${o.order_number || esc(o.rms_order_id)}</span>
            <span style="font-size:11px; padding:2px 8px; border-radius:999px; font-weight:700; background:rgba(245,158,11,0.12); color:#FFB703;">Cravey (${esc(o.cravey_order_id)})</span>
            <span style="font-size:11px; padding:2px 8px; border-radius:999px; font-weight:700; background:var(--color-surface-container-highest); color:var(--color-on-surface);">${esc((o.fulfillment || 'pickup').toUpperCase())}</span>
            <span style="font-size:11px; padding:2px 8px; border-radius:999px; font-weight:700; background:var(--color-surface-container-highest); color:var(--color-on-surface-variant);">${esc(o.workspace_id || 'RESTAURANT')}</span>
          </div>
          <span style="font-size:11px; padding:4px 10px; border-radius:999px; font-weight:800; background:${pill.bg}; color:${pill.fg};">${esc(pill.text)}</span>
        </div>

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(210px, 1fr)); gap:8px; font-size:12.5px; color:var(--color-on-surface-variant); background:var(--color-surface); padding:10px 12px; border-radius:10px;">
          <div><strong>Customer:</strong> ${esc(o.customer_name || 'Guest')} ${o.customer_handle ? `<span style="opacity:0.75;">(${esc(o.customer_handle)})</span>` : ''}</div>
          <div><strong>Phone:</strong> ${o.customer_phone ? `<a href="tel:${esc(o.customer_phone)}" style="color:#60A5FA; font-weight:700;">${esc(o.customer_phone)}</a>` : 'Not provided'}</div>
          <div><strong>Claim Code:</strong> <span style="font-weight:800; color:var(--color-on-surface);">${esc(o.claim_code || '—')}</span></div>
          <div><strong>${o.fulfillment === 'delivery' ? 'Address' : 'Location'}:</strong> ${esc(o.address || o.table_label || 'Counter Pickup')}</div>
          ${o.payment_reference ? `<div><strong>Transfer Ref:</strong> <code style="font-weight:700; color:#4BDCA1;">${esc(o.payment_reference)}</code></div>` : ''}
          ${o.note ? `<div style="grid-column:1 / -1;"><strong>Customer Note:</strong> ${esc(o.note)}</div>` : ''}
        </div>

        <div style="background:var(--color-surface); padding:10px 12px; border-radius:10px;">
          ${itemsHtml}
          ${extrasHtml}
          ${o.tax > 0 ? `<div style="display:flex; justify-content:space-between; font-size:12px; color:var(--color-on-surface-variant); margin-top:4px;"><span>Tax</span><span>${formatCurrency(o.tax)}</span></div>` : ''}
          <div style="display:flex; justify-content:space-between; font-size:15px; font-weight:800; color:var(--color-on-surface); border-top:1px dashed var(--color-surface-container-highest); margin-top:6px; padding-top:6px;">
            <span>Total</span>
            <span>${formatCurrency(o.total || 0)}</span>
          </div>
        </div>

        <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px;">
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            ${o.receipt_data ? `<button type="button" class="btn btn-secondary btn-sm btn-cravey-receipt" data-cid="${esc(o.cravey_order_id)}"><span class="material-symbols-outlined" style="font-size:16px;">receipt</span> View Receipt</button>` : '<span style="font-size:11px; color:var(--color-on-surface-variant);">No screenshot attached</span>'}
          </div>
          ${o.rms_status === 'AI_STAGED' ? `
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              ${o.fulfillment === 'delivery' ? `
                <input type="number" min="0" step="100" placeholder="Delivery Fee" value="${esc(defaultFeeVal)}" class="settings-input cravey-fee-input" data-cid="${esc(o.cravey_order_id)}" style="width:120px; height:34px; font-size:12px; padding:0 8px;" />
                <button type="button" class="btn btn-secondary btn-sm btn-cravey-add-fee" data-cid="${esc(o.cravey_order_id)}">Set Fee</button>
              ` : ''}
              <button type="button" class="btn btn-outline btn-sm btn-cravey-reject" data-cid="${esc(o.cravey_order_id)}" style="border-color:#EF4444; color:#EF4444;">Reject</button>
              <button type="button" class="btn btn-primary btn-sm btn-cravey-confirm" data-cid="${esc(o.cravey_order_id)}" style="background:#10B981; color:#fff; font-weight:800;">
                <span class="material-symbols-outlined" style="font-size:16px;">check_circle</span> Confirm Payment &amp; Send to Kitchen
              </button>
            </div>
          ` : (o.rms_status === 'PENDING' || o.rms_status === 'PROCESSING') ? `
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              ${o.fulfillment === 'delivery' ? `
                <input type="text" placeholder="Rider name" value="${esc(o.driver_name)}" class="settings-input cravey-rider-name" data-cid="${esc(o.cravey_order_id)}" style="width:120px; height:32px; font-size:12px; padding:0 8px;" />
                <input type="text" placeholder="Rider phone" value="${esc(o.driver_phone)}" class="settings-input cravey-rider-phone" data-cid="${esc(o.cravey_order_id)}" style="width:125px; height:32px; font-size:12px; padding:0 8px;" />
                <button type="button" class="btn btn-secondary btn-sm btn-cravey-rider" data-cid="${esc(o.cravey_order_id)}">Dispatch Rider</button>
              ` : `
                <button type="button" class="btn btn-secondary btn-sm btn-cravey-ready" data-cid="${esc(o.cravey_order_id)}">Mark Ready</button>
              `}
              <button type="button" class="btn btn-primary btn-sm btn-cravey-delivered" data-cid="${esc(o.cravey_order_id)}" style="background:#3B82F6; color:#fff; font-weight:700;">Mark Delivered</button>
            </div>
          ` : ''}
        </div>
      </div>
    `;
  }).join('');

  body.querySelectorAll('.btn-cravey-receipt').forEach(btn => {
    btn.addEventListener('click', () => {
      const ord = ordersCache.find(x => x.cravey_order_id === btn.dataset.cid);
      if (ord?.receipt_data) openReceiptPreview(ord.receipt_data, ord.payment_reference);
    });
  });

  body.querySelectorAll('.btn-cravey-add-fee').forEach(btn => {
    btn.addEventListener('click', async () => {
      const cid = btn.dataset.cid;
      const input = body.querySelector(`.cravey-fee-input[data-cid="${cid}"]`);
      const amount = Number(input?.value || 0);
      if (!(amount >= 0)) {
        toast('Enter a valid delivery fee amount', 'warning');
        return;
      }
      btn.disabled = true;
      try {
        await api.post(`/api/v1/cravey/orders/${encodeURIComponent(cid)}/charges`, {
          extra_charges: amount > 0 ? [{ name: 'Delivery Fee', type: 'fixed', amount }] : [],
        });
        toast('Bill total updated & synced to customer', 'success');
        await refreshCraveyOrders();
      } catch (err) {
        toast(`Failed updating fee: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  body.querySelectorAll('.btn-cravey-confirm').forEach(btn => {
    btn.addEventListener('click', async () => {
      const cid = btn.dataset.cid;
      btn.disabled = true;
      try {
        await api.post(`/api/v1/cravey/orders/${encodeURIComponent(cid)}/confirm-payment`, {
          payment_method: 'Cravey Transfer',
        });
        toast('Payment confirmed & order sent to KDS / Pending Bills!', 'success');
        await Promise.all([
          refreshCraveyOrders(),
          posStore.syncFromBackend().catch(() => {}),
        ]);
      } catch (err) {
        toast(`Could not confirm payment: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  body.querySelectorAll('.btn-cravey-reject').forEach(btn => {
    btn.addEventListener('click', async () => {
      const cid = btn.dataset.cid;
      const reason = window.prompt('Reason for rejecting payment (sent to customer):', 'Transfer could not be verified. Please contact UJ Kitchen.');
      if (reason === null) return;
      btn.disabled = true;
      try {
        await api.post(`/api/v1/cravey/orders/${encodeURIComponent(cid)}/reject-payment`, { reason });
        toast('Order payment marked rejected and synced to Cravey', 'info');
        await refreshCraveyOrders();
      } catch (err) {
        toast(`Reject failed: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  body.querySelectorAll('.btn-cravey-rider').forEach(btn => {
    btn.addEventListener('click', async () => {
      const cid = btn.dataset.cid;
      const name = body.querySelector(`.cravey-rider-name[data-cid="${cid}"]`)?.value?.trim() || '';
      const phone = body.querySelector(`.cravey-rider-phone[data-cid="${cid}"]`)?.value?.trim() || '';
      btn.disabled = true;
      try {
        await api.post(`/api/v1/cravey/orders/${encodeURIComponent(cid)}/rider`, { name, phone });
        toast('Rider assigned & customer notified in Cravey app', 'success');
        await refreshCraveyOrders();
      } catch (err) {
        toast(`Rider update failed: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  body.querySelectorAll('.btn-cravey-ready').forEach(btn => {
    btn.addEventListener('click', async () => {
      const cid = btn.dataset.cid;
      btn.disabled = true;
      try {
        await api.post(`/api/v1/cravey/orders/${encodeURIComponent(cid)}/status`, {
          status: 'ready',
          note: 'Your order is ready for collection!',
        });
        toast('Customer notified: Order Ready', 'success');
        await refreshCraveyOrders();
      } catch (err) {
        toast(`Status update failed: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });

  body.querySelectorAll('.btn-cravey-delivered').forEach(btn => {
    btn.addEventListener('click', async () => {
      const cid = btn.dataset.cid;
      btn.disabled = true;
      try {
        await api.post(`/api/v1/cravey/orders/${encodeURIComponent(cid)}/delivered`, {});
        toast('Order marked Delivered / Fulfilled', 'success');
        await Promise.all([
          refreshCraveyOrders(),
          posStore.syncFromBackend().catch(() => {}),
        ]);
      } catch (err) {
        toast(`Failed marking delivered: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });
  });
}

export async function openCraveyOrdersModal() {
  const overlay = ensureModalDOM();
  isModalOpen = true;
  overlay.style.display = 'flex';
  renderModalBody();
  await refreshCraveyOrders();
}

export function closeCraveyOrdersModal() {
  isModalOpen = false;
  const overlay = document.getElementById('rms-cravey-modal-overlay');
  if (overlay) overlay.style.display = 'none';
}

export function initCraveyPanel() {
  if (initialized) return;
  initialized = true;
  window.openCraveyOrdersModal = openCraveyOrdersModal;
  refreshCraveyOrders();
}

