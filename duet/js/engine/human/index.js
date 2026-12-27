// Engines that pick moves the way people do, with neural networks. Contract: docs/DESIGN.md, details: docs/human.md.
import { RATINGS, levelToNet, levelToRating } from './nets.js';

const isNode = typeof process !== 'undefined' && !!process.versions?.node;

export function listEngines() {
  return [{ id: 'maia', name: 'Maia', kind: 'human', hasLevels: true, license: 'GPL-3.0' }];
}

export { levelToRating };

/**
 * @param {string} id  from listEngines()
 * @param {object} [o]
 * @param {'auto'|'wasm'|'webgpu'} [o.backend]
 * @param {number} [o.level]     level to make ready first
 * @param {boolean} [o.worker]   false runs it on the calling thread (always so in Node)
 * @param {string} [o.modelsUrl] folder of the network files, app/models/ by default
 */
export function createNetEngine(id = 'maia', { backend = 'auto', level = 0.6, worker = !isNode, modelsUrl } = {}) {
  if (!listEngines().some((e) => e.id === id)) throw new Error(`unknown engine ${id}`);
  let state = { backend: null };
  let settledNow;
  const settled = new Promise((r) => { settledNow = r; });
  let port = null; // { call(name, ...args) }
  let dead = false;
  let game = null;

  const options = { backend, modelsUrl: modelsUrl && new URL(modelsUrl, globalThis.location?.href ?? import.meta.url).href };
  const first = levelToNet(level);

  async function direct() {
    const { createCore } = await import('./core.js');
    const core = createCore({ ...options, onChange: (i) => { state = i; } });
    await core.start(first);
    core.settle().catch(() => {}).then(() => { state = core.info(); settledNow(state); });
    return { call: async (name, ...args) => core[name](...args), stop: () => core.dispose() };
  }

  function threaded() {
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module', name: 'maia' });
      const open = new Map();
      let n = 0;
      let alive = false;
      const fail = (e) => {
        clearTimeout(timer);
        for (const c of open.values()) c.reject(e);
        open.clear();
        w.terminate();
        reject(e);
      };
      const timer = setTimeout(() => { if (!alive) fail(new Error('the worker did not start')); }, 8000);
      w.onerror = (e) => { e.preventDefault?.(); fail(new Error(e.message || 'the worker failed')); };
      const call = (name, ...args) => new Promise((ok, no) => { open.set(++n, { resolve: ok, reject: no }); w.postMessage({ id: n, call: name, args }); });
      w.onmessage = ({ data }) => {
        if (data.hello) {
          alive = true;
          clearTimeout(timer);
          call('start', options, first).then((i) => { state = i; resolve({ call, stop: () => w.terminate() }); }, fail);
          return;
        }
        if (data.info) { state = data.info; return; }
        if ('settled' in data) { if (data.settled) state = data.settled; settledNow(state); return; }
        const c = open.get(data.id);
        if (!c) return;
        open.delete(data.id);
        if (data.error) c.reject(new Error(data.error)); else c.resolve(data.ok);
      };
    });
  }

  const ready = (async () => {
    if (worker && typeof Worker === 'function') {
      // An old browser or a service worker hiccup must not cost the engine, only the extra thread.
      try { port = await threaded(); } catch (e) { if (dead) throw e; port = await direct(); }
    } else port = await direct();
    if (dead) port.stop();
    else if (game) port.call('setGame', game).catch(() => {});
    return engine;
  })();
  ready.catch(() => {});

  const engine = {
    id,
    ready,
    /** Resolves when the graphics chip was tried and every network file is here. */
    settled,
    /** 'wasm', 'webgpu' or 'wasm+webgpu' (small batches on the processor, big ones on the graphics chip) */
    get backend() { return state.backend; },
    /** Positions per call that keep the wait for the next call short. The engine takes any number. */
    maxBatch: 16,
    levelKey: (l) => RATINGS[levelToNet(l)],
    info: () => state,
    /**
     * @param {(string | { fen: string, history?: string[] })[]} fens  history is earlier positions, oldest first
     * @param {{ level?: number, history?: string[] }} [o]
     * @returns {Promise<{ uci: string, p: number }[][]>} legal moves, most likely first. No legal move gives []
     */
    async policy(fens, { level: l = level, history = null } = {}) {
      if (!port) await ready;
      if (dead) throw new Error('the engine was closed');
      const res = await port.call('policy', fens, levelToNet(l), history);
      if (Array.isArray(res)) return res;
      let at = 0;
      return res.moves.map((s) => (s ? s.split(' ').map((uci) => ({ uci, p: res.p[at++] })) : []));
    },
    /**
     * Tells the engine the game so far (FENs, oldest first, the position on the board last). Call it before
     * brain.setPosition. The networks guess better when they know the last moves. Without it everything still works.
     */
    setGame(fens) {
      game = fens.slice(-16);
      port?.call('setGame', game).catch(() => {});
    },
    /** Makes the network of a level ready before it is needed. */
    async setLevel(l) { await ready; await port.call('select', levelToNet(l)); },
    async benchmark(rounds) { await ready; return port.call('benchmark', rounds); },
    dispose() { dead = true; port?.stop(); },
  };
  return engine;
}
