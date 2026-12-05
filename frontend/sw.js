// RMS Service Worker

// v34 — server-persisted late clock-ins so Salary & Lateness updates live and
const CACHE_NAME = 'rms-pwa-cache-v107';

const ASSETS = [
  '/',
  '/index.html',
  '/favicon.ico',
  '/img/uj-kitchen-bar-logo.png',
  '/img/uj-logo.png',
  '/audio/welcome.wav',

  '/css/tokens.css',
  '/css/base.css',
  '/css/components.css',
  '/css/layout.css',
  '/css/splash.css',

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

  '/js/components/aiMenuAvailabilityModal.js',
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

  if (
    event.request.method !== 'GET' ||
    url.includes('/api/v1/') ||
    url.includes('chrome-extension')
  ) {
    return;
  }

  if (url.includes('/media/')) {
    return;
  }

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
