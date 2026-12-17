// Network first, so a new version arrives on the next open; the cached copy keeps
// the app opening (and logging into its local queue) with no connection at 3am.
const CACHE = 'our-day-v1';
const SHELL = ['./', './index.html', './engine.js', './app.js', './icon.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      })
      .catch(async () => (await caches.match(req)) || (await caches.match(req, { ignoreSearch: true })) || caches.match('./index.html'))
  );
});
