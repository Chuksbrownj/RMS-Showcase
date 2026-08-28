/**
 * screens/cfd.js — Customer Facing Display (CFD)
 * Subscribes to WS for CFD_CART_UPDATE events and syncs with settingsStore.
 */

import { ws } from '../ws.js';
import { settingsStore } from '../settingsStore.js';
import { posStore } from '../posStore.js';
import { formatCurrency } from '../formatCurrency.js';

let cartItems = [];
let activeTableId = '12';
let activeOrderNumber = '101';
let currentSlideIndex = 0;
let carouselTimer = null;
let unsubscribeSettings = null;

export function mountCfd(el) {
  if (unsubscribeSettings) unsubscribeSettings();
  if (carouselTimer) clearInterval(carouselTimer);

  // Initialize with posStore current cart if available
  cartItems = posStore.getCurrentCart() || [];
  activeTableId = posStore.getCurrentTable() || '12';
  activeOrderNumber = String(posStore.getCurrentOrderNumber() || 101);

  el.innerHTML = renderCfd();
  startCarousel(el);

  // Subscribe to settings store updates
  unsubscribeSettings = settingsStore.subscribe(() => {
    el.innerHTML = renderCfd();
    startCarousel(el);
  });

  // Listen for real-time WebSocket cart updates
  ws.on('CFD_CART_UPDATE', (payload) => {
    if (!payload) return;
    if (payload.tableId) activeTableId = String(payload.tableId);
    if (payload.orderNumber) activeOrderNumber = String(payload.orderNumber);
    cartItems = Array.isArray(payload.items) ? payload.items : (payload.cart || []);

    const orderArea = el.querySelector('#cfd-order-area');
    if (orderArea) orderArea.innerHTML = renderOrderArea();
  });
}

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
        heroImg.style.opacity = '0.8';
      }, 300);
    }
  }, speed);
}

function renderCfd() {
  const images = settingsStore.getCFDCarouselImages();
  const currentImg = images[currentSlideIndex] || images[0] || {
    url: 'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=1200&auto=format&fit=crop&q=80',
    alt: 'Midnight Service Dining'
  };
  const welcomeMsg = settingsStore.getCFDWelcomeMessage();
  const businessName = settingsStore.getBusinessName();

  return `
  <div class="cfd-layout" style="height:100vh;margin-top:-64px;padding-top:64px;">
    <!-- Left Hero & Media Carousel -->
    <div class="cfd-layout__hero" style="background:var(--color-surface-container-lowest);padding:48px;display:flex;flex-direction:column;justify-content:flex-end;position:relative;overflow:hidden;">
      <div style="position:absolute;inset:0;z-index:0;">
        <img id="cfd-hero-image" src="${currentImg.url}" style="width:100%;height:100%;object-fit:cover;opacity:0.8;mix-blend-mode:luminosity;transition:opacity 0.4s ease-in-out;">
        <div style="position:absolute;inset:0;background:linear-gradient(to top,var(--color-background) 0%,rgba(19,19,19,0.6) 50%,transparent 100%);"></div>
        <div style="position:absolute;inset:0;background:linear-gradient(to right,rgba(19,19,19,0.3) 0%,rgba(19,19,19,0.9) 100%);"></div>
      </div>
      <div style="position:relative;z-index:1;max-width:520px;margin-bottom:32px;">
        <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
          <span class="material-symbols-outlined text-primary" style="font-size:32px;">restaurant_menu</span>
          <span class="text-label-md text-primary" style="letter-spacing:0.1em;text-transform:uppercase;font-weight:700;">${businessName}</span>
        </div>
        <h2 id="cfd-hero-title" class="text-headline-xl text-primary mb-4 drop-shadow-md" style="font-size:42px;line-height:1.15;">${currentImg.alt || welcomeMsg}</h2>
        <p class="text-body-md text-on-surface-variant" style="font-size:16px;">${welcomeMsg}</p>
      </div>
    </div>
    
    <!-- Right Order Summary -->
    <div class="cfd-layout__order" style="background:var(--color-surface-container);display:flex;flex-direction:column;" id="cfd-order-area">
      ${renderOrderArea()}
    </div>
  </div>`;
}

function renderOrderArea() {
  const taxRate = settingsStore.getTaxRate();
  const taxInclusive = settingsStore.isTaxInclusive();
  const currency = settingsStore.getCurrencySymbol();
  const businessName = settingsStore.getBusinessName();
  const cfdConfig = settingsStore.getCFD();

  const subtotal = cartItems.reduce((sum, c) => {
    const p = c.item ? (c.item.sellingPrice || c.item.price || 0) : (c.price || 0);
    const q = c.qty || c.quantity || 1;
    return sum + (p * q);
  }, 0);

  const tax = taxInclusive ? 0 : (subtotal * (taxRate / 100));
  const total = subtotal + tax;

  if (cartItems.length === 0) {
    return `
      <div class="empty-state" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:48px;text-align:center;">
        <div style="width:80px;height:80px;border-radius:50%;background:var(--color-surface-container-high);display:flex;align-items:center;justify-content:center;margin-bottom:20px;border:1px solid var(--color-outline-variant);">
          <span class="material-symbols-outlined text-primary" style="font-size:44px;">point_of_sale</span>
        </div>
        <h3 class="text-headline-lg text-on-background" style="margin-bottom:8px;">Welcome to Table ${activeTableId}</h3>
        <p class="text-body-md text-on-surface-variant" style="max-width:320px;">Your order items and bill summary will appear here in real-time as they are added.</p>
      </div>
    `;
  }

  return `
    <div style="padding:28px 32px;border-bottom:1px solid rgba(81,69,50,0.2);background:var(--color-surface-container-high);">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <h3 class="text-headline-lg text-on-background">Order Summary</h3>
        <span class="chip" style="background:var(--color-surface-variant);border:1px solid rgba(81,69,50,0.5);font-family:var(--font-mono);font-weight:700;">#${activeOrderNumber}</span>
      </div>
      <p class="text-body-sm text-on-surface-variant">Table ${activeTableId} • ${businessName}</p>
    </div>
    
    <div style="flex:1;overflow-y:auto;padding:24px 32px;display:flex;flex-direction:column;gap:12px;">
      ${cartItems.map((c) => {
        const item = c.item || c;
        const name = item.name || 'Item';
        const price = item.sellingPrice || item.price || 0;
        const qty = c.qty || c.quantity || 1;
        const lineTotal = price * qty;
        return `
          <div style="background:var(--color-surface);padding:14px 16px;border-radius:14px;border:1px solid rgba(81,69,50,0.2);display:flex;justify-content:space-between;align-items:center;">
            <div style="display:flex;gap:14px;align-items:center;">
              <div style="width:40px;height:40px;background:var(--color-surface-variant);border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:16px;border:1px solid rgba(81,69,50,0.3);flex-shrink:0;">
                ${qty}
              </div>
              <div>
                <h4 class="text-headline-sm text-on-background" style="font-size:15px;margin-bottom:2px;">${name}</h4>
                ${c.notes ? `<p class="text-label-md text-tertiary-fixed-dim" style="font-style:italic;">${c.notes}</p>` : ''}
              </div>
            </div>
            <div class="text-right">
              <span class="text-price text-primary block" style="font-size:16px;">${formatCurrency(lineTotal)}</span>
            </div>
          </div>
        `;
      }).join('')}
    </div>
    
    <div style="background:var(--color-surface-container-highest);padding:24px 32px;border-top:1px solid rgba(81,69,50,0.3);box-shadow:0 -10px 40px rgba(0,0,0,0.2);">
      <div style="display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:20px;">
        <div style="flex:1;padding-right:24px;">
          <div style="display:flex;justify-content:space-between;margin-bottom:6px;" class="text-body-sm text-on-surface-variant">
            <span>Subtotal</span><span>${formatCurrency(subtotal)}</span>
          </div>
          <div style="display:flex;justify-content:space-between;margin-bottom:12px;" class="text-body-sm text-on-surface-variant">
            <span>Tax ${taxInclusive ? '(Inclusive)' : `(${taxRate}%)`}</span><span>${formatCurrency(tax)}</span>
          </div>
          <div style="height:1px;width:100%;background:rgba(81,69,50,0.3);margin:12px 0;"></div>
          <div style="display:flex;justify-content:space-between;align-items:baseline;">
            <span class="text-headline-lg text-on-background">Total</span>
            <span class="text-headline-xl text-primary" style="font-weight:700;">${formatCurrency(total)}</span>
          </div>
        </div>
        
        ${cfdConfig.qrEnabled ? `
        <!-- Dynamic Payment QR -->
        <div style="width:130px;height:130px;background:white;border-radius:12px;padding:6px;display:flex;flex-direction:column;align-items:center;justify-content:center;box-shadow:var(--shadow-modal);border:3px solid var(--color-primary);">
          <div style="width:100%;height:100%;border:1px solid #e5e7eb;border-radius:4px;display:flex;align-items:center;justify-content:center;background:#f9fafb;overflow:hidden;">
            <div style="display:grid;grid-template-columns:repeat(5,1fr);grid-template-rows:repeat(5,1fr);gap:3px;width:100%;height:100%;padding:6px;opacity:0.85;">
              <div style="background:black;grid-column:span 2;grid-row:span 2;border-radius:2px;"></div>
              <div></div>
              <div style="background:black;grid-column:span 2;grid-row:span 2;border-radius:2px;"></div>
              <div></div><div style="background:black;border-radius:2px;"></div><div></div>
              <div style="background:black;border-radius:2px;"></div><div></div><div style="background:black;border-radius:2px;"></div>
              <div style="background:black;border-radius:2px;"></div><div style="background:black;border-radius:2px;"></div><div></div>
              <div style="background:black;border-radius:2px;"></div><div style="background:black;grid-column:span 2;grid-row:span 2;border-radius:2px;"></div>
              <div></div><div style="background:black;border-radius:2px;"></div><div style="background:black;border-radius:2px;"></div>
              <div></div><div style="background:black;border-radius:2px;"></div><div></div>
            </div>
          </div>
        </div>
        ` : ''}
      </div>
      
      <div style="display:flex;align-items:center;justify-content:space-between;">
        <p class="text-label-md text-on-surface-variant flex align-center gap-1">
          <span class="material-symbols-outlined" style="font-size:16px;">lock</span> Secure Transaction
        </p>
        <div class="text-label-md text-primary flex align-center gap-1" style="background:rgba(255,184,0,0.1);padding:6px 14px;border-radius:99px;border:1px solid rgba(255,184,0,0.2);">
          <span class="material-symbols-outlined" style="font-size:16px;">qr_code_scanner</span> Scan to Pay
        </div>
      </div>
    </div>
  `;
}

