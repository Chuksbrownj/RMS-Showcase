/**
 * screens/tables.js — Table & Floor Plan Skeleton
 */

export function mountTables(el) {
  el.innerHTML = renderTables();
}

function renderTables() {
  return `
  <div style="padding:var(--sp-container-margin); height:100%;">
    <header style="display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:24px;">
      <div>
        <h2 class="text-headline-xl text-on-surface">Table & Floor Plan</h2>
        <p class="text-body-sm text-on-surface-variant mt-1">Manage table statuses and zones.</p>
      </div>
      <button class="btn btn-secondary"><span class="material-symbols-outlined">edit</span> Edit Layout</button>
    </header>
    
    <div class="empty-state card" style="background:#1E1E1E; border-top: 4px solid #FFB703; height: 60vh;">
      <span class="material-symbols-outlined" style="font-size:64px; color:#FFB703;">grid_view</span>
      <h3 class="text-headline-sm text-on-surface mt-4">Floor Plan Module Coming Soon</h3>
      <p class="text-body-md text-on-surface-variant">This module will feature a visual table map with status toggles (Available, Occupied, Reserved).</p>
    </div>
  </div>`;
}
