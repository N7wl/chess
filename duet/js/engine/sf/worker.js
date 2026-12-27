// Stockfish worker. One plain script with no imports, so it starts as a classic worker in every browser
// (WebKit can fail to start several module workers at once under a service worker, bug 322883)
// and as a worker_thread in Node. pool.js is the only caller.
//
// It loads the unmodified stockfish.js factory and hooks two of its imports.
//  clock  the engine gives control back only when its clock says about 45 ms have passed. We move that
//         clock forward every SLICE ms, so a stop is seen after 1 to 2 ms and not after up to 45 ms.
//  sleep  the engine sleeps with setTimeout, which browsers clamp to 4 ms. We use a message port.
//
// in   { t:'init', src, module|bytes, hash }
//      { t:'run', job:{ id, fen, multipv, depth, movetime, nodes, searchmoves, updates, updateFrom, pvMax, newGame }, preempt }
//      { t:'cancel', id }
// out  { t:'ready', ms }  { t:'started', id }  { t:'update', id, depth, lines }
//      { t:'done', id, depth, lines, ms, nodes, stopped, terminal? }
//      { t:'yielded', id }   pushed out by an urgent job, the pool queues it again
//      { t:'fatal', message }
(function () {
  'use strict';
  const SLICE = 0.7; // ms, below the 512 nodes between two clock reads on most phones
  const CLOCK_JUMP = 60; // engine-clock milliseconds, must be more than the engine's own 45 ms

  /** Parse one UCI "info" line. Returns null for lines without a score or a move. */
  function parseInfo(line) {
    if (!line.startsWith('info ')) return null;
    const w = line.split(' ');
    const o = { depth: 0, seldepth: 0, multipv: 1, nodes: 0, pv: [] };
    for (let i = 1; i < w.length; i++) {
      switch (w[i]) {
        case 'string': return null;
        case 'depth': o.depth = +w[++i]; break;
        case 'seldepth': o.seldepth = +w[++i]; break;
        case 'multipv': o.multipv = +w[++i]; break;
        case 'nodes': o.nodes = +w[++i]; break;
        case 'cp': o.cp = +w[++i]; break;
        case 'mate': o.mate = +w[++i]; break;
        case 'lowerbound': o.bound = 'lower'; break;
        case 'upperbound': o.bound = 'upper'; break;
        case 'pv': o.pv = w.slice(i + 1).filter(Boolean); i = w.length; break;
      }
    }
    return o.cp === undefined && o.mate === undefined ? null : o;
  }

  /** Newest line per multipv index -> sorted result lines, one per move. */
  function toLines(slots, pvMax) {
    const out = [], seen = new Set();
    for (const s of slots) {
      if (!s || !s.pv.length || seen.has(s.pv[0])) continue;
      seen.add(s.pv[0]);
      const l = { uci: s.pv[0], pv: pvMax && s.pv.length > pvMax ? s.pv.slice(0, pvMax) : s.pv, depth: s.depth };
      if (s.mate !== undefined) l.mate = s.mate; else l.cp = s.cp;
      if (s.bound) l.bound = s.bound;
      out.push(l);
    }
    return out;
  }
  const minDepth = (lines) => lines.reduce((d, l) => Math.min(d, l.depth), Infinity);

  /** Evaluate the stockfish.js source and return its module factory without starting its own worker glue. */
  function loadFactory(src, setTimeoutFn) {
    const doc = { currentScript: { src: 'stockfish.js' } };
    new Function('document', 'window', 'self', 'global', 'process', 'importScripts', 'onmessage', 'setTimeout', 'module', 'exports', 'define', src)(
      doc, { document: {} }, { location: { hash: '', href: '' } }, undefined, undefined, undefined, undefined, setTimeoutFn, undefined, undefined, undefined);
    return doc.currentScript._exports;
  }

  /**
   * One engine. `io.post` sends messages out, `io.tick(fn)` runs fn as a new task after waiting messages.
   */
  function createEngine(io) {
    let mod = null;
    let cur = null; // the running job plus its search state
    let queue = []; // jobs waiting in this worker
    let slots = [], dirty = false, terminal = 0;
    let curMultipv = 1;
    let offset = 0, lastYield = 0;
    const now = () => performance.now();
    const cmd = (c) => mod.ccall('command', null, ['string'], [c], { async: c.startsWith('go') });

    function onLine(line) {
      if (!cur || !line.startsWith('info ')) return;
      const i = parseInfo(line);
      if (!i) return;
      if (!i.pv.length) { if (i.depth === 0) terminal = i.mate !== undefined ? 'checkmate' : 'stalemate'; return; }
      if (i.multipv === 1) flush();
      slots[i.multipv - 1] = i;
      cur.nodes = i.nodes;
      dirty = true;
      if (i.multipv === cur.job.multipv) flush();
    }
    function flush() {
      if (!dirty) return;
      dirty = false;
      if (!cur.job.updates || cur.stopped) return;
      // Shallow results the caller has no use for are not sent. Posting them costs both threads time.
      const from = cur.job.updateFrom || 0;
      if (from && (!slots[0] || slots[0].depth < from)) return;
      const lines = toLines(slots, cur.job.pvMax);
      const depth = minDepth(lines);
      if (depth < from) return;
      io.post({ t: 'update', id: cur.job.id, depth, lines });
    }

    // Engine sleep. Let waiting messages in, then go on.
    function engineSleep(fn) {
      if (cur) flush();
      io.tick(() => {
        if (cur && cur.deadline && now() >= cur.deadline) stop();
        lastYield = now();
        fn();
      });
    }

    function hookClock(clock) {
      return (id, ptr) => {
        const rv = clock(id, ptr);
        if (id === 0) return rv; // wall clock
        const t = now();
        if (cur && t - lastYield >= SLICE) { offset += CLOCK_JUMP; lastYield = t; }
        const e = t + offset;
        const H = mod.HEAP32;
        H[ptr >> 2] = (e / 1000) | 0;
        H[(ptr + 4) >> 2] = ((e % 1000) * 1e6) | 0;
        return rv;
      };
    }

    function stop() {
      if (!cur || cur.stopped) return;
      cur.stopped = true;
      cmd('stop');
    }

    function go(job) {
      const t0 = now();
      cur = { job, t0, stopped: false, nodes: 0, deadline: job.movetime ? t0 + job.movetime : 0, yielded: false };
      slots = []; dirty = false; terminal = 0; lastYield = t0;
      if (job.updates) io.post({ t: 'started', id: job.id });
      if (job.newGame) cmd('ucinewgame');
      if (job.multipv !== curMultipv) { cmd('setoption name MultiPV value ' + job.multipv); curMultipv = job.multipv; }
      cmd('position fen ' + job.fen);
      let g = 'go depth ' + (job.depth || (job.movetime || job.nodes ? 60 : 10));
      if (job.nodes) g += ' nodes ' + job.nodes;
      if (job.searchmoves && job.searchmoves.length) g += ' searchmoves ' + job.searchmoves.join(' '); // must be last
      return cmd(g);
    }

    async function pump() {
      if (cur) return;
      while (queue.length) {
        const job = queue.shift();
        await go(job);
        const c = cur;
        cur = null;
        if (c.yielded) { io.post({ t: 'yielded', id: job.id }); continue; }
        const lines = toLines(slots, job.pvMax);
        const m = { t: 'done', id: job.id, depth: lines.length ? minDepth(lines) : 0, lines, ms: now() - c.t0, nodes: c.nodes, stopped: c.stopped };
        if (!lines.length && terminal && !(job.searchmoves && job.searchmoves.length)) m.terminal = terminal;
        io.post(m);
      }
    }
    const guard = (p) => p.catch((e) => io.post({ t: 'fatal', message: String((e && e.message) || e) }));

    async function init({ src, module, bytes, hash }) {
      const t0 = now();
      if (!module) module = await WebAssembly.compile(bytes);
      const factory = loadFactory(src, engineSleep);
      mod = {
        locateFile: (x) => x,
        listener: onLine,
        instantiateWasm(imports, cb) {
          imports.a.g = hookClock(imports.a.g);
          WebAssembly.instantiate(module, imports).then((instance) => cb({ exports: instance.exports }))
            .catch((e) => io.post({ t: 'fatal', message: String(e) }));
          return {};
        },
      };
      await factory(mod);
      cmd('uci');
      cmd('setoption name Hash value ' + hash);
      cmd('isready');
      cmd('position startpos');
      cmd('go depth 2'); // finishes inside this call, touches the net and the tables
      io.post({ t: 'ready', ms: now() - t0 });
    }

    return {
      heapBytes: () => mod.HEAP8.length,
      module: () => mod,
      onMessage(m) {
        if (m.t === 'init') return guard(init(m));
        if (m.t === 'run') {
          if (m.preempt) {
            for (const j of queue) io.post({ t: 'yielded', id: j.id });
            queue = [];
            if (cur) { cur.yielded = true; stop(); }
          }
          queue.push(m.job);
          return guard(pump());
        }
        if (m.t === 'cancel') {
          if (cur && cur.job.id === m.id) stop();
          else if (queue.some((j) => j.id === m.id)) {
            queue = queue.filter((j) => j.id !== m.id);
            io.post({ t: 'done', id: m.id, depth: 0, lines: [], ms: 0, nodes: 0, stopped: true });
          }
        }
        return undefined;
      },
    };
  }

  // Start when loaded as a worker. Loaded any other way it only exposes its parts for tests.
  const wt = typeof process !== 'undefined' && process.getBuiltinModule ? process.getBuiltinModule('node:worker_threads') : null;
  if (wt) {
    if (!wt.isMainThread && wt.workerData && wt.workerData.sfPool) {
      const e = createEngine({ post: (m) => wt.parentPort.postMessage(m), tick: setImmediate });
      wt.parentPort.on('message', (m) => e.onMessage(m));
    }
  } else if (typeof WorkerGlobalScope !== 'undefined') {
    const ch = new MessageChannel();
    let next = null;
    ch.port1.onmessage = () => { const f = next; next = null; f(); };
    const e = createEngine({ post: (m) => self.postMessage(m), tick: (fn) => { next = fn; ch.port2.postMessage(0); } });
    self.onmessage = (ev) => e.onMessage(ev.data);
  }
  globalThis.__sfWorkerParts = { parseInfo, toLines, createEngine, loadFactory };
})();
