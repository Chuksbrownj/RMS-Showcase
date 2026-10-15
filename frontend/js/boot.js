// Service Worker Registration
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').then(registration => {
      console.log('SW registered: ', registration.scope);
    }).catch(registrationError => {
      console.log('SW registration failed: ', registrationError);
    });
  });
}

// Theme Pre-Hydration (Prevents FOUC)
(function() {
  try {
    var theme = safeGetStorage('rms_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.classList.add(theme);
  } catch (e) {}
})();

// APK Environment Detection for Tablet Scaling
(function() {
  try {
    var isAndroid = /Android/i.test(navigator.userAgent);
    var isWebview = /wv/i.test(navigator.userAgent) || window.Capacitor || window.ReactNativeWebView;
    if (isAndroid && isWebview) {
      document.documentElement.classList.add('apk-build');
      window.addEventListener('DOMContentLoaded', function() {
        if (document.body) document.body.classList.add('apk-build');
      });
    }
  } catch (e) {}
})();

// Touch-device flag, used to switch OFF screen transition animations.
//
// Tablets are almost always in landscape (1280x800, 1024x768, ...), so the
// existing max-width:767px / portrait media queries never matched and every
// screen change — including launching the customer display and coming back to
// the app — played the slide-in animation. Staff asked for those to load
// directly, so the flag is set from the device itself rather than the viewport.
(function() {
  try {
    var ua = navigator.userAgent || '';
    var isTabletUA = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(ua);
    var isCoarsePointer = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    if (isTabletUA || isCoarsePointer) {
      document.documentElement.setAttribute('data-device', 'touch');
    }
  } catch (e) {}
})();


// Root Boot Error Boundary
window.clearAppCacheAndReload = function() {
  try { localStorage.clear(); } catch(e) {}
  try { sessionStorage.clear(); } catch(e) {}

  var jobs = [];
  try {
    if ('serviceWorker' in navigator) {
      jobs.push(navigator.serviceWorker.getRegistrations().then(function(regs) {
        return Promise.all(regs.map(function(r) { return r.unregister(); }));
      }));
    }
  } catch(e) {}
  try {
    if (window.caches) {
      jobs.push(caches.keys().then(function(keys) {
        return Promise.all(keys.map(function(k) { return caches.delete(k); }));
      }));
    }
  } catch(e) {}

  var go = function() {
    window.location.hash = '#/login';
    window.location.href = window.location.origin + window.location.pathname + '?fresh=' + Date.now() + window.location.hash;
  };
  // Never hang the reload if a cleanup promise stalls.
  Promise.race([
    Promise.all(jobs),
    new Promise(function(res) { setTimeout(res, 2500); })
  ]).then(go, go);
};

window.__showBootCrash = function(err) {
  if (document.getElementById('rms-crash-overlay')) return;
  var msg = (err && err.message) || String(err || 'Unknown startup error');
  var div = document.createElement('div');
  div.id = 'rms-crash-overlay';
  div.style.cssText = 'position:fixed;inset:0;z-index:999999;background:#121212;display:flex;align-items:center;justify-content:center;padding:24px;font-family:sans-serif;color:#fff;';
  div.innerHTML = '<div style="background:#1E1E1E;border:1px solid rgba(255,107,53,0.4);border-radius:20px;padding:36px 32px;max-width:520px;width:100%;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,0.8);">' +
    '<div style="width:64px;height:64px;border-radius:50%;background:rgba(255,107,53,0.15);display:flex;align-items:center;justify-content:center;margin:0 auto 16px;font-size:32px;color:#FF6B35;">⚠️</div>' +
    '<h2 style="font-size:20px;margin-bottom:8px;">Application Startup Error</h2>' +
    '<p style="font-size:13px;color:#a1a1aa;line-height:1.6;margin-bottom:16px;">The application encountered an error while hydrating state. Clear the local cache to restore standard operation.</p>' +
    '<div style="background:#141414;border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:12px;font-family:monospace;font-size:11px;color:#ffb4ab;margin-bottom:20px;text-align:left;word-break:break-all;">' + msg + '</div>' +
    '<button id="crash-reload-btn" style="background:#FFB703;color:#412d00;border:none;border-radius:12px;padding:14px 24px;font-size:14px;font-weight:700;cursor:pointer;width:100%;">Clear App Cache &amp; Reload</button>' +
    '</div>';
  document.body ? document.body.appendChild(div) : document.documentElement.appendChild(div);
  
  var btn = document.getElementById('crash-reload-btn');
  if (btn) {
    btn.addEventListener('click', window.clearAppCacheAndReload);
  }
};

window.addEventListener('error', function(e) {
  if (e.target && e.target.tagName && e.target.tagName !== 'SCRIPT') return;
  window.__showBootCrash(e.error || e.message);
});

window.addEventListener('unhandledrejection', function(e) {
  if (e.reason && String(e.reason).includes('Failed to fetch')) return;
  window.__showBootCrash(e.reason);
});

// RMS backend WebSocket port
window.__RMS_WS_PORT = window.__RMS_WS_PORT || window.location.port || '8080';

// ==========================================
// PWA INSTALLATION UI & FALLBACK HANDLER
// ==========================================
window.deferredInstallPrompt = null;

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  window.deferredInstallPrompt = e;
  // showPwaInstallPrompt(); // Removed per user request
});

function showPwaInstallPrompt() {
  // Banner logic removed per user request
  return;
}


// Load Material Symbols Font and prevent FOUC
if ('fonts' in document) {
  document.fonts.load('1em "Material Symbols Outlined"').then(function() {
    if (document.documentElement) {
      document.documentElement.classList.add('icons-loaded');
    }
  }).catch(function(e) {
    console.warn('Font preload error:', e);
  });
}
