/**
 * receiptPrinter.js — Shared Receipt Printing Utility
 * Generates formatted receipts for thermal printers and triggers browser print.
 * Non-blocking hidden iframe architecture prevents UI freeze and thread locking.
 */

import { settingsStore } from './settingsStore.js';
import { escpos, printerPool, isWebSerialSupported } from './escpos.js';
import { formatCurrency } from './formatCurrency.js';
import { BASE_URL, apiOrigin } from './api.js';
import { getToken } from './auth.js';
import { staffStore } from './staffStore.js';
import { tableStore } from './tableStore.js';

/**
 * Resolve every extra charge row and any residual reconciliation gap between
 * Subtotal / VAT / Discount and Total so receipts never hide charges or gaps.
 * @param {Object} orderData
 * @returns {{ chargeRows: Array<{ label: string, amount: number }>, inferredDiscount: number }}
 */
export function resolveReceiptExtraCharges(orderData = {}) {
  const subtotal = Number(orderData.subtotal) || 0;
  const tax = Number(orderData.tax) || 0;
  const explicitDiscount = Number(orderData.discountAmount) || 0;
  const total = Number(orderData.total) || 0;
  const rawCharges = Array.isArray(orderData.extraCharges)
    ? orderData.extraCharges
    : (Array.isArray(orderData.extra_charges) ? orderData.extra_charges : []);
  const explicitExtraTotal = Number(orderData.extraChargesTotal ?? orderData.extra_charges_total ?? 0);

  const chargeRows = [];
  let rawSumCents = 0;
  const baseForPercent = Math.max(0, subtotal - explicitDiscount);

  for (const charge of rawCharges) {
    if (!charge) continue;
    const type = String(charge.type || 'fixed').toLowerCase();
    let amt = Number(charge.amount) || 0;
    if (type === 'percent' || type === 'percentage') {
      amt = baseForPercent * (amt / 100);
    }
    const cents = Math.round(amt * 100);
    if (cents > 0) {
      rawSumCents += cents;
      chargeRows.push({
        label: String(charge.name || 'Extra Charge').trim() || 'Extra Charge',
        cents,
      });
    }
  }

  const explicitExtraCents = Math.round(explicitExtraTotal * 100);
  if (explicitExtraCents > 0) {
    if (rawSumCents === 0) {
      chargeRows.push({ label: 'Extra Charges / Fees', cents: explicitExtraCents });
      rawSumCents = explicitExtraCents;
    } else if (rawSumCents > explicitExtraCents + 1) {
      // Split-bill proportional share: scale itemized charges so their sum matches extraChargesTotal
      const scale = explicitExtraCents / rawSumCents;
      let scaledAccum = 0;
      chargeRows.forEach((r, idx) => {
        if (idx === chargeRows.length - 1) {
          r.cents = Math.max(0, explicitExtraCents - scaledAccum);
        } else {
          r.cents = Math.round(r.cents * scale);
          scaledAccum += r.cents;
        }
      });
      rawSumCents = explicitExtraCents;
    } else if (explicitExtraCents - rawSumCents > 1) {
      const rem = explicitExtraCents - rawSumCents;
      chargeRows.push({ label: 'Extra Charges / Fees', cents: rem });
      rawSumCents += rem;
    }
  }

  const subCents = Math.round(subtotal * 100);
  const taxCents = Math.round(tax * 100);
  const discCents = Math.round(explicitDiscount * 100);
  const totalCents = Math.round(total * 100);
  const gapCents = totalCents - (subCents - discCents + taxCents + rawSumCents);

  let inferredDiscount = 0;
  if (subCents > 0 && totalCents > 0) {
    if (gapCents > 1) {
      chargeRows.push({ label: 'Additional Charges / Fees', cents: gapCents });
    } else if (discCents === 0 && gapCents < -1) {
      inferredDiscount = Math.abs(gapCents) / 100;
    }
  }

  return {
    chargeRows: chargeRows.filter(r => r.cents > 0).map(r => ({ label: r.label, amount: r.cents / 100 })),
    inferredDiscount,
  };
}

/**
 * Generate and trigger printing of a receipt for a completed order.
 *
 * Routing priority:
 *   1. Workspace-specific printer via printerPool (USB or Network).
 *   2. Legacy ESC/POS singleton (escpos) if already connected and no workspace router is set.
 *   3. Silent backend HTTP print endpoint (xprinter.exe bridge).
 *   4. Non-blocking hidden iframe browser print as final fallback.
 *
 * @param {Object} orderData        — The completed order details
 * @param {string} [workspaceId]    — Override workspace; defaults to getWorkspaceId()
 * @returns {Promise<boolean>} true if receipt was triggered
 */
export async function printReceipt(orderData, workspaceId = null) {
  try {
    if (!orderData) return false;

    // Resolve workspace from arg or auth context
    let getWorkspaceId, showToast;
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
    const ws = workspaceId || orderData?.workspaceId || orderData?.workspace_id || (typeof getWorkspaceId === 'function' ? getWorkspaceId() : null);

    // If printer is disabled / set to 'none', skip entirely
    if (!printer || printer === 'none') return false;

    const hasPrinters = (hw.printers || []).length > 0;

    const general = settingsStore.getGeneral(ws);
    const receipt = settingsStore.getReceipts();
    const taxRate = settingsStore.getTaxRate(ws);
    const businessName = settingsStore.getBusinessName(ws);
    const header = settingsStore.getReceiptHeader();
    const footer = settingsStore.getReceiptFooter();
    const showCustomerCopy = receipt.printCustomerCopy;

    const now = new Date();
    const dateStr = now.toLocaleDateString();
    const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

    // fmt: keeps the live currency symbol for HTML preview (shows real ₦ symbol).
    // printFmt: maps currency prefix to the custom ESC/POS Naira char (ASCII slot 0x24).
    // Handles BOTH Unicode ₦ (U+20A6) AND the literal text 'NGN' prefix,
    // because the user's stored currencySymbol may be either form.
    const fmt = (n) => formatCurrency(n);
    const printFmt = (n) => {
      let s = fmt(n);
      s = s.replace(/₦/g, '$');
      s = s.replace(/^NGN\s*/g, '$');
      s = s.replace(/£/g, 'GBP ');
      s = s.replace(/€/g, 'EUR ');
      return s;
    };

    // Build receipt text lines — 48-char wide (Font A, 80mm).
    const lines = [];
    const W = 48;
    const divider = '-'.repeat(W);
    const doubleDivider = '='.repeat(W);

    // Right-justify a currency value against a label in W chars.
    // Uses printFmt so padding length is always correct (no multi-byte chars).
    const fmtRow = (label, value) => {
      const valStr = printFmt(value);
      const spaces = W - label.length - valStr.length;
      return label + ' '.repeat(Math.max(1, spaces)) + valStr;
    };

    // Truncate a string to at most maxLen visible characters (never wrap).
    const trunc = (str, maxLen = W) => str ? String(str).substring(0, maxLen) : '';

    // Centre text within W chars, truncating first to prevent overflow.
    const center48 = (text) => {
      if (!text) return '';
      const t = String(text).substring(0, W);
      const pad = Math.max(0, Math.floor((W - t.length) / 2));
      return ' '.repeat(pad) + t;
    };

    // ── Header ─────────────────────────────────────────────────────────────
    lines.push(doubleDivider);

    // Business name used for HTML preview only; printer uses graphic logo.
    const businessNameText = (receipt.businessName || businessName || 'UJ Kitchen & Bar').toUpperCase();

    const smartWordWrap = (str, max) => {
      if (!str) return [];
      const words = String(str).split(' ');
      const wrapLines = [];
      let cur = '';
      for (const w of words) {
        if ((cur + (cur ? ' ' : '') + w).length > max) {
          if (cur) wrapLines.push(cur.trim());
          cur = w;
        } else {
          cur += (cur ? ' ' : '') + w;
        }
      }
      if (cur) wrapLines.push(cur.trim());
      return wrapLines;
    };

    if (receipt.tagline) {
      smartWordWrap(receipt.tagline, W).forEach(l => lines.push(center48(l)));
    } else if (general.tagline) {
      smartWordWrap(general.tagline, W).forEach(l => lines.push(center48(l)));
    }

    if (receipt.address) {
      smartWordWrap(receipt.address, W).forEach(l => lines.push(center48(l)));
    } else if (general.address) {
      smartWordWrap(general.address, W).forEach(l => lines.push(center48(l)));
    }

    const prPhone = receipt.phone || general.phone;
    if (prPhone) lines.push(center48(trunc(prPhone)));

    const prEmail = receipt.email || general.email;
    if (prEmail) lines.push(center48(trunc(prEmail)));

    const prSocial = receipt.socialMedia;
    if (prSocial) lines.push(center48(trunc(prSocial)));

    lines.push(doubleDivider);

    // ── Order meta ─────────────────────────────────────────────────────────
    const ordId = String(orderData.orderId || '0000');
    // Canonical order number — identical to POS, KDS, Pending Bills, Transactions & KOT.
    const displayOrderId = ordId.substring(0, 6).toUpperCase();
    lines.push(`Order:  #${displayOrderId}`);

    // Resolve internal table IDs (tbl-xxxx, tbl_0001, UUID) to the human-readable number.
    const resolveTableLabel = () => {
      if (orderData.orderType === 'WALK_IN') return 'Takeout';
      const raw = orderData.table;
      if (!raw) return 'Walk-in';
      const s = String(raw).trim();
      if (/^walk-?in/i.test(s) || /^takeout$/i.test(s)) return s.toLowerCase() === 'takeout' ? 'Takeout' : 'Walk-in';
      let tObj = null;
      try {
        tObj = tableStore.getTableById(s);
        if (!tObj && /^tbl[_-]\d+$/i.test(s)) {
          tObj = tableStore.getTableByNumber(s.replace(/^tbl[_-]/i, ''));
        }
      } catch { tObj = null; }
      if (tObj && tObj.tableNumber != null) return String(tObj.tableNumber).padStart(2, '0');
      if (/^\d+$/.test(s)) return s.padStart(2, '0');
      const labelMatch = s.match(/^table\s+(\d+)$/i);
      if (labelMatch) return labelMatch[1].padStart(2, '0');
      if (/^tbl[_-]\d+$/i.test(s)) return s.replace(/^tbl[_-]0*/i, '').padStart(2, '0');
      return s;
    };
    const tableString = resolveTableLabel();
    lines.push(`Table:  ${tableString}`);
    let serverName = orderData.waiter || 'Staff';
    if (serverName.startsWith('emp_')) {
      const emp = staffStore.getEmployeeById(serverName);
      if (emp) serverName = emp.name;
    }
    if (receipt.printServer !== false) {
      lines.push(`Server: ${serverName}`);
    }
    lines.push(`Type:   ${String(orderData.orderType || '').toUpperCase() === 'WALK_IN' ? 'Walk-in' : (String(orderData.orderType || '').toUpperCase() === 'DELIVERY' ? 'Delivery' : (String(orderData.orderType || '').toUpperCase() === 'PICKUP' ? 'Pickup' : 'Dine-in'))}`);
    lines.push(`Date:   ${dateStr}  ${timeStr}`);
    lines.push(divider);

    // ── Items ──────────────────────────────────────────────────────────────
    // 42-char column layout: NAME(20) + QTY(3) + dynamic spaces + AMT
    const hName = 'ITEM'.padEnd(20);
    const hQty = 'QTY'.padEnd(3);
    const hAmt = 'AMT';
    const hSp = W - hName.length - hQty.length - hAmt.length;
    lines.push(hName + ' ' + hQty + ' '.repeat(Math.max(1, hSp - 1)) + hAmt);
    lines.push(divider);
    const items = Array.isArray(orderData.items) ? orderData.items : [];
    
    // HTML fallback builder (to avoid font kerning issues)
    let htmlItems = `<table style="width:100%; border-collapse:collapse; font-family:'Courier New', monospace; font-size:12px; margin-bottom:8px;">
      <thead>
        <tr>
          <th style="text-align:left; border-bottom:1px dashed #000; padding-bottom:4px;">ITEM</th>
          <th style="text-align:center; border-bottom:1px dashed #000; padding-bottom:4px;">QTY</th>
          <th style="text-align:right; border-bottom:1px dashed #000; padding-bottom:4px;">AMT</th>
        </tr>
      </thead>
      <tbody>`;

    for (const c of items) {
      const name = c.item ? (c.item.name || c.name || 'Item') : (c.name || 'Item');
      const price = c.item
        ? (c.item.sellingPrice || c.item.price || c.item.unit_price || 0)
        : (c.sellingPrice || c.price || c.unitPrice || c.unit_price || 0);
      const qty = c.qty || c.quantity || 1;
      const discount = c.discount || 0;
      const lineTotal = (price * qty) - discount;
      
      // Raw text (ESC/POS) formatting with dynamic spacing
      const nStr = name.length > 20 ? name.substring(0, 19) + '.' : name;
      const qStr = String(qty);
      const aStr = printFmt(lineTotal);
      
      const nCol = nStr.padEnd(20);
      const qCol = qStr.padEnd(3);
      const spacesNeeded = W - nCol.length - qCol.length - aStr.length;
      // ESC E on/off = bold for item lines
      lines.push('\x1B\x45\x01' + nCol + ' ' + qCol + ' '.repeat(Math.max(1, spacesNeeded - 1)) + aStr + '\x1B\x45\x00');
      
      // HTML formatting
      htmlItems += `
        <tr>
          <td style="text-align:left; padding:2px 0;">${escapeReceiptHtml(name)}</td>
          <td style="text-align:center; padding:2px 0;">${qty}</td>
          <td style="text-align:right; padding:2px 0;">${escapeReceiptHtml(fmt(lineTotal))}</td>
        </tr>`;

      if (discount > 0) {
        const discountStr = `  Less Discount: -${printFmt(discount)}`;
        lines.push(discountStr);
        htmlItems += `<tr><td colspan="3" style="text-align:left; padding-left:8px; font-size:10px; color:#555;">Less Discount: -${escapeReceiptHtml(fmt(discount))}</td></tr>`;
      }

      if (c.notes) {
        lines.push('  Note: ' + trunc(c.notes, W - 8));
        htmlItems += `<tr><td colspan="3" style="text-align:left; padding-left:8px; font-size:10px;">Note: ${escapeReceiptHtml(c.notes)}</td></tr>`;
      }
    }
    lines.push(divider);
    htmlItems += `</tbody></table>`;

    let htmlSummary = `<table style="width:100%; border-collapse:collapse; font-family:'Courier New', monospace; font-size:12px; margin-bottom:8px;"><tbody>`;
    const addHtmlRow = (label, val, bold=false) => {
      htmlSummary += `<tr>
        <td style="text-align:left; padding:2px 0; ${bold ? 'font-weight:bold;' : ''}">${escapeReceiptHtml(label)}</td>
        <td style="text-align:right; padding:2px 0; ${bold ? 'font-weight:bold;' : ''}">${escapeReceiptHtml(fmt(val))}</td>
      </tr>`;
    };

    const { chargeRows, inferredDiscount } = resolveReceiptExtraCharges(orderData);
    const effectiveDiscount = (Number(orderData.discountAmount) || 0) > 0
      ? Number(orderData.discountAmount)
      : inferredDiscount;

    lines.push(fmtRow('Subtotal', orderData.subtotal || 0));
    addHtmlRow('Subtotal', orderData.subtotal || 0);

    lines.push(fmtRow('VAT (' + taxRate + '%)', orderData.tax || 0));
    addHtmlRow('VAT (' + taxRate + '%)', orderData.tax || 0);

    if (effectiveDiscount > 0) {
      const discLabel = (Number(orderData.discountAmount) || 0) > 0 ? 'Item Discounts' : 'Discount';
      const discStr = '-' + printFmt(effectiveDiscount);
      const dSpaces = W - discLabel.length - discStr.length;
      lines.push(discLabel + ' '.repeat(Math.max(1, dSpaces)) + discStr);
      htmlSummary += `<tr><td style="text-align:left; padding:2px 0;">${escapeReceiptHtml(discLabel)}</td><td style="text-align:right; padding:2px 0;">${escapeReceiptHtml('-' + fmt(effectiveDiscount))}</td></tr>`;
    }

    for (const row of chargeRows) {
      lines.push(fmtRow(row.label, row.amount));
      addHtmlRow(row.label, row.amount);
    }

    lines.push(divider);
    htmlSummary += `<tr><td colspan="2" style="border-bottom:1px dashed #000; padding:4px 0;"></td></tr>`;

    const displayedTotal = orderData.total || 0;
    // ESC E + ESC G = bold + double-strike for Total line
    lines.push('\x1B\x45\x01\x1B\x47\x01' + fmtRow('Total:', displayedTotal) + '\x1B\x45\x00\x1B\x47\x00');
    addHtmlRow('Total:', displayedTotal, true);

    const tipAmount = Number(orderData.calculatedTip) || 0;
    if (receipt.showTipOnReceipt !== false && tipAmount > 0) {
      lines.push(fmtRow('Tip:', tipAmount));
      addHtmlRow('Tip:', tipAmount);

      const grandTotal = displayedTotal + tipAmount;
      lines.push('\x1B\x45\x01\x1B\x47\x01' + fmtRow('Grand Total:', grandTotal) + '\x1B\x45\x00\x1B\x47\x00');
      addHtmlRow('Grand Total:', grandTotal, true);

      lines.push(doubleDivider);
      htmlSummary += `<tr><td colspan="2" style="border-bottom:2px dashed #000; padding:4px 0;"></td></tr>`;

      const paidAmt = Number(orderData.amountPaid) || grandTotal;
      lines.push(fmtRow('Amount Paid:', paidAmt));
      addHtmlRow('Amount Paid:', paidAmt, true);
    } else {
      lines.push(doubleDivider);
      htmlSummary += `<tr><td colspan="2" style="border-bottom:2px dashed #000; padding:4px 0;"></td></tr>`;
    }
    htmlSummary += `</tbody></table>`;

    // ── Payment method ─────────────────────────────────────────────────────
    lines.push(`Payment: ${orderData.paymentMethod || 'Cash'}`);
    lines.push('');
    let htmlMetaBottom = `<div style="font-family:'Courier New', monospace; font-size:12px; margin-bottom:8px;">
      Payment: ${escapeReceiptHtml(orderData.paymentMethod || 'Cash')}
    </div>`;

    // ── Wi-Fi ──────────────────────────────────────────────────────────────
    if (receipt.showWifiPassword && receipt.wifiPassword) {
      lines.push(`Wi-Fi: ${receipt.wifiPassword}`);
      lines.push('');
      htmlMetaBottom += `<div style="font-family:'Courier New', monospace; font-size:12px; margin-bottom:8px;">
        Wi-Fi: ${escapeReceiptHtml(receipt.wifiPassword)}
      </div>`;
    }

    // ── Footer / Thank you ─────────────────────────────────────────────────
    let htmlFooter = `<div style="text-align:center; font-family:'Courier New', monospace; font-size:12px; margin-top:16px;">`;
    if (footer) {
      smartWordWrap(footer, W).forEach(l => {
        lines.push(center48(l));
        htmlFooter += `<div>${escapeReceiptHtml(l)}</div>`;
      });
    } else {
      smartWordWrap('Thank you for dining with us!', W).forEach(l => {
        lines.push(center48(l));
        htmlFooter += `<div>${escapeReceiptHtml(l)}</div>`;
      });
    }
    htmlFooter += `</div>`;

    // ── Barcode (CODE128) ──────────────────────────────────────────────────
    // ESC/POS GS k m d1..dk NUL  (m=73 = CODE128, must be prefixed with {B)
    // Only printed when the 'Print Barcode on Receipt' setting is enabled.
    if (receipt.printBarcode !== false) {
      const barcodeValue = String(orderData.orderId || '00000').substring(0, 6).toUpperCase();
      // GS k <type> <length> <data>
      // Type 73 = CODE128; data must start with '{B' to select charset B
      const barcodeData = '{B' + barcodeValue;
      // Barcode height: GS h <n>  (n=80 = ~32mm tall)
      const barcodeHeight = String.fromCharCode(0x1D, 0x68, 80);
      // Barcode width: GS w <n>   (n=2 = medium)
      const barcodeWidth  = String.fromCharCode(0x1D, 0x77, 2);
      // HRI (Human Readable Interpretation) below: GS H 2
      const barcodeHRI    = String.fromCharCode(0x1D, 0x48, 2);
      // Centre alignment before barcode: ESC a 1
      const alignCenter   = String.fromCharCode(0x1B, 0x61, 1);
      // Left alignment after: ESC a 0
      const alignLeft     = String.fromCharCode(0x1B, 0x61, 0);
      // GS k 73 <len> <data>  (no NUL needed when length byte is used)
      const barcodeCmd    = String.fromCharCode(0x1D, 0x6B, 73, barcodeData.length)
                          + barcodeData;
      lines.push('');
      lines.push(alignCenter + barcodeHeight + barcodeWidth + barcodeHRI + barcodeCmd + alignLeft);
      lines.push('');
    }

    // ── Trailing feed + ESC/POS partial-cut ───────────────────────────────
    // 3 x LF advances text past the print head so the last line is visible.
    // GS V 65 16 (0x1D 0x56 0x41 0x10) = partial cut; use 0x00 for full cut.
    const FEED_AND_CUT = '\n\n\n' + String.fromCharCode(0x1D, 0x56, 0x41, 0x10);

    const receiptText = lines.join('\n') + FEED_AND_CUT;

    // ── Route 1 & 2: USB / WebSerial Fallback ────────────────────────────
    const isUSB = hw.posPrinter === 'usb' || (hasPrinters && hw.printers.some(p => p.transport === 'USB' && p.workspace_id === ws));
    if (isUSB && isWebSerialSupported()) {
      try {
        const token = getToken();
        if (token) {
          const genRes = await fetch(`${apiOrigin()}/api/v1/print/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({ receipt_text: receiptText, workspace_id: ws })
          });
          if (genRes.ok) {
            const genData = await genRes.json();
            if (genData.data_base64) {
              const binaryString = atob(genData.data_base64);
              const rawBytes = new Uint8Array(binaryString.length);
              for (let i = 0; i < binaryString.length; i++) {
                rawBytes[i] = binaryString.charCodeAt(i);
              }
              const result = await printerPool.printRawBytes(rawBytes, ws);
              if (result.ok) return true;
            }
          }
        }
      } catch (err) {
        console.warn('[ReceiptPrinter] Failed to print via WebSerial backend payload:', err);
      }
    }
    
    // Construct HTML payload using the structured blocks
    let baseHtmlContent = `
      <div style="text-align:center; font-family:'Courier New', monospace; font-size:12px; margin-bottom:12px;">
        <div class="receipt-header-large" style="font-weight:bold;">${escapeReceiptHtml(businessNameText)}</div>
        ${receipt.tagline ? `<div>${escapeReceiptHtml(receipt.tagline)}</div>` : (general.tagline ? `<div>${escapeReceiptHtml(general.tagline)}</div>` : '')}
        ${receipt.address ? `<div>${escapeReceiptHtml(receipt.address)}</div>` : (general.address ? `<div>${escapeReceiptHtml(general.address)}</div>` : '')}
        ${prPhone ? `<div>${escapeReceiptHtml(prPhone)}</div>` : ''}
        ${prEmail ? `<div>${escapeReceiptHtml(prEmail)}</div>` : ''}
        ${prSocial ? `<div>${escapeReceiptHtml(prSocial)}</div>` : ''}
      </div>
      <hr style="border-top:2px dashed #000; margin:8px 0;" />
      <div style="font-family:'Courier New', monospace; font-size:12px; margin-bottom:12px; display:grid; grid-template-columns: auto auto; gap: 4px;">
        <div>Order:</div><div>#${escapeReceiptHtml(displayOrderId)}</div>
        <div>Table:</div><div>${escapeReceiptHtml(tableString)}</div>
        ${receipt.printServer !== false ? `<div>Server:</div><div>${escapeReceiptHtml((() => {
          let s = orderData.waiter || 'Staff';
          if (s.startsWith('emp_')) {
            const emp = staffStore.getEmployeeById(s);
            if (emp) s = emp.name;
          }
          return s;
        })())}</div>` : ''}
        <div>Type:</div><div>${escapeReceiptHtml(String(orderData.orderType || '').toUpperCase() === 'WALK_IN' ? 'Walk-in' : (String(orderData.orderType || '').toUpperCase() === 'DELIVERY' ? 'Delivery' : (String(orderData.orderType || '').toUpperCase() === 'PICKUP' ? 'Pickup' : 'Dine-in')))}</div>
        <div>Date:</div><div>${escapeReceiptHtml(dateStr)} ${escapeReceiptHtml(timeStr)}</div>
      </div>
      <hr style="border-top:1px dashed #000; margin:8px 0;" />
      ${htmlItems}
      ${htmlSummary}
      ${htmlMetaBottom}
      ${htmlFooter}
    `;

    const copies = showCustomerCopy ? [baseHtmlContent, baseHtmlContent] : [baseHtmlContent];

    const printBodyHtml = copies.map((htmlBlock, i) => `
      <div class="receipt-page">
        ${showCustomerCopy && i > 0 ? '<div style="text-align:center; font-family:\'Courier New\', monospace; font-weight:bold; margin-bottom:8px; font-size:10px;">--- CUSTOMER COPY ---</div>' : ''}
        ${htmlBlock}
        ${i < copies.length - 1 ? '<div style="page-break-after:always; border-bottom:2px dashed #ccc; margin:16px 0;"></div>' : ''}
      </div>
    `).join('\n');

    const fullHtml = `
      <!DOCTYPE html>
      <html>
      <head>
        <title>Receipt #${displayOrderId}</title>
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
          .receipt-header-large {
            font-size: 1.8em;
            font-weight: bold;
            line-height: 1;
          }
          .receipt-page { margin-bottom: 16px; }
        </style>
      </head>
      <body>
        ${printBodyHtml}
      </body>
      </html>
    `;

    // ── Route 3: Silent backend print (xprinter.exe / network printer) ────
    try {
      const backendPrinted = await printViaBackend(receiptText, ws, orderData);
      if (backendPrinted) return true;
      console.warn('[ReceiptPrinter] Backend print failed. Browser print dialog disabled for silent printing.');
      return false;
    } catch (err) {
      console.warn('[ReceiptPrinter] Backend print failed, browser print disabled:', err);
      return false;
    }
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
 * Passes workspace_id so the backend routes to the correct workspace printer.
 * Returns true if the backend successfully printed, false otherwise.
 */
async function printViaBackend(receiptText, workspaceId = '', orderData = {}) {
  const token = getToken();
  if (!token) return false;

  const items = Array.isArray(orderData.items) ? orderData.items : [];
  let summary = 'Receipt Print';
  if (items.length > 0) {
    const firstItemName = items[0].item ? (items[0].item.name || items[0].name) : items[0].name;
    summary = firstItemName || 'Item';
    if (items.length > 1) summary += ` + ${items.length - 1} more`;
  }

  try {
    const res = await fetch(`${apiOrigin()}/api/v1/print/receipt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({
        receipt_text: receiptText,
        workspace_id: workspaceId || '',
        order_id: String(orderData.orderId || orderData.id || ''),
        items_summary: summary
      }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      console.warn('[ReceiptPrinter] Backend print error:', err.error || res.statusText);
      if (res.status === 400 || res.status === 503) {
        if (err && err.error && err.error.includes("Offline or Unregistered")) {
          let showToast = (msg) => console.warn(msg);
          try {
            const mainMod = await import('./main.js');
            if (mainMod.showToast) showToast = mainMod.showToast;
          } catch {}
          showToast(err.error, 'error');
        }
      }
      return false;
    }

    return true;
  } catch (err) {
    console.warn('[ReceiptPrinter] Network or execution error while contacting backend printer:', err);
    return false;
  }
}

/** Center text relative to 48-char receipt width */
function centerText(text) {
  if (!text) return '';
  const width = 48;
  const pad = Math.max(0, Math.floor((width - text.length) / 2));
  return ' '.repeat(pad) + text;
}

/** Escape HTML for safe insertion into receipt window and parse ESC/POS commands */
function escapeReceiptHtml(str) {
  const CMD_BOLD_ON = String.fromCharCode(0x1B, 0x45, 0x01);
  const CMD_BOLD_OFF = String.fromCharCode(0x1B, 0x45, 0x00);
  const CMD_SIZE_DOUBLE = String.fromCharCode(0x1D, 0x21, 0x11);
  const CMD_SIZE_NORMAL = String.fromCharCode(0x1D, 0x21, 0x00);
  const CUT_CMD = String.fromCharCode(0x1D, 0x56, 0x41, 0x10);

  return String(str || '')
    .split(CMD_BOLD_ON).join('<b>')
    .split(CMD_BOLD_OFF).join('</b>')
    .split(CMD_SIZE_DOUBLE).join('<span class="receipt-header-large">')
    .split(CMD_SIZE_NORMAL).join('</span>')
    .split(CUT_CMD).join('')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/&lt;b&gt;/g, '<b>')
    .replace(/&lt;\/b&gt;/g, '</b>')
    .replace(/&lt;span class=&quot;receipt-header-large&quot;&gt;/g, '<span class="receipt-header-large">')
    .replace(/&lt;\/span&gt;/g, '</span>');
}

/**
 * Print Official End-of-Day Z-Report
 * @param {Object} zReport
 */
export async function printZReport(zReport) {
  if (!zReport) return false;
  const global = settingsStore.getGlobal();
  const globalBusinessName = global.businessName || 'UJ Kitchen & Bar';
  const wsLabel = zReport.workspaceId === 'BAR_GRILL' ? '(Bar & Grill)' : (zReport.workspaceId === 'WHATSAPP' ? '(WhatsApp AI Hub)' : '(Restaurant)');
  const businessName = `${globalBusinessName} ${wsLabel}`;
  const general = settingsStore.getGeneral();
  const fmt = (n) => formatCurrency(n || 0);

  const W = 48;
  const divider = '-'.repeat(W);
  const doubleDivider = '='.repeat(W);
  const fmtRow = (label, value) => {
    const valStr = fmt(value);
    const spaces = W - label.length - valStr.length;
    return label + ' '.repeat(Math.max(1, spaces)) + valStr;
  };
  const lines = [];

  lines.push(doubleDivider);
  lines.push(centerText(businessName));
  if (general.phone) lines.push(centerText(general.phone));
  lines.push(centerText('END-OF-DAY Z-REPORT'));
  lines.push(doubleDivider);

  const isWhatsAppChannel = String(zReport.workspaceId || '').toUpperCase() === 'WHATSAPP';

  lines.push(`Report #:   Z-${String(zReport.reportNumber || '001').padStart(3, '0')}`);
  lines.push(`Generated:  ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`);
  lines.push(`Shift Open: ${new Date(zReport.openedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`);
  lines.push(`Shift Close:${new Date(zReport.closedAt || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`);
  if (!isWhatsAppChannel) {
    lines.push(`Cashier:    ${zReport.cashierName || 'Staff'}`);
  } else {
    lines.push('Channel:    WhatsApp AI Hub (Transfer Only)');
  }
  lines.push(`Manager:    ${zReport.managerName || 'Superadmin Root'}`);
  lines.push(`Total Orders: ${zReport.orderCount || 0}`);
  lines.push(divider);

  lines.push('FINANCIAL SUMMARY');
  lines.push(divider);
  lines.push(fmtRow('Gross Sales:', zReport.grossSales));
  if (Number(zReport.discountTotal) > 0 || !isWhatsAppChannel) {
    const discStr = '-' + fmt(zReport.discountTotal);
    const dSp = W - 'Discounts:'.length - discStr.length;
    lines.push('Discounts:' + ' '.repeat(Math.max(1, dSp)) + discStr);
  }
  if (isWhatsAppChannel && Number(zReport.refundsTotal) > 0) {
    const refStr = '-' + fmt(zReport.refundsTotal);
    const rSp = W - 'Refunds Issued:'.length - refStr.length;
    lines.push('Refunds Issued:' + ' '.repeat(Math.max(1, rSp)) + refStr);
  }
  lines.push(fmtRow('Net Sales:', zReport.netSales));
  lines.push(fmtRow(isWhatsAppChannel ? 'VAT Included:' : 'Global VAT:', zReport.taxTotal));
  lines.push(doubleDivider);
  lines.push(fmtRow('GRAND TOTAL:', zReport.grandTotal));
  lines.push(doubleDivider);

  lines.push('PAYMENT METHOD TENDERS');
  lines.push(divider);
  const pay = zReport.paymentBreakdown || {};
  if (isWhatsAppChannel) {
    lines.push(fmtRow('Bank Transfer:', pay.mobile || 0));
    lines.push(fmtRow('Cash (Disabled):', 0));
    lines.push(fmtRow('Card (Disabled):', 0));
    lines.push(divider);

    lines.push('ONLINE CHANNEL RECONCILIATION');
    lines.push(divider);
    lines.push('Mode:       100% Bank Transfer');
    lines.push('Drawer Variance:    ' + fmt(0) + ' (BALANCED)');
    lines.push(doubleDivider);
  } else {
    lines.push(fmtRow('Cash:', pay.cash || 0));
    lines.push(fmtRow('Card:', pay.card || 0));
    lines.push(fmtRow('Transfer/Mobile:', pay.mobile || 0));
    lines.push(divider);

    lines.push('WAITSTAFF TIP PAYOUT BREAKDOWN');
    lines.push(divider);
    lines.push(fmtRow('Total Tips Declared:', zReport.totalTips || 0));
    if (zReport.staffTips && Object.keys(zReport.staffTips).length > 0) {
      Object.entries(zReport.staffTips).forEach(([name, tips]) => {
        lines.push(`  ${name}:`);
        lines.push(fmtRow(`    Total Payout Owed:`, tips.total));
        if (tips.nonCash > 0) {
          lines.push(fmtRow(`    (Digital portion:`, tips.nonCash) + ')');
        }
      });
    } else {
      lines.push('  (No tips recorded)');
    }
    lines.push(divider);

    lines.push('CASH DRAWER RECONCILIATION');
    lines.push(divider);
    lines.push(fmtRow('Opening Float:', zReport.openingFloat));
    lines.push(fmtRow('+ Cash Sales:', pay.cash || 0));
    if (zReport.netMovements) {
      lines.push(fmtRow('+/- Cash Movements:', zReport.netMovements));
    }
    lines.push(fmtRow('Expected in Drawer:', zReport.expectedCash));
    lines.push(fmtRow('Actual Counted Cash:', zReport.actualCash));
    lines.push(divider);
    const varStr = (zReport.variance >= 0 ? '+' : '') + fmt(zReport.variance);
    const varSp = W - 'VARIANCE:'.length - varStr.length;
    lines.push('VARIANCE:' + ' '.repeat(Math.max(1, varSp)) + varStr);
    const stStr = String(zReport.varianceStatus || 'BALANCED');
    const stSp = W - 'STATUS:'.length - stStr.length;
    lines.push('STATUS:' + ' '.repeat(Math.max(1, stSp)) + stStr);
    lines.push(doubleDivider);
  }

  if (zReport.note) {
    lines.push(`Notes: ${zReport.note}`);
    lines.push(divider);
  }

  lines.push('');
  if (!isWhatsAppChannel) {
    lines.push('Cashier: ____________________');
  }
  lines.push('Manager: ____________________');
  lines.push('');
  lines.push(centerText(isWhatsAppChannel ? 'WHATSAPP CHANNEL AUDITED' : 'REGISTER RESET & AUDITED'));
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
        .logo-container { text-align: center; margin-bottom: 8px; }
        .logo-img { max-height: 60px; max-width: 100%; object-fit: contain; }
      </style>
    </head>
    <body>
      <div class="logo-container">
        <img src="/assets/logo.png" class="logo-img" alt="" onerror="this.style.display='none'">
      </div>
      ${escapeReceiptHtml(lines.join('\n'))}
    </body>
    </html>
  `;

  if (zReport._returnHtmlOnly) {
    return receiptHtml;
  }

  const textContent = lines.join('\n');

  const printWs = isWhatsAppChannel ? 'RESTAURANT' : (zReport.workspaceId || '');
  try {
    const backendPrinted = await printViaBackend(textContent, printWs, { id: `Z-${zReport.reportNumber}`, items: [] });
    if (backendPrinted) return true;
  } catch (_) { }
  return false; // Silent printing only, fallback disabled
}

/**
 * Print Mid-Shift X-Report
 * @param {Object} xReport
 */
export async function printXReport(xReport) {
  if (!xReport) return false;
  const global = settingsStore.getGlobal();
  const globalBusinessName = global.businessName || 'UJ Kitchen & Bar';
  const wsLabel = xReport.workspaceId === 'BAR_GRILL' ? '(Bar & Grill)' : '(Restaurant)';
  const businessName = `${globalBusinessName} ${wsLabel}`;
  const general = settingsStore.getGeneral();
  const fmt = (n) => formatCurrency(n || 0);

  const W = 48;
  const divider = '-'.repeat(W);
  const doubleDivider = '='.repeat(W);
  const fmtRow = (label, value) => {
    const valStr = fmt(value);
    const spaces = W - label.length - valStr.length;
    return label + ' '.repeat(Math.max(1, spaces)) + valStr;
  };
  const lines = [];

  const personal = !!xReport.personal;
  lines.push(doubleDivider);
  lines.push(centerText(businessName));
  if (general.phone) lines.push(centerText(general.phone));
  lines.push(centerText(personal ? 'MY SHIFT SUMMARY' : 'MID-SHIFT X-REPORT'));
  lines.push(centerText(personal ? '(PERSONAL - NOT A Z-REPORT)' : '(NON-RESET AUDIT READ)'));
  lines.push(doubleDivider);

  lines.push(`Generated:  ${new Date().toLocaleDateString()} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`);
  lines.push(`${personal ? 'Since:     ' : 'Shift Open:'} ${new Date(xReport.shiftOpenedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`);
  lines.push(`${personal ? 'Server:   ' : 'Cashier:  '}  ${xReport.cashierName || 'Staff'}`);
  lines.push(`Orders:     ${xReport.orderCount || 0}`);
  lines.push(divider);

  lines.push('CURRENT SHIFT TOTALS');
  lines.push(divider);
  lines.push(fmtRow('Gross Sales:', xReport.grossSales));
  const discStr = '-' + fmt(xReport.discountTotal);
  const dSp = W - 'Discounts:'.length - discStr.length;
  lines.push('Discounts:' + ' '.repeat(Math.max(1, dSp)) + discStr);
  lines.push(fmtRow('Net Sales:', xReport.netSales));
  lines.push(fmtRow('VAT Collected:', xReport.taxTotal));
  lines.push(doubleDivider);
  lines.push(fmtRow('GRAND TOTAL:', xReport.grandTotal));
  lines.push(doubleDivider);

  lines.push('TENDER BREAKDOWN');
  lines.push(divider);
  lines.push(fmtRow('Cash:', xReport.cashSales));
  lines.push(fmtRow('Card:', xReport.cardSales));
  lines.push(fmtRow('Transfer/Mobile:', xReport.mobileSales));
  lines.push(divider);

  lines.push(personal ? 'MY TIPS' : 'WAITSTAFF TIP PAYOUT BREAKDOWN');
  lines.push(divider);
  lines.push(fmtRow('Total Tips Declared:', xReport.totalTips || 0));
  if (personal) {
    lines.push(fmtRow('  Cash tips (you keep):', xReport.cashTipTotal || 0));
    lines.push(fmtRow('  Card/Transfer tips owed:', xReport.cardTipTotal || 0));
  } else if (xReport.staffTips && Object.keys(xReport.staffTips).length > 0) {
    Object.entries(xReport.staffTips).forEach(([name, tips]) => {
      lines.push(`  ${name}:`);
      lines.push(fmtRow(`    Total Payout Owed:`, tips.total));
      if (tips.nonCash > 0) {
        lines.push(fmtRow(`    (Digital portion:`, tips.nonCash) + ')');
      }
    });
  } else {
    lines.push('  (No tips recorded)');
  }
  lines.push(divider);

  if (personal) {
    lines.push('HAND OVER');
    lines.push(divider);
    lines.push(fmtRow('Cash to cash handler:', xReport.cashToHandOver || 0));
    lines.push(doubleDivider);
  } else {
    lines.push('CASH POSITION');
    lines.push(divider);
    lines.push(fmtRow('Opening Float:', xReport.openingFloat));
    lines.push(fmtRow('+ Cash Sales:', xReport.cashSales));
    lines.push(fmtRow('Expected Cash:', xReport.expectedCash));
    lines.push(doubleDivider);
    lines.push(centerText('SHIFT REMAINS OPEN'));
    lines.push(doubleDivider);
  }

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
        .logo-container { text-align: center; margin-bottom: 8px; }
        .logo-img { max-height: 60px; max-width: 100%; object-fit: contain; }
      </style>
    </head>
    <body>
      <div class="logo-container">
        <img src="/assets/logo.png" class="logo-img" alt="" onerror="this.style.display='none'">
      </div>
      ${escapeReceiptHtml(lines.join('\n'))}
    </body>
    </html>
  `;

  if (xReport._returnHtmlOnly) {
    return receiptHtml;
  }

  const textContent = lines.join('\n');


  try {
    const backendPrinted = await printViaBackend(textContent, xReport.workspaceId || '', { id: `X-Report`, items: [] });
    if (backendPrinted) return true;
  } catch (_) { }
  return false; // Silent printing only, fallback disabled
}
