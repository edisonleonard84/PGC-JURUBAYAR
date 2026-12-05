const CACHE_NAME = 'pgc-shell-v1';
const CORE_ASSETS = [
  './petugas_bayar.html',
  './offline-storage.js',
  './manifest.webmanifest',
  './PosIND_Main%20Color.png'
];
const EXTERNAL_CORE_ASSETS = [
  'https://cdn.tailwindcss.com',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-solid-900.woff2'
];
const CACHEABLE_EXTERNAL_HOSTS = new Set([
  'cdn.tailwindcss.com',
  'cdnjs.cloudflare.com',
  'unpkg.com'
]);

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(async cache => {
        await cache.addAll(CORE_ASSETS);
        await Promise.all(EXTERNAL_CORE_ASSETS.map(async asset => {
          try {
            const response = await fetch(asset, { mode: 'no-cors' });
            if (response.ok || response.type === 'opaque') await cache.put(asset, response);
          } catch (error) {
            console.warn(`Aset offline opsional tidak dapat di-cache: ${asset}`, error);
          }
        }));
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys
        .filter(key => key.startsWith('pgc-shell-') && key !== CACHE_NAME)
        .map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const sameOrigin = url.origin === self.location.origin;
  if (!sameOrigin && !CACHEABLE_EXTERNAL_HOSTS.has(url.hostname)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (request.mode !== 'navigate' && cached) return cached;

    try {
      const response = await fetch(request);
      if (response.ok || response.type === 'opaque') {
        await cache.put(request, response.clone());
      }
      return response;
    } catch (error) {
      if (cached) return cached;
      if (request.mode === 'navigate') {
        const appShell = await cache.match(new URL('./petugas_bayar.html', self.registration.scope).href);
        if (appShell) return appShell;
      }
      throw error;
    }
  })());
});
