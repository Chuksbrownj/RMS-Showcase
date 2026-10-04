/**
 * screens/cfd.js — Customer Facing Display (CFD)
 * Real-time dual-pane screen displaying promotional marketing, live itemized order sync,
 * Bank Transfer & Scan-to-Pay details, and animated post-payment confirmation.
 */

import { ws } from '../ws.js';
import { settingsStore } from '../settingsStore.js';
import { posStore } from '../posStore.js';
import { formatCurrency } from '../formatCurrency.js';
import { getToken, getWorkspaceId } from '../auth.js';

/**
 * Workspace this display belongs to. The native (Restaurant) second-monitor CFD
 * has no session in its isolated browser profile, so it defaults to RESTAURANT.
 */
function getCfdWorkspace() {
  let w = '';
  try { w = (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || ''; } catch (_) { w = ''; }
  return String(w || 'RESTAURANT').toUpperCase();
}

/** True when the event is untagged, or tagged for this display's workspace. */
function isForThisDisplay(payload) {
  const w = payload && payload.workspace;
  if (!w) return true;
  return String(w).toUpperCase() === getCfdWorkspace();
}

let cartItems = [];
let activeTableId = '12';
let activeOrderNumber = '101';
let activeDiscount = { type: 'percent', value: 0 };
let currentSlideIndex = 0;
let carouselTimer = null;
let unsubscribeSettings = null;
let unsubscribePos = null;
let broadcastChannel = null;
let storageListener = null;

// Screen states: 'IDLE' | 'ACTIVE' | 'SUCCESS'
let cfdState = 'IDLE';
let paymentSuccessData = null;
let successCountdownRemaining = 8;
let successCountdownTimer = null;
let cfdScrollTimer = null;

/* ── Centralized Cart & Order Synchronizer ───────────────────────────────── */

function applyCartUpdate(el, payload) {
  if (!payload) return;
  if (payload.tableId !== undefined) activeTableId = String(payload.tableId);
  if (payload.orderNumber !== undefined) activeOrderNumber = String(payload.orderNumber);
  if (payload.discount !== undefined) activeDiscount = payload.discount;
  cartItems = Array.isArray(payload.items) ? payload.items : (payload.cart || []);

  // If order items were added/modified, exit success state and go to active/idle
  if (cfdState === 'SUCCESS' && cartItems.length > 0) {
    if (successCountdownTimer) clearInterval(successCountdownTimer);
  }

  cfdState = (cartItems.length > 0) ? 'ACTIVE' : 'IDLE';

  const orderArea = el?.querySelector ? el.querySelector('#cfd-order-area') : document.querySelector('#cfd-order-area');
  if (orderArea) {
    orderArea.innerHTML = renderOrderArea();
    bindCfdEvents(el);
    setTimeout(() => manageCfdAutoScroll(el), 100);
  }
}

function manageCfdAutoScroll(el) {
  if (cfdScrollTimer) {
    clearInterval(cfdScrollTimer);
    cfdScrollTimer = null;
  }
  
  const listEl = (el?.querySelector ? el : document).querySelector('#cfd-item-list');
  if (!listEl) return;
  
  if (cartItems.length > 4) {
    let scrollingDown = true;
    let pauseCounter = 0;
    
    cfdScrollTimer = setInterval(() => {
      if (pauseCounter > 0) {
        pauseCounter--;
        return;
      }
      
      if (scrollingDown) {
        listEl.scrollTop += 1; // Smoothly pan down
        
        // If reached bottom
        if (listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - 2) {
          scrollingDown = false;
          pauseCounter = 150; // Pause for ~3 seconds at bottom (150 * 20ms)
        }
      } else {
        // Reset to top instantly
        listEl.scrollTop = 0;
        scrollingDown = true;
        pauseCounter = 100; // Pause at top before scrolling down again
      }
    }, 20); // 50fps
  } else {
    // Reset to top instantly if 4 or fewer items
    listEl.scrollTop = 0;
  }
}

function syncFromPosStore(el) {
  const currentCart = posStore.getCurrentCart() || [];
  const currentTable = posStore.getCurrentTable() || '12';
  const currentOrderNumber = posStore.getCurrentOrderNumber() || 101;
  applyCartUpdate(el, {
    tableId: currentTable,
    orderNumber: currentOrderNumber,
    items: currentCart
  });
}

/* ── Mount ───────────────────────────────────────────────────────────────── */

export function mountCfd(el) {
  if (unsubscribeSettings) unsubscribeSettings();
  if (unsubscribePos) unsubscribePos();
  if (carouselTimer) clearInterval(carouselTimer);
  if (successCountdownTimer) clearInterval(successCountdownTimer);
  if (broadcastChannel) {
    try { broadcastChannel.close(); } catch (_) {}
    broadcastChannel = null;
  }
  if (storageListener && typeof window !== 'undefined') {
    window.removeEventListener('storage', storageListener);
    storageListener = null;
  }

  // Initial Sync from posStore state
  syncFromPosStore(el);

  el.innerHTML = renderCfd();
  startCarousel(el);
  bindCfdEvents(el);

  // Fire auto-scroll immediately on mount so pre-loaded carts scroll without
  // needing a cart change event. The double-setTimeout ensures the browser
  // has fully painted the DOM and computed scroll heights before we measure.
  setTimeout(() => {
    manageCfdAutoScroll(el);
  }, 250);
  
  if (typeof document !== 'undefined') {
    document.title = 'Customer Display';
  }

  // 1. BroadcastChannel for instant same-browser multi-window / multi-tab synchronization
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      broadcastChannel = new BroadcastChannel('rms_cfd_sync');
      broadcastChannel.onmessage = (event) => {
        const { type, payload } = event.data || {};
        if (type === 'CFD_CART_UPDATE' || type === 'CART_UPDATED') {
          if (!isForThisDisplay(payload)) return;
          applyCartUpdate(el, payload);
        } else if (type === 'CFD_PAYMENT_SUCCESS' || type === 'PAYMENT_COMPLETED' || type === 'CHECKOUT_COMPLETE') {
          if (!isForThisDisplay(payload)) return;
          triggerPaymentSuccess(el, payload);
        } else if (type === 'CLEAR_CART') {
          applyCartUpdate(el, { items: [] });
        }
      };
    } catch (e) {
      console.warn('[CFD] BroadcastChannel error:', e);
    }
  }

  // 2. Subscribe to settings store updates
  unsubscribeSettings = settingsStore.subscribe(() => {
    el.innerHTML = renderCfd();
    startCarousel(el);
    bindCfdEvents(el);
  });

  // 3. Remote WebSocket cart updates
  // A standalone CFD window (no session / isolated profile) opens its own
  // unauthenticated type=CFD socket so it still receives live cart updates.
  if (!getToken() && !ws.isConnected) {
    ws.connect({ type: 'CFD' });
  }

  ws.on('CFD_CART_UPDATE', (payload) => {
    if (!isForThisDisplay(payload)) return;
    applyCartUpdate(el, payload);
  });

  // 4. Remote WebSocket Payment Confirmation
  ws.on('CFD_PAYMENT_SUCCESS', (payload) => {
    if (!isForThisDisplay(payload)) return;
    triggerPaymentSuccess(el, payload);
  });

  ws.on('PAYMENT_COMPLETED', (payload) => {
    if (!isForThisDisplay(payload)) return;
    triggerPaymentSuccess(el, payload);
  });
  
  ws.on('CHECKOUT_COMPLETE', (payload) => {
    if (!isForThisDisplay(payload)) return;
    triggerPaymentSuccess(el, payload);
  });
  
  ws.on('CLEAR_CART', (payload) => {
    applyCartUpdate(el, { items: [] });
  });
}

function getTableLabel(tid) {
  const str = String(tid || '');
  if (str.toLowerCase().includes('walk-in-') || str.toLowerCase().includes('takeout')) {
    return 'Takeout';
  }
  return `Table ${escapeHtml(str)}`;
}

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ── Event Binding ───────────────────────────────────────────────────────── */

function bindCfdEvents(el) {
  // Dismiss success screen on click
  const dismissBtn = el.querySelector('#btn-dismiss-success');
  if (dismissBtn) {
    dismissBtn.addEventListener('click', () => {
      resetToIdle(el);
    });
  }

  // Copy account number helpers (supports multiple bank accounts)
  el.querySelectorAll('.btn-cfd-copy-account').forEach(btn => {
    btn.addEventListener('click', () => {
      const accNum = btn.dataset.acc || '';
      if (accNum && navigator.clipboard) {
        navigator.clipboard.writeText(accNum);
        const originalHtml = btn.innerHTML;
        btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:14px; color:#4BDCA1;">check</span> Copied!';
        btn.style.borderColor = '#4BDCA1';
        btn.style.color = '#4BDCA1';
        setTimeout(() => {
          btn.innerHTML = originalHtml;
          btn.style.borderColor = 'rgba(255,255,255,0.2)';
          btn.style.color = '#FFFFFF';
        }, 2000);
      }
    });
  });
}

/* ── Payment Success State Trigger ───────────────────────────────────────── */

function triggerPaymentSuccess(el, payload) {
  if (successCountdownTimer) clearInterval(successCountdownTimer);

  paymentSuccessData = {
    orderNumber: payload?.orderNumber || activeOrderNumber,
    tableId: payload?.tableId || activeTableId,
    total: payload?.total || payload?.amount || 0,
    paymentMethod: payload?.paymentMethod || 'Bank Transfer / Card',
    change: payload?.change || 0,
    time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
  };

  cfdState = 'SUCCESS';
  successCountdownRemaining = 8;

  const orderArea = el.querySelector('#cfd-order-area');
  if (orderArea) {
    orderArea.innerHTML = renderOrderArea();
    bindCfdEvents(el);
  }

  // Start 8-second countdown timer
  successCountdownTimer = setInterval(() => {
    successCountdownRemaining -= 1;
    const countEl = el.querySelector('#cfd-countdown-number');
    const barEl = el.querySelector('#cfd-countdown-bar');
    if (countEl) countEl.textContent = `${successCountdownRemaining}s`;
    if (barEl) barEl.style.width = `${(successCountdownRemaining / 8) * 100}%`;

    if (successCountdownRemaining <= 0) {
      clearInterval(successCountdownTimer);
      resetToIdle(el);
    }
  }, 1000);
}

function resetToIdle(el) {
  if (successCountdownTimer) clearInterval(successCountdownTimer);
  cfdState = 'IDLE';
  cartItems = [];
  paymentSuccessData = null;
  const orderArea = el.querySelector('#cfd-order-area');
  if (orderArea) {
    orderArea.innerHTML = renderOrderArea();
    bindCfdEvents(el);
  }
}

/* ── Carousel Slider ─────────────────────────────────────────────────────── */

function startCarousel(el) {
  if (carouselTimer) clearInterval(carouselTimer);
  const images = settingsStore.getCFDCarouselImages();
  if (images.length <= 1) return;

  const speed = settingsStore.getCFDTransitionSpeed() || 5000;
  carouselTimer = setInterval(() => {
    currentSlideIndex = (currentSlideIndex + 1) % images.length;
    const heroImg = el.querySelector('#cfd-hero-image');
    const heroTitle = el.querySelector('#cfd-hero-title');
    if (heroImg && images[currentSlideIndex]) {
      heroImg.style.opacity = '0';
      setTimeout(() => {
        heroImg.src = images[currentSlideIndex].url;
        if (heroTitle && images[currentSlideIndex].alt) {
          heroTitle.textContent = images[currentSlideIndex].alt;
        }
        heroImg.style.opacity = '1';
      }, 300);
    }
  }, speed);
}

/* ── CFD Shell Renderer ──────────────────────────────────────────────────── */

function renderCfd() {
  const images = settingsStore.getCFDCarouselImages();
  const currentImg = images[currentSlideIndex] || images[0] || {
    url: 'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=1200&auto=format&fit=crop&q=80',
    alt: 'Midnight Dining Experience'
  };
  const welcomeMsg = settingsStore.getCFDWelcomeMessage();
  const businessName = settingsStore.getBusinessName();
  const general = settingsStore.getGeneral();
  const businessLogo = (general.businessLogo || '').trim();
  const cfdConfig = settingsStore.getCFD();
  const showLogo = cfdConfig.showBusinessLogo !== false && businessLogo !== '';

  return `
  <div class="cfd-layout" style="width:100%;height:100%;gap:0;">
    
    <!-- Left Hero & Media Carousel (50%) -->
    <div class="cfd-layout__hero" style="background:var(--color-surface-container-lowest);padding:48px;display:flex;flex-direction:column;justify-content:flex-end;position:relative;overflow:hidden;border:none;">
      <div style="position:absolute;inset:0;z-index:0;">
        <img id="cfd-hero-image" src="${currentImg.url}" style="width:100%;height:100%;object-fit:cover;opacity:1;filter:brightness(0.90);transition:opacity 0.4s ease-in-out;">
        <!-- Soft horizontal edge blend into the right cart pane (seamless flush transition) -->
        <div class="cfd-hero-edge-blend"></div>
        <!-- Targeted bottom gradient to ensure text legibility while keeping images bright, vivid, and colorful -->
        <div style="position:absolute;inset:0;background:linear-gradient(to top, rgba(0, 0, 0, 0.90) 0%, rgba(0, 0, 0, 0.45) 40%, rgba(0, 0, 0, 0.10) 65%, transparent 100%); pointer-events:none;z-index:1;"></div>
      </div>
      
      <div style="position:relative;z-index:1;max-width:540px;margin-bottom:32px;">
        <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
          ${showLogo ? `
          <div style="width:36px;height:36px;border-radius:10px;overflow:hidden;flex-shrink:0;border:1px solid rgba(255,183,3,0.4);backdrop-filter:blur(6px);">
            <img src="${escapeHtml(businessLogo)}" alt="${escapeHtml(businessName)}" style="width:100%;height:100%;object-fit:cover;">
          </div>
          ` : `
          <div style="width:36px;height:36px;border-radius:10px;background:rgba(255,183,3,0.2);display:flex;align-items:center;justify-content:center;border:1px solid rgba(255,183,3,0.4);backdrop-filter:blur(6px);">
            <span class="material-symbols-outlined text-primary" style="font-size:22px;">restaurant</span>
          </div>
          `}
          <span class="text-label-md text-primary" style="letter-spacing:0.12em;text-transform:uppercase;font-weight:700;text-shadow:0 1px 4px rgba(0,0,0,0.8);">${businessName}</span>
        </div>
        <h2 id="cfd-hero-title" class="text-headline-xl text-primary mb-3" style="font-size:40px;line-height:1.15;letter-spacing:-0.02em;text-shadow:0 2px 8px rgba(0,0,0,0.85);">${currentImg.alt || welcomeMsg}</h2>
        <p class="text-body-md" style="font-size:15px;line-height:1.5;color:rgba(255,255,255,0.85);text-shadow:0 1px 4px rgba(0,0,0,0.8);">${welcomeMsg}</p>
      </div>
    </div>
    
    <!-- Right Dynamic Order & Payment Area (50%) -->
    <div class="cfd-layout__order" id="cfd-order-area" style="border:none;border-left:none;">
      ${renderOrderArea()}
    </div>
  </div>`;
}

/* ── Dynamic Order Panel Renderer ────────────────────────────────────────── */

function renderOrderArea() {
  if (cfdState === 'SUCCESS' && paymentSuccessData) {
    return renderSuccessState();
  }

  if (cfdState === 'IDLE' || cartItems.length === 0) {
    return renderIdleState();
  }

  return renderActiveOrderState();
}

/* ── State 1: Idle Screen ────────────────────────────────────────────────── */

function renderIdleState() {
  const businessName = settingsStore.getBusinessName();
  const general = settingsStore.getGeneral();
  const businessLogo = (general.businessLogo || '').trim();
  const cfdConfig = settingsStore.getCFD();
  const showLogo = cfdConfig.showBusinessLogo !== false && businessLogo !== '';

  return `
    <div class="empty-state cfd-fade-in" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:48px 32px;text-align:center;">
      ${showLogo ? `
      <div style="width:96px;height:96px;border-radius:50%;overflow:hidden;margin-bottom:24px;box-shadow:0 0 30px rgba(255,183,3,0.15);border:2px solid rgba(255,183,3,0.3);">
        <img src="${escapeHtml(businessLogo)}" alt="${escapeHtml(businessName)}" style="width:100%;height:100%;object-fit:cover;">
      </div>
      ` : `
      <div style="width:96px;height:96px;border-radius:50%;background:rgba(255,183,3,0.08);border:1px solid rgba(255,183,3,0.25);display:flex;align-items:center;justify-content:center;margin-bottom:24px;box-shadow:0 0 30px rgba(255,183,3,0.1);">
        <span class="material-symbols-outlined text-primary" style="font-size:52px;">restaurant_menu</span>
      </div>
      `}
      


      <h3 class="text-headline-lg text-on-background" style="font-size:26px;margin-bottom:10px;">Welcome to ${businessName}</h3>
      <p class="text-body-md text-on-surface-variant" style="max-width:360px;font-size:14px;line-height:1.6;">
        Your order items, bill breakdown, and instant scan-to-pay options will appear here in real-time as your waiter enters them.
      </p>
    </div>
  `;
}

/* ── State 2: Active Order & Payment Screen ──────────────────────────────── */

function renderActiveOrderState() {
  const taxRate = settingsStore.getTaxRate();
  const taxInclusive = settingsStore.isTaxInclusive();
  const businessName = settingsStore.getBusinessName();
  const cfdConfig = settingsStore.getCFD();
  const bankAccounts = settingsStore.getBankAccounts();
  const showBankDetails = cfdConfig.showBankDetailsOnCFD !== false;

  const subtotal = cartItems.reduce((sum, c) => {
    const p = c.item ? (c.item.sellingPrice || c.item.price || 0) : (c.price || 0);
    const q = c.qty || c.quantity || 1;
    return sum + (p * q);
  }, 0);

  let discountAmount = 0;
  if (activeDiscount && activeDiscount.value > 0) {
    discountAmount = activeDiscount.type === 'percent'
      ? (subtotal * (activeDiscount.value / 100))
      : activeDiscount.value;
  }

  const taxableSubtotal = Math.max(0, subtotal - discountAmount);
  const tax = taxInclusive ? 0 : (taxableSubtotal * (taxRate / 100));
  const total = taxableSubtotal + tax;

  return `
    <div class="cfd-fade-in" style="display:flex;flex-direction:column;height:100%;overflow:hidden;">
      
      <!-- Order Header -->
      <div style="padding:22px 28px;border-bottom:1px solid rgba(81,69,50,0.25);background:var(--color-surface-container-high);display:flex;justify-content:space-between;align-items:center;">
        <div>
          <div style="display:flex;align-items:center;gap:10px;">
            <h3 class="text-headline-lg text-on-background" style="font-size:20px;">Order Summary</h3>
            <span class="chip" style="background:rgba(255,183,3,0.15);color:#FFB703;border:1px solid rgba(255,183,3,0.3);font-family:var(--font-mono);font-weight:700;">#${activeOrderNumber}</span>
          </div>
          <p class="text-body-sm text-on-surface-variant mt-1" style="font-size:12px;">${getTableLabel(activeTableId)} • ${escapeHtml(businessName)}</p>
        </div>
        <span class="chip" style="background:var(--color-surface-container-highest);font-size:12px;font-weight:600;color:var(--color-on-surface);">
          ${cartItems.length} ${cartItems.length === 1 ? 'Item' : 'Items'}
        </span>
      </div>
      
      <!-- Itemized Scrollable List (Constrained to force overflow > 3 items) -->
      <div id="cfd-item-list" class="staff-scroll" style="flex:0 0 250px;max-height:250px;overflow-y:auto;padding:16px 28px;display:flex;flex-direction:column;gap:10px;scroll-behavior:auto;">
        ${cartItems.map((c) => {
          const item = c.item || c;
          const name = item.name || 'Item';
          const price = item.sellingPrice || item.price || 0;
          const qty = c.qty || c.quantity || 1;
          const lineTotal = price * qty;
          return `
            <div style="background:var(--color-surface);padding:12px 16px;border-radius:12px;border:1px solid rgba(81,69,50,0.2);display:flex;justify-content:space-between;align-items:center;">
              <div style="display:flex;gap:12px;align-items:center;">
                <div style="width:34px;height:34px;background:rgba(255,183,3,0.12);color:#FFB703;border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;border:1px solid rgba(255,183,3,0.25);flex-shrink:0;">
                  ${qty}x
                </div>
                <div>
                  <h4 class="text-headline-sm text-on-background" style="font-size:14px;margin-bottom:2px;font-weight:600;">${escapeHtml(name)}</h4>
                  ${c.notes ? `<p class="text-label-md text-tertiary-fixed-dim" style="font-style:italic;font-size:11px;">Note: ${escapeHtml(c.notes)}</p>` : ''}
                </div>
              </div>
              <div class="text-right">
                <span class="text-price text-primary font-bold block" style="font-size:15px;">${formatCurrency(lineTotal)}</span>
              </div>
            </div>
          `;
        }).join('')}
      </div>
      
      <!-- Payment Details, Bank Transfer & QR Card -->
      <div style="margin-top:auto;background:var(--color-surface-container-highest);padding:18px 28px;border-top:1px solid rgba(81,69,50,0.3);box-shadow:0 -10px 30px rgba(0,0,0,0.25);display:flex;flex-direction:column;gap:14px;">
        
        <!-- Totals Breakdown -->
        <div>
          <div style="display:flex;justify-content:space-between;margin-bottom:3px;" class="text-body-sm text-on-surface-variant">
            <span>Subtotal</span>
            <span style="font-family:var(--font-mono);font-size:13px;">${formatCurrency(subtotal)}</span>
          </div>

          ${discountAmount > 0 ? `
          <div style="display:flex;justify-content:space-between;margin-bottom:3px;color:#4BDCA1;" class="text-body-sm">
            <span>Discount (${activeDiscount.type === 'percent' ? `${activeDiscount.value}%` : 'Flat'})</span>
            <span style="font-family:var(--font-mono);font-weight:700;font-size:13px;">-${formatCurrency(discountAmount)}</span>
          </div>
          ` : ''}

          ${taxRate > 0 ? `
          <div style="display:flex;justify-content:space-between;margin-bottom:6px;" class="text-body-sm text-on-surface-variant">
            <span>VAT ${taxInclusive ? '(Inclusive)' : `(${taxRate}%)`}</span>
            <span style="font-family:var(--font-mono);font-size:13px;">${formatCurrency(tax)}</span>
          </div>
          ` : ''}
          
          <div style="height:1px;width:100%;background:rgba(81,69,50,0.3);margin:6px 0;"></div>
          
          <div style="display:flex;justify-content:space-between;align-items:baseline;">
            <span class="text-headline-lg text-on-background" style="font-size:17px;font-weight:700;">Total Due</span>
            <span class="text-headline-xl text-primary" style="font-weight:800;font-size:26px;color:#FFB703;">${formatCurrency(total)}</span>
          </div>
        </div>

        <!-- Enlarged Bank Transfer & QR Box -->
        <div style="display:flex;align-items:center;gap:20px;background:#181818;padding:16px 20px;border-radius:14px;border:1px solid rgba(255,183,3,0.35);box-shadow:0 8px 24px rgba(0,0,0,0.35);">
          
          <!-- High-Visibility QR Code Container (148px / w-40 h-40) -->
          <div style="width:148px;height:148px;background:white;border-radius:12px;padding:6px;display:flex;align-items:center;justify-content:center;flex-shrink:0;box-shadow:0 6px 20px rgba(0,0,0,0.4);border:3px solid #FFB703;overflow:hidden;">
            ${cfdConfig.qrDisplayMode === 'image' && cfdConfig.cfdQrImage ? `
              <img src="${cfdConfig.cfdQrImage}" alt="Payment QR" style="width:100%;height:100%;object-fit:contain;border-radius:6px;">
            ` : renderQRCodeSVG()}
          </div>

          <!-- Prominent Multi-Bank Accounts Stack -->
          ${showBankDetails && bankAccounts.length > 0 ? `
          <div class="staff-scroll" style="flex:1;min-width:0;display:flex;flex-direction:column;gap:8px;padding-right:4px;">
            <div style="display:flex;align-items:center;gap:6px;">
              <span class="material-symbols-outlined" style="font-size:18px;color:#FFB703;">account_balance</span>
              <span style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#FFB703;">
                ${bankAccounts.length > 1 ? 'Direct Transfer Accounts' : 'Direct Bank Transfer'}
              </span>
            </div>

            ${bankAccounts.map((b, idx) => `
              <div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,183,3,0.25);border-radius:10px;padding:8px 12px;display:flex;flex-direction:column;gap:4px;">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <span style="font-size:14px;font-weight:800;color:#FFFFFF;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                    ${escapeHtml(b.bankName || 'Bank Transfer')}
                  </span>
                  ${bankAccounts.length > 1 ? `
                    <span class="chip" style="font-size:9px;padding:1px 6px;background:rgba(255,183,3,0.15);color:#FFB703;font-weight:700;">Account #${idx + 1}</span>
                  ` : ''}
                </div>

                <!-- Prominent Account Number with Copy -->
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;background:rgba(255,183,3,0.12);border:1px solid rgba(255,183,3,0.35);padding:6px 12px;border-radius:8px;">
                  <span style="font-family:var(--font-mono);font-size:20px;font-weight:800;color:#FFB703;letter-spacing:0.08em;line-height:1;">
                    ${escapeHtml(b.accountNumber || '0123456789')}
                  </span>
                  <button type="button" class="btn-cfd-copy-account" data-acc="${escapeHtml(b.accountNumber || '')}" style="background:rgba(255,255,255,0.12);border:1px solid rgba(255,255,255,0.2);cursor:pointer;padding:4px 10px;color:#FFFFFF;font-size:11px;font-weight:700;display:flex;align-items:center;gap:3px;border-radius:6px;transition:all 0.15s;white-space:nowrap;">
                    <span class="material-symbols-outlined" style="font-size:14px;">content_copy</span> Copy
                  </button>
                </div>

                <div style="font-size:11px;color:var(--color-on-surface-variant);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                  Account Name: <span style="color:#FFFFFF;font-weight:700;">${escapeHtml(b.accountName || businessName)}</span>
                </div>
              </div>
            `).join('')}
          </div>
          ` : `
          <div style="flex:1;display:flex;flex-direction:column;gap:6px;">
            <div style="font-size:17px;font-weight:800;color:#FFFFFF;line-height:1.25;">
              Scan to Pay Digitally
            </div>
            <p style="font-size:13px;color:var(--color-on-surface-variant);line-height:1.5;">
              Point your smartphone banking app or camera at the QR code to instantly settle order <strong style="color:#FFB703;">#${activeOrderNumber}</strong>.
            </p>
          </div>
          `}
        </div>
        
        <!-- Trust Badge -->
        <div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--color-on-surface-variant);">
          <span style="display:flex;align-items:center;gap:5px;">
            <span class="material-symbols-outlined" style="font-size:15px;color:#4BDCA1;">verified_user</span> Encrypted & PCI-Compliant Transfer
          </span>
          <span style="font-family:var(--font-mono);font-size:11px;opacity:0.8;font-weight:600;">REF: ORD-${activeOrderNumber}</span>
        </div>
      </div>
    </div>
  `;
}

/* ── State 3: Payment Success Celebration Screen ─────────────────────────── */

function renderSuccessState() {
  const businessName = settingsStore.getBusinessName();
  const d = paymentSuccessData || { orderNumber: activeOrderNumber, tableId: activeTableId, total: 0, time: 'Just now' };

  return `
    <div class="empty-state cfd-fade-in" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:40px 32px;text-align:center;position:relative;">
      
      <!-- Animated Checkmark Circle -->
      <div class="cfd-success-badge" style="width:110px;height:110px;border-radius:50%;background:rgba(75,220,161,0.15);border:2px solid #4BDCA1;display:flex;align-items:center;justify-content:center;margin-bottom:24px;">
        <span class="material-symbols-outlined cfd-success-icon" style="font-size:64px;color:#4BDCA1;">check_circle</span>
      </div>

      <div style="display:inline-flex;align-items:center;gap:8px;padding:6px 16px;background:rgba(75,220,161,0.12);border-radius:99px;margin-bottom:14px;border:1px solid rgba(75,220,161,0.3);">
        <span style="width:8px;height:8px;border-radius:50%;background:#4BDCA1;box-shadow:0 0 6px #4BDCA1;"></span>
        <span style="font-family:var(--font-mono);font-size:13px;font-weight:700;color:#4BDCA1;">Payment Confirmed</span>
      </div>

      <h3 class="text-headline-lg text-on-background" style="font-size:28px;margin-bottom:8px;font-weight:700;">
        Thank You for Dining with Us!
      </h3>
      
      <p class="text-body-md text-on-surface-variant" style="max-width:380px;font-size:14px;margin-bottom:24px;">
        Your payment has been successfully recorded for ${getTableLabel(d.tableId)}. We hope you enjoyed your time at ${businessName}.
      </p>

      <!-- Transaction Confirmation Card -->
      <div style="background:var(--color-surface);border:1px solid var(--color-surface-container-high);border-radius:16px;padding:18px 24px;width:100%;max-width:360px;margin-bottom:24px;text-align:left;">
        <div style="display:flex;justify-content:space-between;margin-bottom:8px;font-size:13px;color:var(--color-on-surface-variant);">
          <span>Order Number:</span>
          <span style="font-family:var(--font-mono);font-weight:700;color:var(--color-on-surface);">#${d.orderNumber}</span>
        </div>
        <div style="display:flex;justify-content:space-between;margin-bottom:8px;font-size:13px;color:var(--color-on-surface-variant);">
          <span>Payment Method:</span>
          <span style="font-weight:600;color:var(--color-on-surface);">${d.paymentMethod}</span>
        </div>
        <div style="height:1px;background:var(--color-surface-container-high);margin:8px 0;"></div>
        <div style="display:flex;justify-content:space-between;align-items:baseline;">
          <span style="font-size:14px;font-weight:700;color:var(--color-on-surface);">Amount Paid:</span>
          <span style="font-size:20px;font-weight:800;color:#4BDCA1;font-family:var(--font-mono);">${formatCurrency(d.total)}</span>
        </div>
      </div>

      <!-- Auto Reset Countdown Bar -->
      <div style="width:100%;max-width:360px;display:flex;flex-direction:column;gap:6px;">
        <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--color-on-surface-variant);">
          <span>Auto-resetting to welcome screen</span>
          <span id="cfd-countdown-number" style="font-family:var(--font-mono);font-weight:700;color:#FFB703;">${successCountdownRemaining}s</span>
        </div>
        <div style="height:4px;width:100%;background:var(--color-surface-container-high);border-radius:99px;overflow:hidden;">
          <div id="cfd-countdown-bar" style="height:100%;width:100%;background:#FFB703;transition:width 1s linear;"></div>
        </div>
      </div>

      <button id="btn-dismiss-success" class="btn btn-secondary btn-sm" style="margin-top:18px;border-radius:99px;font-size:11px;padding:6px 16px;">
        Return to Welcome Screen Now
      </button>
    </div>
  `;
}

/* ── Styled SVG QR Code Generator ────────────────────────────────────────── */

function renderQRCodeSVG() {
  return `
    <svg viewBox="0 0 100 100" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg">
      <rect width="100" height="100" fill="#FFFFFF"/>
      <!-- Top Left Finder Pattern -->
      <rect x="10" y="10" width="28" height="28" rx="4" fill="#121212"/>
      <rect x="16" y="16" width="16" height="16" rx="2" fill="#FFFFFF"/>
      <rect x="20" y="20" width="8" height="8" rx="1" fill="#FFB703"/>
      <!-- Top Right Finder Pattern -->
      <rect x="62" y="10" width="28" height="28" rx="4" fill="#121212"/>
      <rect x="68" y="16" width="16" height="16" rx="2" fill="#FFFFFF"/>
      <rect x="72" y="20" width="8" height="8" rx="1" fill="#FFB703"/>
      <!-- Bottom Left Finder Pattern -->
      <rect x="10" y="62" width="28" height="28" rx="4" fill="#121212"/>
      <rect x="16" y="68" width="16" height="16" rx="2" fill="#FFFFFF"/>
      <rect x="20" y="72" width="8" height="8" rx="1" fill="#FFB703"/>
      <!-- Data Matrices & Modules -->
      <rect x="44" y="12" width="6" height="6" fill="#121212"/>
      <rect x="52" y="18" width="6" height="6" fill="#121212"/>
      <rect x="44" y="26" width="6" height="6" fill="#121212"/>
      <rect x="12" y="44" width="6" height="6" fill="#121212"/>
      <rect x="24" y="48" width="6" height="6" fill="#121212"/>
      <rect x="36" y="44" width="6" height="6" fill="#121212"/>
      <rect x="46" y="44" width="8" height="8" rx="1" fill="#FFB703"/>
      <rect x="58" y="44" width="6" height="6" fill="#121212"/>
      <rect x="68" y="48" width="6" height="6" fill="#121212"/>
      <rect x="80" y="44" width="6" height="6" fill="#121212"/>
      <rect x="44" y="56" width="6" height="6" fill="#121212"/>
      <rect x="54" y="62" width="6" height="6" fill="#121212"/>
      <rect x="44" y="74" width="6" height="6" fill="#121212"/>
      <rect x="64" y="66" width="6" height="6" fill="#121212"/>
      <rect x="76" y="72" width="6" height="6" fill="#121212"/>
      <rect x="68" y="82" width="6" height="6" fill="#121212"/>
      <rect x="80" y="82" width="6" height="6" fill="#121212"/>
    </svg>
  `;
}
