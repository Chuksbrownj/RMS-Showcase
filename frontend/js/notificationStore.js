import { getToken, getWorkspaceId } from './auth.js';
import { safeGetStorage, safeSetStorage } from './utils/storage.js';

const LOCAL_NOTIF_KEY = 'rms_notifications_persist';

/** The workspace the bell is currently showing, or '' for a global user. */
function activeWorkspace() {
  try {
    return (getWorkspaceId() || '').toUpperCase();
  } catch (_) {
    return '';
  }
}

/** A notification's workspace, accepting both the snake and camel spellings. */
function notifWorkspace(n) {
  if (!n) return '';
  return String(n.workspace_id || n.workspace || n.workspaceId || '').toUpperCase();
}

/**
 * Whether a notification belongs in the bell right now.
 *
 * A workspace-scoped user only sees their own workspace: Restaurant and Bar &
 * Grill bells are separate. A global user (no workspace) sees everything,
 * which is what makes the superadmin view whole-venue.
 */
export function isForActiveWorkspace(n) {
  const active = activeWorkspace();
  if (active === '') return true;
  return notifWorkspace(n) === active;
}

class NotificationStore {
  constructor() {
    this.notifications = [];
    this.listeners = [];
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
      const res = await fetch('/api/v1/notifications/unread', {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (!res.ok) throw new Error('Failed to fetch notifications');
      const data = await res.json();
      // Replace with backend notifications, then re-merge persisted local ones
      // so workspace switches never wipe frontend-generated realtime notifications.
      // GET /notifications/unread answers with a bare JSON array; older builds
      // wrapped it in { notifications: [...] }. Reading only the wrapper meant
      // every server-side unread was dropped and the bell showed realtime
      // entries alone.
      const fromServer = Array.isArray(data)
        ? data
        : (data && Array.isArray(data.notifications) ? data.notifications : []);
      this.notifications = fromServer;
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
   * The notification is stamped with the workspace that produced it, so
   * switching workspaces can hide the other workspace's bell entries instead of
   * replaying them.
   */
  addRealtimeNotification(notif) {
    if (!isForActiveWorkspace(notif)) return; // Another workspace's alert
    const stamped = {
      ...notif,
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

  /**
   * Persist a notification to localStorage so SuperAdmin sees it even if they
   * were not online when the event (e.g. late clock-in) occurred.
   */
  addLocalNotification(notif) {
    try {
      this.addRealtimeNotification({ ...notif, local: true, read: false });
    } catch (err) {
      console.warn('[NotificationStore] addLocalNotification failed:', err);
    }
  }

  getLocalNotifications() {
    try {
      return JSON.parse(safeGetStorage(LOCAL_NOTIF_KEY) || '[]');
    } catch {
      return [];
    }
  }

  clearLocalNotification(id) {
    this._removeFromLocalStorage(id);
    this.notifications = this.notifications.filter(n => n.id !== id);
    this._notify();
  }

  /**
   * Merge persisted local notifications into the live list.
   * Call on login and after every fetchUnread.
   */
  hydrateLocalNotifications() {
    // A workspace switch must not leave the previous workspace's entries in the
    // bell: drop them first, then merge back only this workspace's.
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

  /**
   * Merge persisted local notifications into the live list.
   * Call on login and after every fetchUnread.
   *
   * Only the active workspace's entries are merged — the rest stay in
   * localStorage and reappear when that workspace is opened again, instead of
   * leaking Bar & Grill alerts into the Restaurant bell.
   */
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
