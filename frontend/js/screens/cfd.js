/**
 * screens/cfd.js — Customer Facing Display
 * Subscribes to WS for CFD_CART_UPDATE events.
 */

import { ws } from '../ws.js';

let cartItems = [
  { item: { name: 'Midnight Tomahawk', price: 145.00 }, qty: 1, notes: 'Medium Rare, Truffle Butter', status: 'Fired' },
  { item: { name: 'Charred Asparagus', price: 36.00 }, qty: 1, notes: 'Lemon Zest, Parmesan', status: 'Plating' },
  { item: { name: 'Reserve Pinot Noir', price: 85.00 }, qty: 1, notes: 'Bottle', status: 'Delivered' }
];

export function mountCfd(el) {
  el.innerHTML = renderCfd();
  
  ws.on('CFD_CART_UPDATE', (payload) => {
    // Only update if for our table (stubbed as 12)
    if (payload.tableId === '12') {
      // Map payload items to our format if needed
      cartItems = payload.items || [];
      const orderArea = el.querySelector('#cfd-order-area');
      if (orderArea) orderArea.innerHTML = renderOrderArea();
    }
  });
}

function renderCfd() {
  return `
  <div class="cfd-layout" style="height:100vh;margin-top:-64px;padding-top:64px;">
    <!-- Left Hero -->
    <div class="cfd-layout__hero" style="background:var(--color-surface-container-lowest);padding:48px;display:flex;flex-direction:column;justify-content:flex-end;">
      <div style="position:absolute;inset:0;z-index:0;">
        <img src="https://lh3.googleusercontent.com/aida-public/AB6AXuCClxBoQ0EPRelrTRV1c6ldksH8TdBTdCKpP9WzaRThxSz9T9SwewoBLupPg5rQlu5eB44aMdbZ8C2BpCtRgFrsma6oaqdKtN5-Np-IgehvvXzv26eh7M2cg7PxmXK3R-sSKo-7MGMp58MxIWGwO0cvNignjBB6kz8-gl_xiEWO8N19g7xR7dCgChzXj7IHIIXeH2in-TCtCEEyUKI2yLodYtKtisyoYqh917hrjsHF0up_QKZt4mrqhA" style="width:100%;height:100%;object-fit:cover;opacity:0.8;mix-blend-mode:luminosity;">
        <div style="position:absolute;inset:0;background:linear-gradient(to top,var(--color-background) 0%,rgba(19,19,19,0.6) 50%,transparent 100%);"></div>
        <div style="position:absolute;inset:0;background:linear-gradient(to right,rgba(19,19,19,0.3) 0%,rgba(19,19,19,0.9) 100%);"></div>
      </div>
      <div style="position:relative;z-index:1;max-width:500px;margin-bottom:32px;">
        <h2 class="text-headline-xl text-primary mb-4 drop-shadow-md" style="font-size:48px;line-height:1.1;">The Midnight Tomahawk</h2>
        <p class="text-body-md text-on-surface-variant" style="font-size:18px;">Our signature dry-aged cut, seared to perfection. A testament to culinary precision and bold flavors.</p>
      </div>
    </div>
    
    <!-- Right Order Summary -->
    <div class="cfd-layout__order" style="background:var(--color-surface-container);display:flex;flex-direction:column;" id="cfd-order-area">
      ${renderOrderArea()}
    </div>
  </div>`;
}

function renderOrderArea() {
  const subtotal = cartItems.reduce((sum, c) => sum + (c.item.price * c.qty), 0);
  const tax = subtotal * 0.085;
  const total = subtotal + tax;
  
  if (cartItems.length === 0) {
    return `
      <div class="empty-state" style="flex:1;"><span class="material-symbols-outlined" style="font-size:64px;">restaurant</span><p class="text-headline-sm">Welcome to Table 12</p><p class="text-body-md">Your order will appear here.</p></div>
    `;
  }
  
  return `
    <div style="padding:32px;border-bottom:1px solid rgba(81,69,50,0.2);background:var(--color-surface-container-high);">
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:8px;">
        <h3 class="text-headline-lg text-on-background">Order Summary</h3>
        <span class="chip" style="background:var(--color-surface-variant);border:1px solid rgba(81,69,50,0.5);">Order #0482</span>
      </div>
      <p class="text-body-sm text-on-surface-variant">Table 12 • Server: Alex M.</p>
    </div>
    
    <div style="flex:1;overflow-y:auto;padding:32px;display:flex;flex-direction:column;gap:16px;">
      ${cartItems.map((c, i) => `
        <div style="background:var(--color-surface);padding:16px;border-radius:16px;border:1px solid rgba(81,69,50,0.2);display:flex;justify-content:space-between;transition:border-color 0.2s;" onmouseover="this.style.borderColor='rgba(255,184,0,0.5)'" onmouseout="this.style.borderColor='rgba(81,69,50,0.2)'">
          <div style="display:flex;gap:16px;">
            <div style="width:48px;height:48px;background:var(--color-surface-variant);border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:18px;border:1px solid rgba(81,69,50,0.3);">
              ${c.qty}
            </div>
            <div>
              <h4 class="text-headline-sm text-on-background" style="margin-bottom:4px;">${c.item.name}</h4>
              <p class="text-body-sm text-on-surface-variant" style="margin-bottom:8px;">${c.notes || ''}</p>
              ${c.status ? `<span class="chip" style="background:rgba(75,220,161,0.2);color:var(--color-tertiary-container);border:1px solid rgba(75,220,161,0.3);">${c.status}</span>` : ''}
            </div>
          </div>
          <div class="text-right">
            <span class="text-price text-primary block">$${(c.item.price * c.qty).toFixed(2)}</span>
          </div>
        </div>
      `).join('')}
    </div>
    
    <div style="background:var(--color-surface-container-highest);padding:32px;border-top:1px solid rgba(81,69,50,0.3);box-shadow:0 -10px 40px rgba(0,0,0,0.2);">
      <div style="display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:24px;">
        <div style="flex:1;padding-right:32px;">
          <div style="display:flex;justify-content:space-between;margin-bottom:8px;" class="text-body-sm text-on-surface-variant">
            <span>Subtotal</span><span>$${subtotal.toFixed(2)}</span>
          </div>
          <div style="display:flex;justify-content:space-between;margin-bottom:16px;" class="text-body-sm text-on-surface-variant">
            <span>Tax (8.5%)</span><span>$${tax.toFixed(2)}</span>
          </div>
          <div style="height:1px;width:100%;background:rgba(81,69,50,0.3);margin:16px 0;"></div>
          <div style="display:flex;justify-content:space-between;align-items:baseline;">
            <span class="text-headline-lg text-on-background">Total</span>
            <span class="text-headline-xl text-primary" style="font-weight:700;">$${total.toFixed(2)}</span>
          </div>
        </div>
        
        <!-- Faux QR Code -->
        <div style="width:160px;height:160px;background:white;border-radius:12px;padding:8px;display:flex;flex-direction:column;align-items:center;justify-content:center;box-shadow:var(--shadow-modal);border:4px solid var(--color-primary);transition:transform 0.2s;" onmouseover="this.style.transform='scale(1.05)'" onmouseout="this.style.transform='scale(1)'">
          <div style="width:100%;height:100%;border:1px solid #e5e7eb;border-radius:4px;display:flex;align-items:center;justify-content:center;background:#f9fafb;overflow:hidden;">
            <div style="display:grid;grid-template-columns:repeat(5,1fr);grid-template-rows:repeat(5,1fr);gap:4px;width:100%;height:100%;padding:8px;opacity:0.8;">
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
      </div>
      
      <div style="display:flex;align-items:center;justify-content:space-between;margin-top:16px;">
        <p class="text-label-md text-on-surface-variant flex align-center gap-2">
          <span class="material-symbols-outlined" style="font-size:16px;">lock</span> Secure Encrypted Transaction
        </p>
        <div class="text-headline-sm text-primary flex align-center gap-2" style="background:rgba(255,184,0,0.1);padding:8px 16px;border-radius:99px;border:1px solid rgba(255,184,0,0.2);">
          <span class="material-symbols-outlined">qr_code_scanner</span> Scan to Pay
        </div>
      </div>
    </div>
  `;
}
