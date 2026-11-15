/**
 * splash.js — UJ Kitchen & Bar Clean Fast Picture/Logo Splash
 *
 * Fast, lightweight startup:
 * - High-speed zero-latency rendering (zero canvas loops, zero heavy keyframes)
 * - Retains sound audition APIs for /sound-preview.html
 * - Auto-dismisses immediately when RMS finishes hydrating (rms:app-hydrated)
 * - Safe fallback dismiss if hydration takes <600ms or on user tap
 */

(function () {
  'use strict';

  // ── Web Audio helper (retained for sound-preview.html and ready-beep) ──────
  var audioCtx = null;
  function ensureAudio() {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!window.__rmsAudioContext) window.__rmsAudioContext = new AC();
      audioCtx = window.__rmsAudioContext;
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(function () {});
      return audioCtx;
    } catch (e) {
      return null;
    }
  }
  window.getRMSAudioContext = ensureAudio;

  var READY_BEEP_VARIANT = 'rising';

  var READY_BEEP_VARIANTS = {
    doubleBlip: {
      label: 'Double blip (A5 to E6)',
      hint: 'Crisp two-note "loaded and ready"',
      notes: [
        { freq: 880.00,  at: 0.00, dur: 0.11, gain: 0.22, type: 'sine' },
        { freq: 1318.51, at: 0.11, dur: 0.11, gain: 0.22, type: 'sine' }
      ]
    },
    singleBeep: {
      label: 'Single beep (1000 Hz)',
      hint: 'Minimal one-tone confirmation',
      notes: [
        { freq: 1000.00, at: 0.00, dur: 0.14, gain: 0.20, type: 'sine' }
      ]
    },
    rising: {
      label: 'Rising two-tone (C6 to E6)',
      hint: 'Upward glide — "all systems up"',
      notes: [
        { freq: 1046.50, at: 0.00, dur: 0.10, gain: 0.20, type: 'triangle' },
        { freq: 1318.51, at: 0.09, dur: 0.13, gain: 0.22, type: 'triangle' }
      ]
    },
    tripleTick: {
      label: 'Triple tick (1500 Hz)',
      hint: 'Quick three-click system confirm',
      notes: [
        { freq: 1500.00, at: 0.00, dur: 0.05, gain: 0.16, type: 'square' },
        { freq: 1500.00, at: 0.07, dur: 0.05, gain: 0.16, type: 'square' },
        { freq: 1500.00, at: 0.14, dur: 0.05, gain: 0.16, type: 'square' }
      ]
    },
    warmPing: {
      label: 'Warm ping (660 Hz bell)',
      hint: 'Softer single ping with harmonic',
      notes: [
        { freq: 660.00, at: 0.00, dur: 0.32, gain: 0.22, type: 'sine' },
        { freq: 990.00, at: 0.22, dur: 0.09, gain: 0.22, type: 'sine' }
      ]
    },
    twoPing: {
      label: 'Two pings (660 Hz + 990 Hz)',
      hint: 'Bell-style double ping, roomy',
      notes: [
        { freq: 660.00, at: 0.00, dur: 0.16, gain: 0.20, type: 'sine' },
        { freq: 990.00, at: 0.14, dur: 0.26, gain: 0.20, type: 'sine' }
      ]
    }
  };

  var pendingBeepVariant = null;
  var unlockListenersBound = false;

  function renderBeep(variantKey) {
    try {
      var variant = READY_BEEP_VARIANTS[variantKey];
      if (!variant) return false;
      var ctx = ensureAudio();
      if (!ctx || ctx.state !== 'running') return false;

      var now = ctx.currentTime;
      variant.notes.forEach(function (n) {
        var t    = now + (n.at || 0);
        var osc  = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = n.type || 'sine';
        osc.frequency.setValueAtTime(n.freq, t);
        gain.gain.setValueAtTime(0, t);
        gain.gain.linearRampToValueAtTime(n.gain || 0.20, t + 0.008);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + n.dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t);
        osc.stop(t + n.dur + 0.02);
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  function playBeepVariant(variantKey) {
    if (renderBeep(variantKey)) return true;
    var ctx = ensureAudio();
    if (!ctx) return false;
    pendingBeepVariant = variantKey;
    bindAudioUnlock();
    ctx.resume().then(function () {
      if (ctx.state === 'running' && pendingBeepVariant === variantKey) {
        pendingBeepVariant = null;
        renderBeep(variantKey);
      }
    }).catch(function () {});
    return false;
  }

  function playReadyBeep() {
    playBeepVariant(READY_BEEP_VARIANT);
  }

  function bindAudioUnlock() {
    if (unlockListenersBound) return;
    unlockListenersBound = true;
    var unlock = function () {
      var ctx = ensureAudio();
      if (!ctx) return;
      var settle = function () {
        if (ctx.state !== 'running') return;
        unbind();
        if (pendingBeepVariant) {
          var key = pendingBeepVariant;
          pendingBeepVariant = null;
          renderBeep(key);
        }
      };
      if (ctx.state === 'running') settle();
      else ctx.resume().then(settle).catch(function () {});
    };
    var unbind = function () {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
      window.removeEventListener('touchstart', unlock);
    };
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });
    window.addEventListener('touchstart', unlock, { passive: true });
  }

  window.rmsReadyBeep = {
    variants: READY_BEEP_VARIANTS,
    current: function () { return READY_BEEP_VARIANT; },
    play: function (key) { return playBeepVariant(key); }
  };

  // ── Session tracking ──────────────────────────────────────────────────────
  var SPLASH_SEEN_KEY = 'rms_splash_played';
  var splashBootToken = '';

  function isCfdLaunch() {
    try {
      var search = window.location.search || '';
      var hash = window.location.hash || '';
      return search.includes('cfd=') || search.includes('is_cfd=') || search.includes('mode=cfd') || hash.includes('cfd');
    } catch (e) {
      return false;
    }
  }

  function isRefreshLaunch() {
    var navType = '';
    try {
      var nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
      if (nav && nav.type) navType = nav.type;
    } catch (e) {}
    if (navType === 'reload') return true;

    try {
      splashBootToken = new URLSearchParams(window.location.search || '').get('cb') || '';
      var seen = sessionStorage.getItem(SPLASH_SEEN_KEY);
      if (seen === null) return false;
      if (splashBootToken && splashBootToken !== seen) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function markSplashSeen() {
    try { sessionStorage.setItem(SPLASH_SEEN_KEY, splashBootToken || Date.now().toString()); } catch (e) {}
  }

  // ── Splash Lifecycle ──────────────────────────────────────────────────────
  function initSplashScreen() {
    var splashEl = document.getElementById('app-splash-screen');
    if (!splashEl) return;

    var isCfd = isCfdLaunch();
    var isPreview = window.location.href.indexOf('preview') !== -1;
    var isRefresh = !isPreview && isRefreshLaunch();

    if (isCfd || isRefresh) {
      if (splashEl.parentNode) {
        splashEl.parentNode.removeChild(splashEl);
      } else {
        splashEl.style.display = 'none';
      }
      window.dispatchEvent(new CustomEvent('rms:splash-complete'));
      return;
    }

    var startTime = Date.now();
    var minDisplayMs = 0;
    var dismissed = false;

    function dismissSplash() {
      if (dismissed) return;
      dismissed = true;

      splashEl.classList.add('splash-fade-out');
      setTimeout(function () {
        if (splashEl.parentNode) splashEl.parentNode.removeChild(splashEl);
        markSplashSeen();
        playReadyBeep();
        window.dispatchEvent(new CustomEvent('rms:splash-complete'));
      }, 60);
    }

    function scheduleDismiss() {
      var elapsed = Date.now() - startTime;
      var remaining = Math.max(0, minDisplayMs - elapsed);
      if (remaining === 0) {
        dismissSplash();
      } else {
        setTimeout(dismissSplash, remaining);
      }
    }

    // Dismiss immediately when app is ready
    if (window.__appStatus === 'SUCCESS' || window.__appStatus === 'ERROR') {
      scheduleDismiss();
    } else {
      window.addEventListener('rms:app-hydrated', scheduleDismiss, { once: true });
    }

    // Fallback dismiss after 350ms max so launch is always instant
    setTimeout(dismissSplash, 350);

    // Immediate dismiss on click/tap
    splashEl.addEventListener('click', dismissSplash, { once: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSplashScreen);
  } else {
    initSplashScreen();
  }

  window.replaySplashAnimation = function () { window.location.reload(); };

})();
