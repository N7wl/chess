// Offline support and screen wake lock.
const APP_ROOT = new URL('../../', import.meta.url);
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

async function readList() {
  // Written by scripts/vendor.mjs (and made on the fly by scripts/serve.mjs). Lists the app files,
  // the Stockfish lite-single files, the ONNX Runtime wasm files and the model, with their sizes.
  const res = await fetch(new URL('vendor/precache.json', APP_ROOT), { cache: 'no-cache' });
  if (!res.ok) throw new Error(`no file list (${res.status})`);
  return res.json();
}

/**
 * Register the worker and save the app for offline use.
 * @param {object} [o]
 * @param {boolean} [o.webgpu] also save the WebGPU build of ONNX Runtime
 * @param {{path: string, bytes?: number}[]} [o.files] extra files to save, relative to app/
 * @param {boolean} [o.local] also run on localhost, where a cached copy only gets in the way of development
 * @param {(p: {done: number, total: number, bytesDone: number, bytesTotal: number}) => void} [o.onProgress]
 * @returns {Promise<{cached: boolean, failed: string[], files?: number, bytes?: number, reason?: string}>} never rejects
 */
export async function initOffline({ webgpu = false, files = [], local = false, onProgress } = {}) {
  if (!('serviceWorker' in navigator)) return { cached: false, failed: [], reason: 'unsupported' };
  if (!local && LOCAL.test(location.hostname)) return { cached: false, failed: [], reason: 'unsupported' };
  try {
    await navigator.serviceWorker.register(new URL('sw.js', APP_ROOT), { scope: APP_ROOT.pathname });
    const { active } = await navigator.serviceWorker.ready;
    let list = [{ path: './' }, ...files];
    try {
      const l = await readList();
      list = list.concat(l.shell, l.offline, webgpu ? l.webgpu : []);
    } catch {
      // No list (an old build). Save at least what this page loaded before the worker took control.
      list = list.concat(performance.getEntriesByType('resource').map((e) => ({ path: e.name.split('#')[0] })));
    }
    const skip = new Set([new URL('sw.js', APP_ROOT).href, new URL('vendor/precache.json', APP_ROOT).href]);
    const seen = new Set();
    const items = [];
    for (const f of list) {
      const url = new URL(f.path, APP_ROOT).href;
      if (!url.startsWith(APP_ROOT.href) || skip.has(url) || seen.has(url)) continue;
      seen.add(url);
      items.push({ url, bytes: f.bytes ?? 0 });
    }
    navigator.storage?.persist?.().catch(() => {});
    return await ask(active, items, onProgress);
  } catch (err) {
    return { cached: false, failed: [], reason: String(err?.message ?? err) };
  }
}

// Hand a list of files to the offline worker and pass its progress on.
function ask(active, items, onProgress) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => {
      if (data.type === 'progress') return onProgress?.(data);
      port1.close();
      resolve({ cached: data.failed.length === 0, failed: data.failed, files: data.total, bytes: data.bytesTotal });
    };
    active.postMessage({ type: 'precache', items }, [port2]);
  });
}

/**
 * Save a few more files for offline use, for an engine that is fetched when the user first picks it.
 * Does nothing when the offline worker is not running (yet). Never rejects.
 * @param {{path: string, bytes?: number}[]} files paths relative to app/
 * @param {(p: {done: number, total: number, bytesDone: number, bytesTotal: number}) => void} [onProgress]
 * @param {number} [timeoutMs] give up waiting after this long, the files then load straight from the network
 */
export async function saveFiles(files, onProgress, timeoutMs = 120000) {
  try {
    if (!('serviceWorker' in navigator)) return { cached: false, failed: [], reason: 'unsupported' };
    const reg = await navigator.serviceWorker.getRegistration(APP_ROOT.href);
    if (!reg?.active) return { cached: false, failed: [], reason: 'unsupported' };
    const items = [];
    for (const f of files) {
      const url = new URL(f.path, APP_ROOT).href;
      if (url.startsWith(APP_ROOT.href) && !items.some((i) => i.url === url)) items.push({ url, bytes: f.bytes ?? 0 });
    }
    if (!items.length) return { cached: true, failed: [], files: 0, bytes: 0 };
    let timer;
    const late = new Promise((r) => { timer = setTimeout(r, timeoutMs, { cached: false, failed: [], reason: 'timeout' }); });
    return await Promise.race([ask(reg.active, items, onProgress), late]).finally(() => clearTimeout(timer));
  } catch (err) {
    return { cached: false, failed: [], reason: String(err?.message ?? err) };
  }
}

let wanted = false;
let pending = false;
let lock = null;
let notify = null;

async function takeLock() {
  if (!wanted || lock || pending || document.visibilityState !== 'visible') return;
  pending = true;
  try {
    const got = await navigator.wakeLock.request('screen');
    if (!wanted) { await got.release(); return; }
    lock = got;
    got.addEventListener('release', () => {
      if (lock === got) lock = null;
      notify?.(false);
    });
    notify?.(true);
  } catch {
    notify?.(false); // low battery or not allowed, tried again on the next return
  } finally {
    pending = false;
  }
}

document.addEventListener('visibilitychange', takeLock);

/**
 * Keep the screen on until allowSleep(). Best called from a tap.
 * @param {(on: boolean) => void} [onChange]
 * @returns {Promise<boolean>} true if the screen is being held on now
 */
export async function keepAwake(onChange) {
  if (!('wakeLock' in navigator)) return false;
  notify = onChange ?? null;
  wanted = true;
  await takeLock();
  return lock !== null;
}

export async function allowSleep() {
  wanted = false;
  await lock?.release();
}
