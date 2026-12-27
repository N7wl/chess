// Picks the fastest way to read the board on this device, under the load the game really has. Used by grabber.js.
// The pure parts (boardAgreement, scoreVariants, chooseVariant) run in Node.

/**
 * How well two board images agree, whatever small difference in brightness or colour conversion they have. Each
 * channel of `b` is first fitted to `a` with one gain and one offset. The tracker learns its looks from the running
 * mode, so a constant colour shift is harmless. A picture that is shifted, rotated, stale or aliased is not.
 * @returns {{mean: number, residual: number, gain: number, spread: number}} all but gain in grey levels, spread is the
 *   mean distance of a's pixels from their average, which says how much contrast there is to compare
 */
export function boardAgreement(a, b) {
  const n = Math.min(a.length, b.length) / 4;
  let mean = 0, residual = 0, gain = Infinity, spread = 0;
  for (let c = 0; c < 3; c++) {
    let sa = 0, sb = 0, sab = 0, sbb = 0, d = 0;
    for (let i = c; i < n * 4; i += 4) { const x = a[i], y = b[i]; sa += x; sb += y; sab += x * y; sbb += y * y; d += Math.abs(x - y); }
    const vb = sbb - sb * sb / n;
    const g = vb > 1e-6 ? (sab - sa * sb / n) / vb : 0, o = (sa - g * sb) / n;
    let r = 0, dev = 0;
    for (let i = c; i < n * 4; i += 4) { r += Math.abs(a[i] - g * b[i] - o); dev += Math.abs(a[i] - sa / n); }
    mean += d / n / 3; residual += r / n / 3; spread += dev / n / 3; gain = Math.min(gain, g);
  }
  return { mean, residual, gain, spread };
}

/**
 * Same picture? Up to a quarter of the contrast may differ. On rig clips the next camera frame differs by 3 to 13 % of
 * the contrast, a board shifted by 1/8 of a square or turned around by 50 % and more (tests/finder/grab-bench.test.mjs).
 */
export function agrees(x, limit = 0.25) { return x.residual <= Math.max(2, limit * x.spread) && x.gain > 0.6 && x.gain < 1.7; }

/**
 * Give every result a score in ms. It is the age of the frame when the tracker has looked at it, plus half the time
 * between two processed frames, because a move happens at a random moment and has to wait for the next frame.
 * The age counts from the capture when the browser tells it for every variant, else from the moment the frame was
 * shown on the page (rel), else only the work itself is known (ms).
 * @returns {'age'|'rel'|'ms'} what the scores count from
 */
export function scoreVariants(results) {
  const ok = results.filter(usable);
  const base = ['age', 'rel'].find((k) => ok.length && ok.every((r) => Number.isFinite(r[k]) && Number.isFinite(r[`${k}90`]))) || 'ms';
  for (const r of results) {
    const mid = base === 'ms' ? r.msPerFrame : r[base], slow = base === 'ms' ? r.p90 : r[`${base}90`];
    r.basis = base;
    r.score = usable(r) ? (mid + (slow ?? mid)) / 2 + (r.gap || 0) / 2 : Infinity;
  }
  return base;
}

function usable(r) { return Number.isFinite(r.msPerFrame) && r.frames > 0 && !r.rejected; }

/**
 * The variant with the lowest score among those that passed every check. Within a small margin the simpler route
 * wins, that is WebGL on the page, which every browser has had for years.
 */
export function chooseVariant(results) {
  const ok = results.filter((r) => usable(r) && r.readback !== 'async');
  if (!ok.length) return null;
  if (ok.some((r) => r.score === undefined)) scoreVariants(results);
  const best = ok.reduce((a, b) => (b.score < a.score ? b : a));
  const near = ok.filter((r) => r.score <= best.score + Math.max(1, best.score * 0.04));
  return near.find((r) => r.mode === 'webgl' && r.readback !== 'crop') || near.find((r) => r.mode === 'webgl') || best;
}

/** How many engine workers the game runs on this device. Same rule as engine/sf/pool.js. */
function engineWorkers() {
  const cores = navigator.hardwareConcurrency || 4, mem = navigator.deviceMemory || 8;
  if (cores <= 2 || mem <= 1) return 1;
  return cores >= 6 && mem > 3 ? 3 : 2;
}

// Integer work with jumps through 8 MB, like a search with its hash table. Slices of 25 ms, so terminate() is quick.
const BURN = `const m = new Int32Array(1 << 21); let x = 1;
function go() { const end = performance.now() + 25; while (performance.now() < end) for (let i = 0; i < 4000; i++) { x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 1 | 0; m[x & 0x1fffff] += x; } setTimeout(go, 0); }
go(); postMessage(0);`;

/** Stand-in for the busy engine workers. Workers start one after another. Resolves to a stop function. */
export async function startLoad(count = engineWorkers()) {
  const list = [];
  let url = null;
  try {
    url = URL.createObjectURL(new Blob([BURN], { type: 'text/javascript' }));
    for (let i = 0; i < count; i++) {
      const w = new Worker(url);
      list.push(w);
      await new Promise((r) => { w.onmessage = r; w.onerror = r; setTimeout(r, 1000); });
    }
  } catch (e) { /* no blob workers here, measure without the load */ }
  if (url) URL.revokeObjectURL(url);
  const stop = () => { for (const w of list.splice(0)) w.terminate(); };
  stop.count = list.length;
  return stop;
}
