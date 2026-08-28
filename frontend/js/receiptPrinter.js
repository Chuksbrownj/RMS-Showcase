/**
 * receiptPrinter.js — Shared Receipt Printing Utility
 * Generates formatted receipts for thermal printers and triggers browser print.
 * Used by both POS (instant print) and Transactions (re-print).
 */

import { settingsStore } from './settingsStore.js';
import { escpos, isWebSerialSupported } from './escpos.js';

/**
 * Generate and trigger printing of a receipt for a completed order.
 * Routes through ESC/POS WebSerial if a direct printer is connected,
 * otherwise falls back to the browser print window.
 *
 * @param {Object} orderData - The completed order details
 * @param {Array}  orderData.items - Cart items [{item, qty, notes}]
 * @param {number} orderData.subtotal
 * @param {number} orderData.tax
 * @param {number} orderData.total
 * @param {string} orderData.paymentMethod
 * @param {string} orderData.orderId
 * @param {string} orderData.table
 * @param {string} orderData.orderType - 'WALK_IN' | 'DINE_IN'
 * @returns {boolean} true if receipt was triggered, false if printer disabled/not found
 */
export async function printReceipt(orderData) {
  const hw = settingsStore.getHardware();
  const printer = hw.posPrinter;

  // If printer is disabled / set to 'none', skip
  if (!printer || printer === 'none') return false;

  // Route through ESC/POS if a WebSerial printer is connected
  if (isWebSerialSupported() && escpos.isConnected) {
    try {
      const success = await escpos.printReceipt(orderData, {
        cutPaper: true,
        openDrawer: hw.cashDrawerEnabled && hw.autoOpenDrawer,
        feedLines: 3
      });
      if (success) return true;
      // Fall through to browser print if ESC/POS fails
    } catch (err) {
      console.warn('[ReceiptPrinter] ESC/POS failed, falling back to browser print:', err);
    }
  }

  const general = settingsStore.getGeneral();
  const receipt = settingsStore.getReceipts();
  const taxRate = settingsStore.getTaxRate();
  const currency = settingsStore.getCurrencySymbol();
  const businessName = settingsStore.getBusinessName();
  const header = settingsStore.getReceiptHeader();
  const footer = settingsStore.getReceiptFooter();
  const showCustomerCopy = receipt.printCustomerCopy;

  const now = new Date();
  const dateStr = now.toLocaleDateString();
  const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const fmt = (n) => `${currency}${n.toFixed(2)}`;

  // Build receipt lines
  const lines = [];
  const divider = '─'.repeat(32);
  const doubleDivider = '═'.repeat(32);

  // Header
  lines.push(doubleDivider);
  if (header) lines.push(centerText(header));
  lines.push(centerText(businessName));
  if (general.phone) lines.push(centerText(general.phone));
  if (general.email) lines.push(centerText(general.email));
  lines.push(doubleDivider);

  // Order info
  lines.push(`Order:  #${orderData.orderId.slice(-4)}`);
  lines.push(`Table:  ${orderData.table}`);
  lines.push(`Type:   ${orderData.orderType === 'WALK_IN' ? 'Walk-in' : 'Dine-in'}`);
  lines.push(`Date:   ${dateStr}  ${timeStr}`);
  lines.push(divider);

  // Items
  lines.push('ITEM                        QTY   AMT');
  lines.push(divider);
  for (const c of orderData.items) {
    const name = c.item ? (c.item.name || c.name || 'Unknown') : (c.name || 'Unknown');
    const price = c.item
      ? (c.item.sellingPrice || c.item.price || 0)
      : (c.price || 0);
    const qty = c.qty || 1;
    const lineTotal = price * qty;
    // Truncate name if too long
    const nameCol = name.length > 22 ? name.slice(0, 21) + '…' : name.padEnd(22);
    lines.push(`${nameCol}  ${String(qty).padStart(3)}  ${fmt(lineTotal).padStart(7)}`);
    if (c.notes) {
      lines.push(`  Note: ${c.notes}`);
    }
  }
  lines.push(divider);

  // Totals
  lines.push(`Subtotal${''.padStart(20)}${fmt(orderData.subtotal).padStart(7)}`);
  lines.push(`Tax (${taxRate}%)${''.padStart(17)}${fmt(orderData.tax).padStart(7)}`);
  lines.push(doubleDivider);
  lines.push(`TOTAL${''.padStart(22)}${fmt(orderData.total).padStart(7)}`);
  lines.push(doubleDivider);

  // Payment
  lines.push(`Payment: ${orderData.paymentMethod}`);
  lines.push('');

  // Wi-Fi password
  if (receipt.showWifiPassword && receipt.wifiPassword) {
    lines.push(`Wi-Fi: ${receipt.wifiPassword}`);
    lines.push('');
  }

  // Footer
  if (footer) {
    lines.push(centerText(footer));
  }
  lines.push('');
  lines.push(centerText('Thank you!'));
  lines.push('');

  const receiptText = lines.join('\n');

  // Generate receipt copies
  const copies = showCustomerCopy ? [receiptText, receiptText] : [receiptText];

  // Open print window
  const printHtml = copies.map((text, i) => `
    <div class="receipt-page">
      ${showCustomerCopy && i > 0 ? '<div style="text-align:center; font-weight:bold; margin-bottom:8px; font-size:10px;">--- CUSTOMER COPY ---</div>' : ''}
      <pre style="font-family:monospace; font-size:12px; line-height:1.5; white-space:pre-wrap; margin:0; padding:0;">${escapeReceiptHtml(text)}</pre>
      ${i < copies.length - 1 ? '<div style="page-break-after:always; border-bottom:2px dashed #ccc; margin:16px 0;"></div>' : ''}
    </div>
  `).join('\n');

  const receiptWindow = window.open('', '_blank', 'width=400,height=600');
  if (receiptWindow) {
    receiptWindow.document.write(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Receipt #${orderData.orderId.slice(-4)}</title>
        <style>
          @page { size: 80mm auto; margin: 2mm; }
          @media print {
            body { margin: 0; padding: 0; }
            .no-print { display: none !important; }
          }
          body {
            font-family: 'Courier New', monospace;
            font-size: 12px;
            line-height: 1.5;
            margin: 8px;
            color: #000;
            background: #fff;
          }
          .receipt-page { margin-bottom: 16px; }
          .print-actions {
            text-align: center;
            padding: 16px;
            background: #f5f5f5;
            border-radius: 8px;
            margin-bottom: 16px;
          }
          .print-btn {
            display: inline-block;
            padding: 12px 32px;
            font-size: 14px;
            font-weight: bold;
            color: #fff;
            background: #4BDCA1;
            border: none;
            border-radius: 8px;
            cursor: pointer;
            margin: 0 6px;
          }
          .print-btn:hover { background: #3cc48e; }
          .close-btn {
            display: inline-block;
            padding: 12px 24px;
            font-size: 14px;
            color: #666;
            background: #e0e0e0;
            border: none;
            border-radius: 8px;
            cursor: pointer;
            margin: 0 6px;
          }
        </style>
      </head>
      <body>
        <div class="no-print print-actions">
          <p style="margin:0 0 12px; font-size:13px; color:#333;">Receipt #${orderData.orderId.slice(-4)} — ${orderData.table}</p>
          <button class="print-btn" onclick="window.print();">Print Receipt</button>
          <button class="close-btn" onclick="window.close();">Close</button>
        </div>
        ${printHtml}
      </body>
      </html>
    `);
    receiptWindow.document.close();

    // Auto-print after a short delay
    setTimeout(() => {
      receiptWindow.print();
    }, 500);

    return true;
  }

  return false;
}

/** Center text for receipt formatting */
function centerText(text) {
  if (!text) return '';
  const width = 32;
  const pad = Math.max(0, Math.floor((width - text.length) / 2));
  return ' '.repeat(pad) + text;
}

/** Escape HTML for safe insertion into receipt window */
function escapeReceiptHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;');
}
