import { safeGetStorage, safeSetStorage } from './utils/storage.js';

/**
 * themeStore.js — Theme Management & Persistence
 * Manages global Light/Dark Mode state with localStorage persistence.
 */

const THEME_KEY = 'rms_theme';
let currentTheme = 'dark';
const listeners = new Set();

/**
 * Initialize theme immediately to prevent flash-of-unstyled-theme (FOUC).
 */
export function initTheme() {
  try {
    const saved = safeGetStorage(THEME_KEY);
    if (saved === 'light' || saved === 'dark') {
      currentTheme = saved;
    } else {
      currentTheme = 'dark'; // Default RMS theme is Midnight Dark
    }
  } catch (e) {
    currentTheme = 'dark';
  }
  applyThemeToDOM(currentTheme);
}

/**
 * Get current active theme ('light' | 'dark').
 */
export function getTheme() {
  return currentTheme;
}

/**
 * Check if dark mode is active.
 */
export function isDarkMode() {
  return currentTheme === 'dark';
}

/**
 * Set and persist theme mode.
 * @param {'light'|'dark'} theme 
 */
export function setTheme(theme) {
  if (theme !== 'light' && theme !== 'dark') return;
  currentTheme = theme;
  if (typeof localStorage !== 'undefined') {
    try {
      safeSetStorage(THEME_KEY, theme);
    } catch (e) {
      console.warn('[themeStore] Could not persist theme to localStorage', e);
    }
  }
  applyThemeToDOM(theme);
  notify();
}

/**
 * Toggle between light and dark theme.
 */
export function toggleTheme() {
  const next = currentTheme === 'dark' ? 'light' : 'dark';
  setTheme(next);
  return next;
}

/**
 * Subscribe to theme changes.
 * @param {Function} listener 
 * @returns {Function} unsubscribe
 */
export function subscribeTheme(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  listeners.forEach(fn => {
    try { fn(currentTheme); } catch (e) { console.error('[themeStore] Listener error', e); }
  });
}

function applyThemeToDOM(theme) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  
  root.setAttribute('data-theme', theme);
  if (theme === 'dark') {
    root.classList.add('dark');
    root.classList.remove('light');
  } else {
    root.classList.add('light');
    root.classList.remove('dark');
  }

  // Update header button icon if present
  const icon = document.getElementById('theme-toggle-icon');
  const btn = document.getElementById('theme-toggle-btn');
  if (icon) {
    icon.textContent = theme === 'dark' ? 'light_mode' : 'dark_mode';
  }
  if (btn) {
    btn.setAttribute('title', theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode');
  }
}

export const themeStore = {
  initTheme,
  getTheme,
  isDarkMode,
  setTheme,
  toggleTheme,
  subscribeTheme,
  applyThemeToDOM,
};

// Auto-run init on module evaluation if DOM exists
if (typeof document !== 'undefined') {
  initTheme();
}
