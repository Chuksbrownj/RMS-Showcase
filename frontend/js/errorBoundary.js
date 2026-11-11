/**
 * errorBoundary.js — Global Error Boundary & Crash Recovery System
 * Catches unhandled exceptions, hydration failures, and rendering errors.
 * Provides a fallback UI with "Clear App Cache & Reload" to escape corrupted state loops.
 */

/**
 * Completely clear local & session cache and hard reload the application.
 */
export async function clearAppCacheAndReload() {
  try {
    localStorage.clear();
  } catch (e) {
    console.error('Failed to clear localStorage', e);
  }
  try {
    sessionStorage.clear();
  } catch (e) {
    console.error('Failed to clear sessionStorage', e);
  }
  
  // Actually clear the Service Worker and HTTP Caches
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const reg of regs) {
        await reg.unregister();
      }
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      for (const key of keys) {
        await caches.delete(key);
      }
    }
  } catch(e) {
    console.error('Failed to clear SW caches', e);
  }

  window.location.hash = '#/login';
  window.location.href = window.location.origin + window.location.pathname + '?fresh=' + Date.now() + window.location.hash;
}

/**
 * Render the full-page Emergency Crash Recovery UI.
 * @param {Error|string} error 
 * @param {string} [contextInfo]
 */
export function renderGlobalCrashUI(error, contextInfo = 'Application') {
  console.error(`[GlobalErrorBoundary] Fatal crash caught in ${contextInfo}:`, error);

  const errorMessage = error?.message || String(error || 'Unknown runtime error');
  const errorStack = error?.stack || '';

  const crashHtml = `
    <div id="rms-crash-overlay" style="position:fixed; inset:0; z-index:999999; background:#121212; display:flex; align-items:center; justify-content:center; padding:24px; font-family:'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color:#fff;">
      <div style="background:#1E1E1E; border:1px solid rgba(255,107,53,0.3); border-radius:20px; padding:36px 32px; max-width:560px; width:100%; box-shadow:0 20px 60px rgba(0,0,0,0.6); text-align:center;">
        
        <div style="width:64px; height:64px; border-radius:50%; background:rgba(255,107,53,0.12); display:flex; align-items:center; justify-content:center; margin:0 auto 20px; border:1px solid rgba(255,107,53,0.3);">
          <span class="material-symbols-outlined" style="font-size:36px; color:#FF6B35;">warning</span>
        </div>

        <h2 style="font-size:22px; font-weight:700; margin-bottom:8px; color:#fff;">Application Error Encountered</h2>
        <p style="font-size:13px; color:#a1a1aa; line-height:1.6; margin-bottom:20px;">
          An unexpected error occurred in <strong>${contextInfo}</strong>. You can try reloading the application or clear the local cache to restore standard operation.
        </p>

        <!-- Error Message Card -->
        <div style="background:#141414; border:1px solid rgba(255,255,255,0.08); border-radius:12px; padding:12px 16px; margin-bottom:24px; text-align:left;">
          <div style="font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.05em; color:#FFB703; margin-bottom:6px;">Error Details</div>
          <div style="font-family:'Courier New', monospace; font-size:12px; color:#ffb4ab; word-break:break-all; max-height:80px; overflow-y:auto;">
            ${escapeErrorHtml(errorMessage)}
          </div>
          ${errorStack ? `
            <details style="margin-top:8px;">
              <summary style="font-size:11px; color:#71717a; cursor:pointer; user-select:none;">View stack trace</summary>
              <pre style="font-family:'Courier New', monospace; font-size:10px; color:#71717a; margin-top:6px; max-height:120px; overflow:auto; white-space:pre-wrap;">${escapeErrorHtml(errorStack)}</pre>
            </details>
          ` : ''}
        </div>

        <!-- Action Buttons -->
        <div style="display:flex; flex-direction:column; gap:10px;">
          <button id="btn-crash-reload" style="background:#FFB703; color:#412d00; border:none; border-radius:12px; padding:14px 24px; font-size:14px; font-weight:700; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:8px; width:100%; transition:transform 0.1s, background 0.15s;">
            <span class="material-symbols-outlined" style="font-size:20px;">refresh</span>
            Try Reloading Page
          </button>
          
          <button id="btn-crash-clear-reload" style="background:rgba(255,255,255,0.06); color:#e4e4e7; border:1px solid rgba(255,255,255,0.12); border-radius:12px; padding:12px 24px; font-size:13px; font-weight:600; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:8px; width:100%;">
            <span class="material-symbols-outlined" style="font-size:18px;">delete_sweep</span>
            Clear App Cache &amp; Reload
          </button>
        </div>

      </div>
    </div>
  `;

  // Insert or replace overlay
  const existing = document.getElementById('rms-crash-overlay');
  if (existing) existing.remove();

  const container = document.createElement('div');
  container.innerHTML = crashHtml;
  document.body.appendChild(container.firstElementChild);

  // Bind crash actions
  document.getElementById('btn-crash-clear-reload')?.addEventListener('click', clearAppCacheAndReload);
  document.getElementById('btn-crash-reload')?.addEventListener('click', () => window.location.reload());
}

/**
 * Render a localized screen crash fallback card inside a screen element.
 * @param {HTMLElement} screenEl 
 * @param {string} screenName 
 * @param {Error} error 
 */
export function renderScreenCrashFallback(screenEl, screenName, error) {
  if (!screenEl) {
    renderGlobalCrashUI(error, screenName);
    return;
  }

  const errorMessage = error?.message || String(error || 'Failed to render screen');

  screenEl.innerHTML = `
    <div style="padding:48px 24px; display:flex; align-items:center; justify-content:center; width:100%; height:100%; min-height:400px;">
      <div class="card" style="background:#1E1E1E; border:1px solid rgba(255,107,53,0.3); border-radius:20px; padding:36px; max-width:520px; width:100%; text-align:center; box-shadow:0 12px 40px rgba(0,0,0,0.4);">
        <div style="width:56px; height:56px; border-radius:50%; background:rgba(255,107,53,0.15); display:flex; align-items:center; justify-content:center; margin:0 auto 16px;">
          <span class="material-symbols-outlined" style="font-size:32px; color:#FF6B35;">error</span>
        </div>
        <h3 class="text-headline-sm text-on-surface" style="margin-bottom:8px;">Failed to load ${screenName.toUpperCase()}</h3>
        <p class="text-body-sm text-on-surface-variant mb-4">An error occurred while initializing this screen.</p>
        
        <div style="background:var(--color-surface-container-low); border-radius:10px; padding:12px; font-family:var(--font-mono); font-size:12px; color:var(--color-error); margin-bottom:20px; text-align:left; word-break:break-all;">
          ${escapeErrorHtml(errorMessage)}
        </div>

        <div style="display:flex; gap:12px; justify-content:center;">
          <button class="btn btn-primary btn-crash-fallback-clear" style="background:#FFB703; color:#412d00; font-weight:700;">
            <span class="material-symbols-outlined">delete_sweep</span> Clear Cache & Reload
          </button>
          <button class="btn btn-secondary btn-crash-fallback-reload">
            <span class="material-symbols-outlined">refresh</span> Retry
          </button>
        </div>
      </div>
    </div>
  `;
  
  const clearBtn = screenEl.querySelector('.btn-crash-fallback-clear');
  if (clearBtn) clearBtn.addEventListener('click', clearAppCacheAndReload);
  
  const reloadBtn = screenEl.querySelector('.btn-crash-fallback-reload');
  if (reloadBtn) reloadBtn.addEventListener('click', () => window.location.reload());
}

function isOperationalError(err) {
  if (!err) return true;
  const msg = err?.message || String(err || '');
  const lower = msg.toLowerCase();
  return (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('network request failed') ||
    lower.includes('abort') ||
    lower.includes('load failed') ||
    lower.includes('notallowederror') ||
    lower.includes('play() failed') ||
    lower.includes('resizeobserver') ||
    lower.includes('printer') ||
    lower.includes('usb') ||
    lower.includes('serial') ||
    lower.includes('timeout') ||
    lower.includes('econnrefused') ||
    lower.includes('connection refused')
  );
}

/**
 * Initialize global window-level unhandled exception and rejection handlers.
 */
export function setupGlobalErrorBoundary() {
  if (typeof window === 'undefined') return;
  window.clearAppCacheAndReload = clearAppCacheAndReload;

  window.addEventListener('error', (event) => {
    // Avoid triggering crash overlay for non-critical resource loading errors (like images)
    if (event.target && event.target.tagName && event.target.tagName !== 'SCRIPT') return;
    if (isOperationalError(event.error || event.message)) {
      console.warn('[GlobalErrorBoundary] Suppressed operational error:', event.error || event.message);
      return;
    }
    // Once the application has booted, never replace the live POS UI with a fatal crash overlay for runtime event errors
    if (window.__RMS_APP_BOOTED) {
      console.warn('[GlobalErrorBoundary] Non-fatal runtime error suppressed:', event.error || event.message);
      return;
    }
    console.error('[GlobalErrorBoundary] Unhandled Window Error:', event.error || event.message);
    renderGlobalCrashUI(event.error || event.message, 'Runtime Execution');
  });

  window.addEventListener('unhandledrejection', (event) => {
    // Don't crash full UI for network/device/audio operational failures
    if (isOperationalError(event.reason)) {
      console.warn('[GlobalErrorBoundary] Suppressed operational rejection:', event.reason);
      return;
    }
    // Once app is booted, never block active POS interface for background promise rejections
    if (window.__RMS_APP_BOOTED) {
      console.warn('[GlobalErrorBoundary] Background Promise Rejection:', event.reason);
      return;
    }
    console.error('[GlobalErrorBoundary] Unhandled Promise Rejection:', event.reason);
    renderGlobalCrashUI(event.reason, 'Async Promise Operation');
  });
}

function escapeErrorHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
