// Server URL Pre-Hydration (Immediate initialization before ES modules load)
(function() {
  try {
    var params = new URLSearchParams(window.location.search);
    var serverParam = params.get('server');
    if (serverParam) {
      window.__RMS_SERVER_URL__ = serverParam.replace(/\/+$/, '');
      try { localStorage.setItem('rms_server_url', window.__RMS_SERVER_URL__); } catch(_) {}
    } else if (window.RMSNativeBridge && typeof window.RMSNativeBridge.getServerUrl === 'function') {
      var bridgeServer = window.RMSNativeBridge.getServerUrl();
      if (bridgeServer) {
        window.__RMS_SERVER_URL__ = bridgeServer.replace(/\/+$/, '');
        try { localStorage.setItem('rms_server_url', window.__RMS_SERVER_URL__); } catch(_) {}
      }
    }
  } catch(e) {}
})();

// POS Cart Width Pre-Hydration (Immediate initialization before CSS paints)
(function() {
  try {
    var savedCartWidth = localStorage.getItem('rms_pos_cart_width');
    if (savedCartWidth) {
      var w = parseInt(savedCartWidth, 10);
      if (!isNaN(w) && w >= 280 && w <= 750) {
        document.documentElement.style.setProperty('--pos-cart-width', w + 'px');
      }
    } else {
      document.documentElement.style.setProperty('--pos-cart-width', '480px');
    }
  } catch(e) {}
})();

// UI Font Scale Pre-Hydration (Immediate initialization before CSS paints so reduced/enlarged size never flickers or reverts)
(function() {
  try {
    var scaleKey = 'rms_ui_font_scale';
    var rawScale = null;
    try { rawScale = localStorage.getItem(scaleKey); } catch(e) {}
    if (!rawScale) {
      try { rawScale = sessionStorage.getItem(scaleKey); } catch(e) {}
    }
    if (rawScale) {
      var parsedScale = parseFloat(rawScale);
      if (!isNaN(parsedScale) && parsedScale >= 0.55 && parsedScale <= 1.60) {
        var normScale = parsedScale.toFixed(4);
        document.documentElement.style.setProperty('--ui-font-scale', normScale);
        try { localStorage.setItem(scaleKey, normScale); } catch(e) {}
        try { sessionStorage.setItem(scaleKey, normScale); } catch(e) {}
      }
    }
  } catch(e) {}
})();

// Native APK & Embedded Environment fetch router:
// Redirects relative /api/, /health, and /media/ requests to the remote RMS server
// when running under the virtual embedded origin (appassets.androidplatform.net)
(function() {
  var origFetch = window.fetch;
  if (!origFetch) return;
  window.fetch = function(input, init) {
    try {
      var isApk = (window.location && window.location.hostname === 'appassets.androidplatform.net');
      var server = window.__RMS_SERVER_URL__ || (function(){ try { return localStorage.getItem('rms_server_url') || ''; } catch(e){ return ''; } })();
      if (server && (isApk || (window.location && server !== window.location.origin))) {
        server = server.replace(/\/+$/, '');
        if (typeof input === 'string') {
          if (input.startsWith('/api/') || input.startsWith('/health') || input.startsWith('/media/')) {
            input = server + input;
          }
        } else if (input instanceof Request) {
          var url = input.url;
          if (url && (url.includes('appassets.androidplatform.net/api/') || url.includes('appassets.androidplatform.net/health') || url.includes('appassets.androidplatform.net/media/'))) {
            var newUrl = url.replace(/https?:\/\/appassets\.androidplatform\.net/, server);
            input = new Request(newUrl, input);
          }
        }
      }
    } catch (_) {}
    // Pass the rewritten input, not the original `arguments` object: using
    // arguments silently discarded the URL rewrite and sent every relative
    // /api write to the WebView asset host instead of the RMS server.
    return origFetch.call(this, input, init);
  };
})();

// Service Worker Registration
(function() {
  var isApk = (typeof window !== 'undefined' && window.location && window.location.hostname === 'appassets.androidplatform.net');
  var isNativeDesktop = !!(
    (window.chrome && window.chrome.webview) ||
    window.__RMS_NATIVE_CONTAINER ||
    (new URLSearchParams(window.location.search).get('is_epos') === '1') ||
    (/localhost|127\.0\.0\.1/.test(window.location.hostname) && /Edg\//.test(navigator.userAgent) && /WebView/i.test(navigator.userAgent))
  );

  if ('serviceWorker' in navigator) {
    if (isNativeDesktop || isApk) {
      // In native desktop or APK embedded mode, unregister any service workers
      navigator.serviceWorker.getRegistrations().then(function(registrations) {
        for (var i = 0; i < registrations.length; i++) {
          registrations[i].unregister();
        }
      }).catch(function() {});
    } else {
      window.addEventListener('load', function() {
        navigator.serviceWorker.register('/sw.js').then(function(registration) {
          console.log('SW registered: ', registration.scope);
          try { registration.update(); } catch(e) {}
        }).catch(function(registrationError) {
          console.log('SW registration failed: ', registrationError);
        });
      });
    }
  }
})();

// Theme Pre-Hydration (Prevents FOUC)
//
// This file is a CLASSIC script in <head>, so it runs before any ES module —
// before utils/storage.js has executed and defined window.safeGetStorage. It
// used to call safeGetStorage here, which threw ReferenceError, was swallowed by
// the empty catch below, and left the theme un-hydrated. The visible symptom was
// a flash of the wrong theme on every launch: the page painted with `data-theme`
// unset and only corrected itself once themeStore ran, after first paint.
//
// An import is not an option — module scripts are deferred by definition, so
// anything they define arrives too late to prevent a flash. The read has to
// happen here, inline. It mirrors safeGetStorage for this key: themeStore writes
// the bare string 'light' or 'dark', not JSON.
(function() {
  try {
    var theme = null;
    try {
      theme = window.localStorage ? window.localStorage.getItem('rms_theme') : null;
    } catch (storageBlocked) {
      // Private browsing, or storage denied. 'dark' is a fine answer.
    }
    if (theme !== 'light' && theme !== 'dark') theme = 'dark';
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.classList.add(theme);
  } catch (e) {}
})();

// APK Environment Detection for Tablet Scaling + Pinch-to-Zoom
(function() {
  try {
    var isAndroid = /Android/i.test(navigator.userAgent);
    var isWebview = /wv/i.test(navigator.userAgent) || window.Capacitor || window.ReactNativeWebView;
    var isNativeApkBridge = !!window.RMSNativeBridge ||
      (window.location && window.location.hostname === 'appassets.androidplatform.net');
    if (isNativeApkBridge || (isAndroid && isWebview)) {
      document.documentElement.classList.add('apk-build');

      // -- Viewport patch: allow pinch-to-zoom on APK --
      // The static <meta name="viewport"> has user-scalable=no (needed for web/PWA).
      // On the APK we override it so the WebView zoom engine can accept pinch gestures.
      // max-scale=5 gives plenty of room to zoom in on small text; min-scale=0.5
      // lets the user zoom back out slightly if needed.
      var vpMeta = document.querySelector('meta[name="viewport"]');
      if (vpMeta) {
        vpMeta.setAttribute('content',
          'width=device-width, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover');
      }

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

function isOperationalError(err) {
  if (!err) return true;
  var msg = (err && err.message) ? err.message : String(err);
  var lower = msg.toLowerCase();
  return (
    lower.indexOf('failed to fetch') !== -1 ||
    lower.indexOf('networkerror') !== -1 ||
    lower.indexOf('network request failed') !== -1 ||
    lower.indexOf('abort') !== -1 ||
    lower.indexOf('load failed') !== -1 ||
    lower.indexOf('notallowederror') !== -1 ||
    lower.indexOf('play() failed') !== -1 ||
    lower.indexOf('resizeobserver') !== -1 ||
    lower.indexOf('printer') !== -1 ||
    lower.indexOf('usb') !== -1 ||
    lower.indexOf('serial') !== -1 ||
    lower.indexOf('timeout') !== -1 ||
    lower.indexOf('econnrefused') !== -1 ||
    lower.indexOf('connection refused') !== -1
  );
}

window.__showBootCrash = function(err) {
  if (document.getElementById('rms-crash-overlay')) return;
  var msg = (err && err.message) || String(err || 'Unknown startup error');
  var div = document.createElement('div');
  div.id = 'rms-crash-overlay';
  div.style.cssText = 'position:fixed;inset:0;z-index:999999;background:#121212;display:flex;align-items:center;justify-content:center;padding:24px;font-family:sans-serif;color:#fff;';
  div.innerHTML = '<div style="background:#1E1E1E;border:1px solid rgba(255,107,53,0.4);border-radius:20px;padding:36px 32px;max-width:520px;width:100%;text-align:center;box-shadow:0 20px 60px rgba(0,0,0,0.8);">' +
    '<div style="width:64px;height:64px;border-radius:50%;background:rgba(255,107,53,0.15);display:flex;align-items:center;justify-content:center;margin:0 auto 16px;font-size:32px;color:#FF6B35;">⚠️</div>' +
    '<h2 style="font-size:20px;margin-bottom:8px;">Application Error Encountered</h2>' +
    '<p style="font-size:13px;color:#a1a1aa;line-height:1.6;margin-bottom:16px;">The application encountered an unexpected runtime issue. You can reload or clear the local cache to restore standard operation.</p>' +
    '<div style="background:#141414;border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:12px;font-family:monospace;font-size:11px;color:#ffb4ab;margin-bottom:20px;text-align:left;word-break:break-all;">' + msg + '</div>' +
    '<div style="display:flex;flex-direction:column;gap:10px;">' +
    '<button id="crash-reload-btn" style="background:#FFB703;color:#412d00;border:none;border-radius:12px;padding:14px 24px;font-size:14px;font-weight:700;cursor:pointer;width:100%;">Clear App Cache &amp; Reload</button>' +
    '<button id="crash-retry-btn" style="background:rgba(255,255,255,0.08);color:#fff;border:1px solid rgba(255,255,255,0.15);border-radius:12px;padding:12px 24px;font-size:13px;font-weight:600;cursor:pointer;width:100%;">Reload Application</button>' +
    '</div>' +
    '</div>';
  document.body ? document.body.appendChild(div) : document.documentElement.appendChild(div);
  
  var btn = document.getElementById('crash-reload-btn');
  if (btn) {
    btn.addEventListener('click', window.clearAppCacheAndReload);
  }
  var retryBtn = document.getElementById('crash-retry-btn');
  if (retryBtn) {
    retryBtn.addEventListener('click', function() { window.location.reload(); });
  }
};

window.addEventListener('error', function(e) {
  if (e.target && e.target.tagName && e.target.tagName !== 'SCRIPT') return;
  if (isOperationalError(e.error || e.message)) {
    console.warn('[RMS Non-fatal Script Error]:', e.error || e.message);
    return;
  }
  window.__showBootCrash(e.error || e.message);
});

window.addEventListener('unhandledrejection', function(e) {
  if (isOperationalError(e.reason)) {
    console.warn('[RMS Non-fatal Promise Rejection]:', e.reason);
    return;
  }
  // Once the app has booted, do not take down the entire POS UI for background promise failures
  if (window.__RMS_APP_BOOTED) {
    console.warn('[RMS Background Promise Rejection]:', e.reason);
    return;
  }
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

// ============================================================================
// Native application experience.
//
// Copy, cut, paste and text selection are deliberately NOT restricted anywhere
// in the app: staff paste tip amounts, order notes, bank details and customer
// messages all day, and copy order numbers and bill text out again. Only the
// browser inspector shortcuts are suppressed.
// ============================================================================
(function() {
  function isEditable(el) {
    if (!el) return false;
    var tag = (el.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
  }

  function hasSelection() {
    try {
      var s = window.getSelection && window.getSelection();
      return !!(s && String(s).length > 0);
    } catch (_) { return false; }
  }

  // Right-click: keep the native menu wherever it offers Copy / Paste (editable
  // fields, or any selected text); suppress it elsewhere so "Inspect" is not
  // offered on bare UI chrome.
  document.addEventListener('contextmenu', function(e) {
    if (isEditable(e.target) || hasSelection()) return;
    e.preventDefault();
  }, true);

  // Inspector / view-source shortcuts only. Ctrl+C / Ctrl+V / Ctrl+X / Ctrl+A
  // are never touched.
  document.addEventListener('keydown', function(e) {
    var k = e.key;
    var ctrl = e.ctrlKey || e.metaKey;
    if (k === 'F12' || (ctrl && e.shiftKey && (k === 'I' || k === 'i' ||
        k === 'J' || k === 'j' || k === 'K' || k === 'k'))) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (ctrl && !e.shiftKey && (k === 'u' || k === 'U')) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
})();
