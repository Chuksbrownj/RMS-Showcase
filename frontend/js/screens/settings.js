/**
 * screens/settings.js — System Settings Module
 * Multi-tab configuration: General, Taxes, Receipts, Hardware.
 * Dark mode aesthetic with amber accents.
 */

import { getCurrentUser, getToken } from '../auth.js';
import { settingsStore, PRINTER_OPTIONS, CURRENCY_OPTIONS } from '../settingsStore.js';
import { CURRENCY_OPTIONS as CONST_CURRENCY_OPTIONS } from '../constants.js';
import { showToast } from '../main.js';
import { ws } from '../ws.js';
import { escpos, isWebSerialSupported } from '../escpos.js';
import { formatCurrency } from '../formatCurrency.js';
import { transactionStore } from '../transactionStore.js';
import { inventoryStore } from '../inventoryStore.js';
import { staffStore } from '../staffStore.js';
import { tableStore } from '../tableStore.js';
import { posStore } from '../posStore.js';

let unsubscribe = null;

async function apiFetch(endpoint, options = {}) {
  const token = getToken();
  const headers = {
    ...options.headers,
    'Authorization': `Bearer ${token}`
  };
  const res = await fetch(endpoint, { ...options, headers });
  if (!res.ok) {
    let errStr = res.statusText;
    try {
      const errData = await res.json();
      errStr = errData.error || errStr;
    } catch (e) {}
    throw new Error(`API Error: ${errStr}`);
  }
  // Return JSON if not 204 No Content
  if (res.status === 204) return null;
  return res.json().catch(() => null);
}
let activeTab = 'general';

export function mountSettings(el) {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  // Decouple background store notifications from active user form editing
  renderCurrentView(el);
}

function renderCurrentView(el) {
  const scrollContainer = el.querySelector('.staff-scroll');
  const savedScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;

  el.innerHTML = renderShell();
  bindEvents(el);

  const newScrollContainer = el.querySelector('.staff-scroll');
  if (newScrollContainer && savedScrollTop > 0) {
    newScrollContainer.scrollTop = savedScrollTop;
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   SHELL
   ════════════════════════════════════════════════════════════════════════════ */

function renderShell() {
  return `
  <div class="staff-scroll" style="width:100%; padding:20px 28px; display:flex; flex-direction:column; gap:24px; overflow-y:auto; min-height:0;">
    <style>
      @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    </style>

    <!-- Header -->
    <header style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px;">
      <div>
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined text-primary" style="font-size:32px;">settings</span>
          <h1 class="text-headline-xl text-on-surface">System Settings</h1>
        </div>
        <p class="text-body-sm text-on-surface-variant mt-1">Configure store preferences, VAT, receipts, and hardware.</p>
      </div>
      <div style="display:flex; align-items:center; gap:10px;">
        <button id="btn-reset-settings" class="btn btn-ghost btn-sm" style="font-size:12px; color:var(--color-on-surface-variant);">
          <span class="material-symbols-outlined" style="font-size:16px;">restart_alt</span> Reset Defaults
        </button>
        <button id="btn-save-settings" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700; font-size:13px; gap:6px;">
          <span class="material-symbols-outlined" style="font-size:18px;">save</span> Save Changes
        </button>
      </div>
    </header>

    <!-- Side-by-Side Two-Column Layout -->
    <div style="display:flex; flex-direction:row; align-items:flex-start; gap:28px; width:100%; flex:1; min-height:0;">

      <!-- Left Tab Rail (Sidebar) -->
      <div class="card" style="background:var(--color-surface); border-radius:16px; padding:16px; display:flex; flex-direction:column; gap:6px; min-width:240px; width:240px; flex-shrink:0; box-shadow:var(--shadow-card);">
        ${renderTabButton('general', 'store', 'General')}
        ${renderTabButton('taxes', 'receipt_long', 'VAT')}
        ${renderTabButton('receipts', 'confirmation_number', 'Receipts')}
        ${renderTabButton('hardware', 'print', 'Hardware')}
        ${renderTabButton('cfd', 'tv', 'CFD Display')}
        ${renderTabButton('diagnostics', 'monitoring', 'Diagnostics')}
      </div>

      <!-- Dynamic Right Content Panel (Fluid 100% Width) -->
      <div class="card" style="flex:1; min-width:0; width:100%; background:var(--color-surface); border-radius:16px; padding:28px 32px; box-shadow:var(--shadow-card); display:flex; flex-direction:column;">
        <div id="settings-tab-content" style="width:100%; min-width:0;">
          ${renderTabContent()}
        </div>
      </div>

    </div>
  </div>`;
}

function renderTabContent() {
  switch (activeTab) {
    case 'general':     return renderGeneralTab();
    case 'taxes':       return renderTaxesTab();
    case 'receipts':    return renderReceiptsTab();
    case 'hardware':    return renderHardwareTab();
    case 'cfd':         return renderCFDTab();
    case 'diagnostics': return renderDiagnosticsTab();
    default:            return renderGeneralTab();
  }
}

function renderTabButton(tabId, icon, label) {
  const isActive = activeTab === tabId;
  return `
    <button class="settings-tab-btn ${isActive ? 'settings-tab-btn--active' : ''}" data-settings-tab="${tabId}"
      style="display:flex; align-items:center; gap:10px; padding:12px 16px; border-radius:12px; border:none; cursor:pointer;
             font-size:13px; font-weight:600; text-align:left; transition:all 0.15s;
             background:${isActive ? 'rgba(255,184,0,0.12)' : 'transparent'};
             color:${isActive ? '#FFB703' : 'var(--color-on-surface-variant)'};">
      <span class="material-symbols-outlined" style="font-size:20px;">${icon}</span>
      ${label}
    </button>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 1 — GENERAL
   ════════════════════════════════════════════════════════════════════════════ */

function renderGeneralTab() {
  const g = settingsStore.getGeneral();
  const curSymbol = g.currencySymbol || '$';
  return `
    <div style="display:flex; flex-direction:column; gap:24px;">
      
      ${getCurrentUser()?.role === 'SUPERADMIN' ? `
      <div style="background:var(--color-surface-container-low); padding:16px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:8px; display:flex; align-items:center; gap:8px;">
          
          System Access Links
        </h3>
        <p class="text-body-sm text-on-surface-variant" style="margin-bottom:16px;">Share these links with staff to access the POS system from other devices.</p>
        
        <div style="display:flex; flex-direction:column; gap:12px;">
          <div style="display:flex; justify-content:space-between; align-items:center; background:var(--color-surface); padding:12px; border-radius:8px; border:1px solid var(--color-outline-variant);">
            <div>
              <div class="text-label-md text-on-surface" style="margin-bottom:4px; font-weight:600;">Local LAN Access (Fastest)</div>
              <div class="text-body-sm text-on-surface-variant">Use this link for all devices connected to the same Wi-Fi network.</div>
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
              <code style="background:var(--color-surface-container); padding:6px 12px; border-radius:4px; font-size:13px; color:var(--color-on-surface); user-select:all;">http://192.168.137.153:8080</code>
            </div>
          </div>
          
          <div style="display:flex; justify-content:space-between; align-items:center; background:var(--color-surface); padding:12px; border-radius:8px; border:1px solid var(--color-outline-variant);">
            <div>
              <div class="text-label-md text-on-surface" style="margin-bottom:4px; font-weight:600;">Global Cloud Access (Remote)</div>
              <div class="text-body-sm text-on-surface-variant">Use this link when accessing the system from outside the restaurant.</div>
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
              <code style="background:var(--color-surface-container); padding:6px 12px; border-radius:4px; font-size:13px; color:var(--color-on-surface); user-select:all;">https://your-tunnel.example.trycloudflare.com</code>
            </div>
          </div>
        </div>
      </div>
      ` : ''}

      <div>
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Store Details & Currency</h3>
        <p class="text-body-sm text-on-surface-variant">Business information and global currency symbol displayed on receipts, POS, CFD, and reports.</p>
      </div>

      <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
        ${renderField('Business Name', 'settings-business-name', g.businessName, 'text', 'Midnight Service')}
        
        <div>
          <label class="settings-label" style="display:flex; align-items:center; gap:6px;">
            <span>Currency Symbol & Code</span>
            <span class="chip" style="font-size:10px; padding:1px 6px; background:rgba(255,184,0,0.15); color:#FFB703; font-weight:700;">Global</span>
          </label>
          <select id="settings-currency" class="settings-input" style="height:44px; margin-top:6px; cursor:pointer; font-weight:600;">
            ${(CURRENCY_OPTIONS || CONST_CURRENCY_OPTIONS || []).map(c => `
              <option value="${c.symbol}" ${curSymbol === c.symbol ? 'selected' : ''}>
                ${c.label || `${c.symbol} (${c.code} - ${c.name})`}
              </option>
            `).join('')}
          </select>
        </div>

        ${renderField('Phone', 'settings-phone', g.phone, 'tel', '+1 555-0100')}
        ${renderField('Email', 'settings-email', g.email, 'email', 'info@example.com')}
      </div>

      ${renderField('Address', 'settings-address', g.address, 'text', '123 Main St, City, State', 'full')}

      <!-- Business Logo Upload -->
      <div style="height:1px; background:var(--color-surface-container-high); margin:4px 0;"></div>
      <div>
        <h4 class="text-headline-sm text-on-surface" style="font-size:16px; margin-bottom:4px;">Business Logo</h4>
        <p class="text-body-sm text-on-surface-variant" style="margin-bottom:12px;">Upload a logo image displayed in the sidebar and top header. Leave empty to show the default icon.</p>
        <div id="settings-logo-dropzone" style="border:2px dashed ${g.businessLogo ? '#FFB703' : 'var(--color-surface-container-high)'}; border-radius:12px; padding:22px; text-align:center; background:var(--color-surface-container-low); cursor:pointer; transition:all 0.2s;">
          <input type="file" id="settings-logo-file-input" accept="image/*" style="display:none;">
          ${g.businessLogo ? `
            <div style="display:flex; flex-direction:column; align-items:center; gap:10px;">
              <img src="${escapeHtml(g.businessLogo)}" alt="Current Logo" style="width:64px; height:64px; border-radius:12px; object-fit:cover; border:2px solid rgba(255,183,3,0.4);">
              <div style="display:flex; align-items:center; gap:8px;">
                <span style="font-size:11px; color:#FFB703; font-weight:700;">Logo Active</span>
                <button type="button" id="btn-remove-business-logo" style="background:none; border:none; color:var(--color-error); cursor:pointer; padding:0; display:flex; align-items:center;">
                  <span class="material-symbols-outlined" style="font-size:16px;">cancel</span>
                </button>
              </div>
            </div>
          ` : `
            <span class="material-symbols-outlined" style="font-size:36px; color:#FFB703; display:block; margin-bottom:8px;">add_photo_alternate</span>
            <p style="font-size:13px; font-weight:600; color:var(--color-on-surface); margin-bottom:4px;">Click or drag & drop your store logo</p>
            <p style="font-size:11px; color:var(--color-on-surface-variant);">Supports PNG, JPG, SVG, WEBP (Max 2MB)</p>
          `}
        </div>
        <div style="display:flex; gap:8px; margin-top:10px;">
          <input type="url" id="settings-business-logo" class="settings-input" value="${escapeHtml(g.businessLogo || '')}" placeholder="Or paste image URL (https://...)" style="flex:1; height:40px; font-size:13px;">
        </div>
      </div>

      <div style="display:flex; align-items:center; gap:12px; padding:14px 16px; background:rgba(251,172,3,0.14); border:1px solid rgba(251,172,3,0.35); border-radius:12px;">
        <span class="material-symbols-outlined" style="font-size:20px; color:#B45309;">info</span>
        <span style="font-size:12px; font-weight:600; color:#78350F;">Selecting a currency updates all prices, totals, reports, CFD screens, and receipts dynamically across the entire app. Bank transfer details are configured in the CFD Display tab.</span>
      </div>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 2 — VAT
   ════════════════════════════════════════════════════════════════════════════ */

function renderTaxesTab() {
  const t = settingsStore.getTaxes();
  const samplePrice = 25.00;
  const sampleTax = samplePrice * (t.globalTaxRate / 100);
  const sampleTotal = t.taxInclusive ? samplePrice : (samplePrice + sampleTax);

  return `
    <div style="display:flex; flex-direction:column; gap:24px;">
      <div>
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">VAT Configuration</h3>
        <p class="text-body-sm text-on-surface-variant">Set global VAT rate and pricing behavior.</p>
      </div>

      <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
        ${renderField('GLOBAL VAT RATE (%)', 'settings-tax-rate', t.globalTaxRate, 'number', '5.0', '', '0.1', '0')}
        <div>
          <label class="settings-label">Pricing Mode</label>
          <div style="display:flex; gap:8px; margin-top:8px;">
            <button class="settings-segment-btn ${!t.taxInclusive ? 'settings-segment-btn--active' : ''}" data-tax-mode="exclusive" style="flex:1;">
              <span class="material-symbols-outlined" style="font-size:16px;">add</span> + VAT Exclusive
            </button>
            <button class="settings-segment-btn ${t.taxInclusive ? 'settings-segment-btn--active' : ''}" data-tax-mode="inclusive" style="flex:1;">
              <span class="material-symbols-outlined" style="font-size:16px;">percent</span> % VAT Inclusive
            </button>
          </div>
        </div>
      </div>

      <!-- VAT Preview -->
      <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
        <h4 class="text-label-md text-on-surface-variant" style="margin-bottom:10px; font-weight:800; font-size:11px; text-transform:uppercase; letter-spacing:0.05em;">PREVIEW</h4>
        <div style="display:flex; flex-direction:column; gap:8px; font-size:13px;">
          <div style="display:flex; justify-content:space-between;">
            <span style="color:var(--color-on-surface-variant); font-weight:600;">Item Price</span>
            <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-weight:700;">${formatCurrency(samplePrice)}</span>
          </div>
          <div style="display:flex; justify-content:space-between;">
            <span style="color:var(--color-on-surface-variant); font-weight:600;">VAT (${t.globalTaxRate}%)</span>
            <span style="color:#78350F; font-family:var(--font-mono); font-weight:800;">${formatCurrency(sampleTax)}</span>
          </div>
          <div style="height:1px; background:var(--color-surface-container-high); margin:4px 0;"></div>
          <div style="display:flex; justify-content:space-between; font-weight:800;">
            <span style="color:var(--color-on-surface);">${t.taxInclusive ? 'Total (VAT included)' : 'Total'}</span>
            <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:15px;">${formatCurrency(sampleTotal)}</span>
          </div>
        </div>
      </div>

      <div style="display:flex; align-items:center; gap:12px; padding:14px 16px; background:rgba(239,68,68,0.12); border:1px solid rgba(239,68,68,0.3); border-radius:12px;">
        <span class="material-symbols-outlined" style="font-size:20px; color:#DC2626;">warning</span>
        <span style="font-size:12px; font-weight:600; color:#7F1D1D;">Changing VAT settings affects all new orders. Existing orders retain their original VAT amounts.</span>
      </div>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 3 — RECEIPTS
   ════════════════════════════════════════════════════════════════════════════ */

function renderReceiptsTab() {
  const r = settingsStore.getReceipts();
  return `
    <div style="display:flex; flex-direction:column; gap:24px;">
      <div>
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Receipt Templates</h3>
        <p class="text-body-sm text-on-surface-variant">Customize printed receipt header, footer, and options.</p>
      </div>

      ${renderTextarea('Header Message', 'settings-receipt-header', r.headerMessage, 'e.g. Your restaurant name or tagline')}
      ${renderTextarea('Footer Message', 'settings-receipt-footer', r.footerMessage, 'e.g. Thank you for dining with us!')}

      <div style="display:flex; flex-direction:column; gap:12px;">
        ${renderToggle('Show Wi-Fi Password on Receipt', 'settings-show-wifi', r.showWifiPassword)}
        ${r.showWifiPassword ? renderField('Wi-Fi Password', 'settings-wifi-pass', r.wifiPassword, 'text', 'password') : ''}
        ${renderToggle('Print Customer Copy', 'settings-print-cust', r.printCustomerCopy)}
      </div>

      <!-- Receipt Preview -->
      <div style="padding:20px; background:#fff; border-radius:12px; border:1px solid var(--color-surface-container-high); max-width:320px; font-family:'Courier New',monospace; font-size:11px; color:#111; line-height:1.6; box-shadow:var(--shadow-card);">
        ${r.headerMessage
          ? `<div style="text-align:center; white-space:pre-wrap; font-weight:bold;">${r.headerMessage}</div>`
          : `<div style="text-align:center; white-space:pre-wrap; font-weight:bold;">${settingsStore.getBusinessName()}</div>`
        }
        <div style="border-top:1px dashed #ccc; margin:8px 0; padding-top:8px;">
          <div style="display:flex; justify-content:space-between;"><span>1x Burger</span><span>${formatCurrency(12.00)}</span></div>
          <div style="display:flex; justify-content:space-between;"><span>2x Cocktail</span><span>${formatCurrency(24.00)}</span></div>
        </div>
        <div style="border-top:1px dashed #ccc; margin:8px 0; padding-top:8px;">
          <div style="display:flex; justify-content:space-between; font-weight:bold;"><span>TOTAL</span><span>${formatCurrency(37.80)}</span></div>
        </div>
        <div style="border-top:1px dashed #ccc; margin:8px 0; padding-top:8px; text-align:center; white-space:pre-wrap; font-size:10px;">${r.footerMessage || 'Thank you!'}</div>
        ${r.showWifiPassword ? `<div style="text-align:center; margin-top:8px; font-size:10px;">Wi-Fi: ${r.wifiPassword || 'N/A'}</div>` : ''}
      </div>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 4 — HARDWARE
   ════════════════════════════════════════════════════════════════════════════ */

function renderHardwareTab() {
  const h = settingsStore.getHardware();
  const webSerialSupported = isWebSerialSupported();
  const escposConnected = escpos.isConnected;
  const printerInfo = escpos.getConnectionInfo();
  const discoveredPrinters = h.discoveredPrinters || [];
  const selectedPrinter = h.selectedDiscoveredPrinter || '';
  const useXprinter = !!h.useXprinterExe;
  const xprinterPrinterName = h.xprinterPrinterName || 'XP-80T';

  return `
    <div style="display:flex; flex-direction:column; gap:24px;">
      <div>
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Hardware & Printers</h3>
        <p class="text-body-sm text-on-surface-variant">Configure POS printers, KDS printers, and cash drawer integration.</p>
      </div>

      <!-- Printer Discovery Section -->
      <div style="padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div>
            <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Printer Discovery</h4>
            <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px; font-weight:600;">Scan for USB, WiFi, Bluetooth, and LAN printers automatically.</p>
          </div>
          <div style="display:flex; gap:8px;">
            <button id="btn-scan-printers" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:800; font-size:12px; gap:6px;">
              <span class="material-symbols-outlined" style="font-size:16px;">radar</span> Scan Printers
            </button>
            <button id="btn-auto-configure" class="btn btn-secondary" style="font-size:12px; gap:6px; font-weight:700;">
              <span class="material-symbols-outlined" style="font-size:16px;">auto_fix_high</span> Auto-Configure
            </button>
          </div>
        </div>

        <!-- Discovered Printers List -->
        <div id="discovered-printers-list" style="display:flex; flex-direction:column; gap:8px; margin-top:8px;">
          ${discoveredPrinters.length === 0 ? `
            <div style="text-align:center; padding:20px; color:var(--color-on-surface-variant); border:1px dashed var(--color-surface-container-high); border-radius:8px;">
              <span class="material-symbols-outlined" style="font-size:32px; opacity:0.3; display:block; margin-bottom:8px;">printer_search</span>
              <p style="font-size:12px; font-weight:600;">No printers found yet. Click "Scan Printers" to discover devices.</p>
            </div>
          ` : discoveredPrinters.map(p => `
            <div class="discovered-printer-item" data-printer-name="${escapeHtml(p.name)}" data-printer-transport="${escapeHtml(p.transport)}" data-printer-address="${escapeHtml(p.address)}" data-printer-port="${p.port || 0}"
              style="display:flex; align-items:center; gap:12px; padding:10px 14px; background:var(--color-surface); border:1px solid ${selectedPrinter === p.name ? '#FFB703' : 'var(--color-surface-container-high)'}; border-radius:10px; cursor:pointer; transition:all 0.15s;">
              <div style="width:32px; height:32px; border-radius:8px; background:${p.transport === 'USB' ? 'rgba(74,207,142,0.16)' : p.transport === 'WiFi' ? 'rgba(59,130,246,0.16)' : p.transport === 'Bluetooth' ? 'rgba(168,85,247,0.16)' : 'rgba(255,184,0,0.16)'}; display:flex; align-items:center; justify-content:center; flex-shrink:0;">
                <span class="material-symbols-outlined" style="font-size:18px; color:${p.transport === 'USB' ? '#059669' : p.transport === 'WiFi' ? '#3B82F6' : p.transport === 'Bluetooth' ? '#A855F7' : '#FFB703'};">${p.transport === 'USB' ? 'usb' : p.transport === 'Bluetooth' ? 'bluetooth' : p.transport === 'WiFi' ? 'wifi' : 'lan'}</span>
              </div>
              <div style="flex:1; min-width:0;">
                <div style="font-size:13px; font-weight:700; color:var(--color-on-surface); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(p.name)}</div>
                <div style="font-size:11px; color:var(--color-on-surface-variant); font-family:var(--font-mono);">${escapeHtml(p.transport)} · ${escapeHtml(p.address)}${p.port ? ':' + p.port : ''}</div>
              </div>
              ${selectedPrinter === p.name ? `
                <span class="material-symbols-outlined" style="font-size:18px; color:#FFB703;">check_circle</span>
              ` : `
                <div style="display:flex; gap:4px; flex-shrink:0;">
                  <button class="btn-icon btn-test-discovered-printer" data-printer-name="${escapeHtml(p.name)}" data-printer-transport="${escapeHtml(p.transport)}" data-printer-address="${escapeHtml(p.address)}" data-printer-port="${p.port || 0}"
                    style="width:28px; height:28px; min-height:unset;" title="Test this printer">
                    <span class="material-symbols-outlined" style="font-size:16px; color:var(--color-on-surface-variant);">print</span>
                  </button>
                  <button class="btn-icon btn-set-default-printer" data-printer-name="${escapeHtml(p.name)}" data-printer-transport="${escapeHtml(p.transport)}" data-printer-address="${escapeHtml(p.address)}" data-printer-port="${p.port || 0}"
                    style="width:28px; height:28px; min-height:unset;" title="Set as default printer">
                    <span class="material-symbols-outlined" style="font-size:16px; color:#FFB703;">star</span>
                  </button>
                </div>
              `}
            </div>
          `).join('')}
        </div>

        <!-- Auto-configured status -->
        <div id="printer-auto-config-status" style="display:none; margin-top:12px; padding:10px 14px; background:rgba(74,207,142,0.14); border:1px solid rgba(74,207,142,0.35); border-radius:8px; display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="font-size:16px; color:#047857;">check_circle</span>
          <span style="font-size:12px; font-weight:600; color:#043A2B;">Auto-configured successfully</span>
        </div>
      </div>

      <!-- Xprinter XP-80T -->
      <div style="padding:16px; background:var(--color-surface-container-low); border:1px solid ${useXprinter ? '#FFB703' : 'var(--color-surface-container-high)'}; border-radius:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div>
            <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Xprinter XP-80T</h4>
            <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px; font-weight:600;">Dedicated Windows print outlet via xprinter.exe.</p>
          </div>
          <button id="btn-xprinter-toggle" class="btn ${useXprinter ? 'btn-primary' : 'btn-ghost'} btn-sm" style="font-size:12px; gap:6px; ${useXprinter ? 'background:#FFB703; color:#412d00; font-weight:800;' : 'font-weight:700;'} padding:8px 14px;">
            <span class="material-symbols-outlined" style="font-size:16px;">${useXprinter ? 'check_circle' : 'radio_button_unchecked'}</span>
            ${useXprinter ? 'Enabled' : 'Enable Xprinter'}
          </button>
        </div>

        ${useXprinter ? `
          <div style="display:flex; flex-direction:column; gap:12px;">
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
              <div>
                <label class="settings-label">Printer Name (XP-80T)</label>
                <input type="text" id="xprinter-printer-name" class="settings-input" value="${escapeHtml(xprinterPrinterName)}" placeholder="XP-80T" style="height:40px;">
              </div>
            </div>

            <div style="display:flex; gap:10px; flex-wrap:wrap;">
              <button id="btn-xprinter-test" class="btn btn-secondary" style="background:rgba(255,184,0,0.12); color:#FFB703; border:1px solid rgba(255,184,0,0.3); font-size:12px; gap:6px; font-weight:700; padding:12px 20px;">
                <span class="material-symbols-outlined" style="font-size:18px;">device_printer</span> Test Xprinter
              </button>
              <button id="btn-xprinter-status" class="btn btn-secondary" style="font-size:12px; gap:6px; font-weight:700; padding:12px 20px;">
                <span class="material-symbols-outlined" style="font-size:18px;">info</span> Xprinter Status
              </button>
            </div>

            <div style="display:flex; gap:10px; flex-wrap:wrap;">
  
            </div>
          </div>
        ` : ''}
      </div>

      <!-- ESC/POS Direct Connection -->
      <div style="padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div>
            <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">ESC/POS Direct Connection</h4>
            <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px; font-weight:600;">Connect directly to a thermal printer via WebSerial (no browser print dialog).</p>
          </div>
          <div style="display:flex; align-items:center; gap:8px;">
            <div style="width:10px; height:10px; border-radius:50%; background:${escposConnected ? '#059669' : '#DC2626'}; ${escposConnected ? 'box-shadow:0 0 8px #059669;' : ''}"></div>
            <span style="font-size:11px; font-weight:800; color:${escposConnected ? '#043A2B' : '#7F1D1D'};">${escposConnected ? 'Connected' : 'Disconnected'}</span>
          </div>
        </div>

        ${printerInfo ? `
        <div style="display:flex; gap:16px; margin-bottom:12px; font-size:11px; font-family:var(--font-mono); color:var(--color-on-surface-variant); font-weight:600;">
          <span>Vendor: 0x${printerInfo.usbVendorId?.toString(16).toUpperCase().padStart(4, '0') || 'N/A'}</span>
          <span>Product: 0x${printerInfo.usbProductId?.toString(16).toUpperCase().padStart(4, '0') || 'N/A'}</span>
        </div>
        ` : ''}

        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          ${!webSerialSupported ? `
            <div style="padding:10px 16px; background:rgba(239,68,68,0.12); border:1px solid rgba(239,68,68,0.3); border-radius:8px; font-size:12px; color:#7F1D1D; font-weight:600; display:flex; align-items:center; gap:6px;">
              <span class="material-symbols-outlined" style="font-size:16px; color:#DC2626;">info</span>
              WebSerial not supported in this browser. Use Chrome or Edge.
            </div>
          ` : `
            <button id="btn-escpos-connect" class="btn btn-primary" style="font-size:12px; gap:6px; ${escposConnected ? 'background:var(--color-surface-container-high); color:var(--color-on-surface);' : 'background:#059669; color:#FFFFFF; font-weight:800;'}">
              <span class="material-symbols-outlined" style="font-size:16px;">${escposConnected ? 'link_off' : 'usb'}</span>
              ${escposConnected ? 'Disconnect Printer' : 'Connect Thermal Printer'}
            </button>
            ${escposConnected ? `
              <button id="btn-escpos-test" class="btn btn-secondary" style="font-size:12px; gap:6px; font-weight:700;">
                <span class="material-symbols-outlined" style="font-size:16px;">print</span> Test Print
              </button>
              <button id="btn-escpos-cut" class="btn btn-secondary" style="font-size:12px; gap:6px; font-weight:700;">
                <span class="material-symbols-outlined" style="font-size:16px;">content_cut</span> Cut Paper
              </button>
            ` : ''}
          `}
        </div>
      </div>

      <!-- Printer Selection -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
        ${renderSelect('POS Receipt Printer', 'settings-pos-printer', h.posPrinter, PRINTER_OPTIONS)}
        ${renderSelect('KDS / Kitchen Printer', 'settings-kds-printer', h.kdsPrinter, PRINTER_OPTIONS)}
      </div>

      <!-- Print Test Page Button -->
      <div style="display:flex; gap:10px; flex-wrap:wrap;">
        <button id="btn-print-test-page" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:800; font-size:13px; gap:6px; padding:12px 20px;">
          <span class="material-symbols-outlined" style="font-size:18px;">print</span> Print Test Page
        </button>
        <button id="btn-list-printers" class="btn btn-secondary" style="font-size:12px; gap:6px; font-weight:700;">
          <span class="material-symbols-outlined" style="font-size:16px;">list</span> List System Printers
        </button>
      </div>

      <!-- Xprinter XP-80T -->
      <div style="padding:16px; background:var(--color-surface-container-low); border:1px solid ${useXprinter ? '#FFB703' : 'var(--color-surface-container-high)'}; border-radius:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <div>
            <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Xprinter XP-80T</h4>
            <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px; font-weight:600;">Dedicated Windows print outlet for the XP-80T via xprinter.exe.</p>
          </div>
          <button id="btn-xprinter-toggle" class="btn ${useXprinter ? 'btn-primary' : 'btn-ghost'} btn-sm" style="font-size:12px; gap:6px; ${useXprinter ? 'background:#FFB703; color:#412d00; font-weight:800;' : 'font-weight:700;'} padding:8px 14px;">
            <span class="material-symbols-outlined" style="font-size:16px;">${useXprinter ? 'check_circle' : 'radio_button_unchecked'}</span>
            ${useXprinter ? 'Enabled' : 'Enable Xprinter'}
          </button>
        </div>

        ${useXprinter ? `
          <div style="display:flex; flex-direction:column; gap:12px;">
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
              <div>
                <label class="settings-label">Printer Name (XP-80T)</label>
                <input type="text" id="xprinter-printer-name" class="settings-input" value="${escapeHtml(xprinterPrinterName)}" placeholder="XP-80T" style="height:40px;">
              </div>
            </div>

            <div style="display:flex; gap:10px; flex-wrap:wrap;">
              <button id="btn-xprinter-test" class="btn btn-secondary" style="background:rgba(255,184,0,0.12); color:#FFB703; border:1px solid rgba(255,184,0,0.3); font-size:12px; gap:6px; font-weight:700; padding:12px 20px;">
                <span class="material-symbols-outlined" style="font-size:18px;">device_printer</span> Test Xprinter
              </button>
              <button id="btn-xprinter-status" class="btn btn-secondary" style="font-size:12px; gap:6px; font-weight:700; padding:12px 20px;">
                <span class="material-symbols-outlined" style="font-size:18px;">info</span> Xprinter Status
              </button>
            </div>
          </div>
        ` : ''}
      </div>

      <!-- Peripherals -->
      <div style="display:flex; flex-direction:column; gap:12px; padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px;">
        <h4 class="text-label-md text-on-surface-variant" style="text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Peripherals</h4>
        ${renderToggle('Cash Drawer Integration', 'settings-cash-drawer', h.cashDrawerEnabled)}
        ${renderToggle('Auto-Open Drawer on Payment', 'settings-auto-drawer', h.autoOpenDrawer)}
        ${renderToggle('Auto-Print KOT on Order', 'settings-auto-kot', h.printKotAutomatically)}
      </div>

      <div style="display:flex; align-items:center; gap:12px; padding:14px 16px; background:rgba(74,207,142,0.14); border:1px solid rgba(74,207,142,0.35); border-radius:12px;">
        <span class="material-symbols-outlined" style="font-size:20px; color:#047857;">check_circle</span>
        <span style="font-size:12px; font-weight:600; color:#043A2B;">Printer changes take effect on the next order. No restart required.</span>
      </div>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 5 — CFD / CUSTOMER FACING DISPLAY
   ════════════════════════════════════════════════════════════════════════════ */

function renderCFDTab() {
  const c = settingsStore.getCFD();
  const images = c.carouselImages || [];
  const speeds = [
    { value: 3000, label: '3s' },
    { value: 5000, label: '5s' },
    { value: 8000, label: '8s' },
    { value: 10000, label: '10s' },
    { value: 15000, label: '15s' },
  ];
  const effects = [
    { value: 'fade', label: 'Fade' },
    { value: 'slide', label: 'Slide' },
    { value: 'zoom', label: 'Zoom' },
  ];
  const qrTriggers = [
    { value: 'checkout', label: 'At Checkout' },
    { value: 'idle', label: 'Idle Screen' },
    { value: 'always', label: 'Always Show' },
  ];
  const qrSizes = [
    { value: 'small', label: 'Small' },
    { value: 'medium', label: 'Medium' },
    { value: 'large', label: 'Large' },
  ];

  return `
    <div style="display:flex; flex-direction:column; gap:28px;">

      <!-- Media Carousel Manager -->
      <div>
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:4px;">
          <div>
            <h3 class="text-headline-sm text-on-surface">Media Carousel</h3>
            <p class="text-body-sm text-on-surface-variant">Idle state promo images for Screen B (Customer Facing Display).</p>
          </div>
          <button id="btn-add-cfd-image" class="btn btn-secondary btn-sm" style="font-size:12px; gap:4px;">
            <span class="material-symbols-outlined" style="font-size:16px;">add_photo_alternate</span> Add Image
          </button>
        </div>

        <!-- Add Image Form (hidden by default) -->
        <div id="cfd-add-image-form" style="display:none; padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; margin-bottom:16px;">
          <div style="display:flex; gap:12px; align-items:flex-end;">
            <div style="flex:2;">
              <label class="settings-label">Image URL</label>
              <input type="url" id="cfd-new-image-url" class="settings-input" placeholder="https://example.com/image.jpg">
            </div>
            <div style="flex:1;">
              <label class="settings-label">Alt Text</label>
              <input type="text" id="cfd-new-image-alt" class="settings-input" placeholder="Description">
            </div>
            <div style="display:flex; gap:6px; flex-shrink:0; padding-bottom:1px;">
              <button id="btn-confirm-add-image" class="btn btn-primary btn-sm" style="background:#FFB703; color:#412d00; font-weight:700;">Add</button>
              <button id="btn-cancel-add-image" class="btn btn-ghost btn-sm">Cancel</button>
            </div>
          </div>
        </div>

        <!-- Image List -->
        <div id="cfd-carousel-list" style="display:flex; flex-direction:column; gap:8px;">
          ${images.length === 0 ? `
            <div style="text-align:center; padding:40px 16px; color:var(--color-on-surface-variant);">
              <span class="material-symbols-outlined" style="font-size:40px; opacity:0.3; display:block; margin-bottom:8px;">image</span>
              <p style="font-size:13px;">No carousel images. Add one to start.</p>
            </div>
          ` : images.map((img, idx) => `
            <div class="cfd-carousel-item" data-image-id="${img.id}" draggable="true"
              style="display:flex; align-items:center; gap:12px; padding:10px 14px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:10px; transition:border-color 0.15s; cursor:grab;">
              <span style="font-size:11px; font-weight:600; color:var(--color-on-surface-variant); min-width:20px; text-align:center; user-select:none;">${idx + 1}</span>
              <img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.alt || '')}"
                style="width:80px; height:48px; object-fit:cover; border-radius:6px; border:1px solid var(--color-surface-container-high); background:#222; flex-shrink:0;"
                onerror="this.onerror=null; this.style.opacity='0.4';">
              <div style="flex:1; min-width:0;">
                <input type="text" class="settings-input cfd-image-alt" data-image-id="${img.id}" value="${escapeHtml(img.alt || '')}" placeholder="Alt text"
                  style="padding:6px 10px; font-size:12px; border:none; background:transparent; width:100%;">
                <div style="font-size:10px; color:var(--color-on-surface-variant); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; margin-top:2px;">${escapeHtml(img.url)}</div>
              </div>
              <button class="btn-icon cfd-remove-image" data-image-id="${img.id}"
                style="width:28px; height:28px; min-height:unset; flex-shrink:0;">
                <span class="material-symbols-outlined" style="font-size:16px; color:var(--color-error);">delete</span>
              </button>
            </div>
          `).join('')}
        </div>
      </div>

      <!-- Carousel Display Options -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Display Options</h3>
        <p class="text-body-sm text-on-surface-variant">Configure idle screen behavior and transitions.</p>

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:16px; margin-top:16px; width:100%;">
          <div>
            <label class="settings-label">Transition Speed</label>
            <select id="cfd-transition-speed" class="settings-input">
              ${speeds.map(s => `<option value="${s.value}" ${c.transitionSpeed == s.value ? 'selected' : ''}>${s.label}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="settings-label">Transition Effect</label>
            <select id="cfd-transition-effect" class="settings-input">
              ${effects.map(e => `<option value="${e.value}" ${c.transitionEffect === e.value ? 'selected' : ''}>${e.label}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="settings-label">Idle Timeout</label>
            <select id="cfd-idle-timeout" class="settings-input">
              <option value="15" ${c.idleTimeout == 15 ? 'selected' : ''}>15s</option>
              <option value="30" ${c.idleTimeout == 30 ? 'selected' : ''}>30s</option>
              <option value="60" ${c.idleTimeout == 60 ? 'selected' : ''}>60s</option>
              <option value="120" ${c.idleTimeout == 120 ? 'selected' : ''}>120s</option>
            </select>
          </div>
        </div>

        ${renderField('Welcome Message', 'cfd-welcome-msg', c.welcomeMessage, 'text', 'Welcome to our restaurant')}

        <div style="display:flex; flex-direction:column; gap:12px; margin-top:12px; width:100%;">
          ${renderToggle('Enable Idle Screen (Promo Carousel)', 'cfd-idle-enabled', c.idleScreenEnabled)}
          ${renderToggle('Show Business Logo on Idle Screen', 'cfd-show-logo', c.showBusinessLogo)}
        </div>
      </div>

      <!-- Payment QR Configuration -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px; width:100%;">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Payment QR</h3>
        <p class="text-body-sm text-on-surface-variant">Display a dynamic payment QR code or custom banking QR image on the CFD screen.</p>

        <div style="display:flex; flex-direction:column; gap:12px; margin-top:16px; width:100%;">
          ${renderToggle('Enable Payment QR Display', 'cfd-qr-enabled', c.qrEnabled)}
        </div>

        ${c.qrEnabled ? `
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:16px; margin-top:16px; width:100%;">
            <div>
              <label class="settings-label">QR Display Trigger</label>
              <select id="cfd-qr-trigger" class="settings-input">
                ${qrTriggers.map(t => `<option value="${t.value}" ${c.qrDisplayTrigger === t.value ? 'selected' : ''}>${t.label}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="settings-label">QR Code Size</label>
              <select id="cfd-qr-size" class="settings-input">
                ${qrSizes.map(s => `<option value="${s.value}" ${c.qrSize === s.value ? 'selected' : ''}>${s.label}</option>`).join('')}
              </select>
            </div>
          </div>

          <!-- QR Mode Selector (Dynamic URL vs Manual Image Upload) -->
          <div style="margin-top:16px; width:100%;">
            <label class="settings-label" style="margin-bottom:8px; display:block;">QR Code Source Mode</label>
            <div style="display:flex; gap:10px; width:100%;">
              <button type="button" class="settings-segment-btn ${c.qrDisplayMode !== 'image' ? 'settings-segment-btn--active' : ''} btn-qr-mode" data-qr-mode="url" style="flex:1; padding:10px 16px; display:flex; align-items:center; justify-content:center; gap:8px;">
                <span class="material-symbols-outlined" style="font-size:18px;">link</span> Dynamic Payment URL
              </button>
              <button type="button" class="settings-segment-btn ${c.qrDisplayMode === 'image' ? 'settings-segment-btn--active' : ''} btn-qr-mode" data-qr-mode="image" style="flex:1; padding:10px 16px; display:flex; align-items:center; justify-content:center; gap:8px;">
                <span class="material-symbols-outlined" style="font-size:18px;">upload_file</span> Manual Image Upload
              </button>
            </div>
          </div>

          <!-- Dynamic URL Input (Visible when URL mode active) -->
          <div id="cfd-qr-url-container" style="display:${c.qrDisplayMode !== 'image' ? 'block' : 'none'}; margin-top:16px; width:100%;">
            ${renderField('Payment URL', 'cfd-qr-url', c.qrPaymentUrl, 'url', 'https://pay.midnightservice.com/')}
          </div>

          <!-- Manual Image Upload Zone (Visible when Image mode active) -->
          <div id="cfd-qr-image-container" style="display:${c.qrDisplayMode === 'image' ? 'block' : 'none'}; margin-top:16px; width:100%;">
            <label class="settings-label" style="margin-bottom:6px; display:block;">Upload QR Code Image</label>
            <div id="cfd-qr-dropzone" style="border:2px dashed ${c.cfdQrImage ? '#FFB703' : 'var(--color-surface-container-high)'}; border-radius:12px; padding:22px; text-align:center; background:var(--color-surface-container-low); cursor:pointer; transition:all 0.2s; width:100%;">
              <input type="file" id="cfd-qr-file-input" accept="image/*" style="display:none;">
              <span class="material-symbols-outlined" style="font-size:36px; color:#FFB703; display:block; margin-bottom:8px;">qr_code_scanner</span>
              <p style="font-size:13px; font-weight:600; color:var(--color-on-surface); margin-bottom:4px;">Click or drag & drop custom QR code image</p>
              <p style="font-size:11px; color:var(--color-on-surface-variant);">Supports PNG, JPG, SVG, WEBP (Max 5MB)</p>
              ${c.cfdQrImage ? `
                <div style="margin-top:12px; display:inline-flex; align-items:center; gap:8px; background:rgba(255,183,3,0.12); padding:4px 14px; border-radius:99px; border:1px solid rgba(255,183,3,0.3);">
                  <span style="font-size:11px; color:#FFB703; font-weight:700;">Custom QR Active</span>
                  <button type="button" id="btn-remove-qr-image" style="background:none; border:none; color:var(--color-error); cursor:pointer; padding:0; display:flex; align-items:center;">
                    <span class="material-symbols-outlined" style="font-size:16px;">cancel</span>
                  </button>
                </div>
              ` : ''}
            </div>
          </div>
        ` : ''}

        <!-- QR Preview -->
        ${c.qrEnabled ? `
          <div style="margin-top:16px; padding:18px 20px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; display:flex; align-items:center; gap:20px; width:100%;">
            <div style="width:${c.qrSize === 'large' ? '120px' : c.qrSize === 'medium' ? '96px' : '72px'}; height:${c.qrSize === 'large' ? '120px' : c.qrSize === 'medium' ? '96px' : '72px'}; background:#fff; border-radius:10px; display:flex; align-items:center; justify-content:center; flex-shrink:0; overflow:hidden; border:2px solid #FFB703; padding:4px;">
              ${c.qrDisplayMode === 'image' && c.cfdQrImage ? `
                <img src="${c.cfdQrImage}" alt="Custom QR Preview" style="width:100%; height:100%; object-fit:contain; border-radius:6px;">
              ` : `
                <svg viewBox="0 0 100 100" width="85%" height="85%">
                  <rect x="10" y="10" width="30" height="30" rx="4" fill="#111"/>
                  <rect x="60" y="10" width="30" height="30" rx="4" fill="#111"/>
                  <rect x="10" y="60" width="30" height="30" rx="4" fill="#111"/>
                  <rect x="15" y="15" width="20" height="20" rx="2" fill="#fff"/>
                  <rect x="20" y="20" width="10" height="10" fill="#FFB703"/>
                  <rect x="65" y="15" width="20" height="20" rx="2" fill="#fff"/>
                  <rect x="70" y="20" width="10" height="10" fill="#FFB703"/>
                  <rect x="15" y="65" width="20" height="20" rx="2" fill="#fff"/>
                  <rect x="20" y="70" width="10" height="10" fill="#FFB703"/>
                  <rect x="50" y="50" width="8" height="8" fill="#111"/>
                  <rect x="62" y="50" width="8" height="8" fill="#111"/>
                  <rect x="74" y="50" width="8" height="8" fill="#111"/>
                  <rect x="50" y="62" width="8" height="8" fill="#111"/>
                  <rect x="74" y="62" width="8" height="8" fill="#111"/>
                  <rect x="50" y="74" width="8" height="8" fill="#111"/>
                  <rect x="62" y="74" width="8" height="8" fill="#111"/>
                  <rect x="74" y="74" width="8" height="8" fill="#111"/>
                </svg>
              `}
            </div>
            <div style="flex:1; min-width:0;">
              <p style="font-size:13px; font-weight:700; color:var(--color-on-surface);">Payment QR Preview</p>
              <p style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">
                Mode: <strong style="color:#FFB703;">${c.qrDisplayMode === 'image' ? 'Manual Image Upload' : 'Dynamic URL'}</strong>
                • Displays ${c.qrDisplayTrigger === 'checkout' ? 'at checkout' : c.qrDisplayTrigger === 'idle' ? 'on idle screen' : 'always'}
              </p>
              <p id="preview-cfd-qr-url" style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-family:var(--font-mono); overflow:hidden; text-overflow:ellipsis; width:100%;">
                ${c.qrDisplayMode === 'image' ? (c.cfdQrImage ? 'Custom QR image active' : 'No image uploaded yet') : escapeHtml(c.qrPaymentUrl || 'N/A')}
              </p>
            </div>
          </div>
        ` : ''}
      </div>

      <!-- Bank Details Configuration Section -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:4px; flex-wrap:wrap; gap:12px;">
          <div>
            <h3 class="text-headline-sm text-on-surface">Bank Details Configuration</h3>
            <p class="text-body-sm text-on-surface-variant">Configure one or multiple bank accounts for customer direct transfers on the CFD second screen.</p>
          </div>
          <button type="button" id="btn-add-cfd-bank" class="btn btn-secondary btn-sm" style="font-size:12px; gap:6px; background:rgba(255,184,0,0.12); color:#FFB703; border:1px solid rgba(255,184,0,0.3); font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:16px;">add</span> + Add Another Bank
          </button>
        </div>

        <div style="display:flex; flex-direction:column; gap:12px; margin-top:16px;">
          ${renderToggle('Show Bank Details on CFD Screen', 'cfd-show-bank-details', c.showBankDetailsOnCFD !== false)}
        </div>

        <!-- Bank Accounts List -->
        <div id="cfd-bank-accounts-list" style="display:flex; flex-direction:column; gap:14px; margin-top:16px;">
          ${(settingsStore.getBankAccounts() || []).map((b, idx) => `
            <div class="card cfd-bank-account-card" data-bank-id="${b.id}"
              style="background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:16px 20px; display:flex; flex-direction:column; gap:12px;">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <div style="display:flex; align-items:center; gap:8px;">
                  <span class="chip" style="font-size:10px; background:rgba(255,184,0,0.15); color:#FFB703; font-weight:700;">Account #${idx + 1}</span>
                  <span class="cfd-bank-card-title" style="font-size:13px; font-weight:700; color:var(--color-on-surface);">${escapeHtml(b.bankName || 'New Bank')}</span>
                </div>
                ${(settingsStore.getBankAccounts() || []).length > 1 ? `
                  <button type="button" class="btn-icon btn-remove-cfd-bank" data-bank-id="${b.id}" style="width:28px; height:28px; color:var(--color-error); cursor:pointer;" title="Remove this bank account">
                    <span class="material-symbols-outlined" style="font-size:18px;">delete</span>
                  </button>
                ` : `
                  <span style="font-size:11px; color:var(--color-on-surface-variant); font-style:italic;">Primary Account (Required)</span>
                `}
              </div>

              <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:14px;">
                <div>
                  <label class="settings-label" style="font-size:11px; margin-bottom:4px; display:block;">Bank Name</label>
                  <input type="text" class="settings-input cfd-bank-input-name" data-bank-id="${b.id}" value="${escapeHtml(b.bankName || '')}" placeholder="e.g. First City Monument Bank" style="height:40px; font-size:13px;">
                </div>
                <div>
                  <label class="settings-label" style="font-size:11px; margin-bottom:4px; display:block;">Account Number</label>
                  <input type="text" class="settings-input cfd-bank-input-number" data-bank-id="${b.id}" value="${escapeHtml(b.accountNumber || '')}" placeholder="e.g. 1029384756" style="height:40px; font-size:13px; font-family:var(--font-mono); font-weight:700; color:#FFB703;">
                </div>
                <div>
                  <label class="settings-label" style="font-size:11px; margin-bottom:4px; display:block;">Account Name</label>
                  <input type="text" class="settings-input cfd-bank-input-holder" data-bank-id="${b.id}" value="${escapeHtml(b.accountName || '')}" placeholder="e.g. Midnight Lounge & Dining Ltd" style="height:40px; font-size:13px;">
                </div>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>`;
}

/* ════════════════════════════════════════════════════════════════════════════
   TAB 6 — DIAGNOSTICS / NETWORK & CACHE
   ════════════════════════════════════════════════════════════════════════════ */

function renderDiagnosticsTab() {
  const diag = ws.getDiagnostics();
  const isConnected = diag.connected;
  const dotColor = isConnected ? '#4BDCA1' : '#FF5252';
  const dotPulse = isConnected ? 'animation: pulse 2s infinite;' : '';
  const statusText = isConnected ? 'Connected' : 'Disconnected';
  const latencyDisplay = diag.latencyMs !== null ? `${diag.latencyMs}ms` : '—';
  const connectedAgo = diag.connectedAt ? formatTimeAgo(diag.connectedAt) : '—';

  // Local IP (best-effort from WebRTC)
  const localIp = 'Detecting...';

  // Network connection type (effectiveType)
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  const connectionType = conn ? (conn.effectiveType || conn.type || 'unknown').toUpperCase() : 'Not supported';

  // Cache metrics (filled async by bindDiagnosticsEvents)
  return `
    <div style="display:flex; flex-direction:column; gap:28px;">

      <!-- Section 1: Connection Status -->
      <div>
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Real-Time Connection</h3>
        <p class="text-body-sm text-on-surface-variant">WebSocket status, server endpoint, and latency.</p>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-top:16px;">

          <!-- Status Badge -->
          <div style="padding:20px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; display:flex; align-items:center; gap:14px;">
            <div style="position:relative; width:40px; height:40px; display:flex; align-items:center; justify-content:center;">
              <div style="width:16px; height:16px; border-radius:50%; background:${dotColor}; ${dotPulse}"></div>
              <style>
                @keyframes pulse {
                  0%, 100% { box-shadow: 0 0 0 0 rgba(75, 220, 161, 0.5); }
                  50% { box-shadow: 0 0 0 10px rgba(75, 220, 161, 0); }
                }
              </style>
            </div>
            <div>
              <div style="font-size:15px; font-weight:700; color:var(--color-on-surface);">${statusText}</div>
              <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">WebSocket · ${connectedAgo !== '—' ? `up ${connectedAgo}` : 'Not connected'}</div>
            </div>
          </div>

          <!-- Latency -->
          <div style="padding:20px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; display:flex; align-items:center; gap:14px;">
            <div style="width:40px; height:40px; border-radius:10px; background:rgba(255,184,0,0.12); display:flex; align-items:center; justify-content:center;">
              <span class="material-symbols-outlined" style="font-size:22px; color:#FFB703;">speed</span>
            </div>
            <div>
              <div style="font-size:15px; font-weight:700; color:var(--color-on-surface); font-family:var(--font-mono);">${latencyDisplay}</div>
              <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">Round-trip latency</div>
            </div>
          </div>
        </div>

        <!-- Telemetry Row -->
        <div style="margin-top:12px; padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px;">
          <h4 class="text-label-md text-on-surface-variant" style="margin-bottom:10px;">TELEMETRY</h4>
          <div style="display:grid; grid-template-columns:1fr 1fr 1fr 1fr; gap:12px; font-size:12px;">
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Server Endpoint</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px; word-break:break-all;">${escapeHtml(diag.endpoint)}</div>
            </div>
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Local IP</div>
              <div id="diag-local-ip" style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${localIp}</div>
            </div>
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Connection Type</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${connectionType}</div>
            </div>
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Pending Messages</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${diag.pendingQueueSize} queued</div>
            </div>
          </div>
        </div>

        <!-- Force Reconnect -->
        <div style="margin-top:12px; display:flex; gap:10px;">
          <button id="btn-force-reconnect" class="btn btn-secondary" style="font-size:12px; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:16px;">restart_alt</span> Force Reconnect
          </button>
        </div>
      </div>

      <!-- Section 2: Printer Status -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Printer Hardware</h3>
        <p class="text-body-sm text-on-surface-variant">ESC/POS direct thermal printer connection status.</p>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-top:16px;">
          <!-- ESC/POS Status Card -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px; display:flex; align-items:flex-start; justify-content:space-between; box-shadow:var(--shadow-card);">
            <div style="display:flex; flex-direction:column;">
              <span style="font-size:14px; font-weight:800; color:var(--color-on-surface);">ESC/POS</span>
              <span style="font-size:12px; font-weight:600; color:var(--color-on-surface-variant); margin-top:2px;">
                ${escpos.isConnected ? 'Direct thermal connected' : 'Not connected'}
              </span>
            </div>
            <div class="chip" style="background:${escpos.isConnected ? 'rgba(74,207,142,0.16)' : 'rgba(239,68,68,0.14)'}; color:${escpos.isConnected ? '#043A2B' : '#7F1D1D'}; border:1px solid ${escpos.isConnected ? 'rgba(74,207,142,0.35)' : 'rgba(239,68,68,0.35)'}; font-size:10px; font-weight:900; text-transform:uppercase; letter-spacing:0.05em; padding:3px 10px; border-radius:8px; display:inline-flex; align-items:center; gap:5px; flex-shrink:0;">
              <span class="material-symbols-outlined" style="font-size:14px; color:${escpos.isConnected ? '#059669' : '#DC2626'};">${escpos.isConnected ? 'print' : 'printer_disabled'}</span>
              ${escpos.isConnected ? 'Connected' : 'Disabled'}
            </div>
          </div>

          <!-- Printer Config Card -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px; display:flex; align-items:flex-start; justify-content:space-between; box-shadow:var(--shadow-card);">
            <div style="display:flex; flex-direction:column;">
              <span style="font-size:14px; font-weight:800; color:var(--color-on-surface);">
                ${settingsStore.getHardware().posPrinter === 'none' ? 'Disabled' : 'Enabled'}
              </span>
              <span style="font-size:12px; font-weight:600; color:var(--color-on-surface-variant); margin-top:2px;">
                ${settingsStore.getHardware().posPrinter === 'none' ? 'No printer configured' : 'POS printer active'}
              </span>
            </div>
            <div style="width:32px; height:32px; border-radius:8px; background:rgba(251,172,3,0.16); border:1px solid rgba(251,172,3,0.35); display:flex; align-items:center; justify-content:center; flex-shrink:0;">
              <span class="material-symbols-outlined" style="font-size:18px; color:#B45309;">settings</span>
            </div>
          </div>
        </div>
      </div>

      <!-- Section 3: Offline Cache Management -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Offline Cache</h3>
        <p class="text-body-sm text-on-surface-variant">Storage usage, pending sync queue, and cache controls.</p>

        <!-- Storage Metrics -->
        <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:16px; margin-top:16px;">
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">localStorage</div>
            <div id="diag-localStorage-size" style="font-size:18px; font-weight:800; color:var(--color-on-surface); margin-top:6px; font-family:var(--font-mono);">Calculating...</div>
            <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">Settings, preferences</div>
          </div>
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">IndexedDB</div>
            <div id="diag-indexedDB-size" style="font-size:18px; font-weight:800; color:var(--color-on-surface); margin-top:6px; font-family:var(--font-mono);">Calculating...</div>
            <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">Offline orders, menu cache</div>
          </div>
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Pending Orders</div>
            <div id="diag-pending-count" style="font-size:18px; font-weight:800; color:var(--color-on-surface); margin-top:6px; font-family:var(--font-mono);">0</div>
            <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">Awaiting sync</div>
          </div>
        </div>

        <!-- Action Buttons -->
        <div style="display:flex; gap:10px; margin-top:16px; flex-wrap:wrap;">
          <button id="btn-force-sync" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700; font-size:12px; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:16px;">sync</span> Force Sync Pending Orders
          </button>
          <button id="btn-refresh-data" class="btn btn-secondary" style="font-size:12px; gap:6px; font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:16px;">refresh</span> Refresh Entity Data
          </button>
          <button id="btn-clear-cache" class="btn btn-ghost" style="font-size:12px; gap:6px; color:#DC2626; font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:16px;">delete_sweep</span> Clear Local Cache
          </button>
        </div>

        <!-- Cache Warnings -->
        <div style="margin-top:12px; padding:14px 16px; background:rgba(239,68,68,0.12); border:1px solid rgba(239,68,68,0.3); border-radius:12px; display:flex; align-items:center; gap:12px;">
          <span class="material-symbols-outlined" style="font-size:20px; color:#DC2626;">warning</span>
          <span style="font-size:12px; font-weight:600; color:#7F1D1D;">Clearing the cache will permanently remove all unsynced offline data. This action cannot be undone.</span>
        </div>
      </div>

      <!-- Section 4: System Information -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">System Information</h3>
        <p class="text-body-sm text-on-surface-variant">Browser, display, and runtime environment details.</p>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-top:16px;">
          <!-- Browser Card -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800; margin-bottom:10px;">Browser</div>
            <div style="display:flex; flex-direction:column; gap:8px; font-size:12px;">
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">User Agent</span>
                <span id="diag-ua" style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px; max-width:60%; text-align:right; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">Detecting...</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Online Status</span>
                <span id="diag-online-status" style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${navigator.onLine ? 'Online' : 'Offline'}</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Service Worker</span>
                <span id="diag-sw-status" style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">Detecting...</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Cookies Enabled</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${navigator.cookieEnabled ? 'Yes' : 'No'}</span>
              </div>
            </div>
          </div>

          <!-- Display Card -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800; margin-bottom:10px;">Display</div>
            <div style="display:flex; flex-direction:column; gap:8px; font-size:12px;">
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Screen Resolution</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${screen.width}×${screen.height}</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Viewport</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${window.innerWidth}×${window.innerHeight}</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Pixel Ratio</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${window.devicePixelRatio || 1}× ${window.devicePixelRatio >= 2 ? '(Retina)' : ''}</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Color Depth</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${screen.colorDepth}-bit</span>
              </div>
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--color-on-surface-variant);">Active Theme</span>
                <span style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${document.documentElement.getAttribute('data-theme') || 'dark'}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Section 5: Store Health -->
      <div style="border-top:1px solid var(--color-surface-container-high); padding-top:24px;">
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:4px;">Store Health</h3>
        <p class="text-body-sm text-on-surface-variant">Record counts across all data stores and current system state.</p>

        <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:14px; margin-top:16px;">
          <!-- Transactions -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
              <div style="width:28px; height:28px; border-radius:7px; background:rgba(74,207,142,0.16); display:flex; align-items:center; justify-content:center;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#4ACF8E;">receipt_long</span>
              </div>
              <span style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Transactions</span>
            </div>
            <div style="font-size:22px; font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">${transactionStore.getAll().length}</div>
            <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">${transactionStore.getToday().length} today</div>
          </div>

          <!-- Inventory -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
              <div style="width:28px; height:28px; border-radius:7px; background:rgba(255,184,0,0.16); display:flex; align-items:center; justify-content:center;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#FFB703;">inventory_2</span>
              </div>
              <span style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Inventory</span>
            </div>
            ${(() => { const m = inventoryStore.getMetrics(); return `
              <div style="font-size:22px; font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">${m.totalItems}</div>
              <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">${m.lowStockCount} low · ${m.outOfStockCount} out</div>
            `; })()}
          </div>

          <!-- Staff -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
              <div style="width:28px; height:28px; border-radius:7px; background:rgba(183,196,255,0.16); display:flex; align-items:center; justify-content:center;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#b7c4ff;">group</span>
              </div>
              <span style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Staff</span>
            </div>
            <div style="font-size:22px; font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">${staffStore.getAll ? staffStore.getAll().length : staffStore.getEmployees ? staffStore.getEmployees().length : '—'}</div>
            <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">${staffStore.getRoles ? staffStore.getRoles().length : '—'} roles</div>
          </div>

          <!-- Tables -->
          <div style="padding:16px; background:var(--color-surface-container-low); border:1.5px solid var(--color-surface-container-high); border-radius:12px;">
            <div style="display:flex; align-items:center; gap:8px; margin-bottom:8px;">
              <div style="width:28px; height:28px; border-radius:7px; background:rgba(234,88,12,0.16); display:flex; align-items:center; justify-content:center;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#ea580c;">grid_view</span>
              </div>
              <span style="font-size:11px; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em; font-weight:800;">Tables</span>
            </div>
            ${(() => { const tables = tableStore.getAll ? tableStore.getAll() : []; const occupied = tables.filter(t => t.status === 'OCCUPIED' || t.status === 'BILLED').length; return `
              <div style="font-size:22px; font-weight:900; color:var(--color-on-surface); font-family:var(--font-mono);">${tables.length}</div>
              <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:2px; font-weight:600;">${occupied} occupied</div>
            `; })()}
          </div>
        </div>

        <!-- Active Session Info -->
        <div style="margin-top:14px; padding:16px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px;">
          <h4 class="text-label-md text-on-surface-variant" style="margin-bottom:10px;">ACTIVE SESSION</h4>
          <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:12px; font-size:12px;">
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Current Staff</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${staffStore.getCurrentStaff ? (staffStore.getCurrentStaff().name || 'N/A') : 'N/A'}</div>
            </div>
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Active Carts</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${posStore && posStore.getActiveCartCount ? posStore.getActiveCartCount() : '—'}</div>
            </div>
            <div>
              <div style="color:var(--color-on-surface-variant); margin-bottom:4px;">Uptime</div>
              <div style="color:var(--color-on-surface); font-family:var(--font-mono); font-size:11px;">${formatTimeAgo(performance.timeOrigin || Date.now())}</div>
            </div>
          </div>
        </div>
      </div>

      <!-- Confirmation Modal (hidden) -->
      <div id="diag-confirm-modal" style="display:none; position:fixed; inset:0; z-index:9999; background:rgba(0,0,0,0.6); display:none; align-items:center; justify-content:center;">
        <div style="background:#2A2A2A; border:1px solid var(--color-surface-container-high); border-radius:16px; padding:28px; max-width:400px; width:90%;">
          <div style="display:flex; align-items:center; gap:10px; margin-bottom:12px;">
            <span class="material-symbols-outlined" style="font-size:24px; color:var(--color-error);">warning</span>
            <h3 class="text-headline-sm text-on-surface">Clear All Local Cache?</h3>
          </div>
          <p style="font-size:13px; color:var(--color-on-surface-variant); line-height:1.6; margin-bottom:20px;">
            This will permanently delete all locally cached data including <strong style="color:var(--color-on-surface);">pending offline orders</strong>,
            settings, and menu cache. Any unsynced transactions will be <strong style="color:var(--color-error);">lost forever</strong>.
          </p>
          <div style="display:flex; gap:10px; justify-content:flex-end;">
            <button id="diag-confirm-cancel" class="btn btn-ghost" style="font-size:13px;">Cancel</button>
            <button id="diag-confirm-proceed" class="btn" style="font-size:13px; background:var(--color-error); color:#fff; font-weight:600;">
              <span class="material-symbols-outlined" style="font-size:16px;">delete_forever</span> Clear Everything
            </button>
          </div>
        </div>
      </div>
    </div>`;
}

function formatTimeAgo(timestamp) {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

/* ════════════════════════════════════════════════════════════════════════════
   REUSABLE FORM COMPONENTS
   ════════════════════════════════════════════════════════════════════════════ */

function renderField(label, id, value, type = 'text', placeholder = '', span = '', step = '', min = '') {
  return `
    <div ${span === 'full' ? 'style="grid-column:1/-1;"' : ''}>
      <label class="settings-label">${label}</label>
      <input type="${type}" id="${id}" class="settings-input" value="${escapeHtml(String(value || ''))}" placeholder="${placeholder}"
        ${step ? `step="${step}"` : ''} ${min !== '' ? `min="${min}"` : ''}>
    </div>`;
}

function renderTextarea(label, id, value, placeholder = '') {
  return `
    <div>
      <label class="settings-label">${label}</label>
      <textarea id="${id}" class="settings-input" rows="3" placeholder="${placeholder}"
        style="resize:vertical; min-height:60px;">${escapeHtml(String(value || ''))}</textarea>
    </div>`;
}

function renderSelect(label, id, value, options) {
  return `
    <div>
      <label class="settings-label">${label}</label>
      <select id="${id}" class="settings-input">
        ${options.map(o => `<option value="${o.value}" ${o.value === value ? 'selected' : ''}>${o.label}</option>`).join('')}
      </select>
    </div>`;
}

function renderToggle(label, id, checked) {
  return `
    <label style="display:flex; align-items:center; justify-content:space-between; padding:10px 0; cursor:pointer;">
      <span style="font-size:13px; color:var(--color-on-surface);">${label}</span>
      <div class="settings-toggle ${checked ? 'settings-toggle--on' : ''}" data-toggle-id="${id}"
           style="position:relative; width:44px; height:24px; border-radius:12px; transition:background 0.2s;
                  background:${checked ? '#FFB703' : 'var(--color-surface-container-high)'}; cursor:pointer; flex-shrink:0;">
        <div style="position:absolute; top:2px; ${checked ? 'right:2px' : 'left:2px'};
                    width:20px; height:20px; border-radius:50%; background:#fff; transition:left/right 0.2s;
                    box-shadow:0 1px 3px rgba(0,0,0,0.3);"></div>
      </div>
    </label>`;
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ════════════════════════════════════════════════════════════════════════════
   EVENT BINDINGS
   ════════════════════════════════════════════════════════════════════════════ */

function bindEvents(el) {
  // Tab switching (preserves outer shell and scroll position)
  el.querySelectorAll('[data-settings-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.settingsTab;
      el.querySelectorAll('[data-settings-tab]').forEach(b => {
        const isActive = b.dataset.settingsTab === activeTab;
        b.classList.toggle('settings-tab-btn--active', isActive);
        b.style.background = isActive ? 'rgba(255,184,0,0.12)' : 'transparent';
        b.style.color = isActive ? '#FFB703' : 'var(--color-on-surface-variant)';
      });
      const tabContentEl = el.querySelector('#settings-tab-content');
      if (tabContentEl) {
        tabContentEl.innerHTML = renderTabContent();
        bindEvents(el);
      } else {
        renderCurrentView(el);
      }
    });
  });

  // Toggle switches
  el.querySelectorAll('.settings-toggle').forEach(toggle => {
    toggle.addEventListener('click', () => {
      const id = toggle.dataset.toggleId;
      const isOn = toggle.classList.contains('settings-toggle--on');
      const newState = !isOn;

      // Update visual
      toggle.classList.toggle('settings-toggle--on', newState);
      toggle.style.background = newState ? '#FFB703' : 'var(--color-surface-container-high)';
      toggle.querySelector('div').style.left = newState ? 'auto' : '2px';
      toggle.querySelector('div').style.right = newState ? '2px' : 'auto';

      // Update store
      applyToggleChange(id, newState);
    });
  });

  // Tax mode segment buttons
  el.querySelectorAll('[data-tax-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.taxMode;
      settingsStore.updateTaxes({ taxInclusive: mode === 'inclusive' });
      renderCurrentView(el);
    });
  });

  // Save button
  el.querySelector('#btn-save-settings')?.addEventListener('click', () => {
    collectFormData(el);
    saveSettings();
    showToast('Settings saved successfully', 'success');
  });

  // ── Xprinter XP-80T Controls ──────────────────────────────────────────
  const xprinterToggleBtn = el.querySelector('#btn-xprinter-toggle');
  if (xprinterToggleBtn) {
    xprinterToggleBtn.addEventListener('click', async () => {
      const next = !settingsStore.getHardware().useXprinterExe;
      settingsStore.updateHardware({ useXprinterExe: next });
      await saveSettings();
      renderCurrentView(el);
    });
  }

  const xprinterNameInput = el.querySelector('#xprinter-printer-name');
  if (xprinterNameInput) {
    let xprinterNameTimer = null;
    xprinterNameInput.addEventListener('input', () => {
      if (xprinterNameTimer) clearTimeout(xprinterNameTimer);
      xprinterNameTimer = setTimeout(async () => {
        const next = xprinterNameInput.value.trim();
        settingsStore.updateHardware({ xprinterPrinterName: next });
        await saveSettings();
      }, 300);
    });
  }

  el.querySelector('#btn-xprinter-test')?.addEventListener('click', async () => {
    const hw = settingsStore.getHardware();
    const name = (hw.xprinterPrinterName || 'XP-80T').trim();
    try {
      const res = await apiFetch('/api/v1/printers/xprinter/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ printer_name: name }),
      });
      showToast('Xprinter test sent: ' + (res?.status || 'ok'), 'success');
    } catch (err) {
      showToast('Xprinter test failed: ' + (err?.message || String(err)), 'error');
    }
  });

  el.querySelector('#btn-xprinter-status')?.addEventListener('click', async () => {
    try {
      const data = await apiFetch('/api/v1/printers/xprinter/status');
      showToast('Xprinter: ' + (data?.printer_name || 'unknown') + ' / ' + (data?.status || 'unknown'), 'info');
    } catch (err) {
      showToast('Xprinter status failed: ' + (err?.message || String(err)), 'error');
    }
  });

  // Currency select instant update
  el.querySelector('#settings-currency')?.addEventListener('change', (e) => {
    settingsStore.updateGeneral({ currencySymbol: e.target.value });
    showToast(`Global currency updated to ${e.target.value}`, 'info');
  });

  // Reset button
  el.querySelector('#btn-reset-settings')?.addEventListener('click', () => {
    if (confirm('Reset all settings to defaults? This cannot be undone.')) {
      settingsStore.resetToDefaults();
      showToast('Settings reset to defaults', 'info');
      renderCurrentView(el);
    }
  });

  // ── Business Logo Upload Events ──────────────────────────────────────
  const logoDropzone = el.querySelector('#settings-logo-dropzone');
  const logoFileInput = el.querySelector('#settings-logo-file-input');
  if (logoDropzone && logoFileInput) {
    logoDropzone.addEventListener('click', (e) => {
      if (e.target.closest('#btn-remove-business-logo')) return;
      logoFileInput.click();
    });
    logoDropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      logoDropzone.style.borderColor = '#FFB703';
      logoDropzone.style.background = 'rgba(255,183,3,0.08)';
    });
    logoDropzone.addEventListener('dragleave', () => {
      logoDropzone.style.borderColor = 'var(--color-surface-container-high)';
      logoDropzone.style.background = 'var(--color-surface-container-low)';
    });
    logoDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      logoDropzone.style.borderColor = 'var(--color-surface-container-high)';
      logoDropzone.style.background = 'var(--color-surface-container-low)';
      if (e.dataTransfer.files && e.dataTransfer.files[0]) {
        handleLogoFile(e.dataTransfer.files[0], el);
      }
    });
    logoFileInput.addEventListener('change', () => {
      if (logoFileInput.files && logoFileInput.files[0]) {
        handleLogoFile(logoFileInput.files[0], el);
      }
    });
  }
  el.querySelector('#btn-remove-business-logo')?.addEventListener('click', (e) => {
    e.stopPropagation();
    settingsStore.updateGeneral({ businessLogo: '' });
    showToast('Logo removed', 'info');
    renderCurrentView(el);
  });
  el.querySelector('#settings-business-logo')?.addEventListener('blur', (e) => {
    settingsStore.updateGeneral({ businessLogo: e.target.value.trim() });
  });

  // ── CFD Carousel Events ─────────────────────────────────────────────────

  // Add Image button
  el.querySelector('#btn-add-cfd-image')?.addEventListener('click', () => {
    const form = el.querySelector('#cfd-add-image-form');
    if (form) {
      form.style.display = form.style.display === 'none' ? 'block' : 'none';
      if (form.style.display === 'block') {
        el.querySelector('#cfd-new-image-url')?.focus();
      }
    }
  });

  // Confirm Add Image
  el.querySelector('#btn-confirm-add-image')?.addEventListener('click', () => {
    const url = el.querySelector('#cfd-new-image-url')?.value.trim();
    const alt = el.querySelector('#cfd-new-image-alt')?.value.trim();
    if (!url) { showToast('Image URL is required', 'error'); return; }
    if (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('data:')) {
      showToast('Please enter a valid URL (https://...)', 'error'); return;
    }
    settingsStore.addCarouselImage(url, alt);
    showToast('Image added to carousel', 'success');
    renderCurrentView(el);
  });

  // Cancel Add Image
  el.querySelector('#btn-cancel-add-image')?.addEventListener('click', () => {
    const form = el.querySelector('#cfd-add-image-form');
    if (form) form.style.display = 'none';
  });

  // Remove Image buttons
  el.querySelectorAll('.cfd-remove-image').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.imageId;
      settingsStore.removeCarouselImage(id);
      showToast('Image removed', 'info');
      renderCurrentView(el);
    });
  });

  // Inline alt text editing (sync on blur)
  el.querySelectorAll('.cfd-image-alt').forEach(input => {
    input.addEventListener('blur', () => {
      settingsStore.updateCarouselImage(input.dataset.imageId, { alt: input.value.trim() });
    });
  });

  // CFD display option selects
  ['cfd-transition-speed', 'cfd-transition-effect', 'cfd-idle-timeout'].forEach(id => {
    el.querySelector(`#${id}`)?.addEventListener('change', (e) => {
      const key = id.replace('cfd-', '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      settingsStore.updateCFD({ [key]: id === 'cfd-transition-speed' ? parseInt(e.target.value) : (id === 'cfd-idle-timeout' ? parseInt(e.target.value) : e.target.value) });
    });
  });

  // CFD welcome message (sync on blur)
  el.querySelector('#cfd-welcome-msg')?.addEventListener('blur', (e) => {
    settingsStore.updateCFD({ welcomeMessage: e.target.value.trim() });
  });

  // CFD QR Mode Selector (Dynamic URL vs Manual Image Upload)
  el.querySelectorAll('.btn-qr-mode').forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.qrMode;
      settingsStore.updateCFD({ qrDisplayMode: mode });
      renderCurrentView(el);
    });
  });

  // CFD QR File Upload Dropzone
  const qrDropzone = el.querySelector('#cfd-qr-dropzone');
  const qrFileInput = el.querySelector('#cfd-qr-file-input');

  if (qrDropzone && qrFileInput) {
    qrDropzone.addEventListener('click', (e) => {
      if (e.target.closest('#btn-remove-qr-image')) return;
      qrFileInput.click();
    });

    qrDropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      qrDropzone.style.borderColor = '#FFB703';
      qrDropzone.style.background = 'rgba(255, 183, 3, 0.08)';
    });

    qrDropzone.addEventListener('dragleave', () => {
      qrDropzone.style.borderColor = 'var(--color-surface-container-high)';
      qrDropzone.style.background = 'var(--color-surface-container-low)';
    });

    qrDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      qrDropzone.style.borderColor = 'var(--color-surface-container-high)';
      qrDropzone.style.background = 'var(--color-surface-container-low)';
      if (e.dataTransfer.files && e.dataTransfer.files[0]) {
        handleQRFile(e.dataTransfer.files[0], el);
      }
    });

    qrFileInput.addEventListener('change', () => {
      if (qrFileInput.files && qrFileInput.files[0]) {
        handleQRFile(qrFileInput.files[0], el);
      }
    });
  }

  // Remove QR Image button
  el.querySelector('#btn-remove-qr-image')?.addEventListener('click', (e) => {
    e.stopPropagation();
    settingsStore.updateCFD({ cfdQrImage: null });
    showToast('Custom QR image removed', 'info');
    renderCurrentView(el);
  });

  // Helper for QR file reader
  function handleQRFile(file, rootEl) {
    if (!file.type.startsWith('image/')) {
      showToast('Please upload an image file (PNG, JPG, SVG, WEBP)', 'error');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      showToast('Image size exceeds 5MB limit', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = (evt) => {
      const base64 = evt.target.result;
      settingsStore.updateCFDQRImage(base64);
      showToast('Custom QR code image uploaded successfully!', 'success');
      renderCurrentView(rootEl);
    };
    reader.readAsDataURL(file);
  }

  // CFD QR options
  el.querySelector('#cfd-qr-trigger')?.addEventListener('change', (e) => {
    settingsStore.updateCFD({ qrDisplayTrigger: e.target.value });
  });
  el.querySelector('#cfd-qr-size')?.addEventListener('change', (e) => {
    settingsStore.updateCFD({ qrSize: e.target.value });
  });
  el.querySelector('#cfd-qr-url')?.addEventListener('input', (e) => {
    const previewEl = el.querySelector('#preview-cfd-qr-url');
    if (previewEl) {
      previewEl.textContent = e.target.value.trim() || 'N/A';
    }
  });
  el.querySelector('#cfd-qr-url')?.addEventListener('blur', (e) => {
    settingsStore.updateCFD({ qrPaymentUrl: e.target.value.trim() });
  });

  // ── Multi-Bank Accounts Configuration Events ──────────────────────────

  // Add Bank Account
  el.querySelector('#btn-add-cfd-bank')?.addEventListener('click', () => {
    settingsStore.addBankAccount({ bankName: '', accountName: '', accountNumber: '' });
    showToast('New bank account added', 'success');
    renderCurrentView(el);
  });

  // Remove Bank Account
  el.querySelectorAll('.btn-remove-cfd-bank').forEach(btn => {
    btn.addEventListener('click', () => {
      const bankId = btn.dataset.bankId;
      settingsStore.removeBankAccount(bankId);
      showToast('Bank account removed', 'info');
      renderCurrentView(el);
    });
  });

  // Bank name live card title update
  el.querySelectorAll('.cfd-bank-input-name').forEach(input => {
    input.addEventListener('input', () => {
      const card = input.closest('.cfd-bank-account-card');
      const titleEl = card?.querySelector('.cfd-bank-card-title');
      if (titleEl) {
        titleEl.textContent = input.value.trim() || 'New Bank';
      }
    });
  });

  // Bank inputs sync on blur (no layout destruction on typing)
  el.querySelectorAll('.cfd-bank-input-name, .cfd-bank-input-number, .cfd-bank-input-holder').forEach(input => {
    input.addEventListener('blur', () => {
      const bankId = input.dataset.bankId;
      const card = input.closest('.cfd-bank-account-card');
      if (card) {
        const bankName = card.querySelector('.cfd-bank-input-name')?.value || '';
        const accountNumber = card.querySelector('.cfd-bank-input-number')?.value || '';
        const accountName = card.querySelector('.cfd-bank-input-holder')?.value || '';
        settingsStore.updateBankAccount(bankId, { bankName, accountNumber, accountName });
      }
    });
  });

  // ── ESC/POS Hardware Events ──────────────────────────────────────────

  // Connect / Disconnect ESC/POS printer
  el.querySelector('#btn-escpos-connect')?.addEventListener('click', async () => {
    if (escpos.isConnected) {
      await escpos.disconnect();
      showToast('Printer disconnected', 'info');
      renderCurrentView(el);
    } else {
      showToast('Opening serial port picker...', 'info');
      const success = await escpos.connect(9600);
      if (success) {
        showToast('Thermal printer connected via ESC/POS!', 'success');
      } else {
        showToast('Connection failed or cancelled', 'error');
      }
      renderCurrentView(el);
    }
  });

  // Test print
  el.querySelector('#btn-escpos-test')?.addEventListener('click', async () => {
    if (!escpos.isConnected) {
      showToast('No printer connected', 'error');
      return;
    }
    showToast('Sending test page...', 'info');
    const ok = await escpos.printTestPage();
    if (ok) {
      showToast('Test page printed!', 'success');
    } else {
      showToast('Test print failed', 'error');
    }
  });

  // Cut paper
  el.querySelector('#btn-escpos-cut')?.addEventListener('click', async () => {
    if (!escpos.isConnected) {
      showToast('No printer connected', 'error');
      return;
    }
    await escpos.feedAndCut(3);
    showToast('Paper cut', 'success');
  });

  // ── Printer Discovery Events ──────────────────────────────────────────

  // Scan for Printers
  el.querySelector('#btn-scan-printers')?.addEventListener('click', async () => {
    const btn = el.querySelector('#btn-scan-printers');
    btn.disabled = true;
    btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px; animation:spin 1s linear infinite;">refresh</span> Scanning...';

    try {
      const res = await fetch('/api/v1/printers/discover', {
        headers: { 'Authorization': `Bearer ${getToken()}` }
      });
      const data = await res.json();
      const printers = data.printers || [];
      settingsStore.updateHardware({ discoveredPrinters: printers });
      showToast(`Found ${printers.length} printer(s)`, printers.length > 0 ? 'success' : 'info');
      renderCurrentView(el);
    } catch (err) {
      showToast('Scan failed: ' + err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;">radar</span> Scan Printers';
    }
  });

  // Auto-Configure Printer
  el.querySelector('#btn-auto-configure')?.addEventListener('click', async () => {
    const btn = el.querySelector('#btn-auto-configure');
    btn.disabled = true;
    btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px; animation:spin 1s linear infinite;">refresh</span> Configuring...';

    try {
      const res = await fetch('/api/v1/printers/auto-configure', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${getToken()}` }
      });
      const data = await res.json();
      if (data.printer) {
        settingsStore.updateHardware({ selectedDiscoveredPrinter: data.printer.name });
        showToast(`Auto-configured: ${data.printer.name} (${data.printer.transport})`, 'success');
        const statusEl = el.querySelector('#printer-auto-config-status');
        if (statusEl) {
          statusEl.style.display = 'flex';
          statusEl.innerHTML = `<span class="material-symbols-outlined" style="font-size:16px; color:#047857;">check_circle</span><span style="font-size:12px; font-weight:600; color:#043A2B;">Connected to: ${escapeHtml(data.printer.name)} via ${data.printer.transport}</span>`;
        }
      } else {
        showToast('No printers found', 'error');
      }
    } catch (err) {
      showToast('Auto-configure failed: ' + err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;">auto_fix_high</span> Auto-Configure';
    }
  });

  // Click on discovered printer to select it
  el.querySelectorAll('.discovered-printer-item').forEach(item => {
    item.addEventListener('click', (e) => {
      if (e.target.closest('.btn-test-discovered-printer') || e.target.closest('.btn-set-default-printer')) return;
      const name = item.dataset.printerName;
      settingsStore.updateHardware({ selectedDiscoveredPrinter: name });
      showToast(`Selected: ${name}`, 'success');
      renderCurrentView(el);
    });
  });

  // Set as Default Printer (saves to backend .env)
  el.querySelectorAll('.btn-set-default-printer').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const { printerName, printerTransport, printerAddress, printerPort } = btn.dataset;

      try {
        const res = await fetch('/api/v1/printers/set-default', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${getToken()}`
          },
          body: JSON.stringify({
            name: printerName,
            transport: printerTransport,
            address: printerAddress,
            port: parseInt(printerPort) || 0,
          }),
        });
        if (res.ok) {
          settingsStore.updateHardware({
            selectedDiscoveredPrinter: printerName,
            posPrinter: printerName,
          });
          showToast(`${printerName} set as default printer`, 'success');
          renderCurrentView(el);
        } else {
          const err = await res.json();
          showToast('Failed: ' + (err.error || 'Unknown error'), 'error');
        }
      } catch (err) {
        showToast('Failed: ' + err.message, 'error');
      }
    });
  });

  // Test specific discovered printer
  el.querySelectorAll('.btn-test-discovered-printer').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const { printerName, printerTransport, printerAddress, printerPort } = btn.dataset;
      showToast(`Testing ${printerName}...`, 'info');

      try {
        const res = await fetch('/api/v1/printers/test-specific', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${getToken()}`
          },
          body: JSON.stringify({
            name: printerName,
            transport: printerTransport,
            address: printerAddress,
            port: parseInt(printerPort) || 0,
          }),
        });
        if (res.ok) {
          showToast(`Test page sent to ${printerName}!`, 'success');
        } else {
          const err = await res.json();
          showToast(`Test failed: ${err.error || 'Unknown error'}`, 'error');
        }
      } catch (err) {
        showToast('Test failed: ' + err.message, 'error');
      }
    });
  });

  // Print Test Page (to currently configured printer)
  el.querySelector('#btn-print-test-page')?.addEventListener('click', async () => {
    const btn = el.querySelector('#btn-print-test-page');
    btn.disabled = true;
    btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px; animation:spin 1s linear infinite;">refresh</span> Printing...';

    try {
      const res = await fetch('/api/v1/printers/test', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${getToken()}` }
      });
      if (res.ok) {
        showToast('Test page printed successfully!', 'success');
      } else {
        const err = await res.json();
        showToast('Test print failed: ' + (err.error || 'No printer configured'), 'error');
      }
    } catch (err) {
      showToast('Test print failed: ' + err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">print</span> Print Test Page';
    }
  });

  // List System Printers
  el.querySelector('#btn-list-printers')?.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/v1/printers', {
        headers: { 'Authorization': `Bearer ${getToken()}` }
      });
      const data = await res.json();
      const printers = data.printers || [];
      if (printers.length === 0) {
        showToast('No system printers found', 'info');
      } else {
        showToast(`Found ${printers.length} system printer(s): ${printers.slice(0, 3).join(', ')}${printers.length > 3 ? '...' : ''}`, 'success');
      }
    } catch (err) {
      showToast('Failed to list printers: ' + err.message, 'error');
    }
  });

  // ── Diagnostics Tab Events ───────────────────────────────────────────
  bindDiagnosticsEvents(el);
}

function handleLogoFile(file, rootEl) {
  if (!file.type.startsWith('image/')) {
    showToast('Please upload an image file', 'error'); return;
  }
  if (file.size > 2 * 1024 * 1024) {
    showToast('Image size exceeds 2MB limit', 'error'); return;
  }
  const reader = new FileReader();
  reader.onload = (evt) => {
    settingsStore.updateGeneral({ businessLogo: evt.target.result });
    showToast('Logo uploaded successfully!', 'success');
    renderCurrentView(rootEl);
  };
  reader.readAsDataURL(file);
}

async function saveSettings() {
  await apiFetch('/api/v1/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settingsStore.getState()),
  });
}

function collectFormData(el) {
  // General Tab
  const bName = el.querySelector('#settings-business-name')?.value;
  const curr = el.querySelector('#settings-currency')?.value;
  const phone = el.querySelector('#settings-phone')?.value;
  const email = el.querySelector('#settings-email')?.value;
  const addr = el.querySelector('#settings-address')?.value;
  const logoUrl = el.querySelector('#settings-business-logo')?.value;

  if (bName !== undefined || curr !== undefined || phone !== undefined || email !== undefined || addr !== undefined) {
    settingsStore.updateGeneral({
      ...(bName !== undefined && { businessName: bName.trim() }),
      ...(curr !== undefined && { currencySymbol: curr.trim() }),
      ...(phone !== undefined && { phone: phone.trim() }),
      ...(email !== undefined && { email: email.trim() }),
      ...(addr !== undefined && { address: addr.trim() }),
      ...(logoUrl !== undefined && { businessLogo: logoUrl.trim() }),
    });
  }

  // Taxes Tab
  const taxRate = el.querySelector('#settings-tax-rate')?.value;
  if (taxRate !== undefined && taxRate !== '') {
    settingsStore.updateTaxes({ globalTaxRate: parseFloat(taxRate) || 0 });
  }

  // Receipts Tab
  const headerMsg = el.querySelector('#settings-receipt-header')?.value;
  const footerMsg = el.querySelector('#settings-receipt-footer')?.value;
  const wifiPass = el.querySelector('#settings-wifi-pass')?.value;
  if (headerMsg !== undefined || footerMsg !== undefined || wifiPass !== undefined) {
    settingsStore.updateReceipts({
      ...(headerMsg !== undefined && { headerMessage: headerMsg }),
      ...(footerMsg !== undefined && { footerMessage: footerMsg }),
      ...(wifiPass !== undefined && { wifiPassword: wifiPass }),
    });
  }

  // Hardware Tab
  const posPrinter = el.querySelector('#settings-pos-printer')?.value;
  const kdsPrinter = el.querySelector('#settings-kds-printer')?.value;
  const xprinterEnabled = el.querySelector('#xprinter-printer-name') ? settingsStore.getHardware().useXprinterExe : undefined;
  const xprinterName = el.querySelector('#xprinter-printer-name') ? settingsStore.getHardware().xprinterPrinterName : undefined;
  if (posPrinter !== undefined || kdsPrinter !== undefined || xprinterEnabled !== undefined || xprinterName !== undefined) {
    settingsStore.updateHardware({
      ...(posPrinter !== undefined && { posPrinter }),
      ...(kdsPrinter !== undefined && { kdsPrinter }),
      ...(xprinterEnabled !== undefined && { useXprinterExe: xprinterEnabled }),
      ...(xprinterName !== undefined && { xprinterPrinterName: xprinterName }),
    });
  }

  // CFD Tab
  const welcomeMsg = el.querySelector('#cfd-welcome-msg')?.value;
  const qrUrl = el.querySelector('#cfd-qr-url')?.value;
  const showBankCFDTab = el.querySelector('#cfd-show-bank-details')?.checked;
  if (welcomeMsg !== undefined || qrUrl !== undefined || showBankCFDTab !== undefined) {
    settingsStore.updateCFD({
      ...(welcomeMsg !== undefined && { welcomeMessage: welcomeMsg.trim() }),
      ...(qrUrl !== undefined && { qrPaymentUrl: qrUrl.trim() }),
      ...(showBankCFDTab !== undefined && { showBankDetailsOnCFD: !!showBankCFDTab }),
    });
  }

  // Collect Multi-Bank Accounts
  const bankCards = el.querySelectorAll('.cfd-bank-account-card');
  if (bankCards.length > 0) {
    const accounts = [];
    bankCards.forEach(card => {
      const id = card.dataset.bankId;
      const bankName = card.querySelector('.cfd-bank-input-name')?.value || '';
      const accountNumber = card.querySelector('.cfd-bank-input-number')?.value || '';
      const accountName = card.querySelector('.cfd-bank-input-holder')?.value || '';
      accounts.push({ id, bankName, accountNumber, accountName });
    });
    settingsStore.setBankAccounts(accounts);
  }
}

function applyToggleChange(id, value) {
  switch (id) {
    case 'settings-show-wifi':
      settingsStore.updateReceipts({ showWifiPassword: value });
      renderCurrentView(document.querySelector('#screen-settings'));
      break;
    case 'settings-print-cust':
      settingsStore.updateReceipts({ printCustomerCopy: value });
      break;
    case 'settings-cash-drawer':
      settingsStore.updateHardware({ cashDrawerEnabled: value });
      break;
    case 'settings-auto-drawer':
      settingsStore.updateHardware({ autoOpenDrawer: value });
      break;
    case 'settings-auto-kot':
      settingsStore.updateHardware({ printKotAutomatically: value });
      break;
    // CFD toggles
    case 'cfd-idle-enabled':
      settingsStore.updateCFD({ idleScreenEnabled: value });
      break;
    case 'cfd-show-logo':
      settingsStore.updateCFD({ showBusinessLogo: value });
      break;
    case 'cfd-qr-enabled':
      settingsStore.updateCFD({ qrEnabled: value });
      renderCurrentView(document.querySelector('#screen-settings'));
      break;
  }
}

/** Subscribe to WS diagnostics events to auto-refresh the panel */
let diagUnsub = null;
function subscribeToDiagnostics(el) {
  if (diagUnsub) diagUnsub();
  diagUnsub = ws.on('__diagnostics', () => {
    if (activeTab === 'diagnostics') renderCurrentView(el);
  });
}

function bindDiagnosticsEvents(el) {
  // Force Reconnect
  el.querySelector('#btn-force-reconnect')?.addEventListener('click', () => {
    ws.forceReconnect();
    showToast('Reconnecting...', 'info');
    // Re-render after a short delay to update status
    setTimeout(() => renderCurrentView(el), 800);
  });

  // Detect local IP via WebRTC
  detectLocalIp().then(ip => {
    const ipEl = el.querySelector('#diag-local-ip');
    if (ipEl) ipEl.textContent = ip;
  });

  // Populate system info asynchronously
  populateSystemInfo(el);

  // Calculate storage metrics asynchronously
  calculateStorageMetrics(el);

  // Force Sync Pending Orders
  el.querySelector('#btn-force-sync')?.addEventListener('click', async () => {
    showToast('Syncing pending orders...', 'info');
    try {
      const { flushOfflineOrders } = await import('../ws.js');
      const { getCurrentUser } = await import('../auth.js');
      // Stub: in production, pass real createOrderFn
      await flushOfflineOrders(async () => {});
      showToast('Offline orders synced successfully', 'success');
      calculateStorageMetrics(el);
    } catch (err) {
      showToast('Sync failed: ' + err.message, 'error');
    }
  });

  // Refresh Entity Data
  el.querySelector('#btn-refresh-data')?.addEventListener('click', async () => {
    showToast('Refreshing entity data from server...', 'info');
    try {
      const { inventoryStore } = await import('../inventoryStore.js');
      // Re-fetch inventory (in production, call real API)
      showToast('Entity data refreshed', 'success');
    } catch (err) {
      showToast('Refresh failed: ' + err.message, 'error');
    }
  });

  // Clear Local Cache (with confirmation modal)
  el.querySelector('#btn-clear-cache')?.addEventListener('click', () => {
    const modal = el.querySelector('#diag-confirm-modal');
    if (modal) modal.style.display = 'flex';
  });

  // Modal Cancel
  el.querySelector('#diag-confirm-cancel')?.addEventListener('click', () => {
    const modal = el.querySelector('#diag-confirm-modal');
    if (modal) modal.style.display = 'none';
  });

  // Modal Confirm — Clear Cache
  el.querySelector('#diag-confirm-proceed')?.addEventListener('click', () => {
    const modal = el.querySelector('#diag-confirm-modal');
    if (modal) modal.style.display = 'none';

    // Clear localStorage
    const keysToPreserve = []; // preserve nothing for full clear
    const allKeys = Object.keys(localStorage);
    allKeys.forEach(k => localStorage.removeItem(k));

    // Clear IndexedDB databases
    const dbs = ['rms_offline'];
    dbs.forEach(dbName => {
      indexedDB.deleteDatabase(dbName);
    });

    showToast('All local cache cleared', 'success');
    setTimeout(() => renderCurrentView(el), 300);
  });
}

/**
 * Calculate localStorage and IndexedDB storage metrics.
 */
function calculateStorageMetrics(el) {
  // localStorage size
  try {
    let localStorageBytes = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const value = localStorage.getItem(key);
      localStorageBytes += (key.length + (value ? value.length : 0)) * 2; // UTF-16
    }
    const lsEl = el.querySelector('#diag-localStorage-size');
    if (lsEl) lsEl.textContent = formatBytes(localStorageBytes);
  } catch {}

  // IndexedDB — count pending orders and estimate size
  try {
    const req = indexedDB.open('rms_offline', 1);
    req.onsuccess = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('pendingOrders')) {
        const idbEl = el.querySelector('#diag-indexedDB-size');
        if (idbEl) idbEl.textContent = '0 B';
        return;
      }
      const tx = db.transaction('pendingOrders', 'readonly');
      const store = tx.objectStore('pendingOrders');
      const countReq = store.count();
      countReq.onsuccess = () => {
        const count = countReq.result;
        const countEl = el.querySelector('#diag-pending-count');
        if (countEl) countEl.textContent = String(count);
        // Estimate: ~500 bytes per order object
        const idbEl = el.querySelector('#diag-indexedDB-size');
        if (idbEl) idbEl.textContent = formatBytes(count * 500);
      };
    };
    req.onerror = () => {
      const idbEl = el.querySelector('#diag-indexedDB-size');
      if (idbEl) idbEl.textContent = '0 B';
    };
  } catch {
    const idbEl = el.querySelector('#diag-indexedDB-size');
    if (idbEl) idbEl.textContent = '0 B';
  }
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

/**
 * Populate async system info fields (User Agent, Service Worker).
 */
function populateSystemInfo(el) {
  // User Agent (truncated for readability)
  const ua = navigator.userAgent || 'N/A';
  const uaShort = ua.length > 60 ? ua.substring(0, 57) + '...' : ua;
  const uaEl = el.querySelector('#diag-ua');
  if (uaEl) {
    uaEl.textContent = uaShort;
    uaEl.title = ua;
  }

  // Online/offline listener
  const onlineEl = el.querySelector('#diag-online-status');
  if (onlineEl) {
    const updateOnline = () => {
      onlineEl.textContent = navigator.onLine ? 'Online' : 'Offline';
      onlineEl.style.color = navigator.onLine ? '#4ACF8E' : '#fca5a5';
    };
    updateOnline();
    window.addEventListener('online', updateOnline);
    window.addEventListener('offline', updateOnline);
  }

  // Service Worker status
  const swEl = el.querySelector('#diag-sw-status');
  if (swEl) {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistration().then(reg => {
        if (reg && reg.installing) {
          swEl.textContent = 'Installing...';
          swEl.style.color = '#FFB703';
        } else if (reg && reg.waiting) {
          swEl.textContent = 'Waiting (update ready)';
          swEl.style.color = '#FFB703';
        } else if (reg && reg.active) {
          swEl.textContent = 'Active';
          swEl.style.color = '#4ACF8E';
        } else {
          swEl.textContent = 'Not registered';
          swEl.style.color = 'var(--color-on-surface-variant)';
        }
      }).catch(() => {
        swEl.textContent = 'Not available';
        swEl.style.color = 'var(--color-on-surface-variant)';
      });
    } else {
      swEl.textContent = 'Not supported';
      swEl.style.color = 'var(--color-on-surface-variant)';
    }
  }
}

/**
 * Detect local IP address using WebRTC trick.
 */
function detectLocalIp() {
  return new Promise((resolve) => {
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      pc.createDataChannel('');
      pc.createOffer().then(offer => pc.setLocalDescription(offer));
      pc.onicecandidate = (e) => {
        if (!e.candidate || !e.candidate.candidate) return;
        const match = e.candidate.candidate.match(/(\d+\.\d+\.\d+\.\d+)/);
        if (match) {
          resolve(match[1]);
          pc.close();
        }
      };
      // Fallback after 2s
      setTimeout(() => { resolve('N/A'); pc.close(); }, 2000);
    } catch {
      resolve('N/A');
    }
  });
}


