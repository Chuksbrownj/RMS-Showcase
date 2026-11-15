import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';
import { resolveReceiptExtraCharges } from './receiptPrinter.js';

/**
 * escpos.js — ESC/POS Thermal Printer via WebSerial API
 *
 * Provides direct communication with ESC/POS-compatible thermal printers
 * (Epson, Star, Bixolon, etc.) without going through the browser print dialog.
 *
 * Usage:
 *   import { escpos } from './escpos.js';
 *   await escpos.connect();       // Opens serial port picker
 *   await escpos.printReceipt(data); // Sends formatted receipt
 *   escpos.disconnect();
 */

/* ── ESC/POS Command Constants ──────────────────────────────────────────── */

const ESC = 0x1B;
const GS = 0x1D;

const CMD = {
  // Text formatting
  INIT:            new Uint8Array([ESC, 0x40]),                    // @ — Initialize printer
  BOLD_ON:         new Uint8Array([ESC, 0x45, 0x01]),             // Bold on
  BOLD_OFF:        new Uint8Array([ESC, 0x45, 0x00]),             // Bold off
  UNDERLINE_ON:    new Uint8Array([ESC, 0x2D, 0x01]),             // Underline on
  UNDERLINE_OFF:   new Uint8Array([ESC, 0x2D, 0x00]),             // Underline off
  DOUBLE_HEIGHT:   new Uint8Array([GS, 0x21, 0x01]),              // Double height
  DOUBLE_WIDTH:    new Uint8Array([GS, 0x21, 0x10]),              // Double width
  DOUBLE_BOTH:     new Uint8Array([GS, 0x21, 0x11]),              // Double height + width
  NORMAL:          new Uint8Array([GS, 0x21, 0x00]),              // Normal size

  // Alignment
  ALIGN_LEFT:      new Uint8Array([ESC, 0x61, 0x00]),
  ALIGN_CENTER:    new Uint8Array([ESC, 0x61, 0x01]),
  ALIGN_RIGHT:     new Uint8Array([ESC, 0x61, 0x02]),

  // Paper control
  FEED_LINE:       new Uint8Array([ESC, 0x64, 0x01]),             // Feed 1 line
  FEED_LINES:      new Uint8Array([ESC, 0x64, 0x03]),             // Feed 3 lines
  CUT_PARTIAL:     new Uint8Array([GS, 0x56, 0x00]),              // Partial cut
  CUT_FULL:        new Uint8Array([GS, 0x56, 0x01]),              // Full cut
  CUT_FEED:        new Uint8Array([GS, 0x56, 0x42, 0x00]),       // Feed & cut

  // Cash drawer
  DRAWER_OPEN:     new Uint8Array([ESC, 0x70, 0x00, 0x19, 0xFA]), // Open drawer pulse

  // Character set
  CHARSET_USA:     new Uint8Array([ESC, 0x74, 0x00]),             // USA charset
  CHARSET_PC437:   new Uint8Array([ESC, 0x74, 0x02]),             // PC437
  CHARSET_LATIN1:  new Uint8Array([ESC, 0x74, 0x10]),             // Latin1
};

/* ── WebSerial Helpers ──────────────────────────────────────────────────── */

/**
 * Check if WebSerial is available in this browser.
 */
export function isWebSerialSupported() {
  return 'serial' in navigator;
}

/* ── ESC/POS Printer Class ──────────────────────────────────────────────── */

const PRINTER_PORT_KEY = 'rms_escpos_port'; // localStorage key for last-connected port info

class ESCPOSClient {
  constructor() {
    this._port = null;
    this._reader = null;
    this._writer = null;
    this._connected = false;
    this._printerInfo = null;
    this._baudRate = 9600;
    this._isPrinting = false;
    this._listeners = new Set();

    if (isWebSerialSupported() && typeof navigator !== 'undefined' && navigator.serial) {
      try {
        navigator.serial.addEventListener('connect', () => {
          this.autoConnect().catch(() => {});
          this._notify();
        });
        navigator.serial.addEventListener('disconnect', (e) => {
          if (this._port && e.port === this._port) {
            this._connected = false;
          }
          this._notify();
        });
      } catch (e) {}
    }
  }

  subscribe(fn) {
    if (typeof fn === 'function') {
      this._listeners.add(fn);
      return () => this._listeners.delete(fn);
    }
    return () => {};
  }

  _notify() {
    for (const fn of this._listeners) {
      try { fn(this); } catch (e) { console.error('[ESC/POS] Listener error:', e); }
    }
  }

  get isPrinting() {
    return !!this._isPrinting;
  }

  /* ── Port Persistence (Auto-Reconnect) ─────────────────────────────────── */

  /**
   * Save the connected port's USB identifiers to localStorage.
   */
  _savePortInfo(port) {
    try {
      const info = port.getInfo();
      const data = {
        vendorId: info.usbVendorId,
        productId: info.usbProductId,
        baudRate: this._baudRate,
        savedAt: Date.now(),
      };
      safeSetStorage(PRINTER_PORT_KEY, JSON.stringify(data));
    } catch (e) {
      console.warn('[ESC/POS] Could not save port info:', e);
    }
  }

  /**
   * Retrieve the last-connected port's USB identifiers from localStorage.
   * @returns {Object|null} { vendorId, productId, baudRate } or null
   */
  _getLastPortInfo() {
    try {
      const raw = safeGetStorage(PRINTER_PORT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * Clear saved port info from localStorage.
   */
  _clearPortInfo() {
    try {
      safeRemoveStorage(PRINTER_PORT_KEY);
    } catch (e) {}
  }

  /**
   * Whether a printer port is currently open.
   */
  get isConnected() {
    return this._connected && this._port && this._port.readable;
  }

  /**
   * Get connection info for diagnostics.
   */
  getConnectionInfo() {
    if (!this._port) return null;
    const info = this._port.getInfo();
    return {
      usbVendorId: info.usbVendorId,
      usbProductId: info.usbProductId,
      connected: this.isConnected,
    };
  }

  /**
   * Open the browser's serial port picker and connect to a thermal printer.
   * @param {number} [baudRate=9600] — Serial baud rate (most ESC/POS printers use 9600 or 115200)
   * @returns {Promise<boolean>} true if connected successfully
   */
  async connect(baudRate = 9600) {
    if (!isWebSerialSupported()) {
      console.warn('WebSerial API not supported in this browser');
      return false;
    }

    try {
      this._baudRate = baudRate;

      // Request a serial port from the user
      this._port = await navigator.serial.requestPort({
        filters: [
          // Common ESC/POS printer vendor IDs
          { usbVendorId: 0x04b8 },  // Epson
          { usbVendorId: 0x0519 },  // Star Micronics
          { usbVendorId: 0x04e8 },  // Samsung (some POS printers)
          { usbVendorId: 0x1504 },  // Bixolon
          { usbVendorId: 0x0dd4 },  // Custom/Unknown POS
        ]
      });

      await this._port.open({ baudRate });

      this._connected = true;
      this._printerInfo = this._port.getInfo();

      // Save port info for auto-reconnect on next load
      this._savePortInfo(this._port);

      // Initialize printer
      await this._write(CMD.INIT);
      await this._write(CMD.CHARSET_LATIN1);
      await this._write(CMD.NORMAL);

      console.log('[ESC/POS] Connected to printer:', this._printerInfo);
      this._notify();
      return true;
    } catch (err) {
      console.error('[ESC/POS] Connection failed:', err);
      this._connected = false;
      this._notify();
      return false;
    }
  }

  /**
   * Attempt to auto-reconnect to a previously authorized serial port.
   * Uses navigator.serial.getPorts() to find ports the user has already
   * granted permission to, matching against the last-connected printer's
   * USB vendor/product IDs saved in localStorage.
   *
   * This avoids the browser's serial port picker dialog.
   *
   * @param {number} [baudRate] — Override baud rate (defaults to saved or 9600)
   * @returns {Promise<boolean>} true if reconnected successfully
   */
  async autoConnect(baudRate) {
    if (!isWebSerialSupported()) {
      console.warn('[ESC/POS] WebSerial not supported — skipping auto-connect');
      return false;
    }

    const saved = this._getLastPortInfo();
    if (!saved) {
      console.log('[ESC/POS] No saved printer port — user must connect manually');
      return false;
    }

    try {
      // Get all ports the user has previously authorized
      const ports = await navigator.serial.getPorts();
      if (!ports.length) {
        console.log('[ESC/POS] No previously authorized ports found');
        this._clearPortInfo();
        return false;
      }

      // Find a matching port by vendor/product ID
      let match = null;
      for (const port of ports) {
        const info = port.getInfo();
        if (info.usbVendorId === saved.vendorId && info.usbProductId === saved.productId) {
          match = port;
          break;
        }
      }

      // If no exact match, try any previously authorized POS printer
      if (!match) {
        const posVendors = [0x04b8, 0x0519, 0x04e8, 0x1504, 0x0dd4];
        for (const port of ports) {
          const info = port.getInfo();
          if (posVendors.includes(info.usbVendorId)) {
            match = port;
            break;
          }
        }
      }

      if (!match) {
        console.log('[ESC/POS] No matching POS printer found among authorized ports');
        return false;
      }

      // Open the port directly (no picker dialog)
      this._baudRate = baudRate || saved.baudRate || 9600;
      await match.open({ baudRate: this._baudRate });

      this._port = match;
      this._connected = true;
      this._printerInfo = match.getInfo();

      // Initialize printer
      await this._write(CMD.INIT);
      await this._write(CMD.CHARSET_LATIN1);
      await this._write(CMD.NORMAL);

      // Update saved info with fresh timestamp
      this._savePortInfo(match);

      console.log('[ESC/POS] Auto-reconnected to printer:', this._printerInfo);
      this._notify();
      return true;
    } catch (err) {
      console.warn('[ESC/POS] Auto-reconnect failed:', err.message);
      this._connected = false;
      this._clearPortInfo();
      this._notify();
      return false;
    }
  }

  /**
   * Disconnect from the printer.
   */
  async disconnect() {
    try {
      if (this._writer) {
        await this._writer.close();
        this._writer = null;
      }
      if (this._reader) {
        await this._reader.cancel();
        this._reader = null;
      }
      if (this._port) {
        await this._port.close();
        this._port = null;
      }
    } catch (err) {
      console.warn('[ESC/POS] Disconnect error:', err);
    }
    this._connected = false;
    this._printerInfo = null;
    this._clearPortInfo();
    this._notify();
  }

  /**
   * Send raw ESC/POS bytes to the printer.
   * @param {Uint8Array} data
   */
  async _write(data) {
    if (!this.isConnected) throw new Error('Printer not connected');
    if (!this._writer) {
      this._writer = this._port.writable.getWriter();
    }
    await this._writer.write(data);
  }

  /**
   * Send a text string to the printer.
   * Handles newline conversion to ESC/POS line feed.
   * @param {string} text
   */
  async writeText(text) {
    const encoder = new TextEncoder();
    text = String(text).replace(/₦/g, 'NGN '); 
    
    // Ensure text ends with a newline so it flushes
    if (!text.endsWith('\n')) {
      text += '\n';
    }
    
    const lines = text.split('\n');
    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i];
      if (line.length > 0) {
        await this._write(encoder.encode(line));
      }
      await this._write(CMD.FEED_LINE);
    }
  }

  /* ── High-Level Print Methods ────────────────────────────────────────── */

  /**
   * Print a formatted receipt using ESC/POS commands.
   * @param {Object} orderData - Order details (same format as printReceipt in receiptPrinter.js)
   * @param {Object} [options] - Print options
   * @param {boolean} [options.cutPaper=true] - Auto-cut after printing
   * @param {boolean} [options.openDrawer=false] - Open cash drawer after printing
   * @param {number}  [options.feedLines=3] - Lines to feed before cutting
   * @returns {Promise<boolean>} true if printed successfully
   */
  async printReceipt(orderData, options = {}) {
    if (!this.isConnected) return false;

    this._isPrinting = true;
    this._notify();

    const { cutPaper = true, openDrawer = false, feedLines = 3 } = options;

    try {
      // Import settings inline to avoid circular deps
      let settingsStore;
      let formatCurrency;
      let tableStore;
      try {
        const mod = await import('./settingsStore.js');
        settingsStore = mod.settingsStore;
        const fmtMod = await import('./formatCurrency.js');
        formatCurrency = fmtMod.formatCurrency;
        const tblMod = await import('./tableStore.js');
        tableStore = tblMod.tableStore;
      } catch {
        // Fallback defaults if settings store unavailable
        settingsStore = {
          getGeneral: () => ({ businessName: 'UJ Kitchen & Bar', phone: '', email: '' }),
          getReceipts: () => ({ showWifiPassword: false, wifiPassword: '', headerMessage: '', footerMessage: '' }),
          getTaxRate: () => 5,
          getCurrencySymbol: () => '₦',
          getBusinessName: () => 'UJ Kitchen & Bar',
          getReceiptHeader: () => '',
          getReceiptFooter: () => 'Thank you!',
        };
        formatCurrency = (n) => `₦${Number(n || 0).toFixed(2)}`;
      }

      const general = settingsStore.getGeneral();
      const receipt = settingsStore.getReceipts();
      const taxRate = settingsStore.getTaxRate();
      const currency = settingsStore.getCurrencySymbol();
      
      const businessName = receipt.businessName || general.businessName || settingsStore.getBusinessName() || 'UJ Kitchen & Bar';
      const tagline = receipt.tagline || '';
      const address = receipt.address || general.address || '';
      const phone = receipt.phone || general.phone || '';
      const email = receipt.email || general.email || '';
      const socialMedia = receipt.socialMedia || '';
      
      const footer = receipt.footerMessage || 'Thank you!';
      const showCustomerCopy = receipt.printCustomerCopy;

      const now = new Date();
      const dateStr = now.toLocaleDateString();
      const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
      const fmt = (n) => formatCurrency(n);
      const printFmt = (n) => {
        let s = formatCurrency(n);
        s = s.replace(/₦/g, '$');
        s = s.replace(/^NGN\s*/g, '$');
        s = s.replace(/£/g, 'GBP ');
        s = s.replace(/€/g, 'EUR ');
        return s;
      };
      const divider = '-'.repeat(42);
      const doubleDivider = '='.repeat(42);

      const centerText = (text) => {
        const textStr = String(text).trim();
        if (textStr.length >= 42) return textStr.slice(0, 42);
        const padLeft = Math.floor((42 - textStr.length) / 2);
        return ' '.repeat(padLeft) + textStr;
      };

      const smartWordWrap = (str, max) => {
        if (!str) return [];
        const words = String(str).split(' ');
        const lines = [];
        let cur = '';
        for (const w of words) {
          if ((cur + (cur ? ' ' : '') + w).length > max) {
            if (cur) lines.push(cur.trim());
            cur = w;
          } else {
            cur += (cur ? ' ' : '') + w;
          }
        }
        if (cur) lines.push(cur.trim());
        return lines;
      };

      const printTotalRow = async (label, value, isDoubleHeight = false) => {
        const valStr = printFmt(value);
        const spaces = 42 - label.length - valStr.length;
        const padStr = spaces > 0 ? ' '.repeat(spaces) : ' ';
        if (isDoubleHeight) await this._write(CMD.DOUBLE_HEIGHT);
        await this.writeText(`${label}${padStr}${valStr}`);
        if (isDoubleHeight) await this._write(CMD.NORMAL);
      };

      const printCopy = async (label) => {
        // Header (Center-aligned relative to 42 chars)
        await this._write(CMD.ALIGN_LEFT); // Use exact text padding for precise center
        
        // For double height, the line width is still 42 characters
        const doubleCenter = (text) => {
           const t = String(text).trim();
           if (t.length >= 42) return t.slice(0, 42);
           const pLeft = Math.floor((42 - t.length) / 2);
           return ' '.repeat(pLeft) + t;
        };
        
        await this._write(CMD.DOUBLE_HEIGHT);
        const boldOn = '\x1B\x45\x01';
        const boldOff = '\x1B\x45\x00';
        await this.writeText(boldOn + doubleCenter(businessName.toUpperCase()) + boldOff);
        await this._write(CMD.NORMAL);

        // Print wrapped dynamic fields
        if (tagline) {
          for (const line of smartWordWrap(tagline, 42)) {
            await this.writeText(centerText(line));
          }
        }
        if (address) {
          for (const line of smartWordWrap(address, 42)) {
            await this.writeText(centerText(line));
          }
        }
        if (phone) await this.writeText(centerText(phone));
        if (email) await this.writeText(centerText(email));
        if (socialMedia) await this.writeText(centerText(socialMedia));
        
        await this.writeText(doubleDivider);

        // Order info
        await this.writeText(`Order:  #${String(orderData.orderId || '').substring(0, 6).toUpperCase()}`);
        let resolvedTableStr = orderData.table || 'Walk-in';
        if (orderData.orderType !== 'WALK_IN' && tableStore) {
          const matchedTable = tableStore.getTableById(orderData.table) || tableStore.getTableByNumber(orderData.table);
          if (matchedTable) {
            resolvedTableStr = matchedTable.label || String(matchedTable.number).padStart(2, '0');
          }
        }
        const tableString = orderData.orderType === 'WALK_IN' ? 'Takeout' : resolvedTableStr;
        await this.writeText(`Table:  ${tableString}`);
        const oTypeUpper = String(orderData.orderType || '').toUpperCase();
        const oTypeLabel = oTypeUpper === 'WALK_IN' ? 'Walk-in' : (oTypeUpper === 'DELIVERY' ? 'Delivery' : (oTypeUpper === 'PICKUP' ? 'Pickup' : 'Dine-in'));
        await this.writeText(`Type:   ${oTypeLabel}`);
        await this.writeText(`Date:   ${dateStr}  ${timeStr}`);
        await this.writeText(divider);

        // Items header
        await this._write(CMD.BOLD_ON);
        await this.writeText('ITEM                 QTY             AMT');
        await this._write(CMD.BOLD_OFF);
        await this.writeText(divider);

        // Items
        for (const c of orderData.items) {
          const name = c.item ? (c.item.name || c.name || 'Unknown') : (c.name || 'Unknown');
          const price = c.item
            ? (c.item.sellingPrice || c.item.price || c.item.unit_price || 0)
            : (c.sellingPrice || c.price || c.unitPrice || c.unit_price || 0);
          const qty = c.qty || c.quantity || 1;
          const lineTotal = price * qty;
          
          const formattedAmt = printFmt(lineTotal);
          
          const nCol = name.length > 20 ? name.substring(0, 19) + '.' : name;
          const qCol = String(qty);
          const aCol = formattedAmt;
          
          const nColPad = nCol.padEnd(20, ' ');
          const qColPad = qCol.padEnd(3, ' ');
          const spacesNeeded = 42 - nColPad.length - qColPad.length - aCol.length;
          
          await this.writeText(`${nColPad} ${qColPad} ${' '.repeat(Math.max(1, spacesNeeded - 1))}${aCol}`);
          if (c.notes) {
            await this.writeText(`  Note: ${c.notes}`);
          }
        }
        await this.writeText(divider);

        // Totals
        const { chargeRows, inferredDiscount } = resolveReceiptExtraCharges(orderData);
        const effectiveDiscount = (Number(orderData.discountAmount) || 0) > 0
          ? Number(orderData.discountAmount)
          : inferredDiscount;

        await printTotalRow('Subtotal', orderData.subtotal);
        await printTotalRow(`VAT (${taxRate}%)`, orderData.tax);
        if (effectiveDiscount > 0) {
          const discLabel = (Number(orderData.discountAmount) || 0) > 0 ? 'Item Discounts' : 'Discount';
          const valStr = '-' + printFmt(effectiveDiscount);
          const spaces = 42 - discLabel.length - valStr.length;
          await this.writeText(`${discLabel}${spaces > 0 ? ' '.repeat(spaces) : ' '}${valStr}`);
        }
        for (const row of chargeRows) {
          await printTotalRow(row.label, row.amount);
        }
        await this.writeText(divider);
        await printTotalRow('Total:', orderData.total, false);
        if (receipt.showTipOnReceipt !== false && (orderData.calculatedTip || 0) > 0) {
          await printTotalRow('Tip:', orderData.calculatedTip || 0);
          await this.writeText(doubleDivider);
          await printTotalRow('Total Amount Paid:', orderData.amountPaid || (orderData.total + (orderData.calculatedTip || 0)));
        }

        // Payment
        await this.writeText('');
        await this.writeText(`Payment: ${orderData.paymentMethod}`);
        await this.writeText('');

        // Wi-Fi
        if (receipt.showWifiPassword && receipt.wifiPassword) {
          await this.writeText(`Wi-Fi: ${receipt.wifiPassword}`);
          await this.writeText('');
        }

        // Barcode
        if (receipt.printBarcode !== false) {
          let rawData = String(orderData.orderId).replace(/[^A-Z0-9\-.$/+% ]/gi, '').toUpperCase();
          if (rawData.length > 10) {
             rawData = rawData.slice(-10);
          }
          if (rawData) {
            const barcodeData = '*' + rawData + '*';
            await this._write(CMD.ALIGN_CENTER);
            const bytes = new TextEncoder().encode(barcodeData);
            const cmd = new Uint8Array([
              0x1D, 0x68, 60,       // height
              0x1D, 0x77, 2,        // width
              0x1D, 0x66, 0,        // HRI font A
              0x1D, 0x48, 2,        // HRI position below
              0x1D, 0x6B, 69, bytes.length, ...bytes // CODE39
            ]);
            await this._write(cmd);
            await this.writeText('');
            await this._write(CMD.ALIGN_LEFT);
          }
        }

        // Footer
        if (footer) {
          await this.writeText(centerText(footer));
          await this.writeText('');
        }
      };

      // Print primary receipt (Customer Receipt)
      await printCopy('RECEIPT');

      // Print secondary duplicate copy if enabled (e.g. for merchant/kitchen)
      if (showCustomerCopy) {
        await this._write(CMD.CUT_PARTIAL);
        await new Promise(r => setTimeout(r, 500)); // Wait for paper feed

        await this._write(CMD.ALIGN_CENTER);
        await this._write(CMD.BOLD_ON);
        await this.writeText('--- DUPLICATE COPY ---');
        await this._write(CMD.BOLD_OFF);
        await this.writeText('');

        await printCopy('DUPLICATE COPY');
      }

      // Feed enough lines to clear the cutter blade
      for (let i = 0; i < 5; i++) {
        await this._write(CMD.FEED_LINE);
      }

      if (cutPaper) {
        await this._write(CMD.CUT_FULL);
      }

      // Open cash drawer if requested
      if (openDrawer) {
        await this._write(CMD.DRAWER_OPEN);
      }

      return true;
    } catch (err) {
      console.error('[ESC/POS] Print error:', err);
      return false;
    } finally {
      this._isPrinting = false;
      this._notify();
    }
  }

  async printRawBytes(bytes) {
    if (!this.isConnected) return false;
    this._isPrinting = true;
    this._notify();
    try {
      await this._write(bytes);
      return true;
    } catch (err) {
      console.error('[ESC/POS] Failed to write raw bytes:', err);
      return false;
    } finally {
      this._isPrinting = false;
      this._notify();
    }
  }

  /**
   * Print a KDS (Kitchen Display System) ticket.
   * @param {Object} ticket - { orderId, table, orderType, items: [{name, qty, notes}] }
   */
  async printKDSTicket(ticket) {
    if (!this.isConnected) return false;

    this._isPrinting = true;
    this._notify();

    try {
      const now = new Date();
      const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

      await this._write(CMD.ALIGN_CENTER);
      await this._write(CMD.DOUBLE_BOTH);
      await this.writeText('[KITCHEN TICKET]');
      await this._write(CMD.NORMAL);
      await this._write(CMD.ALIGN_LEFT);
      await this.writeText('-'.repeat(48));

      await this._write(CMD.BOLD_ON);
      await this.writeText(`Order: #${String(ticket.orderId || '').substring(0, 6).toUpperCase()}`);
      await this._write(CMD.BOLD_OFF);
      await this.writeText(`Type: ${ticket.orderType === 'WALK_IN' ? 'Walk-in' : 'Dine-in'}`);
      await this.writeText(`Table: ${ticket.table}`);
      await this.writeText(`Time: ${timeStr}`);
      await this.writeText('-'.repeat(48));

      for (const item of ticket.items) {
        await this._write(CMD.BOLD_ON);
        await this.writeText(`${item.qty}x ${item.name}`);
        await this._write(CMD.BOLD_OFF);
        if (item.notes) {
          await this.writeText(`   - ${item.notes}`);
        }
      }

      await this.writeText('-'.repeat(48));
      for (let i = 0; i < 3; i++) await this._write(CMD.FEED_LINE);
      await this._write(CMD.CUT_PARTIAL);

      return true;
    } catch (err) {
      console.error('[ESC/POS] KDS print error:', err);
      return false;
    } finally {
      this._isPrinting = false;
      this._notify();
    }
  }

  /**
   * Open the cash drawer (pulse trigger).
   */
  async openCashDrawer() {
    if (!this.isConnected) return false;
    try {
      await this._write(CMD.DRAWER_OPEN);
      return true;
    } catch (err) {
      console.error('[ESC/POS] Drawer open error:', err);
      return false;
    }
  }

  /**
   * Feed paper and cut (for testing or manual operations).
   */
  async feedAndCut(lines = 3) {
    if (!this.isConnected) return false;
    try {
      for (let i = 0; i < lines; i++) {
        await this._write(CMD.FEED_LINE);
      }
      await this._write(CMD.CUT_FULL);
      return true;
    } catch (err) {
      console.error('[ESC/POS] Feed & cut error:', err);
      return false;
    }
  }

  /**
   * Print a test page to verify printer connection.
   */
  async printTestPage() {
    if (!this.isConnected) return false;

    this._isPrinting = true;
    this._notify();

    try {
      await this._write(CMD.INIT);
      await this._write(CMD.ALIGN_CENTER);
      await this._write(CMD.DOUBLE_BOTH);
      await this.writeText('TEST PAGE');
      await this._write(CMD.NORMAL);
      await this.writeText('══════════════════════════════════');
      await this.writeText('');

      await this._write(CMD.ALIGN_LEFT);
      await this.writeText('ESC/POS Direct Connection Test');
      await this.writeText(`Date: ${new Date().toLocaleString()}`);
      await this.writeText('');
      await this._write(CMD.BOLD_ON);
      await this.writeText('Bold Text Test');
      await this._write(CMD.BOLD_OFF);
      await this.writeText('');
      await this._write(CMD.DOUBLE_WIDTH);
      await this.writeText('Double Width');
      await this._write(CMD.NORMAL);
      await this.writeText('');
      await this.writeText('────────────────────────────');
      await this.writeText('Line 1: Normal text');
      await this.writeText('Line 2: Truncated name     $9.99');
      await this.writeText('Line 3: Long item name that gets truncated $12.50');
      await this.writeText('────────────────────────────');
      await this.writeText('');
      await this._write(CMD.ALIGN_CENTER);
      await this.writeText('Printer is working!');
      await this.writeText('');
      await this.writeText('');
      await this._write(CMD.CUT_FULL);

      return true;
    } catch (err) {
      console.error('[ESC/POS] Test page error:', err);
      return false;
    } finally {
      this._isPrinting = false;
      this._notify();
    }
  }
}

/* ── Singleton Export (default global client) ────────────────────────────── */

/** Legacy single-printer singleton — still used when no workspace context is available. */
export const escpos = new ESCPOSClient();

/* ── Workspace-Aware Printer Pool ────────────────────────────────────────── */

/**
 * ESCPOSClientPool
 *
 * Manages a separate ESCPOSClient per workspace-routed printer.
 * USB printers are addressed via WebSerial.
 * Network printers are addressed via a small HTTP relay at /api/v1/print/raw
 * (the Go backend forwards raw ESC/POS bytes to the target IP:port over TCP).
 *
 * Usage:
 *   import { printerPool } from './escpos.js';
 *   const ok = await printerPool.printReceipt(orderData, workspaceId);
 */
class ESCPOSClientPool {
  constructor() {
    /** @type {Map<string, ESCPOSClient>} */
    this._clients = new Map();   // key = printer.id
    this._networkPending = new Map(); // debounce map for network jobs
  }

  /**
   * Get or create the ESCPOSClient for a given printer config.
   * @param {{ id, name, type, address, workspace_id }} printerCfg
   * @returns {ESCPOSClient}
   */
  _getClient(printerCfg) {
    if (!this._clients.has(printerCfg.id)) {
      this._clients.set(printerCfg.id, new ESCPOSClient());
    }
    return this._clients.get(printerCfg.id);
  }

  /**
   * Attempt to connect (USB only; network printers don't need a persistent connection).
   * @param {{ id, name, type, address, workspace_id }} printerCfg
   * @returns {Promise<boolean>}
   */
  async connect(printerCfg) {
    if (printerCfg.type === 'Network') return true; // network printers use HTTP relay
    const client = this._getClient(printerCfg);
    if (client.isConnected) return true;
    return client.autoConnect() || client.connect();
  }

  /**
   * Print a receipt routed to the correct workspace printer.
   *
   * @param {Object} orderData     — The full receipt payload
   * @param {string} workspaceId   — e.g. 'RESTAURANT' | 'BAR_GRILL'
   * @param {Object} [options]     — { cutPaper, openDrawer, feedLines }
   * @returns {Promise<{ ok: boolean, error?: string }>}
   */
  async printReceipt(orderData, workspaceId, options = {}) {
    let settingsStore;
    try {
      const mod = await import('./settingsStore.js');
      settingsStore = mod.settingsStore;
    } catch {
      return { ok: false, error: 'Could not load settingsStore' };
    }

    const printerCfg = settingsStore.getPrinterForWorkspace(workspaceId);

    // ── No printer configured ───────────────────────────────────────────────
    if (!printerCfg) {
      const wsLabel = workspaceId === 'BAR_GRILL' ? 'Bar & Grill' : (workspaceId || 'this workspace');
      const msg = `No printer configured for ${wsLabel}. Please add one in Settings → Hardware.`;
      console.warn('[PrinterPool]', msg);
      return { ok: false, error: msg };
    }

    // ── Network / Bluetooth Printer (backend relay via printer_id) ────────────
    // WIFI and BLUETOOTH both route through the Go backend using the printer's DB id.
    // Only 'USB' (legacy WebSerial) runs client-side.
    if (printerCfg.transport === 'WIFI' || printerCfg.transport === 'BLUETOOTH' ||
        printerCfg.type === 'Network') {
      return this._printNetwork(orderData, printerCfg, options);
    }

    // ── USB / WebSerial Printer ─────────────────────────────────────────────
    if (!isWebSerialSupported()) {
      return { ok: false, error: 'WebSerial API is not supported in this browser. Use Chrome or Edge.' };
    }

    const client = this._getClient(printerCfg);

    // Auto-reconnect if not connected
    if (!client.isConnected) {
      const reconnected = await client.autoConnect().catch(() => false);
      if (!reconnected) {
        const wsLabel = workspaceId === 'BAR_GRILL' ? 'Bar & Grill' : (workspaceId || 'this workspace');
        const msg = `Printer offline for ${wsLabel} ("${printerCfg.name}"). Please reconnect the USB cable and try again.`;
        console.warn('[PrinterPool]', msg);
        return { ok: false, error: msg };
      }
    }

    try {
      const ok = await client.printReceipt(orderData, {
        cutPaper:  options.cutPaper  ?? true,
        openDrawer: options.openDrawer ?? false,
        feedLines:  options.feedLines  ?? 3,
      });
      return ok ? { ok: true } : { ok: false, error: 'ESC/POS job returned false' };
    } catch (err) {
      const wsLabel = workspaceId === 'BAR_GRILL' ? 'Bar & Grill' : (workspaceId || 'this workspace');
      const msg = `Printer error for ${wsLabel}: ${err.message}`;
      console.error('[PrinterPool]', msg, err);
      return { ok: false, error: msg };
    }
  }

  async printRawBytes(bytes, workspaceId) {
    let settingsStore;
    try {
      const mod = await import('./settingsStore.js');
      settingsStore = mod.settingsStore;
    } catch { return { ok: false, error: 'Could not load settingsStore' }; }

    const printerCfg = settingsStore.getPrinterForWorkspace(workspaceId);
    let client;
    if (printerCfg && printerCfg.transport === 'USB') {
      client = this._getClient(printerCfg);
    } else if (settingsStore.getHardware().posPrinter === 'usb') {
      client = escpos; // Fall back to singleton
    } else {
      return { ok: false, error: 'Not a USB printer' };
    }

    if (!isWebSerialSupported()) {
      return { ok: false, error: 'WebSerial not supported' };
    }

    if (!client.isConnected) {
      const reconnected = await client.autoConnect().catch(() => false);
      if (!reconnected) return { ok: false, error: 'Printer offline' };
    }

    try {
      await client._write(bytes);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Send a print job to a network or Bluetooth printer via the Go HTTP relay endpoint.
   * The backend (POST /api/v1/print/raw) accepts { printer_id, data_base64 } and
   * looks up the printer config from the DB, then opens a raw TCP/COM connection.
   *
   * @param {Object} orderData
   * @param {{ id, name, transport, address, port, workspace_id }} printerCfg
   * @param {Object} options
   * @returns {Promise<{ ok: boolean, error?: string }>}
   */
  async _printNetwork(orderData, printerCfg, options = {}) {
    // Build a minimal ESC/POS byte stream via a temporary in-memory client
    const tempClient = new ESCPOSClient();
    // Override isConnected to always return true for this temporary client
    Object.defineProperty(tempClient, 'isConnected', { get: () => true });
    tempClient._connected = true;

    // Monkey-patch _write to collect bytes instead of sending to a serial port
    const buffers = [];
    tempClient._write = async (data) => { buffers.push(data); };

    try {
      await tempClient.printReceipt(orderData, {
        cutPaper:   options.cutPaper   ?? true,
        openDrawer: false,
        feedLines:  options.feedLines  ?? 3,
      });
    } catch (buildErr) {
      return { ok: false, error: `Failed to build print buffer: ${buildErr.message}` };
    }

    // Merge all Uint8Arrays into one
    const totalLen = buffers.reduce((s, b) => s + b.length, 0);
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const buf of buffers) { merged.set(buf, offset); offset += buf.length; }

    if (totalLen === 0) {
      return { ok: false, error: 'Print buffer generated 0 bytes' };
    }

    // Base64-encode for JSON transport
    let binary = '';
    for (let i = 0; i < merged.length; i++) {
      binary += String.fromCharCode(merged[i]);
    }
    const base64 = btoa(binary);

    try {
      const { getToken } = await import('./auth.js');
      const res = await fetch('/api/v1/print/raw', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(getToken() ? { 'Authorization': `Bearer ${getToken()}` } : {}),
        },
        // Send printer_id — the backend resolves address/port/transport from DB
        body: JSON.stringify({ printer_id: printerCfg.id, data_base64: base64 }),
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const wsLabel = printerCfg.workspace_id === 'BAR_GRILL' ? 'Bar & Grill' : (printerCfg.workspace_id || 'this workspace');
        const msg = body.error || `Printer offline for ${wsLabel} ("${printerCfg.name}") — HTTP ${res.status}`;
        console.warn('[PrinterPool]', msg);
        return { ok: false, error: msg };
      }

      return { ok: true };
    } catch (netErr) {
      const wsLabel = printerCfg.workspace_id === 'BAR_GRILL' ? 'Bar & Grill' : (printerCfg.workspace_id || 'this workspace');
      const msg = `Network print failed for ${wsLabel}: ${netErr.message}`;
      console.error('[PrinterPool]', msg);
      return { ok: false, error: msg };
    }
  }

  /**
   * Disconnect all managed clients (call on logout or app teardown).
   */
  async disconnectAll() {
    for (const [, client] of this._clients) {
      try { await client.disconnect(); } catch (_) {}
    }
    this._clients.clear();
  }
}

export const printerPool = new ESCPOSClientPool();

/* ── Re-export constants for advanced usage ──────────────────────────────── */

export { CMD, ESC, GS };
