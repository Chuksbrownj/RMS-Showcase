import { getToken, getWorkspaceId, getCurrentUser } from './auth.js';
import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';
import { ws } from './ws.js';

const LOCAL_NOTIF_KEY = 'rms_notifications_persist';

export function normalizeWorkspace(ws) {
  if (!ws || typeof ws !== 'string') return '';
  const s = ws.trim().toUpperCase();
  if (s === 'ALL' || s === 'GLOBAL') return '';
  const clean = s.replace(/&/g, 'AND').replace(/[^A-Z0-9]/g, '_').replace(/_+/g, '_');
  if (clean.includes('BAR') || clean.includes('GRILL')) return 'BAR_GRILL';
  if (clean.includes('REST') || clean.includes('KITCHEN')) return 'RESTAURANT';
  return clean;
}

/** The workspace the bell is currently showing, or '' if entirely unset. */
export function activeWorkspace() {
  try {
    const user = getCurrentUser();
    const ws = (typeof window !== 'undefined' && typeof window.getActiveWorkspace === 'function' ? window.getActiveWorkspace() : '') ||
      user?.workspace_id ||
      (typeof localStorage !== 'undefined' ? localStorage.getItem('rms_workspace_id') : '') ||
      (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('rms_workspace_id') : '') ||
      getWorkspaceId() ||
      '';
    return normalizeWorkspace(ws);
  } catch (_) {
    return '';
  }
}

/** A notification's workspace, accepting both the snake and camel spellings. */
export function notifWorkspace(n) {
  if (!n) return '';
  const ws = n.workspace_id || n.workspace || n.workspaceId || n.origin_workspace || '';
  return normalizeWorkspace(ws);
}

/**
 * Whether a notification belongs in the bell right now.
 *
 * Task 3: Bell notifications should ONLY be for orders in a workspace.
 * Bar & Grill shouldn't see notification from Restaurant.
 */
export function isForActiveWorkspace(n) {
  if (!n) return false;

  // 1. MUST be an order notification
  const type = String(n.type || '').toLowerCase();
  if (type !== 'order') return false;

  // 2. Strict Workspace Isolation
  const active = activeWorkspace();
  const nw = notifWorkspace(n);

  if (active) {
    return nw === active;
  }
  return true;
}

class NotificationStore {
  constructor() {
    this.notifications = [];
    this.listeners = [];

    // Listen for wipe events
    const handleWipe = (payload) => {
      if (payload && payload.action === 'WIPE') {
        this.clearWorkspace(payload.workspace_id || 'ALL');
      }
    };
    ws.on('ORDER_STATUS_CHANGED', handleWipe);
    ws.on('SETTINGS_UPDATED', handleWipe);
  }

  subscribe(listener) {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter(l => l !== listener);
    };
  }

  _notify() {
    this.listeners.forEach(l => l(this.notifications));
  }

  async fetchUnread() {
    const token = getToken();
    if (!token) return;
    try {
      const activeWs = activeWorkspace();
      const url = activeWs
        ? `/api/v1/notifications/unread?workspace=${encodeURIComponent(activeWs)}`
        : '/api/v1/notifications/unread';
      const headers = { 'Authorization': `Bearer ${token}` };
      if (activeWs) {
        headers['X-Workspace-ID'] = activeWs;
      }
      const res = await fetch(url, { headers });
      if (!res.ok) throw new Error('Failed to fetch notifications');
      const data = await res.json();
      const fromServer = Array.isArray(data)
        ? data
        : (data && Array.isArray(data.notifications) ? data.notifications : []);
      // Filter out any non-order notifications and notifications from other workspaces
      this.notifications = fromServer.filter(isForActiveWorkspace);
      this._mergeLocalIntoLive();
      this._notify();
    } catch (err) {
      console.warn('[NotificationStore] Fetch failed:', err);
    }
  }

  async markAsRead(id) {
    const token = getToken();
    // Remove from localStorage first (covers local-only notifications)
    this._removeFromLocalStorage(id);
    this.notifications = this.notifications.filter(n => n.id !== id);
    this._notify();

    if (!token) return;
    try {
      // Best-effort: mark as read on server (may 404 if it was local-only, that's fine)
      await fetch(`/api/v1/notifications/${id}/read`, {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${token}` }
      });
    } catch (err) {
      console.warn('[NotificationStore] Mark read failed:', err);
    }
  }

  /**
   * Add a realtime notification AND persist it to localStorage so it survives
   * workspace switches. Deduplicates by id AND message.
   *
   * Task 3: Bell notifications are ONLY for orders in a workspace.
   * Other staff activity alerts are diverted to the audit logs.
   */
  addRealtimeNotification(notif) {
    if (!notif) return;
    const notifType = String(notif.type || '').toLowerCase();

    // Divert any staff activity notifications to the Enterprise Audit Log
    if (notifType !== 'order') {
      if (notifType === 'staff') {
        try {
          if (typeof window !== 'undefined' && window.auditLogStore) {
            window.auditLogStore.logMutation({
              action: notif.severity === 'WARNING' ? 'OVERRIDE' : 'UPDATE',
              module: 'TIMECARDS',
              details: notif.message,
              target: { id: notif.targetId || notif.target_id || '', name: notif.message, entityType: 'TIMECARD' }
            });
          }
        } catch (_) {}
      }
      return; // Never place non-order notifications into the bell
    }

    if (!isForActiveWorkspace(notif)) return; // Another workspace's order alert

    const stamped = {
      ...notif,
      type: 'order',
      workspace_id: notifWorkspace(notif) || activeWorkspace(),
    };
    const isDuplicate = this.notifications.some(
      n => n.id === stamped.id || n.message === stamped.message
    );
    if (!isDuplicate) {
      this.notifications.unshift(stamped);
      // Persist so it survives workspace switch / fetchUnread re-merge
      this._saveToLocalStorage(stamped);
      this._notify();
    }
  }

  /* ── Local (cross-session) Notifications ────────────────────────────────── */

  addLocalNotification(notif) {
    try {
      this.addRealtimeNotification({ ...notif, local: true, read: false });
    } catch (err) {
      console.warn('[NotificationStore] addLocalNotification failed:', err);
    }
  }

  getLocalNotifications() {
    try {
      const items = JSON.parse(safeGetStorage(LOCAL_NOTIF_KEY) || '[]');
      // Strip any non-order notifications from localStorage so old staff alerts are permanently cleaned up
      const orderItems = items.filter(n => String(n.type || '').toLowerCase() === 'order');
      if (orderItems.length !== items.length) {
        safeSetStorage(LOCAL_NOTIF_KEY, JSON.stringify(orderItems));
      }
      return orderItems;
    } catch {
      return [];
    }
  }

  clearLocalNotification(id) {
    this._removeFromLocalStorage(id);
    this.notifications = this.notifications.filter(n => n.id !== id);
    this._notify();
  }

  clearWorkspace(workspaceId) {
    const ws = normalizeWorkspace(workspaceId);
    // If workspace is ALL or empty, clear everything
    if (!ws) {
      this.clearAll();
      return;
    }
    this.notifications = this.notifications.filter(n => {
      const nw = notifWorkspace(n);
      return nw && nw !== ws;
    });
    try {
      const items = JSON.parse(safeGetStorage(LOCAL_NOTIF_KEY) || '[]');
      const filtered = items.filter(n => {
        const nw = notifWorkspace(n);
        return nw && nw !== ws;
      });
      safeSetStorage(LOCAL_NOTIF_KEY, JSON.stringify(filtered));
    } catch (_) {}
    this._notify();
  }

  clearAll() {
    this.notifications = [];
    try {
      safeRemoveStorage(LOCAL_NOTIF_KEY);
    } catch (_) {}
    this._notify();
  }

  /**
   * Merge persisted local notifications into the live list.
   * Call on login and after every fetchUnread.
   */
  hydrateLocalNotifications() {
    // Drop any non-order notifications and any notification from another workspace
    this.notifications = this.notifications.filter(isForActiveWorkspace);
    this._mergeLocalIntoLive();
    this._notify();
  }

  getUnreadCount() {
    return this.notifications.length;
  }

  /* ── Private helpers ─────────────────────────────────────────────────────── */

  _saveToLocalStorage(notif) {
    try {
      const existing = this.getLocalNotifications();
      if (!existing.some(n => n.id === notif.id)) {
        existing.unshift(notif);
        safeSetStorage(LOCAL_NOTIF_KEY, JSON.stringify(existing.slice(0, 80)));
      }
    } catch (err) {
      console.warn('[NotificationStore] _saveToLocalStorage failed:', err);
    }
  }

  _removeFromLocalStorage(id) {
    try {
      const updated = this.getLocalNotifications().filter(n => n.id !== id);
      safeSetStorage(LOCAL_NOTIF_KEY, JSON.stringify(updated));
    } catch (err) {
      console.warn('[NotificationStore] _removeFromLocalStorage failed:', err);
    }
  }

  _mergeLocalIntoLive() {
    const local = this.getLocalNotifications();
    for (const n of local) {
      if (!isForActiveWorkspace(n)) continue;
      const alreadyPresent = this.notifications.some(
        x => x.id === n.id || x.message === n.message
      );
      if (!alreadyPresent) {
        this.notifications.push(n);
      }
    }
  }
}

export const notificationStore = new NotificationStore();
window.notificationStore = notificationStore; // Expose globally for NotificationRouter & UI
