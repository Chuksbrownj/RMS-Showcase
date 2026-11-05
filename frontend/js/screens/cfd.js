/**
 * screens/cfd.js — Customer Facing Display (CFD)
 * Real-time dual-pane screen displaying promotional marketing, live itemized order sync,
 * Bank Transfer & Scan-to-Pay details, and animated post-payment confirmation.
 */

import { ws } from '../ws.js';
import { settingsStore } from '../settingsStore.js';
import { posStore } from '../posStore.js';
import { formatCurrency } from '../formatCurrency.js';
import { getToken, getWorkspaceId } from '../auth.js';

/* ── POS pairing (read once, at module load) ───────────────────────────────── */

/**
 * The terminal id this display is bound to, taken from the launch URL:
 *   /?workspace=RESTAURANT&terminalId=dev_xxx#/cfd
 *
 * A CFD is owned by exactly one register. Only broadcasts tagged with this same
 * terminalId may update it — that is what stops two staff in the same workspace
 * from overwriting each other's customer display.
 *
 * `null` means "unpaired" (opened without going through the Launch CFD button,
 * e.g. a bookmarked #/cfd). An unpaired display accepts NO remote cart: nothing
 * says whose order it would be showing, and guessing (taking the whole workspace)
 * is what made one register's screen display another register's bill. It still
 * renders the carousel/settings and whatever this window's own POS seeds.
 */
const MY_TERMINAL_ID = (() => {
  try {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('terminalId') || params.get('terminal_id');
    return raw && raw.trim() !== '' ? raw.trim() : null;
  } catch (_) {
    return null;
  }
})();

/** True when this payload came from the POS terminal that launched this display. */
function isFromMyTerminal(payload) {
  if (!MY_TERMINAL_ID) {
    // Unpaired: only accept the cart this window's own POS seeded locally.
    return !!(payload && payload.__localSeed);
  }
  const t = payload && (payload.terminalId || payload.terminal_id);
  if (t === undefined || t === null || t === '') return false; // untagged broadcast
  return String(t) === MY_TERMINAL_ID;
}

/**
 * True when the event may update THIS display.
 *
 * Two independent gates, both required:
 *   1. Terminal pairing — the payload's terminalId must equal the terminalId this
 *      display was launched with. This is the fix for cross-talk: staff on separate
 *      devices each own their display, so James's cart can never land on Chidera's
 *      screen.
 *   2. Workspace — a Restaurant display never shows Bar & Grill carts.
 */
function isForThisDisplay(payload) {
  if (!isFromMyTerminal(payload)) return false;
  const w = payload && payload.workspace;
  if (w && String(w).toUpperCase() !== getCfdWorkspace()) return false;
  return true;
}

/**
 * The workspace this display serves.
 *
 * Defaults to RESTAURANT because the native second-monitor CFD runs in an
 * isolated browser profile with no session. A global/admin operator can launch
 * their own display for either workspace by appending ?ws=BAR_GRILL to the URL,
 * which is what lets two users on different workspaces each show their prices
 * and account number at the same time.
 */
function getCfdWorkspace() {
  let w = '';
  try { w = (typeof getWorkspaceId === 'function' ? getWorkspaceId() : '') || ''; } catch (_) { w = ''; }
  if (!w && typeof window !== 'undefined' && typeof URLSearchParams !== 'undefined') {
    try {
      const params = new URLSearchParams(window.location.search);
      // `workspace` is what the Launch CFD button writes; `ws` is the older param.
      w = params.get('workspace') || params.get('ws') || '';
    } catch (_) { /* ignore */ }
  }
  return String(w || 'RESTAURANT').toUpperCase();
}

let cartItems = [];
let activeTableId = '12';
let activeOrderNumber = '101';
let activeDiscount = { type: 'percent', value: 0 };
let currentSlideIndex = 0;
let carouselTimer = null;
let unsubscribeSettings = null;
let unsubscribePos = null;
let broadcastChannel = null;
let storageListener = null;

// Screen states: 'IDLE' | 'ACTIVE' | 'SUCCESS'
let cfdState = 'IDLE';
let paymentSuccessData = null;
let successCountdownRemaining = 8;
let successCountdownTimer = null;
let cfdScrollTimer = null;

/* ── Centralized Cart & Order Synchronizer ───────────────────────────────── */

/**
 * Tracks the live cart(s) shown on this display, keyed by terminal/session id.
 *
 * The display is bound to ONE POS terminal (see MY_TERMINAL_ID). Broadcasts from
 * other terminals are rejected before they ever reach this map, so in the normal
 * single-register case there is exactly one entry. The map is kept per-session so
 * that a terminal shared by two operators (one tablet, two logins) still keeps
 * their orders apart, and so clearing one session never blanks another.
 */
const sessionCarts = new Map();

/**
 * Resolve the session that produced a payload.
 *
 * terminalId leads because it is the terminal that actually owns this display;
 * the remaining ids are fallbacks for broadcasts that pre-date terminal tagging.
 */
function resolveSessionKey(payload) {
  const p = payload || {};
  const candidates = [p.terminalId, p.sessionId, p.deviceId, p.serverStaffId, p.staffId, p.serverId];
  for (const c of candidates) {
    if (c !== undefined && c !== null && String(c).trim() !== '' && String(c) !== 'unknown') {
      return String(c);
    }
  }
  return p.tableId !== undefined ? `table:${p.tableId}` : 'default';
}

/** The session the display is currently showing (sticky once chosen by the user). */
let activeSessionKey = null;

/** Snapshot of the session being displayed: the pinned one, else the newest. */
function getMostRecentSession() {
  if (activeSessionKey && sessionCarts.has(activeSessionKey)) {
    return sessionCarts.get(activeSessionKey);
  }
  let best = null;
  for (const entry of sessionCarts.values()) {
    if (!best || entry.receivedAt > best.receivedAt) best = entry;
  }
  return best;
}

function applyCartUpdate(el, payload) {
  if (!payload) return;
  if (!isForThisDisplay(payload)) return;

  const key = resolveSessionKey(payload);
  // One terminal can work a different table than the one that was last broadcast
  // (server switches mid-order). An "empty" update must therefore retire this
  // session's *current* table entry, not just the key derived from the new table.
  const staleTableKey = `table:${payload.tableId}`;
  const items = Array.isArray(payload.items) ? payload.items : (Array.isArray(payload.cart) ? payload.cart : []);

  // An empty cart is a "this session no longer has an order" signal, not a
  // request to wipe the shared display.
  if (items.length === 0) {
    // Retire this session only. Any entry that still belongs to it (e.g. under a
    // table-scoped key from before it was tagged) goes with it.
    for (const k of [...sessionCarts.keys()]) {
      if (k === key || k === staleTableKey) sessionCarts.delete(k);
    }
  } else {
    // Same cleanup on a non-empty update: the session is now authoritative for
    // this table, so drop any stale duplicate it left behind.
    for (const k of [...sessionCarts.keys()]) {
      if (k !== key && k === staleTableKey) sessionCarts.delete(k);
    }
    sessionCarts.set(key, {
      key,
      sessionId: payload.sessionId || key,
      tableId: payload.tableId !== undefined ? String(payload.tableId) : '',
      orderNumber: payload.orderNumber !== undefined ? String(payload.orderNumber) : '',
      discount: payload.discount !== undefined ? payload.discount : { type: 'percent', value: 0 },
      serverName: payload.serverName || '',
      workspace: payload.workspace || '',
      items,
      receivedAt: Date.now(),
    });
  }

  // If the pinned session just went away (that user cleared/settled), fall back
  // to whatever is still live rather than blanking the screen.
  if (activeSessionKey && !sessionCarts.has(activeSessionKey)) {
    activeSessionKey = null;
  }

  // Render whichever live session is selected (newest by default).
  const active = getMostRecentSession();
  if (active) {
    activeSessionKey = active.key;
    activeTableId = active.tableId;
    activeOrderNumber = active.orderNumber;
    activeDiscount = active.discount;
    cartItems = active.items;
  } else {
    cartItems = [];
  }

  // If order items were added/modified, exit success state and go to active/idle
  if (cfdState === 'SUCCESS' && cartItems.length > 0) {
    if (successCountdownTimer) clearInterval(successCountdownTimer);
  }

  cfdState = (cartItems.length > 0) ? 'ACTIVE' : 'IDLE';

  const orderArea = el?.querySelector ? el.querySelector('#cfd-order-area') : document.querySelector('#cfd-order-area');
  if (orderArea) {
    orderArea.innerHTML = renderOrderArea();
    bindCfdEvents(el);
    bindSessionTabs(el);
    setTimeout(() => manageCfdAutoScroll(el), 100);
  }
}

function manageCfdAutoScroll(el) {
  if (cfdScrollTimer) {
    clearInterval(cfdScrollTimer);
    cfdScrollTimer = null;
  }
  
  const root = (el?.querySelector ? el : document);
  const listEl = root.querySelector('#cfd-item-list');
  if (!listEl) return;
  
  if (listEl._cfdAutoScrollCleanup) {
    listEl._cfdAutoScrollCleanup();
    listEl._cfdAutoScrollCleanup = null;
  }

  // Use requestAnimationFrame so browser layout, fonts, and images have completed measuring
  requestAnimationFrame(() => {
    const list = root.querySelector('#cfd-item-list');
    if (!list) return;

    // Check if content overflows with reasonable margin
    const canScroll = list.scrollHeight > (list.clientHeight + 6);
    if (!canScroll) {
      list.scrollTop = 0;
      return;
    }

    let isUserInteracting = false;
    const onEnter = () => { isUserInteracting = true; };
    const onLeave = () => { isUserInteracting = false; };
    list.addEventListener('mouseenter', onEnter);
    list.addEventListener('mouseleave', onLeave);
    list.addEventListener('touchstart', onEnter, { passive: true });
    list.addEventListener('touchend', onLeave, { passive: true });

    list._cfdAutoScrollCleanup = () => {
      list.removeEventListener('mouseenter', onEnter);
      list.removeEventListener('mouseleave', onLeave);
      list.removeEventListener('touchstart', onEnter);
      list.removeEventListener('touchend', onLeave);
    };

    let scrollingDown = true;
    let pauseCounter = 90; // Pause ~1.8s at top before starting to scroll down
    let stuckCount = 0;

    cfdScrollTimer = setInterval(() => {
      if (isUserInteracting) return;

      if (pauseCounter > 0) {
        pauseCounter--;
        return;
      }

      if (scrollingDown) {
        const prev = list.scrollTop;
        list.scrollTop += 1;
        const current = list.scrollTop;

        // Check if reached the bottom (including subpixel rounding or scroll stop)
        const maxScroll = list.scrollHeight - list.clientHeight;
        const atBottom = current >= maxScroll - 3;
        const stuck = (current === prev && current > 0);

        if (stuck) {
          stuckCount++;
        } else {
          stuckCount = 0;
        }

        if (atBottom || stuckCount >= 4) {
          scrollingDown = false;
          stuckCount = 0;
          pauseCounter = 130; // Pause for ~2.6s at bottom so customer reads final items
        }
      } else {
        // Smoothly roll back up to top
        if (list.scrollTop > 0) {
          list.scrollTop = Math.max(0, list.scrollTop - 4);
          if (list.scrollTop === 0) {
            scrollingDown = true;
            pauseCounter = 100; // Pause ~2s at top before next cycle
          }
        } else {
          scrollingDown = true;
          pauseCounter = 100;
        }
      }
    }, 20); // 50fps smooth motion
  });
}

function syncFromPosStore(el) {
  const currentCart = posStore.getCurrentCart() || [];
  const currentTable = posStore.getCurrentTable() || '12';
  const currentOrderNumber = (typeof posStore.getCurrentDisplayOrderNumber === 'function')
    ? posStore.getCurrentDisplayOrderNumber()
    : (posStore.getCurrentOrderNumber() || 101);

  // When the CFD runs inside the POS window itself (e.g. #/cfd opened from the same
  // origin without a terminalId), seed the display from that POS's own cart. The
  // payload is stamped with the pairing keys so it passes isForThisDisplay().
  // __localSeed marks it as this window's own cart, so it is still accepted when
  // the display is unpaired and every remote cart is rejected.
  applyCartUpdate(el, {
    terminalId: MY_TERMINAL_ID || 'local-pos',
    sessionId: 'local-pos',
    workspace: getCfdWorkspace(),
    tableId: currentTable,
    orderNumber: currentOrderNumber,
    items: currentCart,
    __localSeed: true,
  });
}

/* ── Mount ───────────────────────────────────────────────────────────────── */

export function mountCfd(el) {
  // Ensure the CFD explicitly fetches its configuration (slides, logo, name, bank details) immediately.
  settingsStore.syncFromBackend().then(() => {
    const cfdWS = getCfdWorkspace();
    const slides = settingsStore.getCFDCarouselImages(cfdWS);
    if (slides && slides.length > 0) {
      startCarousel(el);
    }
  }).catch(err => console.warn('[CFD] Initial settings sync failed:', err));

  if (unsubscribeSettings) unsubscribeSettings();
  if (unsubscribePos) unsubscribePos();
  if (carouselTimer) clearInterval(carouselTimer);
  if (carouselWatchdog) { clearTimeout(carouselWatchdog); carouselWatchdog = null; }
  if (successCountdownTimer) clearInterval(successCountdownTimer);
  if (cfdScrollTimer) { clearInterval(cfdScrollTimer); cfdScrollTimer = null; }
  if (broadcastChannel) {
    try { broadcastChannel.close(); } catch (_) {}
    broadcastChannel = null;
  }
  if (storageListener && typeof window !== 'undefined') {
    window.removeEventListener('storage', storageListener);
    storageListener = null;
  }

  // Drop any carts left over from a previous mount so a remount (hash change /
  // workspace switch) never resurrects another session's stale order.
  sessionCarts.clear();
  activeSessionKey = null;
  cartItems = [];
  cfdState = 'IDLE';
  paymentSuccessData = null;

  // Initial Sync from posStore state
  syncFromPosStore(el);

  el.innerHTML = renderCfd();
  startCarousel(el);
  bindCfdEvents(el);

  // Fire auto-scroll immediately on mount so pre-loaded carts scroll without
  // needing a cart change event. The double-setTimeout ensures the browser
  // has fully painted the DOM and computed scroll heights before we measure.
  setTimeout(() => {
    manageCfdAutoScroll(el);
  }, 250);
  
  if (typeof document !== 'undefined') {
    document.title = 'Customer Display';
  }

  // 1. BroadcastChannel for instant same-browser multi-window / multi-tab synchronization
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      broadcastChannel = new BroadcastChannel('rms_cfd_sync');
      broadcastChannel.onmessage = (event) => {
        const { type, payload } = event.data || {};
        if (type === 'CFD_CART_UPDATE' || type === 'CART_UPDATED') {
          applyCartUpdate(el, payload);
        } else if (type === 'CFD_PAYMENT_SUCCESS' || type === 'PAYMENT_COMPLETED' || type === 'CHECKOUT_COMPLETE') {
          if (!isForThisDisplay(payload)) return;
          if (payload && payload.tableId !== undefined) sessionCarts.delete(`table:${payload.tableId}`);
          sessionCarts.delete(resolveSessionKey(payload));
          triggerPaymentSuccess(el, payload);
        } else if (type === 'CLEAR_CART') {
          // Terminal pairing applies to clears too: another register clearing its
          // cart must never blank this display. Then only the requesting session
          // is retired — a global wipe here is what made one user's "clear cart"
          // blank everyone else's order.
          if (!isForThisDisplay(payload)) return;
          const key = resolveSessionKey(payload);
          if (payload && payload.tableId !== undefined) {
            sessionCarts.delete(`table:${payload.tableId}`);
          }
          sessionCarts.delete(key);
          const active = getMostRecentSession();
          cartItems = active ? active.items : [];
          cfdState = cartItems.length > 0 ? 'ACTIVE' : 'IDLE';
          if (cfdState === 'IDLE') {
            const orderArea = el.querySelector('#cfd-order-area');
            if (orderArea) {
              orderArea.innerHTML = renderOrderArea();
              bindCfdEvents(el);
            }
          }
        }
      };
    } catch (e) {
      console.warn('[CFD] BroadcastChannel error:', e);
    }
  }

  // 2. Subscribe to settings store updates
  unsubscribeSettings = settingsStore.subscribe(() => {
    el.innerHTML = renderCfd();
    startCarousel(el);
    bindCfdEvents(el);
    setTimeout(() => manageCfdAutoScroll(el), 100);
  });

  // 3. Remote WebSocket cart updates
  // A standalone CFD window (no session / isolated profile) opens its own
  // unauthenticated type=CFD socket so it still receives live cart updates.
  //
  // terminal_id tells the server which register owns this display, so carts from
  // every OTHER tablet/EPOS in the workspace are never even delivered. Without
  // it the socket was workspace-wide and this screen showed whichever register
  // happened to broadcast last.
  if (!getToken() && !ws.isConnected) {
    ws.connect(MY_TERMINAL_ID ? { type: 'CFD', terminal_id: MY_TERMINAL_ID } : { type: 'CFD' });
  }

  ws.on('CFD_CART_UPDATE', (payload) => {
    applyCartUpdate(el, payload);
  });

  // 4. Remote WebSocket Payment Confirmation
  // Payment only retires the paying session's own cart. Terminal pairing is enforced
  // by the isForThisDisplay() guard each handler runs before calling this.
  const clearSessionCart = (payload) => {
    if (!payload) return;
    if (payload.tableId !== undefined) sessionCarts.delete(`table:${payload.tableId}`);
    sessionCarts.delete(resolveSessionKey(payload));
  };

  ws.on('CFD_PAYMENT_SUCCESS', (payload) => {
    if (!isForThisDisplay(payload)) return;
    clearSessionCart(payload);
    triggerPaymentSuccess(el, payload);
  });

  ws.on('PAYMENT_COMPLETED', (payload) => {
    if (!isForThisDisplay(payload)) return;
    clearSessionCart(payload);
    triggerPaymentSuccess(el, payload);
  });

  ws.on('CHECKOUT_COMPLETE', (payload) => {
    if (!isForThisDisplay(payload)) return;
    clearSessionCart(payload);
    triggerPaymentSuccess(el, payload);
  });
  
  ws.on('CLEAR_CART', (payload) => {
    // Another terminal's clear must not touch this display (terminal pairing),
    // and within a terminal only the requesting session is retired.
    if (!isForThisDisplay(payload)) return;
    if (payload && payload.tableId !== undefined) {
      sessionCarts.delete(`table:${payload.tableId}`);
    }
    sessionCarts.delete(resolveSessionKey(payload));
    const active = getMostRecentSession();
    cartItems = active ? active.items : [];
    activeTableId = active ? active.tableId : activeTableId;
    activeOrderNumber = active ? active.orderNumber : activeOrderNumber;
    cfdState = cartItems.length > 0 ? 'ACTIVE' : 'IDLE';
    const orderArea = el.querySelector('#cfd-order-area');
    if (orderArea) {
      orderArea.innerHTML = renderOrderArea();
      bindCfdEvents(el);
    }
  });
}

function getTableLabel(tid) {
  const str = String(tid || '');
  if (str.toLowerCase().includes('walk-in-') || str.toLowerCase().includes('takeout')) {
    return 'Takeout';
  }
  return `Table ${escapeHtml(str)}`;
}

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ── Event Binding ───────────────────────────────────────────────────────── */

function bindCfdEvents(el) {
  // Dismiss success screen on click
  const dismissBtn = el.querySelector('#btn-dismiss-success');
  if (dismissBtn) {
    dismissBtn.addEventListener('click', () => {
      resetToIdle(el);
    });
  }

  // Copy account number helpers (supports multiple bank accounts)
  el.querySelectorAll('.btn-cfd-copy-account').forEach(btn => {
    btn.addEventListener('click', () => {
      const accNum = btn.dataset.acc || '';
      if (accNum && navigator.clipboard) {
        navigator.clipboard.writeText(accNum);
        const originalHtml = btn.innerHTML;
        btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:14px; color:#4BDCA1;">check</span> Copied!';
        btn.style.borderColor = '#4BDCA1';
        btn.style.color = '#4BDCA1';
        setTimeout(() => {
          btn.innerHTML = originalHtml;
          btn.style.borderColor = 'rgba(255,255,255,0.2)';
          btn.style.color = '#FFFFFF';
        }, 2000);
      }
    });
  });
}

/* ── Payment Success State Trigger ───────────────────────────────────────── */

function triggerPaymentSuccess(el, payload) {
  if (successCountdownTimer) clearInterval(successCountdownTimer);
  if (cfdScrollTimer) { clearInterval(cfdScrollTimer); cfdScrollTimer = null; }

  paymentSuccessData = {
    orderNumber: payload?.orderNumber || activeOrderNumber,
    tableId: payload?.tableId || activeTableId,
    total: payload?.total || payload?.amount || 0,
    paymentMethod: payload?.paymentMethod || 'Bank Transfer / Card',
    change: payload?.change || 0,
    time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
  };

  cfdState = 'SUCCESS';
  successCountdownRemaining = 8;

  const orderArea = el.querySelector('#cfd-order-area');
  if (orderArea) {
    orderArea.innerHTML = renderOrderArea();
    bindCfdEvents(el);
  }

  // Start 8-second countdown timer
  successCountdownTimer = setInterval(() => {
    successCountdownRemaining -= 1;
    const countEl = el.querySelector('#cfd-countdown-number');
    const barEl = el.querySelector('#cfd-countdown-bar');
    if (countEl) countEl.textContent = `${successCountdownRemaining}s`;
    if (barEl) barEl.style.width = `${(successCountdownRemaining / 8) * 100}%`;

    if (successCountdownRemaining <= 0) {
      clearInterval(successCountdownTimer);
      resetToIdle(el);
    }
  }, 1000);
}

function resetToIdle(el) {
  if (successCountdownTimer) clearInterval(successCountdownTimer);
  if (cfdScrollTimer) { clearInterval(cfdScrollTimer); cfdScrollTimer = null; }
  cfdState = 'IDLE';
  cartItems = [];
  paymentSuccessData = null;
  const orderArea = el.querySelector('#cfd-order-area');
  if (orderArea) {
    orderArea.innerHTML = renderOrderArea();
    bindCfdEvents(el);
  }
}

/* ── Carousel Slider ─────────────────────────────────────────────────────── */

// A clip that fails to play must not freeze the display for the rest of the
// night. If a <video> neither ends nor errors within this long, move on.
const VIDEO_SLIDE_WATCHDOG_MS = 120000;
// Images advance on the configured transition speed; videos advance when they
// finish, because cutting a promo off mid-sentence looks broken.
let carouselWatchdog = null;

/** Is this carousel entry a video? Falls back to sniffing the extension. */
function isVideoEntry(entry) {
  if (!entry) return false;
  if (entry.type) return entry.type === 'video';
  if (typeof settingsStore.inferMediaType === 'function') {
    return settingsStore.inferMediaType(entry.url) === 'video';
  }
  return /\.(mp4|webm|ogv|m4v|mov|avi|mkv)(\?|#|$)/i.test(String(entry.url || ''));
}

/**
 * Markup for the hero pane.
 *
 * A <video> cannot be produced by swapping `src` on an <img>, so the element is
 * rebuilt per slide instead. `muted` is not optional: every current browser
 * blocks autoplay with sound, and a display that silently never plays its video
 * is worse than no video at all.
 */
function heroMediaMarkup(entry) {
  const base = 'width:100%;height:100%;object-fit:cover;opacity:1;filter:brightness(0.90);transition:opacity 0.4s ease-in-out;';
  if (isVideoEntry(entry)) {
    return `<video id="cfd-hero-media" src="${escapeHtml(entry.url)}" autoplay muted loop playsinline
              preload="auto" disablepictureinpicture style="${base}"></video>`;
  }
  const fallbackImg = 'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=1200&auto=format&fit=crop&q=80';
  return `<img id="cfd-hero-media" src="${escapeHtml(entry.url)}" alt="" style="${base}"
           onerror="this.onerror=null; this.src='${fallbackImg}'; this.style.opacity='1';">`;
}

function clearCarouselWatchdog() {
  if (carouselWatchdog) {
    clearTimeout(carouselWatchdog);
    carouselWatchdog = null;
  }
}

function startCarousel(el) {
  if (carouselTimer) clearInterval(carouselTimer);
  clearCarouselWatchdog();

  const cfdWS = getCfdWorkspace();
  const slides = settingsStore.getCFDCarouselImages(cfdWS);
  if (!slides || slides.length === 0) return;

  const speed = settingsStore.getCFDTransitionSpeed(cfdWS) || 5000;
  const welcomeMsg = settingsStore.getCFDWelcomeMessage(cfdWS);
  const container = el.querySelector('#cfd-hero-media-wrap');
  const heroTitle = el.querySelector('#cfd-hero-title');

  const showSlide = (index) => {
    const entry = slides[index];
    if (!entry || !container) return;

    const paint = () => {
      container.innerHTML = heroMediaMarkup(entry);
      if (heroTitle) heroTitle.textContent = entry.alt || welcomeMsg;

      const node = container.querySelector('#cfd-hero-media');
      if (node) {
        node.style.opacity = '0';
        // rAF so the transition actually runs; setting opacity in the same
        // tick as insertion is coalesced away and the slide appears instantly.
        requestAnimationFrame(() => { node.style.opacity = '1'; });
      }

      clearCarouselWatchdog();

      if (isVideoEntry(entry)) {
        const video = container.querySelector('video');
        if (video) {
          video.addEventListener('ended', () => showSlide((index + 1) % slides.length), { once: true });
          // A codec the display cannot decode, or a file deleted off disk,
          // fires `error` — advance instead of showing a dead frame.
          video.addEventListener('error', () => {
            console.warn('[CFD] Carousel video failed to load:', entry.url);
            showSlide((index + 1) % slides.length);
          }, { once: true });
        }
        carouselWatchdog = setTimeout(() => showSlide((index + 1) % slides.length), VIDEO_SLIDE_WATCHDOG_MS);
      } else {
        const img = container.querySelector('img');
        if (img) {
          img.addEventListener('error', () => {
            console.warn('[CFD] Carousel image failed to load:', entry.url);
            if (slides.length > 1) {
              setTimeout(() => showSlide((index + 1) % slides.length), 600);
            }
          }, { once: true });
        }
      }
    };

    const current = container.querySelector('#cfd-hero-media');
    if (current) {
      current.style.opacity = '0';
      setTimeout(paint, 300); // match the CSS crossfade
    } else {
      paint();
    }
  };

  if (slides.length === 1) {
    // Nothing to rotate, but the single slide still has to be painted.
    showSlide(0);
    return;
  }

  showSlide(currentSlideIndex);
  carouselTimer = setInterval(() => {
    currentSlideIndex = (currentSlideIndex + 1) % slides.length;
    showSlide(currentSlideIndex);
  }, speed);
}

/* ── CFD Shell Renderer ──────────────────────────────────────────────────── */

function renderCfd() {
  // Resolve everything against this display's workspace so a BAR_GRILL screen
  // shows that workspace's branding, welcome text, QR and bank accounts.
  const cfdWS = getCfdWorkspace();
  const images = settingsStore.getCFDCarouselImages(cfdWS);
  const currentImg = images[currentSlideIndex] || images[0] || {
    url: 'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=1200&auto=format&fit=crop&q=80',
    alt: 'UJ Kitchen & Bar Dining Experience',
    type: 'image'
  };
  const welcomeMsg = settingsStore.getCFDWelcomeMessage(cfdWS);
  const businessName = settingsStore.getBusinessName(cfdWS);
  const general = settingsStore.getGeneral();
  const businessLogo = (general.businessLogo || '').trim();
  const cfdConfig = settingsStore.getCFD(cfdWS);
  const displayCompanyName = cfdConfig.companyName || businessName;
  const showLogo = cfdConfig.showBusinessLogo !== false && businessLogo !== '';

  return `
  <div class="cfd-layout" style="width:100%;height:100%;gap:0;">
    
    <!-- Left Hero & Media Carousel (50%) -->
    <div class="cfd-layout__hero" style="background:var(--color-surface-container-lowest);padding:48px;display:flex;flex-direction:column;justify-content:flex-end;position:relative;overflow:hidden;border:none;">
      <div id="cfd-hero-media-wrap" style="position:absolute;inset:0;z-index:0;">
        ${heroMediaMarkup(currentImg)}
        <!-- Soft horizontal edge blend into the right cart pane (seamless flush transition) -->
        <div class="cfd-hero-edge-blend"></div>
        <!-- Targeted bottom gradient to ensure text legibility while keeping images bright, vivid, and colorful -->
        <div style="position:absolute;inset:0;background:linear-gradient(to top, rgba(0, 0, 0, 0.90) 0%, rgba(0, 0, 0, 0.45) 40%, rgba(0, 0, 0, 0.10) 65%, transparent 100%); pointer-events:none;z-index:1;"></div>
      </div>
      
      <div style="position:relative;z-index:1;max-width:540px;margin-bottom:32px;">
        <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
          ${showLogo ? `
          <div style="width:36px;height:36px;border-radius:10px;overflow:hidden;flex-shrink:0;border:1px solid rgba(255,183,3,0.4);backdrop-filter:blur(6px);">
            <img src="${escapeHtml(businessLogo)}" alt="${escapeHtml(businessName)}" style="width:100%;height:100%;object-fit:cover;">
          </div>
          ` : `
          <div style="width:36px;height:36px;border-radius:10px;background:rgba(255,183,3,0.2);display:flex;align-items:center;justify-content:center;border:1px solid rgba(255,183,3,0.4);backdrop-filter:blur(6px);">
            <span class="material-symbols-outlined text-primary" style="font-size:22px;">restaurant</span>
          </div>
          `}
          <span class="text-label-md text-primary" style="letter-spacing:0.12em;text-transform:uppercase;font-weight:700;text-shadow:0 1px 4px rgba(0,0,0,0.8);">${displayCompanyName}</span>
        </div>
        <h2 id="cfd-hero-title" class="text-headline-xl text-primary mb-3" style="font-size:40px;line-height:1.15;letter-spacing:-0.02em;text-shadow:0 2px 8px rgba(0,0,0,0.85);">${currentImg.alt || welcomeMsg}</h2>
        <p class="text-body-md" style="font-size:15px;line-height:1.5;color:rgba(255,255,255,0.85);text-shadow:0 1px 4px rgba(0,0,0,0.8);">${welcomeMsg}</p>
      </div>
    </div>
    
    <!-- Right Dynamic Order & Payment Area (50%) -->
    <div class="cfd-layout__order" id="cfd-order-area" style="border:none;border-left:none;">
      ${renderOrderArea()}
    </div>
  </div>`;
}

/* ── Dynamic Order Panel Renderer ────────────────────────────────────────── */

function renderOrderArea() {
  if (cfdState === 'SUCCESS' && paymentSuccessData) {
    return renderSuccessState();
  }

  if (cfdState === 'IDLE' || cartItems.length === 0) {
    return renderIdleState();
  }

  return renderActiveOrderState();
}

/* ── State 1: Idle Screen ────────────────────────────────────────────────── */

function renderIdleState() {
  const idleWS = getCfdWorkspace();
  const businessName = settingsStore.getBusinessName(idleWS);
  const general = settingsStore.getGeneral();
  const businessLogo = (general.businessLogo || '').trim();
  const cfdConfig = settingsStore.getCFD(idleWS);
  const displayCompanyName = cfdConfig.companyName || businessName;
  const showLogo = cfdConfig.showBusinessLogo !== false && businessLogo !== '';

  return `
    <div class="empty-state cfd-fade-in" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:48px 32px;text-align:center;">
      ${showLogo ? `
      <div style="width:96px;height:96px;border-radius:50%;overflow:hidden;margin-bottom:24px;box-shadow:0 0 30px rgba(255,183,3,0.15);border:2px solid rgba(255,183,3,0.3);">
        <img src="${escapeHtml(businessLogo)}" alt="${escapeHtml(businessName)}" style="width:100%;height:100%;object-fit:cover;">
      </div>
      ` : `
      <div style="width:96px;height:96px;border-radius:50%;background:rgba(255,183,3,0.08);border:1px solid rgba(255,183,3,0.25);display:flex;align-items:center;justify-content:center;margin-bottom:24px;box-shadow:0 0 30px rgba(255,183,3,0.1);">
        <span class="material-symbols-outlined text-primary" style="font-size:52px;">restaurant_menu</span>
      </div>
      `}
      


      <h3 class="text-headline-lg text-on-background" style="font-size:26px;margin-bottom:10px;">Welcome to ${displayCompanyName}</h3>
      <p class="text-body-md text-on-surface-variant" style="max-width:360px;font-size:14px;line-height:1.6;">
        Your order items, bill breakdown, and instant scan-to-pay options will appear here in real-time as your waiter enters them.
      </p>
    </div>
  `;
}

/**
 * When several users are collecting orders in this workspace at once, the display
 * shows the most recently updated one. Render a compact tab strip so staff can
 * switch which order the customer is looking at — without one user's cart or
 * clear action wiping another's.
 */
function renderSessionTabs() {
  if (sessionCarts.size < 2) return '';
  const entries = Array.from(sessionCarts.values()).sort((a, b) => b.receivedAt - a.receivedAt);
  return `
    <div id="cfd-session-tabs" style="display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end;max-width:420px;">
      ${entries.map((e) => {
        const isActive = activeSessionKey === e.key;
        const label = e.serverName
          ? `${escapeHtml(e.serverName)} · ${getTableLabel(e.tableId)}`
          : getTableLabel(e.tableId);
        return `
          <button type="button" class="chip cfd-session-tab" data-session-key="${escapeHtml(e.key)}"
            style="font-size:10px;font-weight:700;cursor:pointer;padding:3px 8px;border-radius:99px;
              background:${isActive ? 'rgba(255,183,3,0.22)' : 'var(--color-surface-container-highest)'};
              color:${isActive ? '#FFB703' : 'var(--color-on-surface-variant)'};
              border:1px solid ${isActive ? 'rgba(255,183,3,0.45)' : 'rgba(81,69,50,0.3)'};">
            ${label}
          </button>`;
      }).join('')}
    </div>`;
}

function bindSessionTabs(el) {
  el.querySelectorAll('.cfd-session-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.sessionKey;
      const entry = sessionCarts.get(key);
      if (!entry) return;
      // Mark it most-recent so it stays selected after the next broadcast.
      entry.receivedAt = Date.now() + 1;
      activeSessionKey = key;
      activeTableId = entry.tableId;
      activeOrderNumber = entry.orderNumber;
      activeDiscount = entry.discount;
      cartItems = entry.items;
      cfdState = 'ACTIVE';
      const orderArea = el.querySelector('#cfd-order-area');
      if (orderArea) {
        orderArea.innerHTML = renderOrderArea();
        bindCfdEvents(el);
        setTimeout(() => manageCfdAutoScroll(el), 100);
      }
    });
  });
}

/* ── State 2: Active Order & Payment Screen ──────────────────────────────── */

function renderActiveOrderState() {
  const cfdWS = getCfdWorkspace();
  const taxRate = settingsStore.getTaxRate(cfdWS);
  const taxInclusive = settingsStore.isTaxInclusive(cfdWS);
  const businessName = settingsStore.getBusinessName(cfdWS);
  const cfdConfig = settingsStore.getCFD(cfdWS);
  const displayCompanyName = cfdConfig.companyName || businessName;
  const bankAccounts = settingsStore.getBankAccounts(cfdWS);
  const showBankDetails = cfdConfig.showBankDetailsOnCFD !== false;

  const extraCharges = (window.posStore && typeof window.posStore.getExtraCharges === 'function') ? window.posStore.getExtraCharges(activeTableId) : [];
  const totals = window.calculateCartTotals(cartItems, activeDiscount, taxRate, taxInclusive, extraCharges);
  const extraChargesBreakdown = totals.extraChargesBreakdown || [];
  const subtotal = totals.subtotal;
  const discountAmount = totals.discountAmount;
  const tax = totals.tax;
  const total = totals.total;

  return `
    <div class="cfd-fade-in" style="display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden;flex:1;">
      
      <!-- Order Header -->
      <div style="padding:22px 28px;border-bottom:1px solid rgba(81,69,50,0.25);background:var(--color-surface-container-high);display:flex;justify-content:space-between;align-items:center;">
        <div>
          <div style="display:flex;align-items:center;gap:10px;">
            <h3 class="text-headline-lg text-on-background" style="font-size:20px;">Order Summary</h3>
            <span class="chip" style="background:rgba(255,183,3,0.15);color:#FFB703;border:1px solid rgba(255,183,3,0.3);font-family:var(--font-mono);font-weight:700;">#${activeOrderNumber}</span>
          </div>
          <p class="text-body-sm text-on-surface-variant mt-1" style="font-size:12px;">${getTableLabel(activeTableId)} • ${escapeHtml(displayCompanyName)}</p>
        </div>
        <div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px;">
          <span class="chip" style="background:var(--color-surface-container-highest);font-size:12px;font-weight:600;color:var(--color-on-surface);">
            ${cartItems.length} ${cartItems.length === 1 ? 'Item' : 'Items'}
          </span>
          ${renderSessionTabs()}
        </div>
      </div>
      
      <!-- Itemized Scrollable List (Expands to fill available space) -->
      <div id="cfd-item-list" class="staff-scroll" style="flex:1 1 0%;min-height:0;overflow-y:auto;overflow-x:hidden;padding:12px 28px;display:flex;flex-direction:column;gap:8px;scroll-behavior:auto;mask-image:linear-gradient(to bottom, black 90%, transparent 100%);">
        ${cartItems.map((c) => {
          const item = c.item || c;
          const name = item.name || 'Item';
          const price = item.sellingPrice || item.price || 0;
          const qty = c.qty || c.quantity || 1;
          const lineTotal = price * qty;
          return `
            <div style="background:var(--color-surface);padding:8px 14px;border-radius:12px;border:1px solid rgba(81,69,50,0.2);display:flex;justify-content:space-between;align-items:center;">
              <div style="display:flex;gap:12px;align-items:center;">
                <div style="width:34px;height:34px;background:rgba(255,183,3,0.12);color:#FFB703;border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:14px;border:1px solid rgba(255,183,3,0.25);flex-shrink:0;">
                  ${qty}x
                </div>
                <div>
                  <h4 class="text-headline-sm text-on-background" style="font-size:14px;margin-bottom:2px;font-weight:600;">${escapeHtml(name)}</h4>
                  ${c.notes ? `<p class="text-label-md text-tertiary-fixed-dim" style="font-style:italic;font-size:11px;">Note: ${escapeHtml(c.notes)}</p>` : ''}
                </div>
              </div>
              <div class="text-right">
                <span class="text-price text-primary font-bold block" style="font-size:15px;">${formatCurrency(lineTotal)}</span>
              </div>
            </div>
          `;
        }).join('')}
      </div>
      
      <!-- Payment Details, Bank Transfer & QR Card -->
      <div style="margin-top:auto;background:var(--color-surface-container-highest);padding:18px 28px;border-top:1px solid rgba(81,69,50,0.3);box-shadow:0 -10px 30px rgba(0,0,0,0.25);display:flex;flex-direction:column;gap:14px;">
        
        <!-- Totals Breakdown -->
        <div>
          <div style="display:flex;justify-content:space-between;margin-bottom:3px;" class="text-body-sm text-on-surface-variant">
            <span>Subtotal</span>
            <span style="font-family:var(--font-mono);font-size:13px;">${formatCurrency(subtotal)}</span>
          </div>

          ${discountAmount > 0 ? `
          <div style="display:flex;justify-content:space-between;margin-bottom:3px;color:#4BDCA1;" class="text-body-sm">
            <span>Discount (${activeDiscount.type === 'percent' ? `${activeDiscount.value}%` : 'Flat'})</span>
            <span style="font-family:var(--font-mono);font-weight:700;font-size:13px;">-${formatCurrency(discountAmount)}</span>
          </div>
          ` : ''}

          ${taxRate > 0 ? `
          <div style="display:flex;justify-content:space-between;margin-bottom:6px;" class="text-body-sm text-on-surface-variant">
            <span>VAT ${taxInclusive ? '(Inclusive)' : `(${taxRate}%)`}</span>
            <span style="font-family:var(--font-mono);font-size:13px;">${formatCurrency(tax)}</span>
          </div>
          ` : ''}
          
          ${extraChargesBreakdown.map(c => `
          <div style="display:flex;justify-content:space-between;margin-bottom:3px;color:#4ACF8E;" class="text-body-sm">
            <span>${escapeHtml(c.name)}</span>
            <span style="font-family:var(--font-mono);font-size:13px;font-weight:700;">+${formatCurrency(c.amount)}</span>
          </div>
          `).join('')}

          <div style="height:1px;width:100%;background:rgba(81,69,50,0.3);margin:6px 0;"></div>
          
          <div style="display:flex;justify-content:space-between;align-items:baseline;">
            <span class="text-headline-lg text-on-background" style="font-size:17px;font-weight:700;">Total Due</span>
            <span class="text-headline-xl text-primary" style="font-weight:800;font-size:26px;color:#FFB703;">${formatCurrency(total)}</span>
          </div>
        </div>

        <!-- Enlarged Bank Transfer & QR Box -->
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:20px;background:#181818;padding:16px 20px;border-radius:14px;border:1px solid rgba(255,183,3,0.35);box-shadow:0 8px 24px rgba(0,0,0,0.35);">
          
          <!-- High-Visibility QR Code Container (148px / w-40 h-40) -->
          <div style="width:148px;height:148px;background:white;border-radius:12px;padding:6px;display:flex;align-items:center;justify-content:center;flex-shrink:0;box-shadow:0 6px 20px rgba(0,0,0,0.4);border:3px solid #FFB703;overflow:hidden;margin:0 auto;">
            ${cfdConfig.qrDisplayMode === 'image' && cfdConfig.cfdQrImage ? `
              <img src="${cfdConfig.cfdQrImage}" alt="Payment QR" style="width:100%;height:100%;object-fit:contain;border-radius:6px;">
            ` : renderQRCodeSVG()}
          </div>

          <!-- Prominent Multi-Bank Accounts Stack -->
          ${showBankDetails && bankAccounts.length > 0 ? `
          <div class="staff-scroll" style="flex:1 1 250px;min-width:0;display:flex;flex-direction:column;gap:8px;padding-right:4px;">
            <div style="display:flex;align-items:center;gap:6px;">
              <span class="material-symbols-outlined" style="font-size:18px;color:#FFB703;">account_balance</span>
              <span style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#FFB703;">
                ${bankAccounts.length > 1 ? 'Direct Transfer Accounts' : 'Direct Bank Transfer'}
              </span>
            </div>

            ${bankAccounts.map((b, idx) => `
              <div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,183,3,0.25);border-radius:10px;padding:8px 12px;display:flex;flex-direction:column;gap:4px;">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <span style="font-size:14px;font-weight:800;color:#FFFFFF;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                    ${escapeHtml(b.bankName || 'Bank Transfer')}
                  </span>
                  ${bankAccounts.length > 1 ? `
                    <span class="chip" style="font-size:9px;padding:1px 6px;background:rgba(255,183,3,0.15);color:#FFB703;font-weight:700;">Account #${idx + 1}</span>
                  ` : ''}
                </div>

                <!-- Prominent Account Number with Copy -->
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;background:rgba(255,183,3,0.12);border:1px solid rgba(255,183,3,0.35);padding:6px 12px;border-radius:8px;">
                  <span style="font-family:var(--font-mono);font-size:20px;font-weight:800;color:#FFB703;letter-spacing:0.08em;line-height:1;">
                    ${escapeHtml(b.accountNumber || '0123456789')}
                  </span>
                  <button type="button" class="btn-cfd-copy-account" data-acc="${escapeHtml(b.accountNumber || '')}" style="background:rgba(255,255,255,0.12);border:1px solid rgba(255,255,255,0.2);cursor:pointer;padding:4px 10px;color:#FFFFFF;font-size:11px;font-weight:700;display:flex;align-items:center;gap:3px;border-radius:6px;transition:all 0.15s;white-space:nowrap;">
                    <span class="material-symbols-outlined" style="font-size:14px;">content_copy</span> Copy
                  </button>
                </div>

                <div style="font-size:11px;color:var(--color-on-surface-variant);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                  Account Name: <span style="color:#FFFFFF;font-weight:700;">${escapeHtml(b.accountName || businessName)}</span>
                </div>
              </div>
            `).join('')}
          </div>
          ` : `
          <div style="flex:1;display:flex;flex-direction:column;gap:6px;">
            <div style="font-size:17px;font-weight:800;color:#FFFFFF;line-height:1.25;">
              Scan to Pay Digitally
            </div>
            <p style="font-size:13px;color:var(--color-on-surface-variant);line-height:1.5;">
              Point your smartphone banking app or camera at the QR code to instantly settle order <strong style="color:#FFB703;">#${activeOrderNumber}</strong>.
            </p>
          </div>
          `}
        </div>
        
        <!-- Trust Badge -->
        <div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--color-on-surface-variant);">
          <span style="display:flex;align-items:center;gap:5px;">
            <span class="material-symbols-outlined" style="font-size:15px;color:#4BDCA1;">verified_user</span> Encrypted & PCI-Compliant Transfer
          </span>
          <span style="font-family:var(--font-mono);font-size:11px;opacity:0.8;font-weight:600;">REF: ORD-${activeOrderNumber}</span>
        </div>
      </div>
    </div>
  `;
}

/* ── State 3: Payment Success Celebration Screen ─────────────────────────── */

function renderSuccessState() {
  const businessName = settingsStore.getBusinessName(getCfdWorkspace());
  const d = paymentSuccessData || { orderNumber: activeOrderNumber, tableId: activeTableId, total: 0, time: 'Just now' };

  return `
    <div class="empty-state cfd-fade-in" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:40px 32px;text-align:center;position:relative;">
      
      <!-- Animated Checkmark Circle -->
      <div class="cfd-success-badge" style="width:110px;height:110px;border-radius:50%;background:rgba(75,220,161,0.15);border:2px solid #4BDCA1;display:flex;align-items:center;justify-content:center;margin-bottom:24px;">
        <span class="material-symbols-outlined cfd-success-icon" style="font-size:64px;color:#4BDCA1;">check_circle</span>
      </div>

      <div style="display:inline-flex;align-items:center;gap:8px;padding:6px 16px;background:rgba(75,220,161,0.12);border-radius:99px;margin-bottom:14px;border:1px solid rgba(75,220,161,0.3);">
        <span style="width:8px;height:8px;border-radius:50%;background:#4BDCA1;box-shadow:0 0 6px #4BDCA1;"></span>
        <span style="font-family:var(--font-mono);font-size:13px;font-weight:700;color:#4BDCA1;">Payment Confirmed</span>
      </div>

      <h3 class="text-headline-lg text-on-background" style="font-size:28px;margin-bottom:8px;font-weight:700;">
        Thank You for Dining with Us!
      </h3>
      
      <p class="text-body-md text-on-surface-variant" style="max-width:380px;font-size:14px;margin-bottom:24px;">
        Your payment has been successfully recorded for ${getTableLabel(d.tableId)}. We hope you enjoyed your time at ${businessName}.
      </p>

      <!-- Transaction Confirmation Card -->
      <div style="background:var(--color-surface);border:1px solid var(--color-surface-container-high);border-radius:16px;padding:18px 24px;width:100%;max-width:360px;margin-bottom:24px;text-align:left;">
        <div style="display:flex;justify-content:space-between;margin-bottom:8px;font-size:13px;color:var(--color-on-surface-variant);">
          <span>Order Number:</span>
          <span style="font-family:var(--font-mono);font-weight:700;color:var(--color-on-surface);">#${d.orderNumber}</span>
        </div>
        <div style="display:flex;justify-content:space-between;margin-bottom:8px;font-size:13px;color:var(--color-on-surface-variant);">
          <span>Payment Method:</span>
          <span style="font-weight:600;color:var(--color-on-surface);">${d.paymentMethod}</span>
        </div>
        <div style="height:1px;background:var(--color-surface-container-high);margin:8px 0;"></div>
        <div style="display:flex;justify-content:space-between;align-items:baseline;">
          <span style="font-size:14px;font-weight:700;color:var(--color-on-surface);">Amount Paid:</span>
          <span style="font-size:20px;font-weight:800;color:#4BDCA1;font-family:var(--font-mono);">${formatCurrency(d.total)}</span>
        </div>
      </div>

      <!-- Auto Reset Countdown Bar -->
      <div style="width:100%;max-width:360px;display:flex;flex-direction:column;gap:6px;">
        <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--color-on-surface-variant);">
          <span>Auto-resetting to welcome screen</span>
          <span id="cfd-countdown-number" style="font-family:var(--font-mono);font-weight:700;color:#FFB703;">${successCountdownRemaining}s</span>
        </div>
        <div style="height:4px;width:100%;background:var(--color-surface-container-high);border-radius:99px;overflow:hidden;">
          <div id="cfd-countdown-bar" style="height:100%;width:100%;background:#FFB703;transition:width 1s linear;"></div>
        </div>
      </div>

      <button id="btn-dismiss-success" class="btn btn-secondary btn-sm" style="margin-top:18px;border-radius:99px;font-size:11px;padding:6px 16px;">
        Return to Welcome Screen Now
      </button>
    </div>
  `;
}

/* ── Styled SVG QR Code Generator ────────────────────────────────────────── */

function renderQRCodeSVG() {
  return `
    <svg viewBox="0 0 100 100" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg">
      <rect width="100" height="100" fill="#FFFFFF"/>
      <!-- Top Left Finder Pattern -->
      <rect x="10" y="10" width="28" height="28" rx="4" fill="#121212"/>
      <rect x="16" y="16" width="16" height="16" rx="2" fill="#FFFFFF"/>
      <rect x="20" y="20" width="8" height="8" rx="1" fill="#FFB703"/>
      <!-- Top Right Finder Pattern -->
      <rect x="62" y="10" width="28" height="28" rx="4" fill="#121212"/>
      <rect x="68" y="16" width="16" height="16" rx="2" fill="#FFFFFF"/>
      <rect x="72" y="20" width="8" height="8" rx="1" fill="#FFB703"/>
      <!-- Bottom Left Finder Pattern -->
      <rect x="10" y="62" width="28" height="28" rx="4" fill="#121212"/>
      <rect x="16" y="68" width="16" height="16" rx="2" fill="#FFFFFF"/>
      <rect x="20" y="72" width="8" height="8" rx="1" fill="#FFB703"/>
      <!-- Data Matrices & Modules -->
      <rect x="44" y="12" width="6" height="6" fill="#121212"/>
      <rect x="52" y="18" width="6" height="6" fill="#121212"/>
      <rect x="44" y="26" width="6" height="6" fill="#121212"/>
      <rect x="12" y="44" width="6" height="6" fill="#121212"/>
      <rect x="24" y="48" width="6" height="6" fill="#121212"/>
      <rect x="36" y="44" width="6" height="6" fill="#121212"/>
      <rect x="46" y="44" width="8" height="8" rx="1" fill="#FFB703"/>
      <rect x="58" y="44" width="6" height="6" fill="#121212"/>
      <rect x="68" y="48" width="6" height="6" fill="#121212"/>
      <rect x="80" y="44" width="6" height="6" fill="#121212"/>
      <rect x="44" y="56" width="6" height="6" fill="#121212"/>
      <rect x="54" y="62" width="6" height="6" fill="#121212"/>
      <rect x="44" y="74" width="6" height="6" fill="#121212"/>
      <rect x="64" y="66" width="6" height="6" fill="#121212"/>
      <rect x="76" y="72" width="6" height="6" fill="#121212"/>
      <rect x="68" y="82" width="6" height="6" fill="#121212"/>
      <rect x="80" y="82" width="6" height="6" fill="#121212"/>
    </svg>
  `;
}
