/**
 * screens/settings.js — System Settings Skeleton
 */

export function mountSettings(el) {
  el.innerHTML = renderSettings();
}

function renderSettings() {
  return `
  <div style="padding:var(--sp-container-margin);">
    <header style="display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:24px;">
      <div>
        <h2 class="text-headline-xl text-on-surface">System Settings</h2>
        <p class="text-body-sm text-on-surface-variant mt-1">Configure global store preferences.</p>
      </div>
      <button class="btn btn-primary"><span class="material-symbols-outlined">save</span> Save Changes</button>
    </header>
    
    <div class="empty-state card" style="background:#1E1E1E; border-top: 4px solid #FFB703;">
      <span class="material-symbols-outlined" style="font-size:64px; color:#FFB703;">settings</span>
      <h3 class="text-headline-sm text-on-surface mt-4">Settings Module Coming Soon</h3>
      <p class="text-body-md text-on-surface-variant">This module will feature tax configuration, store details, hardware/printer setup, and receipt templates.</p>
    </div>
  </div>`;
}
