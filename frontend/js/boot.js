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
    var theme = localStorage.getItem('rms_theme') || 'dark';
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


// Root Boot Error Boundary
window.clearAppCacheAndReload = function() {
  try { localStorage.clear(); } catch(e) {}
  try { sessionStorage.clear(); } catch(e) {}
  window.location.hash = '#/login';
  window.location.reload();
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
  showPwaInstallPrompt();
});

function showPwaInstallPrompt() {
  if (document.getElementById('pwa-install-banner') || document.getElementById('pwa-manual-banner')) return;
  
  var banner = document.createElement('div');
  banner.id = 'pwa-install-banner';
  banner.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:var(--color-surface);border:1px solid var(--color-primary);border-radius:16px;padding:16px 20px;box-shadow:0 12px 40px rgba(0,0,0,0.6);z-index:999999;display:flex;align-items:center;gap:16px;width:90%;max-width:420px;animation:slideUp 0.3s ease-out;';
  
  banner.innerHTML = '<div style="width:48px;height:48px;background:var(--color-primary);border-radius:12px;display:flex;align-items:center;justify-content:center;color:#121212;flex-shrink:0;"><span class="material-symbols-outlined" style="font-size:28px;">download</span></div>' +
    '<div style="flex:1;"><h3 style="margin:0 0 4px 0;font-size:16px;color:var(--color-on-surface);font-weight:700;">Install RMS POS</h3><p style="margin:0;font-size:12px;color:var(--color-on-surface-variant);line-height:1.3;">Install this app on your tablet for offline mode and a full-screen experience.</p></div>' +
    '<div style="display:flex;flex-direction:column;gap:8px;"><button id="pwa-install-btn" style="background:var(--color-primary);color:#121212;border:none;border-radius:8px;padding:8px 16px;font-size:14px;font-weight:700;cursor:pointer;">Install</button>' +
    '<button id="pwa-dismiss-btn" style="background:transparent;border:none;color:var(--color-on-surface-variant);font-size:12px;cursor:pointer;">Not now</button></div>';
  
  document.body.appendChild(banner);
  
  document.getElementById('pwa-install-btn').addEventListener('click', async () => {
    if (window.deferredInstallPrompt) {
      window.deferredInstallPrompt.prompt();
      const { outcome } = await window.deferredInstallPrompt.userChoice;
      if (outcome === 'accepted') banner.remove();
      window.deferredInstallPrompt = null;
    }
  });
  
  document.getElementById('pwa-dismiss-btn').addEventListener('click', () => {
    banner.remove();
  });
}

// Fallback manual checker for HTTP or iOS where beforeinstallprompt NEVER fires
window.addEventListener('load', () => {
  const isLocalHost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  const isHttp = window.location.protocol === 'http:';
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
  
  if (!isStandalone) {
    setTimeout(() => {
      // If it fired natively, or they are already in standalone, abort fallback
      if (window.deferredInstallPrompt || isStandalone) return;
      if (document.getElementById('pwa-install-banner') || document.getElementById('pwa-manual-banner')) return;
      
      const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
      
      const banner = document.createElement('div');
      banner.id = 'pwa-manual-banner';
      banner.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:var(--color-surface);border:1px solid var(--color-surface-container-highest);border-radius:16px;padding:16px 20px;box-shadow:0 12px 40px rgba(0,0,0,0.6);z-index:999999;display:flex;align-items:center;gap:16px;width:90%;max-width:420px;animation:slideUp 0.3s ease-out;';
      
      const instruction = isIos 
        ? "Tap the <b>Share</b> icon below and select <b>Add to Home Screen</b> to install RMS POS."
        : (isHttp && !isLocalHost) 
          ? "Tap the browser menu (⋮) and select <b>Add to Home screen</b>. (Automatic prompts require HTTPS)"
          : "Tap the browser menu (⋮) and select <b>Install app</b>.";
          
      banner.innerHTML = '<div style="flex:1;"><h3 style="margin:0 0 6px 0;font-size:14px;color:var(--color-on-surface);display:flex;align-items:center;gap:6px;font-weight:700;"><span class="material-symbols-outlined" style="font-size:18px;color:var(--color-primary);">app_shortcut</span> Install App Manually</h3>' +
        '<p style="margin:0;font-size:12px;color:var(--color-on-surface-variant);line-height:1.4;">' + instruction + '</p></div>' +
        '<button id="pwa-manual-dismiss" style="background:transparent;border:none;color:var(--color-on-surface-variant);cursor:pointer;padding:8px;"><span class="material-symbols-outlined">close</span></button>';
      
      document.body.appendChild(banner);
      document.getElementById('pwa-manual-dismiss').addEventListener('click', () => banner.remove());
    }, 4000);
  }
});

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
