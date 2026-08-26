/**
 * screens/staff.js — Staff Management Skeleton
 */

export function mountStaff(el) {
  el.innerHTML = renderStaff();
}

function renderStaff() {
  return `
  <div style="padding:var(--sp-container-margin);">
    <header style="display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:24px;">
      <div>
        <h2 class="text-headline-xl text-on-surface">Staff Management</h2>
        <p class="text-body-sm text-on-surface-variant mt-1">Employee directory, shifts, and permissions.</p>
      </div>
      <button class="btn btn-primary"><span class="material-symbols-outlined">person_add</span> Add Staff</button>
    </header>
    
    <div class="empty-state card" style="background:#1E1E1E; border-top: 4px solid #FFB703;">
      <span class="material-symbols-outlined" style="font-size:64px; color:#FFB703;">group</span>
      <h3 class="text-headline-sm text-on-surface mt-4">Staff Module Coming Soon</h3>
      <p class="text-body-md text-on-surface-variant">This module will feature employee directories, shift tracking, role permissions, and PIN management.</p>
    </div>
  </div>`;
}
