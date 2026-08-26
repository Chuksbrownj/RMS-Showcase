/**
 * screens/inventory.js — Inventory Management Skeleton
 */

export function mountInventory(el) {
  el.innerHTML = renderInventory();
}

function renderInventory() {
  return `
  <div style="padding:var(--sp-container-margin);">
    <header style="display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:24px;">
      <div>
        <h2 class="text-headline-xl text-on-surface">Inventory Management</h2>
        <p class="text-body-sm text-on-surface-variant mt-1">Stock levels, alerts, and recipe mapping.</p>
      </div>
      <button class="btn btn-primary"><span class="material-symbols-outlined">add</span> Receive Stock</button>
    </header>
    
    <div class="empty-state card" style="background:#1E1E1E; border-top: 4px solid #FFB703;">
      <span class="material-symbols-outlined" style="font-size:64px; color:#FFB703;">inventory_2</span>
      <h3 class="text-headline-sm text-on-surface mt-4">Inventory Module Coming Soon</h3>
      <p class="text-body-md text-on-surface-variant">This module will feature stock level tracking, low-stock alerts, recipe item mapping, and vendor lists.</p>
    </div>
  </div>`;
}
