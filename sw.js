// Service worker: keeps the app shell and every icon on the phone after first view.
const SHELL = 'tft-shell-v4';
const IMGS = 'tft-img-v1';
const SHELL_FILES = ['./', 'index.html', 'app.js', 'app.css', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'icon-180.png', 'icon-maskable-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('tft-') && ![SHELL, IMGS, 'tft-data-v1'].includes(k)).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Icons: cache-first, they never change for a given name.
  if (url.hostname === 'assets.tftacademy.com') {
    e.respondWith(caches.open(IMGS).then(async c => {
      const hit = await c.match(req.url);
      if (hit) return hit;
      let res;
      try { res = await fetch(req.url, { mode: 'cors' }); } catch { res = await fetch(req.url, { mode: 'no-cors' }); }
      if (res.ok || res.type === 'opaque') c.put(req.url, res.clone());
      return res;
    }));
    return;
  }

  // App shell: serve cached copy instantly, update it in the background.
  if (url.origin === self.location.origin) {
    e.respondWith(caches.open(SHELL).then(async c => {
      const hit = await c.match(req, { ignoreSearch: true });
      const net = fetch(req).then(r => { if (r.ok) c.put(req, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    }));
  }
  // API calls are handled (and cached) by app.js itself.
});
