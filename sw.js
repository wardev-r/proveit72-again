// 72 service worker — app shell cache for installable PWA.
// API calls (api.velvetrope2you.com) always go to the network; the shell
// (pages + icon + manifests) is cached so the installed app opens fast and
// survives a dead connection for viewing. Bump CACHE on shell changes.
const CACHE = '72-shell-v1';
const SHELL = [
  '/',
  '/index.html',
  '/72-app-dashboard.html',
  '/72-owner-dashboard.html',
  '/call-first.html',
  '/paygate.html',
  '/icon-72.svg',
  '/manifest.json',
  '/manifest-owner.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Never cache API traffic — money and call state must be live.
  if (url.hostname === 'api.velvetrope2you.com') return;
  if (event.request.method !== 'GET') return;
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
