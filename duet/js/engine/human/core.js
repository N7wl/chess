// The part that does the work: network files, the runners and the queue. Lives in worker.js, or on the page and in Node directly.
import { encodePlanes, legalIndexes, rank, INPUT_SIZE } from './lc0-code.js';
import { RATINGS, fileOf, loadOrder } from './nets.js';
import { readNet } from './onnx-weights.js';
import { createPast } from './past.js';
import { createWasmRunner } from './wasm-net.js';
import { createWebgpuRunner } from './webgpu-net.js';

const isNode = typeof process !== 'undefined' && !!process.versions?.node;
const RUN = 32; // positions in one run at most
const PACKED = 3; // networks kept ready to run (about 9 MB each), the others stay as files in memory (1.2 MB each)
/** Positions for warm-up and benchmark, 20 to 45 legal moves each. */
const WARM = [
  'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/3P1N2/PPP2PPP/RNBQK2R w KQkq - 1 5',
  'r2q1rk1/pp2bppp/2n1bn2/3p4/3N4/1BN1B3/PPP2PPP/R2Q1RK1 b - - 4 11',
  '2r2rk1/1p1bqppp/p2p1n2/4p3/4P3/1PN2P2/P1PQ2PP/2KR1B1R w - - 0 16',
  '8/5pk1/6p1/1r5p/4R2P/5PP1/6K1/8 w - - 3 44',
];
const now = () => performance.now();
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function readFile(url) {
  if (isNode && url.protocol === 'file:') return (await import('node:fs/promises')).readFile(url);
  for (let tries = 0; ; tries++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${url.pathname} answered ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) { if (tries >= 2) throw e; await sleep(300 * 4 ** tries); }
  }
}

export function createCore({ backend = 'auto', modelsUrl, kernel, onChange = () => {} } = {}) {
  const models = new URL(modelsUrl ?? '../../../models/', import.meta.url);
  const files = new Map(); // net -> promise of the bytes
  const speed = { wasm: {}, webgpu: {} }; // batch size -> ms
  let wasm = null;
  let gpu = null;
  let gpuError = null;
  let current = 0;
  let policyMap = null; // policy place (0..1857) -> output plane * 64 + square, the same in every network
  let dead = false;
  const past = createPast();
  let tail = Promise.resolve();
  let lastUse = 0;
  let waiting = 0;

  /** Runs jobs one after the other, they share the buffers of the runner. */
  const queue = (job) => { const r = tail.then(job); tail = r.catch(() => {}); return r; };
  const bytes = (i) => {
    let f = files.get(i);
    if (!f) { f = readFile(new URL(fileOf(i), models)); files.set(i, f); f.catch(() => files.delete(i)); }
    return f;
  };
  /** Makes a network ready to run in every runner in use. */
  async function pack(i) {
    const want = [wasm, gpu].filter((r) => r && !r.has(i));
    if (!want.length) return;
    const net = readNet(await bytes(i));
    for (const r of want) await r.load(i, net);
  }

  async function runOn(r, net, items) {
    const x = r.input(items.length, INPUT_SIZE);
    items.forEach((it, i) => encodePlanes(it.fen, x, i * INPUT_SIZE, it.history));
    const counts = items.map((it) => it.legal.moves.length);
    const wanted = [];
    for (const it of items) for (const k of it.legal.index) wanted.push(policyMap[k]);
    const scores = await r.run(net, counts, wanted);
    let at = 0;
    return items.map((it, i) => { const m = rank(it.legal.moves, scores, at); at += counts[i]; return m; });
  }
  /** The runner for a batch of n. The graphics chip must be clearly faster, it also has the camera picture to do. */
  function runnerFor(n) {
    if (!gpu) return wasm;
    if (backend === 'webgpu' || !wasm) return gpu;
    const near = n <= 3 ? 1 : n <= 15 ? 8 : 32;
    return speed.webgpu[near] * 1.3 < speed.wasm[near] ? gpu : wasm;
  }
  const backendName = () => {
    const used = new Set([1, 8, 32].map((n) => runnerFor(n)?.kind));
    return [...used].sort().join('+');
  };

  /** Best ms per batch size. Stops at the first size that is far slower than limit, a weak graphics chip could take seconds. */
  async function time(r, net, rounds, limit = null) {
    const items = Array.from({ length: RUN }, (_, i) => ({ fen: WARM[i % WARM.length], legal: legalIndexes(WARM[i % WARM.length]) }));
    const out = { 1: Infinity, 8: Infinity, [RUN]: Infinity };
    await runOn(r, net, items.slice(0, 1));
    for (const n of [1, 8, RUN]) {
      let best = Infinity;
      for (let k = 0; k < rounds; k++) { const t = now(); await runOn(r, net, items.slice(0, n)); best = Math.min(best, now() - t); }
      out[n] = best;
      if (limit && n > 1 && best > limit[n] * 3) break;
    }
    return out;
  }

  async function start(net) {
    current = net;
    const first = bytes(net);
    if (backend !== 'webgpu') {
      wasm = await createWasmRunner((f) => readFile(new URL(f, import.meta.url)), { maxBatch: RUN, slots: PACKED, file: kernel });
    } else await startGpu();
    policyMap = readNet(await first).map;
    await pack(net);
    const r = wasm ?? gpu;
    speed[r.kind] = await time(r, net, 3);
    onChange(info());
  }

  async function startGpu() {
    try {
      gpu = await createWebgpuRunner({ maxBatch: RUN, slots: PACKED });
    } catch (e) { gpuError = e.message; if (backend === 'webgpu') throw e; }
  }

  /** After the start: look at the graphics chip, make the neighbours ready, fetch the other files. */
  async function settle() {
    if (dead) return;
    if (backend === 'auto' && globalThis.navigator?.gpu) {
      await startGpu();
      if (gpu) {
        await queue(async () => {
          try {
            await pack(current);
            speed.webgpu = await time(gpu, current, 3, speed.wasm);
            // Neither faster nor needed, so give the memory back.
            if (wasm && [1, 8, RUN].every((n) => runnerFor(n) === wasm)) { gpu.dispose(); gpu = null; }
          } catch (e) { gpuError = e.message; gpu?.dispose(); gpu = null; }
        });
        onChange(info());
      }
    }
    await neighbours();
    for (const i of loadOrder(current)) { if (dead) return; await bytes(i).catch(() => {}); }
    onChange(info());
  }

  async function neighbours() {
    const from = current;
    for (const i of loadOrder(from).filter((k) => Math.abs(k - from) === 1).slice(0, PACKED - 1)) {
      await bytes(i).catch(() => {});
      while (!dead && (waiting || now() - lastUse < 60)) await sleep(20);
      if (dead || current !== from) return;
      await queue(() => pack(i)).catch(() => {});
    }
  }

  function select(net) {
    if (net === current || dead) return;
    current = net;
    setTimeout(() => { if (!dead) neighbours(); }, 150);
  }

  /** @param {(string | { fen: string, history?: string[] })[]} list */
  async function policy(list, net, history = null) {
    waiting++;
    try {
      return await queue(async () => {
        select(net);
        const out = new Array(list.length).fill(null);
        const items = [];
        list.forEach((x, at) => {
          const fen = typeof x === 'string' ? x : x.fen;
          try {
            const legal = legalIndexes(fen);
            if (legal.moves.length) items.push({ at, fen, history: (typeof x === 'string' ? null : x.history) ?? history ?? past.of(fen), legal });
          } catch { /* not a position, no moves */ }
          out[at] = [];
        });
        await pack(net);
        for (let i = 0; i < items.length; i += RUN) {
          const part = items.slice(i, i + RUN);
          const r = runnerFor(part.length);
          let res;
          try { res = await runOn(r, net, part); } catch (e) {
            if (r !== gpu || !wasm) throw e;
            gpuError = e.message; // the chip went away, go on without it
            gpu = null;
            onChange(info());
            res = await runOn(wasm, net, part);
          }
          part.forEach((it, k) => { out[it.at] = res[k]; });
        }
        return out;
      });
    } finally { waiting--; lastUse = now(); }
  }

  /** ms for 1, 8 and 32 positions on everything that runs here. */
  async function benchmark(rounds = 10) {
    const list = [];
    const all = [];
    if (backend !== 'webgpu') all.push(...['net-fma.wasm', 'net.wasm'].map((file) => [file, () => createWasmRunner((f) => readFile(new URL(f, import.meta.url)), { maxBatch: RUN, slots: 1, file })]));
    if (backend !== 'wasm' && globalThis.navigator?.gpu) all.push(['webgpu', () => createWebgpuRunner({ maxBatch: RUN, slots: 1 })]);
    for (const [name, open] of all) {
      try {
        const r = await open();
        await r.load(current, readNet(await bytes(current)));
        const ms = await queue(() => time(r, current, r.kind === 'webgpu' ? Math.min(rounds, 5) : rounds, r.kind === 'webgpu' ? speed.wasm : null));
        list.push({ backend: r.kind, file: name, ms1: ms[1], ms8: ms[8], ms32: ms[RUN], msPerPosition: ms[RUN] / RUN });
        r.dispose();
      } catch (e) { list.push({ backend: name === 'webgpu' ? name : 'wasm', file: name, error: e.message }); }
    }
    return list.sort((a, b) => (a.ms32 ?? 1e9) - (b.ms32 ?? 1e9));
  }

  const info = () => ({ backend: backendName(), kernel: wasm?.file, gpu: gpu?.file, gpuError, speed, net: RATINGS[current], files: files.size, memory: wasm?.memory() ?? 0 });
  return {
    start, settle, policy, benchmark, info,
    setGame: (fens) => { past.set(fens); },
    select: (n) => queue(async () => { select(n); await pack(n); }),
    dispose() { dead = true; wasm?.dispose(); gpu?.dispose(); wasm = gpu = null; files.clear(); },
  };
}
