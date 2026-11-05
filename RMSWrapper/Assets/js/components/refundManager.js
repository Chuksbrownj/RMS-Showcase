import { transactionStore } from '../transactionStore.js';
import { inventoryStore } from '../inventoryStore.js';
import { showToast } from '../main.js';
import { formatCurrency } from '../formatCurrency.js';
import { requestManagerApproval } from './managerApproval.js';
import { refundTransaction } from '../api.js';
import { canQueueRefundOffline, queueRefund } from '../refundOutbox.js';

let currentRefundTx = null;
let selectedItems = new Set(); // indices of selected items
let inventoryChoices = {}; // idx -> 'restock' | 'wastage'

function createModalDOM() {
  if (document.getElementById('refund-manager-modal')) return;

  const html = `
    <div id="refund-manager-modal" class="modal-overlay" style="display:none; z-index:10000;">
      <div class="modal-card" style="width:90%; max-width:650px; max-height:90vh; display:flex; flex-direction:column; padding:24px;">
        
        <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px; margin-bottom:16px;">
          <h2 class="text-headline-sm" style="display:flex; align-items:center; gap:8px;">
            <span class="material-symbols-outlined" style="color:#DC2626; font-size:28px;">currency_exchange</span>
            Manager Refund Console
          </h2>
          <button id="refund-manager-close" style="background:transparent; border:none; color:var(--color-on-surface-variant); cursor:pointer;">
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>

        <div id="refund-manager-empty" style="display:none; text-align:center; padding:40px 0;">
          <span class="material-symbols-outlined" style="font-size:48px; opacity:0.3; margin-bottom:16px;">inbox</span>
          <p class="text-body-md text-on-surface-variant">No transaction selected for refund.</p>
        </div>

        <div id="refund-manager-content" style="display:flex; flex-direction:column; overflow:hidden;">
          <div style="background:var(--color-surface-container-low); padding:16px; border-radius:8px; margin-bottom:16px; display:flex; justify-content:space-between; align-items:center;">
            <div>
              <div class="text-label-md text-on-surface-variant">Transaction ID</div>
              <strong id="rm-tx-id" class="text-on-surface" style="font-size:16px;"></strong>
            </div>
            <div style="text-align:right;">
              <div class="text-label-md text-on-surface-variant">Total Paid</div>
              <strong id="rm-tx-total" class="text-on-surface" style="font-size:16px; color:#4ACF8E;"></strong>
            </div>
          </div>

          <div style="flex:1; overflow-y:auto; padding-right:8px; margin-bottom:16px; min-height:200px;">
            <table style="width:100%; border-collapse:collapse; text-align:left;">
              <thead>
                <tr style="border-bottom:2px solid var(--color-surface-container-high);">
                  <th style="padding:8px; width:40px;">
                    <input type="checkbox" id="rm-select-all" style="cursor:pointer; width:16px; height:16px;">
                  </th>
                  <th style="padding:8px; font-size:13px; color:var(--color-on-surface-variant);">Item</th>
                  <th style="padding:8px; text-align:center; font-size:13px; color:var(--color-on-surface-variant);">Qty</th>
                  <th style="padding:8px; text-align:right; font-size:13px; color:var(--color-on-surface-variant);">Price</th>
                  <th style="padding:8px; text-align:center; font-size:13px; color:var(--color-on-surface-variant);">Inventory Action</th>
                </tr>
              </thead>
              <tbody id="rm-items-tbody">
                <!-- Items injected here -->
              </tbody>
            </table>
          </div>

          <div style="border-top:1px solid var(--color-surface-container-high); padding-top:16px;">
            <div style="display:flex; justify-content:space-between; margin-bottom:8px;">
              <span class="text-body-md text-on-surface-variant">Refund Subtotal:</span>
              <strong id="rm-refund-subtotal" class="text-body-md">0.00</strong>
            </div>
            <div style="display:flex; justify-content:space-between; margin-bottom:16px;">
              <span class="text-body-md text-on-surface-variant">Tax Returned:</span>
              <strong id="rm-refund-tax" class="text-body-md">0.00</strong>
            </div>
            <div style="display:flex; justify-content:space-between; margin-bottom:24px; padding:12px; background:rgba(239,68,68,0.1); border-radius:8px; border:1px solid rgba(239,68,68,0.3);">
              <span class="text-title-md" style="color:#FCA5A5;">Total Refund Amount:</span>
              <strong id="rm-refund-total" class="text-title-md" style="color:#FCA5A5; font-size:20px;">0.00</strong>
            </div>


            <div style="display:flex; gap:12px;">
              <button id="rm-btn-cancel" class="btn" style="flex:1; background:var(--color-surface-container-high); color:var(--color-on-surface);">Cancel</button>
              <button id="rm-btn-process" class="btn" style="flex:2; background:#DC2626; color:#FFF; font-weight:800; border:none; display:flex; gap:8px; justify-content:center; align-items:center;">
                <span class="material-symbols-outlined" style="font-size:18px;">admin_panel_settings</span>
                Authorize & Process Refund
              </button>
            </div>
          </div>
        </div>

      </div>
    </div>
  `;
  document.body.insertAdjacentHTML('beforeend', html);

  document.getElementById('refund-manager-close').addEventListener('click', closeRefundManager);
  document.getElementById('rm-btn-cancel').addEventListener('click', closeRefundManager);
  document.getElementById('rm-btn-process').addEventListener('click', processRefund);
  
  document.getElementById('rm-select-all').addEventListener('change', (e) => {
    const isChecked = e.target.checked;
    const checkboxes = document.querySelectorAll('.rm-item-checkbox:not(:disabled)');
    selectedItems.clear();
    checkboxes.forEach(cb => {
      cb.checked = isChecked;
      if (isChecked) selectedItems.add(parseInt(cb.dataset.idx, 10));
    });
    updateTotals();
  });
}

export function openRefundManager(orderId = null) {
  createModalDOM();
  
  let tx = null;
  if (orderId) {
    // Check both ID formats
    tx = transactionStore.getByOrderId(orderId);
  } else {
    // If no orderId provided, try to find the last transaction
    const recent = transactionStore.getAll().sort((a,b) => b.timestamp - a.timestamp);
    if (recent.length > 0) tx = recent[0];
  }

  const modal = document.getElementById('refund-manager-modal');
  const empty = document.getElementById('refund-manager-empty');
  const content = document.getElementById('refund-manager-content');

  selectedItems.clear();
  inventoryChoices = {};

  if (!tx) {
    empty.style.display = 'block';
    content.style.display = 'none';
  } else {
    empty.style.display = 'none';
    content.style.display = 'flex';
    currentRefundTx = tx;
    renderTransactionDetails(tx);
  }
  
  modal.style.display = 'flex';
}

function renderTransactionDetails(tx) {
  document.getElementById('rm-tx-id').textContent = tx.orderId || tx.id;
  document.getElementById('rm-tx-total').textContent = formatCurrency(tx.total || 0);
  document.getElementById('rm-select-all').checked = false;

  const tbody = document.getElementById('rm-items-tbody');
  tbody.innerHTML = '';

  const items = tx.items || tx.cart || [];

  if (items.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding:16px;">No items found.</td></tr>`;
    updateTotals();
    return;
  }

  items.forEach((item, idx) => {
    const alreadyRefunded = !!item.refunded;
    // Default inventory action is restock
    inventoryChoices[idx] = 'restock';

    const tr = document.createElement('tr');
    tr.style.borderBottom = '1px solid var(--color-surface-container-high)';
    
    // Normalize properties since transactions might be saved differently
    const itemName = item.name || item.item?.name || 'Unknown Item';
    const itemQty = Number(item.qty || item.quantity || 1);
    const itemPrice = Number(item.price || item.item?.price || 0);

    tr.innerHTML = `
      <td style="padding:12px 8px;">
        <input type="checkbox" class="rm-item-checkbox" data-idx="${idx}" style="cursor:pointer; width:16px; height:16px;" ${alreadyRefunded ? 'disabled' : ''}>
      </td>
      <td style="padding:12px 8px; ${alreadyRefunded ? 'text-decoration:line-through; opacity:0.5;' : ''}">
        <span style="font-weight:600;">${itemName}</span>
        ${alreadyRefunded ? '<span style="color:#EF4444; font-size:10px; margin-left:8px; font-weight:800;">(REFUNDED)</span>' : ''}
      </td>
      <td style="padding:12px 8px; text-align:center; ${alreadyRefunded ? 'opacity:0.5;' : ''}">${itemQty}</td>
      <td style="padding:12px 8px; text-align:right; ${alreadyRefunded ? 'opacity:0.5;' : ''}">${formatCurrency(itemPrice * itemQty)}</td>
      <td style="padding:12px 8px; text-align:center;">
        <select class="rm-inv-select" data-idx="${idx}" style="background:var(--color-surface); color:var(--color-on-surface); border:1px solid var(--color-outline-variant); border-radius:4px; padding:4px 8px; font-size:12px; ${alreadyRefunded ? 'display:none;' : ''}">
          <option value="restock">Restock</option>
          <option value="wastage">Discard</option>
        </select>
      </td>
    `;
    tbody.appendChild(tr);
  });

  // Attach events
  document.querySelectorAll('.rm-item-checkbox').forEach(cb => {
    cb.addEventListener('change', (e) => {
      const idx = parseInt(e.target.dataset.idx, 10);
      if (e.target.checked) selectedItems.add(idx);
      else selectedItems.delete(idx);
      updateTotals();
    });
  });

  document.querySelectorAll('.rm-inv-select').forEach(sel => {
    sel.addEventListener('change', (e) => {
      const idx = parseInt(e.target.dataset.idx, 10);
      inventoryChoices[idx] = e.target.value;
    });
  });

  updateTotals();
}

function updateTotals() {
  if (!currentRefundTx) return;
  
  let subtotal = 0;
  const items = currentRefundTx.items || currentRefundTx.cart || [];

  selectedItems.forEach(idx => {
    const item = items[idx];
    const itemQty = Number(item.qty || item.quantity || 1);
    const itemPrice = Number(item.price || item.item?.price || 0);
    subtotal += (itemPrice * itemQty);
  });

  // Derive tax rate from the original transaction so the refund mirrors the
  // invoice actually paid (settings-driven rate), instead of a fixed 7.5%.
  let taxRate = 0;
  if (currentRefundTx.subtotal > 0) {
    taxRate = currentRefundTx.tax / currentRefundTx.subtotal;
  }
  const tax = subtotal * taxRate;
  const total = subtotal + tax;

  document.getElementById('rm-refund-subtotal').textContent = formatCurrency(subtotal);
  document.getElementById('rm-refund-tax').textContent = formatCurrency(tax);
  document.getElementById('rm-refund-total').textContent = formatCurrency(total);
  
  const processBtn = document.getElementById('rm-btn-process');
  if (selectedItems.size === 0) {
    processBtn.disabled = true;
    processBtn.style.opacity = '0.5';
    processBtn.style.cursor = 'not-allowed';
  } else {
    processBtn.disabled = false;
    processBtn.style.opacity = '1';
    processBtn.style.cursor = 'pointer';
  }
}

async function processRefund() {
  if (selectedItems.size === 0 || !currentRefundTx) return;

  // 1. Managerial Authorization via existing modal
  const auth = await new Promise((resolve) => {
    requestManagerApproval({
      action: 'REFUND',
      title: 'Authorize Financial Refund',
      onApproved: (payload) => resolve({
        success: true,
        managerName: payload.manager.name,
        managerPin: payload.manager.pin || ''
      }),
      onCancelled: () => resolve({ success: false })
    });
  });
  if (!auth.success) {
    showToast('Refund aborted: Manager authorization required', 'error');
    return;
  }

  const selectedArray = Array.from(selectedItems); // Convert Set to Array
  const restockItemsArray = selectedArray.filter(idx => inventoryChoices[idx] === 'restock');
  const idempotencyKey = `refund_${currentRefundTx.id}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const refundPayload = {
    refundedItems: selectedArray,
    restockItems: restockItemsArray,
    managerName: auth.managerName,
    managerPin: auth.managerPin,
    restock: false,
    idempotency_key: idempotencyKey
  };

  try {
    const response = await refundTransaction(currentRefundTx.id, refundPayload, {
      headers: { 'Idempotency-Key': idempotencyKey }
    });

    if (response && response.success) {
      // 2. ONLY apply the strikethrough and UI updates if the DB confirms success
      let refundSubtotal = 0;
      const refundedItemsLog = [];
      const items = currentRefundTx.items || currentRefundTx.cart || [];

      selectedItems.forEach(idx => {
        const item = items[idx];
        item.refunded = true; // Mark item in local object
        
        const itemName = item.name || item.item?.name;
        const itemQty = Number(item.qty || item.quantity || 1);
        const itemPrice = Number(item.price || item.item?.price || 0);
        
        refundSubtotal += (itemPrice * itemQty);
        
        // Inventory Routing
        const action = inventoryChoices[idx];
        if (action === 'restock') {
          inventoryStore.restoreOrder([{ item: item, qty: itemQty }]);
        }

        refundedItemsLog.push(`${itemQty}x ${itemName} (${action})`);
      });

      const taxRate = (currentRefundTx.subtotal > 0)
        ? (currentRefundTx.tax || 0) / currentRefundTx.subtotal
        : 0;
      const refundTotal = refundSubtotal * (1 + taxRate);

      // Update Ledger via transactionStore
      if (typeof transactionStore.refundPartial === 'function') {
        transactionStore.refundPartial(currentRefundTx.id, refundTotal, refundedItemsLog, auth.managerName);
      } else {
        // Fallback if partial refund isn't fully implemented in store yet
        transactionStore.refundTransaction(currentRefundTx.id, `Partial Refund by ${auth.managerName}: ${refundedItemsLog.join(', ')}`);
      }
      
      showToast(`Refund of ${formatCurrency(refundTotal)} processed by ${auth.managerName}`, 'success');
      
      if (typeof window.posStore !== 'undefined') {
        window.posStore.removeRejectedOrder(currentRefundTx.id);
        if (typeof window.updateNotificationUI === 'function') {
          window.updateNotificationUI();
        }
      }
      
      closeRefundManager();
    } else {
      throw new Error('Backend failed to process refund');
    }
  } catch (error) {
    const status = Number(error?.status || 0);
    const isNetworkError = !status || status === 408 || status === 429 || status >= 500;

    if (status === 409 && !/being processed/i.test(String(error?.message || ''))) {
      // The server already committed this refund but the response was lost.
      showToast('Refund was already processed by the server.', 'success');
      closeRefundManager();
      return;
    }

    if (isNetworkError && canQueueRefundOffline()) {
      const queued = queueRefund(currentRefundTx.id, refundPayload, idempotencyKey);
      if (queued) {
        showToast('Refund queued. It will sync automatically when the Main Station is reachable.', 'warning', 6000);
        closeRefundManager();
        return;
      }
    }

    // Never cross items out locally unless the server confirmed the refund.
    console.error('Refund Sync Error:', error);
    showToast('Refund failed to save. Please try again.', 'error');
  }
}

function closeRefundManager() {
  const modal = document.getElementById('refund-manager-modal');
  if (modal) modal.style.display = 'none';
  currentRefundTx = null;
}

// Make accessible globally for injection links
window.openRefundManagerModal = openRefundManager;
