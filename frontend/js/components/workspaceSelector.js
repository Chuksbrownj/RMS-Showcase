/**
 * components/workspaceSelector.js — Workspace Selector for Super Admin Only
 *
 * Shows a workspace switcher ONLY for Super Admin users.
 * Allows switching between All, Restaurant, and Bar & Grill views.
 * 
 * IMPORTANT: Workspace switching requires backend re-authentication to get a new
 * JWT with the selected workspace scope. This ensures backend enforcement.
 * 
 * SECURITY: Only SUPERADMIN role can see and interact with the workspace selector.
 * Managers, Waiters, Chefs, and all other roles are strictly blocked.
 */

import { getCurrentUser, getWorkspaceId, getRole, Roles, switchWorkspaceAuth, AUTH_TOKEN_KEY } from '../auth.js';
import { showToast } from '../main.js';
import { navigate } from '../router.js';
import { inventoryStore } from '../inventoryStore.js';
import { staffStore } from '../staffStore.js';
import { transactionStore } from '../transactionStore.js';
import { settingsStore } from '../settingsStore.js';
import { posStore } from '../posStore.js';
import { kdsStore } from '../kdsStore.js';
import { auditStore } from '../auditStore.js';
import { ws } from '../ws.js';

let currentWorkspace = '';

export function mountWorkspaceSelector(el) {
  const user = getCurrentUser();
  if (!user) {
    el.innerHTML = '';
    return;
  }
  const userRole = user.role || user.Role;
  // Only show for global users (Super Admin only can switch workspaces)
  const isGlobalUser = userRole === Roles.SUPERADMIN || userRole === 'ADMIN';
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
    <div style="display:flex; gap:4px; background:var(--color-surface-container-low); padding:3px; border-radius:var(--radius-xl);">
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
    btn.addEventListener('click', async (e) => {
      const targetWs = btn.dataset.ws === 'all' ? '' : btn.dataset.ws;
      if (targetWs === (getWorkspaceId() || '')) {
        return; // Do nothing if already on this workspace
      }

      // Store previous active state in case of failure
      const prevActive = el.querySelector('.ws-selector-btn--active');

      // Immediate visual update (React to user click instantly)
      el.querySelectorAll('.ws-selector-btn').forEach(b => b.classList.remove('ws-selector-btn--active'));
      e.currentTarget.classList.add('ws-selector-btn--active');

      const ws = btn.dataset.ws;
      try {
        await switchWorkspace(ws);
      } catch (err) {
        // Revert visual state on error
        el.querySelectorAll('.ws-selector-btn').forEach(b => b.classList.remove('ws-selector-btn--active'));
        if (prevActive) prevActive.classList.add('ws-selector-btn--active');
      }
    });
  });
}

async function switchWorkspace(workspaceId) {
  const user = getCurrentUser();
  if (!user) {
    showToast('Not authenticated', 'error');
    throw new Error('Not authenticated');
  }

  const targetWs = workspaceId === 'all' ? '' : workspaceId;

  // If already on the target workspace, just refresh UI
  if (targetWs === (getWorkspaceId() || '')) {
    currentWorkspace = targetWs;
    const wsName = targetWs === 'RESTAURANT' ? 'Restaurant' : targetWs === 'BAR_GRILL' ? 'Bar & Grill' : 'All Workspaces';
    showToast(targetWs === '' ? 'Consolidated view' : `Already on ${wsName}`, 'info');
    navigate(window.location.hash.replace(/^#\/?/, '') || 'dashboard');
    return;
  }

  // Disable UI feedback while switching
  showToast('Switching workspace...', 'info');

  try {
    // Step 1: Request a new JWT scoped to the target workspace using the current valid session
    await switchWorkspaceAuth(targetWs);
    currentWorkspace = targetWs;

    // Step 2: Clear and re-fetch all data stores WITH the new scoped token.
    // We do this BEFORE dispatching the event and BEFORE navigating so that
    // when the screen mounts, it already has workspace-scoped data.
    const syncTasks = [];

    if (inventoryStore && typeof inventoryStore.syncWithBackend === 'function') {
      syncTasks.push((async () => { try { await inventoryStore.syncWithBackend(true); } catch (err) { console.warn('[WS Switch] inventory sync failed:', err); } })());
    }
    if (staffStore && typeof staffStore.syncWithBackend === 'function') {
      syncTasks.push((async () => { try { await staffStore.syncWithBackend(); } catch (err) { console.warn('[WS Switch] staff sync failed:', err); } })());
    }
    if (transactionStore && typeof transactionStore.syncWithBackend === 'function') {
      syncTasks.push((async () => { try { await transactionStore.syncWithBackend(); } catch (err) { console.warn('[WS Switch] transaction sync failed:', err); } })());
    }
    // KDS board is workspace-scoped — drop tickets from the previous workspace
    // and reload the board for the newly selected one.
    if (kdsStore && typeof kdsStore.syncWithBackend === 'function') {
      syncTasks.push((async () => {
        try {
          kdsStore.reset();
          await kdsStore.syncWithBackend();
        } catch (err) { console.warn('[WS Switch] kds sync failed:', err); }
      })());
    }
    if (settingsStore && typeof settingsStore.syncFromBackend === 'function') {
      syncTasks.push((async () => { try { await settingsStore.syncFromBackend(); } catch (err) { console.warn('[WS Switch] settings sync failed:', err); } })());
    }
    if (posStore) {
      if (typeof posStore.reloadWorkspaceState === 'function') {
        try { posStore.reloadWorkspaceState(targetWs); } catch (err) { console.warn('[WS Switch] pos reload failed:', err); }
      }
      if (typeof posStore.resetOrderState === 'function') {
        try { posStore.resetOrderState(); } catch (err) { console.warn('[WS Switch] pos resetOrderState failed:', err); }
      }
      if (typeof posStore.syncFromBackend === 'function') {
        syncTasks.push((async () => { try { await posStore.syncFromBackend(); } catch (err) { console.warn('[WS Switch] pos sync failed:', err); } })());
      }
    }

    // Reload audit/shift state for the new workspace so each workspace's
    // opening float and shift are completely isolated.
    if (auditStore && typeof auditStore.reloadForWorkspace === 'function') {
      try { auditStore.reloadForWorkspace(); } catch (err) { console.warn('[WS Switch] audit reload failed:', err); }
    }

    await Promise.allSettled(syncTasks);

    // Step 2.5: Reconnect WebSocket with the new JWT.
    // The new token (written to localStorage by the login() call above) carries
    // the workspace_id for this scope. The backend reads it at WS upgrade and
    // registers the client with the correct ClientWorkspace context so that
    // broadcast filters (TRANSACTION_RECORDED, INVENTORY_UPDATED, etc.) work
    // correctly for real-time events in this workspace context.
    ws.reconnectForWorkspace(targetWs);

    // Step 3: Notify other components (dashboard store, KDS, etc.)
    window.dispatchEvent(
      new CustomEvent('rms:workspace-changed', {
        detail: { workspace_id: targetWs },
      })
    );

    // Step 4: Show success and navigate to current screen (remounts with clean data)
    const wsName = targetWs === 'RESTAURANT' ? 'Restaurant' : targetWs === 'BAR_GRILL' ? 'Bar & Grill' : 'All Workspaces';
    showToast(targetWs === '' ? 'Switched to consolidated view' : `Switched to ${wsName}`, 'success');
    navigate(window.location.hash.replace(/^#\/?/, '') || 'dashboard');

  } catch (err) {
    console.error('[WorkspaceSelector] Failed to switch workspace:', err);
    showToast(`Failed to switch workspace: ${err.message || 'Unknown error'}`, 'error');
    throw err;
  }
}

// Clean up on unmount
export function unmountWorkspaceSelector() {
  // No cleanup needed for simple event listener approach
}



