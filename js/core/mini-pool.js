// Stand-ins for the Stockfish pool, with the same contract (docs/DESIGN.md, engine/sf).
// createMiniPool runs the tiny engine on the page in short slices. It is weak, but it always loads.
// createFailoverPool sends every job to the first pool and moves to the backup when the first one dies.
import { search } from '../engine/mini/index.js';

function abortError(text) {
  const e = new Error(text);
  e.name = 'AbortError';
  return e;
}

export function createMiniPool({ sliceMs = 12, urgentMs = 30, urgentPriority = 80, wait = (fn) => setTimeout(fn, 0) } = {}) {
  const queue = [];
  const count = { completed: 0, cancelled: 0, failed: 0, preempted: 0, restarts: 0, searchMs: 0 };
  let nextId = 1, booked = false, disposed = false;

  function pump() {
    if (booked || disposed || !queue.length) return;
    booked = true;
    wait(run);   // one job per turn of the event loop, so camera frames get in between
  }

  function run() {
    booked = false;
    const job = queue.shift();
    if (!job || disposed) return;
    const t0 = performance.now();
    try {
      const { depth, multipv = 1, searchmoves } = job.opts;
      const want = searchmoves?.length ? 64 : multipv;   // the tiny engine cannot limit the root moves, so filter after
      const r = search(job.fen, {
        depth: Math.max(2, Math.min(4, Math.round((depth ?? 8) / 3))),
        timeMs: job.priority >= urgentPriority ? urgentMs : sliceMs, multipv: want,
      });
      let lines = r.lines.map((l) => (l.mate != null ? { uci: l.uci, mate: l.mate, pv: l.pv } : { uci: l.uci, cp: l.cp, pv: l.pv }));
      if (searchmoves?.length) lines = lines.filter((l) => searchmoves.includes(l.uci)).slice(0, multipv);
      job.status = 'completed'; count.completed++;
      job.resolve({ fen: job.fen, depth: r.depth, lines });
    } catch (err) {
      job.status = 'failed'; count.failed++;
      job.reject(err);
    }
    count.searchMs += performance.now() - t0;
    pump();
  }

  function cancel(job) {
    if (job.status !== 'queued') return false;
    queue.splice(queue.indexOf(job), 1);
    job.status = 'cancelled'; count.cancelled++;
    job.reject(abortError('analysis cancelled'));
    return true;
  }

  function analyse(fen, opts = {}) {
    const job = { id: nextId++, fen, opts, priority: opts.priority ?? 0, status: 'queued' };
    const promise = new Promise((res, rej) => { job.resolve = res; job.reject = rej; });
    promise.catch(() => {});
    job.handle = { id: job.id, fen, priority: job.priority, opts, promise, get status() { return job.status; }, cancel: () => cancel(job) };
    if (disposed) { job.status = 'cancelled'; job.reject(abortError('pool disposed')); return job.handle; }
    let i = queue.length;
    while (i > 0 && queue[i - 1].priority < job.priority) i--;
    queue.splice(i, 0, job);
    pump();
    return job.handle;
  }

  return {
    kind: 'mini', ready: Promise.resolve(), size: 1, analyse,
    cancelAll(filter) {
      const hit = queue.filter((j) => !filter || filter(j.handle));
      for (const j of hit) cancel(j);
      return hit.length;
    },
    stats: () => ({ size: 1, queued: queue.length, running: 0, idle: 1, loading: 0, dead: 0, ...count, avgMs: count.completed ? count.searchMs / count.completed : 0 }),
    dispose() { for (const j of [...queue]) cancel(j); disposed = true; },
  };
}

/**
 * primary is a pool or a promise of one (so its code can still be loading). makeBackup() builds the backup pool once.
 * onFail(err) is called once, when the primary pool is given up and all new work goes to the backup.
 */
export function createFailoverPool(primary, makeBackup, onFail) {
  let pool = null, backup = null, failed = false, disposed = false;
  const waiting = [];   // jobs asked for before the primary pool object existed
  const getBackup = () => (backup ??= makeBackup());
  const giveUp = (err) => {
    if (failed) return;
    failed = true;
    getBackup();
    for (const start of waiting.splice(0)) start();
    try { onFail?.(err); } catch (e) { console.error(e); }
  };
  const allDead = () => { try { const s = pool?.stats?.(); return !!s && s.dead >= s.size; } catch { return false; } };

  const ready = Promise.resolve(primary).then((p) => {
    pool = p;
    for (const start of waiting.splice(0)) start();
    return p.ready;
  }).then(() => 'primary', (err) => { giveUp(err); return backup.ready.then(() => 'backup'); });

  function analyse(fen, opts = {}) {
    let inner = null, cancelled = false, settle;
    const promise = new Promise((res, rej) => { settle = { res, rej }; });
    promise.catch(() => {});
    const start = () => {
      if (cancelled) return;
      if (failed || disposed) { inner = getBackup().analyse(fen, opts); inner.promise.then(settle.res, settle.rej); return; }
      inner = pool.analyse(fen, opts);
      inner.promise.then(settle.res, (err) => {
        if (cancelled || disposed || err?.name === 'AbortError') return settle.rej(err);
        if (allDead()) giveUp(err);
        inner = getBackup().analyse(fen, opts);   // this one job at least still gets an answer
        inner.promise.then(settle.res, settle.rej);
      });
    };
    if (pool || failed) start(); else waiting.push(start);
    return {
      fen, opts, priority: opts.priority ?? 0, promise,
      get status() { return inner?.status ?? (cancelled ? 'cancelled' : 'queued'); },
      cancel() {
        if (cancelled) return false;
        cancelled = true;
        if (inner) return inner.cancel();
        settle.rej(abortError('analysis cancelled'));
        return true;
      },
    };
  }

  return {
    ready, analyse,
    get size() { return failed ? backup.size : (pool?.size ?? 1); },
    get using() { return failed ? 'backup' : 'primary'; },
    cancelAll: (filter) => (pool?.cancelAll?.(filter) ?? 0) + (backup?.cancelAll?.(filter) ?? 0),
    stats: () => (failed ? backup.stats() : pool?.stats?.() ?? { size: 1, queued: waiting.length, running: 0, idle: 0, loading: 1, dead: 0 }),
    dispose() { disposed = true; pool?.dispose?.(); backup?.dispose?.(); },
  };
}
