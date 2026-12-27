// Service worker. The list of files comes from vendor/precache.js, which `npm run vendor` writes
// (scripts/vendor.d/99-precache.mjs). A new deploy changes that list, which makes the browser install a new worker.
//
// - Shell files (html, css, js, icons) are all stored at install time, one cache per version.
// - Big files (vendor/, models/) are stored the first time the app really uses them, keyed by content hash,
//   so an update only downloads the big files that changed.
// - Everything else, range requests and other sites are left alone, the browser handles them.
// - Pages and worker scripts get the COOP and COEP headers, which GitHub Pages cannot send. They allow
//   SharedArrayBuffer, so the wasm engines may use threads. The camera is not affected.
/* global PRECACHE */
importScripts('./vendor/precache.js'); // self.PRECACHE = { version, shell: [path], big: { path: hash } }

const SHELL = `shell-${PRECACHE.version}`;
const BIG = 'big-files';
const scope = new URL('./', self.location).href;
const shell = new Set(PRECACHE.shell);
const bigKey = (path) => `${scope}${path}?h=${PRECACHE.big[path]}`;

function isolated(res) {
  if (!res || res.status !== 200 || res.type === 'opaque') return res;
  const headers = new Headers(res.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(res.body, { status: 200, statusText: res.statusText, headers });
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    await cache.addAll(PRECACHE.shell.map((p) => new Request(scope + p, { cache: 'reload' })));
    // First install only. An update waits until the page says it is idle or is closed.
    if (!self.registration.active) await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('shell-') && k !== SHELL) await caches.delete(k);
    const keep = new Set(Object.keys(PRECACHE.big).map(bigKey));
    const big = await caches.open(BIG);
    for (const r of await big.keys()) if (!keep.has(r.url)) await big.delete(r);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => { if (e.data === 'activate') self.skipWaiting(); });

self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET' || request.headers.has('range')) return;
  const url = new URL(request.url);
  if (!url.href.startsWith(scope)) return;
  let path = decodeURIComponent((url.origin + url.pathname).slice(scope.length));
  if (path === '' || path.endsWith('/')) path += 'index.html';
  const needsHeaders = request.mode === 'navigate' || request.destination === 'worker' || request.destination === 'sharedworker';

  if (shell.has(path)) {
    e.respondWith(caches.open(SHELL).then((c) => c.match(scope + path)).then((r) => r || fetch(request))
      .then((r) => (needsHeaders ? isolated(r) : r)));
    return;
  }
  if (PRECACHE.big[path]) {
    e.respondWith((async () => {
      const cache = await caches.open(BIG);
      const hit = await cache.match(bigKey(path));
      if (hit) return needsHeaders ? isolated(hit) : hit;
      const res = await fetch(request);
      if (res.status === 200) {
        const copy = res.clone();
        e.waitUntil(cache.put(bigKey(path), copy).catch(() => {})); // a full disk must not break the app
      }
      return needsHeaders ? isolated(res) : res;
    })());
    return;
  }
  if (needsHeaders) e.respondWith(fetch(request).then(isolated));
});
