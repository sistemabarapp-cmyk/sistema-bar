// Service worker de SISTEMA BAR: permite instalar la app y abrirla más rápido.
const CACHE = 'sistema-bar-v5';
const FILES = ['./', 'index.html', 'en/', 'en/index.html', 'uk/', 'uk/index.html', 'us/', 'us/index.html', 'style.css', 'app.js', 'i18n.js', 'config.js', 'manifest.webmanifest',
  'icon.svg', 'icon-192.png', 'icon-512.png', 'fonts/rubik-dirt.woff2', 'fonts/permanent-marker.woff2', 'fonts/inter-400.woff2', 'fonts/inter-600.woff2', 'fonts/inter-800.woff2'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
// Primero la red (para tener siempre la última versión); si no hay, la copia guardada.
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; })
      .catch(() => caches.match(e.request).then(r => r || caches.match(u.pathname.includes('/us/') ? 'us/index.html' : u.pathname.includes('/uk/') ? 'uk/index.html' : u.pathname.includes('/en/') ? 'en/index.html' : 'index.html')))
  );
});
