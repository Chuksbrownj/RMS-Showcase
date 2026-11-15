/**
 * printOptionsDialog.js — Decoupled Print Options Modal for Phase 3
 */

import { printReceipt, resolveReceiptExtraCharges } from '../receiptPrinter.js';
import { transactionStore } from '../transactionStore.js';
import { formatCurrency } from '../formatCurrency.js';
import { showToast } from '../main.js';

class PrintOptionsDialog {
  constructor() {
    this.el = document.createElement('div');
    this.el.id = 'pos-print-options-modal';
    this.el.className = 'modal-overlay hidden';
    this.el.style.display = 'none';
    this.el.style.zIndex = '9999';
    
    this.el.innerHTML = `
      <div class="modal-content" style="max-width:400px; text-align:center; padding:24px;">
        <div class="modal-header" style="justify-content:center; flex-direction:column; gap:6px; margin-bottom:14px;">
          <span class="material-symbols-outlined" style="font-size:34px; color:#00a884;">check_circle</span>
          <h2 class="text-headline-sm" style="margin:0;">Payment Confirmed</h2>
          <div id="pos-print-summary" style="font-size:12.5px; color:var(--color-on-surface-variant);"></div>
        </div>
        <div class="modal-body" style="display:flex; flex-direction:column; gap:12px;">
          <button class="btn btn-primary btn-full" id="pos-print-master" style="height:54px; font-size:15px; font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:20px; margin-right:8px;">receipt_long</span> Print Master Receipt
          </button>
          <button class="btn btn-secondary btn-full hidden" id="pos-print-individual" style="height:54px; font-size:15px; font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:20px; margin-right:8px;">receipt</span> Individual Payer Receipts
          </button>
          <button class="btn btn-ghost btn-full" id="pos-no-receipt" style="height:54px; font-size:15px; font-weight:700; color:var(--color-on-surface-variant);">
            No Receipt / Done
          </button>
        </div>
      </div>
    `;
    
    document.body.appendChild(this.el);
    this.bindEvents();
  }

  bindEvents() {
    this.el.querySelector('#pos-no-receipt').addEventListener('click', () => this.close());
    this.el.querySelector('#pos-print-master').addEventListener('click', () => this.handlePrintMaster());
    this.el.querySelector('#pos-print-individual').addEventListener('click', () => this.handlePrintIndividual());
  }

  open(orderData, recordedBatch) {
    this.orderData = orderData;
    this.recordedBatch = recordedBatch || [];
    this.isSplit = this.recordedBatch.length > 1;

    // Toggle individual receipts button visibility
    const indBtn = this.el.querySelector('#pos-print-individual');
    if (this.isSplit) {
      indBtn.classList.remove('hidden');
    } else {
      indBtn.classList.add('hidden');
    }

    const summaryEl = this.el.querySelector('#pos-print-summary');
    if (summaryEl && this.orderData) {
      const orderRef = this.orderData.orderId ? `#${String(this.orderData.orderId).substring(0, 6).toUpperCase()}` : '';
      const totalPaid = this.recordedBatch.reduce((s, tx) => s + (Number(tx.amountPaid ?? tx.total) || 0), 0) || Number(this.orderData.total || 0);
      const { chargeRows } = resolveReceiptExtraCharges(this.orderData);
      const chargesBadge = chargeRows.length > 0
        ? ` • Includes ${chargeRows.map(r => `${r.label} ${formatCurrency(r.amount)}`).join(', ')}`
        : '';
      summaryEl.textContent = `${orderRef ? `Order ${orderRef} • ` : ''}Paid ${formatCurrency(totalPaid)}${chargesBadge}`;
    }

    this.el.style.display = 'flex';
    this.el.classList.remove('hidden');
  }

  close() {
    this.el.style.display = 'none';
    this.el.classList.add('hidden');
    this.orderData = null;
    this.recordedBatch = [];
  }

  async handlePrintMaster() {
    // Sum tip across all payers for the master receipt
    const totalTip = this.recordedBatch.reduce((sum, tx) => sum + (tx.calculatedTip || 0), 0);
    const totalAmountPaid = this.recordedBatch.reduce((sum, tx) => sum + (tx.amountPaid || 0), 0);
    const totalDiscount = this.recordedBatch.reduce((sum, tx) => sum + (Number(tx.discountAmount) || 0), 0) || Number(this.orderData.discountAmount || 0);

    // Master print payload represents the whole order
    const printPayload = {
      orderId: this.orderData.orderId,
      items: this.orderData.items,
      subtotal: this.orderData.subtotal,
      tax: this.orderData.tax,
      discountAmount: totalDiscount,
      discountType: this.recordedBatch[0]?.discountType || this.orderData.discountType || '',
      extraCharges: this.orderData.extraCharges || [],
      extraChargesTotal: this.orderData.extraChargesTotal || 0,
      extraChargesBreakdown: this.orderData.extraChargesBreakdown || [],
      total: this.orderData.total,
      paymentMethod: this.isSplit ? 'Split Payment' : (this.recordedBatch[0]?.paymentMethod || 'Mixed'),
      table: this.orderData.table,
      orderType: this.orderData.orderType,
      waiter: this.orderData.waiter,
      calculatedTip: totalTip || 0,
      amountPaid: totalAmountPaid || this.orderData.total
    };

    try {
      const printSent = await printReceipt(printPayload);
      if (printSent) {
        this.recordedBatch.forEach(tx => transactionStore.markReceiptPrinted(tx.id));
      } else {
        showToast('Printer not connected — receipt skipped', 'warning');
      }
    } catch (err) {
      showToast('Printer not connected — receipt skipped', 'warning');
      console.warn('[POS] Manual receipt print error:', err);
    }
    this.close();
  }

  async handlePrintIndividual() {
    // Print a receipt for each payer row
    for (const tx of this.recordedBatch) {
      const printPayload = {
        orderId: tx.orderId,
        payerLabel: tx.payerLabel,
        items: tx.items, // Depending on if items are split, or if the whole item list is printed. (Requirements say "Custom Bill Splitting & Flexible Receipt Printing")
        subtotal: tx.subtotal,
        tax: tx.tax,
        extraCharges: tx.extraCharges || this.orderData.extraCharges || [],
        extraChargesTotal: tx.extraChargesTotal ?? this.orderData.extraChargesTotal ?? 0,
        extraChargesBreakdown: this.orderData.extraChargesBreakdown || [],
        total: tx.total,
        paymentMethod: tx.paymentMethod,
        table: tx.table,
        orderType: tx.orderType,
        waiter: tx.waiter,
        discountAmount: tx.discountAmount,
        discountType: tx.discountType,
        netAmount: tx.netAmount,
        calculatedTip: tx.calculatedTip,
        amountPaid: tx.amountPaid
      };

      try {
        const printSent = await printReceipt(printPayload);
        if (printSent) {
          transactionStore.markReceiptPrinted(tx.id);
        }
      } catch (err) {
        console.warn('[POS] Individual receipt print error:', err);
      }
    }
    this.close();
  }
}

export const printOptionsDialog = new PrintOptionsDialog();
