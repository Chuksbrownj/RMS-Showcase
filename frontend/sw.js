// ─── RMS Service Worker ──────────────────────────────────────────────────────
// v30 — full JS/CSS/HTML pre-cache for low-end Android tablets.
// All screen JS, store JS, utility JS, and CSS files are cached on install
// so every subsequent launch is near-instant with no network round-trips.
// API calls (/api/v1/*) are always network-only (never cached).

// v34 — server-persisted late clock-ins so Salary & Lateness updates live and
// without a refresh, plus the "Mins Late (H:MM:00)" column format.
// v38 — bypass the HTTP cache for every SW fetch so a rebuilt binary can never
// be shadowed by a stale ES module (e.g. an old pos.js importing a removed export).
// v47 — staff rules enforced server-side: duplicate staff passwords are refused
// and reported, and fingerprint enrollment verifies the finger is unclaimed.
// v48 — customer displays are bound to the terminal that launched them (no
// cross-talk between registers) and tablets load screens without the transition
// animation.
// v60 — locked in Option 1: Minimalist Slate clean startup.
// v62 — smart client cache-first for static assets (0ms local load), network-only for API.
// v63 — app-wide copy/paste + keyboard navigation (utils/keyboardNav.js).
// v64 — inventory workspace isolation & barcode keydown autofill safety guard.
// v66 — Cloud Backup & Sync toggle persistence + RMS-Client ZKTeco USB fingerprint enrollment/clock-in/login fixes.
// v67 — crisp vector zoom, pull-to-refresh isolation, shift salary/lateness history & deduplicated api.js export.
// v68 — localStorage object-aware auto-pruning so storage never fills up across Native, Client, and Android APK.
// v69 — Settings UI text & badge cleanup + POS cart persistence across Walk-In / Dine-in / Delivery switches.
// v70 — Remove localhost:8080 bottom-left status preview & condense sub-headers/helper descriptions across all modules.
// v71 — Full voice note playback without 3s polling cut-off, voice note duration badge & WAV header hydration, and cleaner POS header pills.
// v72 — Restore direct voice note & media sending/loading while preserving playback polling guard and duration badge.
// v74 — WhatsApp table lookup guidance, concise single order-noted reply, screenshot hold-on ack, payment-received wording, and POS Pending Bills fulfillment.
// v75 — Delivery customer full name, active phone number, full address, landmark, and delivery notes across AI & staging UI.
// v76 — High-contrast Mark Fulfilled button & paid service chip legibility in both Dark Mode and Light Mode.
// v77 — Post-confirmation AI context & duplicate bill prevention, Pending Bills badge dot cleanup, and Light Mode workspace & WhatsApp pill clarity.
// v78 — Reliable staff payment confirmation modal visibility, self-healing staged order links, and protection against merging into unlinked table orders.
// v79 — Login screen visual refresh: animated hero glow + live clock, gradient headline, pulsing lock badge, and PIN keypad/dot feedback states.
// v80 — move resolveReceiptExtraCharges to top-level in receiptPrinter.js, add mobile WhatsApp Hub master-detail layout & touch pane resizer, cross-workspace biometric clock-in, 2-finger pinch UI scaling, and flush old cached scripts.
// v81 — persist UI scale (--ui-font-scale) and active category/tab across refresh, add Plate/Bowl/Scoop UOMs, live Tables layout switch on workspace change, mobile/APK responsive Dashboard & Settings views, first-time WhatsApp guest greeting & saved-address guard, and intelligent WhatsApp menu segmentation.
// v82 — preserve Dashboard sub-tab strip height inside flex layout, always send sectionalised WhatsApp menus in one single message, and eliminate missed phone-sent WhatsApp & @lid history sync messages with real-time UI updates.
// v83 — optional AI Menu Section (menu_segment) dropdown on Receive Stock / Edit Item, strict Restaurant-first -> Bar & Grill -> Exclusive menu ordering, and enhanced culinary/drink section rendering.
// v85 — per-workspace WhatsApp AI menu flyers, message quoting/tagging (swipe-right + long-press/right-click context menu & reactions), WhatsApp/Phone call handoff + incoming call alerts, and sound/vibration toggles.
// v86 — eliminate duplicate main.js execution on mobile header actions (notifications + 3-dot overflow menu), remove border outlines around mobile header buttons, add mobile header search shortcut, and fix View Cart separator.
// v87 — enforce equal-width POS grid cards across all zoom/pinch scales, triple-tap/triple-click view size reset, and vertical centering for mobile/APK login screen.
// v88 — center login screen across all EPOS/APK resolutions without ancestor zoom distortion, separate native Ctrl+/- page zoom from touch pinch scale, and prevent POS cart resize from covering or crushing item cards.
// v89 — strict WhatsApp cross-chat order/modal isolation, shorter customer replies, WhatsApp Chat pinch zoom + interactive receipt lightbox zoom, and centered login layout padding fix.
// v90 — fix pos.js initCartResizer ReferenceError on currentSavedWidth and expose isAiScreenActive at module scope in ai_assistant.js so WhatsApp conversations load cleanly.
// v99 — SuperAdmin inactivity auto-lock control (default Off), Settings 'All' address/phone/account persistence, Restaurant/Bar AI daily menu availability toggle, relaxed AI delivery details (WhatsApp phone fallback & optional landmark), brief AI food pairing reminders & crisp replies.
// v100 — Borderless Light/Dark AI Daily Menu UI, live WhatsApp incoming sync/unread badges & dividers, streamlined centered Order & Payment Workflow modal, Settings Inactivity Lock label cleanup, and instant Table zone switching in All workspace.
// v101 — Fix AI Daily Menu single-item toggle & real price/stock schema, enforce zero-delay non-buffered WhatsApp incoming delivery & retry recovery, instant WS chat append, and ultra-short AI responses.
// v102 — Increase default APK vector zoom (0.82 tablet / 0.86 phone) and narrow-screen APK typography tokens for clearer legibility without desktop or login regressions.
// v103 — Send picture menu for "something new" requests, enforce Pickup vs Delivery isolation & POS Active Dine-in Bills display, shorten Order Bill with dotted total lines & screenshot reminder, and remove duplicate/stray full-menu subcategory lines.
// v104 — Clean sidecar lifecycle & automatic WhatsApp catch-up/reconnect after long app closure or sleep/wake, instant UI unread/transcript sync, and Settings/Staff Schedule UI text cleanup.
// v105 — Fast Entry Receive Stock / Add Item modal with 1-click pills, quick stock steppers, live margin preview, clipboard image paste, Save & + Another, and '-' Classic View toggle.
// v106 — Finalize Fast Entry Receive Stock / Add Item modal (remove Classic view toggle).
// v107 — Add Cravey App drawer module (/js/craveyPanel.js) and fix formatCurrency import.
const CACHE_NAME = 'rms-pwa-cache-v107';

const ASSETS = [
  // ── Shell ──────────────────────────────────────────────────────────────────
  '/',
  '/index.html',
  '/favicon.ico',
  '/img/uj-kitchen-bar-logo.png',
  '/img/uj-logo.png',
  '/audio/welcome.wav',

  // ── CSS ────────────────────────────────────────────────────────────────────
  '/css/tokens.css',
  '/css/base.css',
  '/css/components.css',
  '/css/layout.css',
  '/css/splash.css',

  // ── Core JS ────────────────────────────────────────────────────────────────
  '/js/boot.js',
  '/js/splash.js',
  '/js/main.js',
  '/js/router.js',
  '/js/ws.js',
  '/js/auth.js',
  '/js/api.js',
  '/js/constants.js',
  '/js/craveyPanel.js',
  '/js/errorBoundary.js',
  '/js/formatCurrency.js',
  '/js/themeStore.js',
  '/js/notificationStore.js',
  '/js/notificationRouter.js',

  // ── Store JS ───────────────────────────────────────────────────────────────
  '/js/aiStore.js',
  '/js/auditStore.js',
  '/js/biometricStore.js',
  '/js/dashboardStore.js',
  '/js/inventoryStore.js',
  '/js/kdsStore.js',
  '/js/posStore.js',
  '/js/printQueueStore.js',
  '/js/receiptPrinter.js',
  '/js/escpos.js',
  '/js/settingsStore.js',
  '/js/staffStore.js',
  '/js/tableStore.js',
  '/js/transactionStore.js',

  // ── Screen JS ──────────────────────────────────────────────────────────────
  '/js/screens/login.js',
  '/js/screens/pos.js',
  '/js/screens/kds.js',
  '/js/screens/inventory.js',
  '/js/screens/staff.js',
  '/js/screens/tables.js',
  '/js/screens/transactions.js',
  '/js/screens/dashboard.js',
  '/js/screens/settings.js',
  '/js/screens/ai_assistant.js',
  '/js/screens/superadmin-dashboard.js',
  '/js/screens/cfd.js',

  // ── Components & Utils ─────────────────────────────────────────────────────
  '/js/components/aiMenuAvailabilityModal.js',
  // ── Utility JS ─────────────────────────────────────────────────────────────
  '/js/utils/auditLogStore.js',
  '/js/utils/categoryHelper.js',
  '/js/utils/cfdSession.js',
  '/js/utils/dashboardMetrics.js',
  '/js/utils/formatCurrency.js',
  '/js/utils/helpers.js',
  '/js/utils/itemImage.js',
  '/js/utils/keyboardNav.js',
  '/js/utils/themeTokens.js',
  '/js/utils/timeSync.js',
];

// ── Install: pre-cache everything ────────────────────────────────────────────
self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => {
      // Use allSettled so one bad asset never aborts the whole install
      return Promise.allSettled(
        ASSETS.map(url =>
          cache.add(new Request(url, { cache: 'reload' })).catch(err =>
            console.warn('[SW] Pre-cache failed:', url, err.message)
          )
        )
      );
    })
  );
});

// ── Activate: delete old caches ───────────────────────────────────────────────
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(k => k !== CACHE_NAME)
          .map(k => {
            console.log('[SW] Deleting old cache:', k);
            return caches.delete(k);
          })
      )
    ).then(() => self.clients.claim())
  );
});

// ── Fetch: cache-first for static assets, network-only for API ───────────────
self.addEventListener('fetch', event => {
  const url = event.request.url;

  // Always go to network for API calls, WebSocket upgrades, and POST/PUT/DELETE
  if (
    event.request.method !== 'GET' ||
    url.includes('/api/v1/') ||
    url.includes('chrome-extension')
  ) {
    return;
  }

  // Locally uploaded CFD media is handled entirely by the browser's HTTP cache,
  // which already honours the Cache-Control the server sends.
  //
  // Routing it through the Service Worker would be actively harmful: the
  // network-first handler below copies every 200 response into Cache Storage, so
  // each promo clip (up to ~56 MB) would be duplicated into the browser profile
  // and could exhaust the origin quota. It would also swallow Range requests,
  // falling back to a whole-file 200 and breaking seeking inside <video>.
  if (url.includes('/media/')) {
    return;
  }

  // 1. Static assets (JS, CSS, fonts, icons, sounds): Cache-first with background revalidation.
  // Delivers instant 0ms screen loading from disk/memory on remote clients & Android tablets.
  const isStatic = /\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|mp3|wav)(\?.*)?$/i.test(url);
  if (isStatic) {
    event.respondWith(
      caches.match(event.request, { ignoreSearch: false }).then(cached => {
        const networkFetch = fetch(event.request).then(res => {
          if (res && res.status === 200 && res.type === 'basic') {
            const clone = res.clone();
            caches.open(CACHE_NAME).then(c => c.put(event.request, clone));
          }
          return res;
        }).catch(() => cached);

        return cached || networkFetch;
      })
    );
    return;
  }

  // 2. Navigation / HTML requests: Stale-while-revalidate / network-first with instant offline fallback
  event.respondWith(
    fetch(event.request, { cache: 'no-store' })
      .then(res => {
        if (res && res.status === 200 && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(event.request, clone));
        }
        return res;
      })
      .catch(() =>
        caches.match(event.request, { ignoreSearch: true }).then(cached => {
          if (cached) return cached;
          if (
            event.request.mode === 'navigate' ||
            (event.request.headers.get('accept') || '').includes('text/html')
          ) {
            return caches.match('/index.html');
          }
          return new Response('', { status: 503, statusText: 'Offline' });
        })
      )
  );
});
