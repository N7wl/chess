// A pool of warm engine workers that speak UCI text. createSfPool is Stockfish, the checker.
// createUciPool is the same pool for any UCI worker (docs/ENGINES.md), with the engine's own options.
//
// Priority: a bigger number runs first, equal numbers run in the order they came. Default 0.
// A waiting job whose priority is higher by PREEMPT_GAP or more stops the lowest running one, which goes back in the queue
// and starts again later. Its promise stays open.
// Only the single-thread builds run on GitHub Pages (no cross-origin isolation). They look for `stop`
// about every 40 ms, on a slow CPU too, so a stopped worker is free again after 25 ms on average.
// The app ships the 'lite' build only.
// A cancelled job rejects with an error whose name is 'AbortError'. Callers may ignore that promise safely.

import { parseLine, parseOption, goCommand, createCollector, isUciMove } from './uci.js';

// Stopping a search wastes its work and about 25 ms, so a small difference only orders the queue.
const PREEMPT_GAP = 5;

const VARIANTS = {
  lite: 'stockfish-17.1-lite-single-03e3232.js',
  full: 'stockfish-17.1-single-a496a04.js',
};

export const defaultWorkerUrl = (variant = 'lite') => {
  if (!VARIANTS[variant]) throw new Error(`unknown Stockfish variant ${variant}`);
  return new URL(`../../../vendor/stockfish/${VARIANTS[variant]}`, import.meta.url).href;
};

// Two is right for a phone. It has only a few fast cores, and the camera and the net need some of them.
const defaultSize = () => ((globalThis.navigator?.hardwareConcurrency ?? 4) >= 4 ? 2 : 1);

function abortError(text) {
  const e = new Error(text);
  e.name = 'AbortError';
  return e;
}

export function createSfPool({
  size = defaultSize(),
  variant = 'lite',
  workerUrl,
  hash = 16,
  ...rest
} = {}) {
  // Stockfish gets the same two lines on every start, whatever it printed.
  return createUciPool({
    name: 'Stockfish', size, workerUrl: workerUrl ?? defaultWorkerUrl(variant),
    setup: () => [['Threads', '1'], ['Hash', String(hash)]], withBest: false, ...rest,
  });
}

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

/**
 * Any UCI worker. Extra options compared with the Stockfish pool:
 *   name        for messages
 *   options     { Name: value } pairs, sent after uciok when the engine has such an option (or printed none at all)
 *   multipv     false for an engine without MultiPV: it is never set and every job gives one line
 *   searchmoves false for an engine that does not know `go searchmoves`: it is never sent
 *   workerType  'module' for a module worker
 *   stop        false for an engine that cannot hear `stop` while it searches. A search that must be dropped is
 *               then waited for when it is nearly over, and otherwise the worker is ended and a new one started
 *   restartMs   how long a new worker takes until it is measured (the pool measures it on every start)
 * pool.options is what the engine printed (lower case name -> { name, type, default, min, max }).
 * pool.setOptions({ Name: value }) changes options later, each worker gets them before its next search.
 * A result also carries `best`, the move of the bestmove line (null when the engine gave none).
 */
export function createUciPool({
  name = 'engine',
  size = 1,
  workerUrl,
  workerType = 'classic',
  workerFactory = (url) => (workerType === 'module' ? new Worker(url, { type: 'module' }) : new Worker(url)),
  options = {},
  multipv: hasMultipv = true,
  searchmoves: hasSearchmoves = true,
  stop: canStop = true,
  restartMs = 150,
  setup = null,
  withBest = true,
  loadTimeoutMs = 60000,
  stopTimeoutMs = 2000,
  maxRestarts = 3,
} = {}) {
  if (typeof workerUrl !== 'string' || !workerUrl) throw new TypeError(`${name} has no worker`);
  const url = workerUrl;
  const advertised = new Map();
  let late = {}; // options changed after the start
  let lateVersion = 0;
  const slots = [];
  const queue = []; // sorted, next job first
  let nextId = 1;
  let disposed = false;
  let readySettled = false;
  let resolveReady, rejectReady;
  const ready = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
  ready.catch(() => {});
  const count = { completed: 0, cancelled: 0, failed: 0, preempted: 0, restarts: 0, replaced: 0, searchMs: 0 };
  let loadMs = null; // how long the last start of a worker took, from new Worker to readyok

  // ---- workers. state: loading | idle | busy | stopping | dead

  function spawn(slot) {
    slot.state = 'loading';
    slot.job = null;
    slot.multipv = 1;
    slot.spawnedAt = performance.now();
    let worker;
    try { worker = workerFactory(url, slot.index); } catch (err) { slot.worker = null; return fail(slot, err); }
    slot.worker = worker;
    // Messages from a replaced worker are ignored.
    worker.onmessage = (e) => {
      if (slot.worker !== worker) return;
      const data = typeof e === 'string' ? e : e.data;
      if (typeof data !== 'string') return;
      for (const line of data.split('\n')) if (line && slot.worker === worker) onLine(slot, line);
    };
    worker.onerror = (e) => {
      e?.preventDefault?.();
      if (slot.worker === worker) fail(slot, new Error(e?.message || `${name} worker error`));
    };
    slot.timer = setTimeout(() => fail(slot, new Error(`${name} did not load in time`)), loadTimeoutMs);
    send(slot, 'uci');
  }

  const send = (slot, text) => slot.worker.postMessage(text);

  function onLine(slot, line) {
    const msg = parseLine(line);
    if (msg.type === 'info') {
      if (slot.state !== 'busy') return;
      const update = slot.collector.push(msg);
      if (update) report(slot.job, update);
    } else if (msg.type === 'bestmove') {
      if (slot.state === 'busy') finish(slot, msg.best);
      else if (slot.state === 'stopping') { release(slot); pump(); }
    } else if (msg.type === 'uciok' && slot.state === 'loading') {
      for (const [k, v] of startOptions()) send(slot, `setoption name ${k} value ${v}`);
      slot.optVersion = lateVersion;
      send(slot, 'ucinewgame');
      send(slot, 'isready');
    } else if (msg.type === 'other' && slot.state === 'loading') {
      const o = parseOption(msg.text);
      if (o) advertised.set(o.name.toLowerCase(), o);
    } else if (msg.type === 'readyok' && slot.state === 'loading') {
      slot.restarts = 0; // only failed loads in a row use up the restarts
      // The very first start also downloads and compiles, later ones are the real price of a restart.
      const took = performance.now() - slot.spawnedAt;
      loadMs = slot.started ? took : Math.min(took, restartMs);
      slot.started = true;
      release(slot);
      settleReady();
      pump();
    }
  }

  // Only options the engine has are sent. An engine that printed no option list gets all of them.
  const known = (k) => !advertised.size || advertised.has(k.toLowerCase());
  function startOptions() {
    if (setup) return [...setup(), ...Object.entries(late)];
    const pairs = new Map();
    const given = { ...options, ...late };
    // A small hash, unless the entry says otherwise. Threads is left alone: the builds are single-thread, and
    // Stockfish 10 from npm stops answering for good when it is told `Threads 1`.
    if (advertised.has('hash') && !Object.keys(given).some((g) => sameName(g, 'Hash'))) pairs.set('Hash', '16');
    for (const [k, v] of Object.entries(given)) if (known(k) && !sameName(k, 'MultiPV')) pairs.set(k, String(v));
    // A value the engine already has is not sent at all.
    for (const [k, v] of [...pairs]) if (advertised.get(k.toLowerCase())?.default === v && !(k in late)) pairs.delete(k);
    return [...pairs];
  }

  function setOptions(pairs) {
    let changed = false;
    for (const [k, v] of Object.entries(pairs ?? {})) {
      const text = String(v);
      if (/[\r\n]/.test(k + text) || !known(k) || late[k] === text) continue;
      late = { ...late, [k]: text };
      changed = true;
    }
    if (changed) lateVersion++;
    return changed;
  }

  function release(slot) {
    clearTimeout(slot.timer);
    slot.state = 'idle';
    slot.job = null;
    slot.collector = null;
  }

  function fail(slot, err) {
    clearTimeout(slot.timer);
    const job = slot.state === 'busy' ? slot.job : null;
    const worker = slot.worker;
    slot.worker = null;
    slot.job = null;
    slot.state = 'dead';
    try { worker?.terminate(); } catch { /* already gone */ }
    if (disposed) return;
    if (job) {
      // One retry, so a position that crashes the engine cannot loop.
      if (job.crashes++ < 1) enqueue(job);
      else settle(job, 'failed', err);
    }
    if (slot.restarts < maxRestarts) {
      slot.restarts++;
      count.restarts++;
      spawn(slot);
    } else {
      settleReady(err);
      if (slots.every((s) => s.state === 'dead')) for (const j of queue.splice(0)) settle(j, 'failed', err);
    }
    pump();
  }

  // Ready means every worker has loaded or given up, and at least one works.
  function settleReady(err) {
    if (readySettled || slots.length < size || slots.some((s) => s.state === 'loading')) return;
    readySettled = true;
    if (slots.every((s) => s.state === 'dead')) rejectReady(err);
    else resolveReady();
  }

  // ---- jobs

  function enqueue(job) {
    job.status = 'queued';
    let i = queue.length;
    while (i > 0 && (queue[i - 1].priority < job.priority
      || (queue[i - 1].priority === job.priority && queue[i - 1].id > job.id))) i--;
    queue.splice(i, 0, job);
  }

  function pump() {
    if (disposed) return;
    for (const slot of slots) {
      if (!queue.length) return;
      if (slot.state === 'idle') start(slot, queue.shift());
    }
    // Workers that are already stopping will take the first waiting jobs.
    const stopping = slots.filter((s) => s.state === 'stopping').length;
    for (const job of queue.slice(stopping)) {
      let victim = null;
      for (const s of slots) {
        if (s.state !== 'busy' || s.job.priority + PREEMPT_GAP > job.priority) continue;
        if (!victim || s.job.priority < victim.job.priority
          || (s.job.priority === victim.job.priority && s.startedAt > victim.startedAt)) victim = s;
      }
      if (!victim) return;
      const low = victim.job;
      count.preempted++;
      stop(victim);
      enqueue(low);
    }
  }

  function start(slot, job) {
    slot.state = 'busy';
    slot.job = job;
    slot.startedAt = performance.now();
    slot.collector = createCollector(job.opts);
    job.status = 'running';
    if (slot.optVersion !== lateVersion) {
      for (const [k, v] of Object.entries(late)) send(slot, `setoption name ${k} value ${v}`);
      slot.optVersion = lateVersion;
    }
    if (hasMultipv && slot.multipv !== job.opts.multipv) {
      send(slot, `setoption name MultiPV value ${job.opts.multipv}`);
      slot.multipv = job.opts.multipv;
    }
    send(slot, `position fen ${job.fen}`);
    send(slot, goCommand(job.opts));
  }

  // The worker is only used again after the bestmove of the stopped search.
  // An engine that cannot hear `stop` while it searches still ends at its movetime, so that long is allowed on top.
  function stop(slot) {
    const extra = slot.job?.opts.movetime ?? 0;
    if (!canStop) {
      // Waiting is quicker than a new worker when the search is nearly over. Otherwise the worker is replaced.
      const left = (slot.job?.opts.movetime ?? Infinity) - (performance.now() - slot.startedAt);
      if (left > (loadMs ?? restartMs)) { replace(slot); return; }
    }
    slot.state = 'stopping';
    slot.job = null;
    slot.timer = setTimeout(() => fail(slot, new Error(`${name} did not stop`)), stopTimeoutMs + extra);
    if (canStop) send(slot, 'stop');
  }

  // End the worker in the middle of a search and start a fresh one. This is not a failure.
  function replace(slot) {
    clearTimeout(slot.timer);
    const worker = slot.worker;
    slot.worker = null;
    slot.job = null;
    slot.collector = null;
    try { worker?.terminate(); } catch { /* already gone */ }
    count.replaced++;
    spawn(slot);
  }

  function report(job, update) {
    // A job that was pre-empted starts from depth 1 again. Do not go backwards.
    if (update.depth <= job.reported) return;
    job.reported = update.depth;
    try { job.opts.onUpdate?.({ fen: job.fen, ...update }); } catch (err) { console.error(err); }
  }

  function finish(slot, best) {
    const { job, collector } = slot;
    count.searchMs += performance.now() - slot.startedAt;
    release(slot);
    settle(job, 'completed', { fen: job.fen, ...collector.result(), ...(withBest ? { best: isUciMove(best) ? best : null } : null) });
    pump();
  }

  function settle(job, status, value) {
    job.status = status;
    count[status]++;
    if (status === 'completed') job.resolve(value); else job.reject(value);
  }

  function cancel(job) {
    if (job.status !== 'queued' && job.status !== 'running') return false;
    if (job.status === 'queued') queue.splice(queue.indexOf(job), 1);
    else stop(slots.find((s) => s.job === job));
    settle(job, 'cancelled', abortError('analysis cancelled'));
    return true;
  }

  function analyse(fen, opts = {}) {
    // A line break would let a bad string run extra engine commands.
    if (typeof fen !== 'string' || !fen.trim() || /[\r\n]/.test(fen)) throw new TypeError('analyse needs a FEN string');
    const job = {
      id: nextId++, fen, priority: opts.priority ?? 0, status: 'new', crashes: 0, reported: 0,
      opts: { ...opts, multipv: hasMultipv ? Math.max(1, Math.floor(opts.multipv ?? 1)) : 1 },
    };
    if (!hasSearchmoves) delete job.opts.searchmoves;
    const promise = new Promise((res, rej) => { job.resolve = res; job.reject = rej; });
    promise.catch(() => {});
    job.handle = {
      id: job.id, fen, priority: job.priority, opts, promise,
      get status() { return job.status; },
      cancel: () => { const did = cancel(job); if (did) pump(); return did; },
    };
    if (disposed) settle(job, 'cancelled', abortError('pool disposed'));
    else if (slots.every((s) => s.state === 'dead')) settle(job, 'failed', new Error(`no ${name} worker is running`));
    else { enqueue(job); pump(); }
    return job.handle;
  }

  // filter gets the job handle ({ id, fen, priority, opts, status }). No filter cancels everything.
  function cancelAll(filter) {
    const all = [...queue, ...slots.filter((s) => s.state === 'busy').map((s) => s.job)];
    const hit = all.filter((j) => !filter || filter(j.handle));
    for (const j of hit) cancel(j);
    pump();
    return hit.length;
  }

  function stats() {
    const n = (state) => slots.filter((s) => s.state === state).length;
    return {
      size, queued: queue.length, running: n('busy'), stopping: n('stopping'), idle: n('idle'),
      loading: n('loading'), dead: n('dead'), ...count, loadMs,
      avgMs: count.completed ? count.searchMs / count.completed : 0,
    };
  }

  function dispose() {
    if (disposed) return;
    cancelAll();
    disposed = true;
    for (const s of slots) {
      clearTimeout(s.timer);
      try { s.worker?.terminate(); } catch { /* already gone */ }
      s.worker = null;
      s.state = 'dead';
    }
    if (!readySettled) { readySettled = true; rejectReady(abortError('pool disposed')); }
  }

  for (let i = 0; i < size; i++) slots.push({ index: i, state: 'loading', restarts: 0, worker: null, job: null });
  for (const slot of slots) spawn(slot);

  return { ready, analyse, cancelAll, stats, dispose, size, name, setOptions, get options() { return advertised; } };
}
