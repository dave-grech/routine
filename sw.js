// Network first, so a new version arrives on the next open; the cached copy keeps
// the app opening (and logging into its local queue) with no connection at 3am.
// dave-grech.github.io is shared with other apps: only touch caches named our-day-*.
const CACHE = 'our-day-8ee83bfab5';
const SHELL = ['./', './index.html', './engine.js?v=fab5f44621', './app.js?v=8ee83b0654', './icon.png'];

self.addEventListener('install', event => {
  // If any file fails to download the install fails, and the previous version stays in charge.
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('our-day-') && k !== CACHE).map(k => caches.delete(k))))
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
      .catch(async () => {
        const c = await caches.open(CACHE);
        return (await c.match(req)) || (await c.match(req, { ignoreSearch: true })) || c.match('./index.html');
      })
  );
});
