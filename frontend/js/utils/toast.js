/**
 * toast.js — Toast Notification Helper
 * Provides a lightweight wrapper delegating to window.showToast if available.
 */
export function showToast(message, type = 'info', duration = 2400, options = {}) {
  if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
    window.showToast(message, type, duration, options);
  } else {
    console.log(`[Toast ${type}]`, message);
  }
}
