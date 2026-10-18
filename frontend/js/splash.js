/**
 * splash.js — UJ Kitchen & Bar Cinematic Launch Experience v3
 *
 * Sequence:
 *   0.05s  Spotlight opens / film grain starts
 *   0.20s  Welcome chime (Web Audio API)
 *   0.30s  Logo SLAMS in from above — white flash — shockwave ring bursts
 *   0.45s  Ember particles ignite on canvas
 *   0.65s  Brand letters drop in one by one (UJ KITCHEN & BAR)
 *   0.95s  Light sweep crosses the logo
 *   1.15s  Tagline glides in
 *   3.50s  Iris wipe closes (dark circle expands from centre → reveals login)
 *   on exit Quick "ready" beep confirms the app has loaded and the login
 *           screen is live
 *
 * A refresh (F5, or the app reloading itself inside the same session) plays a
 * compressed ~1s version of the same beats followed by the standard iris wipe,
 * so re-entering the POS takes about 1.8s. Only a cold launch — the native /
 * client start (cb= stamp) or the first load of a browser session — plays the
 * full cinematic above.
 *
 * Ready-beep variants can be auditioned at /sound-preview.html — set the chosen
 * key in READY_BEEP_VARIANT below.
 */

(function () {
  'use strict';

  // ── Web Audio chime (no user gesture required for AudioContext) ──────────
  var audioCtx = null;

  // One AudioContext for the whole app. Autoplay policy keeps it suspended
  // until the first user gesture, so every sound reuses this instance instead of
  // creating fresh (also-suspended) ones that exhaust hardware audio channels on Android.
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

  // ── Ready beep ───────────────────────────────────────────────────────────
  // Fired the instant the splash clears and the login screen is live, so the
  // operator hears that the terminal has finished loading and is ready.
  //
  // Audition every variant at /sound-preview.html, then put the winning key in
  // READY_BEEP_VARIANT (the key is also the label shown on the preview page).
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
        { freq: 990.00, at: 0.00, dur: 0.22, gain: 0.09, type: 'sine' }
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

  var pendingBeepVariant = null;   // armed while the AudioContext is still suspended
  var unlockListenersBound = false;

  // Renders one variant on the shared context. Returns false (never throws) when
  // the browser has not let us start audio yet.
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
      return false; // beep is cosmetic — never break the launch over audio
    }
  }

  // Play a variant now, or the moment the browser permits audio (first gesture).
  function playBeepVariant(variantKey) {
    if (renderBeep(variantKey)) return true;

    var ctx = ensureAudio();
    if (!ctx) return false;

    pendingBeepVariant = variantKey;
    bindAudioUnlock();

    // resume() settles on the gesture that just happened (e.g. the preview page
    // button) or stays pending until the operator's first interaction.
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

  // Resumes the shared AudioContext on the operator's first tap/key press and
  // flushes a beep that was armed while the context was still suspended.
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

  // Exposed so /sound-preview.html can enumerate and audition the variants.
  window.rmsReadyBeep = {
    variants: READY_BEEP_VARIANTS,
    current: function () { return READY_BEEP_VARIANT; },
    play: function (key) { return playBeepVariant(key); }
  };

  function playWelcomeChime() {
    try {
      var ctx = ensureAudio();
      if (!ctx) return;

      var now = ctx.currentTime;
      // Warm pentatonic chord — C5, E5, G5, C6
      [523.25, 659.25, 783.99, 1046.5].forEach(function (freq, i) {
        var osc  = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = i === 3 ? 'sine' : 'triangle';
        osc.frequency.setValueAtTime(freq, now + i * 0.08);
        gain.gain.setValueAtTime(0,    now + i * 0.08);
        gain.gain.linearRampToValueAtTime(0.18, now + i * 0.08 + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.08 + 1.7);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.08);
        osc.stop(now  + i * 0.08 + 1.8);
      });
    } catch (e) { /* ignore — chime is cosmetic */ }
  }

  // ── Ember / spark particle canvas ────────────────────────────────────────
  function startEmbers(canvas) {
    if (!canvas || !canvas.getContext) return function () {};
    var ctx = canvas.getContext('2d');
    canvas.width  = window.innerWidth;
    canvas.height = window.innerHeight;

    var cx = canvas.width  / 2;
    var cy = canvas.height / 2 + 30;   // slightly below logo centre

    function newParticle(staggerLife) {
      var spread = (Math.random() - 0.5) * 110;
      var spd    = 0.6 + Math.random() * 2.8;
      var ang    = -(Math.PI / 2) + (Math.random() - 0.5) * 0.65;
      return {
        x:     cx + spread,
        y:     cy + (Math.random() * 30),
        vx:    Math.cos(ang) * spd,
        vy:    Math.sin(ang) * spd,
        life:  staggerLife !== undefined ? staggerLife : 1.0,
        decay: 0.007 + Math.random() * 0.011,
        r:     1.4 + Math.random() * 2.8,
        hue:   22 + Math.random() * 34   // orange → yellow
      };
    }

    var parts = [];
    for (var i = 0; i < 40; i++) {
      parts.push(newParticle(Math.random()));
    }

    var running = true;
    var raf;
    var tick = 0;

    function frame() {
      if (!running) return;
      raf = requestAnimationFrame(frame);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      tick++;

      // Spawn new embers continuously
      if (tick % 3 === 0 && parts.length < 55) {
        parts.push(newParticle());
      }

      for (var j = parts.length - 1; j >= 0; j--) {
        var p = parts[j];
        p.x  += p.vx + (Math.random() - 0.5) * 0.35;
        p.y  += p.vy;
        p.vy -= 0.025;   // upward acceleration
        p.vx *= 0.988;
        p.r  *= 0.998;
        p.life -= p.decay;

        if (p.life <= 0) { parts.splice(j, 1); continue; }

        var a = p.life;
        var g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r * 2.2);
        g.addColorStop(0,   'hsla(' + p.hue + ',100%,82%,'  + a + ')');
        g.addColorStop(0.5, 'hsla(' + p.hue + ',100%,55%,'  + (a * 0.55) + ')');
        g.addColorStop(1,   'hsla(' + p.hue + ',100%,28%, 0)');
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r * 2.2, 0, Math.PI * 2);
        ctx.fillStyle = g;
        ctx.fill();
      }
    }

    frame();
    return function stop() { running = false; cancelAnimationFrame(raf); };
  }

  // ── Letter-by-letter brand name reveal ───────────────────────────────────
  var BRAND_TEXT = 'UJ KITCHEN \u0026 BAR';   // & encoded as entity

  function buildLetters(container) {
    container.innerHTML = '';
    // Split on actual characters — keep & as its own token
    var chars = BRAND_TEXT.split('');
    chars.forEach(function (ch) {
      var span = document.createElement('span');
      span.className   = 'splash-letter';
      // Non-breaking space for real spaces so they take up width
      span.textContent = ch === ' ' ? '\u00A0' : ch;
      container.appendChild(span);
    });
  }

  function revealLetters(container, stepMs) {
    var step = stepMs || 58;
    var letters = container.querySelectorAll('.splash-letter');
    letters.forEach(function (el, i) {
      setTimeout(function () {
        el.classList.add('splash-letter-visible');
      }, i * step);
    });
  }

  // ── Iris wipe exit ────────────────────────────────────────────────────────
  function irisExit(splashEl, irisEl, onDone) {
    if (irisEl) {
      irisEl.classList.add('splash-iris-active');
      setTimeout(function () {
        splashEl.style.display = 'none';
        onDone();
      }, 820);
    } else {
      // Fallback: simple fade
      splashEl.style.transition = 'opacity 0.5s';
      splashEl.style.opacity    = '0';
      setTimeout(function () {
        splashEl.style.display = 'none';
        onDone();
      }, 550);
    }
  }

  // ── Main orchestrator ─────────────────────────────────────────────────────
  // ── Cold launch vs. refresh ───────────────────────────────────────────────
  // The full cinematic belongs to a cold launch: the native/client start (the
  // launcher stamps cb=) and the first load of a browser session. Anything
  // after that in the same session — the operator hitting refresh, or the app
  // reloading itself — is a refresh and gets the short timeline instead.
  var SPLASH_SEEN_KEY = 'rms_splash_played';
  var splashBootToken = '';   // the launcher's cb= stamp for this load, if any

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
    // A browser reload is unambiguous.
    var navType = '';
    try {
      var nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
      if (nav && nav.type) navType = nav.type;
    } catch (e) { /* fall through to the session checks */ }
    if (navType === 'reload') return true;

    try {
      splashBootToken = new URLSearchParams(window.location.search || '').get('cb') || '';
      var seen = sessionStorage.getItem(SPLASH_SEEN_KEY);
      if (seen === null) return false;                              // first load of this session
      if (splashBootToken && splashBootToken !== seen) return false; // launcher started the app again
      return true;                                                  // reloaded inside the session
    } catch (e) {
      return false;   // no storage: play it safe and play the full cinematic
    }
  }

  // Stamped once the long cinematic has actually finished, so an interrupted
  // cold launch (the cache-busting reload) still gets its full animation.
  function markSplashSeen() {
    try { sessionStorage.setItem(SPLASH_SEEN_KEY, splashBootToken || Date.now().toString()); } catch (e) { /* cosmetic */ }
  }

  function initSplashScreen() {
    var splashEl   = document.getElementById('app-splash-screen');
    if (!splashEl) return;

    var isCfd = isCfdLaunch();
    var isRefresh = isRefreshLaunch();

    // ── Direct launch on refresh or CFD: completely remove splash with no animation ──
    if (isCfd || isRefresh) {
      if (splashEl.parentNode) {
        splashEl.parentNode.removeChild(splashEl);
      } else {
        splashEl.style.display = 'none';
      }
      window.dispatchEvent(new CustomEvent('rms:splash-complete'));
      return;
    }

    var logoEl     = document.getElementById('splash-logo');
    var flashEl    = document.getElementById('splash-flash');
    var shockEl    = document.getElementById('splash-shockwave');
    var sweepEl    = document.getElementById('splash-sweep');
    var headingEl  = document.getElementById('splash-brand-heading');
    var taglineEl  = document.getElementById('splash-tagline');
    var canvasEl   = document.getElementById('splash-canvas');
    var irisEl     = document.getElementById('splash-iris');

    // Build letter spans immediately (they start invisible)
    if (headingEl) buildLetters(headingEl);

    // Cold launch keeps the full cinematic sequence
    var T = { chime: 200,  slam: 300, embers: 450, letters: 650, letterStep: 58, sweep: 950, tagline: 1150, exit: 3500, skip: 1500 };

    var stopEmbers = null;
    var dismissed  = false;

    function dismissSplash() {
      if (dismissed) return;
      dismissed = true;
      if (stopEmbers) stopEmbers();
      irisExit(splashEl, irisEl, function () {
        if (splashEl.parentNode) splashEl.parentNode.removeChild(splashEl);
        markSplashSeen();
        // Login screen is now on screen — confirm the app is loaded and ready.
        playReadyBeep();
        window.dispatchEvent(new CustomEvent('rms:splash-complete'));
      });
    }

    // t=200ms → chime
    if (T.chime !== null) setTimeout(playWelcomeChime, T.chime);

    // t=300ms → logo SLAMS in
    setTimeout(function () {
      if (logoEl) logoEl.classList.add('splash-logo-slam');

      // Impact flash
      if (flashEl) {
        flashEl.classList.add('splash-flash-active');
        setTimeout(function () {
          flashEl.classList.remove('splash-flash-active');
        }, 450);
      }

      // Shockwave burst
      if (shockEl) shockEl.classList.add('splash-shockwave-burst');
    }, T.slam);

    // t=450ms → ember particles ignite
    setTimeout(function () {
      stopEmbers = startEmbers(canvasEl);
    }, T.embers);

    // t=650ms → letters reveal one by one
    setTimeout(function () {
      if (headingEl) revealLetters(headingEl, T.letterStep);
    }, T.letters);

    // t=950ms → light sweep crosses logo
    setTimeout(function () {
      if (sweepEl) sweepEl.classList.add('splash-sweep-active');
    }, T.sweep);

    // t=1150ms → tagline glides in
    setTimeout(function () {
      if (taglineEl) taglineEl.classList.add('splash-tagline-visible');
    }, T.tagline);

    // t=3500ms → iris wipe exit
    setTimeout(dismissSplash, T.exit);

    // Tap/click to skip (enabled after 1.5s)
    var skipReady = false;
    setTimeout(function () { skipReady = true; }, T.skip);
    splashEl.addEventListener('click', function () {
      if (skipReady) dismissSplash();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSplashScreen);
  } else {
    initSplashScreen();
  }

  // Allow manual replay from browser console
  window.replaySplashAnimation = function () { window.location.reload(); };

})();
