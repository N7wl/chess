// Offline worker. Everything is cache-first. scripts/deploy.mjs stamps the two versions below from
// the file contents, so a new release gets new caches and the old ones are deleted.
// By hand: bump SHELL_VERSION on every release, and ASSET_VERSION only when the engine or model files change.
const SHELL_VERSION = '6e690ff20b12';
const ASSET_VERSION = '406385a86f67';

// The github.io origin is shared with other sites, so only touch our own caches.
const PREFIX = 'chess-helper-';
const SHELL = `${PREFIX}shell-${SHELL_VERSION}`;
const ASSETS = `${PREFIX}assets-${ASSET_VERSION}`;

const ROOT = self.registration.scope;
const CORE = ['./', 'manifest.webmanifest', 'icons/icon.svg', 'js/core/pwa.js'];
// The big files that rarely change: Stockfish and ONNX Runtime wasm, the model.
const HEAVY = /\.(wasm|nnue|onnx|ort|tflite|pb|bin|data)$/i;

// The extra engines (docs/ENGINES.md) are small and are saved when first picked. All their files live in the
// shell cache, so a worker script and its wasm always come from the same release.
const EXTRA = new URL('engines/', ROOT).href;
const cacheFor = (url) => caches.open(HEAVY.test(new URL(url).pathname) && !url.startsWith(EXTRA) ? ASSETS : SHELL);
const inScope = (url) => url.startsWith(ROOT);

// onBytes(n) is called while the file comes in, with the bytes read so far.
async function store(url, onBytes) {
  const cache = await cacheFor(url);
  if (await cache.match(url)) return;
  const res = await fetch(url, { cache: 'no-cache' });
  if (res.status !== 200) throw new Error(`${res.status} ${url}`);
  if (!onBytes || !res.body) { await cache.put(url, res); return; }
  const saved = cache.put(url, res.clone());
  const reader = res.body.getReader();
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    onBytes(n);
  }
  await saved;
}

self.addEventListener('install', (event) => {
  event.waitUntil(Promise.all(CORE.map((p) => store(new URL(p, ROOT).href))));
});

// No skipWaiting: an open page keeps its matching files until it is closed.
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(PREFIX) && key !== SHELL && key !== ASSETS) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

async function respond(event) {
  const { request } = event;
  const cache = await cacheFor(request.url);
  const page = request.mode === 'navigate';
  // The address may carry ?debug and the like, the file is the same.
  const hit = await cache.match(request, { ignoreSearch: page });
  if (hit) return hit;
  try {
    const res = await fetch(request);
    if (res.status === 200) {
      const copy = res.clone();
      event.waitUntil(cache.put(request, copy).catch(() => {})); // storage may be full
    }
    return res;
  } catch (err) {
    const home = page && await cache.match(ROOT);
    if (home) return home;
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || !inScope(request.url) || request.headers.has('range')) return;
  event.respondWith(respond(event));
});

// The page sends { type: 'precache', items: [{ url, bytes }] } with a port, and gets progress back:
// { type: 'progress', done, total, bytesDone, bytesTotal } and at the end { type: 'done', total, bytesTotal, failed }.
self.addEventListener('message', (event) => {
  const port = event.ports[0];
  if (event.data?.type !== 'precache' || !port) return;
  event.waitUntil((async () => {
    const seen = new Set();
    const items = (event.data.items ?? (event.data.urls ?? []).map((url) => ({ url, bytes: 0 })))
      .filter((f) => inScope(f.url) && !seen.has(f.url) && seen.add(f.url));
    const bytesTotal = items.reduce((n, f) => n + (f.bytes || 0), 0);
    const failed = [];
    let done = 0, bytesDone = 0, flying = 0, last = 0;
    const tell = (force) => {
      const t = Date.now();
      if (!force && t - last < 150) return;
      last = t;
      port.postMessage({ type: 'progress', done, total: items.length, bytesDone: Math.min(bytesTotal, bytesDone + flying), bytesTotal });
    };
    // A few at a time: quick for the many small files, and the big ones do not starve each other.
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const f = items[next++], size = f.bytes || 0;
        let got = 0;
        try {
          await store(f.url, (n) => { const now = Math.min(n, size); flying += now - got; got = now; tell(false); });
        } catch { failed.push(f.url); }
        flying -= got;
        bytesDone += size;
        done++;
        tell(true);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    port.postMessage({ type: 'done', total: items.length, bytesTotal, failed });
  })());
});
