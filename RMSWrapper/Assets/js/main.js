/**
 * main.js — App Entry Point
 * Bootstraps router, WebSocket, and handles global UI (sidebar, header, toasts).
 */

import { initRouter, route, navigate, refreshCurrentRoute } from './router.js';
import { safeGetStorage } from './utils/storage.js';
import './utils/keyboardNav.js';
import { apiOrigin, refreshSessionToken } from './api.js';

// Global fetch override to always send cookies for Cloudflare quick tunnels
// and auto-attach navigation AbortSignal to in-flight GET requests
const originalFetch = window.fetch;
window.fetch = async function(resource, config) {
  if (resource instanceof Request) {
    return originalFetch.call(this, resource, config);
  }

  // On the Android APK the page is served from a local asset origin, so a
  // relative /api/... request would otherwise go through the native
  // ShouldInterceptRequest bridge. That bridge creates a new HttpClient per
  // call, cannot forward request bodies, and blocks the WebView request
  // thread. Send API traffic straight to the configured RMS server instead;
  // on RMS-Client/browser/native the resolved origin is already the local
  // proxy, so this is a no-op there.
  if (typeof resource === 'string' && resource.startsWith('/api/')) {
    resource = apiOrigin() + resource;
  }

  const newConfig = config ? { ...config } : {};
  if (!newConfig.credentials) {
    newConfig.credentials = 'same-origin';
  }
  if (!newConfig.signal && (!newConfig.method || newConfig.method.toUpperCase() === 'GET')) {
    if (typeof window !== 'undefined' && typeof window.getNavigationSignal === 'function') {
      const navSignal = window.getNavigationSignal();
      if (navSignal && !navSignal.aborted) {
        newConfig.signal = navSignal;
      }
    }
  }
  return originalFetch.call(this, resource, newConfig);
};
import { ws } from './ws.js';
import { getCurrentUser, clearSession, Roles, isAuthenticated, getToken, getWorkspaceId, setToken } from './auth.js';
import { inventoryStore } from './inventoryStore.js';
import { posStore } from './posStore.js';
window.posStore = posStore; // Expose globally for notification listeners
import { kdsStore } from './kdsStore.js';
window.kdsStore = kdsStore;
import { transactionStore } from './transactionStore.js';
import { addItemToActiveCart, setGridSearch } from './screens/pos.js';
import { staffStore } from './staffStore.js';
import { showConfirm } from './utils/confirm.js';
import { formatCurrency } from './formatCurrency.js';
import { setupGlobalErrorBoundary } from './errorBoundary.js';
import { initTheme, toggleTheme, getTheme } from './themeStore.js';
import { settingsStore } from './settingsStore.js';
import { auditStore } from './auditStore.js';
window.auditStore = auditStore;
import { escpos, isWebSerialSupported } from './escpos.js';

import { tableStore } from './tableStore.js';
import { auditLogStore } from './utils/auditLogStore.js';
import { getTerminalId } from './utils/cfdSession.js';
import { biometricStore } from './biometricStore.js';
import { notificationStore } from './notificationStore.js';
import { initCraveyPanel, refreshCraveyOrders, openCraveyOrdersModal } from './craveyPanel.js';

// Expose navigate globally so notificationRouter.js can use it without a module import
window.navigate = navigate;


// Screens
import { mountLogin } from './screens/login.js';
import { mountPos } from './screens/pos.js';
import { mountKds } from './screens/kds.js';
import { mountCfd } from './screens/cfd.js';
import { mountDashboard } from './screens/dashboard.js';
import { mountInventory } from './screens/inventory.js';
import { mountStaff } from './screens/staff.js';
import { mountTables } from './screens/tables.js';
import { mountSettings, openSettingsTab } from './screens/settings.js';
import { mountTransactions } from './screens/transactions.js';
import { mountSuperAdminDashboard } from './screens/superadmin-dashboard.js';
import { mountAiAssistant } from './screens/ai_assistant.js';
// Components
import { mountWorkspaceSelector } from './components/workspaceSelector.js';

/* ── Bootstrap ──────────────────────────────────────────────────────────── */

// One-time migration: clear any stale desktop Ctrl +/- text scale so only touch pinch sets --ui-font-scale.
try {
  if (!localStorage.getItem('rms_pinch_only_v1')) {
    localStorage.removeItem('rms_ui_font_scale');
    document.documentElement.style.removeProperty('--ui-font-scale');
    localStorage.setItem('rms_pinch_only_v1', '1');
  }
} catch (_) {}

// Initialize error boundary before anything else
setupGlobalErrorBoundary();

export async function bootstrapApp() {
  const token = getToken(); // Retrieve from localStorage

  if (!token || !isAuthenticated()) {
    // Sync public roster in background so the login screen renders instantaneously
    staffStore.syncPublicRoster().catch(() => { });
    return;
  }

  console.log("Session active. Hydrating all stores from backend...");

  try {
    // Tier 1: Critical Operational Stores required for instant UI rendering
    await Promise.all([
      settingsStore.syncFromBackend().catch(err => console.warn('settingsStore sync failed', err)),
      settingsStore.loadPrintersFromDB().catch(err => console.warn('printers load failed', err)),
      staffStore.syncWithBackend().catch(err => console.warn('staffStore sync failed', err)),
      inventoryStore.syncWithBackend().catch(err => console.warn('inventoryStore sync failed', err)),
      tableStore.syncFromBackend().catch(err => console.warn('tableStore sync failed', err)),
      posStore.syncFromBackend().catch(err => console.warn('posStore sync failed', err)),
      kdsStore.syncWithBackend().catch(err => console.warn('kdsStore sync failed', err)),
      transactionStore.initRealtime().catch(err => console.warn('transactionStore sync failed', err)),
      notificationStore.fetchUnread().catch(err => console.warn('notificationStore sync failed', err)),
      auditStore.syncCurrentShiftFromBackend().catch(err => console.warn('auditStore sync failed', err)),
    ]);

    initRealtime();
    initCraveyPanel();
    updateGlobalUI();

    // Tier 2: Deferred non-blocking background hydration
    const deferSync = window.requestIdleCallback || ((cb) => setTimeout(cb, 100));
    deferSync(() => {
      auditLogStore.syncFromBackend().catch(err => console.warn('auditLogStore sync failed', err));
      biometricStore.syncFromBackend().catch(err => console.warn('biometricStore sync failed', err));
    });

  } catch (error) {
    console.error("Failed to hydrate stores:", error);
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  if (window.__rmsMainDomLoadedBound) return;
  window.__rmsMainDomLoadedBound = true;
  const loadingOverlay = document.getElementById('loading-overlay');
  if (loadingOverlay) loadingOverlay.style.display = 'flex';


  // 1. Setup Routes
  route('login', mountLogin);
  route('pos', mountPos, [Roles.WAITER, Roles.MANAGER, Roles.SUPERADMIN]);
  route('kds', mountKds, [Roles.CHEF_BARTENDER, Roles.MANAGER, Roles.SUPERADMIN]);
  route('cfd', mountCfd);      // Public/Display
  route('dashboard', mountDashboard, [Roles.MANAGER, Roles.SUPERADMIN]);
  route('inventory', mountInventory, [Roles.MANAGER, Roles.SUPERADMIN]);
  route('staff', mountStaff);
  route('tables', mountTables, [Roles.WAITER, Roles.MANAGER, Roles.SUPERADMIN]);
  route('settings', mountSettings, [Roles.SUPERADMIN]);
  route('transactions', mountTransactions, [Roles.MANAGER, Roles.SUPERADMIN]);
  route('superadmin-dashboard', mountSuperAdminDashboard, [Roles.SUPERADMIN]);
  route('ai', mountAiAssistant);

  // Direction Key (ArrowUp/Down/Left/Right), Tab, and Enter Navigation for All Modals
  if (!document.getElementById('rms-modal-kbd-nav-styles')) {
    const kbdStyle = document.createElement('style');
    kbdStyle.id = 'rms-modal-kbd-nav-styles';
    kbdStyle.textContent = `
      .modal-overlay button:focus-visible,
      .modal-overlay [role="button"]:focus-visible,
      .modal-overlay [tabindex]:focus-visible,
      .payment-processor-modal button:focus-visible,
      #pos-change-calculator-overlay button:focus-visible,
      #charges-preset-modal button:focus-visible,
      #rms-shift-closed-screen button:focus-visible {
        outline: 2px solid #FFB703 !important;
        outline-offset: 2px !important;
        box-shadow: 0 0 0 4px rgba(255, 183, 3, 0.22) !important;
      }
      .modal-overlay input[type="radio"]:focus-visible,
      .modal-overlay input[type="checkbox"]:focus-visible,
      .payment-processor-modal input[type="checkbox"]:focus-visible,
      #charges-preset-modal input[type="radio"]:focus-visible,
      #charges-preset-modal input[type="checkbox"]:focus-visible {
        outline: 2px solid #FFB703 !important;
        outline-offset: 2px !important;
      }
      #pos-table-grid .pos-select-table-btn:focus-visible {
        border-color: #FFB703 !important;
        transform: translateY(-1px);
      }
    `;
    document.head.appendChild(kbdStyle);
  }

  document.addEventListener('keydown', (e) => {
    if (!e || typeof e.key !== 'string') return;
    const supportedKeys = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab', 'Enter'];
    if (!supportedKeys.includes(e.key)) return;

    // If custom confirm popover is open, its own keydown handler manages it
    const confirmPopover = document.getElementById('rms-confirm-popover');
    if (confirmPopover && confirmPopover.offsetHeight > 0) return;

    // Collect all visible modal containers
    const rawCandidates = Array.from(document.querySelectorAll(
      '.modal-overlay, .modal-backdrop, .payment-processor-modal, #pos-change-calculator-overlay, #charges-preset-modal, #printer-config-modal, #rms-shift-closed-screen, #wa-qr-modal, #audit-detail-modal, #kds-ticket-modal, #kds-decision-modal, #diag-confirm-modal, #diag-danger-modal, #staff-dropdown, [role="dialog"], .dialog-overlay'
    )).filter(m => {
      if (m.id === 'rms-confirm-popover') return false;
      if (m.classList.contains('hidden')) return false;
      const s = window.getComputedStyle(m);
      return s.display !== 'none' && s.visibility !== 'hidden' && m.offsetHeight > 0 && m.offsetWidth > 0;
    });

    if (rawCandidates.length === 0) return;

    // Keep outermost modal containers (avoid matching both .modal-overlay and an inner [role="dialog"])
    const modalOverlays = rawCandidates.filter(m => !rawCandidates.some(other => other !== m && other.contains(m)));
    // Sort by z-index ascending (DOM order as tiebreaker) so the topmost modal wins
    modalOverlays.sort((a, b) => {
      const zA = parseInt(window.getComputedStyle(a).zIndex, 10) || 0;
      const zB = parseInt(window.getComputedStyle(b).zIndex, 10) || 0;
      return zA - zB;
    });

    const topModal = modalOverlays[modalOverlays.length - 1];
    if (!topModal) return;

    const focusable = Array.from(topModal.querySelectorAll(
      'button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [role="button"]:not([disabled]), [role="option"]:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter(el => {
      const s = window.getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden' && el.offsetWidth > 0 && el.offsetHeight > 0;
    });

    if (focusable.length === 0) return;

    const isCloseBtn = (el) => {
      if (!el || el.tagName !== 'BUTTON') return false;
      const id = (el.id || '').toLowerCase();
      const cls = (el.className || '').toLowerCase();
      const txt = (el.textContent || '').trim().toLowerCase();
      return cls.includes('btn-icon') || cls.includes('pp-close') || cls.includes('modal-close') ||
             (cls.includes('pos-close-modal') && txt === 'close') ||
             id.includes('close') || txt === '×' || txt === 'close';
    };

    const focusElementCleanly = (target) => {
      if (!target) return;
      target.focus();
      try {
        target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } catch (_) {}
      // Ensure cursor is at the front (right end) of any text/numeric input when focused
      if (target.tagName === 'INPUT' && ['text', 'tel', 'url', 'search', 'password'].includes((target.type || 'text').toLowerCase())) {
        requestAnimationFrame(() => {
          try {
            const len = (target.value || '').length;
            target.setSelectionRange(len, len);
          } catch (_) {}
        });
      }
    };

    // Find best 2D spatial neighbor for ArrowUp / ArrowDown in multi-column grids, with sequential fallback
    const findVerticalTarget = (fromEl, direction) => {
      const fromRect = fromEl.getBoundingClientRect();
      const fromCx = fromRect.left + fromRect.width / 2;
      const fromCy = fromRect.top + fromRect.height / 2;

      // Group candidates that are clearly in rows below (direction > 0) or above (direction < 0)
      const ROW_TOLERANCE = 12;
      const dirCandidates = focusable.filter(cand => {
        if (cand === fromEl) return false;
        const r = cand.getBoundingClientRect();
        const cy = r.top + r.height / 2;
        return direction > 0 ? (cy - fromCy > ROW_TOLERANCE) : (fromCy - cy > ROW_TOLERANCE);
      });

      if (dirCandidates.length === 0) {
        const idx = focusable.indexOf(fromEl);
        const nextIdx = direction > 0
          ? (idx + 1) % focusable.length
          : (idx <= 0 ? focusable.length - 1 : idx - 1);
        return focusable[nextIdx];
      }

      // Find the nearest row in that vertical direction
      let minRowDy = Infinity;
      dirCandidates.forEach(cand => {
        const r = cand.getBoundingClientRect();
        const cy = r.top + r.height / 2;
        const dy = Math.abs(cy - fromCy);
        if (dy < minRowDy) minRowDy = dy;
      });

      // Among elements in that nearest row (within 24px of minRowDy), pick the one closest horizontally
      const nearestRowItems = dirCandidates.filter(cand => {
        const r = cand.getBoundingClientRect();
        const cy = r.top + r.height / 2;
        return Math.abs(Math.abs(cy - fromCy) - minRowDy) <= 24;
      });

      let best = nearestRowItems[0];
      let bestDx = Infinity;
      nearestRowItems.forEach(cand => {
        const r = cand.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const dx = Math.abs(cx - fromCx);
        if (dx < bestDx) {
          bestDx = dx;
          best = cand;
        }
      });
      return best;
    };

    const currentFocused = document.activeElement;
    const currentIndex = focusable.indexOf(currentFocused);

    // Pick smart initial element when user starts navigating with keys and nothing in the modal is focused yet
    const getInitialTarget = (preferLast = false) => {
      // Check if there is an active/selected item (e.g. current table button in Switch Table modal)
      const activeTableBtn = topModal.querySelector('.pos-select-table-btn.btn-primary');
      if (activeTableBtn && focusable.includes(activeTableBtn)) return activeTableBtn;
      const nonClose = focusable.filter(el => !isCloseBtn(el));
      const pool = nonClose.length > 0 ? nonClose : focusable;
      return preferLast ? pool[pool.length - 1] : pool[0];
    };

    // 1. Tab / Shift+Tab Navigation (trapped cleanly inside active modal)
    if (e.key === 'Tab') {
      e.preventDefault();
      if (currentIndex < 0) {
        focusElementCleanly(getInitialTarget(e.shiftKey));
        return;
      }
      const nextIdx = e.shiftKey
        ? (currentIndex <= 0 ? focusable.length - 1 : currentIndex - 1)
        : (currentIndex + 1) % focusable.length;
      focusElementCleanly(focusable[nextIdx]);
      return;
    }

    // 2. ArrowRight / ArrowLeft Navigation
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const isRight = e.key === 'ArrowRight';
      if (currentFocused && (currentFocused.tagName === 'INPUT' || currentFocused.tagName === 'TEXTAREA')) {
        const inputType = (currentFocused.type || 'text').toLowerCase();
        const isTextLike = !['radio', 'checkbox', 'button', 'submit', 'reset'].includes(inputType);
        if (isTextLike) {
          const valLen = (currentFocused.value || '').length;
          if (valLen > 0) {
            try {
              const selStart = currentFocused.selectionStart;
              const selEnd = currentFocused.selectionEnd;
              if (typeof selStart === 'number' && typeof selEnd === 'number') {
                if (isRight && (selStart !== selEnd || selEnd < valLen)) return;
                if (!isRight && (selStart !== selEnd || selStart > 0)) return;
              }
            } catch (_) {}
          }
        }
      }
      e.preventDefault();
      if (currentIndex < 0) {
        focusElementCleanly(getInitialTarget(!isRight));
        return;
      }
      const targetIdx = isRight
        ? (currentIndex + 1) % focusable.length
        : (currentIndex <= 0 ? focusable.length - 1 : currentIndex - 1);
      focusElementCleanly(focusable[targetIdx]);
      return;
    }

    // 3. ArrowDown / ArrowUp Navigation
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const isDown = e.key === 'ArrowDown';
      // Allow native Up/Down inside <select> when expanded or multi-line <textarea> when not at boundary
      if (currentFocused && currentFocused.tagName === 'TEXTAREA') {
        const val = currentFocused.value || '';
        if (val.includes('\n')) return;
      }
      e.preventDefault();
      if (currentIndex < 0) {
        focusElementCleanly(getInitialTarget(!isDown));
        return;
      }
      const target = findVerticalTarget(currentFocused, isDown ? 1 : -1);
      focusElementCleanly(target);
      return;
    }

    // 4. Enter Key to Select Focused Option or Submit Modal
    if (e.key === 'Enter') {
      // If Change Calculator is open, its dedicated handleKeydown handles Enter
      if (topModal.id === 'pos-change-calculator-overlay') return;

      // Allow Shift+Enter or plain Enter inside <textarea> for newlines (Ctrl+Enter submits)
      if (currentFocused && currentFocused.tagName === 'TEXTAREA' && !e.ctrlKey && !e.metaKey) {
        return;
      }

      // If a button or interactive role element is focused, click it directly
      if (currentFocused && topModal.contains(currentFocused)) {
        const role = (currentFocused.getAttribute('role') || '').toLowerCase();
        if (currentFocused.tagName === 'BUTTON' || role === 'button' || role === 'option' || role === 'menuitem') {
          e.preventDefault();
          currentFocused.click();
          return;
        }
        // Radio button: if not yet checked, check it; if already checked, submit the modal
        if (currentFocused.tagName === 'INPUT' && currentFocused.type === 'radio') {
          e.preventDefault();
          if (!currentFocused.checked) {
            currentFocused.click();
            return;
          }
        }
        // Checkbox: toggle on Enter when directly focused via keyboard navigation
        if (currentFocused.tagName === 'INPUT' && currentFocused.type === 'checkbox') {
          e.preventDefault();
          currentFocused.click();
          return;
        }
        // Inline mini-form inputs that have their own dedicated action button
        if (currentFocused.id === 'pos-custom-charge-name' || currentFocused.id === 'pos-custom-charge-amount') {
          const addCustomBtn = topModal.querySelector('#pos-add-custom-charge-btn');
          if (addCustomBtn && !addCustomBtn.disabled) {
            e.preventDefault();
            addCustomBtn.click();
            return;
          }
        }
        if (currentFocused.id === 'pos-audit-float-input') {
          const saveFloatBtn = topModal.querySelector('#pos-audit-float-save');
          if (saveFloatBtn && !saveFloatBtn.disabled) {
            e.preventDefault();
            saveFloatBtn.click();
            return;
          }
        }
      }

      // Otherwise find and trigger the modal's primary submit / preferred selection button
      const primarySelectors = [
        '#cpm-save:not([disabled])',
        '#pp-process:not([disabled])',
        '#pos-audit-close-z-btn:not([disabled])',
        '#pos-audit-done-btn:not([disabled])',
        '#pos-float-confirm:not([disabled])',
        '#pos-save-customer-btn:not([disabled])',
        '#pos-save-note-btn:not([disabled])',
        '#pos-apply-discount-btn:not([disabled])',
        '#rms-shift-closed-clockout:not([disabled])',
        '.pos-select-table-btn.btn-primary:not([disabled])',
        'button[type="submit"]:not([disabled])',
        '.btn-primary:not([disabled]):not(#tab-mode-z):not(#tab-mode-x)',
        '[id*="confirm"]:not([disabled])',
        '[id*="save"]:not([disabled])',
        '[id*="submit"]:not([disabled])'
      ];
      for (const sel of primarySelectors) {
        const btn = topModal.querySelector(sel);
        if (btn && !btn.disabled && btn.offsetWidth > 0 && btn.offsetHeight > 0) {
          e.preventDefault();
          btn.click();
          return;
        }
      }
    }
  });

  // 2. Setup Fast In-Memory Refresh
  let refreshSequence = 0;

  // Never let one slow/hung store request hold the refresh spinner forever.
  // The old implementation awaited every store with Promise.allSettled and had
  // no timeout, so one stuck fetch made the icon spin endlessly and prevented
  // the active screen from re-rendering.
  function settleWithin(promises, timeoutMs) {
    const tasks = promises
      .filter(Boolean)
      .map(p => Promise.resolve(p).catch(err => {
        console.warn('[FastRefresh] store sync failed:', err);
      }));
    let timer = null;
    const deadline = new Promise(resolve => {
      timer = setTimeout(resolve, timeoutMs);
    });
    return Promise.race([Promise.allSettled(tasks), deadline]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  function paintCurrentScreen() {
    try {
      if (typeof refreshCurrentRoute === 'function') refreshCurrentRoute();
      if (typeof updateGlobalUI === 'function') updateGlobalUI();
    } catch (err) {
      console.warn('[FastRefresh] re-render failed:', err);
    }
  }

  async function fastRefreshAppData(options = { showFeedback: true }) {
    const seq = ++refreshSequence;

    const refreshBtn = document.getElementById('global-refresh-btn');
    if (refreshBtn) {
      refreshBtn.classList.remove('ptr-icon--spinning');
      // Force a fresh animation without an unbounded CSS spin.
      void refreshBtn.offsetWidth;
      refreshBtn.classList.add('ptr-icon--spinning');
      refreshBtn.style.transition = 'transform 0.4s ease';
      refreshBtn.style.transform = 'rotate(360deg)';
    }

    try {
      if (options.showFeedback && typeof window.showToast === 'function') {
        window.showToast('Refreshing data...', 'info', 1000);
      }

      // Paint cached state immediately so the button always visibly does
      // something, even if the network is slow.
      paintCurrentScreen();

      if (isAuthenticated() && getToken()) {
        const syncs = [
          inventoryStore?.syncWithBackend ? inventoryStore.syncWithBackend(true) : null,
          posStore?.syncFromBackend ? posStore.syncFromBackend(true) : null,
          tableStore?.syncFromBackend ? tableStore.syncFromBackend(true) : null,
          staffStore?.syncWithBackend ? staffStore.syncWithBackend() : null,
          auditStore?.syncCurrentShiftFromBackend ? auditStore.syncCurrentShiftFromBackend() : null,
          kdsStore?.syncWithBackend ? kdsStore.syncWithBackend() : null,
          transactionStore?.syncWithBackend ? transactionStore.syncWithBackend() : null,
          notificationStore?.fetchUnread ? notificationStore.fetchUnread() : null,
          settingsStore?.syncFromBackend ? settingsStore.syncFromBackend() : null,
        ];
        // Local LAN should answer well under 2 s. If it does not, finish the
        // refresh from whatever data is already cached instead of hanging.
        await settleWithin(syncs, 2500);
      } else if (staffStore?.syncPublicRoster) {
        await settleWithin([staffStore.syncPublicRoster()], 1500);
      }

      if (seq !== refreshSequence) return;
      paintCurrentScreen();

      if (options.showFeedback && typeof window.showToast === 'function') {
        window.showToast('Updated!', 'success', 1200);
      }
    } catch (err) {
      console.warn('[FastRefresh] error during fast sync:', err);
    } finally {
      if (seq === refreshSequence) {
        if (refreshBtn) {
          refreshBtn.classList.remove('ptr-icon--spinning');
          refreshBtn.style.transform = '';
        }
      }
    }
  }

  if (typeof window !== 'undefined') {
    window.fastRefreshAppData = fastRefreshAppData;
  }

  // Setup Global Refresh Button
  const globalRefreshBtn = document.getElementById('global-refresh-btn');
  if (globalRefreshBtn) {
    globalRefreshBtn.addEventListener('click', async (e) => {
      // If user holds Shift, execute a full hard reload clearing all caches
      if (e.shiftKey) {
        if (typeof window.showToast === 'function') {
          window.showToast('Clearing cache and reloading...', 'info', 1500);
        }
        try {
          if ('caches' in window) {
            const cacheNames = await caches.keys();
            await Promise.all(cacheNames.map(name => caches.delete(name)));
          }
          if (navigator.serviceWorker) {
            const reg = await navigator.serviceWorker.getRegistration();
            if (reg && reg.waiting) {
              reg.waiting.postMessage({ type: 'SKIP_WAITING' });
            }
          }
        } catch (_) {}
        window.location.reload(true);
        return;
      }

      // Fast, zero-white-screen operational sync (<200ms)
      await fastRefreshAppData({ showFeedback: true });
    });
  }

  // 2b. Setup Header Timeclock Button
  const headerTimeclockBtn = document.getElementById('header-timeclock-btn');
  if (headerTimeclockBtn) {
    headerTimeclockBtn.addEventListener('click', async () => {
      headerTimeclockBtn.disabled = true;
      const origText = headerTimeclockBtn.innerHTML;
      headerTimeclockBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size: 18px; animation: spin 1s linear infinite;">hourglass_empty</span> Scanning...';
      
      showToast('Hardware Scanner Active: Place your finger firmly on the ZKTeco scanner.', 'info');
      
      try {
        const res = await fetch('/api/v1/time/clock-in-biometric', { method: 'POST' });
        const data = await res.json();

        if (!res.ok) {
          throw new Error(data.error || data.message || 'Biometric scan failed');
        }
        
        if (data.clocked_out) {
          showToast(`Clocked out successfully for ${data.staff?.name || ''}.`, 'success');
        } else {
          showToast(`Clocked in successfully for ${data.staff?.name || ''}.`, 'success');
        }
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        headerTimeclockBtn.disabled = false;
        headerTimeclockBtn.innerHTML = origText;
      }
    });
  }


  // 3. Setup Pull-to-Refresh Gesture
  let dragStartY = 0;
  let currentDragY = 0;
  let isDragging = false;
  let isPtrTriggered = false;
  const PTR_THRESHOLD = 75;

  const ptrIndicator = document.getElementById('ptr-indicator');
  const ptrPill = document.getElementById('ptr-pill');
  const ptrIcon = document.getElementById('ptr-icon');
  const ptrText = document.getElementById('ptr-text');
  const ptrBrand = document.getElementById('ptr-brand');
  const ptrLogoImg = document.getElementById('ptr-logo-img');

  function getAnimatableContainers() {
    const containers = [];
    const shell = document.querySelector('.app-shell');
    if (shell) containers.push(shell);
    const skeleton = document.getElementById('app-skeleton');
    if (skeleton && skeleton.style.display !== 'none') containers.push(skeleton);
    return containers;
  }

  function shouldBlockPtr(target) {
    // 1. Block when any drag or resize operation is active (calculator drag, POS cart resize, etc.)
    if (window.__rmsActiveDragOrResize || document.body.classList.contains('pos-resizing')) {
      return true;
    }

    // 2. Block when text is selected on the page
    try {
      const sel = window.getSelection ? window.getSelection() : null;
      if (sel && !sel.isCollapsed && String(sel.toString()).trim().length > 0) {
        return true;
      }
    } catch (_) {}

    // 3. Block when an input, textarea, select, or editable control is focused
    const activeEl = document.activeElement;
    if (activeEl && activeEl !== document.body && activeEl !== document.documentElement) {
      const tag = (activeEl.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || activeEl.isContentEditable) {
        return true;
      }
    }

    // 4. Block when the Change Calculator or any modal/dialog overlay is open on screen
    const calcOverlay = document.getElementById('pos-change-calculator-overlay');
    if (calcOverlay && calcOverlay.style.display !== 'none' && calcOverlay.offsetParent !== null) {
      return true;
    }
    const openModals = document.querySelectorAll('.modal-overlay, .modal-backdrop, .dialog-overlay, [role="dialog"], #rms-confirm-popover');
    for (let i = 0; i < openModals.length; i++) {
      const m = openModals[i];
      if (m && m.style.display !== 'none' && !m.classList.contains('hidden') && m.offsetParent !== null) {
        return true;
      }
    }

    // 5. Block when touching any interactive, draggable, resizable, floating, or navigation element
    if (target && typeof target.closest === 'function') {
      if (target.closest(
        '#pos-change-calculator-overlay, .pos-calc-container, #pos-calc-header, ' +
        '#pos-cart-resizer, .pos-cart-resizer, .pos-cart-resizer--dragging, #pos-cart-panel, ' +
        '#ai-pane-resizer, .ai-pane-resizer, .ai-pane-resizer--dragging, #ai-conversations-sidebar, ' +
        '.modal-overlay, .modal-backdrop, .dialog-overlay, [role="dialog"], #rms-confirm-popover, ' +
        '#staff-dropdown, .dropdown-menu, .custom-autocomplete-menu, ' +
        '.roster-shift-card, .floor-table, #tables-canvas, [draggable="true"], ' +
        'button, a, input, textarea, select, label, [role="button"], [role="slider"], [contenteditable="true"], ' +
        '.btn, .btn-icon, .app-header, .app-sidebar, .bottom-nav'
      )) {
        return true;
      }
    }

    return false;
  }

  function isAtTop(el) {
    if (shouldBlockPtr(el)) return false;
    let current = el;
    while (current && current !== document.body && current !== document.documentElement) {
      if (current.scrollTop > 0) return false;
      current = current.parentElement;
    }
    return window.scrollY === 0;
  }

  function handlePtrStart(y) {
    dragStartY = y;
    currentDragY = y;
    isDragging = true;
    isPtrTriggered = false;

    // Reset transitions for instantaneous, snappy touch/drag tracking
    const containers = getAnimatableContainers();
    containers.forEach(el => {
      el.style.transition = 'none';
    });
    if (ptrIndicator) {
      ptrIndicator.style.transition = 'none';
    }
    if (ptrIcon) {
      ptrIcon.style.transition = 'none';
      ptrIcon.classList.remove('ptr-icon--spinning');
    }
    if (ptrPill) {
      ptrPill.classList.remove('ptr-pill--active');
    }
    if (ptrText) {
      ptrText.textContent = 'Pull down to refresh';
      ptrText.style.color = '#ffffff';
    }
  }

  function handlePtrMove(y, e) {
    if (!isDragging || dragStartY === 0) return;
    currentDragY = y;
    const pullDistance = currentDragY - dragStartY;

    if (pullDistance > 0 && isAtTop(e.target)) {
      if (e.cancelable) e.preventDefault();

      // Smooth damped curve for dragging the whole app down
      const limitedAppDistance = Math.min(pullDistance * 0.45, 95);

      // 1. Visually drag the ENTIRE APP down!
      const containers = getAnimatableContainers();
      containers.forEach(el => {
        el.style.transform = `translateY(${limitedAppDistance}px)`;
      });

      // 2. Animate the UJ Kitchen pill indicator dropping into view
      if (ptrIndicator) {
        const progress = Math.min(pullDistance / PTR_THRESHOLD, 1);
        // Indicator starts at -80px and slides smoothly into view (+12px)
        const indicatorY = -80 + (progress * 92) + Math.max(0, (pullDistance - PTR_THRESHOLD) * 0.15);
        ptrIndicator.style.transform = `translateY(${Math.min(indicatorY, 32)}px)`;
        ptrIndicator.style.opacity = `${Math.min(progress * 1.25, 1)}`;
      }

      // 3. Rotate refresh icon smoothly
      if (ptrIcon) {
        ptrIcon.style.transform = `rotate(${pullDistance * 3.6}deg)`;
      }

      // 4. Threshold trigger state
      if (pullDistance >= PTR_THRESHOLD) {
        if (!isPtrTriggered) {
          isPtrTriggered = true;
          if (ptrText) {
            ptrText.textContent = 'Release to refresh';
            ptrText.style.color = '#FFB703';
          }
          if (ptrPill) {
            ptrPill.classList.add('ptr-pill--active');
          }
        }
      } else {
        if (isPtrTriggered) {
          isPtrTriggered = false;
          if (ptrText) {
            ptrText.textContent = 'Pull down to refresh';
            ptrText.style.color = '#ffffff';
          }
          if (ptrPill) {
            ptrPill.classList.remove('ptr-pill--active');
          }
        }
      }
    } else if (pullDistance < 0) {
      // Swiped up while dragging: reset
      isDragging = false;
      dragStartY = 0;
      resetPtrVisuals();
    }
  }

  async function handlePtrEnd() {
    if (!isDragging && dragStartY === 0) return;
    isDragging = false;

    const containers = getAnimatableContainers();

    if (isPtrTriggered) {
      // Hold app in refreshing state
      containers.forEach(el => {
        el.style.transition = 'transform 0.25s cubic-bezier(0.2, 0.9, 0.3, 1)';
        el.style.transform = 'translateY(65px)';
      });

      if (ptrIndicator) {
        ptrIndicator.style.transition = 'transform 0.25s cubic-bezier(0.2, 0.9, 0.3, 1), opacity 0.25s ease';
        ptrIndicator.style.transform = 'translateY(14px)';
        ptrIndicator.style.opacity = '1';
      }

      if (ptrPill) {
        ptrPill.classList.add('ptr-pill--active');
      }

      if (ptrText) {
        const brandName = (window.settingsStore ? (window.settingsStore.getBusinessName() || window.settingsStore.getGeneral()?.businessName) : '') || 'UJ Kitchen & Bar';
        ptrText.textContent = `Refreshing ${brandName}...`;
        ptrText.style.color = '#FFB703';
      }

      if (ptrIcon) {
        ptrIcon.classList.add('ptr-icon--spinning');
      }

      // Fast in-memory refresh without destroying static asset caches or white-screen reload
      await fastRefreshAppData({ showFeedback: false });

      if (ptrText) {
        ptrText.textContent = 'Updated!';
        ptrText.style.color = '#10B981';
      }

      setTimeout(() => {
        resetPtrVisuals();
      }, 350);

    } else {
      // Smoothly spring back to normal
      resetPtrVisuals();
    }

    dragStartY = 0;
    currentDragY = 0;
    isPtrTriggered = false;
  }

  function resetPtrVisuals() {
    const containers = getAnimatableContainers();
    containers.forEach(el => {
      el.style.transition = 'transform 0.35s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
      el.style.transform = 'translateY(0px)';
    });

    if (ptrIndicator) {
      ptrIndicator.style.transition = 'transform 0.3s ease-out, opacity 0.25s ease-out';
      ptrIndicator.style.transform = 'translateY(-80px)';
      ptrIndicator.style.opacity = '0';
    }

    if (ptrIcon) {
      ptrIcon.style.transition = 'transform 0.3s ease-out';
      ptrIcon.style.transform = 'rotate(0deg)';
      ptrIcon.classList.remove('ptr-icon--spinning');
    }

    if (ptrPill) {
      ptrPill.classList.remove('ptr-pill--active');
    }

    if (ptrText) {
      ptrText.textContent = 'Pull down to refresh';
      ptrText.style.color = '#ffffff';
    }
  }

  // Touch Events (Defer isAtTop check until actual downward drag occurs)
  let candidateTouchStartX = 0;
  let candidateTouchStartY = 0;
  let candidateTouchTarget = null;

  document.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1 && !shouldBlockPtr(e.target)) {
      candidateTouchStartX = e.touches[0].clientX;
      candidateTouchStartY = e.touches[0].clientY;
      candidateTouchTarget = e.target;
    } else {
      candidateTouchStartX = 0;
      candidateTouchStartY = 0;
      candidateTouchTarget = null;
      if (isDragging) {
        isDragging = false;
        dragStartY = 0;
        resetPtrVisuals();
      }
    }
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (shouldBlockPtr(candidateTouchTarget || e.target)) {
      candidateTouchStartX = 0;
      candidateTouchStartY = 0;
      candidateTouchTarget = null;
      if (isDragging) {
        isDragging = false;
        dragStartY = 0;
        resetPtrVisuals();
      }
      return;
    }

    if (!isDragging && candidateTouchStartY > 0 && e.touches.length === 1) {
      const dx = Math.abs(e.touches[0].clientX - candidateTouchStartX);
      const dy = e.touches[0].clientY - candidateTouchStartY;
      // Cancel candidate if user is dragging horizontally or upward
      if ((dx > 10 && dx > Math.abs(dy) * 0.6) || dy < -6) {
        candidateTouchStartX = 0;
        candidateTouchStartY = 0;
        candidateTouchTarget = null;
        return;
      }
      if (dy > 14 && isAtTop(candidateTouchTarget)) {
        handlePtrStart(candidateTouchStartY);
      }
    }
    if (isDragging && e.touches.length === 1) {
      handlePtrMove(e.touches[0].clientY, e);
    }
  }, { passive: false });

  document.addEventListener('touchend', () => {
    candidateTouchStartX = 0;
    candidateTouchStartY = 0;
    candidateTouchTarget = null;
    if (isDragging) {
      handlePtrEnd();
    }
  });

  document.addEventListener('touchcancel', () => {
    candidateTouchStartX = 0;
    candidateTouchStartY = 0;
    candidateTouchTarget = null;
    if (isDragging) {
      isDragging = false;
      dragStartY = 0;
      resetPtrVisuals();
    }
  });

  // â”€â”€ Pinch-to-Resize UI: Two-finger pinch scales text, icons, spacing & buttons
  // Pinch IN  (fingers together) â†’ smaller UI elements  (min 0.70x)
  // Pinch OUT (fingers apart)    â†’ larger  UI elements  (max 1.60x)
  // Works by updating --ui-font-scale CSS variable on :root, which cascades to:
  //   â€¢ All typography tokens  (--text-*-size / lh)
  //   â€¢ All spacing tokens     (--sp-* / --hit-target)
  //   â€¢ Material Symbols icons (--ui-icon-size)
  // The viewport is never scaled â€” layout reflows naturally at the new size.
  // Preference persisted in localStorage across sessions.
  (function initPinchUIResize() {
    const SCALE_KEY    = 'rms_ui_font_scale';
    const MIN_SCALE    = 0.55;
    const MAX_SCALE    = 1.60;
    const DEFAULT_SCALE = 1.0;
    // Dead-zone: ignore tiny accidental pinches under this pixel distance change
    const DEADZONE_PX  = 4;

    function readPersistedScale() {
      const candidates = [];
      try { candidates.push(safeGetStorage(SCALE_KEY)); } catch (_) {}
      try { candidates.push(localStorage.getItem(SCALE_KEY)); } catch (_) {}
      try { candidates.push(sessionStorage.getItem(SCALE_KEY)); } catch (_) {}
      for (const raw of candidates) {
        if (raw === null || raw === undefined || raw === '') continue;
        const parsed = parseFloat(raw);
        if (!isNaN(parsed) && parsed >= MIN_SCALE && parsed <= MAX_SCALE) {
          return parsed;
        }
      }
      return DEFAULT_SCALE;
    }

    // --- Restore persisted scale on boot ---
    let currentScale = readPersistedScale();
    document.documentElement.style.setProperty('--ui-font-scale', currentScale.toFixed(4));

    if (window.__rmsPinchResizeBound) return;
    window.__rmsPinchResizeBound = true;

    let pinchStartDist  = 0;
    let pinchStartScale = currentScale;
    let isPinching      = false;
    let gestureActive   = false;
    let gestureStartScale = currentScale;
    let toastDebounce   = null;
    let lastToastedPct  = -1;
    let lastTouchSaveAt = 0;

    // Triple-tap (touch) & triple-click (pointer/mouse) state to reset zoom to 100%
    let activeSingleTouch = null;
    let touchTapCount = 0;
    let lastTouchTapAt = 0;
    let touchTapOriginX = 0;
    let touchTapOriginY = 0;
    let ignoreMouseClicksUntil = 0;

    let mouseClickCount = 0;
    let lastMouseClickAt = 0;
    let mouseClickOriginX = 0;
    let mouseClickOriginY = 0;

    function getTouchDist(touches) {
      const dx = touches[0].clientX - touches[1].clientX;
      const dy = touches[0].clientY - touches[1].clientY;
      return Math.sqrt(dx * dx + dy * dy);
    }

    function saveScale() {
      const serialized = currentScale.toFixed(4);
      try { safeSetStorage(SCALE_KEY, serialized); } catch (_) {}
      try { localStorage.setItem(SCALE_KEY, serialized); } catch (_) {}
      try { sessionStorage.setItem(SCALE_KEY, serialized); } catch (_) {}
    }

    function applyScale(scale, persistNow = false) {
      currentScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
      document.documentElement.style.setProperty('--ui-font-scale', currentScale.toFixed(4));
      if (persistNow) {
        saveScale();
      }
    }

    function isExcludedFromTripleReset(target) {
      if (!target || typeof target.closest !== 'function') return false;
      return !!target.closest(
        'input, textarea, select, [contenteditable="true"], .keypad-btn, .qty-counter, .qty-counter__btn, .pos-inc-btn, .pos-dec-btn'
      );
    }

    function resetToDefaultViewSize() {
      const prevPct = Math.round(currentScale * 100);
      clearTimeout(toastDebounce);
      applyScale(DEFAULT_SCALE, true);
      lastToastedPct = 100;
      if (typeof window.showToast === 'function') {
        window.showToast(
          prevPct === 100 ? 'UI Size: Default (100%)' : 'UI Size reset to default (100%)',
          'success',
          1400
        );
      }
      try {
        if (window.scrollX !== 0) window.scrollTo({ left: 0, behavior: 'auto' });
      } catch (_) {}
    }

    function showSizeToast() {
      const pct = Math.round(currentScale * 100);
      if (pct === lastToastedPct) return;
      lastToastedPct = pct;
      clearTimeout(toastDebounce);
      toastDebounce = setTimeout(() => {
        if (typeof window.showToast === 'function') {
          const label = pct < 100 ? `UI Size: ${pct}% (pinch out to enlarge)` :
                        pct > 100 ? `UI Size: ${pct}% (pinch in to reduce)`   :
                                    'UI Size: Default (100%)';
          window.showToast(label, 'info', 1200);
        }
      }, 120);
    }

    // Ensure persisted immediately even if bootstrapped from one storage mirror
    saveScale();

    document.addEventListener('touchstart', (e) => {
      if (document.getElementById('ai-receipt-lightbox')) return;

      if (e.touches.length === 1) {
        activeSingleTouch = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
          time: Date.now(),
          target: e.target,
        };
      } else {
        activeSingleTouch = null;
        touchTapCount = 0;
      }

      if (e.touches.length === 2) {
        if (e.cancelable) e.preventDefault();
        isPinching = true;
        gestureActive = false;
        pinchStartDist  = getTouchDist(e.touches);
        pinchStartScale = currentScale;

        // Cancel any active single-finger PTR so they don't interfere
        if (isDragging) {
          isDragging = false;
          dragStartY = 0;
          resetPtrVisuals();
        }
        candidateTouchStartY = 0;
        candidateTouchTarget = null;
      }
    }, { capture: true, passive: false });

    document.addEventListener('touchmove', (e) => {
      if (document.getElementById('ai-receipt-lightbox')) return;

      if (activeSingleTouch && e.touches.length === 1) {
        const dx = e.touches[0].clientX - activeSingleTouch.x;
        const dy = e.touches[0].clientY - activeSingleTouch.y;
        if (Math.hypot(dx, dy) > 24) {
          activeSingleTouch = null;
        }
      }

      if (e.touches.length === 2 && !isPinching) {
        isPinching = true;
        gestureActive = false;
        pinchStartDist  = getTouchDist(e.touches);
        pinchStartScale = currentScale;
        activeSingleTouch = null;
        touchTapCount = 0;
        if (isDragging) {
          isDragging = false;
          dragStartY = 0;
          resetPtrVisuals();
        }
      }

      if (!isPinching || e.touches.length !== 2) return;
      if (e.cancelable) e.preventDefault(); // block native browser zoom

      const dist = getTouchDist(e.touches);
      if (pinchStartDist === 0) return;

      // Ignore tiny accidental pinches (dead-zone)
      if (Math.abs(dist - pinchStartDist) < DEADZONE_PX) return;

      const ratio = dist / pinchStartDist;
      const now = Date.now();
      const shouldPersist = (now - lastTouchSaveAt) >= 80;
      if (shouldPersist) lastTouchSaveAt = now;
      applyScale(pinchStartScale * ratio, shouldPersist);
      showSizeToast();
    }, { capture: true, passive: false });

    document.addEventListener('touchend', (e) => {
      if (document.getElementById('ai-receipt-lightbox')) return;

      if (isPinching && e.touches.length < 2) {
        isPinching = false;
        pinchStartDist = 0;
        saveScale();
        activeSingleTouch = null;
        touchTapCount = 0;
        return;
      }

      if (activeSingleTouch && e.touches.length === 0 && e.changedTouches && e.changedTouches.length === 1) {
        const t = e.changedTouches[0];
        const now = Date.now();
        ignoreMouseClicksUntil = now + 700;
        const moveDist = Math.hypot(t.clientX - activeSingleTouch.x, t.clientY - activeSingleTouch.y);
        const tapDuration = now - activeSingleTouch.time;
        const tapTarget = activeSingleTouch.target || e.target;
        activeSingleTouch = null;

        if (moveDist <= 24 && tapDuration <= 350 && !isExcludedFromTripleReset(tapTarget)) {
          const withinTime = (now - lastTouchTapAt) <= 450;
          const withinRadius = Math.hypot(t.clientX - touchTapOriginX, t.clientY - touchTapOriginY) <= 48;
          if (withinTime && withinRadius) {
            touchTapCount += 1;
          } else {
            touchTapCount = 1;
            touchTapOriginX = t.clientX;
            touchTapOriginY = t.clientY;
          }
          lastTouchTapAt = now;
          if (touchTapCount >= 3) {
            touchTapCount = 0;
            lastTouchTapAt = 0;
            resetToDefaultViewSize();
          }
        } else {
          touchTapCount = 0;
        }
      }
    }, { capture: true, passive: true });

    document.addEventListener('touchcancel', () => {
      activeSingleTouch = null;
      touchTapCount = 0;
      if (isPinching) {
        isPinching = false;
        pinchStartDist = 0;
        saveScale();
      }
    }, { capture: true, passive: true });

    // Prevent native iOS/iPadOS Safari pinch zoom so layout reflows with equal card widths
    document.addEventListener('gesturestart', (e) => {
      if (document.getElementById('ai-receipt-lightbox')) return;
      if (e.cancelable) e.preventDefault();
      if (!isPinching) {
        gestureActive = true;
        gestureStartScale = currentScale;
      }
    }, { passive: false });

    document.addEventListener('gesturechange', (e) => {
      if (document.getElementById('ai-receipt-lightbox')) return;
      if (e.cancelable) e.preventDefault();
      if (gestureActive && !isPinching && typeof e.scale === 'number' && e.scale > 0) {
        applyScale(gestureStartScale * e.scale, false);
        showSizeToast();
      }
    }, { passive: false });

    document.addEventListener('gestureend', (e) => {
      if (e.cancelable) e.preventDefault();
      if (gestureActive) {
        gestureActive = false;
        saveScale();
      }
    }, { passive: false });

    // Triple-click with mouse/trackpad returns UI to default view size
    document.addEventListener('click', (e) => {
      const now = Date.now();
      if (now < ignoreMouseClicksUntil || e.pointerType === 'touch') return;
      if (isExcludedFromTripleReset(e.target)) {
        mouseClickCount = 0;
        return;
      }
      if (e.detail >= 3) {
        mouseClickCount = 0;
        lastMouseClickAt = 0;
        resetToDefaultViewSize();
        return;
      }
      const withinTime = (now - lastMouseClickAt) <= 450;
      const withinRadius = Math.hypot(e.clientX - mouseClickOriginX, e.clientY - mouseClickOriginY) <= 32;
      if (withinTime && withinRadius) {
        mouseClickCount += 1;
      } else {
        mouseClickCount = 1;
        mouseClickOriginX = e.clientX;
        mouseClickOriginY = e.clientY;
      }
      lastMouseClickAt = now;
      if (mouseClickCount >= 3) {
        mouseClickCount = 0;
        lastMouseClickAt = 0;
        resetToDefaultViewSize();
      }
    }, true);

    // Keyboard Ctrl/Cmd +/- and Ctrl/Cmd + Wheel are left to native WebView2/browser zoom
    // so the whole window/modal scales naturally, while 2-finger pinch scales text & icons only.

    // Guarantee durability across browser reload, tab close, or APK pause
    window.addEventListener('pagehide', saveScale);
    window.addEventListener('beforeunload', saveScale);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') saveScale();
    });

    // Expose globally — callable from Settings or scripts
    window.__setUiSize = function(scale) {
      const n = parseFloat(scale);
      if (isNaN(n)) return currentScale;
      applyScale(n, true);
      return currentScale;
    };
    window.__resetUiSize = function() {
      resetToDefaultViewSize();
    };
    window.__resetUiFontScale = window.__resetUiSize; // backward compat alias
    window.__getUiFontScale   = function() { return currentScale; };
  })();

  // Mouse Drag Events (Desktop click-and-drag down)
  let isMouseDragging = false;
  let candidateMouseStartY = 0;
  let candidateMouseTarget = null;

  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, input, select, textarea, a, .modal, .modal-backdrop, #notification-dropdown, [contenteditable="true"]')) {
      return;
    }
    if (e.clientY <= 150) {
      candidateMouseStartY = e.clientY;
      candidateMouseTarget = e.target;
    }
  });

  document.addEventListener('mousemove', (e) => {
    if (!isMouseDragging && candidateMouseStartY > 0) {
      const dy = e.clientY - candidateMouseStartY;
      if (dy > 8 && isAtTop(candidateMouseTarget)) {
        isMouseDragging = true;
        handlePtrStart(candidateMouseStartY);
      }
    }
    if (isMouseDragging) {
      handlePtrMove(e.clientY, e);
    }
  });

  document.addEventListener('mouseup', () => {
    candidateMouseStartY = 0;
    candidateMouseTarget = null;
    if (isMouseDragging) {
      isMouseDragging = false;
      handlePtrEnd();
    }
  });

  // Trackpad Two-Finger Pull Down
  let wheelAccumulator = 0;
  let wheelTimer = null;
  document.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) return;
    if (e.deltaY < 0 && isAtTop(e.target)) {
      if (!isDragging) {
        handlePtrStart(0);
        wheelAccumulator = 0;
      }
      wheelAccumulator += Math.abs(e.deltaY) * 0.7;
      handlePtrMove(wheelAccumulator, e);

      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => {
        handlePtrEnd();
        wheelAccumulator = 0;
      }, 180);
    } else if (e.deltaY > 0 && isDragging) {
      clearTimeout(wheelTimer);
      isDragging = false;
      wheelAccumulator = 0;
      resetPtrVisuals();
    }
  }, { passive: false });


  // 4. Hydrate App State in background so cached screens and login render instantaneously
  const hasBootCache = !isAuthenticated() || !!(
    safeGetStorage('rms_settings') ||
    safeGetStorage('rms_inventory_items') ||
    safeGetStorage('rms_staff') ||
    safeGetStorage('rms_tables') ||
    safeGetStorage('rms_transactions')
  );
  window.__appStatus = hasBootCache ? 'SUCCESS' : 'LOADING';
  window.__appError = null;
  
  const skeletonEl = document.getElementById('app-skeleton');
  const errorEl = document.getElementById('app-error');
  const shellEl = document.querySelector('.app-shell');
  const retryBtn = document.getElementById('app-error-retry');
  
  if (retryBtn) {
    retryBtn.addEventListener('click', () => window.location.reload());
  }

  const revealShellNow = () => {
    window.__appStatus = 'SUCCESS';
    if (skeletonEl) skeletonEl.style.display = 'none';
    if (errorEl) errorEl.style.display = 'none';
    if (shellEl) {
      shellEl.style.display = '';
      shellEl.style.opacity = '1';
    }
  };

  if (hasBootCache) {
    revealShellNow();
    window.dispatchEvent(new Event('rms:app-hydrated'));
  }

  const handleAppReady = () => {
    const wasReady = window.__appStatus === 'SUCCESS';
    revealShellNow();
    if (!wasReady) {
      window.dispatchEvent(new Event('rms:app-hydrated'));
    }

    if (typeof notificationStore !== 'undefined' && notificationStore.hydrateLocalNotifications) {
      notificationStore.hydrateLocalNotifications();
    }
    checkAndShowLateModal();
  };

  const handleAppError = (err) => {
    if (window.__appStatus === 'SUCCESS') return;
    window.__appStatus = 'ERROR';
    window.__appError = err;
    if (skeletonEl) skeletonEl.style.display = 'none';
    if (shellEl) shellEl.style.display = 'none';
    if (errorEl) errorEl.style.display = 'flex';
    window.dispatchEvent(new Event('rms:app-hydrated'));
  };

  bootstrapApp().then(handleAppReady).catch(handleAppError);

  // 4. Init Router - mounts the screen
  initRouter();

  if (loadingOverlay) loadingOverlay.style.display = 'none';

  // 4. Bind Global UI
  bindGlobalEvents();
  updateGlobalUI();
  updateNotificationUI();
  window.__RMS_APP_BOOTED = true;

  // Auto-sync when WebSocket reconnects.
  // ws.js emits '__connected' (not 'OPEN') on every successful WS open.
  // On reconnect after a drop we do a lightweight re-sync of inventory and
  // transactions so any native-side changes made while offline are instantly
  // reflected on the smart client without a full page reload.
  let hasConnectedOnce = false;
  ws.on('__connected', () => {
    if (!hasConnectedOnce) {
      hasConnectedOnce = true;
      return; // First connection — bootstrap already handled initial sync
    }
    if (!isAuthenticated()) return;
    // Lightweight catch-up: re-fetch inventory and transactions.
    // A full bootstrapApp() would unmount and remount the entire screen which
    // is disruptive. These two stores cover the most time-sensitive data.
    Promise.allSettled([
      inventoryStore.syncWithBackend().catch(err => console.warn('[WS:reconnect] inventory sync:', err)),
      transactionStore.syncWithBackend
        ? transactionStore.syncWithBackend().catch(err => console.warn('[WS:reconnect] tx sync:', err))
        : Promise.resolve(),
      transactionStore.syncQueue
        ? transactionStore.syncQueue().catch(err => console.warn('[WS:reconnect] tx queue:', err))
        : Promise.resolve(),
      import('./refundOutbox.js')
        .then(({ flushRefundQueue }) => flushRefundQueue())
        .catch(err => console.warn('[WS:reconnect] refund queue:', err)),
    ]);
  });

  // Re-run on hash change to update UI shell
  window.addEventListener('hashchange', () => {
    updateGlobalUI();
    if (isAuthenticated() && !ws.isConnected) initRealtime();
    checkAndShowLateModal();
  });

  // Offline UI Logic
  const offlineIndicator = document.getElementById('offline-indicator');
  let offlineToastShown = false;
  
  const handleConnectivityChange = () => {
    if (!navigator.onLine) {
      if (offlineIndicator) offlineIndicator.style.display = 'flex';
      if (!offlineToastShown) {
        if (typeof window.showToast === 'function') {
          window.showToast("No fear, you dey offline mode now. Be patient  you no say 9ja we dey!", "error", 8000);
        }
        offlineToastShown = true;
      }
    } else {
      if (offlineIndicator) offlineIndicator.style.display = 'none';
      if (offlineToastShown) {
        if (typeof window.showToast === 'function') {
          window.showToast("We Back Online!!", "success", 4000);
        }
        offlineToastShown = false;
      }
      
      // Flush offline orders and financial outboxes
      Promise.all([
        import('./ws.js'),
        import('./api.js')
      ]).then(([{ flushOfflineOrders }, apiFns]) => {
        if (flushOfflineOrders) flushOfflineOrders(apiFns);
        if (transactionStore.syncQueue) {
          transactionStore.syncQueue().catch(err => console.warn('[Offline] Failed to flush transaction queue', err));
        }
        import('./refundOutbox.js')
          .then(({ flushRefundQueue }) => flushRefundQueue())
          .catch(err => console.warn('[Offline] Failed to flush refund queue', err));
      }).catch(err => console.error('[Offline] Failed to flush queue', err));
    }
  };

  window.addEventListener('online', handleConnectivityChange);
  window.addEventListener('offline', handleConnectivityChange);
  // Initial check
  handleConnectivityChange();

  // 5. Subscribe to staffStore so sidebar updates when permissions change live
  staffStore.subscribe(() => {
    if (isAuthenticated()) updateSidebarPermissions();
  });

  notificationStore.subscribe(() => {
    if (typeof window.updateNotificationUI === 'function') {
      window.updateNotificationUI();
    }
  });

  // 5b. Auto-reconnect ESC/POS printer if a previously authorized port exists
  if (isAuthenticated() && isWebSerialSupported()) {
    const hw = settingsStore.getHardware();
    if (hw.posPrinter && hw.posPrinter !== 'none') {
      escpos.autoConnect().then(ok => {
        if (ok) console.log('[Main] ESC/POS printer auto-reconnected');
      });
    }
  }

  // 6. Subscribe to settingsStore for live brand UI updates
  settingsStore.subscribe(() => {
    updateBrandUI();
  });
  // Initial brand render
  updateBrandUI();
});/* ── Brand UI (Dynamic Store Name & Logo — Header Only) ──────────────────── */

function updateBrandUI() {
  const general = settingsStore.getGeneral();
  const name = (general.businessName || '').trim();
  const logo = (general.businessLogo || '').trim();
  const hasLogo = logo !== '';
  const hasName = name !== '';

  // ── Top Header Brand ──
  const headerLogo = document.getElementById('header-brand-logo');
  const headerLogoImg = document.getElementById('header-brand-logo-img');
  const headerName = document.getElementById('header-brand-name');

  if (headerLogo && headerLogoImg && headerName) {
    // Hide logo completely in the top header, as requested by user
    headerLogo.style.display = 'none';
    
    // Conditional Name: hide text label entirely when no name provided
    if (hasName) {
      headerName.textContent = name;
      headerName.style.display = '';
    } else {
      headerName.style.display = 'none';
    }
  }

  // ── Sidebar Header Brand ──
  const sidebarDefaultIcon = document.getElementById('sidebar-default-icon');
  const sidebarCustomLogo = document.getElementById('sidebar-custom-logo');
  if (sidebarDefaultIcon && sidebarCustomLogo) {
    if (hasLogo) {
      sidebarDefaultIcon.style.display = 'none';
      sidebarCustomLogo.src = logo;
      sidebarCustomLogo.style.display = '';
    } else {
      sidebarDefaultIcon.style.display = '';
      sidebarCustomLogo.style.display = 'none';
    }
  }

  // ── Sidebar Footer Brand Badge ──
  const badge = document.getElementById('sidebar-brand-badge');
  const badgeImg = document.getElementById('sidebar-brand-badge-img');
  const badgeName = document.getElementById('sidebar-brand-badge-name');

  if (badge && badgeImg && badgeName) {
    if (hasLogo) {
      badgeImg.src = logo;
      badgeImg.alt = name || '';
      badgeImg.style.display = '';
    } else {
      badgeImg.style.display = 'none';
    }
    if (hasName) {
      badgeName.textContent = name;
      badgeName.style.display = '';
      badge.style.display = '';
    } else if (hasLogo) {
      // Logo only, no name — still show badge with just the image
      badgeName.style.display = 'none';
      badge.style.display = '';
    } else {
      // Neither logo nor name — hide the entire badge
      badge.style.display = 'none';
    }
  }

  // ── Pull-to-Refresh Brand Badge ──
  const ptrBrand = document.getElementById('ptr-brand');
  const ptrLogoImg = document.getElementById('ptr-logo-img');
  if (ptrBrand) {
    ptrBrand.textContent = hasName ? name : 'UJ Kitchen & Bar';
  }
  if (ptrLogoImg) {
    ptrLogoImg.src = hasLogo ? logo : '/img/uj-logo.png';
  }
}

window.updateHeaderBrand = updateBrandUI;
window.updateBrandUI = updateBrandUI;

/* ── Notification UI ────────────────────────────────────────────────────── */

export const updateNotificationUI = function () {
  if (typeof window.notificationStore === 'undefined') return;

  const rawNotifications = window.notificationStore.notifications || [];
  // Task 3: Bell notifications should ONLY be for orders in the active workspace
  const notifications = rawNotifications.filter(n => {
    if (!n) return false;
    const type = String(n.type || '').toLowerCase();
    if (type !== 'order') return false;
    if (typeof window.notificationStore.isForActiveWorkspace === 'function') {
      return window.notificationStore.isForActiveWorkspace(n);
    }
    return true;
  });

  const badge = document.getElementById('notification-badge');
  const countText = document.getElementById('notification-count-text');
  const listEl = document.getElementById('notification-list');

  if (!badge || !listEl || !countText) return;

  if (notifications.length > 0) {
    badge.style.display = 'flex';
    badge.textContent = notifications.length;
    countText.textContent = `${notifications.length} New`;
  } else {
    badge.style.display = 'none';
    countText.textContent = `0 New`;
  }

  if (notifications.length === 0) {
    listEl.innerHTML = `<div style="padding:24px; text-align:center; color:var(--color-on-surface-variant); font-size:12px;">No new notifications.</div>`;
    return;
  }

  listEl.innerHTML = notifications.map(notif => {
    const timeStr = new Date(notif.created_at || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

    // ── Icon & colour by type / severity ─────────────────────────────────
    const typeIconMap = {
      order:       { icon: 'receipt_long',   color: '#3B82F6', bg: 'rgba(59,130,246,0.1)' },
      inventory:   { icon: 'inventory_2',    color: '#FFB703', bg: 'rgba(255,184,3,0.1)' },
      staff:       { icon: 'badge',          color: '#8B5CF6', bg: 'rgba(139,92,246,0.1)' },
      transaction: { icon: 'payments',       color: '#10B981', bg: 'rgba(16,185,129,0.1)' },
      table:       { icon: 'table_bar',      color: '#F59E0B', bg: 'rgba(245,158,11,0.1)' },
      printer:     { icon: 'print',          color: '#EF4444', bg: 'rgba(239,68,68,0.1)' },
    };

    const typeMeta = typeIconMap[notif.type] || { icon: 'notifications', color: 'var(--color-primary)', bg: 'rgba(74,207,142,0.1)' };
    let { icon, color, bg } = typeMeta;

    // Severity overrides colour
    if (notif.severity === 'WARNING') { color = '#FFB703'; bg = 'rgba(255,184,3,0.1)'; icon = icon || 'warning'; }
    if (notif.severity === 'CRITICAL') { color = '#EF4444'; bg = 'rgba(239,68,68,0.1)'; icon = 'error'; }

    // Human-readable type label
    const typeLabel = {
      order:       'ORDER',
      inventory:   'INVENTORY',
      staff:       'STAFF',
      transaction: 'TRANSACTION',
      table:       'TABLE',
      printer:     'PRINTER',
    }[notif.type] || (notif.type || 'ALERT').toUpperCase();

    return `
        <div class="notification-item" data-id="${notif.id}" style="padding:12px 16px; border-bottom:1px solid var(--color-surface-container-high); cursor:pointer; display:flex; gap:12px; align-items:flex-start; transition:background 0.2s; position:relative; overflow:hidden; touch-action:pan-y; flex-shrink: 0;">
          <div style="width:36px; height:36px; border-radius:50%; background:${bg}; color:${color}; display:flex; align-items:center; justify-content:center; flex-shrink:0;">
            <span class="material-symbols-outlined" style="font-size:18px;">${icon}</span>
          </div>
          <div style="flex:1;">
            <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
              <span style="font-weight:700; font-size:13px; color:var(--color-on-surface);">${typeLabel}</span>
              <span style="font-size:10px; color:var(--color-on-surface-variant);">${timeStr}</span>
            </div>
            <div style="font-size:12px; color:var(--color-on-surface-variant); margin-bottom:8px;">${notif.message}</div>
          </div>
          <div class="notification-close" data-id="${notif.id}" style="color:var(--color-on-surface-variant); font-size:16px; cursor:pointer; padding:4px;">
            <span class="material-symbols-outlined" style="font-size:16px;">close</span>
          </div>
        </div>
      `;
  }).join('');

  // Bind interactions on each notification item
  listEl.querySelectorAll('.notification-item').forEach(itemEl => {
    // ── Hover tint ──────────────────────────────────────────────────────
    itemEl.addEventListener('mouseover', () => {
      if (!itemEl._swiping) itemEl.style.background = 'var(--color-surface-container-low)';
    });
    itemEl.addEventListener('mouseout', () => {
      if (!itemEl._swiping) itemEl.style.background = 'transparent';
    });

    // ── Click → route & dismiss ─────────────────────────────────────────
    itemEl.addEventListener('click', (e) => {
      if (itemEl._swipeDismissed) return;
      if (e.target.closest('.notification-close')) return;
      document.getElementById('notification-dropdown').style.display = 'none';
      const id = itemEl.dataset.id;
      const notif = notifications.find(n => n.id === id);
      if (notif && window.NotificationRouter) {
        window.NotificationRouter.route(notif);
        window.notificationStore.markAsRead(id);
      }
    });

    // ── Close button ────────────────────────────────────────────────────
    const closeBtn = itemEl.querySelector('.notification-close');
    if (closeBtn) {
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        _dismissNotifEl(itemEl, closeBtn.dataset.id);
      });
    }

    // ── Swipe-to-dismiss (pointer events — works on touch & mouse) ───────
    const SWIPE_THRESHOLD = 70;   // px needed to confirm dismiss
    const SWIPE_SPEED     = 0.25; // transition seconds for the slide-out
    let startX = 0;
    let currentX = 0;
    let isDragging = false;

    itemEl.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.notification-close')) return;
      startX = e.clientX;
      currentX = 0;
      isDragging = true;
      itemEl._swiping = false;
      itemEl.setPointerCapture(e.pointerId);
      itemEl.style.transition = 'none';
      itemEl.style.userSelect = 'none';
    });

    itemEl.addEventListener('pointermove', (e) => {
      if (!isDragging) return;
      currentX = e.clientX - startX;
      if (Math.abs(currentX) > 8) {
        itemEl._swiping = true;
        itemEl.style.background = 'transparent';
        itemEl.style.transform = `translateX(${currentX}px)`;
        // Fade as it moves out
        const ratio = Math.min(Math.abs(currentX) / SWIPE_THRESHOLD, 1);
        itemEl.style.opacity = String(1 - ratio * 0.6);
      }
    });

    itemEl.addEventListener('pointerup', () => {
      if (!isDragging) return;
      isDragging = false;
      itemEl.style.userSelect = '';

      if (Math.abs(currentX) >= SWIPE_THRESHOLD) {
        // Crossed threshold — slide fully off and dismiss
        const dir = currentX > 0 ? 1 : -1;
        itemEl.style.transition = `transform ${SWIPE_SPEED}s ease, opacity ${SWIPE_SPEED}s ease`;
        itemEl.style.transform = `translateX(${dir * 120}%)`;
        itemEl.style.opacity = '0';
        setTimeout(() => {
          _dismissNotifEl(itemEl, itemEl.dataset.id);
        }, SWIPE_SPEED * 1000);
      } else {
        // Snap back
        itemEl.style.transition = `transform 0.2s ease, opacity 0.2s ease`;
        itemEl.style.transform = 'translateX(0)';
        itemEl.style.opacity = '1';
        setTimeout(() => {
          itemEl._swiping = false;
          itemEl.style.transition = '';
        }, 220);
      }
    });

    itemEl.addEventListener('pointercancel', () => {
      isDragging = false;
      itemEl._swiping = false;
      itemEl.style.transform = 'translateX(0)';
      itemEl.style.opacity = '1';
      itemEl.style.transition = '';
      itemEl.style.userSelect = '';
    });
  });

  // Helper: animate height-collapse then mark as read
  function _dismissNotifEl(el, id) {
    if (el._swipeDismissed) return;
    el._swipeDismissed = true;
    el.style.transition = 'max-height 0.22s ease, padding 0.22s ease, opacity 0.15s ease';
    el.style.overflow  = 'hidden';
    el.style.maxHeight = el.offsetHeight + 'px';
    el.style.opacity   = '0';
    // Force reflow then collapse
    requestAnimationFrame(() => {
      el.style.maxHeight = '0';
      el.style.padding   = '0';
    });
    setTimeout(() => {
      el.remove();
      window.notificationStore.markAsRead(id);
    }, 230);
  }
};

window.updateNotificationUI = updateNotificationUI;

/* ── Global UI State ────────────────────────────────────────────────────── */

function bindGlobalEvents() {
  if (window.__rmsGlobalEventsBound) return;
  window.__rmsGlobalEventsBound = true;

  // Theme Toggle Button
  const themeBtn = document.getElementById('theme-toggle-btn');
  let lastThemeToggle = 0;
  if (themeBtn) {
    themeBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      const now = Date.now();
      if (now - lastThemeToggle < 300) return; // debounce double-fires
      lastThemeToggle = now;
      const newTheme = toggleTheme();
      showToast(`Switched to ${newTheme === 'dark' ? 'Dark Mode' : 'Light Mode'}`, 'info');
    });
  }

    // CFD Launch Button
  const navCfdBtn = document.getElementById('nav-cfd-btn');
  let isLaunchingCfd = false;
  if (navCfdBtn) {
    // Show the button to everyone (do not hide)
    navCfdBtn.style.display = '';

    navCfdBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (isLaunchingCfd) return;
      isLaunchingCfd = true;

      // Carry the active workspace AND this terminal's id into the display URL.
      const cfdWorkspace = (typeof getWorkspaceId === 'function' ? (getWorkspaceId() || '') : '').toUpperCase() || 'RESTAURANT';
      const terminalId = getTerminalId();

      const cfdUrl = `${window.location.pathname}?fresh=1&cfd=1&workspace=${encodeURIComponent(cfdWorkspace)}&terminalId=${encodeURIComponent(terminalId)}#/cfd`;
      const fullCfdUrl = new URL(cfdUrl, window.location.href).href;

      try {
        // 1. Direct native WebView2 binding (RMS-NATIVE.exe or RMS-Client.exe)
        if (typeof window.launchClientCFD === 'function') {
          await window.launchClientCFD(fullCfdUrl);
          showToast('Customer Display Launched on Second Monitor', 'success');
          broadcastCartToCFD();
          return;
        }

        // 2. Native backend API fallback (when viewed through web browser)
        const host = window.location.hostname;
        const isEpos = new URLSearchParams(window.location.search).get('is_epos') === '1';
        const isNativeServer = (host === 'localhost' || host === '127.0.0.1') && !isEpos;

        if (isNativeServer) {
          try {
            const { api } = await import('./api.js');
            await api.post('/system/launch-cfd', { workspace: cfdWorkspace, terminal_id: terminalId });
            showToast('Customer Display Launched on Host PC', 'success');
            broadcastCartToCFD();
            return;
          } catch (err) {
            console.warn('[CFD] Backend launch failed, trying window.open:', err);
          }
        }

        // 3. Browser popup fallback for tablets / remote browser tabs
        const secondLeft = window.screen.width;
        const secondTop  = 0;
        const secondW    = window.screen.availWidth;
        const secondH    = window.screen.availHeight;

        const cfdWin = window.open(
          cfdUrl,
          `cfd_window_${terminalId}`,
          `popup=yes,left=${secondLeft},top=${secondTop},width=${secondW},height=${secondH}`
        );
        if (cfdWin) {
          setTimeout(() => { try { cfdWin.moveTo(secondLeft, secondTop); cfdWin.resizeTo(secondW, secondH); } catch(_) {} }, 500);
          showToast('Customer Display Opened in New Window', 'success');
        } else {
          showToast('Popup blocked. Please allow popups for Customer Display.', 'warning');
        }
      } catch (err) {
        console.error('[CFD] Launch failed:', err);
        showToast('Failed to launch Customer Display: ' + err.message, 'error');
      } finally {
        setTimeout(() => { isLaunchingCfd = false; }, 2000);
      }
    });

    function broadcastCartToCFD() {
      import('./posStore.js').then(({ posStore }) => {
        let syncCount = 0;
        const syncInterval = setInterval(() => {
          try {
            const cart = posStore.getCurrentCart();
            if (cart.length > 0) {
              ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: posStore.getCurrentTable(), items: cart } });
            }
          } catch (_) {}
          syncCount++;
          if (syncCount >= 4) clearInterval(syncInterval);
        }, 1200);
      }).catch(() => {});
    }
  }

  // Mobile Logout Button
  const mobileLogoutBtn = document.getElementById('mobile-logout-btn');
  if (mobileLogoutBtn) {
    mobileLogoutBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      handleLogoutAttempt();
    });
  }

  // Mobile Menu, Cart FAB, & Backdrop Interactions
  const mobileMenuBtn = document.getElementById('mobile-menu-btn');
  const mobileCartFab = document.getElementById('mobile-cart-fab');
  const mobileBackdrop = document.getElementById('mobile-backdrop');

  if (mobileMenuBtn) {
    mobileMenuBtn.addEventListener('click', () => {
      document.body.classList.add('sidebar-open');
    });
  }

  if (mobileCartFab) {
    mobileCartFab.addEventListener('click', () => {
      document.body.classList.add('cart-drawer-open');
    });
  }

  if (mobileBackdrop) {
    mobileBackdrop.addEventListener('click', () => {
      document.body.classList.remove('sidebar-open');
      document.body.classList.remove('cart-drawer-open');
    });
  }

  // Close sidebar on nav click for mobile
  document.querySelectorAll('.sidebar__nav-link').forEach(link => {
    link.addEventListener('click', () => {
      document.body.classList.remove('sidebar-open');
    });
  });

  const logoutBtn = document.getElementById('logout-btn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      handleLogoutAttempt();
    });
  }

  function handleLogoutAttempt() {
    let pendingCount = 0;
    let heldCount = 0;

    if (typeof window.posStore !== 'undefined') {
      try { window.posStore.purgeEmptyOrders(); } catch (err) { console.warn('[Logout] ghost purge failed', err); }
      const blockers = window.posStore.getLogoutBlockers();
      pendingCount = blockers.pendingCount;
      heldCount = blockers.heldCount;
    } else {
      try {
        const rawState = safeGetStorage('rms_pos_state');
        if (rawState) {
          const state = JSON.parse(rawState);
          const currentWs = safeGetStorage('rms_workspace_id') || '';
          if (state.openTabs) {
            pendingCount = Object.keys(state.openTabs).filter(tblKey => {
              const tab = state.openTabs[tblKey];
              if (!tab || !Array.isArray(tab.cart) || tab.cart.length === 0) return false;
              let tabWs = tab.workspaceId || '';
              if (tabWs === '') tabWs = 'RESTAURANT';
              if (currentWs === '') return tabWs === 'RESTAURANT' || tabWs === 'BAR_GRILL';
              return tabWs === currentWs;
            }).length;
          }
          if (state.heldOrders) {
            heldCount = state.heldOrders.filter(h => !h.deleted && Array.isArray(h.cart) && h.cart.length > 0).length;
          }
        }
      } catch (err) {}
    }

    const doLogout = () => {
      document.body.classList.remove('sidebar-open');
      clearSession();
      navigate('login');
    };

    if (pendingCount === 0 && heldCount === 0) {
      doLogout();
      return;
    }

    let modal = document.getElementById('logout-warning-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'logout-warning-modal';
      modal.className = 'modal-overlay';
      modal.style.display = 'none';
      modal.style.zIndex = '99999';
      modal.innerHTML = `
        <div class="modal card" style="max-width:400px; text-align:center;">
          <span class="material-symbols-outlined" style="font-size:48px; color:#FFB703; margin-bottom:16px;">warning</span>
          <h3 class="text-headline-sm text-on-surface" style="margin-bottom:8px;">Active Bills Remaining</h3>
          <p id="logout-warning-text" class="text-body-md text-on-surface-variant" style="margin-bottom:24px;"></p>
          <div style="display:flex; flex-direction:column; gap:12px;">
            <button id="btn-logout-cancel" class="btn btn-primary" style="width:100%;">shey you no go clear those bills first</button>
            <button id="btn-logout-confirm" class="btn btn-ghost" style="width:100%; color:#E63946;">i go run am later</button>
          </div>
        </div>
      `;
      document.body.appendChild(modal);
    }

    const textEl = modal.querySelector('#logout-warning-text');
    let msgParts = [];
    if (pendingCount > 0) msgParts.push(`${pendingCount} pending bill${pendingCount > 1 ? 's' : ''}`);
    if (heldCount > 0) msgParts.push(`${heldCount} held order${heldCount > 1 ? 's' : ''}`);
    textEl.textContent = `You still have ${msgParts.join(' and ')} active.`;

    modal.style.display = 'flex';

    const cancelBtn = modal.querySelector('#btn-logout-cancel');
    const confirmBtn = modal.querySelector('#btn-logout-confirm');

    const newCancelBtn = cancelBtn.cloneNode(true);
    const newConfirmBtn = confirmBtn.cloneNode(true);
    cancelBtn.parentNode.replaceChild(newCancelBtn, cancelBtn);
    confirmBtn.parentNode.replaceChild(newConfirmBtn, confirmBtn);

    newCancelBtn.addEventListener('click', () => {
      modal.style.display = 'none';
      if (window.location.hash !== '#/pos') {
        navigate('pos');
      }
      setTimeout(() => {
        const targetBtnId = pendingCount > 0 ? 'btn-open-pending-bills' : 'btn-open-held-orders';
        const targetBtn = document.getElementById(targetBtnId);
        if (targetBtn) {
          targetBtn.click();
        } else {
          const checkExist = setInterval(() => {
            const btn = document.getElementById(targetBtnId);
            if (btn) {
              btn.click();
              clearInterval(checkExist);
            }
          }, 100);
          setTimeout(() => clearInterval(checkExist), 2000);
        }
      }, 100);
    });

    newConfirmBtn.addEventListener('click', () => {
      modal.style.display = 'none';
      doLogout();
    });
  }

  // Global 401 Unauthorized Session Guard
  window.addEventListener('rms:unauthorized', () => {
    document.body.classList.remove('sidebar-open');
    clearSession();
    ws.disconnect();
    navigate('login');
    showToast('Session expired or unauthorized. Please re-enter your PIN.', 'warning');
  });

  // ── + New Order Button ───────────────────────────────────────────────
  document.getElementById('btn-new-order').addEventListener('click', async () => {
    const currentCart = posStore.getCurrentCart();
    const hasItems = currentCart && currentCart.length > 0;

    const startFresh = () => {
      const orderNum = posStore.resetOrderState();
      navigate('pos');
      // Auto-focus the scanner / search input once POS mounts
      // Use a short delay so the POS screen has time to render
      setTimeout(() => {
        const scanInput = document.getElementById('pos-scanner-manual-input');
        const searchInput = document.getElementById('top-search-input');
        if (scanInput) scanInput.focus();
        else if (searchInput) searchInput.focus();
        showToast(`New Order started — Walk-in`, 'success');
      }, 180);
    };

    if (hasItems) {
      // Use custom in-app confirm instead of native browser confirm()
      const tableLabel = posStore.getCurrentTable();
      const triggerEl = document.getElementById('btn-new-order') || document.querySelector('[data-action="new-order"]');
      const choice = await showConfirm(
        `Table ${tableLabel} has an active order. Put it on hold and start a new one?`,
        triggerEl,
        { okLabel: 'Hold & Start New' }
      );
      if (choice) {
        posStore.holdCurrentOrder(`Table ${tableLabel} (auto-held)`);
        startFresh();
      }
      // If the user cancels, do nothing — keep current cart intact
    } else {
      startFresh();
    }
  });

  // Mobile Bottom Nav
  document.querySelectorAll('.bottom-nav__item').forEach(el => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      const target = el.getAttribute('href').replace('#/', '');
      navigate(target);
    });
  });

  // Top Header Live Inventory Search & Autocomplete
  const searchInput = document.getElementById('top-search-input');
  const searchDropdown = document.getElementById('top-search-dropdown');

  if (searchInput && searchDropdown) {
    // Debounce timer for grid search
    let _gridSearchTimer = null;

    searchInput.addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      if (!q) {
        searchDropdown.style.display = 'none';
        searchDropdown.innerHTML = '';
        // Restore grid immediately when cleared
        setGridSearch('');
        return;
      }

      // ── Debounced grid filter (200ms) ───────────────────────────────
      clearTimeout(_gridSearchTimer);
      _gridSearchTimer = setTimeout(() => setGridSearch(q), 200);

      const allItems = inventoryStore.getAll();
      const matches = allItems.filter(i =>
        i.name.toLowerCase().includes(q) ||
        (i.sku && i.sku.toLowerCase().includes(q))
      ).slice(0, 6);

      if (matches.length === 0) {
        searchDropdown.innerHTML = `
          <div style="padding:12px; text-align:center; color:var(--color-on-surface-variant); font-size:12px;">
            No items found matching "${q}"
          </div>
        `;
        searchDropdown.style.display = 'flex';
        return;
      }

      searchDropdown.innerHTML = matches.map((item, idx) => {
        const isOutOfStock = item.quantity <= 0;
        const isLowStock = item.quantity > 0 && item.quantity <= (item.minThreshold || 6);
        const uom = (item.uom || 'pcs').toUpperCase();

        let badge = `<span class="chip" style="background:rgba(75,220,161,0.15); color:var(--color-tertiary-container); font-size:10px;">${item.quantity} ${uom}</span>`;
        if (isOutOfStock) {
          badge = `<span class="chip" style="background:rgba(147,0,10,0.3); color:var(--color-error); font-size:10px;">OUT OF STOCK</span>`;
        } else if (isLowStock) {
          badge = `<span class="chip" style="background:rgba(255,184,0,0.2); color:#FFB703; font-size:10px;">LOW: ${item.quantity} ${uom}</span>`;
        }

        return `
          <div class="search-suggest-item" data-id="${item.id}" style="${isOutOfStock ? 'opacity:0.6;' : ''}">
            <div style="display:flex; align-items:center; gap:10px;">
              <img src="${item.image || 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=400'}" style="width:36px; height:36px; border-radius:6px; object-fit:cover;">
              <div>
                <div style="font-size:13px; font-weight:600; color:var(--color-on-surface);">${item.name}</div>
                <div style="font-size:11px; font-family:var(--font-mono); color:var(--color-on-surface-variant);">${item.sku || 'SKU-N/A'}</div>
              </div>
            </div>
            <div style="text-align:right;">
              <div class="text-price text-primary" style="font-size:13px;">${formatCurrency(item.sellingPrice || item.price || 0)}</div>
              <div class="mt-1">${badge}</div>
            </div>
          </div>
        `;
      }).join('');

      searchDropdown.style.display = 'flex';
    });

    // Click item in dropdown to add directly to active POS cart
    searchDropdown.addEventListener('click', (e) => {
      const suggestRow = e.target.closest('.search-suggest-item');
      if (suggestRow) {
        const id = suggestRow.dataset.id;
        const item = inventoryStore.getById(id);
        if (item) {
          // If not currently on POS screen, route there first
          const currentHash = window.location.hash.replace(/^#\/?/, '');
          if (currentHash !== 'pos') {
            navigate('pos');
          }
          addItemToActiveCart(item);
          searchInput.value = '';
          searchDropdown.style.display = 'none';
          setGridSearch('');  // restore grid after selection
        }
      }
    });

    // Close dropdown on outside click — but keep the input text and grid filter state!
    document.addEventListener('click', (e) => {
      if (!searchInput.contains(e.target) && !searchDropdown.contains(e.target)) {
        searchDropdown.style.display = 'none';
      }
    });

    // Enter key hides the dropdown (locks in the grid search); Escape clears everything
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        searchDropdown.style.display = 'none';
      } else if (e.key === 'Escape') {
        searchInput.value = '';
        searchDropdown.style.display = 'none';
        searchDropdown.innerHTML = '';
        setGridSearch('');
      }
    });
  }

  // Notification Bell with Dropdown
  const bellBtn = document.getElementById('notification-bell-btn');
  const notifDropdown = document.getElementById('notification-dropdown');
  if (bellBtn && notifDropdown) {
    bellBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const isOpen = window.getComputedStyle(notifDropdown).display !== 'none';
      const moreMenu = document.getElementById('mobile-header-more-dropdown');
      const moreBtnEl = document.getElementById('mobile-header-more-btn');
      if (moreMenu) moreMenu.style.display = 'none';
      if (moreBtnEl) moreBtnEl.setAttribute('aria-expanded', 'false');
      const wsMenu = document.getElementById('mobile-ws-dropdown');
      const wsBtnEl = document.getElementById('mobile-ws-btn');
      if (wsMenu) wsMenu.style.display = 'none';
      if (wsBtnEl) wsBtnEl.setAttribute('aria-expanded', 'false');
      const printerPop = document.getElementById('header-printer-popover');
      if (printerPop) printerPop.style.display = 'none';

      notifDropdown.style.display = isOpen ? 'none' : 'block';
      if (!isOpen && typeof window.updateNotificationUI === 'function') {
        window.updateNotificationUI();
      }
    });

    document.addEventListener('click', (e) => {
      if (!notifDropdown.contains(e.target) && !bellBtn.contains(e.target)) {
        notifDropdown.style.display = 'none';
      }
    });
  }

  // Mobile Header Overflow Menu & Mobile Search Drawer
  const mobileMoreWrap = document.getElementById('mobile-header-more-wrap');
  const mobileMoreBtn = document.getElementById('mobile-header-more-btn');
  const mobileMoreDropdown = document.getElementById('mobile-header-more-dropdown');
  const topHeader = document.getElementById('top-header');
  const mobileSearchCloseBtn = document.getElementById('mobile-search-close-btn');

  const closeMobileHeaderMore = () => {
    if (mobileMoreDropdown) mobileMoreDropdown.style.display = 'none';
    if (mobileMoreBtn) mobileMoreBtn.setAttribute('aria-expanded', 'false');
  };

  if (mobileMoreBtn && mobileMoreDropdown) {
    mobileMoreBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const currentDisplay = window.getComputedStyle(mobileMoreDropdown).display;
      const willOpen = currentDisplay === 'none';
      const wsMenu = document.getElementById('mobile-ws-dropdown');
      if (wsMenu) wsMenu.style.display = 'none';
      if (notifDropdown) notifDropdown.style.display = 'none';
      const printerPop = document.getElementById('header-printer-popover');
      if (printerPop) printerPop.style.display = 'none';

      // Sync live offline indicator + theme label
      const offlineInd = document.getElementById('offline-indicator');
      const mobOffline = document.getElementById('mobile-menu-offline-badge');
      if (mobOffline && offlineInd) {
        mobOffline.style.display = offlineInd.style.display !== 'none' ? 'inline-block' : 'none';
      }
      const mobThemeLabel = document.getElementById('mobile-menu-theme-label');
      const mobThemeIcon = document.getElementById('mobile-menu-theme-icon');
      if (mobThemeLabel && mobThemeIcon) {
        const isLight = document.documentElement.classList.contains('light') || document.documentElement.dataset.theme === 'light';
        mobThemeIcon.textContent = isLight ? 'dark_mode' : 'light_mode';
        mobThemeLabel.textContent = isLight ? 'Switch to Dark Mode' : 'Switch to Light Mode';
      }

      // Hide Search entry if user lacks search permission
      const mobSearchBtn = document.getElementById('mobile-menu-search-btn');
      const searchBox = document.querySelector('.top-header__search');
      if (mobSearchBtn && searchBox) {
        mobSearchBtn.style.display = searchBox.style.display === 'none' ? 'none' : 'flex';
      }

      mobileMoreDropdown.style.display = willOpen ? 'flex' : 'none';
      mobileMoreBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });

    document.addEventListener('click', (e) => {
      if (mobileMoreWrap && !mobileMoreWrap.contains(e.target)) {
        closeMobileHeaderMore();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeMobileHeaderMore();
        if (topHeader) topHeader.classList.remove('top-header--mobile-search');
      }
    });
  }

  document.getElementById('mobile-header-search-btn')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeMobileHeaderMore();
    const wsMenu = document.getElementById('mobile-ws-dropdown');
    if (wsMenu) wsMenu.style.display = 'none';
    if (notifDropdown) notifDropdown.style.display = 'none';
    const printerPop = document.getElementById('header-printer-popover');
    if (printerPop) printerPop.style.display = 'none';
    if (topHeader && searchInput) {
      const willOpen = !topHeader.classList.contains('top-header--mobile-search');
      topHeader.classList.toggle('top-header--mobile-search', willOpen);
      if (willOpen) {
        setTimeout(() => searchInput.focus(), 40);
      } else if (searchDropdown) {
        searchDropdown.style.display = 'none';
      }
    }
  });
  document.getElementById('mobile-menu-search-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeMobileHeaderMore();
    if (topHeader && searchInput) {
      topHeader.classList.add('top-header--mobile-search');
      setTimeout(() => searchInput.focus(), 40);
    }
  });
  mobileSearchCloseBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (topHeader) topHeader.classList.remove('top-header--mobile-search');
    if (searchDropdown) searchDropdown.style.display = 'none';
  });
  document.getElementById('mobile-menu-refresh-btn')?.addEventListener('click', () => {
    closeMobileHeaderMore();
    document.getElementById('global-refresh-btn')?.click();
  });
  document.getElementById('mobile-menu-theme-btn')?.addEventListener('click', () => {
    closeMobileHeaderMore();
    themeBtn?.click();
  });
  document.getElementById('mobile-menu-printer-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeMobileHeaderMore();
    const popover = document.getElementById('header-printer-popover');
    if (popover) {
      const isVisible = popover.style.display === 'block';
      popover.style.display = isVisible ? 'none' : 'block';
      if (!isVisible) updatePrinterStatus();
    }
  });
  document.getElementById('mobile-menu-timeclock-btn')?.addEventListener('click', () => {
    closeMobileHeaderMore();
    document.getElementById('header-timeclock-btn')?.click();
  });
  document.getElementById('mobile-menu-logout-btn')?.addEventListener('click', () => {
    closeMobileHeaderMore();
    if (logoutBtn) logoutBtn.click();
    else if (mobileLogoutBtn) mobileLogoutBtn.click();
  });
}

/* ── Sidebar Permission Map ──────────────────────────────────────────────── */

/** Maps sidebar data-route values to the permission key required to see them.
 *  Any route not granted is completely hidden. */
export const SIDEBAR_ROUTE_PERMS = {
  pos: 'Enter Orders',
  tables: 'View Own Tables',
  kds: 'Fulfill Orders',
  dashboard: 'View Dashboard',
  inventory: 'Manage Inventory',
  staff: 'Manage Staff',
  transactions: 'View Reports',
  settings: 'Manage Roles',
  ai: 'Use UJ Assistant',
};

function updateSidebarPermissions() {
  const user = getCurrentUser();
  if (!user) return;
  const userRole = user.role || user.Role;
  const userId = user.id || user.sub || user.user_id;

  // 1. Desktop sidebar navigation links
  document.querySelectorAll('.sidebar__nav-link[data-route]').forEach(link => {
    const route = link.dataset.route;
    const requiredPerm = SIDEBAR_ROUTE_PERMS[route];
    if (!requiredPerm) return;
    const allowed = staffStore.hasStaffPermission(userId, userRole, requiredPerm);
    link.style.display = allowed ? '' : 'none';
  });

  // 2. "+ New Order" Primary CTA Button in Sidebar
  const newOrderBtn = document.getElementById('btn-new-order');
  if (newOrderBtn) {
    const canOrder = staffStore.hasStaffPermission(userId, userRole, 'Enter Orders');
    newOrderBtn.style.display = canOrder ? '' : 'none';
  }

  // 3. "Launch CFD" external link in Sidebar
  const cfdLink = document.getElementById('nav-cfd-btn');
  if (cfdLink) {
    cfdLink.style.display = ''; // Show for everyone
  }

  // 4. Mobile Bottom Navigation Tabs
  document.querySelectorAll('.bottom-nav__item').forEach(item => {
    const href = item.dataset.href || item.getAttribute('href') || '';
    const route = item.dataset.route || href.replace(/^#\/?/, '').split('?')[0].split('/')[0];
    const requiredPerm = SIDEBAR_ROUTE_PERMS[route];
    if (requiredPerm) {
      const allowed = staffStore.hasStaffPermission(userId, userRole, requiredPerm);
      item.style.display = allowed ? '' : 'none';
    } else if (route === 'cfd' || href.includes('cfd')) {
      const canCfd = staffStore.hasStaffPermission(userId, userRole, 'View Dashboard');
      item.style.display = canCfd ? '' : 'none';
    }
  });

  // 5. Header Search Bar (hide if user cannot order or manage inventory)
  const searchContainer = document.querySelector('.top-header__search');
  const mobHeaderSearchBtn = document.getElementById('mobile-header-search-btn');
  const canSearch = staffStore.hasPermission(userRole, 'Enter Orders') ||
    staffStore.hasPermission(userRole, 'Manage Inventory');
  if (searchContainer) {
    searchContainer.style.display = canSearch ? '' : 'none';
  }
  if (mobHeaderSearchBtn) {
    mobHeaderSearchBtn.classList.toggle('is-hidden-perm', !canSearch);
  }
}

function updateGlobalUI() {
  const isAuth = isAuthenticated();
  const urlParams = new URLSearchParams(window.location.search);
  const isCfdMode = urlParams.get('cfd') === '1' || urlParams.get('is_cfd') === '1' || urlParams.get('mode') === 'cfd';
  const hash = isCfdMode ? 'cfd' : (window.location.hash.replace(/^#\/?/, '') || 'login');

  // Strict POS Route Guarding for Cart Trigger
  document.body.setAttribute('data-route', hash);

  const sidebar = document.getElementById('sidebar');
  const header = document.getElementById('top-header');
  const bottomNav = document.getElementById('bottom-nav');
  const appContainer = document.getElementById('app-container');

  // Hide shell elements for Login and CFD
  if (!isAuth || hash === 'cfd' || isCfdMode) {
    document.body.classList.toggle('rms-login-active', !isAuth && hash !== 'cfd' && !isCfdMode);
    if (sidebar) sidebar.style.display = 'none';
    if (header) {
      header.style.display = 'none';
      header.classList.remove('header-with-sidebar');
    }
    if (bottomNav) bottomNav.style.display = 'none';
    if (appContainer) {
      appContainer.classList.remove('canvas-with-sidebar');
      // Force the main-content container itself to be zero-margin so the
      // CFD position:fixed overlay truly starts at (0,0) of the viewport.
      if (hash === 'cfd' || isCfdMode) {
        appContainer.style.marginLeft = '0';
        appContainer.style.width = '100%';
        document.body.style.margin = '0';
        document.body.style.padding = '0';
        document.body.style.overflow = 'hidden';
        document.documentElement.style.margin = '0';
        document.documentElement.style.padding = '0';
        document.documentElement.style.overflow = 'hidden';
      }
    }
    if (hash === 'cfd' || isCfdMode) {
      const smartPill = document.getElementById('rms-smart-client-pill');
      if (smartPill) smartPill.style.display = 'none';
      const smartModal = document.getElementById('rms-smart-client-modal');
      if (smartModal) smartModal.style.display = 'none';
    }
    return;
  }
  // Restore main-content margin when leaving CFD
  if (appContainer) {
    appContainer.style.marginLeft = '';
    appContainer.style.width = '';
  }
  if (document.body) document.body.style.overflow = '';
  if (document.documentElement) document.documentElement.style.overflow = '';

  document.body.classList.remove('rms-login-active');

  // Show shell for POS, KDS, Dashboard
  if (sidebar) sidebar.style.display = 'flex';
  if (header) {
    header.style.display = 'flex';
    header.classList.add('header-with-sidebar');
  }

  // Mobile nav logic (hide on desktop via CSS, but toggle active state here)
  document.querySelectorAll('.bottom-nav__item').forEach(link => {
    const linkTarget = link.dataset.href || link.getAttribute('href') || (link.dataset.route ? `#/${link.dataset.route}` : '');
    link.classList.toggle('bottom-nav__item--active', linkTarget === `#/${hash}`);
  });

  // Desktop sidebar layout
  if (window.innerWidth >= 768 && appContainer) {
    appContainer.classList.add('canvas-with-sidebar');
  }

  // Update Header User Info with time-based greeting
  const user = getCurrentUser();
  if (user) {
    const userName = user.name || user.sub || 'Staff';
    const greeting = getGreeting();
    const headerUserName = document.getElementById('header-user-name');
    if (headerUserName) headerUserName.textContent = `${greeting}, ${userName}`;
    const mobUserName = document.getElementById('mobile-menu-user-name');
    if (mobUserName) mobUserName.textContent = `${greeting}, ${userName}`;
    const roleEl = document.getElementById('header-user-role');
    if (roleEl) roleEl.style.display = 'none';
  }
  const mobThemeLabel = document.getElementById('mobile-menu-theme-label');
  const mobThemeIcon = document.getElementById('mobile-menu-theme-icon');
  if (mobThemeLabel && mobThemeIcon) {
    const isLight = document.documentElement.classList.contains('light') || document.documentElement.dataset.theme === 'light';
    mobThemeIcon.textContent = isLight ? 'dark_mode' : 'light_mode';
    mobThemeLabel.textContent = isLight ? 'Switch to Dark Mode' : 'Switch to Light Mode';
  }

  // Mount workspace selector for global users
  const wsSelectorContainer = document.getElementById('workspace-selector-container');
  if (wsSelectorContainer) {
    mountWorkspaceSelector(wsSelectorContainer);
  }

  // Enforce sidebar permissions from live state
  updateSidebarPermissions();

  // Update printer status in sidebar
  updatePrinterStatus();

  // Live Clock
  updateClock();
  if (!window.clockInterval) {
    window.clockInterval = setInterval(updateClock, 1000);
  }
}

function updateClock() {
  const d = new Date();
  const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const el = document.getElementById('header-clock');
  if (el) el.textContent = timeStr;
  const mobClock = document.getElementById('mobile-menu-clock');
  if (mobClock) mobClock.textContent = timeStr;
}
window.updateGlobalUI = updateGlobalUI;

function getGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

/* ── Printer & Hardware Status Header Indicator ─────────────────────────── */

let printerStatusCache = null;
let printerStatusInterval = null;
let lastPrinterStatusFetchTime = 0;
let inFlightPrinterStatusPromise = null;

function escStr(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export async function updatePrinterStatus(force = false) {
  const now = Date.now();
  if (!force && (now - lastPrinterStatusFetchTime) < 1500) {
    if (inFlightPrinterStatusPromise) return inFlightPrinterStatusPromise;
    return;
  }
  if (inFlightPrinterStatusPromise) {
    return inFlightPrinterStatusPromise;
  }

  inFlightPrinterStatusPromise = (async () => {
    try {
      lastPrinterStatusFetchTime = Date.now();
      await _performUpdatePrinterStatus();
    } finally {
      inFlightPrinterStatusPromise = null;
    }
  })();

  return inFlightPrinterStatusPromise;
}

async function _performUpdatePrinterStatus() {
  const headerDot = document.getElementById('header-printer-dot');
  const headerLabel = document.getElementById('header-printer-label');
  const headerBtn = document.getElementById('header-printer-btn');
  const stationsList = document.getElementById('header-printer-stations-list');
  const queueBar = document.getElementById('header-printer-queue-bar');
  const queueText = document.getElementById('header-printer-queue-text');
  const wsLabel = document.getElementById('header-printer-ws-label');

  // Legacy elements if present in sidebar/modals
  const legacyDot = document.getElementById('printer-status-dot');
  const legacyText = document.getElementById('printer-status-text');
  const legacyBadge = document.getElementById('printer-status-badge');

  const token = (typeof getToken === 'function') ? getToken() : null;
  const curWs = (typeof getWorkspaceId === 'function') ? getWorkspaceId() : '';
  const headers = {};
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  if (curWs) {
    headers['X-Workspace-ID'] = curWs;
  }

  const queryUrl = (curWs && curWs !== 'ALL')
    ? `/api/v1/printers/status?workspace_id=${encodeURIComponent(curWs)}`
    : '/api/v1/printers/status';

  try {
    const res = await fetch(queryUrl, { headers });

    let data;
    if (res.ok) {
      data = await res.json();
    } else {
      data = {
        status: 'offline',
        queue_count: 0,
        printers: [],
        stations: {},
        all_reachable: false,
        total_printers: 0
      };
    }

    const printerItems = (data.printers && data.printers.length > 0) ? data.printers : [];
    const pendingJobs = data.queue_count || 0;
    const isEscposPrinting = typeof escpos !== 'undefined' && escpos.isPrinting;
    const isEscposConnected = typeof escpos !== 'undefined' && escpos.isConnected;

    // Check if any enabled printer is offline
    let anyEnabledOffline = false;
    let enabledCount = 0;
    for (const p of printerItems) {
      if (p.enabled !== false) {
        enabledCount++;
        if (!p.online) {
          anyEnabledOffline = true;
          break;
        }
      }
    }
    if (printerItems.length === 0 && !data.all_reachable && !isEscposConnected) {
      anyEnabledOffline = true;
    }

    // Reset transient session failure flags if reachability confirmed
    if (data.all_reachable && !anyEnabledOffline) {
      if (typeof settingsStore !== 'undefined') {
        if (typeof settingsStore.setExclusivePrinterOffline === 'function') settingsStore.setExclusivePrinterOffline(false);
        if (typeof settingsStore.setGrillPrinterOffline === 'function') settingsStore.setGrillPrinterOffline(false);
      }
    }

    // Session-based offline flags from settingsStore
    const exclusiveOffline = (typeof settingsStore !== 'undefined' && settingsStore.getExclusivePrinterOffline) ? settingsStore.getExclusivePrinterOffline().offline : false;
    const grillOffline = (typeof settingsStore !== 'undefined' && settingsStore.getGrillPrinterOffline) ? settingsStore.getGrillPrinterOffline().offline : false;

    let finalStatus = 'ready'; // 'ready' (green), 'queue_active' (yellow), 'offline' (red)
    if (data.status === 'offline' || anyEnabledOffline || exclusiveOffline || grillOffline) {
      finalStatus = 'offline';
    } else if (data.status === 'queue_active' || pendingJobs > 0 || isEscposPrinting) {
      finalStatus = 'queue_active';
    } else {
      finalStatus = 'ready';
    }

    printerStatusCache = {
      status: finalStatus,
      queue_count: pendingJobs,
      printers: printerItems,
      updatedAt: Date.now()
    };

    // Update Header Badge (Clean UI: only color dot + icon, no text label)
    if (headerLabel) {
      headerLabel.textContent = '';
      headerLabel.style.display = 'none';
    }

    const mobPrinterDot = document.getElementById('mobile-menu-printer-dot');
    const applyDot = (dot) => {
      if (!dot) return;
      if (finalStatus === 'offline') {
        dot.style.background = '#EF4444';
        dot.style.boxShadow = '0 0 8px rgba(239, 68, 68, 0.8)';
        dot.style.animation = 'pulse 1.4s infinite';
      } else if (finalStatus === 'queue_active') {
        dot.style.background = '#F59E0B';
        dot.style.boxShadow = '0 0 8px rgba(245, 158, 11, 0.8)';
        dot.style.animation = 'pulse 1.8s infinite';
      } else {
        dot.style.background = '#10B981';
        dot.style.boxShadow = '0 0 6px rgba(16, 185, 129, 0.6)';
        dot.style.animation = 'none';
      }
    };
    applyDot(headerDot);
    applyDot(mobPrinterDot);
    if (headerBtn) {
      if (finalStatus === 'offline') {
        headerBtn.title = 'Printer offline or disconnected (Click for status & test prints)';
      } else if (finalStatus === 'queue_active') {
        headerBtn.title = pendingJobs > 0 ? `${pendingJobs} print job(s) pending in queue` : 'Printer transmitting...';
      } else {
        headerBtn.title = 'Printers online & ready (Click for status & test prints)';
      }
    }

    // Update Workspace Scope Label in Popover footer
    if (wsLabel) {
      const displayWs = curWs === 'BAR_GRILL' ? 'Bar & Grill' : (curWs === 'RESTAURANT' ? 'Restaurant' : 'All Workspaces');
      wsLabel.textContent = `Scope: ${displayWs}`;
    }

    // Update Popover Station / Printer List with Individual Test Buttons
    if (stationsList) {
      if (printerItems.length === 0) {
        stationsList.innerHTML = `
          <div style="text-align:center; padding:16px 8px; color:var(--color-on-surface-variant); font-size:11px;">
            <span class="material-symbols-outlined" style="font-size:24px; opacity:0.3; display:block; margin-bottom:4px;">print_disabled</span>
            <p style="margin:0; font-weight:600;">No printers configured for this workspace.</p>
            <p style="margin:4px 0 0; font-size:10px; opacity:0.8;">Click "Manage Settings" below to add one.</p>
          </div>
        `;
      } else {
        stationsList.innerHTML = printerItems.map(p => {
          const isOnline = p.online;
          const isEnabled = p.enabled !== false;
          let dotColor = isOnline ? '#10B981' : '#EF4444';
          let badgeBg = isOnline ? 'rgba(16,185,129,0.12)' : 'rgba(239,68,68,0.12)';
          let textColor = isOnline ? '#059669' : '#DC2626';
          let statusLabel = isOnline ? 'Online' : 'Offline';

          if (!isEnabled) {
            dotColor = '#9CA3AF';
            badgeBg = 'rgba(156,163,175,0.15)';
            textColor = '#6B7280';
            statusLabel = 'Disabled';
          }

          let transportIcon = 'print';
          const tUpper = (p.transport || '').toUpperCase();
          if (tUpper.includes('WIFI') || tUpper.includes('LAN') || tUpper.includes('NET')) {
            transportIcon = 'wifi';
          } else if (tUpper.includes('BLUE') || tUpper.includes('SERIAL') || tUpper.includes('COM')) {
            transportIcon = 'bluetooth';
          } else if (tUpper.includes('USB')) {
            transportIcon = 'usb';
          }

          return `
            <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:7px 10px; background:var(--color-surface-container-low, #f9fafb); border-radius:8px; border:1px solid var(--color-surface-container-high, #e5e7eb);">
              <div style="display:flex; align-items:center; gap:8px; min-width:0; flex:1;">
                <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-on-surface-variant, #6b7280); flex-shrink:0;">${transportIcon}</span>
                <div style="min-width:0; flex:1;">
                  <div style="font-size:12px; font-weight:700; color:var(--color-on-surface, #111827); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; display:flex; align-items:center; gap:4px;">
                    <span style="overflow:hidden; text-overflow:ellipsis;">${escStr(p.name || 'Printer')}</span>
                    ${p.is_default ? '<span style="font-size:9px; background:#22c55e; color:#fff; padding:0 4px; border-radius:4px; font-weight:800; flex-shrink:0;">DEF</span>' : ''}
                  </div>
                  <div style="font-size:10px; color:var(--color-on-surface-variant, #6b7280); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${escStr(p.reason || '')}">
                    ${escStr(p.address || p.transport || 'SYS')} · ${escStr(p.role || 'POS')}
                  </div>
                </div>
              </div>

              <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
                <button type="button" class="header-printer-row-test-btn" data-id="${p.id || ''}" data-name="${escStr(p.name || '')}" style="background:var(--color-surface-container-high, #e5e7eb); border:none; padding:3px 8px; border-radius:6px; font-size:10px; font-weight:700; cursor:pointer; color:var(--color-on-surface, #374151); transition:all 0.15s;" title="Send test print to this printer">
                  Test
                </button>
                <div style="display:inline-flex; align-items:center; gap:4px; padding:2px 7px; border-radius:10px; background:${badgeBg}; color:${textColor}; font-size:10px; font-weight:800;">
                  ${statusLabel}
                </div>
              </div>
            </div>
          `;
        }).join('');

        // Wire each printer's individual Test button!
        stationsList.querySelectorAll('.header-printer-row-test-btn').forEach(tBtn => {
          tBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const pId = tBtn.dataset.id;
            const origLabel = tBtn.textContent;
            tBtn.disabled = true;
            tBtn.textContent = '...';
            try {
              const res = await fetch('/api/v1/printers/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getToken()}` },
                body: JSON.stringify({ printer_id: pId })
              });
              if (res.ok) {
                showToast(`Test page sent to ${tBtn.dataset.name || 'printer'}!`, 'success');
                tBtn.textContent = 'OK!';
                setTimeout(() => { tBtn.textContent = origLabel; tBtn.disabled = false; }, 2000);
              } else {
                const err = await res.json().catch(() => ({}));
                showToast('Test failed: ' + (err.error || res.statusText), 'error');
                tBtn.textContent = 'Err';
                setTimeout(() => { tBtn.textContent = origLabel; tBtn.disabled = false; }, 2500);
              }
            } catch (err) {
              showToast('Test failed: ' + err.message, 'error');
              tBtn.textContent = 'Err';
              setTimeout(() => { tBtn.textContent = origLabel; tBtn.disabled = false; }, 2500);
            }
          });
        });
      }
    }

    // Update Popover Queue Bar
    if (queueBar && queueText) {
      if (pendingJobs > 0) {
        queueBar.style.display = 'flex';
        queueText.textContent = `${pendingJobs} print job${pendingJobs > 1 ? 's' : ''} pending in queue`;
      } else if (isEscposPrinting) {
        queueBar.style.display = 'flex';
        queueText.textContent = 'Transmitting order receipt...';
      } else {
        queueBar.style.display = 'none';
      }
    }

    // Legacy Element updates
    if (legacyDot) {
      legacyDot.style.background = finalStatus === 'offline' ? '#DC2626' : (finalStatus === 'queue_active' ? '#FFB703' : '#059669');
      legacyDot.style.boxShadow = finalStatus === 'offline' ? 'none' : (finalStatus === 'queue_active' ? '0 0 6px #FFB703' : '0 0 6px #059669');
    }
    if (legacyText) {
      legacyText.textContent = finalStatus === 'offline' ? 'Printer offline' : (finalStatus === 'queue_active' ? 'Printing...' : 'Printers Ready');
      legacyText.style.color = finalStatus === 'offline' ? 'var(--color-on-surface-variant)' : 'var(--color-on-surface)';
    }
    if (legacyBadge) {
      legacyBadge.textContent = finalStatus === 'offline' ? 'OFF' : (finalStatus === 'queue_active' ? 'QUE' : 'ON');
      legacyBadge.style.color = finalStatus === 'offline' ? '#DC2626' : (finalStatus === 'queue_active' ? '#FFB703' : '#059669');
      legacyBadge.style.background = finalStatus === 'offline' ? 'rgba(239,68,68,0.15)' : (finalStatus === 'queue_active' ? 'rgba(255,184,0,0.15)' : 'rgba(74,207,142,0.15)');
    }

  } catch (err) {
    if (headerDot) {
      headerDot.style.background = '#EF4444';
      headerDot.style.boxShadow = 'none';
      headerDot.style.animation = 'none';
    }
    if (headerLabel) {
      headerLabel.textContent = '';
      headerLabel.style.display = 'none';
    }
    if (headerBtn) headerBtn.title = 'Cannot reach printer service: ' + err.message;
  }
}

// Wire Header Printer Button popover & test controls
function initHeaderPrinterControls() {
  const container = document.getElementById('header-printer-status');
  const btn = document.getElementById('header-printer-btn');
  const popover = document.getElementById('header-printer-popover');
  const refreshBtn = document.getElementById('header-printer-refresh-btn');
  const manageLink = document.getElementById('header-printer-manage-link');

  if (!container || !btn || !popover) return;
  if (container._controlsInitialized) return;
  container._controlsInitialized = true;

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isVisible = popover.style.display === 'block';
    popover.style.display = isVisible ? 'none' : 'block';
    if (!isVisible) {
      updatePrinterStatus();
    }
  });

  if (refreshBtn) {
    refreshBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      refreshBtn.style.transform = 'rotate(180deg)';
      refreshBtn.style.transition = 'transform 0.3s ease';
      await updatePrinterStatus();
      setTimeout(() => {
        refreshBtn.style.transform = 'none';
      }, 300);
    });
  }

  if (manageLink) {
    manageLink.addEventListener('click', (e) => {
      popover.style.display = 'none';
      if (typeof openSettingsTab === 'function') {
        openSettingsTab('hardware');
      }
    });
  }

  // Close popover when clicking outside or pressing Escape
  document.addEventListener('click', (e) => {
    if (!container.contains(e.target)) {
      popover.style.display = 'none';
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && popover.style.display === 'block') {
      popover.style.display = 'none';
    }
  });
}


// Click sidebar printer status → test print
document.addEventListener('click', (e) => {
  const container = document.getElementById('sidebar-printer-status');
  if (container && container.contains(e.target)) {
    e.preventDefault();
    testPrinterFromSidebar();
  }
});

async function testPrinterFromSidebar() {
  const text = document.getElementById('printer-status-text');
  const originalText = text ? text.textContent : '';
  if (text) text.textContent = 'Testing...';

  try {
    const res = await fetch('/api/v1/printers/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getToken()}` },
      body: JSON.stringify({})
    });
    if (res.ok) {
      showToast('Test page sent to printer!', 'success');
      if (text) text.textContent = 'Test OK!';
      setTimeout(() => { if (text) text.textContent = originalText; }, 2000);
    } else {
      const err = await res.json().catch(() => ({}));
      showToast('Test failed: ' + (err.error || 'No printer'), 'error');
      if (text) text.textContent = originalText;
    }
  } catch (err) {
    showToast('Test failed: ' + err.message, 'error');
    if (text) text.textContent = originalText;
  } finally {
    updatePrinterStatus();
  }
}

// Refresh printer status every 20 seconds
function startPrinterStatusPolling() {
  if (printerStatusInterval) clearInterval(printerStatusInterval);
  initHeaderPrinterControls();
  updatePrinterStatus();
  printerStatusInterval = setInterval(updatePrinterStatus, 20000);
}

// Window focus triggers immediate check
window.addEventListener('focus', () => {
  if (isAuthenticated()) updatePrinterStatus();
});

// Listen for workspace switch to immediately refresh printer status
window.addEventListener('rms:workspace-changed', () => {
  updatePrinterStatus();
});

// Start polling on boot
setTimeout(startPrinterStatusPolling, 1500);

/* ── Realtime ───────────────────────────────────────────────────────────── */

function initRealtime() {
  const user = getCurrentUser();
  if (!user) return;

  // Determine WS client type based on role/screen
  const typeMap = {
    [Roles.WAITER]: 'TABLET',
    [Roles.CHEF_BARTENDER]: 'KDS',
    [Roles.MANAGER]: 'DASHBOARD',
    [Roles.SUPERADMIN]: 'DASHBOARD'
  };

  const wsType = typeMap[user.role] || 'TABLET';

  // Include workspace context so backend can scope realtime streams
  // where it is meaningful (for example KDS by originating workspace).
  const wsWorkspace = typeof getWorkspaceId === 'function' ? getWorkspaceId() : '';
  if (!ws.isConnected) {
    ws.connect({
      type: wsType,
      user_id: user.sub || user.user_id || user.id || user.staff_id || 'unknown',
      workspace_id: wsWorkspace || undefined
    });
  }

  if (window._globalRealtimeBound) return;
  window._globalRealtimeBound = true;

  // Global Kitchen Rejection Listener
  ws.on('CFD_KITCHEN_REJECT', (data) => {
    if (typeof window.posStore !== 'undefined') {
      window.posStore.addRejectedOrder(data.payload || data);
      updateNotificationUI();
    }
    
    if ((data.payload?.inventoryAction || data.inventoryAction) === 'restock') {
      if (typeof window.inventoryStore !== 'undefined') {
        window.inventoryStore.syncWithBackend();
      }
    }

    const orderNum = (data.payload?.order_id || '').split('_').pop();
    const wsId = data.payload?.workspace_id || data.workspace_id || data.payload?.origin_workspace || '';
    showToast(`Kitchen rejected Order #${orderNum}!`, 'error', 3000, { workspace: wsId });

    // Play a distinct alert sound
    try {
      let ctx = null;
      if (typeof window.getRMSAudioContext === 'function') {
        ctx = window.getRMSAudioContext();
      } else {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          if (!window.__rmsAudioContext) window.__rmsAudioContext = new AudioCtx();
          ctx = window.__rmsAudioContext;
        }
      }
      if (ctx) {
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'square';
        osc.frequency.setValueAtTime(400, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(800, ctx.currentTime + 0.3);
        gain.gain.setValueAtTime(0.3, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.5);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.5);
      }
    } catch (e) { }
  });

  // Expose update UI so components can trigger it
  window.updateNotificationUI = updateNotificationUI;

  // Call on boot to initialize the badge
  updateNotificationUI();



  // Handle incoming KDS sub-tickets from other terminals
  ws.on('KDS_NEW_SUBTICKET', (payload) => {
    if (payload) {
      const added = kdsStore.ingestSubTicket(payload);
      if (!added) return;
      const ticketWs = payload.origin_workspace || payload.workspace_id || payload.workspace ||
        (payload.entity_id === 'BAR' || payload.entity_id === 'GRILL' ? 'BAR_GRILL' :
         payload.entity_id === 'RESTAURANT' ? 'RESTAURANT' : '');
      const currentUser = typeof getCurrentUser === 'function' ? getCurrentUser() : null;
      const currentRole = currentUser?.role;
      if (currentRole === Roles.CHEF_BARTENDER || currentRole === Roles.MANAGER || currentRole === Roles.SUPERADMIN) {
        showToast(`🔥 New order ticket arrived!`, 'info', 2400, {
          workspace: ticketWs,
          role: Roles.CHEF_BARTENDER
        });
      }
    }
  });

  // Handle live order status notifications (e.g. ticket ready to serve)
  ws.on('ORDER_STATUS_CHANGED', (payload) => {
    if (!payload) return;
    const orderId = (payload.order_id || payload.orderId || '').slice(-6).toUpperCase();
    const rawId   = payload.order_id || payload.orderId || '';
    const status = payload.status || 'UPDATED';
    
    let orderWs = payload.workspace_id || payload.workspace || payload.origin_workspace || '';
    let staffId = payload.waiter_id || payload.staff_id || payload.user_id || '';
    if (!orderWs && window.posStore) {
      try {
        const tab = window.posStore.state?.openTabs ? Object.values(window.posStore.state.openTabs).find(t => t.orderId === rawId || (t.id && t.id === rawId)) : null;
        if (tab) {
          orderWs = tab.workspaceId || tab.workspace || '';
          staffId = tab.waiterId || staffId;
        }
      } catch (_) {}
    }

    const toastOpts = { workspace: orderWs, staffId: staffId };

    if (status === 'READY') {
      showToast(`🔔 Order #${orderId} is READY to serve!`, 'success', 3000, toastOpts);
      if (window.notificationStore) {
        window.notificationStore.addRealtimeNotification({
          id: `kds_ready_${rawId}`,
          type: 'order',
          message: `Order #${orderId} is ready to serve`,
          targetId: rawId,
          workspaceId: orderWs,
          actionContext: 'view_kds',
          severity: 'INFO',
          created_at: new Date().toISOString(),
        });
      }
    } else if (status === 'FULFILLED') {
      showToast(`✅ Order #${orderId} fulfilled!`, 'info', 2400, toastOpts);
      if (window.notificationStore) {
        window.notificationStore.addRealtimeNotification({
          id: `kds_fulfilled_${rawId}`,
          type: 'order',
          message: `Order #${orderId} fulfilled and cleared`,
          targetId: rawId,
          workspaceId: orderWs,
          actionContext: 'view_kds',
          severity: 'INFO',
          created_at: new Date().toISOString(),
        });
      }
    } else if (status === 'CANCELLED') {
      showToast(`❌ Order #${orderId} was cancelled`, 'error', 2400, toastOpts);
      // Bell notification comes from backend SYSTEM_NOTIFICATION for cancelled orders
    }
  });

  // Handle payment received (transaction recorded)
  ws.on('TRANSACTION_RECORDED', (payload) => {
    if (!payload) return;
    const orderId = (payload.order_id || payload.OrderID || '').slice(-6).toUpperCase();
    const wsId = payload.workspace_id || payload.WorkspaceID || payload.workspace || payload.Workspace || '';
    const staffId = payload.staff_id || payload.cashier_id || payload.user_id || payload.StaffID || '';
    showToast(`💳 Payment recorded for Order #${orderId}`, 'success', 2400, {
      workspace: wsId,
      staffId: staffId
    });
    // Bell notification comes from backend SYSTEM_NOTIFICATION
  });

  // Handle table status changes (broadcast locally from tableStore mutations)
  ws.on('TABLE_STATUS_CHANGED', (payload) => {
    if (!payload) return;
    const label = payload.tableLabel || payload.table_label || `Table ${payload.table_id || ''}`;
    const status = (payload.status || '').toLowerCase();
    const msgs = { occupied: `🪑 ${label} is now occupied`, reserved: `📋 ${label} reserved`, available: `✅ ${label} freed` };
    let tableWs = payload.workspace_id || payload.workspace || '';
    if (!tableWs && window.tableStore && payload.table_id) {
      try {
        const tbl = window.tableStore.tables?.find?.(t => t.id === payload.table_id);
        if (tbl) tableWs = tbl.workspace_id || tbl.workspace || '';
      } catch (_) {}
    }
    showToast(msgs[status] || `${label} status: ${status}`, 'info', 2400, {
      workspace: tableWs
    });
  });

  // Handle staff clock-in (logged to Audit Logs, not bell notification)
  ws.on('STAFF_CLOCK_IN', (payload) => {
    if (!payload) return;
    const name = payload.name || payload.user_id || 'A staff member';
    let staffWs = payload.workspace_id || payload.workspace || '';
    if (!staffWs && window.staffStore) {
      try {
        const emp = window.staffStore.getEmployeeById ? window.staffStore.getEmployeeById(payload.user_id) : null;
        if (emp) staffWs = emp.workspace || emp.workspace_id || '';
      } catch (_) {}
    }
    showToast(`👤 ${name} clocked in`, 'info', 2400, {
      workspace: staffWs,
      staffId: payload.user_id
    });
    if (window.auditLogStore) {
      window.auditLogStore.logMutation({
        action: 'UPDATE',
        module: 'TIMECARDS',
        details: `${name} clocked in`,
        target: { id: payload.user_id || '', name: name, entityType: 'EMPLOYEE' }
      });
    }
  });

  // Handle late clock-in (logged to Audit Logs, not bell notification)
  ws.on('STAFF_LATE_CLOCK_IN', (payload) => {
    if (!payload) return;
    const name = payload.name || payload.user_id || 'A staff member';
    const mins = payload.latenessMins || '?';
    let staffWs = payload.workspace_id || payload.workspace || '';
    if (!staffWs && window.staffStore) {
      try {
        const emp = window.staffStore.getEmployeeById ? window.staffStore.getEmployeeById(payload.user_id) : null;
        if (emp) staffWs = emp.workspace || emp.workspace_id || '';
      } catch (_) {}
    }
    showToast(`⚠️ ${name} clocked in ${mins} min(s) late!`, 'error', 3000, {
      workspace: staffWs,
      staffId: payload.user_id
    });
    if (window.auditLogStore) {
      window.auditLogStore.logMutation({
        action: 'OVERRIDE',
        module: 'TIMECARDS',
        details: `${name} clocked in ${mins} minute(s) late`,
        target: { id: payload.user_id || '', name: name, entityType: 'EMPLOYEE' }
      });
    }
  });

  // Handle printer errors
  ws.on('PRINT_JOB_QUEUED', (payload) => {
    if (!payload) return;
    if (payload.status === 'FAILED' || payload.error) {
      const errMsg = payload.error || 'Printer unreachable';
      let prtWs = payload.workspace_id || payload.workspace || '';
      if (!prtWs && window.settingsStore && payload.printer_id) {
        try {
          const prt = window.settingsStore.getPrinter ? window.settingsStore.getPrinter(payload.printer_id) : null;
          if (prt) prtWs = prt.workspace_id || '';
        } catch (_) {}
      }
      showToast(`🖨️ Printer error: ${errMsg}`, 'error', 3000, {
        workspace: prtWs
      });
    }
  });

  // Handle system notifications (live alerts)
  ws.on('USER_CLOCKED_OUT', (payload) => {
    if (payload && payload.user_id) {
      if (window.auditLogStore) {
        window.auditLogStore.logMutation({
          action: 'UPDATE',
          module: 'TIMECARDS',
          details: `Staff member (${payload.user_id}) clocked out`,
          target: { id: payload.user_id, name: 'Staff', entityType: 'EMPLOYEE' }
        });
      }
      const currentUser = getCurrentUser();
      const currentId = currentUser?.id || currentUser?.sub || currentUser?.user_id;
      if (currentId === payload.user_id) {
        showToast("You have been clocked out remotely.", "warning", 2400, { staffId: payload.user_id, staffOnly: true });
        if (window.posStore && typeof window.posStore.clearServer === 'function') {
          window.posStore.clearServer();
        }
        setTimeout(() => {
          import('./auth.js').then(auth => {
            auth.clearSession();
            window.location.hash = '#/login';
            window.location.reload();
          });
        }, 800);
      }
    }
  });

  ws.on('FORCE_LOGOUT', (payload) => {
    if (payload && payload.user_id) {
      const currentUser = getCurrentUser();
      const currentId = currentUser?.id || currentUser?.sub || currentUser?.user_id;
      if (currentId === payload.user_id) {
        showToast(payload.reason || "Your shift was removed by Superadmin. You have been logged out.", "error", 2400, { staffId: payload.user_id, staffOnly: true });
        if (window.posStore && typeof window.posStore.clearServer === 'function') {
          window.posStore.clearServer();
        }
        setTimeout(() => {
          import('./auth.js').then(auth => {
            auth.clearSession();
            window.location.hash = '#/login';
            window.location.reload();
          });
        }, 500);
      }
    }
  });

  ws.on('SYSTEM_NOTIFICATION', (payload) => {
    if (payload) {
      if (payload.type === 'whatsapp_sync') {
        window.dispatchEvent(new CustomEvent('rms:whatsapp_message', { detail: payload }));
        return;
      }

      if (window.notificationStore) {
        window.notificationStore.addRealtimeNotification(payload);
      }
      
      // Suppress 'New order' toasts to prevent redundant popups for the cashier making the order
      if (!payload.message || !payload.message.includes('New order')) {
        showToast(`Alert: ${payload.message}`, payload.severity === 'CRITICAL' ? 'error' : 'info', 2400, {
          // The Go struct serialises the workspace as `workspaceId`; without it
          // the toast fell back to guessing the workspace from the message text.
          workspace: payload.workspace_id || payload.workspaceId || payload.workspace || '',
          staffId: payload.target_user_id || payload.recipient_id || payload.user_id || '',
          role: payload.target_role || payload.role || '',
        });
      }

      if (payload.type === 'whatsapp' || payload.action_context === 'view_ai' || payload.ActionContext === 'view_ai') {
        window.dispatchEvent(new CustomEvent('rms:whatsapp_message', { detail: payload }));
      }
    }
  });

  // Real-time incoming / updated WhatsApp message channel (bypasses order-only filter)
  const seenInboundToastIds = new Set();
  const playWhatsAppIncomingAlert = (isCall = false) => {
    const soundOn = localStorage.getItem('rms_wa_sound_enabled') !== 'false';
    const vibrateOn = localStorage.getItem('rms_wa_vibrate_enabled') !== 'false';
    if (vibrateOn && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(isCall ? [280, 120, 280, 120, 280] : [110, 50, 110]);
      } catch (_) {}
    }
    if (!soundOn) return;
    try {
      let ctx = null;
      if (typeof window.getRMSAudioContext === 'function') {
        ctx = window.getRMSAudioContext();
      } else {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          if (!window.__rmsAudioContext) window.__rmsAudioContext = new AudioCtx();
          ctx = window.__rmsAudioContext;
        }
      }
      if (!ctx) return;
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const now = ctx.currentTime;
      const notes = isCall ? [587.33, 783.99, 987.77] : [659.25, 880.0];
      notes.forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = isCall ? 'triangle' : 'sine';
        osc.frequency.setValueAtTime(freq, now + idx * 0.11);
        gain.gain.setValueAtTime(0.001, now + idx * 0.11);
        gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.11 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.11 + 0.16);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.11);
        osc.stop(now + idx * 0.11 + 0.18);
      });
    } catch (_) {}
  };
  window.rmsPlayWhatsAppAlert = playWhatsAppIncomingAlert;

  const updateAiNavUnreadBadge = (unreadTotal) => {
    const link = document.querySelector('.sidebar__nav-link[data-route="ai"]');
    if (!link) return;
    let badge = document.getElementById('ai-nav-unread-badge');
    const n = Math.max(0, Number(unreadTotal) || 0);
    if (n <= 0) {
      if (badge) badge.style.display = 'none';
      return;
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.id = 'ai-nav-unread-badge';
      badge.style.cssText = 'margin-left:auto;min-width:20px;height:20px;padding:0 6px;border-radius:999px;background:var(--wa-accent, #00a884);color:var(--wa-on-accent, #111b21);font-size:11px;font-weight:800;display:inline-flex;align-items:center;justify-content:center;line-height:1;box-shadow:0 1px 4px rgba(0,168,132,0.35);';
      link.appendChild(badge);
    }
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.style.display = 'inline-flex';
  };
  window.rmsUpdateAiNavUnreadBadge = updateAiNavUnreadBadge;

  const refreshGlobalAiUnreadBadge = async () => {
    try {
      if (!isAuthenticated()) return;
      const resp = await fetch('/api/v1/ai/conversations');
      if (!resp.ok) return;
      const list = await resp.json();
      if (Array.isArray(list)) {
        const totalUnread = list.reduce((sum, c) => sum + (Number(c?.unread_count) || 0), 0);
        updateAiNavUnreadBadge(totalUnread);
      }
    } catch (_) {}
  };
  setTimeout(refreshGlobalAiUnreadBadge, 1800);

  ws.on('WHATSAPP_MESSAGE', (payload) => {
    if (!payload) return;
    window.dispatchEvent(new CustomEvent('rms:whatsapp_message', { detail: payload }));
    const action = payload.action || 'new';
    const msgId = String(payload.message_id || '');
    if (action === 'read') {
      refreshGlobalAiUnreadBadge();
      return;
    }
    if (action === 'new' && !payload.is_from_me && payload.source_role !== 'system' && !payload.sync_only) {
      if (msgId && seenInboundToastIds.has(msgId)) return;
      if (msgId) {
        seenInboundToastIds.add(msgId);
        if (seenInboundToastIds.size > 200) {
          const first = seenInboundToastIds.values().next().value;
          if (first) seenInboundToastIds.delete(first);
        }
      }
      playWhatsAppIncomingAlert(false);
      refreshGlobalAiUnreadBadge();
      const onAiScreen = (window.location.hash || '').startsWith('#/ai');
      if (!onAiScreen) {
        const sender = String(payload.name || payload.phone || 'Customer').trim();
        const preview = String(payload.text || 'New message').trim();
        const shortPreview = preview.length > 52 ? preview.slice(0, 52) + '...' : preview;
        showToast(`WhatsApp · ${sender}: ${shortPreview}`, 'info', 4500, {
          onClick: () => {
            if (payload.phone) sessionStorage.setItem('rms_wa_open_phone', String(payload.phone));
            navigate('ai');
          },
        });
      }
    }
  });

  ws.on('CRAVEY_ORDERS_UPDATED', (payload) => {
    refreshCraveyOrders();
    const action = payload?.action || '';
    if (action === 'order_staged' || action === 'receipt_updated') {
      playWhatsAppIncomingAlert(false);
      const cust = String(payload?.customer_name || 'Guest').trim();
      const num = payload?.order_number ? `#${payload.order_number}` : '';
      showToast(`Cravey App · New order ${num} (${cust}) — Tap to verify`, 'info', 6000, {
        onClick: () => openCraveyOrdersModal(),
      });
    } else if (action === 'payment_confirmed' || action === 'status_updated') {
      posStore.syncFromBackend().catch(() => {});
    }
  });

  ws.on('WHATSAPP_CALL', (payload) => {
    if (!payload) return;
    window.dispatchEvent(new CustomEvent('rms:whatsapp_call', { detail: payload }));
    const status = String(payload.status || '').toLowerCase();
    if (status === 'offer' || status === 'ringing') {
      playWhatsAppIncomingAlert(true);
      showIncomingCallBanner(payload);
    } else if (status === 'timeout' || status === 'reject' || status === 'terminate') {
      removeIncomingCallBanner(payload.call_id);
    }
  });
}

function removeIncomingCallBanner(callId) {
  const existing = document.getElementById('rms-incoming-wa-call');
  if (existing && (!callId || existing.dataset.callId === String(callId))) {
    existing.remove();
  }
}

function showIncomingCallBanner(payload) {
  removeIncomingCallBanner();
  const callId = String(payload.call_id || '');
  const callerName = payload.name || payload.display_phone || payload.phone || 'Customer';
  const realDigits = String(payload.real_phone || payload.display_phone || payload.phone || '').replace(/[^\d+]/g, '');
  const callKind = payload.is_video ? 'Incoming WhatsApp Video Call' : 'Incoming WhatsApp Voice Call';

  const banner = document.createElement('div');
  banner.id = 'rms-incoming-wa-call';
  banner.dataset.callId = callId;
  banner.style.cssText = 'position:fixed; top:18px; right:18px; z-index:99999; width:min(360px, calc(100vw - 24px)); background:#18181b; border:1px solid #25d366; border-radius:16px; padding:14px 16px; box-shadow:0 20px 50px rgba(0,0,0,0.65); color:#fff; display:flex; flex-direction:column; gap:10px; animation:slideDown 0.2s ease-out;';
  banner.innerHTML = `
    <div style="display:flex; align-items:center; gap:10px;">
      <div style="width:40px; height:40px; border-radius:50%; background:rgba(37,211,102,0.18); color:#25d366; display:flex; align-items:center; justify-content:center; flex-shrink:0;">
        <span class="material-symbols-outlined">${payload.is_video ? 'videocam' : 'call'}</span>
      </div>
      <div style="min-width:0; flex:1;">
        <div style="font-size:11px; font-weight:700; color:#25d366; text-transform:uppercase; letter-spacing:0.5px;">${callKind}</div>
        <div style="font-size:15px; font-weight:800; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${String(callerName).replace(/[<>&"]/g, '')}</div>
        <div style="font-size:12px; color:#a1a1aa;">${String(payload.display_phone || payload.phone || '').replace(/[<>&"]/g, '')}</div>
      </div>
      <button type="button" id="wa-call-dismiss" style="background:none; border:none; color:#a1a1aa; cursor:pointer; padding:4px;">✕</button>
    </div>
    <div style="display:flex; gap:8px; flex-wrap:wrap;">
      <button type="button" id="wa-call-decline" style="flex:1; min-width:96px; padding:8px 10px; border-radius:10px; border:none; background:#ef4444; color:#fff; font-weight:700; font-size:12px; cursor:pointer;">Decline</button>
      ${realDigits ? `<a href="tel:${realDigits}" id="wa-call-tel" style="flex:1; min-width:96px; padding:8px 10px; border-radius:10px; background:#25d366; color:#052e16; font-weight:800; font-size:12px; text-align:center; text-decoration:none;">Call Phone</a>` : ''}
      <button type="button" id="wa-call-chat" style="padding:8px 10px; border-radius:10px; border:1px solid #3f3f46; background:#27272a; color:#f4f4f5; font-weight:700; font-size:12px; cursor:pointer;">Chat</button>
    </div>
  `;
  document.body.appendChild(banner);

  banner.querySelector('#wa-call-dismiss')?.addEventListener('click', () => banner.remove());
  banner.querySelector('#wa-call-chat')?.addEventListener('click', () => {
    banner.remove();
    if (payload.phone) sessionStorage.setItem('rms_wa_open_phone', String(payload.phone));
    window.location.hash = '#/ai';
  });
  banner.querySelector('#wa-call-decline')?.addEventListener('click', async () => {
    try {
      const { api } = await import('./api.js');
      await api.post('/ai/calls/reject', {
        call_id: callId,
        from: payload.from,
        phone: payload.phone,
        auto_reply: "Hi! Sorry we couldn't take your call just now — please send a message here and we'll assist you right away."
      });
    } catch (_) {}
    banner.remove();
  });
}

/* ── Workspace & Staff Scoped Toast Helpers ────────────────────────────── */

export function normalizeWorkspace(ws) {
  if (!ws || typeof ws !== 'string') return '';
  const s = ws.trim().toUpperCase();
  if (s === 'ALL' || s === 'GLOBAL') return '';
  const clean = s.replace(/&/g, 'AND').replace(/[^A-Z0-9]/g, '_').replace(/_+/g, '_');
  if (clean.includes('BAR') || clean.includes('GRILL')) return 'BAR_GRILL';
  if (clean.includes('REST') || clean.includes('KITCHEN')) return 'RESTAURANT';
  return clean;
}

export function getActiveWorkspace() {
  try {
    if (typeof getWorkspaceId === 'function') {
      const ws = getWorkspaceId();
      if (ws) return normalizeWorkspace(ws);
    }
    const stored = (typeof localStorage !== 'undefined' && localStorage.getItem('rms_workspace_id')) ||
      (typeof sessionStorage !== 'undefined' && (sessionStorage.getItem('rms_workspace_id') || sessionStorage.getItem('rms_workspace')));
    if (stored) return normalizeWorkspace(stored);
    if (window.currentWorkspace) return normalizeWorkspace(window.currentWorkspace);
  } catch (_) {}
  return '';
}

export function extractWorkspaceFromMessage(msg) {
  if (!msg || typeof msg !== 'string') return '';
  if (/(?:\[|\()(?:BAR\s*(?:&|AND)\s*GRILL|BAR_GRILL)(?:\]|\))/i.test(msg) ||
      /\b(?:Bar\s*&\s*Grill|Bar\s+and\s+Grill)\b/i.test(msg)) {
    if (!/\bRestaurant\b/i.test(msg)) {
      return 'BAR_GRILL';
    }
  }
  if (/(?:\[|\()(?:RESTAURANT)(?:\]|\))/i.test(msg) ||
      /\b(?:Restaurant)\b/i.test(msg)) {
    if (!/\b(?:Bar\s*&\s*Grill|Bar\s+and\s+Grill)\b/i.test(msg)) {
      return 'RESTAURANT';
    }
  }
  return '';
}

/* ── Toasts ─────────────────────────────────────────────────────────────── */

export function showToast(message, type = 'info', duration = 2400, options = {}) {
  // Support options object as 3rd param (e.g. showToast(msg, type, options))
  if (typeof duration === 'object' && duration !== null) {
    options = duration;
    duration = 2400;
  }
  options = options || {};

  // Workspace and staff scoping
  const currentWs = getActiveWorkspace();
  const currentUser = typeof getCurrentUser === 'function' ? getCurrentUser() : null;
  const currentUserId = currentUser?.id || currentUser?.sub || currentUser?.user_id || currentUser?.staff_id || '';
  const currentRole = currentUser?.role || currentUser?.Role || '';
  const isSuperadmin = currentRole === 'SUPERADMIN' || currentRole === 'ADMIN';

  // 1. Workspace filter: Toasts from Bar & Grill must not show on Restaurant (and vice versa)
  let targetWs = normalizeWorkspace(options.workspace || options.workspace_id || options.workspaceId || options.scope);
  if (!targetWs) {
    targetWs = extractWorkspaceFromMessage(message);
  }
  if (targetWs && currentWs && targetWs !== currentWs) {
    return; // Suppressed: workspace mismatch
  }

  // 2. Staff filter: personal toasts are delivered only to the targeted staff member
  const targetStaffId = options.staffId || options.staff_id || options.userId || options.user_id || options.recipientId || options.recipient_id || options.target_user_id || '';
  if (targetStaffId && currentUserId) {
    if (currentUserId !== targetStaffId) {
      const isManagerOrAdmin = currentRole === 'MANAGER' || isSuperadmin;
      if (!isManagerOrAdmin || options.private || options.staffOnly) {
        return; // Suppressed: targeted to different staff member
      }
    }
  }

  // 3. Role filter: restrict to specific roles
  const targetRole = options.role || options.target_role || '';
  if (targetRole && currentRole) {
    const roles = Array.isArray(targetRole) ? targetRole : [targetRole];
    const roleMatches = roles.some(r => String(r).toUpperCase() === String(currentRole).toUpperCase());
    if (!roleMatches && !isSuperadmin) {
      return; // Suppressed: role mismatch
    }
  }

  const container = document.getElementById('toast-container');
  if (!container) return;

  // Guarantee toasts render above every overlay (login screen, modals) even if
  // an ancestor creates a stacking context or a stylesheet is stale.
  if (container.parentElement !== document.body) document.body.appendChild(container);
  container.style.zIndex = '2147483647';
  container.style.position = 'fixed';

  // Deduplicate: Check if a toast with this exact message is already displayed
  const existingToasts = container.querySelectorAll('.toast span:last-child');
  for (const span of existingToasts) {
    if (span.textContent === message) return;
  }

  const el = document.createElement('div');
  el.className = `toast toast--${type}`;

  let icon = 'info';
  if (type === 'success') icon = 'check_circle';
  if (type === 'error') icon = 'error';
  if (type === 'warning') icon = 'warning';

  el.innerHTML = `
    <span class="material-symbols-outlined">${icon}</span>
    <span>${message}</span>
  `;
  if (typeof options.onClick === 'function') {
    el.style.cursor = 'pointer';
    el.addEventListener('click', () => {
      try { options.onClick(); } catch (_) {}
      el.remove();
    });
  }

  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-10px) scale(0.97)';
    setTimeout(() => el.remove(), 300);
  }, Number(duration) > 0 ? Number(duration) : 2400);
}

// Expose global toast helper
window.showToast = showToast;


/* ── Late Clock-In Modal ───────────────────────────────────────────────── */

export function checkAndShowLateModal() {
  try {
    const rawData = sessionStorage.getItem('rms_late_clockin');
    if (!rawData) return;
    
    const data = JSON.parse(rawData);
    
    // Check if current user matches the late employee 
    // (if they switched users on same device without closing browser)
    const activeStaffId = staffStore.getClockedInStaff()?.[0]?.employeeId;
    if (activeStaffId !== data.employeeId) return;
    
    const dismissKey = `late_modal_dismissed_${data.employeeId}`;
    if (sessionStorage.getItem(dismissKey)) return; // Already dismissed this session

    // Avoid duplicate modals
    if (document.getElementById('late-clockin-modal')) return;

    const overlay = document.createElement('div');
    overlay.id = 'late-clockin-modal';
    overlay.style.cssText = `
      position: fixed; inset: 0; background: rgba(0,0,0,0.65); backdrop-filter: blur(4px);
      display: flex; align-items: center; justify-content: center; z-index: 9999;
    `;

    overlay.innerHTML = `
      <div style="background: var(--color-surface-container-high); border: 1px solid var(--color-outline-variant); border-radius: 12px; width: 400px; max-width: 90vw; overflow: hidden; box-shadow: 0 12px 24px rgba(0,0,0,0.4);">
        <div style="background: #EF4444; color: white; padding: 16px; display: flex; align-items: center; gap: 12px;">
          <span class="material-symbols-outlined" style="font-size: 28px;">schedule</span>
          <div>
            <h3 style="margin: 0; font-size: 16px; font-weight: 700;">Late Clock-In</h3>
            <div style="font-size: 12px; opacity: 0.9;">Action Logged</div>
          </div>
        </div>
        <div style="padding: 24px;">
          <div style="display: grid; gap: 12px; margin-bottom: 24px;">
            <div style="display: flex; justify-content: space-between; border-bottom: 1px solid var(--color-outline-variant); padding-bottom: 8px;">
              <span style="color: var(--color-on-surface-variant); font-size: 13px;">Name:</span>
              <span style="color: var(--color-on-surface); font-weight: 600;">${data.employeeName}</span>
            </div>
            <div style="display: flex; justify-content: space-between; border-bottom: 1px solid var(--color-outline-variant); padding-bottom: 8px;">
              <span style="color: var(--color-on-surface-variant); font-size: 13px;">Scheduled:</span>
              <span style="color: var(--color-on-surface); font-weight: 600;">${data.shiftLabel} (${data.scheduledStart}–${data.scheduledEnd})</span>
            </div>
            <div style="display: flex; justify-content: space-between; border-bottom: 1px solid var(--color-outline-variant); padding-bottom: 8px;">
              <span style="color: var(--color-on-surface-variant); font-size: 13px;">Actual Time:</span>
              <span style="color: #EF4444; font-weight: 700;">${data.actualTime}</span>
            </div>
            <div style="display: flex; justify-content: space-between;">
              <span style="color: var(--color-on-surface-variant); font-size: 13px;">Minutes Late:</span>
              <span style="color: #EF4444; font-weight: 700;">${data.latenessMins} mins</span>
            </div>
          </div>
          
          <div style="background: var(--color-surface-container); padding: 12px; border-radius: 8px; font-size: 12px; color: var(--color-on-surface-variant); margin-bottom: 24px; display: flex; gap: 8px;">
            <span class="material-symbols-outlined" style="font-size: 16px; color: #FFB703;">info</span>
            This has been recorded in the attendance log and notified to management.
          </div>

          <button id="late-modal-dismiss-btn" class="btn btn-primary btn-full">I Understand</button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    document.getElementById('late-modal-dismiss-btn').addEventListener('click', () => {
      sessionStorage.setItem(dismissKey, 'true');
      overlay.remove();
    });
  } catch (err) {
    console.error('[LateModal] Failed to render', err);
  }
}
window.checkAndShowLateModal = checkAndShowLateModal;


// --- POS Inactivity Timeout (SuperAdmin Configurable, Default Off) ---
let inactivityTimer;
let lastInactivityReset = 0;

function resetInactivityTimer(force = false) {
  const now = Date.now();
  const forceFlag = force === true;
  // Throttle idle timer reset to at most once per 3s to prevent event-loop stutter on mousemove
  if (!forceFlag && (now - lastInactivityReset < 3000)) return;
  lastInactivityReset = now;

  clearTimeout(inactivityTimer);
  const lockMinutes = typeof settingsStore?.getInactivityLockMinutes === 'function'
    ? settingsStore.getInactivityLockMinutes()
    : 0;
  // Off (0) = never log out or pop up login screen due to inactivity
  if (!lockMinutes || lockMinutes <= 0) {
    return;
  }

  const hash = window.location.hash || '';
  if (isAuthenticated() && hash !== '#/login' && hash !== '' && !hash.startsWith('#/cfd')) {
    const limitMs = lockMinutes * 60 * 1000;
    inactivityTimer = setTimeout(() => {
      const currentLimit = settingsStore.getInactivityLockMinutes();
      if (!currentLimit || currentLimit <= 0) return;
      console.log(`[Security] Inactivity timeout (${currentLimit}m) reached. Locking POS session.`);
      if (typeof window.showToast === 'function') {
        window.showToast('Session locked due to inactivity', 'warning');
      }
      clearSession();
      // Keep the realtime link up: the next login replaces it with a fresh socket.
      navigate('login');
    }, limitMs);
  }
}

// Keep long-lived sessions authenticated seamlessly when inactivity lock is Off
setInterval(async () => {
  try {
    const hash = window.location.hash || '';
    if (!isAuthenticated() || hash === '#/login' || hash.startsWith('#/cfd')) return;
    const res = await refreshSessionToken();
    if (res && typeof res.token === 'string' && res.token.includes('.')) {
      setToken(res.token);
    }
  } catch (_) { /* ignore transient offline/network blips */ }
}, 2 * 60 * 60 * 1000);

// Bind to global activity events
['click', 'mousemove', 'keypress', 'scroll', 'touchstart'].forEach(evt => {
  document.addEventListener(evt, resetInactivityTimer, { passive: true });
});

// Start / re-evaluate timer when app hydrates, route changes, or SuperAdmin changes the setting
window.addEventListener('rms:app-hydrated', () => resetInactivityTimer(true));
window.addEventListener('hashchange', () => resetInactivityTimer(true));
window.addEventListener('rms:inactivity-settings-changed', () => resetInactivityTimer(true));
settingsStore.subscribe(() => resetInactivityTimer(true));

