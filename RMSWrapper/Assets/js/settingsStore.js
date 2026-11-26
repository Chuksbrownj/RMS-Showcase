/**
 * settingsStore.js — System Settings Store
 * Manages store details, tax config, receipt templates, and hardware settings.
 * Persists to localStorage for offline-first support.
 *
 * Settings are organized into three categories:
 * 1. Global Settings: Apply to the entire business (currency, tax, business profile)
 * 2. Workspace Settings: Per-workspace configuration (printed, menu, tables)
 * 3. Kitchen Settings: Kitchen-specific configuration (KDS, printers)
 */

import { getSettings, updateSettings } from './api.js';
import { ws } from './ws.js';
import { isAuthenticated, getToken, getWorkspaceId, Workspaces } from './auth.js';
import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';

const STORAGE_KEY = 'rms_settings';

const DEFAULT_SETTINGS = {
  // ── Global Settings (apply to entire business) ──
  global: {
    businessName: 'UJ Kitchen & Bar',
    businessLogo: '/img/uj-logo.png',
    address: '123 Main St, New York, NY 10001',
    phone: '+1 555-0100',
    email: 'info@ujkitchen.com',
    currencySymbol: '₦',
    currencyCode: 'NGN',
    localAccessUrl: 'http://192.168.137.153:8080',
    remoteAccessUrl: '',
    // Global tax configuration (can be overridden per workspace)
    defaultTaxRate: 5.0,
    defaultTaxInclusive: false,
    // Bank details for printed orders/pre-bills
    bankDetails: {
      bankName: 'First Bank PLC',
      accountName: 'UJ Kitchen & Bar Ltd',
      accountNumber: '0123456789'
    },
    cloud_sync_enabled: false,
    inactivityLockMinutes: 0,
    operating_hours_open: '10:00',
    operating_hours_close: '23:00',
    operating_days: 'Daily',
    store_temporarily_closed: 'false',
  },

  // ── Workspace Settings (per-workspace configuration) ──
  settingsByWorkspace: {
    // Restaurant workspace settings
    RESTAURANT: {
      businessName: 'UJ Kitchen & Bar (Restaurant)',
      phone: '+1 555-0100',
      email: 'info@ujkitchen.com',
      businessLogo: '',
      taxRate: 5.0,
      taxInclusive: false,
      printer: 'epson_tm_t88',
      kdsPrinter: 'star_tsp143',
      menuConfig: {},
      operationalPreferences: {},
      tablesVisible: true,
      kdsConfig: {},
      bankDetails: {
        bankName: 'First Bank PLC',
        accountName: 'UJ Kitchen & Bar Ltd',
        accountNumber: '0123456789'
      },
      cfd: {
        bankAccounts: [
          { id: 'bank_restaurant_1', bankName: 'First Bank PLC', accountName: 'UJ Kitchen & Bar Ltd', accountNumber: '0123456789' }
        ]
      }
    },
    // Bar & Grill workspace settings
    BAR_GRILL: {
      businessName: 'UJ Kitchen & Bar (Bar)',
      phone: '+1 555-0100',
      email: 'info@ujkitchen.com',
      businessLogo: '',
      taxRate: 5.0,
      taxInclusive: false,
      printer: 'epson_tm_t88',
      kdsPrinter: 'star_tsp143',
      menuConfig: {},
      operationalPreferences: {},
      tablesVisible: true,
      kdsConfig: {},
      bankDetails: {
        bankName: 'Zenith Bank PLC',
        accountName: 'UJ Bar & Grill Ltd',
        accountNumber: '2019283746'
      },
      cfd: {
        bankAccounts: [
          { id: 'bank_bar_1', bankName: 'Zenith Bank PLC', accountName: 'UJ Bar & Grill Ltd', accountNumber: '2019283746' }
        ]
      },
      // Extra charges / delivery fee presets
      extraChargesConfig: {
        presets: [
          { id: 'preset_delivery_bar', name: 'Delivery Fee',  type: 'fixed', amount: 1500, icon: '🛵', autoApplyOnDelivery: true },
          { id: 'preset_pack_bar',     name: 'Takeaway Pack', type: 'fixed', amount: 300,  icon: '📦', autoApplyOnDelivery: false },
        ],
        defaultDeliveryPresetId: 'preset_delivery_bar',
      },
    },
    // WhatsApp AI Hub workspace settings (Dedicated Online Fulfillment Channel — Bank Transfer Only)
    WHATSAPP: {
      businessName: 'UJ WhatsApp Orders & Delivery',
      phone: '+1 555-0100',
      email: 'info@ujkitchen.com',
      businessLogo: '',
      taxRate: 5.0,
      taxInclusive: false,
      bankDetails: {
        bankName: '',
        accountName: '',
        accountNumber: ''
      },
      cfd: {
        bankAccounts: []
      }
    },
  },

  // ── Kitchen Settings (shared across workspaces) ──
  kitchen: {
    kdsEnabled: true,
    kitchenPrinter: 'star_tsp143',
    productionConfig: {},
    autoOpenDrawer: true,
    printKotAutomatically: true,
  },

  // ── Tax Configuration (global) ──
  taxes: {
    globalTaxRate: 5.0,       // percent
    taxInclusive: false,       // false = tax exclusive (added on top)
  },

  // ── Receipt Templates ──
  receipts: {
    businessName: 'UJ Kitchen & Bar',
    tagline: 'Your home of healthy meals',
    address: '123 Main St, New York, NY 10001',
    phone: '+1 555-0100',
    email: 'info@ujkitchen.com',
    socialMedia: '@UJKitchenBar',
    footerMessage: 'Thank you for dining with us!',
    showWifiPassword: true,
    wifiPassword: 'ujkitchen2024',
    printDuplicate: false,
    printBarcode: true,
    printServer: true,
    showTipOnReceipt: true,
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
    discoveredPrinters: [],
    selectedDiscoveredPrinter: '',
    // Session-only state (not persisted to localStorage): tracks exclusive printer failures
    isExclusivePrinterOffline: false,
    exclusivePrinterOfflineFallbackId: null,
    /**
     * Workspace-routed printer registry.
     * Each entry:
     *   { id, name, type: 'USB'|'Network', address: string, workspace_id: string }
     *
     * - USB printers:     address is empty string (WebSerial auto-connect by vendorId)
     * - Network printers: address is an IP:port string, e.g. "192.168.1.100:9100"
     *
     * When a receipt needs to print, getPrinterForWorkspace(workspaceId) is called
     * and the first matching entry is used for the job.
     */
    printers: [
      { id: 'prt_restaurant', name: 'Restaurant Printer', type: 'USB',     address: '',                   workspace_id: 'RESTAURANT' },
      { id: 'prt_bar',        name: 'Bar & Grill Printer', type: 'Network', address: '192.168.1.100:9100', workspace_id: 'BAR_GRILL' },
    ],
  },

  // ── CFD / Customer Facing Display (global) ──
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
    companyName: 'UJ Kitchen & Bar',
    welcomeMessage: 'Welcome to UJ Kitchen & Bar',
    showBusinessLogo: true,
    idleScreenEnabled: true,
    idleTimeout: 30,               // seconds of inactivity before idle screen

    // Payment QR Mode & Custom Upload
    qrEnabled: true,
    qrDisplayMode: 'url',          // 'url' | 'image'
    qrPaymentUrl: 'https://pay.ujkitchen.com/',
    cfdQrImage: null,              // string (Base64 or image URL) | null
    qrDisplayTrigger: 'checkout',  // 'checkout' | 'idle' | 'always'
    qrSize: 'medium',             // 'small' | 'medium' | 'large'

    // Multi-Bank Accounts Configuration
    bankAccounts: [
      { id: 'bank_1', bankName: 'First City Monument Bank', accountName: 'UJ Kitchen & Bar Ltd', accountNumber: '1029384756' },
      { id: 'bank_2', bankName: 'Zenith Bank PLC', accountName: 'UJ Kitchen & Bar Ltd', accountNumber: '2019283746' },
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
    this._isBatching = false;
    this._pendingSaveCount = 0;
    this._ignoreEchoUntil = 0;
    this._localMutationSeq = 0;
    ws.on('SETTINGS_UPDATED', (payload) => {
      // Ignore sub-store updates (POS cart drafts, tables, roster, AI menu toggle) that don't affect general settings/taxes/printers
      if (payload && typeof payload === 'object') {
        const keys = Object.keys(payload);
        if (keys.length > 0 && keys.every(k =>
          k === 'rms_pos_data' ||
          k === 'rms_tables_data' ||
          k === 'rms_roster_data' ||
          k === 'ai_menu_availability_updated' ||
          k === 'workspace_id'
        )) {
          return;
        }
      }
      // Do not overwrite freshly edited/dropped local state with our own echo
      if (this._pendingSaveCount > 0 || Date.now() < this._ignoreEchoUntil) {
        return;
      }
      this.syncFromBackend().catch(err => console.warn(err));
    });

    // ── Workspace-change listener ───────────────────────────────────────────
    // When Super Admin switches workspace, re-fetch settings from backend so
    // workspace-specific settings (tax rate, printer, receipt config) are
    // loaded for the active workspace context.
    window.addEventListener('rms:workspace-changed', () => {
      console.info('[SettingsStore] workspace changed — re-syncing settings from backend');
      this.syncFromBackend().catch(err =>
        console.warn('[SettingsStore] workspace sync failed:', err)
      );
    });
  }

  _load() {
    if (typeof localStorage === 'undefined') {
      return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    }
    try {
      const data = safeGetStorage(STORAGE_KEY);
      if (data && data !== 'undefined') {
        const parsed = JSON.parse(data);
        if (parsed && typeof parsed === 'object') {
          // Merge with defaults to handle new fields added in updates
          // Support legacy flat structure and new structured structure
          const workspaceSettings = parsed.settingsByWorkspace || parsed.workspaces || {};
          const loaded = {
            global: { ...DEFAULT_SETTINGS.global, ...(parsed.global || parsed.general || {}) },
            settingsByWorkspace: {
              ...DEFAULT_SETTINGS.settingsByWorkspace,
              RESTAURANT: { ...DEFAULT_SETTINGS.settingsByWorkspace.RESTAURANT, ...(workspaceSettings.RESTAURANT || parsed.workspace_restaurant || {}) },
              BAR_GRILL: { ...DEFAULT_SETTINGS.settingsByWorkspace.BAR_GRILL, ...(workspaceSettings.BAR_GRILL || parsed.workspace_bar_grill || {}) },
              WHATSAPP: { ...DEFAULT_SETTINGS.settingsByWorkspace.WHATSAPP, ...(workspaceSettings.WHATSAPP || parsed.workspace_whatsapp || {}) },
            },
            kitchen: { ...DEFAULT_SETTINGS.kitchen, ...(parsed.kitchen || parsed.hardware || {}) },
            taxes: { ...DEFAULT_SETTINGS.taxes, ...(parsed.taxes || {}) },
            receipts: { ...DEFAULT_SETTINGS.receipts, ...(parsed.receipts || {}) },
            hardware: { ...DEFAULT_SETTINGS.hardware, ...(parsed.hardware || {}) },
            cfd: { ...DEFAULT_SETTINGS.cfd, ...(parsed.cfd || {}),
              // Backfill `type` on entries saved before videos existed, so a
              // clip uploaded by a newer build still renders as a <video> on a
              // client reading an older settings blob.
              carouselImages: (Array.isArray(parsed.cfd?.carouselImages)
                ? parsed.cfd.carouselImages
                : DEFAULT_SETTINGS.cfd.carouselImages
              ).map(img => (img && typeof img === 'object' && !img.type ? { ...img, type: this.inferMediaType(img.url) } : img)),
              bankAccounts: Array.isArray(parsed.cfd?.bankAccounts) && parsed.cfd.bankAccounts.length > 0 ? parsed.cfd.bankAccounts : DEFAULT_SETTINGS.cfd.bankAccounts,
            },
          };
          if (typeof loaded.global?.businessName === 'string' && loaded.global.businessName.includes('Midnight')) {
            loaded.global.businessName = 'UJ Kitchen & Bar';
          }
          if (typeof loaded.receipts?.businessName === 'string' && loaded.receipts.businessName.includes('Midnight')) {
            loaded.receipts.businessName = 'UJ Kitchen & Bar';
          }
          if (typeof loaded.settingsByWorkspace?.RESTAURANT?.businessName === 'string' && loaded.settingsByWorkspace.RESTAURANT.businessName.includes('Midnight')) {
            loaded.settingsByWorkspace.RESTAURANT.businessName = 'UJ Kitchen & Bar (Restaurant)';
          }
          if (typeof loaded.settingsByWorkspace?.BAR_GRILL?.businessName === 'string' && loaded.settingsByWorkspace.BAR_GRILL.businessName.includes('Midnight')) {
            loaded.settingsByWorkspace.BAR_GRILL.businessName = 'UJ Kitchen & Bar (Bar)';
          }
          if (typeof loaded.cfd?.companyName === 'string' && loaded.cfd.companyName.includes('Midnight')) {
            loaded.cfd.companyName = 'UJ Kitchen & Bar';
          }
          if (typeof loaded.cfd?.welcomeMessage === 'string' && loaded.cfd.welcomeMessage.includes('Midnight')) {
            loaded.cfd.welcomeMessage = 'Welcome to UJ Kitchen & Bar';
          }
          if (typeof loaded.global?.email === 'string' && (loaded.global.email.includes('midnight') || loaded.global.email === 'info@example.com')) {
            loaded.global.email = 'info@ujkitchen.com';
          }
          if (typeof loaded.receipts?.email === 'string' && (loaded.receipts.email.includes('midnight') || loaded.receipts.email === 'info@example.com')) {
            loaded.receipts.email = 'info@ujkitchen.com';
          }
          return loaded;
        }
      }
    } catch (e) {
      console.warn('[SettingsStore] Corrupted settings state detected, resetting:', e);
      try { safeRemoveStorage(STORAGE_KEY); } catch (_) {}
    }
    // Write defaults to localStorage directly (not via saveToStorage — this.state not set yet)
    try { safeSetStorage(STORAGE_KEY, JSON.stringify(DEFAULT_SETTINGS)); } catch (_) {}
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  }

  saveToStorage() {
    // Guard: this.state may not be assigned yet during construction
    const state = this.state;
    if (!state || typeof state !== 'object') return;
    try {
      safeSetStorage(STORAGE_KEY, JSON.stringify(state));
      // Attempt to sync to backend only if authenticated
      if (isAuthenticated() && getToken()) {
        // Debounce backend sync to prevent rapid-fire updates
        if (this._syncTimeout) clearTimeout(this._syncTimeout);
        this._syncTimeout = setTimeout(() => {
          this.syncToBackendNow().catch(() => {});
        }, 1500);
      }
    } catch (e) {
      console.warn('Failed to save settings:', e);
    }
  }

  async syncToBackendNow() {
    const state = this.state;
    if (!state || typeof state !== 'object') return;
    if (this._syncTimeout) {
      clearTimeout(this._syncTimeout);
      this._syncTimeout = null;
    }
    this._pendingSaveCount++;
    try {
      safeSetStorage(STORAGE_KEY, JSON.stringify(state));

      const payload = {
        business_name:            state.global?.businessName,
        currency_symbol:          state.global?.currencySymbol,
        currency_code:            state.global?.currencyCode || 'NGN',
        tax_rate:                 String(state.taxes?.globalTaxRate ?? state.global?.defaultTaxRate ?? 5),
        phone:                    state.global?.phone,
        email:                    state.global?.email,
        address:                  state.global?.address,
        local_access_url:         state.global?.localAccessUrl,
        operating_hours_open:     state.global?.operating_hours_open,
        operating_hours_close:    state.global?.operating_hours_close,
        operating_days:           state.global?.operating_days,
        store_temporarily_closed: state.global?.store_temporarily_closed,
        inactivity_lock_minutes:  this.getInactivityLockMinutes(),
        global:                   state.global,
        settingsByWorkspace:      state.settingsByWorkspace,
        kitchen:                  state.kitchen,
        taxes:                    state.taxes,
        receipts:                 state.receipts,
        hardware:                 state.hardware,
        cfd:                      state.cfd,
      };

      for (const ws of ['RESTAURANT', 'BAR_GRILL', 'WHATSAPP']) {
        const wsObj = state.settingsByWorkspace?.[ws] || {};
        if (wsObj.bankDetails) {
          payload[`${ws}.bankDetails`] = wsObj.bankDetails;
          payload[`${ws}.bank_name`] = wsObj.bankDetails.bankName || '';
          payload[`${ws}.account_number`] = wsObj.bankDetails.accountNumber || '';
          payload[`${ws}.account_name`] = wsObj.bankDetails.accountName || '';
        }
        if (wsObj.cfd) {
          payload[`${ws}.cfd`] = wsObj.cfd;
        }
        if (wsObj.businessName !== undefined) {
          payload[`${ws}.business_name`] = wsObj.businessName;
          payload[`${ws}.businessName`] = wsObj.businessName;
        }
        if (wsObj.phone !== undefined) payload[`${ws}.phone`] = wsObj.phone;
        if (wsObj.email !== undefined) payload[`${ws}.email`] = wsObj.email;
        if (wsObj.address !== undefined) payload[`${ws}.address`] = wsObj.address;
        if (wsObj.businessLogo !== undefined) {
          payload[`${ws}.business_logo`] = wsObj.businessLogo;
          payload[`${ws}.businessLogo`] = wsObj.businessLogo;
        }
        if (wsObj.extraChargesConfig) payload[`${ws}.extraChargesConfig`] = wsObj.extraChargesConfig;
      }

      if (isAuthenticated() && getToken()) {
        const res = await updateSettings(payload);
        this._ignoreEchoUntil = Date.now() + 2500;
        return res;
      }
    } catch (e) {
      console.warn('[SettingsStore] syncToBackendNow failed:', e);
      throw e;
    } finally {
      this._pendingSaveCount = Math.max(0, this._pendingSaveCount - 1);
    }
  }

  syncFromBackend() {
    // Share one in-flight request: bursts of callers (tab switches, WS
    // SETTINGS_UPDATED, login hydration) must not stack identical GETs.
    if (this._syncInFlight) return this._syncInFlight;
    this._syncInFlight = this._syncFromBackendImpl().finally(() => {
      this._syncInFlight = null;
    });
    return this._syncInFlight;
  }

  async _syncFromBackendImpl() {
    const startSeq = this._localMutationSeq;
    const isCfd = window.location.hash.includes('cfd');
    if (!isAuthenticated() || !getToken()) {
      if (!isCfd) return;
    }
    try {
      let data;
      let cfdWs = '';
      if (isCfd) {
        const urlParams = new URLSearchParams(window.location.search);
        cfdWs = (urlParams.get('workspace') || urlParams.get('ws') || (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || 'RESTAURANT').toUpperCase();
        const res = await fetch(`/api/v1/public/settings?workspace=${encodeURIComponent(cfdWs)}`);
        if (res.ok) data = await res.json();
      } else {
        data = await getSettings();
      }
      
      if (data && typeof data === 'object') {
        // The backend returns settings data.
        // We map the data into the nested frontend settings structure.
        const merged = JSON.parse(JSON.stringify(this.state)); // deep clone

        // Apply nested global blob first so flat/scoped authoritative keys overlay cleanly on top
        if (data.global && typeof data.global === 'object') {
          merged.global = { ...merged.global, ...data.global };
        }

        // Map authoritative flat keys to global settings (handle empty strings explicitly too)
        if (typeof data.business_name === 'string' && data.business_name !== '') {
          merged.global.businessName = data.business_name.includes('Midnight') ? 'UJ Kitchen & Bar' : data.business_name;
        }
        if (data.currency_symbol !== undefined && data.currency_symbol !== '') merged.global.currencySymbol = data.currency_symbol;
        if (data.currency_code !== undefined && data.currency_code !== '')     merged.global.currencyCode   = data.currency_code;
        if (data.tax_rate != null) {
          // Parse explicitly — a configured "0" (VAT disabled) is valid and
          // must not be discarded by a falsy || fallback.
          const syncedRate = parseFloat(data.tax_rate);
          if (!Number.isNaN(syncedRate)) {
            merged.global.defaultTaxRate = syncedRate;
            merged.taxes.globalTaxRate  = syncedRate;
          }
        }
        if (data.phone !== undefined)            merged.global.phone          = data.phone;
        if (data.email !== undefined)            merged.global.email          = data.email;
        if (data.address !== undefined)          merged.global.address        = data.address;
        if (data.local_access_url !== undefined) merged.global.localAccessUrl = data.local_access_url;
        if (data.inactivity_lock_minutes !== undefined) {
          const parsedLock = parseInt(data.inactivity_lock_minutes, 10);
          merged.global.inactivityLockMinutes = !Number.isNaN(parsedLock) && parsedLock > 0 ? parsedLock : 0;
        } else if (merged.global.inactivityLockMinutes !== undefined) {
          const parsedLock = parseInt(merged.global.inactivityLockMinutes, 10);
          merged.global.inactivityLockMinutes = !Number.isNaN(parsedLock) && parsedLock > 0 ? parsedLock : 0;
        }
        // Runtime-owned flags arrive as flat keys. Apply them AFTER the nested
        // blob so a stale global.cloud_sync_enabled cannot mask the live engine.
        if (typeof data.cloud_sync_enabled === 'boolean') {
          merged.global.cloud_sync_enabled = data.cloud_sync_enabled;
        }
        if (typeof data.remoteAccessUrl === 'string') {
          // Accept an empty value too: a URL from a previous cloudflared
          // process is dead, and must not remain on screen.
          merged.global.remoteAccessUrl = data.remoteAccessUrl;
        }
        if (data.settingsByWorkspace || data.workspaces) {
          const wsData = data.settingsByWorkspace || data.workspaces;
          if (wsData.RESTAURANT) {
            merged.settingsByWorkspace.RESTAURANT = { ...merged.settingsByWorkspace.RESTAURANT, ...wsData.RESTAURANT };
          }
          if (wsData.BAR_GRILL) {
            merged.settingsByWorkspace.BAR_GRILL = { ...merged.settingsByWorkspace.BAR_GRILL, ...wsData.BAR_GRILL };
          }
          if (wsData.WHATSAPP) {
            merged.settingsByWorkspace.WHATSAPP = { ...merged.settingsByWorkspace.WHATSAPP, ...wsData.WHATSAPP };
          }
        }
        for (const ws of ['RESTAURANT', 'BAR_GRILL', 'WHATSAPP']) {
          if (!merged.settingsByWorkspace[ws]) merged.settingsByWorkspace[ws] = {};
          const flatWsName = data[`${ws}.business_name`] !== undefined ? data[`${ws}.business_name`] : data[`${ws}.businessName`];
          if (flatWsName !== undefined && flatWsName !== '') merged.settingsByWorkspace[ws].businessName = flatWsName;
          if (data[`${ws}.phone`] !== undefined) merged.settingsByWorkspace[ws].phone = data[`${ws}.phone`];
          if (data[`${ws}.email`] !== undefined) merged.settingsByWorkspace[ws].email = data[`${ws}.email`];
          if (data[`${ws}.address`] !== undefined) merged.settingsByWorkspace[ws].address = data[`${ws}.address`];
          const flatWsLogo = data[`${ws}.business_logo`] !== undefined ? data[`${ws}.business_logo`] : data[`${ws}.businessLogo`];
          if (flatWsLogo !== undefined) {
            if (flatWsLogo !== '' || !merged.settingsByWorkspace[ws].businessLogo || data[`${ws}.businessLogo`] === '') {
              merged.settingsByWorkspace[ws].businessLogo = flatWsLogo;
            }
          }
          if (data[`${ws}.bankDetails`]) merged.settingsByWorkspace[ws].bankDetails = data[`${ws}.bankDetails`];
          if (data[`${ws}.cfd`]) merged.settingsByWorkspace[ws].cfd = { ...(merged.settingsByWorkspace[ws].cfd || {}), ...data[`${ws}.cfd`] };
          if (data[`${ws}.extraChargesConfig`]) merged.settingsByWorkspace[ws].extraChargesConfig = data[`${ws}.extraChargesConfig`];
          if (data[`${ws}.bank_name`] !== undefined || data[`${ws}.account_number`] !== undefined || data[`${ws}.account_name`] !== undefined) {
            merged.settingsByWorkspace[ws].bankDetails = {
              bankName: data[`${ws}.bank_name`] !== undefined ? data[`${ws}.bank_name`] : (merged.settingsByWorkspace[ws].bankDetails?.bankName || ''),
              accountNumber: data[`${ws}.account_number`] !== undefined ? data[`${ws}.account_number`] : (merged.settingsByWorkspace[ws].bankDetails?.accountNumber || ''),
              accountName: data[`${ws}.account_name`] !== undefined ? data[`${ws}.account_name`] : (merged.settingsByWorkspace[ws].bankDetails?.accountName || ''),
            };
          }

          // Cross-sync bankDetails and cfd.bankAccounts for this workspace (bidirectional)
          const wsBank = merged.settingsByWorkspace[ws].bankDetails;
          const wsCfd = merged.settingsByWorkspace[ws].cfd;
          const validCfdAccounts = (wsCfd && Array.isArray(wsCfd.bankAccounts))
            ? wsCfd.bankAccounts.filter(acc => acc && (acc.bankName || acc.accountNumber))
            : [];
          const hasWsBank = !!(wsBank && (wsBank.bankName || wsBank.accountNumber));
          if (hasWsBank) {
            if (!merged.settingsByWorkspace[ws].cfd) merged.settingsByWorkspace[ws].cfd = {};
            const curAccs = Array.isArray(merged.settingsByWorkspace[ws].cfd.bankAccounts)
              ? [...merged.settingsByWorkspace[ws].cfd.bankAccounts]
              : [];
            if (curAccs.length > 0) {
              curAccs[0] = {
                ...curAccs[0],
                bankName: wsBank.bankName || '',
                accountNumber: wsBank.accountNumber || '',
                accountName: wsBank.accountName || '',
              };
              merged.settingsByWorkspace[ws].cfd.bankAccounts = curAccs;
            } else {
              merged.settingsByWorkspace[ws].cfd.bankAccounts = [{
                id: `bank_${ws.toLowerCase()}_1`,
                bankName: wsBank.bankName || '',
                accountNumber: wsBank.accountNumber || '',
                accountName: wsBank.accountName || '',
              }];
            }
          } else if (validCfdAccounts.length > 0) {
            const firstAcc = validCfdAccounts[0];
            merged.settingsByWorkspace[ws].bankDetails = {
              bankName: firstAcc.bankName || '',
              accountNumber: firstAcc.accountNumber || '',
              accountName: firstAcc.accountName || '',
            };
          }
        }
        if (data.kitchen) merged.kitchen = { ...merged.kitchen, ...data.kitchen };
        if (data.taxes)    merged.taxes    = { ...merged.taxes, ...data.taxes };
        if (data.receipts) merged.receipts = { ...merged.receipts, ...data.receipts };
        if (data.hardware) merged.hardware = { ...merged.hardware, ...data.hardware };
        if (data.cfd)      merged.cfd      = { ...merged.cfd, ...data.cfd };

        if (isCfd && cfdWs) {
          const upperCfdWs = cfdWs.toUpperCase();
          if (!merged.settingsByWorkspace[upperCfdWs]) merged.settingsByWorkspace[upperCfdWs] = {};
          if (data.business_name) merged.settingsByWorkspace[upperCfdWs].businessName = data.business_name;
          if (data.phone) merged.settingsByWorkspace[upperCfdWs].phone = data.phone;
          if (data.email) merged.settingsByWorkspace[upperCfdWs].email = data.email;
          if (data.cfd) {
            merged.settingsByWorkspace[upperCfdWs].cfd = { ...(merged.settingsByWorkspace[upperCfdWs].cfd || {}), ...data.cfd };
          }
          if (data.bankDetails) {
            merged.settingsByWorkspace[upperCfdWs].bankDetails = { ...(merged.settingsByWorkspace[upperCfdWs].bankDetails || {}), ...data.bankDetails };
          }
          if (data.bank_name || data.account_number) {
            merged.settingsByWorkspace[upperCfdWs].bankDetails = {
              bankName: data.bank_name || merged.settingsByWorkspace[upperCfdWs].bankDetails?.bankName || '',
              accountNumber: data.account_number || merged.settingsByWorkspace[upperCfdWs].bankDetails?.accountNumber || '',
              accountName: data.account_name || merged.settingsByWorkspace[upperCfdWs].bankDetails?.accountName || '',
            };
          }

          const cfdBank = merged.settingsByWorkspace[upperCfdWs].bankDetails;
          const cfdCfdObj = merged.settingsByWorkspace[upperCfdWs].cfd;
          if (cfdCfdObj && Array.isArray(cfdCfdObj.bankAccounts) && cfdCfdObj.bankAccounts.length > 0) {
            if (cfdBank && (cfdBank.accountNumber || cfdBank.bankName)) {
              cfdCfdObj.bankAccounts[0] = {
                ...cfdCfdObj.bankAccounts[0],
                bankName: cfdBank.bankName || cfdCfdObj.bankAccounts[0].bankName || '',
                accountNumber: cfdBank.accountNumber || cfdCfdObj.bankAccounts[0].accountNumber || '',
                accountName: cfdBank.accountName || cfdCfdObj.bankAccounts[0].accountName || '',
              };
            }
          } else if (cfdBank && (cfdBank.bankName || cfdBank.accountNumber)) {
            if (!merged.settingsByWorkspace[upperCfdWs].cfd) merged.settingsByWorkspace[upperCfdWs].cfd = {};
            merged.settingsByWorkspace[upperCfdWs].cfd.bankAccounts = [{
              id: `bank_${upperCfdWs.toLowerCase()}_1`,
              bankName: cfdBank.bankName || '',
              accountNumber: cfdBank.accountNumber || '',
              accountName: cfdBank.accountName || '',
            }];
          }

          if (merged.settingsByWorkspace[upperCfdWs]?.cfd) {
            merged.cfd = { ...merged.cfd, ...merged.settingsByWorkspace[upperCfdWs].cfd };
          }
        }

      // Never let an older in-flight GET overwrite newer local edits/drops/saves
      if (this._isBatching || this._pendingSaveCount > 0 || this._localMutationSeq !== startSeq) {
        return;
      }

      this.state = merged;
      this._notifyLocally();

      // Fetch the live Cloudflare Quick Tunnel URL in the background so settings sync never blocks login/navigation
      const bgStartSeq = this._localMutationSeq;
      const token = getToken();
      if (token) {
        fetch('/api/v1/tunnel/quick', {
          headers: { 'Authorization': `Bearer ${token}` }
        })
          .then(tunnelRes => (tunnelRes.ok ? tunnelRes.json() : null))
          .then(tunnelData => {
            if (!tunnelData || typeof tunnelData.url !== 'string') return;
            if (this._isBatching || this._pendingSaveCount > 0 || this._localMutationSeq !== bgStartSeq) return;
            if (this.state?.global && this.state.global.remoteAccessUrl !== tunnelData.url) {
              this.state.global.remoteAccessUrl = tunnelData.url;
              this._notifyLocally();
            }
          })
          .catch(tunnelErr => {
            console.warn("[SettingsStore] Failed to fetch Quick Tunnel URL:", tunnelErr);
          });
      }
    }
  } catch (e) {
    // Graceful fallback to localStorage
    console.warn("[SettingsStore] Sync failed:", e);
  }
  }

  _notifyLocally() {
    this._localMutationSeq++;
    try { safeSetStorage(STORAGE_KEY, JSON.stringify(this.state)); } catch(e) {}
    this.listeners.forEach(cb => {
      try { cb(this.state); } catch (err) { console.error(err); }
    });
  }

  _notify() {
    if (this._isBatching) return;
    this._localMutationSeq++;
    this.saveToStorage();
    this.listeners.forEach(cb => {
      try { cb(this.state); } catch (err) { console.error(err); }
    });
  }

  batchUpdate(fn) {
    this._isBatching = true;
    try {
      fn();
    } finally {
      this._isBatching = false;
      this._notify();
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState() {
    return this.state;
  }

  /* ── Getters / Helpers ─────────────────────────────────────────────────── */

  getCurrentWorkspace() {
    return getWorkspaceId() || '';
  }

  getGlobal() { return { ...this.state.global }; }

  getInactivityLockMinutes() {
    const raw = parseInt(this.state.global?.inactivityLockMinutes ?? 0, 10);
    return !Number.isNaN(raw) && raw > 0 ? raw : 0;
  }

  /**
   * Workspace-scoped getter for store details.
   * Resolves businessName, phone, email, address, businessLogo, and bankDetails from workspace settings,
   * with fallback to global settings (or RESTAURANT bank details for WHATSAPP when unset).
   */
  getGeneral(workspaceId = null) {
    const ws = String(workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase();
    const wsSettings = this.state.settingsByWorkspace[ws] || {};
    const wsBank = wsSettings.bankDetails || {};
    const hasWsBank = !!(wsBank.bankName || wsBank.accountNumber);
    const bank = hasWsBank
      ? wsBank
      : (ws === 'WHATSAPP' ? this.getBankDetails('RESTAURANT') : (this.state.global.bankDetails || {}));
    return {
      ...this.state.global,
      businessName: wsSettings.businessName || this.state.global.businessName || 'UJ Kitchen & Bar',
      phone: wsSettings.phone || this.state.global.phone || '',
      email: wsSettings.email || this.state.global.email || '',
      address: wsSettings.address || this.state.global.address || '',
      inactivityLockMinutes: this.getInactivityLockMinutes(),
      businessLogo: wsSettings.businessLogo !== undefined ? wsSettings.businessLogo : (this.state.global.businessLogo || ''),
      bankDetails: bank,
      bankName: bank.bankName || this.state.global.bankName || '',
      accountName: bank.accountName || this.state.global.accountName || '',
      accountNumber: bank.accountNumber || this.state.global.accountNumber || '',
    };
  }

  getWorkspaceSettings(workspaceId = null) {
    const ws = (workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase();
    if (!this.state.settingsByWorkspace || !this.state.settingsByWorkspace[ws]) {
      // Fall back to RESTAURANT settings if workspace not found
      return { ...(this.state.settingsByWorkspace?.RESTAURANT || {}) };
    }
    return { ...this.state.settingsByWorkspace[ws] };
  }

  getKitchen() { return { ...this.state.kitchen }; }

  getTaxes() { return { ...this.state.taxes }; }
  getReceipts() { return { ...this.state.receipts }; }
  getHardware() { return { ...this.state.hardware }; }

  /**
   * Sets the exclusive printer offline flag for this session.
   * @param {boolean} offline - true = printer is offline, false = reset
   * @param {string|null} fallbackId - the printer ID being used as fallback
   */
  setExclusivePrinterOffline(offline, fallbackId = null) {
    const nextOffline = !!offline;
    const nextFallback = offline ? (fallbackId || null) : null;
    if (!!this.state.hardware.isExclusivePrinterOffline === nextOffline &&
        (this.state.hardware.exclusivePrinterOfflineFallbackId || null) === nextFallback) {
      return; // unchanged — nothing to notify or persist
    }
    this.state.hardware.isExclusivePrinterOffline = nextOffline;
    this.state.hardware.exclusivePrinterOfflineFallbackId = nextFallback;
    this._notifyLocally(); // session flag: local only, never PUT to the backend
  }

  /**
   * Returns the current exclusive printer offline status for this session.
   * @returns {{ offline: boolean, fallbackId: string|null }}
   */
  getExclusivePrinterOffline() {
    return {
      offline: !!this.state.hardware.isExclusivePrinterOffline,
      fallbackId: this.state.hardware.exclusivePrinterOfflineFallbackId || null
    };
  }

  setGrillPrinterOffline(offline, fallbackId = null) {
    const nextOffline = !!offline;
    const nextFallback = offline ? (fallbackId || null) : null;
    if (!!this.state.hardware.isGrillPrinterOffline === nextOffline &&
        (this.state.hardware.grillPrinterOfflineFallbackId || null) === nextFallback) {
      return; // unchanged — nothing to notify or persist
    }
    this.state.hardware.isGrillPrinterOffline = nextOffline;
    this.state.hardware.grillPrinterOfflineFallbackId = nextFallback;
    this._notifyLocally(); // session flag: local only, never PUT to the backend
  }

  getGrillPrinterOffline() {
    return {
      offline: !!this.state.hardware.isGrillPrinterOffline,
      fallbackId: this.state.hardware.grillPrinterOfflineFallbackId || null
    };
  }

  getCFD(workspaceId = null) {
    // Per-workspace CFD overrides win so a BAR_GRILL display can carry its own
    // welcome message, QR code and bank accounts (needed when two users run
    // displays for different workspaces at the same time).
    const wsSettings = this.getWorkspaceSettings(workspaceId);
    const wsCFD = wsSettings.cfd && typeof wsSettings.cfd === 'object' ? wsSettings.cfd : null;
    const base = wsCFD ? { ...this.state.cfd, ...wsCFD } : { ...this.state.cfd };
    base.carouselImages = [...(base.carouselImages || [])];
    base.bankAccounts = (base.bankAccounts || []).map(b => ({ ...b }));
    return base;
  }
  /**
   * Returns the extra charges configuration (presets & default delivery ID) for a workspace.
   * Falls back to an empty config with no presets if nothing is set.
   * @param {string|null} workspaceId
   * @returns {{ presets: Array, defaultDeliveryPresetId: string|null }}
   */
  _normalizeChargeWorkspace(workspaceId = null) {
    const rawWs = String(workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase().trim();
    const collapsed = rawWs.replace(/[\s_&\-]+/g, '');
    if (!collapsed || collapsed === 'ALL' || collapsed === 'GLOBAL') return 'RESTAURANT';
    if (collapsed === 'BARGRILL' || collapsed === 'BARANDGRILL' || collapsed === 'BAR' || collapsed === 'GRILL') {
      return 'BAR_GRILL';
    }
    return rawWs;
  }

  getExtraChargesConfig(workspaceId = null) {
    const ws = this._normalizeChargeWorkspace(workspaceId);
    const wsSettings = this.getWorkspaceSettings(ws);
    const cfg = wsSettings?.extraChargesConfig;
    if (cfg && Array.isArray(cfg.presets)) return { presets: [...cfg.presets], defaultDeliveryPresetId: cfg.defaultDeliveryPresetId || null };
    // Global fallback — check root state (in case admin saved it there)
    const globalCfg = this.state.extraChargesConfig;
    if (globalCfg && Array.isArray(globalCfg.presets)) return { presets: [...globalCfg.presets], defaultDeliveryPresetId: globalCfg.defaultDeliveryPresetId || null };
    return { presets: [], defaultDeliveryPresetId: null };
  }

  /**
   * Returns all quick-add extra charge & delivery fee presets available when billing,
   * prioritizing the active/order workspace and including user-configured presets
   * added in Delivery Fees & Extra Charges across workspaces so newly added presets
   * are immediately selectable in every POS / Table / Payment / WhatsApp modal.
   * @param {string|null} workspaceId
   * @returns {Array}
   */
  getQuickAddChargePresets(workspaceId = null) {
    const primaryWs = this._normalizeChargeWorkspace(workspaceId);
    const SEED_BAR_DEFAULT_IDS = new Set(['preset_delivery_bar', 'preset_pack_bar']);
    const collected = [];
    const seen = new Set();

    const addPresets = (list, excludeUntouchedBarSeed = false) => {
      if (!Array.isArray(list)) return;
      for (const p of list) {
        if (!p || !String(p.name || '').trim()) continue;
        if (excludeUntouchedBarSeed && SEED_BAR_DEFAULT_IDS.has(p.id)) {
          // Only skip untouched factory defaults when pulling from a different workspace
          const amt = Number(p.amount) || 0;
          if ((p.id === 'preset_delivery_bar' && p.name === 'Delivery Fee' && amt === 1500) ||
              (p.id === 'preset_pack_bar' && p.name === 'Takeaway Pack' && amt === 300)) {
            continue;
          }
        }
        const key = `${String(p.name).trim().toLowerCase()}::${String(p.type || 'fixed').toLowerCase()}::${Number(p.amount) || 0}`;
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push({ ...p });
      }
    };

    // 1. Requested/current workspace presets first
    addPresets(this.getExtraChargesConfig(primaryWs).presets, false);

    // 2. Root global fallback if any
    addPresets(this.state?.extraChargesConfig?.presets, false);

    // 3. Presets configured in other workspaces (RESTAURANT, BAR_GRILL, WHATSAPP, etc.)
    const allByWs = this.state?.settingsByWorkspace || {};
    for (const [wsKey, wsCfg] of Object.entries(allByWs)) {
      const normalizedKey = this._normalizeChargeWorkspace(wsKey);
      if (normalizedKey === primaryWs) continue;
      addPresets(wsCfg?.extraChargesConfig?.presets, normalizedKey === 'BAR_GRILL');
    }

    return collected;
  }

  /**
   * Saves the extra charges presets for the current workspace.
   * @param {Array} presets
   * @param {string|null} defaultDeliveryPresetId
   * @param {string|null} workspaceId
   */
  setExtraChargesConfig(presets, defaultDeliveryPresetId = null, workspaceId = null) {
    const ws = this._normalizeChargeWorkspace(workspaceId);
    if (!this.state.settingsByWorkspace) this.state.settingsByWorkspace = {};
    if (!this.state.settingsByWorkspace[ws]) this.state.settingsByWorkspace[ws] = {};
    this.state.settingsByWorkspace[ws].extraChargesConfig = { presets: Array.isArray(presets) ? presets : [], defaultDeliveryPresetId: defaultDeliveryPresetId || null };
    this._notify();
  }

  // Workspace-aware getters
  getBankDetails(workspaceId = null) {
    const ws = String(workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase();
    const wsSettings = this.getWorkspaceSettings(ws);
    if (wsSettings && wsSettings.bankDetails && (wsSettings.bankDetails.bankName || wsSettings.bankDetails.accountNumber)) {
      return {
        bankName: wsSettings.bankDetails.bankName || '',
        accountNumber: wsSettings.bankDetails.accountNumber || '',
        accountName: wsSettings.bankDetails.accountName || '',
        showBankDetailsOnCFD: this.state.cfd?.showBankDetailsOnCFD !== false,
        bankAccounts: [wsSettings.bankDetails],
      };
    }
    const wsCfdAccs = (wsSettings?.cfd && Array.isArray(wsSettings.cfd.bankAccounts))
      ? wsSettings.cfd.bankAccounts.filter(b => b && (b.bankName || b.accountNumber))
      : [];
    if (wsCfdAccs.length > 0) {
      const first = wsCfdAccs[0];
      return {
        bankName: first.bankName || '',
        accountNumber: first.accountNumber || '',
        accountName: first.accountName || '',
        showBankDetailsOnCFD: this.state.cfd?.showBankDetailsOnCFD !== false,
        bankAccounts: wsCfdAccs.map(b => ({ ...b })),
      };
    }
    if (ws === 'WHATSAPP') {
      return this.getBankDetails('RESTAURANT');
    }
    const accounts = this.getBankAccounts(ws);
    const primary = accounts[0] || {};
    return {
      bankName: primary.bankName || this.state.global.bankName || this.state.global.bankDetails?.bankName || '',
      accountNumber: primary.accountNumber || this.state.global.accountNumber || this.state.global.bankDetails?.accountNumber || '',
      accountName: primary.accountName || this.state.global.accountName || this.state.global.bankDetails?.accountName || '',
      showBankDetailsOnCFD: this.state.cfd?.showBankDetailsOnCFD !== false,
      bankAccounts: accounts,
    };
  }

  getBusinessName(workspaceId = null) {
    const ws = workspaceId || this.getCurrentWorkspace();
    if (ws && this.state.settingsByWorkspace[ws]?.businessName) {
      return this.state.settingsByWorkspace[ws].businessName;
    }
    return this.state.global?.businessName || this.getWorkspaceSettings(ws)?.businessName || 'UJ Kitchen & Bar';
  }

  getPhone(workspaceId = null) {
    const ws = workspaceId || this.getCurrentWorkspace();
    if (ws && this.state.settingsByWorkspace[ws]?.phone) {
      return this.state.settingsByWorkspace[ws].phone;
    }
    return this.state.global?.phone || '';
  }

  getEmail(workspaceId = null) {
    const ws = workspaceId || this.getCurrentWorkspace();
    if (ws && this.state.settingsByWorkspace[ws]?.email) {
      return this.state.settingsByWorkspace[ws].email;
    }
    return this.state.global?.email || '';
  }

  getBusinessLogo(workspaceId = null) {
    const ws = workspaceId || this.getCurrentWorkspace();
    if (ws && this.state.settingsByWorkspace[ws]?.businessLogo) {
      return this.state.settingsByWorkspace[ws].businessLogo;
    }
    return this.state.global?.businessLogo || '';
  }
  getReceiptHeader() { return this.state.receipts?.headerMessage || ''; }
  getReceiptFooter() { return this.state.receipts?.footerMessage || ''; }
  isCashDrawerEnabled() { return !!this.state.hardware?.cashDrawerEnabled; }
  getCurrencySymbol() { return this.state.global.currencySymbol || '₦'; }
  getTaxRate(workspaceId = null) {
    if (this.state.taxes && this.state.taxes.globalTaxRate != null) {
      const gRate = Number(this.state.taxes.globalTaxRate);
      if (!Number.isNaN(gRate)) return gRate;
    }
    const ws = this.getWorkspaceSettings(workspaceId);
    const wsRate = Number(ws.taxRate);
    if (!Number.isNaN(wsRate)) return wsRate;
    return Number(this.state.global.defaultTaxRate ?? 5.0);
  }
  isTaxInclusive(workspaceId = null) {
    const ws = this.getWorkspaceSettings(workspaceId);
    return ws.taxInclusive ?? this.state.global.defaultTaxInclusive ?? false;
  }
  isCloudSyncEnabled() { return !!this.state.global.cloud_sync_enabled; }

  /* ── Section Updaters ──────────────────────────────────────────────────── */

  updateGlobal(updates) {
    this.state.global = { ...this.state.global, ...updates };
    this._notify();
  }

  /**
   * Legacy alias for updateGlobal — the pre-refactor settings UI still calls
   * updateGeneral(...) for global store details (currency, logo, etc.).
   */
  updateGeneral(updates) {
    this.updateGlobal(updates);
  }

  updateWorkspaceSettings(workspaceId, updates) {
    if (!workspaceId || workspaceId === 'ALL' || workspaceId === 'GLOBAL') {
      for (const ws of ['RESTAURANT', 'BAR_GRILL']) {
        if (this.state.settingsByWorkspace[ws]) {
          this.state.settingsByWorkspace[ws] = { ...this.state.settingsByWorkspace[ws], ...updates };
        }
      }
      this._notify();
      if (!this._isBatching) {
        updateSettings({ settingsByWorkspace: this.state.settingsByWorkspace }).catch(() => {});
      }
      return;
    }
    if (!this.state.settingsByWorkspace[workspaceId]) {
      this.state.settingsByWorkspace[workspaceId] = {};
    }
    this.state.settingsByWorkspace[workspaceId] = { ...this.state.settingsByWorkspace[workspaceId], ...updates };
    this._notify();
    if (!this._isBatching) {
      updateSettings({ settingsByWorkspace: this.state.settingsByWorkspace }).catch(() => {});
    }
  }

  updateKitchen(updates) {
    this.state.kitchen = { ...this.state.kitchen, ...updates };
    this._notify();
    if (!this._isBatching) {
      updateSettings({ kitchen: this.state.kitchen }).catch(() => {});
    }
  }

  updateTaxes(updates) {
    this.state.taxes = { ...this.state.taxes, ...updates };
    // Bridge the legacy global VAT UI to the workspace-aware tax state
    // so receipt/POS tax lookups (getTaxRate) reflect what the user sets here.
    if (updates.globalTaxRate != null) this.state.global.defaultTaxRate = updates.globalTaxRate;
    if (updates.taxInclusive != null) this.state.global.defaultTaxInclusive = updates.taxInclusive;
    this._notify();
    if (!this._isBatching) {
      updateSettings({ taxes: this.state.taxes }).catch(() => {});
    }
  }

  updateReceipts(updates) {
    this.state.receipts = { ...this.state.receipts, ...updates };
    this._notify();
    if (!this._isBatching) {
      updateSettings({ receipts: this.state.receipts }).catch(() => {});
    }
  }

  updateHardware(updates) {
    this.state.hardware = { ...this.state.hardware, ...updates };
    this._notify();
    if (!this._isBatching) {
      updateSettings({ hardware: this.state.hardware }).catch(() => {});
    }
  }

  updateCFD(updates, workspaceId = null) {
    const ws = (workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase();
    if (!this.state.settingsByWorkspace[ws]) this.state.settingsByWorkspace[ws] = {};
    if (!this.state.settingsByWorkspace[ws].cfd) this.state.settingsByWorkspace[ws].cfd = {};
    this.state.settingsByWorkspace[ws].cfd = { ...this.state.settingsByWorkspace[ws].cfd, ...updates };
    this.state.cfd = { ...this.state.cfd, ...updates };
    this._notify();
    if (!this._isBatching) {
      updateSettings({ cfd: this.state.cfd, [`${ws}.cfd`]: this.state.settingsByWorkspace[ws].cfd }).catch(() => {});
    }
  }

  /* ── CFD Carousel (workspace-scoped) ──────────────────────────────────── */

  /**
   * The carousel this workspace owns, seeding it on first use.
   *
   * Carousel entries are per-workspace, not global: the Restaurant's and the
   * Bar & Grill's promos must not appear on each other's screen. Storage lives
   * at settingsByWorkspace[ws].cfd.carouselImages, which the backend already
   * treats as workspace-scoped.
   *
   * On first touch the workspace inherits the shared brand list — the seeded
   * photos and any link the owner configured for everyone — but never another
   * workspace's uploads. An entry pointing at /media/ is a file this machine
   * stored for one specific workspace; seeding it into a second workspace would
   * be exactly the leak this scoping exists to prevent.
   */
  getCarouselScope(workspaceId = null) {
    const ws = workspaceId || this.getCurrentWorkspace() || 'RESTAURANT';

    if (!this.state.settingsByWorkspace[ws]) this.state.settingsByWorkspace[ws] = {};
    const wsSettings = this.state.settingsByWorkspace[ws];
    if (!wsSettings.cfd) wsSettings.cfd = {};

    if (!Array.isArray(wsSettings.cfd.carouselImages)) {
      wsSettings.cfd.carouselImages = (this.state.cfd?.carouselImages || [])
        .map(img => ({ ...img, type: img.type || this.inferMediaType(img.url) }));
    }

    return { ws, list: wsSettings.cfd.carouselImages };
  }

  /**
   * Append entries to this workspace's carousel.
   *
   * An entry is `{ id, url, alt, order, type }`. `type` is "image" or "video"
   * and decides which element the display renders — without it the CFD would
   * try to load an .mp4 into an <img> and show a broken frame to customers.
   * It is inferred from the URL rather than trusted from the caller, so an
   * entry saved by an older version starts working without a migration.
   */
  addCarouselImages(workspaceId, list) {
    const { ws, list: images } = this.getCarouselScope(workspaceId);
    let maxOrder = images.reduce((max, img) => Math.max(max, img.order || 0), 0);

    const added = [];
    (list || []).forEach(item => {
      const url = item?.url;
      if (!url) return;
      const entry = {
        id: `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        url,
        alt: item.alt ?? item.originalName ?? item.fileName ?? '',
        order: ++maxOrder,
        type: item.type || this.inferMediaType(url),
        ...(item.fileName ? { fileName: item.fileName } : {}),
      };
      images.push(entry);
      added.push(entry);
    });

    if (this.state.cfd) {
      this.state.cfd.carouselImages = [...images];
    }

    this._notify();
    return { workspace: ws, added };
  }

  /** Add a single entry from a link or a picked-from-library file. */
  addCarouselEntry(workspaceId, url, alt = '', extra = {}) {
    const res = this.addCarouselImages(workspaceId, [{ url, alt, ...extra }]);
    return res.added[0] || null;
  }

  /** Guess image vs video from a URL. */
  inferMediaType(url) {
    if (typeof url !== 'string') return 'image';
    const withoutQuery = url.split(/[?#]/)[0].toLowerCase();
    if (/\.(mp4|webm|ogv|m4v|mov|avi|mkv)$/.test(withoutQuery)) return 'video';
    return 'image';
  }

  removeCarouselImage(workspaceId, id) {
    const { ws, list } = this.getCarouselScope(workspaceId);
    const updated = list.filter(img => img.id !== id);
    this.state.settingsByWorkspace[ws].cfd.carouselImages = updated;
    if (this.state.cfd) {
      this.state.cfd.carouselImages = [...updated];
    }
    this._notify();
  }

  updateCarouselImage(workspaceId, id, updates) {
    const { ws, list } = this.getCarouselScope(workspaceId);
    const idx = list.findIndex(img => img.id === id);
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...updates };
      if (this.state.cfd) {
        this.state.cfd.carouselImages = [...list];
      }
      this._notify();
    }
  }

  reorderCarouselImages(workspaceId, orderedIds) {
    const { ws, list } = this.getCarouselScope(workspaceId);
    const map = new Map(list.map(img => [img.id, img]));
    const reordered = orderedIds
      .map((id, i) => { const img = map.get(id); return img ? { ...img, order: i + 1 } : null; })
      .filter(Boolean);

    // Anything the caller did not mention keeps its relative position at the
    // end rather than silently disappearing from the carousel.
    const seen = new Set(orderedIds);
    const leftovers = list
      .filter(img => !seen.has(img.id))
      .map((img, i) => ({ ...img, order: reordered.length + i + 1 }));

    const merged = [...reordered, ...leftovers];
    this.state.settingsByWorkspace[ws].cfd.carouselImages = merged;
    if (this.state.cfd) {
      this.state.cfd.carouselImages = [...merged];
    }
    this._notify();
  }

  persistCFD(workspaceId = null) {
    const ws = (workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase();
    if (!this.state.settingsByWorkspace[ws]) this.state.settingsByWorkspace[ws] = {};
    if (!this.state.settingsByWorkspace[ws].cfd) this.state.settingsByWorkspace[ws].cfd = {};

    this.state.cfd = {
      ...(this.state.cfd || {}),
      ...(this.state.settingsByWorkspace[ws].cfd || {}),
      carouselImages: [...(this.state.settingsByWorkspace[ws].cfd.carouselImages || [])],
    };

    updateSettings({
      settingsByWorkspace: this.state.settingsByWorkspace,
      cfd: this.state.cfd,
    }).catch(() => {});
  }

  /* ── Convenience Getters for Other Modules ─────────────────────────────── */

  getCFDCarouselImages(workspaceId = null) {
    // Resolved through getCarouselScope rather than getCFD: this display's
    // workspace must see that workspace's uploads and nothing else. getCFD
    // merges the global blob, which would put the Restaurant's promo on the
    // Bar & Grill screen.
    const { list } = this.getCarouselScope(workspaceId);
    return [...list].sort((a, b) => (a.order || 0) - (b.order || 0));
  }

  getCFDWelcomeMessage(workspaceId = null) {
    const cfd = this.getCFD(workspaceId);
    return cfd.welcomeMessage || this.state.cfd.welcomeMessage || 'Welcome';
  }

  getCFDTransitionSpeed(workspaceId = null) {
    const cfd = this.getCFD(workspaceId);
    return cfd.transitionSpeed || this.state.cfd.transitionSpeed || 5000;
  }

  isCFDQREnabled() {
    return !!this.state.cfd.qrEnabled;
  }

  /**
   * Workspace-scoped update for store details (businessName, phone, email, businessLogo, bankDetails).
   */
  updateGeneralForWorkspace(workspaceId, updates = {}) {
    const ws = (workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase();
    if (!this.state.settingsByWorkspace[ws]) {
      this.state.settingsByWorkspace[ws] = {};
    }
    const existing = this.state.settingsByWorkspace[ws];
    const existingBank = existing.bankDetails || this.state.global.bankDetails || {};
    
    let bankDetails = existing.bankDetails || { ...existingBank };
    if (updates.bankDetails) {
      bankDetails = { ...updates.bankDetails };
    } else if (updates.bankName !== undefined || updates.accountName !== undefined || updates.accountNumber !== undefined) {
      bankDetails = {
        bankName: updates.bankName !== undefined ? updates.bankName : (existingBank.bankName || ''),
        accountName: updates.accountName !== undefined ? updates.accountName : (existingBank.accountName || ''),
        accountNumber: updates.accountNumber !== undefined ? updates.accountNumber : (existingBank.accountNumber || ''),
      };
    }

    if (!this.state.settingsByWorkspace[ws].cfd) {
      this.state.settingsByWorkspace[ws].cfd = {};
    }
    const hasBankVal = Boolean((bankDetails.bankName || '').trim() || (bankDetails.accountNumber || '').trim());
    let curAccounts = Array.isArray(this.state.settingsByWorkspace[ws].cfd.bankAccounts)
      ? [...this.state.settingsByWorkspace[ws].cfd.bankAccounts]
      : [];
    if (!hasBankVal) {
      curAccounts = [];
    } else if (curAccounts.length > 0) {
      curAccounts[0] = {
        ...curAccounts[0],
        bankName: bankDetails.bankName,
        accountName: bankDetails.accountName,
        accountNumber: bankDetails.accountNumber,
      };
    } else {
      curAccounts.push({
        id: `bank_${ws.toLowerCase()}_1`,
        bankName: bankDetails.bankName,
        accountName: bankDetails.accountName,
        accountNumber: bankDetails.accountNumber,
      });
    }

    const wsUpdates = {
      ...(updates.businessName !== undefined && { businessName: updates.businessName }),
      ...(updates.phone !== undefined && { phone: updates.phone }),
      ...(updates.email !== undefined && { email: updates.email }),
      ...(updates.address !== undefined && { address: updates.address }),
      ...(updates.businessLogo !== undefined && { businessLogo: updates.businessLogo }),
      bankDetails,
      bankName: bankDetails.bankName,
      accountName: bankDetails.accountName,
      accountNumber: bankDetails.accountNumber,
      cfd: {
        ...(this.state.settingsByWorkspace[ws].cfd || {}),
        bankAccounts: curAccounts,
      },
    };

    this.state.settingsByWorkspace[ws] = {
      ...this.state.settingsByWorkspace[ws],
      ...wsUpdates,
    };

    // If updating current active workspace (or RESTAURANT in Global view), keep global state in sync for fallbacks
    const curWsRaw = String(this.getCurrentWorkspace() || '').toUpperCase();
    const activeWs = (curWsRaw === '' || curWsRaw === 'ALL') ? 'RESTAURANT' : curWsRaw;
    if (ws === activeWs) {
      this.state.global = {
        ...this.state.global,
        ...wsUpdates,
      };
    }

    if (this._isBatching) {
      this._notify();
      return;
    }

    // Immediate standalone mutation (e.g. logo drag/drop, remove logo, URL blur):
    // persist to localStorage and update UI immediately without spawning a delayed timer.
    this._notifyLocally();
    if (this._syncTimeout) {
      clearTimeout(this._syncTimeout);
      this._syncTimeout = null;
    }

    if (isAuthenticated() && getToken()) {
      const wsState = this.state.settingsByWorkspace[ws];
      const payload = {
        settingsByWorkspace: this.state.settingsByWorkspace,
        [`${ws}.bankDetails`]: bankDetails,
        [`${ws}.bank_name`]: bankDetails.bankName || '',
        [`${ws}.account_number`]: bankDetails.accountNumber || '',
        [`${ws}.account_name`]: bankDetails.accountName || '',
        [`${ws}.cfd`]: wsUpdates.cfd,
      };
      if (wsState.businessName !== undefined) {
        payload[`${ws}.business_name`] = wsState.businessName;
        payload[`${ws}.businessName`] = wsState.businessName;
      }
      if (wsState.phone !== undefined) payload[`${ws}.phone`] = wsState.phone;
      if (wsState.email !== undefined) payload[`${ws}.email`] = wsState.email;
      if (wsState.address !== undefined) payload[`${ws}.address`] = wsState.address;
      if (wsState.businessLogo !== undefined) {
        payload[`${ws}.business_logo`] = wsState.businessLogo;
        payload[`${ws}.businessLogo`] = wsState.businessLogo;
      }
      if (ws === activeWs) {
        payload.global = this.state.global;
      }

      this._pendingSaveCount++;
      this._ignoreEchoUntil = Date.now() + 900;
      return updateSettings(payload)
        .then((res) => {
          this._ignoreEchoUntil = Date.now() + 900;
          return res;
        })
        .catch(() => {})
        .finally(() => {
          this._pendingSaveCount = Math.max(0, this._pendingSaveCount - 1);
        });
    }
  }

  getBankAccounts(workspaceId = null) {
    // Workspace-specific accounts take precedence so each workspace's display
    // shows the account customers should actually transfer to.
    const ws = (workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase();
    const wsSettings = this.getWorkspaceSettings(ws);
    const wsAccounts = wsSettings.cfd && Array.isArray(wsSettings.cfd.bankAccounts)
      ? wsSettings.cfd.bankAccounts.filter(b => b && (b.bankName || b.accountNumber))
      : null;
    if (wsAccounts && wsAccounts.length > 0) {
      return wsAccounts.map(b => ({ ...b }));
    }
    // Check workspace bankDetails before falling back
    if (wsSettings.bankDetails && (wsSettings.bankDetails.bankName || wsSettings.bankDetails.accountNumber)) {
      return [{
        id: `bank_${ws.toLowerCase()}_1`,
        bankName: wsSettings.bankDetails.bankName || '',
        accountName: wsSettings.bankDetails.accountName || '',
        accountNumber: wsSettings.bankDetails.accountNumber || '',
      }];
    }
    if (ws === 'WHATSAPP') {
      return this.getBankAccounts('RESTAURANT');
    }
    const cfd = this.getCFD(ws) || {};
    const cfdAccs = Array.isArray(cfd.bankAccounts) ? cfd.bankAccounts.filter(b => b && (b.bankName || b.accountNumber)) : [];
    if (cfdAccs.length > 0) {
      return cfdAccs.map(b => ({ ...b }));
    }
    // Fallback if global bank details exist
    if (this.state.global.bankName || this.state.global.accountNumber) {
      return [{
        id: 'bank_primary',
        bankName: this.state.global.bankName || '',
        accountName: this.state.global.accountName || '',
        accountNumber: this.state.global.accountNumber || '',
      }];
    }
    return [...DEFAULT_SETTINGS.cfd.bankAccounts];
  }

  setBankAccounts(accounts, workspaceId = null) {
    if (!Array.isArray(accounts)) return;
    const ws = (workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase();
    const sanitized = accounts.map((a, i) => ({
      id: a.id || `bank_${ws.toLowerCase()}_${Date.now()}_${i}`,
      bankName: (a.bankName || '').trim(),
      accountName: (a.accountName || '').trim(),
      accountNumber: (a.accountNumber || '').trim(),
    }));

    if (!this.state.settingsByWorkspace[ws]) {
      this.state.settingsByWorkspace[ws] = {};
    }
    if (!this.state.settingsByWorkspace[ws].cfd) {
      this.state.settingsByWorkspace[ws].cfd = {};
    }
    this.state.settingsByWorkspace[ws].cfd.bankAccounts = sanitized.map(b => ({ ...b }));

    // Also update primary bank in workspace bankDetails
    if (sanitized.length > 0) {
      const first = sanitized[0];
      this.state.settingsByWorkspace[ws].bankDetails = {
        bankName: first.bankName,
        accountName: first.accountName,
        accountNumber: first.accountNumber,
      };
      this.state.settingsByWorkspace[ws].bankName = first.bankName;
      this.state.settingsByWorkspace[ws].accountNumber = first.accountNumber;
      this.state.settingsByWorkspace[ws].accountName = first.accountName;
    }

    // Keep global/fallback cfd in sync if active workspace is RESTAURANT or matches current
    if (ws === 'RESTAURANT' || ws === (this.getCurrentWorkspace() || 'RESTAURANT')) {
      this.state.cfd.bankAccounts = sanitized.map(b => ({ ...b }));
      if (sanitized.length > 0) {
        const first = sanitized[0];
        this.state.global.bankName = first.bankName;
        this.state.global.accountNumber = first.accountNumber;
        this.state.global.accountName = first.accountName;
        this.state.global.bankDetails = {
          bankName: first.bankName,
          accountName: first.accountName,
          accountNumber: first.accountNumber,
        };
      }
    }
    this._notify();
  }

  addBankAccount(account = {}, workspaceId = null) {
    const ws = (workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase();
    const accounts = this.getBankAccounts(ws);
    accounts.push({
      id: `bank_${ws.toLowerCase()}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      bankName: account.bankName || '',
      accountName: account.accountName || '',
      accountNumber: account.accountNumber || '',
    });
    this.setBankAccounts(accounts, ws);
  }

  removeBankAccount(id, workspaceId = null) {
    const ws = (workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase();
    const accounts = this.getBankAccounts(ws);
    if (accounts.length <= 1) return; // Cannot delete the final remaining account
    const filtered = accounts.filter(a => a.id !== id);
    this.setBankAccounts(filtered, ws);
  }

  updateBankAccount(id, patch, workspaceId = null) {
    const ws = (workspaceId || this.getCurrentWorkspace() || 'RESTAURANT').toUpperCase();
    const accounts = this.getBankAccounts(ws);
    const idx = accounts.findIndex(a => a.id === id);
    if (idx !== -1) {
      accounts[idx] = { ...accounts[idx], ...patch };
      this.setBankAccounts(accounts, ws);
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

  /* ── Workspace-Based Printer Registry ─────────────────────────────────── */

  /**
   * Returns the printer config entry designated for a given workspace.
   *
   * Lookup order:
   *   1. Exact workspace_id match in hardware.printers[]
   *   2. Entry with workspace_id === '' (global/fallback printer)
   *   3. null — means no printer configured for this workspace
   *
   * @param {string} workspaceId  e.g. 'RESTAURANT' | 'BAR_GRILL'
   * @returns {{ id, name, type, address, workspace_id } | null}
   */
  /**
   * Load the workspace printer list from the backend DB and cache it locally.
   * Call this on app boot (after login) and after any printer CRUD operation.
   * @returns {Promise<void>}
   */
  async loadPrintersFromDB() {
    try {
      const { getToken } = await import('./auth.js');
      const token = getToken();
      if (!token) return;
      const res = await fetch('/api/v1/printers/config', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return;
      const data = await res.json();
      this._dbPrinters = data.printers || [];
      // Hydrate local state so UI shows the persisted printers on reload
      if (this.state.hardware) {
        if (!this.state.hardware.printers) this.state.hardware.printers = [];
        const localIds = this.state.hardware.printers.map(p => p.id);
        for (const p of this._dbPrinters) {
          if (!localIds.includes(p.id)) {
            this.state.hardware.printers.push(p);
          }
        }
        this._notify(true); // skip backend sync to prevent loop
      }
    } catch (e) {
      console.warn('[settingsStore] Could not load printers from DB:', e.message);
    }
  }

  /**
   * Get the best printer for a workspace from the DB-backed cache.
   *
   * Priority:
   *   1. Enabled printer with is_default === true for this workspace
   *   2. Any enabled printer for this workspace
   *   3. null — no printer configured
   *
   * @param {string} workspaceId  e.g. 'RESTAURANT' | 'BAR_GRILL'
   * @returns {{ id, name, transport, address, port, workspace_id } | null}
   */
  getPrinterForWorkspace(workspaceId = null) {
    const ws = workspaceId || this.getCurrentWorkspace();
    // Exclude GRILL-role printers — those are KOT-only and must never handle receipts
    const printers = (this._dbPrinters || []).filter(p =>
      p.workspace_id === ws &&
      p.enabled !== false &&
      (p.role || 'RECEIPT').toUpperCase() !== 'GRILL'
    );
    if (printers.length === 0) return null;
    // Prefer the one marked as default
    const def = printers.find(p => p.is_default);
    return def ? { ...def } : { ...printers[0] };
  }

  /**
   * Look up a printer by its DB id (used by _printNetwork to get the id).
   * @param {string} id
   * @returns {{ id, name, transport, address, port, workspace_id } | null}
   */
  getPrinterById(id) {
    const found = (this._dbPrinters || []).find(p => p.id === id);
    return found ? { ...found } : null;
  }

  /**
   * Get all configured printers.
   * @returns {Array<{id, name, type, address, workspace_id}>}
   */
  getPrinters() {
    return (this.state.hardware?.printers || []).map(p => ({ ...p }));
  }

  /**
   * Upsert a printer config entry.
   * If an entry with the same id exists it is replaced; otherwise appended.
   *
   * @param {{ id?, name, type, address, workspace_id }} printer
   * @returns {string} The printer id
   */
  async savePrinter(printer) {
    if (!this.state.hardware.printers) this.state.hardware.printers = [];
    const printers = this.state.hardware.printers;
    const id = printer.id || `prt_${Date.now().toString(36)}`;
    const entry = { id, name: printer.name || 'Printer', transport: printer.transport || printer.type || 'USB', address: printer.address || '', port: parseInt(printer.port || '9100', 10), workspace_id: printer.workspace_id || '', is_default: printer.is_default || false, proxy_client_id: printer.proxy_client_id || '' };
    const idx = printers.findIndex(p => p.id === id);
    if (idx !== -1) {
      printers[idx] = entry;
    } else {
      printers.push(entry);
    }
    this._notify();

    // Sync to backend
    try {
      const { getToken } = await import('./auth.js');
      const token = getToken();
      if (token) {
        const method = idx !== -1 ? 'PATCH' : 'POST';
        const url = idx !== -1 ? `/api/v1/printers/${id}` : '/api/v1/printers';
        await fetch(url, {
          method,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(entry)
        });
        await this.loadPrintersFromDB();
      }
    } catch (err) {
      console.warn('[settingsStore] Failed to sync printer to backend:', err);
    }

    return id;
  }

  /**
   * Remove a printer config by id.
   * @param {string} id
   */
  async removePrinter(id) {
    if (!this.state.hardware.printers) return;
    this.state.hardware.printers = this.state.hardware.printers.filter(p => p.id !== id);
    this._notify();

    // Remove from backend
    try {
      const { getToken } = await import('./auth.js');
      const token = getToken();
      if (token) {
        await fetch(`/api/v1/printers/${id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` }
        });
        await this.loadPrintersFromDB();
      }
    } catch (err) {
      console.warn('[settingsStore] Failed to delete printer from backend:', err);
    }
  }

  /* ── Reset to Defaults ─────────────────────────────────────────────────── */

  resetToDefaults() {
    this.state = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    this._notify();
  }
}

export const settingsStore = new SettingsStore();
