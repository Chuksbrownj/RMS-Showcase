import { getToken } from './auth.js';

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

  getUnreadCount() {
    return this.notifications.length;
  }
}

export const notificationStore = new NotificationStore();
window.notificationStore = notificationStore; // Expose globally for NotificationRouter & UI
