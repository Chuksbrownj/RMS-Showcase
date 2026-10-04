import { getToken } from './auth.js';

const LOCAL_NOTIF_KEY = 'rms_notifications_persist';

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
      this.notifications = data.notifications || [];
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
   */
  addRealtimeNotification(notif) {
    const isDuplicate = this.notifications.some(
      n => n.id === notif.id || n.message === notif.message
    );
    if (!isDuplicate) {
      this.notifications.unshift(notif);
      // Persist so it survives workspace switch / fetchUnread re-merge
      this._saveToLocalStorage(notif);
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
      return JSON.parse(localStorage.getItem(LOCAL_NOTIF_KEY) || '[]');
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
        localStorage.setItem(LOCAL_NOTIF_KEY, JSON.stringify(existing.slice(0, 80)));
      }
    } catch (err) {
      console.warn('[NotificationStore] _saveToLocalStorage failed:', err);
    }
  }

  _removeFromLocalStorage(id) {
    try {
      const updated = this.getLocalNotifications().filter(n => n.id !== id);
      localStorage.setItem(LOCAL_NOTIF_KEY, JSON.stringify(updated));
    } catch (err) {
      console.warn('[NotificationStore] _removeFromLocalStorage failed:', err);
    }
  }

  _mergeLocalIntoLive() {
    const local = this.getLocalNotifications();
    for (const n of local) {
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
