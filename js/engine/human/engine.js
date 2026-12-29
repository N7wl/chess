// Human style engine. Maia3 (5M) through maia3-js, in a worker in the browser and in process in Node.
import { openNet, benchNet } from './net.js';

export const ELO_MIN = 1100;
export const ELO_MAX = 2300;
export const OPPO_ELO = 1700;
export const DEFAULT_VENDOR_URL = new URL('../../../vendor/', import.meta.url).href;

const ENGINES = [
  { id: 'maia', name: 'Human', kind: 'human', hasLevels: true, license: 'MIT' },
  { id: 'balanced', name: 'Human and safe', kind: 'human', hasLevels: true, license: 'MIT and GPL-3.0' },
  { id: 'stockfish', name: 'Strongest', kind: 'engine', hasLevels: false, license: 'GPL-3.0' },
];
const BACKENDS = ['auto', 'wasm', 'webgpu'];
const inNode = !!globalThis.process?.versions?.node && !globalThis.document;

export const listEngines = () => ENGINES.map((e) => ({ ...e }));

/** level 0..1 -> rating of the player the net imitates. */
export function eloForLevel(level) {
  const l = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0.5;
  return Math.round(ELO_MIN + l * (ELO_MAX - ELO_MIN));
}

async function openNode() {
  const { Maia3 } = await import('maia3-js');
  const net = await openNet(Maia3, {});
  return { ...net, bench: (o) => benchNet(net, o) };
}

async function openWorker(backend, vendorUrl, signal) {
  const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  const waiting = new Map();
  let nextId = 0;
  let dead = null;
  const kill = (error) => {
    dead ??= error;
    worker.terminate();
    for (const w of waiting.values()) w.reject(dead);
    waiting.clear();
  };
  worker.onmessage = ({ data }) => {
    const w = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error === undefined) w?.resolve(data.result); else w?.reject(new Error(data.error));
  };
  worker.onerror = (e) => { e.preventDefault?.(); kill(new Error(e.message || 'the engine worker failed')); };
  signal?.addEventListener('abort', () => kill(new Error('stopped')), { once: true });
  const call = (name, arg) => new Promise((resolve, reject) => {
    if (dead) { reject(dead); return; }
    waiting.set(++nextId, { resolve, reject });
    worker.postMessage({ id: nextId, call: name, arg });
  });
  const net = {
    bench: (o) => call('bench', o),
    run: (fens, opts) => call('run', { fens, opts }),
    close: async () => kill(new Error('engine is disposed')),
  };
  try { await call('open', { backend, vendorUrl }); } catch (e) { kill(e); throw e; }
  return net;
}

function withTimeout(promise, ms, what) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took too long`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** True when two answers for the same position agree. Some phone GPUs compute wrong numbers. */
function sameAnswer(a, b) {
  const pb = new Map(b.map((m) => [m.uci, m.p]));
  return a.length === b.length && a.every((m) => Math.abs(m.p - (pb.get(m.uci) ?? 9)) < 0.03);
}

// One loaded net, shared by all engines that ask for the same thing.
function createCore({ backend, vendorUrl, open, gpuTimeoutMs, store }) {
  let net = null;
  let picked = null;
  let closed = false;
  let rescue = null;
  const results = [];

  async function trial(be, signal) {
    try {
      const n = await open(be, vendorUrl, signal);
      try { return { be, net: n, ...(await n.bench()) }; } catch (e) { await n.close(); throw e; }
    } catch (error) {
      fail(be, error);
      return null;
    }
  }

  async function start() {
    if (backend !== 'auto' || open === openNode) {
      const only = await trial(backend === 'auto' ? 'node' : backend);
      if (only) take(only);
    } else {
      await pick();
    }
    if (closed) { await net?.close(); throw new Error('engine is disposed'); }
    if (!net) throw new Error(`the human engine could not start. ${results.map((r) => `${r.backend} ${r.error}`).join(', ')}`);
  }

  // WASM first, then WebGPU where present. The winner is remembered, so later starts skip the test.
  async function pick() {
    const known = store.get();
    if (known) {
      const t = await trial(known);
      if (t) { take(t); return; }
      store.set(null);
    }
    const wasm = known === 'wasm' ? null : await trial('wasm');
    if (wasm) take(wasm);
    if (closed || known === 'webgpu' || !(await hasGpu())) return;
    const faster = (t) => !wasm || t.ms < wasm.ms;
    const right = (t) => !wasm || sameAnswer(t.sample, wasm.sample);
    const stop = new AbortController();
    const gpu = trial('webgpu', stop.signal);
    const wait = wasm ? withTimeout(gpu, gpuTimeoutMs, 'webgpu') : gpu;
    let t;
    try { t = await wait; } catch (error) {
      fail('webgpu', error);
      // Too late for this start, but still good to know for the next one.
      // It is stopped after a while, because it takes time away from the real work.
      const timer = setTimeout(() => stop.abort(), 2 * gpuTimeoutMs);
      gpu.then(async (x) => {
        clearTimeout(timer);
        store.set(x && right(x) && faster(x) ? 'webgpu' : 'wasm');
        await x?.net.close();
      });
      return;
    }
    if (t && right(t) && faster(t)) {
      take(t);
      await wasm?.net.close();
    } else if (t) {
      note(t, right(t) ? undefined : 'wrong numbers');
      await t.net.close();
    }
    if (net) store.set(picked);
  }
  function fail(be, error) {
    results.push({ backend: be, ms: Infinity, msPerPosition: Infinity, error: String(error?.message ?? error) });
  }
  function note(t, error) {
    results.push({ backend: t.be, ms: t.ms, msPerPosition: t.msPerPosition, ...(error && { error }) });
  }
  function take(t) { note(t); net = t.net; picked = t.be; }

  const ready = start();
  ready.catch(() => {}); // the caller still sees the error through engine.ready

  return {
    ready,
    get backend() { return picked; },
    results,
    async run(fens, opts) {
      await ready;
      const used = net;
      try {
        return await used.run(fens, opts);
      } catch (error) {
        // Phones drop the GPU, for example after a call or a locked screen. Go on with WASM.
        if (closed || (picked !== 'webgpu' && used === net)) throw error;
        rescue ??= (async () => {
          const n = await open('wasm', vendorUrl);
          if (closed) { await n.close(); throw error; }
          net = n;
          picked = 'wasm';
          used.close();
        })();
        rescue.catch(() => { rescue = null; });
        await rescue;
        return net.run(fens, opts);
      }
    },
    async close() {
      closed = true;
      await ready.catch(() => {});
      await net?.close();
    },
  };
}

async function hasGpu() {
  try { return !!(await globalThis.navigator?.gpu?.requestAdapter()); } catch { return false; }
}

const STORE_KEY = 'human-engine-backend-1';
const pageStore = {
  get() { try { const v = localStorage.getItem(STORE_KEY); return v === 'wasm' || v === 'webgpu' ? v : null; } catch { return null; } },
  set(v) { try { if (v) localStorage.setItem(STORE_KEY, v); else localStorage.removeItem(STORE_KEY); } catch { /* private mode */ } },
};

const cores = new Map(); // key -> { core, users }

/**
 * Contract options: backend. Extra options:
 *   vendorUrl  folder with maia3/ and ort/ (default app/vendor/)
 *   oppoElo    rating of the opponent the net imagines (default 1700)
 *   gpuTimeoutMs  longest wait for the WebGPU test on the first start
 *   open, store   replace the net and the memory of the picked backend, for tests
 */
export function createNetEngine(id, {
  backend = 'auto', vendorUrl = DEFAULT_VENDOR_URL, oppoElo = OPPO_ELO,
  open = inNode ? openNode : openWorker, gpuTimeoutMs = 8000, store = pageStore,
} = {}) {
  if (!ENGINES.some((e) => e.id === id && e.kind === 'human')) throw new Error(`unknown net engine: ${id}`);
  if (!BACKENDS.includes(backend)) throw new Error(`unknown backend: ${backend}`);

  // Test nets are never shared with real ones.
  const key = open === openNode || open === openWorker ? `${backend}|${vendorUrl}` : open;
  let entry = cores.get(key);
  if (!entry) {
    entry = { core: createCore({ backend, vendorUrl, open, gpuTimeoutMs, store }), users: 0 };
    cores.set(key, entry);
    const mine = entry;
    entry.core.ready.catch(() => { if (cores.get(key) === mine) cores.delete(key); }); // allow a new try
  }
  entry.users++;
  const { core } = entry;
  let disposed = false;

  return {
    id,
    ready: core.ready,
    get backend() { return core.backend; },
    /**
     * elo (optional) is the rating of the player to imitate, in place of level. The net answers sensibly from 400 to 2800.
     * priorMoves (optional) are the UCI moves from the start position, either one list for all
     * fens or one list per fen. A fen may be one move further than the list.
     */
    async policy(fens, { level = 0.5, elo, oppoElo: oppo = oppoElo, priorMoves } = {}) {
      if (disposed) throw new Error('engine is disposed');
      if (!fens.length) return [];
      return core.run(fens, { selfElo: Number.isFinite(elo) ? elo : eloForLevel(level), oppoElo: oppo, priorMoves });
    },
    /** Timings of the start-up backend test. */
    async benchmark() {
      await core.ready;
      return core.results.map((r) => ({ ...r }));
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      if (--entry.users) return;
      if (cores.get(key) === entry) cores.delete(key);
      await core.close();
    },
  };
}
