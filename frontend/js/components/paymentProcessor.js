/**
 * paymentProcessor.js — Shared Settlement UI for Phase 3
 * Replaces duplicated payment logic in pos.js and tables.js.
 * Supports Split Bills, tips, and exact arithmetic validation.
 */

import { posStore } from '../posStore.js';
import { transactionStore } from '../transactionStore.js';
import { dashboardStore } from '../dashboardStore.js';
import { staffStore } from '../staffStore.js';
import { ws } from '../ws.js';
import { printOptionsDialog } from './printOptionsDialog.js';
import { getWorkspaceId } from '../auth.js';

class PaymentProcessor {
  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'payment-processor-modal hidden';
    this.el.innerHTML = `
      <div class="pp-overlay"></div>
      <div class="pp-content">
        <div class="pp-header">
          <h2 id="pp-checkout-header">Checkout</h2>
          <button class="pp-close">&times;</button>
        </div>
        <div class="pp-body">
          <div class="pp-summary">
            <div class="pp-row"><span>Subtotal:</span> <span id="pp-subtotal">₦0.00</span></div>
            <div class="pp-row" id="pp-tax-row"><span>Tax:</span> <span id="pp-tax">₦0.00</span></div>
            <div class="pp-row pp-total"><span>Grand Total:</span> <span id="pp-total">₦0.00</span></div>
          </div>
          
          <div class="pp-split-toggle">
            <label>
              <input type="checkbox" id="pp-split-checkbox"> Split Bill
            </label>
          </div>
          
          <div class="pp-payers-container" id="pp-payers">
            <!-- Payer rows injected here -->
          </div>
          
          <div class="pp-balance-status" id="pp-balance-status">
            <!-- E.g., "₦5,000 remaining" -->
          </div>
        </div>
        
        <div class="pp-footer">
          <button class="btn btn-secondary pp-add-payer hidden" id="pp-add-payer">+ Add Payer</button>
          <button class="btn btn-primary pp-process" id="pp-process">Process Payment</button>
        </div>
      </div>
    `;
    
    document.body.appendChild(this.el);
    this.bindEvents();
    this.resetState();
  }

  resetState() {
    this.orderData = null;
    this.payers = [];
    this.isSplit = false;
    this.onSuccess = null;
  }

  bindEvents() {
    this.el.querySelector('.pp-close').addEventListener('click', () => this.close());
    this.el.querySelector('.pp-overlay').addEventListener('click', () => this.close());
    
    this.el.querySelector('#pp-split-checkbox').addEventListener('change', (e) => {
      this.isSplit = e.target.checked;
      if (this.isSplit && this.payers.length === 1) {
        // Automatically add a second payer when toggled on
        this.addPayer();
      } else if (!this.isSplit) {
        // Revert to a single payer for the full amount
        this.payers = [this.createDefaultPayer(this.orderData.total)];
      }
      this.renderPayers();
    });
    
    this.el.querySelector('#pp-add-payer').addEventListener('click', () => {
      this.addPayer();
      this.renderPayers();
    });
    
    this.el.querySelector('#pp-process').addEventListener('click', () => this.processPayment());
  }

  createDefaultPayer(amount = 0, method = 'Cash') {
    return {
      label: '',
      amount: amount,
      method: method,
      tip: 0,
      discountType: 'percent',
      discountValue: 0,
      showDiscount: false
    };
  }

  addPayer() {
    this.payers.push(this.createDefaultPayer(0));
  }

  removePayer(index) {
    this.payers.splice(index, 1);
    this.renderPayers();
  }

  /**
   * orderData must contain: orderId, items, subtotal, tax, total, orderType, table, waiter, serverStaffId, serverRole
   */
  open(orderData, onSuccessCb) {
    this.resetState();
    this.orderData = orderData;
    this.onSuccess = onSuccessCb;
    this.isSplit = false;
    this.el.querySelector('#pp-split-checkbox').checked = false;
    
    const headerEl = this.el.querySelector('#pp-checkout-header');
    if (headerEl) {
      headerEl.textContent = orderData.orderId ? `Checkout — Order #${String(orderData.orderId).substring(0, 6).toUpperCase()}` : 'Checkout';
    }
    
    this.el.querySelector('#pp-subtotal').textContent = `₦${orderData.subtotal.toFixed(2)}`;
    this.el.querySelector('#pp-tax').textContent = `₦${orderData.tax.toFixed(2)}`;
    if (orderData.tax === 0) {
      this.el.querySelector('#pp-tax-row').style.display = 'none';
    } else {
      this.el.querySelector('#pp-tax-row').style.display = 'flex';
    }
    this.el.querySelector('#pp-total').textContent = `₦${orderData.total.toFixed(2)}`;
    
    // Remove any previous dynamic tip rows when opening
    const summaryContainer = this.el.querySelector('.pp-summary');
    const existingTipRow = summaryContainer.querySelector('#pp-summary-tip-row');
    if (existingTipRow) existingTipRow.remove();
    
    const initialMethod = orderData.initialPaymentMethod || 'Cash';
    this.payers = [this.createDefaultPayer(orderData.total, initialMethod)];
    
    this.renderPayers();
    this.el.classList.remove('hidden');
  }

  close() {
    this.el.classList.add('hidden');
  }

  renderPayers() {
    const container = this.el.querySelector('#pp-payers');
    container.innerHTML = '';
    
    this.el.querySelector('#pp-add-payer').classList.toggle('hidden', !this.isSplit);
    
    this.payers.forEach((payer, idx) => {
      const row = document.createElement('div');
      row.className = 'pp-payer-row';
      
      let labelHTML = '';
      if (this.isSplit) {
        labelHTML = `
          <input type="text" class="pp-payer-label" placeholder="Name (Payer ${idx + 1})" value="${payer.label}" data-idx="${idx}">
        `;
      }
      
      let netAmount = payer.amount;
      if (payer.discountValue > 0) {
        if (payer.discountType === 'percent') {
          netAmount -= (payer.amount * (payer.discountValue / 100));
        } else {
          netAmount -= payer.discountValue;
        }
      }
      netAmount = Math.max(0, netAmount);

      row.innerHTML = `
        ${labelHTML}
        <div class="pp-payer-amount-group">
          <label>Amount</label>
          <input type="number" class="pp-payer-amount" min="0" step="0.01" value="${payer.amount || ''}" data-idx="${idx}" placeholder="0.00">
        </div>
        <div class="pp-payer-tip-group">
          <label>Tip (₦)</label>
          <input type="number" class="pp-payer-tip" min="0" step="0.01" value="${payer.tip || ''}" data-idx="${idx}" placeholder="Optional">
        </div>
        <div class="pp-payer-method-group">
          <select class="pp-payer-method" data-idx="${idx}">
            <option value="Cash" ${payer.method === 'Cash' ? 'selected' : ''}>Cash</option>
            <option value="Card" ${payer.method === 'Card' ? 'selected' : ''}>Card</option>
            <option value="Mobile Transfer" ${payer.method === 'Mobile Transfer' ? 'selected' : ''}>Transfer</option>
          </select>
        </div>
        ${this.isSplit && this.payers.length > 1 ? `<button class="btn btn-danger pp-remove-payer" data-idx="${idx}">&times;</button>` : ''}
        
        <div style="flex-basis: 100%; margin-top: 6px;">
          ${payer.showDiscount ? `
            <div style="display:flex; gap:8px; align-items:center; padding:8px; background:var(--color-surface-container); border-radius:6px;">
              <select class="pp-payer-dtype input-sm" data-idx="${idx}" style="width:70px; padding:4px;">
                <option value="percent" ${payer.discountType === 'percent' ? 'selected' : ''}>%</option>
                <option value="flat" ${payer.discountType === 'flat' ? 'selected' : ''}>Flat</option>
              </select>
              <input type="number" class="pp-payer-dval input-sm" min="0" data-idx="${idx}" value="${payer.discountValue || ''}" placeholder="Discount" style="width:90px; padding:4px;">
              <span style="font-size:13px; font-weight:700; color:var(--color-primary); margin-left:auto;">Net: ₦${netAmount.toFixed(2)}</span>
            </div>
          ` : `
            <a href="#" class="pp-show-discount" data-idx="${idx}" style="font-size:12px; color:var(--color-primary); text-decoration:none;">+ Add Personal Discount</a>
          `}
        </div>
      `;
      
      container.appendChild(row);
    });
    
    // Attach input listeners to update state and re-evaluate balance
    container.querySelectorAll('input, select').forEach(el => {
      el.addEventListener('input', (e) => {
        const idx = parseInt(e.target.dataset.idx, 10);
        if (e.target.classList.contains('pp-payer-amount')) {
          this.payers[idx].amount = Number(e.target.value) || 0;
          if (!this.isSplit && this.payers.length === 1) {
            const baseBill = this.orderData.total;
            if (this.payers[idx].amount > baseBill) {
              this.payers[idx].tip = Number((this.payers[idx].amount - baseBill).toFixed(2));
            } else {
              this.payers[idx].tip = 0;
            }
            const tipInput = this.el.querySelector(`.pp-payer-tip[data-idx="${idx}"]`);
            if (tipInput) tipInput.value = this.payers[idx].tip || '';
          }
        } else if (e.target.classList.contains('pp-payer-tip')) {
          // Tips are optional gratuity — they do NOT affect the bill amount.
          // Just record the tip value for receipt printing; never modify payer.amount.
          this.payers[idx].tip = Number(e.target.value) || 0;
        } else if (e.target.classList.contains('pp-payer-label')) {
          this.payers[idx].label = e.target.value;
        } else if (e.target.classList.contains('pp-payer-method')) {
          this.payers[idx].method = e.target.value;
        } else if (e.target.classList.contains('pp-payer-dtype')) {
          this.payers[idx].discountType = e.target.value;
          this.renderPayers();
        } else if (e.target.classList.contains('pp-payer-dval')) {
          this.payers[idx].discountValue = Number(e.target.value) || 0;
          this.renderPayers();
        }
        this.evaluateBalance();
      });
    });
    
    container.querySelectorAll('.pp-show-discount').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const idx = parseInt(e.currentTarget.dataset.idx, 10);
        this.payers[idx].showDiscount = true;
        this.renderPayers();
      });
    });
    
    container.querySelectorAll('.pp-remove-payer').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const idx = parseInt(e.currentTarget.dataset.idx, 10);
        this.removePayer(idx);
      });
    });
    
    this.evaluateBalance();
  }

  evaluateBalance() {
    // Sum tips across all payers — purely for receipt display, NOT part of the bill.
    let totalTip = 0;
    this.payers.forEach(p => totalTip += (p.tip || 0));

    const summaryContainer = this.el.querySelector('.pp-summary');
    let tipRow = summaryContainer.querySelector('#pp-summary-tip-row');
    if (totalTip > 0) {
      if (!tipRow) {
        tipRow = document.createElement('div');
        tipRow.className = 'pp-row';
        tipRow.id = 'pp-summary-tip-row';
        tipRow.style.color = '#4BDCA1';
        summaryContainer.insertBefore(tipRow, summaryContainer.querySelector('.pp-total'));
      }
      tipRow.innerHTML = `<span>Tip:</span> <span id="pp-tip-val">₦${totalTip.toFixed(2)}</span>`;
    } else if (tipRow) {
      tipRow.remove();
    }

    // Grand Total on screen = order total only — tips are separate gratuity.
    this.el.querySelector('#pp-total').textContent = `₦${this.orderData.total.toFixed(2)}`;

    // Validation: payer AMOUNTS must sum to the order total (excluding tips).
    // Tips are voluntary and do not create a "remaining" balance obligation.
    const targetCents = Math.round(this.orderData.total * 100);
    let sumCents = 0;
    this.payers.forEach(p => {
      // Each payer's amount is their share of the BILL (not including their tip).
      const billAmount = Math.round((p.amount || 0) * 100);
      sumCents += Math.max(0, billAmount);
    });

    const diffCents = targetCents - sumCents;
    const statusEl = this.el.querySelector('#pp-balance-status');
    const processBtn = this.el.querySelector('#pp-process');

    if (diffCents === 0) {
      statusEl.textContent = 'Ready to process';
      statusEl.className = 'pp-balance-status ready';
      processBtn.disabled = false;
    } else if (diffCents > 0) {
      statusEl.textContent = `₦${(diffCents / 100).toFixed(2)} remaining`;
      statusEl.className = 'pp-balance-status short';
      processBtn.disabled = true;
    } else {
      statusEl.textContent = `Payment amounts are ₦${(Math.abs(diffCents) / 100).toFixed(2)} over the bill`;
      statusEl.className = 'pp-balance-status over';
      processBtn.disabled = true;
    }
  }

  async processPayment() {
    const processBtn = this.el.querySelector('#pp-process');
    processBtn.disabled = true;
    processBtn.textContent = 'Processing...';
    
    try {
      // Validate split labels
      if (this.isSplit) {
        for (let i = 0; i < this.payers.length; i++) {
          if (!this.payers[i].label.trim()) {
            this.payers[i].label = `Payer ${i + 1}`;
          }
        }
      }
      
      const totalCents = Math.round(this.orderData.total * 100);
      
      const transactions = this.payers.map((payer, idx) => {
        // payer.amount = the bill share this payer covers (tips are NOT included)
        const grossCents = Math.round((payer.amount || 0) * 100);
        const tipCents = Math.round((payer.tip || 0) * 100);
        // payerItemCents = payer's portion of the bill (no tip)
        const payerItemCents = grossCents;
        const ratio = totalCents > 0 ? (payerItemCents / totalCents) : 0;
        
        let discountCents = 0;
        if (payer.discountValue > 0) {
          if (payer.discountType === 'percent') {
            discountCents = Math.round(payerItemCents * (payer.discountValue / 100));
          } else {
            discountCents = Math.round(payer.discountValue * 100);
          }
        }
        discountCents = Math.min(discountCents, payerItemCents);
        const itemDiscountCents = Math.round((this.orderData.discountAmount || 0) * ratio * 100);
        const totalDiscountCents = discountCents + itemDiscountCents;
        const netCents = payerItemCents - discountCents;
        
        return {
          orderId: this.orderData.orderId,
          workspace_id: this.orderData.workspace_id || (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || 'RESTAURANT',
          items: this.orderData.items, // Full cart sent for each row for transparency
          subtotal: Number((this.orderData.subtotal * ratio).toFixed(2)),
          tax: Number((this.orderData.tax * ratio).toFixed(2)),
          grossAllocation: Number(((payerItemCents + itemDiscountCents) / 100).toFixed(2)),
          discountAmount: Number((totalDiscountCents / 100).toFixed(2)),
          discountType: payer.discountValue > 0 ? payer.discountType : (itemDiscountCents > 0 ? 'ITEM_LEVEL' : ''),
          netAmount: Number((netCents / 100).toFixed(2)),
          total: Number((netCents / 100).toFixed(2)), // legacy field maps to net amount
          amountPaid: Number(((netCents + tipCents) / 100).toFixed(2)), // bill + tip actually handed over
          calculatedTip: Number((tipCents / 100).toFixed(2)),
          paymentMethod: payer.method,
          orderType: this.orderData.orderType,
          table: this.orderData.table,
          waiter: this.orderData.waiter,
          serverStaffId: this.orderData.serverStaffId,
          serverRole: this.orderData.serverRole,
          payerLabel: this.isSplit ? payer.label : '',
          payerIndex: idx,
          receiptPrinted: true
        };
      });

      let totalNetCollected = 0;
      transactions.forEach(t => { totalNetCollected += t.netAmount; });

      // 1. Record in the global dashboard 
      dashboardStore.recordTransaction(this.orderData.orderId, this.orderData.items, totalNetCollected);
      
      // 2. Persist batch (handles idempotency, backend validation, offline queue)
      const recordedBatch = transactionStore.recordTransactionBatch(transactions, this.orderData.total);
      
      // 3. Staff sale metric
      staffStore.recordStaffSale(this.orderData.serverStaffId, totalNetCollected);
      
      // 4. Cleanup & Close
      this.close();
      
      // 5. Fire callback (which updates tables, clears POS state, notifies CFD)
      let skipReceipt = false;
      if (this.onSuccess) {
        skipReceipt = await this.onSuccess(recordedBatch, this.orderData);
      }
      
      // 6. Handle receipt printing
      if (this.isSplit && !skipReceipt) {
        // Split bill: show the dialog so the waiter can choose master or per-payer receipts
        if (printOptionsDialog) {
          printOptionsDialog.open(this.orderData, recordedBatch);
        }
      } else if (!skipReceipt) {
        // Single payer: auto-print master receipt silently — no dialog needed
        import('../receiptPrinter.js').then(({ printReceipt }) => {
          const printPayload = {
            orderId: this.orderData.orderId,
            items: this.orderData.items,
            subtotal: this.orderData.subtotal,
            tax: this.orderData.tax,
            total: this.orderData.total,
            paymentMethod: recordedBatch[0]?.paymentMethod || 'Cash',
            table: this.orderData.table,
            orderType: this.orderData.orderType,
            waiter: this.orderData.waiter,
            calculatedTip: recordedBatch[0]?.calculatedTip || 0,
            amountPaid: recordedBatch[0]?.amountPaid || this.orderData.total
          };
          printReceipt(printPayload).catch(err => {
            console.warn('[PaymentProcessor] Auto-print error (printer may be offline):', err);
          });
        });
      }
      
    } catch (err) {
      console.error('Payment processing error', err);
      const errMsg = err.message || 'Payment failed';
      alert(errMsg);
      processBtn.disabled = false;
      processBtn.textContent = 'Process Payment';
    }
  }
}

export const paymentProcessor = new PaymentProcessor();
