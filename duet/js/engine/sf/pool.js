// Pool of single-thread Stockfish workers. Same API in phone browsers and in Node. See docs/sf.md.

/** Jobs at this priority or above push a running lower job off its worker instead of waiting for it. */
export const URGENT = 100;
const BUILD = 'stockfish-17.1-lite-single-03e3232';
const isNode = typeof process !== 'undefined' && !!process.versions?.node;

/** Workers to use on this device. Leaves room for the camera, the net engine and the screen. */
export function defaultPoolSize(nav = globalThis.navigator) {
  const cores = nav?.hardwareConcurrency || 4;
  const mem = nav?.deviceMemory || 4; // not in Safari
  if (cores <= 2 || mem <= 1) return 1;
  if (cores < 6 || mem <= 3) return 2;
  return 3;
}

let assetsPromise = null;
/** Fetch and compile once, every worker shares the compiled module. */
function loadAssets(baseUrl) {
  return (assetsPromise ??= (isNode ? loadNode() : loadBrowser(baseUrl)).catch((e) => { assetsPromise = null; throw e; }));
}
async function loadNode() {
  const { readFile } = await import('node:fs/promises');
  const dirs = ['../../../vendor/stockfish/', '../../../../node_modules/stockfish/src/'];
  for (const d of dirs) {
    try {
      const u = (ext) => new URL(d + BUILD + ext, import.meta.url);
      const [src, bytes] = await Promise.all([readFile(u('.js'), 'utf8'), readFile(u('.wasm'))]);
      return { src, module: await WebAssembly.compile(bytes) };
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  throw new Error('Stockfish files not found, run npm install and npm run vendor');
}
async function loadBrowser(baseUrl) {
  const base = baseUrl || new URL('../../../vendor/stockfish/', import.meta.url).href;
  const get = async (ext) => {
    const r = await fetch(base + BUILD + ext);
    if (!r.ok) throw new Error(`Stockfish file ${BUILD}${ext} gave HTTP ${r.status}`);
    return r;
  };
  const compile = async () => {
    try { return await WebAssembly.compileStreaming(get('.wasm')); } catch {
      return WebAssembly.compile(await (await get('.wasm')).arrayBuffer()); // old browser or wrong MIME type
    }
  };
  const [src, module] = await Promise.all([get('.js').then((r) => r.text()), compile()]);
  return { src, module };
}

async function spawnWorker(onMessage, onError) {
  const url = new URL('./worker.js', import.meta.url);
  if (isNode) {
    const { Worker } = await import('node:worker_threads');
    const w = new Worker(url, { workerData: { sfPool: true } });
    w.on('message', onMessage); w.on('error', onError);
    return { post: (m) => w.postMessage(m), terminate: () => w.terminate() };
  }
  const w = new Worker(url); // classic on purpose, see worker.js
  w.onmessage = (e) => onMessage(e.data);
  w.onerror = (e) => { e.preventDefault?.(); onError(new Error(e.message || 'Stockfish worker failed to load')); };
  return { post: (m) => w.postMessage(m), terminate: () => w.terminate() };
}

const FEN = /^([pnbrqkPNBRQK1-8]+\/){7}[pnbrqkPNBRQK1-8]+ [wb] (-|[KQkq]+) (-|[a-h][36])( \d+ \d+)?$/;
/** Board as 64 characters, a8 first, '.' for empty. */
const cells = (fen) => fen.split(' ', 1)[0].replace(/\//g, '').replace(/\d/g, (n) => '.'.repeat(+n));

const checked = new Map();
/** checkFen with a memory. Callers ask about the same position at several depths. */
function checkFenOnce(fen) {
  let f = checked.get(fen);
  if (f === undefined) {
    f = checkFen(fen);
    if (checked.size >= 2048) checked.clear();
    checked.set(fen, f);
  }
  return f;
}

/** Refuse positions that no game can hold. Returns the position to send to the engine. */
export function checkFen(fen) {
  const board = FEN.test(fen) ? fen.split(' ', 1)[0] : '';
  const ranks = board.split('/');
  const ok = board && board.split('K').length === 2 && board.split('k').length === 2 &&
    !/p/i.test(ranks[0] + ranks[7]) &&
    ranks.every((r) => [...r].reduce((n, c) => n + (+c || 1), 0) === 8) &&
    board.replace(/[^A-Z]/g, '').length <= 16 && board.replace(/[^a-z]/g, '').length <= 16;
  if (!ok) throw new Error('Not a position Stockfish can search: ' + fen);
  // This build answers "no move, score 0" when a castling right has no king or rook at home. Drop such rights.
  const f = fen.split(' ');
  if (f[2] !== '-') {
    const b = cells(fen);
    const home = { K: [60, 'K', 63, 'R'], Q: [60, 'K', 56, 'R'], k: [4, 'k', 7, 'r'], q: [4, 'k', 0, 'r'] };
    f[2] = [...f[2]].filter((c) => b[home[c][0]] === home[c][1] && b[home[c][2]] === home[c][3]).join('') || '-';
  }
  return f.join(' ');
}

/** True when the side to move could take the king, so the position cannot be real (often a wrong turn or piece). */
export function kingCanBeTaken(fen) {
  const b = cells(fen), white = fen.split(' ')[1] === 'w';
  const k = b.indexOf(white ? 'k' : 'K'), kx = k % 8, ky = k >> 3;
  const at = (x, y) => (x < 0 || x > 7 || y < 0 || y > 7 ? '' : b[y * 8 + x]);
  const is = (c, set) => c && c !== '.' && (c < 'a') === white && set.includes(c.toLowerCase());
  for (const [x, y] of [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]]) if (is(at(kx + x, ky + y), 'n')) return true;
  for (const x of [-1, 1]) if (is(at(kx + x, ky + (white ? 1 : -1)), 'p')) return true;
  for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) {
    if (!x && !y) continue;
    for (let n = 1; ; n++) {
      const c = at(kx + x * n, ky + y * n);
      if (!c) break;
      if (is(c, (x && y ? 'bq' : 'rq') + (n === 1 ? 'k' : ''))) return true;
      if (c !== '.') break;
    }
  }
  return false;
}

/**
 * @param {{ size?: number, variant?: 'lite-single', hash?: number, baseUrl?: string, warmup?: boolean }} [opts]
 */
export function createSfPool(opts = {}) {
  if (opts.variant && opts.variant !== 'lite-single') throw new Error('Only the lite-single build is bundled');
  const size = Math.max(1, opts.size || defaultPoolSize());
  const hash = opts.hash || 16;
  const workers = Array.from({ length: size }, (_, i) => ({ i, port: null, up: false, jobs: [], newGame: false, fens: new Set(), starts: 0 }));
  /** Waiting jobs, highest priority first, first in first out inside one priority. */
  let queue = [];
  let nextId = 1, disposed = false;
  const st = { done: 0, cancelled: 0, preempted: 0, crashes: 0, nodes: 0, busyMs: 0, depth: {}, startupMs: 0 };
  const now = () => performance.now();

  // ---- queue ----
  function enqueue(job, front = false) {
    job.state = 'queued';
    let lo = 0, hi = queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (front ? queue[mid].priority > job.priority : queue[mid].priority >= job.priority) lo = mid + 1; else hi = mid;
    }
    queue.splice(lo, 0, job);
  }

  function send(w, job, preempt) {
    job.state = 'running';
    job.worker = w;
    w.jobs.push(job);
    const p = job.params;
    w.port.post({ t: 'run', preempt, job: { id: job.id, ...p, updates: !!job.onUpdate || !!job.onStart, newGame: w.newGame } });
    w.newGame = false;
    w.fens.add(p.fen);
    if (w.fens.size > 256) w.fens.delete(w.fens.values().next().value);
  }

  const level = (w) => w.jobs.reduce((m, j) => (j.cancelled ? m : Math.max(m, j.priority)), -Infinity);

  function dispatch() {
    if (disposed) return;
    for (let k = 0; k < queue.length;) {
      const job = queue[k];
      let best = null;
      for (const w of workers) {
        if (!w.up || (job.pin !== undefined && job.pin !== w.i)) continue;
        const lv = w.jobs.length ? level(w) : null;
        // free worker first, then for an urgent job the one doing the least important work
        const rank = lv === null ? -Infinity : job.priority >= URGENT && lv < job.priority ? lv : null;
        if (rank === null) continue;
        // A worker whose only job was just cancelled is free in a millisecond. An urgent job waits for that
        // one (cost 0.5, no push needed) and leaves live work on the other workers alone.
        const cost = [!w.jobs.length ? 0 : lv === -Infinity ? 0.5 : 1, w.fens.has(job.params.fen) ? 0 : 1, rank];
        if (!best || cost[0] < best.cost[0] || (cost[0] === best.cost[0] && (cost[1] < best.cost[1] || (cost[1] === best.cost[1] && cost[2] < best.cost[2])))) best = { w, cost };
      }
      if (best) { queue.splice(k, 1); send(best.w, job, best.cost[0] === 1); } else if (job.pin !== undefined) k++; else return;
    }
  }

  // ---- results ----
  function settle(job, m) {
    if (job.state === 'settled') return;
    job.state = 'settled';
    const r = { fen: job.fen, depth: m.depth, lines: m.lines, ms: m.ms, nodes: m.nodes };
    if (m.terminal) r.terminal = m.terminal === 'stalemate' && kingCanBeTaken(r.fen) ? 'illegal' : m.terminal;
    if (job.cancelled) { r.cancelled = true; st.cancelled++; }
    job.resolve(r);
  }

  function onMessage(w, m) {
    if (m.t === 'ready') { w.up = true; w.readyMs = m.ms; w.onReady(); return; }
    if (m.t === 'fatal') { crash(w, new Error(m.message)); return; }
    const job = w.jobs.find((j) => j.id === m.id);
    if (!job) return;
    if (m.t === 'started') { job.onStart?.(); return; }
    if (m.t === 'update') {
      if (job.cancelled) return;
      try { job.onUpdate?.({ fen: job.fen, depth: m.depth, lines: m.lines }); } catch (e) { console.error(e); }
      return;
    }
    w.jobs.splice(w.jobs.indexOf(job), 1);
    if (m.t === 'yielded') {
      if (job.cancelled) settle(job, { depth: 0, lines: [], ms: 0, nodes: 0 });
      else { st.preempted++; enqueue(job, true); }
    } else {
      st.nodes += m.nodes; st.busyMs += m.ms;
      if (!m.stopped && job.pin === undefined) {
        st.done++;
        if (job.params.depth) {
          const key = `d${job.params.depth}/pv${job.params.multipv}`;
          const a = (st.depth[key] ??= { n: 0, ms: 0 });
          a.n++; a.ms += m.ms;
        }
      }
      settle(job, m);
    }
    dispatch();
  }

  // ---- workers ----
  async function start(w) {
    const assets = await loadAssets(opts.baseUrl);
    if (disposed) return;
    w.starts++;
    await new Promise((resolve, reject) => {
      w.onReady = resolve;
      w.onFail = reject;
      spawnWorker((m) => w.port && onMessage(w, m), (e) => crash(w, e)).then((port) => {
        if (disposed) { port.terminate(); return; }
        w.port = port;
        port.post({ t: 'init', src: assets.src, module: assets.module, hash });
      }, reject);
    });
    if (opts.warmup !== false) {
      // Lets the browser finish optimising the code. Anything real pushes in front of it or, when urgent, stops it.
      for (const fen of WARM) analyseJob({ fen, multipv: 3, depth: 9 }, -1e9, { pin: w.i });
    }
    dispatch();
  }

  function crash(w, err) {
    if (disposed) return;
    st.crashes++;
    w.port?.terminate();
    const wasUp = w.up;
    w.port = null; w.up = false; w.fens.clear();
    for (const j of w.jobs.splice(0)) {
      if (j.cancelled) settle(j, { depth: 0, lines: [], ms: 0, nodes: 0 });
      else if (j.retried) { j.state = 'settled'; j.reject(err); } else { j.retried = true; enqueue(j, true); }
    }
    if (!wasUp) { w.onFail?.(err); return; }
    if (w.starts < 6) startSafe(w); else if (!workers.some((x) => x.up)) failAll(err);
    dispatch();
  }
  function failAll(err) { for (const j of queue.splice(0)) { j.state = 'settled'; j.reject(err); } }
  async function startSafe(w) {
    for (let n = 0; n < 3; n++) {
      try { await start(w); return; } catch (e) { w.port?.terminate(); w.port = null; w.lastError = e; if (disposed) return; }
    }
    throw w.lastError;
  }

  const t0 = now();
  const ready = startSafe(workers[0]).then(() => { st.startupMs = now() - t0; });
  // One after another. The first is usable at once and phones do not see a memory spike.
  const allReady = ready.then(async () => { for (const w of workers.slice(1)) { try { await startSafe(w); } catch (e) { console.warn('Stockfish worker did not start', e); } } });
  ready.catch((e) => failAll(e));
  allReady.catch(() => {});

  // ---- api ----
  function analyseJob(params, priority, extra = {}) {
    const job = { id: nextId++, params, fen: params.fen, priority, cancelled: false, retried: false, worker: null, ...extra };
    job.promise = new Promise((res, rej) => { job.resolve = res; job.reject = rej; });
    enqueue(job);
    dispatch();
    return job;
  }

  function cancelJob(job) {
    if (job.state === 'settled' || job.cancelled) return;
    job.cancelled = true;
    if (job.state === 'queued') {
      queue.splice(queue.indexOf(job), 1);
      settle(job, { depth: 0, lines: [], ms: 0, nodes: 0 });
    } else job.worker.port?.post({ t: 'cancel', id: job.id });
  }

  function analyse(fen, o = {}) {
    if (disposed) throw new Error('pool is closed');
    const params = { fen: checkFenOnce(fen), multipv: Math.max(1, o.multipv || 1), depth: o.depth, movetime: o.movetime, nodes: o.nodes, searchmoves: o.searchmoves, updateFrom: o.updateFrom, pvMax: o.pvMax };
    const job = analyseJob(params, o.priority ?? 0, { fen, onUpdate: o.onUpdate, onStart: o.onStart, tag: o.tag });
    return {
      id: job.id, fen, tag: o.tag, promise: job.promise,
      get priority() { return job.priority; },
      get state() { return job.state; },
      cancel: () => cancelJob(job),
      /** Move a waiting job up or down, for example when the bot just played into it. */
      setPriority(p) {
        if (job.priority === p) return;
        job.priority = p;
        if (job.state === 'queued') { queue.splice(queue.indexOf(job), 1); enqueue(job); dispatch(); }
      },
    };
  }

  /** Score of each given move, in the order given. A move that is not legal gets { uci, illegal: true }. */
  function evaluateMoves(fen, moves, o = {}) {
    const uniq = [...new Set(moves)];
    if (!uniq.length) return { promise: Promise.resolve([]), cancel() {}, setPriority() {} };
    const job = analyse(fen, { depth: 10, ...o, multipv: uniq.length, searchmoves: uniq });
    const promise = job.promise.then((r) => {
      const by = new Map(r.lines.map((l) => [l.uci, l]));
      return Object.assign(moves.map((uci) => by.get(uci) || (r.cancelled ? { uci, cancelled: true } : { uci, illegal: true })), { depth: r.depth, cancelled: !!r.cancelled });
    });
    return { id: job.id, promise, cancel: job.cancel, setPriority: job.setPriority };
  }

  return {
    ready, allReady, size, analyse, evaluateMoves,
    /** Jobs at this priority or above push lower ones aside. Same as the exported URGENT. */
    urgent: URGENT,
    /** Cancel every job, or those the filter picks. filter gets { id, fen, priority, tag, state }. */
    cancelAll(filter) {
      const all = [...queue, ...workers.flatMap((w) => w.jobs)].filter((j) => j.pin === undefined);
      for (const j of all) if (!filter || filter({ id: j.id, fen: j.fen, priority: j.priority, tag: j.tag, state: j.state })) cancelJob(j);
    },
    /** Call at the start of a new game only. Clears the hash of each worker before its next search. */
    newGame() { for (const w of workers) { w.newGame = true; w.fens.clear(); } },
    stats() {
      const avgMs = {};
      for (const [k, a] of Object.entries(st.depth)) avgMs[k] = { jobs: a.n, ms: +(a.ms / a.n).toFixed(2) };
      return {
        size, workersUp: workers.filter((w) => w.up).length, startupMs: st.startupMs,
        jobsDone: st.done, cancelled: st.cancelled, preempted: st.preempted, crashes: st.crashes,
        queued: queue.length, running: workers.reduce((n, w) => n + w.jobs.length, 0),
        nps: st.busyMs ? Math.round((st.nodes / st.busyMs) * 1000) : 0, // per worker
        timeToDepth: avgMs,
      };
    },
    dispose() {
      disposed = true;
      for (const j of [...queue.splice(0), ...workers.flatMap((w) => w.jobs.splice(0))]) { j.cancelled = true; settle(j, { depth: 0, lines: [], ms: 0, nodes: 0 }); }
      return Promise.all(workers.map((w) => w.port?.terminate()));
    },
  };
}

const WARM = [
  'r1bqk2r/pp2bppp/2n1pn2/2pp4/3P1B2/2PBPN2/PP1N1PPP/R2QK2R w KQkq - 0 8',
  '8/5pk1/3r2p1/1p5p/1P2R2P/6P1/5PK1/8 w - - 0 40',
];
