/**
 * receiptPrinter.js — Shared Receipt Printing Utility
 * Generates formatted receipts for thermal printers and triggers browser print.
 * Non-blocking hidden iframe architecture prevents UI freeze and thread locking.
 */

import { settingsStore } from './settingsStore.js';
import { escpos, isWebSerialSupported } from './escpos.js';
import { formatCurrency } from './formatCurrency.js';

/**
 * Generate and trigger printing of a receipt for a completed order.
 * Routes through ESC/POS WebSerial if a direct printer is connected,
 * otherwise falls back to non-blocking hidden iframe browser print.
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
 * @returns {Promise<boolean>} true if receipt was triggered, false if printer disabled/not found
 */
export async function printReceipt(orderData) {
  try {
    if (!orderData) return false;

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
      } catch (err) {
        console.warn('[ReceiptPrinter] ESC/POS failed, falling back to browser print:', err);
      }
    }

    const general = settingsStore.getGeneral();
    const receipt = settingsStore.getReceipts();
    const taxRate = settingsStore.getTaxRate();
    const businessName = settingsStore.getBusinessName();
    const header = settingsStore.getReceiptHeader();
    const footer = settingsStore.getReceiptFooter();
    const showCustomerCopy = receipt.printCustomerCopy;

    const now = new Date();
    const dateStr = now.toLocaleDateString();
    const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const fmt = (n) => formatCurrency(n);

    // Build receipt text lines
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
    const ordId = String(orderData.orderId || '0000');
    lines.push(`Order:  #${ordId.slice(-4)}`);
    lines.push(`Table:  ${orderData.table || 'Walk-in'}`);
    lines.push(`Server: ${orderData.waiter || 'Staff'}`);
    lines.push(`Type:   ${orderData.orderType === 'WALK_IN' ? 'Walk-in' : 'Dine-in'}`);
    lines.push(`Date:   ${dateStr}  ${timeStr}`);
    lines.push(divider);

    // Items
    lines.push('ITEM                        QTY   AMT');
    lines.push(divider);
    const items = Array.isArray(orderData.items) ? orderData.items : [];
    for (const c of items) {
      const name = c.item ? (c.item.name || c.name || 'Item') : (c.name || 'Item');
      const price = c.item
        ? (c.item.sellingPrice || c.item.price || 0)
        : (c.price || 0);
      const qty = c.qty || 1;
      const lineTotal = price * qty;
      const nameCol = name.length > 22 ? name.slice(0, 21) + '…' : name.padEnd(22);
      lines.push(`${nameCol}  ${String(qty).padStart(3)}  ${fmt(lineTotal).padStart(7)}`);
      if (c.notes) {
        lines.push(`  Note: ${c.notes}`);
      }
    }
    lines.push(divider);

    // Totals
    lines.push(`Subtotal${''.padStart(20)}${fmt(orderData.subtotal || 0).padStart(7)}`);
    lines.push(`Tax (${taxRate}%)${''.padStart(17)}${fmt(orderData.tax || 0).padStart(7)}`);
    lines.push(doubleDivider);
    lines.push(`TOTAL${''.padStart(22)}${fmt(orderData.total || 0).padStart(7)}`);
    lines.push(doubleDivider);

    // Payment
    lines.push(`Payment: ${orderData.paymentMethod || 'Cash'}`);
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
    const copies = showCustomerCopy ? [receiptText, receiptText] : [receiptText];

    const printBodyHtml = copies.map((text, i) => `
      <div class="receipt-page">
        ${showCustomerCopy && i > 0 ? '<div style="text-align:center; font-weight:bold; margin-bottom:8px; font-size:10px;">--- CUSTOMER COPY ---</div>' : ''}
        <pre style="font-family:monospace; font-size:12px; line-height:1.5; white-space:pre-wrap; margin:0; padding:0;">${escapeReceiptHtml(text)}</pre>
        ${i < copies.length - 1 ? '<div style="page-break-after:always; border-bottom:2px dashed #ccc; margin:16px 0;"></div>' : ''}
      </div>
    `).join('\n');

    const fullHtml = `
      <!DOCTYPE html>
      <html>
      <head>
        <title>Receipt #${ordId.slice(-4)}</title>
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
        </style>
      </head>
      <body>
        ${printBodyHtml}
      </body>
      </html>
    `;

    return await printViaHiddenIframe(fullHtml);
  } catch (err) {
    console.error('[ReceiptPrinter] Fatal printing exception trapped:', err);
    return false;
  }
}

/**
 * Print HTML using a hidden iframe without freezing the UI thread.
 * @param {string} htmlContent
 * @returns {Promise<boolean>}
 */
function printViaHiddenIframe(htmlContent) {
  return new Promise((resolve) => {
    try {
      if (typeof document === 'undefined') {
        resolve(false);
        return;
      }

      let iframe = document.getElementById('rms-hidden-print-iframe');
      if (!iframe) {
        iframe = document.createElement('iframe');
        iframe.id = 'rms-hidden-print-iframe';
        iframe.style.position = 'fixed';
        iframe.style.right = '0';
        iframe.style.bottom = '0';
        iframe.style.width = '0';
        iframe.style.height = '0';
        iframe.style.border = '0';
        iframe.style.visibility = 'hidden';
        iframe.style.zIndex = '-9999';
        document.body.appendChild(iframe);
      }

      const doc = iframe.contentWindow?.document || iframe.contentDocument;
      if (!doc) {
        console.warn('[ReceiptPrinter] Hidden iframe document inaccessible');
        resolve(false);
        return;
      }

      doc.open();
      doc.write(htmlContent);
      doc.close();

      // Defer execution using setTimeout to let DOM render cycle finish cleanly
      setTimeout(() => {
        try {
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
          resolve(true);
        } catch (printErr) {
          console.warn('[ReceiptPrinter] Iframe print command failed:', printErr);
          resolve(false);
        }
      }, 150);
    } catch (err) {
      console.warn('[ReceiptPrinter] Hidden iframe execution error:', err);
      resolve(false);
    }
  });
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
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
