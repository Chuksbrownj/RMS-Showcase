/**
 * receiptPrinter.js — Shared Receipt Printing Utility
 * Generates formatted receipts for thermal printers and triggers browser print.
 * Non-blocking hidden iframe architecture prevents UI freeze and thread locking.
 */

import { settingsStore } from './settingsStore.js';
import { escpos, printerPool, isWebSerialSupported } from './escpos.js';
import { formatCurrency } from './formatCurrency.js';
import { BASE_URL } from './api.js';
import { getToken } from './auth.js';

/**
 * Generate and trigger printing of a receipt for a completed order.
 *
 * Routing priority:
 *   1. Workspace-specific printer via printerPool (USB or Network).
 *   2. Legacy ESC/POS singleton (escpos) if already connected and no workspace router is set.
 *   3. Non-blocking hidden iframe browser print as final fallback.
 *
 * @param {Object} orderData        — The completed order details
 * @param {string} [workspaceId]    — Override workspace; defaults to getWorkspaceId()
 * @returns {Promise<boolean>} true if receipt was triggered
 */
export async function printReceipt(orderData, workspaceId = null) {
  try {
    if (!orderData) return false;

    // Resolve workspace from arg or auth context
    let { getWorkspaceId, showToast } = {};
    try {
      const authMod = await import('./auth.js');
      getWorkspaceId = authMod.getWorkspaceId;
    } catch { getWorkspaceId = () => null; }
    try {
      const mainMod = await import('./main.js');
      showToast = mainMod.showToast;
    } catch { showToast = (msg) => console.warn('[Receipt]', msg); }

    const hw = settingsStore.getHardware();
    const printer = hw.posPrinter;
    const ws = workspaceId || (typeof getWorkspaceId === 'function' ? getWorkspaceId() : null);

    // If printer is disabled / set to 'none', skip entirely
    if (!printer || printer === 'none') return false;

    // ── Route 1: Workspace-aware printerPool ──────────────────────────────
    // The pool checks settingsStore.getPrinterForWorkspace() and routes
    // to the correct USB or Network printer.
    const hasPrinters = (hw.printers || []).length > 0;
    if (hasPrinters) {
      const result = await printerPool.printReceipt(orderData, ws);
      if (result.ok) return true;
      // Surface actionable error to UI
      if (result.error) {
        showToast(result.error, 'warning');
      }
      // Fall through to browser print as last resort
    }

    // ── Route 2: Legacy ESC/POS singleton (already connected USB) ─────────
    if (isWebSerialSupported() && escpos.isConnected) {
      try {
        const success = await escpos.printReceipt(orderData, {
          cutPaper: true,
          openDrawer: hw.cashDrawerEnabled && hw.autoOpenDrawer,
          feedLines: 3
        });
        if (success) return true;
      } catch (err) {
        console.warn('[ReceiptPrinter] ESC/POS singleton failed, falling back to browser print:', err);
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

    // Build receipt text lines — use plain ASCII for thermal printer compatibility
    const lines = [];
    const divider = '-'.repeat(32);
    const doubleDivider = '='.repeat(32);

    // Header
    lines.push(doubleDivider);
    if (header) {
      // Header message already contains business name (e.g. "*** Midnight Service ***")
      lines.push(centerText(header));
    } else {
      // No custom header — show business name as the primary header
      lines.push(centerText(businessName));
    }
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
    lines.push('ITEM                     QTY    AMT');
    lines.push(divider);
    const items = Array.isArray(orderData.items) ? orderData.items : [];
    for (const c of items) {
      const name = c.item ? (c.item.name || c.name || 'Item') : (c.name || 'Item');
      const price = c.item
        ? (c.item.sellingPrice || c.item.price || 0)
        : (c.price || 0);
      const qty = c.qty || 1;
      const lineTotal = price * qty;
      // Truncate long names to 21 chars, pad short names to 21 chars
      const nameCol = name.length > 21 ? name.slice(0, 20) + '...' : name.padEnd(21);
      const qtyCol = String(qty).padStart(4);
      const amtCol = fmt(lineTotal).padStart(8);
      lines.push(`${nameCol}   ${qtyCol}  ${amtCol}`);
      if (c.notes) {
        lines.push(`  Note: ${c.notes}`);
      }
    }
    lines.push(divider);

    // Totals
    lines.push(`Subtotal${''.padStart(19)}${fmt(orderData.subtotal || 0).padStart(8)}`);
    lines.push(`VAT (${taxRate}%)${''.padStart(16)}${fmt(orderData.tax || 0).padStart(8)}`);
    if (orderData.discountAmount > 0) {
      lines.push(`Discount${''.padStart(19)}-${fmt(orderData.discountAmount).padStart(7)}`);
    }
    lines.push(divider);
    const displayedTotal = orderData.amountPaid ? (orderData.amountPaid - (orderData.calculatedTip || 0)) : (orderData.netAmount || orderData.total || 0);
    lines.push(`Total:${''.padStart(21)}${fmt(displayedTotal).padStart(8)}`);
    if (orderData.calculatedTip > 0) {
      lines.push(`Tip:${''.padStart(23)}${fmt(orderData.calculatedTip).padStart(8)}`);
      lines.push(doubleDivider);
      lines.push(`Total Amount Paid:${''.padStart(9)}${fmt(orderData.amountPaid).padStart(8)}`);
    } else {
      lines.push(doubleDivider);
    }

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

    // Try silent backend printing first (bypasses browser dialog)
    try {
      const backendPrinted = await printViaBackend(receiptText);
      if (backendPrinted) return true;
    } catch (err) {
      console.warn('[ReceiptPrinter] Backend print failed, falling back to browser:', err);
    }

    // Fallback: browser print dialog via hidden iframe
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

/**
 * Send receipt text to the Go backend for silent USB/TCP printing.
 * Returns true if the backend successfully printed, false otherwise.
 */
async function printViaBackend(receiptText) {
  const token = getToken();
  if (!token) return false;

  try {
    const res = await fetch(`${BASE_URL}/api/v1/print/receipt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({ receipt_text: receiptText }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      console.warn('[ReceiptPrinter] Backend print error:', err.error || res.statusText);
      return false;
    }

    return true;
  } catch (err) {
    console.warn('[ReceiptPrinter] Network or execution error while contacting backend printer:', err);
    return false;
  }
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

/**
 * Print Official End-of-Day Z-Report
 * @param {Object} zReport
 */
export async function printZReport(zReport) {
  if (!zReport) return false;
  const businessName = settingsStore.getBusinessName();
  const general = settingsStore.getGeneral();
  const fmt = (n) => formatCurrency(n || 0);

  const divider = '-'.repeat(32);
  const doubleDivider = '='.repeat(32);
  const lines = [];

  lines.push(doubleDivider);
  lines.push(centerText(businessName));
  if (general.phone) lines.push(centerText(general.phone));
  lines.push(centerText('END-OF-DAY Z-REPORT'));
  lines.push(doubleDivider);

  lines.push(`Report #:   Z-${String(zReport.reportNumber || '001').padStart(3, '0')}`);
  lines.push(`Generated:  ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
  lines.push(`Shift Open: ${new Date(zReport.openedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
  lines.push(`Shift Close:${new Date(zReport.closedAt || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
  lines.push(`Cashier:    ${zReport.cashierName || 'Staff'}`);
  lines.push(`Manager:    ${zReport.managerName || 'Superadmin Root'}`);
  lines.push(`Total Orders: ${zReport.orderCount || 0}`);
  lines.push(divider);

  lines.push('FINANCIAL SUMMARY');
  lines.push(divider);
  lines.push(`Gross Sales:        ${fmt(zReport.grossSales).padStart(12)}`);
  lines.push(`Discounts:         -${fmt(zReport.discountTotal).padStart(12)}`);
  lines.push(`Net Sales:          ${fmt(zReport.netSales).padStart(12)}`);
  lines.push(`Global VAT:         ${fmt(zReport.taxTotal).padStart(12)}`);
  lines.push(doubleDivider);
  lines.push(`GRAND TOTAL:        ${fmt(zReport.grandTotal).padStart(12)}`);
  lines.push(doubleDivider);

  lines.push('PAYMENT METHOD TENDERS');
  lines.push(divider);
  const pay = zReport.paymentBreakdown || {};
  lines.push(`Cash:               ${fmt(pay.cash || 0).padStart(12)}`);
  lines.push(`Card:               ${fmt(pay.card || 0).padStart(12)}`);
  lines.push(`Transfer/Mobile:    ${fmt(pay.mobile || 0).padStart(12)}`);
  lines.push(divider);

  lines.push('CASH DRAWER RECONCILIATION');
  lines.push(divider);
  lines.push(`Opening Float:      ${fmt(zReport.openingFloat).padStart(12)}`);
  lines.push(`+ Cash Sales:       ${fmt(pay.cash || 0).padStart(12)}`);
  if (zReport.netMovements) {
    lines.push(`+/- Cash Movements: ${fmt(zReport.netMovements).padStart(12)}`);
  }
  lines.push(`Expected in Drawer: ${fmt(zReport.expectedCash).padStart(12)}`);
  lines.push(`Actual Counted Cash:${fmt(zReport.actualCash).padStart(12)}`);
  lines.push(divider);
  lines.push(`VARIANCE:           ${(zReport.variance >= 0 ? '+' : '') + fmt(zReport.variance).padStart(11)}`);
  lines.push(`STATUS:             ${String(zReport.varianceStatus || 'BALANCED').padStart(12)}`);
  lines.push(doubleDivider);

  if (zReport.note) {
    lines.push(`Notes: ${zReport.note}`);
    lines.push(divider);
  }

  lines.push('');
  lines.push('Cashier: ____________________');
  lines.push('Manager: ____________________');
  lines.push('');
  lines.push(centerText('REGISTER RESET & AUDITED'));
  lines.push(doubleDivider);

  const receiptHtml = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>Z-Report #${zReport.reportNumber}</title>
      <style>
        @page { size: 80mm auto; margin: 0; }
        body {
          font-family: 'Courier New', Courier, monospace;
          font-size: 12px;
          line-height: 1.35;
          margin: 0;
          padding: 8px 12px;
          background: #FFF;
          color: #000;
          white-space: pre-wrap;
          width: 72mm;
        }
      </style>
    </head>
    <body>${escapeReceiptHtml(lines.join('\n'))}</body>
    </html>
  `;

  // Try silent backend printing first
  try {
    const backendPrinted = await printViaBackend(lines.join('\n'));
    if (backendPrinted) return true;
  } catch (_) {}
  return printViaHiddenIframe(receiptHtml);
}

/**
 * Print Mid-Shift X-Report
 * @param {Object} xReport
 */
export async function printXReport(xReport) {
  if (!xReport) return false;
  const businessName = settingsStore.getBusinessName();
  const general = settingsStore.getGeneral();
  const fmt = (n) => formatCurrency(n || 0);

  const divider = '-'.repeat(32);
  const doubleDivider = '='.repeat(32);
  const lines = [];

  lines.push(doubleDivider);
  lines.push(centerText(businessName));
  if (general.phone) lines.push(centerText(general.phone));
  lines.push(centerText('MID-SHIFT X-REPORT'));
  lines.push(centerText('(NON-RESET AUDIT READ)'));
  lines.push(doubleDivider);

  lines.push(`Generated:  ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
  lines.push(`Shift Open: ${new Date(xReport.shiftOpenedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
  lines.push(`Cashier:    ${xReport.cashierName || 'Staff'}`);
  lines.push(`Orders:     ${xReport.orderCount || 0}`);
  lines.push(divider);

  lines.push('CURRENT SHIFT TOTALS');
  lines.push(divider);
  lines.push(`Gross Sales:        ${fmt(xReport.grossSales).padStart(12)}`);
  lines.push(`Discounts:         -${fmt(xReport.discountTotal).padStart(12)}`);
  lines.push(`Net Sales:          ${fmt(xReport.netSales).padStart(12)}`);
  lines.push(`VAT Collected:      ${fmt(xReport.taxTotal).padStart(12)}`);
  lines.push(doubleDivider);
  lines.push(`GRAND TOTAL:        ${fmt(xReport.grandTotal).padStart(12)}`);
  lines.push(doubleDivider);

  lines.push('TENDER BREAKDOWN');
  lines.push(divider);
  lines.push(`Cash:               ${fmt(xReport.cashSales).padStart(12)}`);
  lines.push(`Card:               ${fmt(xReport.cardSales).padStart(12)}`);
  lines.push(`Transfer/Mobile:    ${fmt(xReport.mobileSales).padStart(12)}`);
  lines.push(divider);

  lines.push('CASH POSITION');
  lines.push(divider);
  lines.push(`Opening Float:      ${fmt(xReport.openingFloat).padStart(12)}`);
  lines.push(`+ Cash Sales:       ${fmt(xReport.cashSales).padStart(12)}`);
  lines.push(`Expected Cash:      ${fmt(xReport.expectedCash).padStart(12)}`);
  lines.push(doubleDivider);
  lines.push(centerText('SHIFT REMAINS OPEN'));
  lines.push(doubleDivider);

  const receiptHtml = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>X-Report</title>
      <style>
        @page { size: 80mm auto; margin: 0; }
        body {
          font-family: 'Courier New', Courier, monospace;
          font-size: 12px;
          line-height: 1.35;
          margin: 0;
          padding: 8px 12px;
          background: #FFF;
          color: #000;
          white-space: pre-wrap;
          width: 72mm;
        }
      </style>
    </head>
    <body>${escapeReceiptHtml(lines.join('\n'))}</body>
    </html>
  `;

  // Try silent backend printing first
  try {
    const backendPrinted = await printViaBackend(lines.join('\n'));
    if (backendPrinted) return true;
  } catch (_) {}
  return printViaHiddenIframe(receiptHtml);
}
