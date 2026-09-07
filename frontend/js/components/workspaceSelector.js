/**
 * components/workspaceSelector.js — Workspace Selector for Global Users
 *
 * Shows a workspace switcher for users with global access (Super Admin, Manager).
 * Allows switching between All, Restaurant, and Bar & Grill views.
 */

import { getCurrentUser, getWorkspaceId, getRole, Roles } from '../auth.js';
import { showToast } from '../main.js';
import { navigate } from '../router.js';

let currentWorkspace = '';


export function mountWorkspaceSelector(el) {
  const user = getCurrentUser();
  if (!user) {
    el.innerHTML = '';
    return;
  }
  const userRole = user.role || user.Role;
  // Only show for global users
  const isGlobalUser = userRole === Roles.SUPERADMIN || userRole === Roles.MANAGER;
  if (!isGlobalUser) {
    el.innerHTML = '';
    return;
  }
  // Get current workspace from auth
  const currentWs = getWorkspaceId() || '';
  currentWorkspace = currentWs;
  el.innerHTML = renderSelector(currentWs);
  bindEvents(el);
}

function renderSelector(currentWs) {
  const isAll = !currentWs;
  return ` <div class="workspace-selector" style="display:flex; align-items:center; gap:8px; padding:4px;">
    <span class="material-symbols-outlined" style="font-size:16px; color:var(--color-on-surface-variant);">business</span>
    <div style="display:flex; gap:4px; background:var(--color-surface-container-low); padding:3px; border-radius:var(--radius-xl); border:1px solid var(--color-surface-container-high);">
      <button class="ws-selector-btn ${isAll ? 'ws-selector-btn--active' : ''}" data-ws="all" title="View all workspaces (consolidated)">All</button>
      <button class="ws-selector-btn ${currentWs === 'RESTAURANT' ? 'ws-selector-btn--active' : ''}" data-ws="RESTAURANT" title="Restaurant only">
        <span class="material-symbols-outlined" style="font-size:14px;">restaurant</span> Restaurant
      </button>
      <button class="ws-selector-btn ${currentWs === 'BAR_GRILL' ? 'ws-selector-btn--active' : ''}" data-ws="BAR_GRILL" title="Bar & Grill only">
        <span class="material-symbols-outlined" style="font-size:14px;">local_bar</span> Bar & Grill
      </button>
    </div>
  </div>`;
}

function bindEvents(el) {
  el.querySelectorAll('.ws-selector-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ws = btn.dataset.ws;
      if (ws === 'all') {
        setWorkspace('');
        showToast('Switched to consolidated view', 'info');
      } else {
        setWorkspace(ws);
        const wsName = ws === 'RESTAURANT' ? 'Restaurant' : 'Bar & Grill';
        showToast(`Switched to ${wsName}`, 'info');
      }
    });
  });
}

function setWorkspace(workspaceId) {
  currentWorkspace = workspaceId;

  // Update auth context
  const user = getCurrentUser();
  if (user) {
    user.workspace_id = workspaceId || '';

    // Dispatch event to notify other components
    window.dispatchEvent(
      new CustomEvent('rms:workspace-changed', {
        detail: { workspace_id: workspaceId },
      })
    );

    // Reload current screen to apply workspace context
    navigate(window.location.hash.replace(/^#\/?/, '') || 'dashboard');
  }
}

// Clean up on unmount
export function unmountWorkspaceSelector() {
  // No cleanup needed for simple event listener approach
}

