const CACHE_NAME = 'rms-pwa-cache-v29';
const ASSETS = [
  '/',
  '/index.html',
  '/css/tokens.css',
  '/css/base.css',
  '/css/components.css',
  '/css/layout.css',
  '/favicon.ico'
];

self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => {
        // Use Promise.allSettled or catch so proxy 401s don't abort SW installation
        return Promise.all(
          ASSETS.map(url => cache.add(url).catch(err => console.warn('SW Precache failed for', url, err)))
        );
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(cacheNames => {
      return Promise.all(
        cacheNames.map(cacheName => {
          if (cacheName !== CACHE_NAME) {
            return caches.delete(cacheName);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  // Only intercept GET requests
  if (event.request.method !== 'GET' || event.request.url.includes('/api/v1/')) {
    return;
  }

  event.respondWith(
    caches.match(event.request).then(response => {
      // 1. Return exact cache match if found
      if (response && response.status === 200) {
        return response;
      }
      
      // 2. Network fetch
      return fetch(event.request).then(fetchRes => {
        if (!fetchRes || fetchRes.status !== 200 || fetchRes.type !== 'basic') {
          return fetchRes;
        }
        const responseToCache = fetchRes.clone();
        caches.open(CACHE_NAME).then(cache => {
          if (!event.request.url.includes('chrome-extension')) {
             cache.put(event.request, responseToCache);
          }
        });
        return fetchRes;
      }).catch(err => {
         console.warn('[SW] Fetch failed:', err);
         
         // 3. Fallback: If it's a navigation request (like /?token=demo-token), serve the precached index.html
         if (event.request.mode === 'navigate' || event.request.headers.get('accept').includes('text/html')) {
           return caches.match('/index.html');
         }
         
         return response || new Response('', { status: 503, statusText: 'Service Unavailable' });
      });
    })
  );
});
