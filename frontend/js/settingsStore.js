/**
 * settingsStore.js — System Settings Store
 * Manages store details, tax config, receipt templates, and hardware settings.
 * Persists to localStorage for offline-first support.
 */

import { getSettings, updateSettings } from './api.js';
import { ws } from './ws.js';
import { isAuthenticated, getToken } from './auth.js';

const STORAGE_KEY = 'rms_settings';

const DEFAULT_SETTINGS = {
  // ── General / Store Details ──
  general: {
    businessName: 'Midnight Service',
    businessLogo: '',
    address: '123 Main St, New York, NY 10001',
    phone: '+1 555-0100',
    email: 'info@midnightservice.com',
    currencySymbol: '$',
    bankName: 'First City Monument Bank',
    accountNumber: '1029384756',
    accountName: 'Midnight Lounge & Dining Ltd',
    showBankDetailsOnCFD: true,
  },

  // ── Tax Configuration ──
  taxes: {
    globalTaxRate: 5.0,       // percent
    taxInclusive: false,       // false = tax exclusive (added on top)
  },

  // ── Receipt Templates ──
  receipts: {
    headerMessage: '*** Midnight Service ***',
    footerMessage: 'Thank you for dining with us!',
    showWifiPassword: true,
    wifiPassword: 'midnight2024',
    printCustomerCopy: true,
  },

  // ── Hardware & Printers ──
  hardware: {
    posPrinter: 'epson_tm_t88',
    kdsPrinter: 'star_tsp143',
    cashDrawerEnabled: true,
    autoOpenDrawer: true,
    printKotAutomatically: true,
    useXprinterExe: false,
    xprinterPrinterName: 'XP-80T',
  },

  // ── CFD / Customer Facing Display ──
  cfd: {
    // Media Carousel
    carouselImages: [
      { id: 'img_1', url: 'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=1200&auto=format&fit=crop&q=80', alt: 'Fine Dining Ambiance', order: 1 },
      { id: 'img_2', url: 'https://images.unsplash.com/photo-1414235077428-338989a2e8c0?w=1200&auto=format&fit=crop&q=80', alt: 'Chef Specials', order: 2 },
      { id: 'img_3', url: 'https://images.unsplash.com/photo-1551024506-0bccd828d307?w=1200&auto=format&fit=crop&q=80', alt: 'Signature Cocktails', order: 3 },
    ],
    transitionSpeed: 5000,         // ms between slides
    transitionEffect: 'fade',      // 'fade' | 'slide' | 'zoom'

    // Display Options
    welcomeMessage: 'Welcome to Midnight Service',
    showBusinessLogo: true,
    idleScreenEnabled: true,
    idleTimeout: 30,               // seconds of inactivity before idle screen

    // Payment QR Mode & Custom Upload
    qrEnabled: true,
    qrDisplayMode: 'url',          // 'url' | 'image'
    qrPaymentUrl: 'https://pay.midnightservice.com/',
    cfdQrImage: null,              // string (Base64 or image URL) | null
    qrDisplayTrigger: 'checkout',  // 'checkout' | 'idle' | 'always'
    qrSize: 'medium',             // 'small' | 'medium' | 'large'

    // Multi-Bank Accounts Configuration
    bankAccounts: [
      { id: 'bank_1', bankName: 'First City Monument Bank', accountName: 'Midnight Lounge & Dining Ltd', accountNumber: '1029384756' },
      { id: 'bank_2', bankName: 'Zenith Bank PLC', accountName: 'Midnight Lounge & Dining Ltd', accountNumber: '2019283746' },
    ],
    showBankDetailsOnCFD: true,
  },
};

export { CURRENCY_OPTIONS } from './constants.js';

/* ── Printer Options ────────────────────────────────────────────────────── */

export const PRINTER_OPTIONS = [
  { value: 'epson_tm_t88', label: 'Epson TM-T88VI' },
  { value: 'star_tsp143', label: 'Star TSP143III' },
  { value: 'star_mc_print3', label: 'Star MC-Print3' },
  { value: 'custom_usb', label: 'Custom USB Printer' },
  { value: 'none', label: 'None / Disable' },
];

/* ── Store ───────────────────────────────────────────────────────────────── */

class SettingsStore {
  constructor() {
    this.listeners = new Set();
    this.state = this._load();
    ws.on('SETTINGS_UPDATED', (payload) => {
      this.state = { ...this.state, ...payload };
      this._notifyLocally();
    });
  }

  _load() {
    if (typeof localStorage === 'undefined') {
      return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    }
    try {
      const data = localStorage.getItem(STORAGE_KEY);
      if (data && data !== 'undefined') {
        const parsed = JSON.parse(data);
        if (parsed && typeof parsed === 'object') {
          // Merge with defaults to handle new fields added in updates
          return {
            general: { ...DEFAULT_SETTINGS.general, ...(parsed.general || {}) },
            taxes: { ...DEFAULT_SETTINGS.taxes, ...(parsed.taxes || {}) },
            receipts: { ...DEFAULT_SETTINGS.receipts, ...(parsed.receipts || {}) },
            hardware: { ...DEFAULT_SETTINGS.hardware, ...(parsed.hardware || {}) },
            cfd: { ...DEFAULT_SETTINGS.cfd, ...(parsed.cfd || {}),
              carouselImages: Array.isArray(parsed.cfd?.carouselImages) ? parsed.cfd.carouselImages : DEFAULT_SETTINGS.cfd.carouselImages,
              bankAccounts: Array.isArray(parsed.cfd?.bankAccounts) && parsed.cfd.bankAccounts.length > 0 ? parsed.cfd.bankAccounts : DEFAULT_SETTINGS.cfd.bankAccounts,
            },
          };
        }
      }
    } catch (e) {
      console.warn('[SettingsStore] Corrupted settings state detected, resetting:', e);
      try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    }
    // Write defaults to localStorage directly (not via saveToStorage — this.state not set yet)
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(DEFAULT_SETTINGS)); } catch (_) {}
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  }

  saveToStorage() {
    // Guard: this.state may not be assigned yet during construction
    const state = this.state;
    if (!state || typeof state !== 'object') return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      // Attempt to sync to backend only if authenticated
      if (isAuthenticated() && getToken()) {
        // Send both flat keys (for new tablets to read) AND full nested state
        const flatPayload = {
          business_name:   state.general?.businessName,
          currency_symbol: state.general?.currencySymbol,
          currency_code:   state.general?.currencyCode || 'NGN',
          tax_rate:        String(state.taxes?.globalTaxRate ?? 5),
          phone:           state.general?.phone,
          email:           state.general?.email,
          address:         state.general?.address,
          general:         state.general,
          taxes:           state.taxes,
          receipts:        state.receipts,
          hardware:        state.hardware,
          cfd:             state.cfd,
        };
        updateSettings(flatPayload).catch(() => {});
      }
    } catch (e) {
      console.warn('Failed to save settings:', e);
    }
  }

  async syncFromBackend() {
    if (!isAuthenticated() || !getToken()) {
      return;
    }
    try {
      const data = await getSettings();
      if (data && typeof data === 'object') {
        // The backend returns a flat key-value map like:
        // { currency_symbol: '₦', business_name: 'UJ Kitchen & Bar', tax_rate: '5', ... }
        // We need to map these into the nested frontend settings structure.
        const merged = JSON.parse(JSON.stringify(this.state)); // deep clone

        if (data.business_name)   merged.general.businessName   = data.business_name;
        if (data.currency_symbol) merged.general.currencySymbol = data.currency_symbol;
        if (data.currency_code)   merged.general.currencyCode   = data.currency_code;
        if (data.tax_rate != null) merged.taxes.globalTaxRate   = parseFloat(data.tax_rate) || merged.taxes.globalTaxRate;
        if (data.phone)            merged.general.phone          = data.phone;
        if (data.email)            merged.general.email          = data.email;
        if (data.address)          merged.general.address        = data.address;
        // Also handle nested blobs if full settings were previously saved
        if (data.general)   merged.general   = { ...merged.general, ...data.general };
        if (data.taxes)     merged.taxes     = { ...merged.taxes, ...data.taxes };
        if (data.receipts)  merged.receipts  = { ...merged.receipts, ...data.receipts };
        if (data.hardware)  merged.hardware  = { ...merged.hardware, ...data.hardware };
        if (data.cfd)       merged.cfd       = { ...merged.cfd, ...data.cfd };

        this.state = merged;
        this._notifyLocally();
      }
    } catch (e) {
      // Graceful fallback to localStorage
      console.warn("[SettingsStore] Sync failed:", e);
    }
  }

  _notifyLocally() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state)); } catch(e) {}
    this.listeners.forEach(cb => {
      try { cb(this.state); } catch (err) { console.error(err); }
    });
  }

  _notify() {
    this.saveToStorage();
    this.listeners.forEach(cb => {
      try { cb(this.state); } catch (err) { console.error(err); }
    });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState() {
    return this.state;
  }

  getCurrencySymbol() {
    return this.state.general.currencySymbol || '$';
  }

  /* ── Getters / Helpers ─────────────────────────────────────────────────── */

  getGeneral() { return { ...this.state.general }; }
  getTaxes() { return { ...this.state.taxes }; }
  getReceipts() { return { ...this.state.receipts }; }
  getHardware() { return { ...this.state.hardware }; }
  getCFD() {
    const cfd = { ...this.state.cfd };
    cfd.carouselImages = [...(cfd.carouselImages || [])];
    cfd.bankAccounts = (cfd.bankAccounts || []).map(b => ({ ...b }));
    return cfd;
  }

  /* ── Section Updaters ──────────────────────────────────────────────────── */

  updateGeneral(updates) {
    this.state.general = { ...this.state.general, ...updates };
    this._notify();
  }

  updateTaxes(updates) {
    this.state.taxes = { ...this.state.taxes, ...updates };
    this._notify();
  }

  updateReceipts(updates) {
    this.state.receipts = { ...this.state.receipts, ...updates };
    this._notify();
  }

  updateHardware(updates) {
    this.state.hardware = { ...this.state.hardware, ...updates };
    this._notify();
  }

  updateCFD(updates) {
    this.state.cfd = { ...this.state.cfd, ...updates };
    this._notify();
  }

  /* ── CFD Carousel Helpers ──────────────────────────────────────────────── */

  addCarouselImage(url, alt = '') {
    if (!url) return;
    const images = this.state.cfd.carouselImages || [];
    const maxOrder = images.reduce((max, img) => Math.max(max, img.order || 0), 0);
    images.push({
      id: `img_${Date.now().toString(36)}`,
      url,
      alt: alt || `Slide ${images.length + 1}`,
      order: maxOrder + 1,
    });
    this.state.cfd.carouselImages = images;
    this._notify();
  }

  removeCarouselImage(id) {
    this.state.cfd.carouselImages = (this.state.cfd.carouselImages || []).filter(img => img.id !== id);
    this._notify();
  }

  updateCarouselImage(id, updates) {
    const images = this.state.cfd.carouselImages || [];
    const idx = images.findIndex(img => img.id === id);
    if (idx !== -1) {
      images[idx] = { ...images[idx], ...updates };
      this._notify();
    }
  }

  reorderCarouselImages(orderedIds) {
    const images = this.state.cfd.carouselImages || [];
    const map = new Map(images.map(img => [img.id, img]));
    this.state.cfd.carouselImages = orderedIds
      .map((id, i) => { const img = map.get(id); return img ? { ...img, order: i + 1 } : null; })
      .filter(Boolean);
    this._notify();
  }

  /* ── Convenience Getters for Other Modules ─────────────────────────────── */

  getTaxRate() {
    return this.state.taxes.globalTaxRate || 0;
  }

  isTaxInclusive() {
    return !!this.state.taxes.taxInclusive;
  }

  getCurrencySymbol() {
    return this.state.general.currencySymbol || '$';
  }

  getBusinessName() {
    return this.state.general.businessName || 'Restaurant';
  }

  getReceiptHeader() {
    return this.state.receipts.headerMessage || '';
  }

  getReceiptFooter() {
    return this.state.receipts.footerMessage || '';
  }

  isCashDrawerEnabled() {
    return !!this.state.hardware.cashDrawerEnabled;
  }

  getCFDCarouselImages() {
    return [...(this.state.cfd.carouselImages || [])].sort((a, b) => (a.order || 0) - (b.order || 0));
  }

  getCFDWelcomeMessage() {
    return this.state.cfd.welcomeMessage || 'Welcome';
  }

  getCFDTransitionSpeed() {
    return this.state.cfd.transitionSpeed || 5000;
  }

  isCFDQREnabled() {
    return !!this.state.cfd.qrEnabled;
  }

  getBankDetails() {
    const accounts = this.getBankAccounts();
    const primary = accounts[0] || {};
    return {
      bankName: primary.bankName || this.state.general.bankName || '',
      accountNumber: primary.accountNumber || this.state.general.accountNumber || '',
      accountName: primary.accountName || this.state.general.accountName || '',
      showBankDetailsOnCFD: this.state.cfd.showBankDetailsOnCFD !== false,
      bankAccounts: accounts,
    };
  }

  getBankAccounts() {
    const cfd = this.state.cfd || {};
    if (Array.isArray(cfd.bankAccounts) && cfd.bankAccounts.length > 0) {
      return cfd.bankAccounts.map(b => ({ ...b }));
    }
    // Fallback if general bank details exist
    if (this.state.general.bankName || this.state.general.accountNumber) {
      return [{
        id: 'bank_primary',
        bankName: this.state.general.bankName || '',
        accountName: this.state.general.accountName || '',
        accountNumber: this.state.general.accountNumber || '',
      }];
    }
    return [...DEFAULT_SETTINGS.cfd.bankAccounts];
  }

  setBankAccounts(accounts) {
    if (!Array.isArray(accounts)) return;
    this.state.cfd.bankAccounts = accounts.map((a, i) => ({
      id: a.id || `bank_${Date.now()}_${i}`,
      bankName: (a.bankName || '').trim(),
      accountName: (a.accountName || '').trim(),
      accountNumber: (a.accountNumber || '').trim(),
    }));
    // Sync first bank to general state for backwards compatibility
    if (this.state.cfd.bankAccounts.length > 0) {
      const first = this.state.cfd.bankAccounts[0];
      this.state.general.bankName = first.bankName;
      this.state.general.accountNumber = first.accountNumber;
      this.state.general.accountName = first.accountName;
    }
    this._notify();
  }

  addBankAccount(account = {}) {
    const accounts = this.getBankAccounts();
    accounts.push({
      id: `bank_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      bankName: account.bankName || '',
      accountName: account.accountName || '',
      accountNumber: account.accountNumber || '',
    });
    this.setBankAccounts(accounts);
  }

  removeBankAccount(id) {
    const accounts = this.getBankAccounts();
    if (accounts.length <= 1) return; // Cannot delete the final remaining account
    const filtered = accounts.filter(a => a.id !== id);
    this.setBankAccounts(filtered);
  }

  updateBankAccount(id, patch) {
    const accounts = this.getBankAccounts();
    const idx = accounts.findIndex(a => a.id === id);
    if (idx !== -1) {
      accounts[idx] = { ...accounts[idx], ...patch };
      this.setBankAccounts(accounts);
    }
  }

  getCFDQRMode() {
    return this.state.cfd.qrDisplayMode || 'url';
  }

  getCFDQRImage() {
    return this.state.cfd.cfdQrImage || null;
  }

  updateCFDQRImage(dataUrl) {
    this.state.cfd.cfdQrImage = dataUrl;
    this.state.cfd.qrDisplayMode = 'image';
    this._notify();
  }

  /* ── Reset to Defaults ─────────────────────────────────────────────────── */

  resetToDefaults() {
    this.state = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    this._notify();
  }
}

export const settingsStore = new SettingsStore();
