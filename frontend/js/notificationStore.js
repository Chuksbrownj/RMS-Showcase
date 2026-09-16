import { getToken } from './auth.js';

const LOCAL_NOTIF_KEY = 'rms_superadmin_notifications';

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
      this.notifications = data.notifications || [];
      this._notify();
    } catch (err) {
      console.warn('[NotificationStore] Fetch failed:', err);
    }
  }

  async markAsRead(id) {
    const token = getToken();
    if (!token) return;
    try {
      const res = await fetch(`/api/v1/notifications/${id}/read`, {
        method: 'PUT',
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (res.ok) {
        this.notifications = this.notifications.filter(n => n.id !== id);
        this._notify();
      }
    } catch (err) {
      console.warn('[NotificationStore] Mark read failed:', err);
    }
  }

  addRealtimeNotification(notif) {
    // Avoid duplicates
    if (!this.notifications.some(n => n.id === notif.id)) {
      this.notifications.unshift(notif);
      this._notify();
    }
  }

  /* ── Local (cross-session) Notifications ────────────────────────────────── */

  /**
   * Persist a notification to localStorage so SuperAdmin sees it even if they
   * were not online when the event (e.g. late clock-in) occurred.
   * @param {object} notif - { id, type, title, body, timestamp, icon }
   */
  addLocalNotification(notif) {
    try {
      const existing = this.getLocalNotifications();
      if (!existing.some(n => n.id === notif.id)) {
        existing.unshift({ ...notif, local: true, read: false });
        localStorage.setItem(LOCAL_NOTIF_KEY, JSON.stringify(existing.slice(0, 50)));
      }
      // Also inject into the live list for immediate UI update
      this.addRealtimeNotification({ ...notif, local: true, read: false });
    } catch (err) {
      console.warn('[NotificationStore] addLocalNotification failed:', err);
    }
  }

  /**
   * Read all persisted local notifications from localStorage.
   * @returns {Array}
   */
  getLocalNotifications() {
    try {
      return JSON.parse(localStorage.getItem(LOCAL_NOTIF_KEY) || '[]');
    } catch {
      return [];
    }
  }

  /**
   * Mark a local notification as read and remove it from localStorage.
   * @param {string} id
   */
  clearLocalNotification(id) {
    try {
      const updated = this.getLocalNotifications().filter(n => n.id !== id);
      localStorage.setItem(LOCAL_NOTIF_KEY, JSON.stringify(updated));
      this.notifications = this.notifications.filter(n => n.id !== id);
      this._notify();
    } catch (err) {
      console.warn('[NotificationStore] clearLocalNotification failed:', err);
    }
  }

  /**
   * Merge local notifications into the live list (call on SA login).
   */
  hydrateLocalNotifications() {
    const local = this.getLocalNotifications();
    for (const n of local) {
      if (!this.notifications.some(x => x.id === n.id)) {
        this.notifications.push(n);
      }
    }
    if (local.length) this._notify();
  }

  getUnreadCount() {
    return this.notifications.length;
  }
}

export const notificationStore = new NotificationStore();
window.notificationStore = notificationStore; // Expose globally for NotificationRouter & UI
