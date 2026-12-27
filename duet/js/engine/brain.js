// Think-ahead, safety check and move choice. See docs/brain.md and the contract in docs/DESIGN.md.
//
// There is no job list to keep in order. Whenever an engine is free, the brain walks its goals for the
// position on the board, most urgent first, and starts the first thing that is still missing. When the
// position changes, running work that no longer matters is cancelled and the next walk starts from the new
// position. The lookup when the bot moves is one Map read.
import { keyOf, quietMoveTo, findMove, play, toFen } from './brain-rules.js';
import { choose, candidates, verdict, marginFor } from './brain-choose.js';
import { Store, flipScore, softScores } from './brain-store.js';

/** Search depths and limits. Every value can be changed through createBrain({ tune }). */
export const TUNE = {
  sweep: 7,          // one search over all bot moves, gives an answer to each at once
  fast: 8,           // first real check of an answer and of the human moves
  mid: 11,           // from here on a suggestion counts as 'refined'
  deep: 14,
  max: 18,           // only for the position on the board
  minShow: 4,        // shallowest stored answer that a lookup hands out
  minBoard: 6,       // shallowest result that is sent out for the position on the board while nothing is shown yet.
                     // Once something is shown, nothing below `fast` replaces it (see announce)
  k: 3,              // MultiPV for searches over all moves
  fastMode: 'split', // 'split' first check with two searches (all moves, then human moves), 'group' one search
                     // on the best move so far + human moves. See docs/brain.md for the comparison
  sweepSplit: 4,     // at most this many parts for the sweep of the position on the board
  cache: 1500,       // positions kept
  netMs: 120,        // longest net batch, so that an urgent position never waits long
  linesMs: 1500,     // lines() answers with what it has after this time
  statsMs: 100,
  priorityHighFirst: true,
  humanMin: 8,       // a net move comes first only after Stockfish checked that very move to this depth
  trust: [0.6, 0.8], // share of the allowed loss a net move may use when its check is below `mid` and below `deep`
  strictRef: true,   // a net move is also measured against the best move's newest score, see verdict()
  verifyFirst: 'board', // at `mid` the moves on screen are searched together before the search over all moves.
                     // 'all' does the same ahead of time for every answer in the table (measured: it makes the first
                     // check of all answers 60 % slower and is not worth it), false switches it off
  pv: 12,            // moves kept of each engine line (the screen shows a few, reasons look 8 plies ahead)
  sliceMs: 2,        // longest stretch of think-ahead bookkeeping on the page thread, the rest goes on in a new task
  netQuietMs: 40,    // after a look that found nothing to ask a net, the next look waits this long
};

const STOCKFISH = 'stockfish';
const realNow = () => performance.now();

/** Runs a function as a new task, as soon as the tasks already waiting are done. Not clamped like setTimeout. */
function makeSoon() {
  if (typeof setImmediate === 'function') return (f) => setImmediate(f);
  if (typeof MessageChannel === 'undefined') return (f) => setTimeout(f, 0);
  const ch = new MessageChannel();
  const q = [];
  ch.port1.onmessage = () => { const f = q.shift(); if (f) f(); };
  return (f) => { q.push(f); ch.port2.postMessage(0); };
}

/**
 * @param {object} o
 * @param {object} o.sfPool       Stockfish pool (engine/sf contract)
 * @param {Array|Map|object} [o.netEngines]  net engines (engine/human contract). More can be added later with setNetEngine().
 * @param {() => number} [o.now]
 * @param {(fn, ms) => any} [o.setTimer] @param {(id) => void} [o.clearTimer]
 * @param {(fn) => void} [o.soon]   runs fn as a new task without delay. Default: a message channel, or
 *                                  setTimer(fn, 0) when a timer is given (tests with their own clock)
 * @param {() => number} [o.clock]  real milliseconds for the page-thread budget (tests only)
 * @param {Partial<typeof TUNE>} [o.tune]
 */
export function createBrain({ sfPool, netEngines = [], now = realNow, setTimer: timerIn, clearTimer: clearIn, soon: soonIn, clock, tune = {} }) {
  /** Real time, for the page-thread budget and its counters. `now` can be a test's own clock, this one is not. */
  const wall = clock ?? realNow;
  const setTimer = timerIn ?? ((f, ms) => setTimeout(f, ms));
  const clearTimer = clearIn ?? ((id) => clearTimeout(id));
  const soon = soonIn ?? (timerIn ? (f) => timerIn(f, 0) : makeSoon());
  const T = { ...TUNE, ...tune };
  /** From this priority up the pool stops a running lower job for a new one (pool.urgent, see docs/sf.md). */
  const URGENT = sfPool.urgent ?? 100;
  const store = new Store(T.cache);
  const nets = new Map(); // id -> { engine, ready, busy, perFen, fails }
  const listeners = { suggestion: new Set(), stats: new Set() };
  const running = new Map(); // Stockfish task id -> task
  const fails = new Map();
  const demands = new Set(); // open lines() calls
  let settings = { engineId: 'maia', level: 0.6 };
  let cur = null;            // node on the board
  let me = 0;                // 0 white, 1 black
  let seenAt = 0;            // time of the last setPosition
  let tableVer = 0;          // node version at that time, 0 when nothing was stored
  let keep = null;           // moves on screen now, see sticky()
  let lastOut = null;        // stored suggestion that went out last
  let history = [];          // [{ ply, key }] of this game, for repetitions
  let sfReady = false;
  let dead = false;
  let pumping = false;
  let lastStats = -1e9;
  let statsSig = '';
  let entryT0 = 0;           // when the running entry (see timed) began
  let sliced = false;        // a continuation of pump() is already waiting
  let world = 1;             // grows when the settings or the state of a net change, goal memos carry it
  const stale = new Set();   // positions whose stored suggestion should be built again, done in slices
  let near = new Set();      // keys of the positions the bot can move into right now (it is to move on the board)
  // Two ways to guess the bot's move: like a person, or by Stockfish score. The mix follows the bot.
  const mix = { human: 0.6, engine: 0.4 };
  const count = { lookups: 0, hits: 0, lookupMs: 0, lookupMax: 0, jobs: 0, cancelled: 0, netCalls: 0, netFens: 0, builds: 0 };
  // Time the brain keeps the page thread, in real milliseconds. One entry is one uninterrupted run of brain code
  // (an engine answer, a timer, a call from the controller). The page thread also draws, so `max` matters most.
  // hist counts entries under 0.25, 0.5, 1, 2, 4, 8 ms and longer.
  const page = { ms: 0, max: 0, n: 0, over4: 0, overSlice: 0, slices: 0, hist: [0, 0, 0, 0, 0, 0, 0], t0: wall() };
  /** True when the running entry has used up its share of the page thread. */
  const over = () => wall() - entryT0 > T.sliceMs;
  let inside = false;
  /** Wraps an entry point of the brain so that its time on the page thread is counted. */
  const kinds = {};
  const trace = []; // with tune.trace: kind and milliseconds of every entry, for tests/brain/bench-page.mjs
  const long = []; // entries over 4 ms, for the tests that tell the brain's own work from pauses of the runtime
  const timed = (f, kind = 'other') => (...a) => {
    if (inside) return f(...a);
    inside = true;
    const t = entryT0 = wall();
    try { return f(...a); } finally {
      inside = false;
      const d = wall() - t;
      page.ms += d;
      page.n++;
      if (d > page.max) page.max = d;
      if (d > 4) { page.over4++; if (long.length < 400) long.push({ t, d, kind }); }
      if (d > T.sliceMs) page.overSlice++;
      page.hist[d < 0.25 ? 0 : d < 0.5 ? 1 : d < 1 ? 2 : d < 2 ? 3 : d < 4 ? 4 : d < 8 ? 5 : 6]++;
      if (T.trace) trace.push(kind, d);
      const k = (kinds[kind] ??= { ms: 0, n: 0, max: 0, over4: 0, over1: 0 });
      k.ms += d; k.n++; if (d > k.max) k.max = d; if (d > 4) k.over4++; if (d > 1) k.over1++;
    }
  };

  // ---------------------------------------------------------------- engines

  function setNetEngine(engine) {
    if (!engine?.id) return;
    const e = { engine, ready: false, busy: false, perFen: 6, fails: 0, quietUntil: 0 };
    nets.set(engine.id, e);
    world++;
    Promise.resolve(engine.ready).then(timed(() => { e.ready = true; world++; pump(); }, 'netReady'), () => { nets.delete(engine.id); world++; });
  }
  const list = netEngines instanceof Map ? [...netEngines.values()] : Array.isArray(netEngines) ? netEngines : Object.values(netEngines);
  list.forEach(setNetEngine);
  Promise.resolve(sfPool.ready).then(timed(() => { sfReady = true; pump(); }, 'sfReady'), () => {});

  const levelKey = (e, level) => e.engine.levelKey?.(level) ?? Math.round(level * 20);
  const polId = (id) => { const e = nets.get(id); return e ? `${id}|${levelKey(e, settings.level)}` : id; };
  /** The net that plays most like a person, used to guess the bot's move. */
  const humanId = () => {
    if (nets.get(settings.engineId)?.engine.kind === 'human') return settings.engineId;
    for (const [id, e] of nets) if ((e.engine.kind ?? 'human') === 'human') return id;
    return nets.has(settings.engineId) ? settings.engineId : null;
  };
  /** The net whose moves are shown, or null for Stockfish (also while the net still loads). */
  const chosenNet = () => { const e = nets.get(settings.engineId); return e?.ready && e.fails < 3 ? settings.engineId : null; };

  function policyOf(node, id) {
    if (!id) return null;
    const p = node.pol.get(polId(id));
    if (p) return p;
    // Another level of the same net is a fair stand-in until the right one arrives.
    for (const [k, v] of node.pol) if (k.startsWith(id + '|')) return v;
    return null;
  }

  // ---------------------------------------------------------------- suggestions

  let setKeyOf = '';
  let setKeyAt = 0;
  /** Everything about the settings and the nets that a stored suggestion depends on. */
  const setKey = () => {
    if (setKeyAt !== world) { setKeyAt = world; setKeyOf = `${settings.engineId}|${settings.level}|${chosenNet()}`; }
    return setKeyOf;
  };

  /**
   * The user's moves at `node` that bring back an earlier position of this game, as a sorted list, or null.
   * It is almost always null and must be cheap, because the answer decides whether a stored suggestion can be
   * handed out as it is. Only a quiet piece move can repeat a position, so each earlier position since the last
   * capture or pawn move is compared square by square, and a move is played only when exactly two squares differ.
   */
  function repeatsOf(node) {
    const p = node.pos;
    if (p.half < 3 || history.length < 2) return null;
    let out = null;
    const side = p.turn ? ' w ' : ' b '; // the side to move after the user's move
    const ply = plyOf(node);
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      if (h.ply >= ply) continue;
      if (ply - h.ply > p.half + 1) break;
      if (!h.key.includes(side)) continue;
      const uci = quietMoveTo(p, h.key);
      if (!uci || out?.includes(uci)) continue;
      const m = findMove(p, uci, node.moves);
      if (m && keyOf(toFen(play(p, m))) === h.key) (out ??= []).push(uci);
    }
    return out && out.sort();
  }

  /**
   * What is on screen. A checked move stays the highlighted one for as long as it stays safe.
   * Worked out once per suggestion and kept with it, the lookup only reads it.
   */
  function sticky(val) {
    if (val.stick) return val.stick;
    const ucis = val.moves.map((m) => m.uci);
    const hold = !val.provisional && val.depth >= T.fast;
    return (val.stick = { ucis, hold, id: ucis.join() + hold });
  }

  /**
   * Builds (or reuses) the suggestion for a position where the user is to move.
   * A position keeps two of them. `sug` is what a lookup hands out when the bot moves into the position.
   * `sugK` is the one for the time the position is on the board, where the move on screen is held. Keeping
   * them apart means a position that comes back (a repetition, stepping through a finished game, a correction
   * by the tracker) is still answered by a plain read.
   */
  function build(node, stick = null) {
    const sk = setKey();
    const s = stick ? node.sugK : node.sug;
    const reps = repeatsOf(node);
    const hist = reps ? reps.join() : '';
    if (s && s.ver === node.ver && s.sk === sk && s.hist === hist && (!stick || s.sticky === stick.id)) return s.val;
    const val = make(node, stick, reps);
    if (val) sticky(val);
    const made = { ver: node.ver, sk, sticky: stick?.id ?? '', hist, val };
    if (stick) node.sugK = made;
    else { node.sug = made; node._sd = 0; } // the goals of a position follow the moves it would show
    return val;
  }

  /** See choose(): a shallow check of a net move gets less of the allowed loss. */
  const trust = (depth) => (depth >= T.deep ? 1 : depth >= T.mid ? T.trust[1] : T.trust[0]);

  function make(node, stick, reps = repeatsOf(node)) {
    if (!node.top || node.top.depth < T.minShow || node.term) return null;
    count.builds++;
    const policy = policyOf(node, chosenNet());
    const { ucis, provisional } = choose(node, {
      engineId: chosenNet() ?? STOCKFISH, level: settings.level, policy: policy ?? undefined, keep: stick?.ucis, hold: stick?.hold,
      minDepth: Math.min(T.fast, Math.max(T.minShow, node.top.depth)), repeats: reps ? (uci) => reps.includes(uci) : undefined,
      humanMin: T.humanMin, trust, strict: T.strictRef,
    });
    const people = policyOf(node, humanId());
    const firsts = [];
    for (const [id] of nets) { const p = policyOf(node, id); if (p?.length) firsts.push([id, p[0].uci]); }
    firsts.push([STOCKFISH, node.top.uci]);
    const moves = ucis.map((uci) => {
      const l = node.lines.get(uci);
      const m = { uci, san: node.sanFor(uci), pv: l.pv, depth: l.depth, agree: [], safe: true };
      if (l.mate != null) m.mate = l.mate; else m.cp = l.cp;
      const h = people?.find((x) => x.uci === uci);
      if (h) m.humanP = h.p;
      for (const [id, u] of firsts) if (u === uci) m.agree.push(id);
      return m;
    });
    const solid = Math.min(node.top.depth, moves[0].depth);
    const only = node.moves.length === 1;
    return { fen: node.fen, stage: !provisional && (solid >= T.mid || (only && solid >= T.fast)) ? 'refined' : 'fast', provisional, depth: solid, moves };
  }

  /** What goes out: a stored suggestion plus what depends on this moment. */
  function dress(node, val, isLookup) {
    if (!val) return null;
    const stage = val.stage === 'refined' ? 'refined' : isLookup || (tableVer && node.ver === tableVer) ? 'table' : 'fast';
    return { fen: node.fen, stage, provisional: val.provisional, depth: val.depth, moves: val.moves, tMs: now(), sinceMs: isLookup ? 0 : now() - seenAt };
  }

  function sig(s) {
    return s.stage + s.provisional + s.moves.map((m) => `${m.uci}${m.cp ?? 'm' + m.mate}${m.agree.length}${m.humanP ?? ''}${m.pv.length}`).join();
  }

  function announce() {
    if (!cur || cur.pos.turn !== me) return;
    const val = build(cur, keep);
    if (!val) return;
    // A search sends its shallow results first. They are filed, but the arrow does not follow them: with an
    // answer on screen nothing below the first real check replaces it, and with nothing on screen the first
    // one or two results (depth 4 and 5) are skipped. They were the worst moves ever shown, for a few
    // milliseconds each.
    if (val.depth < T.fast && cur.moves.length > 1 && (lastOut || val.depth < T.minBoard)) return;
    if (lastOut && (val === lastOut || sig(val) === sig(lastOut))) return;
    lastOut = val;
    keep = sticky(val);
    fire('suggestion', dress(cur, val, false));
  }

  function fire(name, x) { for (const f of listeners[name]) f(x); }

  // ---------------------------------------------------------------- the bot's likely moves

  /** Bot moves with their chance, most likely first. */
  function likely(node) {
    const id = humanId();
    const pol = policyOf(node, id);
    const stamp = `${node.ver}|${mix.human.toFixed(2)}|${id}|${settings.level}`;
    if (node._order?.stamp === stamp) return node._order.list;
    const eng = node.lines.size ? softScores(node.lines) : null;
    const hum = pol ? new Map(pol.map((x) => [x.uci, x.p])) : null;
    const wh = hum ? (eng ? mix.human : 1) : 0;
    const n = node.kids.length || 1;
    const out = node.kids.map((k) => {
      const e = eng?.get(k.uci) ?? 0;
      const h = hum?.get(k.uci) ?? 0;
      return { ...k, e, h, p: 0.98 * (wh * h + (eng ? (1 - wh) * e : 0)) + 0.02 / n };
    });
    out.sort((a, b) => b.p - a.p);
    node._order = { stamp, list: out };
    return out;
  }

  /** Learns from the move the bot really made. */
  function learn(node, uci) {
    const k = likely(node).find((x) => x.uci === uci);
    if (!k || !policyOf(node, humanId()) || !node.lines.size) return;
    const h = mix.human ** 0.95 * Math.sqrt(k.h + 0.02);
    const e = mix.engine ** 0.95 * Math.sqrt(k.e + 0.02);
    mix.human = Math.min(0.9, Math.max(0.1, h / (h + e)));
    mix.engine = 1 - mix.human;
  }

  // ---------------------------------------------------------------- goals

  const kidNode = (k) => store.get(k.key, k.fen);
  /** Positions where the user is to move, reached by a bot move, that still need engine work. */
  const answered = (n) => !!n && (!!n.term || (!!n.top && n.top.depth >= T.minShow));

  // Goals are listed again after every engine answer, so a task is cheap to make: the slot name is kept on the
  // node and the id (only needed to count failures) is put together when someone asks for it.
  const idOf = (t) => (t.kind === 'open' ? `o${t.depth}|${t.node.key}` : t.kind === 'sweep' ? `s${t.depth}|${t.part}|${t.node.key}` : `${t.kind === 'group' ? 'g' : 'c'}${t.depth}|${t.moves.join()}|${t.node.key}`);
  const failedOut = (t) => fails.size > 0 && (fails.get(idOf(t)) ?? 0) >= 3;
  function openTask(node, depth, urgent) { return { slot: node._so ??= `o|${node.key}`, kind: 'open', node, depth, k: Math.min(T.k, node.moves.length), urgent }; }
  function checkTask(node, moves, depth, urgent, group = false) {
    return { slot: node._sc ??= `c|${node.key}`, kind: group ? 'group' : 'check', node, depth, k: moves.length, moves, urgent };
  }

  /** Moves of a position that still need a check at this depth: what is on screen, then the human moves. */
  function unchecked(node, depth, max) {
    const out = [];
    const todo = (uci) => { const l = node.lines.get(uci); return !l || l.depth < depth; };
    if (node === cur && keep) for (const uci of keep.ucis) if (todo(uci)) out.push(uci);
    const pol = policyOf(node, chosenNet());
    if (!pol) return out;
    const m = marginFor(settings.level);
    let good = 0;
    for (const uci of candidates(pol)) {
      if (good >= max) break;
      if (!todo(uci)) { if (verdict(node, uci, m) === 'safe') good++; continue; }
      // Already proved bad by an earlier check or by the last line of a full search.
      if (node.top && verdict(node, uci, m, { minDepth: T.fast, slack: 1.5 }) === 'unsafe') continue;
      good++;
      if (!out.includes(uci)) out.push(uci);
    }
    return out;
  }

  const bitOf = (depth) => (depth === T.fast ? 1 : depth === T.mid ? 2 : depth === T.deep ? 4 : depth === T.max ? 8 : 0);
  /**
   * True when solid() found nothing left to do for this position at this depth and no fact has changed since.
   * The goals are walked again after every engine answer, and most of them are done, so this keeps the walk short.
   */
  function settled(node, depth) {
    return node !== cur && node._sv === node.ver && node._sw === world && (node._sd & bitOf(depth)) !== 0;
  }

  /** Everything needed to have this position solid at `depth`. */
  function* solid(node, depth, urgent) {
    if (node.term || node.broken || settled(node, depth)) return;
    memoOk = true;
    let any = false;
    for (const t of solidNow(node, depth, urgent)) { any = true; yield t; }
    if (any || !memoOk || node === cur) return;
    if (node._sv !== node.ver || node._sw !== world) { node._sv = node.ver; node._sw = world; node._sd = 0; }
    node._sd |= bitOf(depth);
  }
  let memoOk = true;

  function* solidNow(node, depth, urgent) {
    const n = node.moves.length;
    if (n === 1 && depth > T.fast) return;
    if (depth === T.fast) {
      const pol = policyOf(node, chosenNet());
      const busy = running.has(node._so ??= `o|${node.key}`) || running.has(node._sc ??= `c|${node.key}`);
      if (T.fastMode === 'group' && urgent !== 0 && pol && node.top) {
        // The best move is known from the sweep. One search checks it together with the human moves.
        const need = unchecked(node, depth, 4);
        if (node.top.depth < depth || need.length) {
          if (busy) { memoOk = false; return; }
          const ms = [...new Set([node.top.uci, ...need])];
          // A second guess from Stockfish helps when people would play the same move.
          if (ms.length === 1 && n > 1) yield openTask(node, depth, urgent);
          else yield checkTask(node, ms, depth, urgent, true);
        }
        return;
      }
      if (!node.top || node.top.depth < depth) yield openTask(node, depth, urgent);
      const need = unchecked(node, depth, 4);
      if (need.length) yield checkTask(node, need, depth, urgent);
      return;
    }
    // Only at the first depth after the quick check. Deeper searches are long, and running them twice takes a
    // worker away from thinking ahead for a second or more (measured).
    if (depth === T.mid && (T.verifyFirst === 'all' || (T.verifyFirst && node === cur))) {
      // The moves that are on screen go first and together, so that they are measured against each other at
      // one depth right after they were shown. The search over all moves, which may find something better,
      // comes after it on the same worker. The other workers go on thinking ahead.
      const shown = node === cur ? keep?.ucis : node.sug?.val?.moves;
      if (shown && shown.length > 1) {
        const behind = [];
        for (const x of shown) {
          const uci = x.uci ?? x;
          const l = node.lines.get(uci);
          if (!l || l.depth < depth) behind.push(uci);
        }
        if (behind.length) {
          // All of them the first time. When one move was swapped for another later, only the new one is
          // searched (as a plain check: one move alone says nothing about which move is best).
          yield checkTask(node, behind, depth, urgent, behind.length === shown.length);
          return;
        }
      }
    }
    if (node.openDepth < depth) { yield openTask(node, depth, urgent); return; }
    const need = unchecked(node, depth, 3);
    if (need.length) yield checkTask(node, need, depth, urgent);
  }

  /** One search over all bot moves of a position. Gives an answer to each of them and ranks them. */
  function* sweep(node, parts, urgent) {
    if (node.term || node.broken || node.sweepDepth >= T.sweep) return;
    const s = node.sweep ??= { parts: null, done: new Set() };
    if (!s.parts) {
      const order = likely(node).map((k) => k.uci);
      const n = Math.max(1, Math.min(parts, Math.ceil(order.length / 6)));
      s.parts = Array.from({ length: n }, (_, i) => order.filter((_u, j) => j % n === i));
    }
    for (let i = 0; i < s.parts.length; i++) {
      if (s.done.has(i)) continue;
      yield { slot: (s.slots ??= [])[i] ??= `s${i}|${node.key}`, kind: 'sweep', node, depth: T.sweep, k: s.parts[i].length, moves: s.parts[i], part: i, urgent };
    }
  }

  /** The answers to the bot's moves at `node`, for the moves that make up `share` of what the bot may play. */
  function* answers(node, depth, max, share, urgent) {
    let sum = 0;
    let i = 0;
    for (const k of likely(node)) {
      if (i++ >= max || sum >= share) return;
      sum += k.p;
      const n = kidNode(k);
      if (n.term || settled(n, depth)) continue;
      yield* solid(n, depth, urgent);
    }
  }

  /** The positions after the user's likely moves, most likely first. */
  function nextBotNodes(node) {
    const s = build(node, node === cur ? keep : undefined);
    if (!s) return [];
    const ucis = s.moves.map((m) => m.uci);
    const pol = policyOf(node, humanId());
    if (pol) for (const x of pol.slice(0, 4)) if (x.p > 0.08 && !ucis.includes(x.uci)) ucis.push(x.uci);
    const out = [];
    for (const u of ucis) { const k = node.kid(u); if (k) out.push(kidNode(k)); }
    return out.filter((n) => !n.term);
  }

  /**
   * Stockfish goals, most urgent first. `urgent` 0 may push running work of class 1 and 2 aside.
   * With `urgentOnly` the walk ends after the class 0 goals, which are few and come first.
   */
  function* sfGoals(urgentOnly) {
    if (!cur || cur.term) return;
    if (cur.pos.turn === me) {
      yield* solid(cur, T.fast, 0);
      for (const d of demands) yield* demandGoals(d);
      if (urgentOnly) return;
      yield* solid(cur, T.mid, 1);
      const next = nextBotNodes(cur);
      const shown = next.slice(0, 3);
      if (shown[0]) yield* sweep(shown[0], 1, 1);
      yield* solid(cur, T.deep, 1);
      for (const g of next) yield* sweep(g, 1, 2);
      for (const g of shown) yield* answers(g, T.fast, 8, 0.9, 2);
      if (shown[0]) yield* answers(shown[0], T.mid, 3, 0.8, 2);
      yield* solid(cur, T.max, 2);
      for (const g of shown) yield* answers(g, T.fast, 99, 0.99, 2);
      for (const g of shown) yield* answers(g, T.mid, 5, 0.9, 2);
      for (const g of next) yield* answers(g, T.fast, 99, 2, 2);
      if (shown[0]) yield* answers(shown[0], T.deep, 3, 0.8, 2);
      return;
    }
    for (const d of demands) yield* demandGoals(d);
    yield* sweep(cur, Math.min(T.sweepSplit, sfPool.size || 1), 0);
    if (urgentOnly) return;
    // The answers are checked in order of chance, so wait for the first hint of an order.
    if (!cur.lines.size && !policyOf(cur, humanId())) return;
    yield* answers(cur, T.fast, 6, 0.85, 1);
    yield* answers(cur, T.mid, 3, 0.7, 1);
    yield* answers(cur, T.fast, 99, 0.985, 1);
    yield* answers(cur, T.mid, 8, 0.93, 1);
    yield* answers(cur, T.deep, 3, 0.8, 2);
    yield* answers(cur, T.fast, 99, 2, 2);
    yield* answers(cur, T.mid, 99, 0.99, 2);
    yield* answers(cur, T.deep, 8, 0.93, 2);
    // Then one round further: the bot's replies to the best answer to its most likely moves.
    for (const k of likely(cur).slice(0, 3)) {
      const f = kidNode(k);
      const g = nextBotNodes(f)[0];
      if (g) { yield* sweep(g, 1, 2); yield* answers(g, T.fast, 5, 0.8, 2); }
    }
  }

  function* demandGoals(d) {
    yield* sweep(d.node, 1, 0);
    if (!d.node.lines.size) return;
    const top = likely(d.node).slice(0, 3);
    for (const k of top) yield* solid(kidNode(k), T.fast, 0);
    // One more step on the main line.
    const f = kidNode(top[0]);
    const best = make(f)?.moves[0];
    if (best) yield* sweep(kidNode(f.kid(best.uci)), 1, 0);
  }

  // ---------------------------------------------------------------- running Stockfish

  /** Is work on this node still useful for the position on the board? */
  function relevantKeys() {
    const keys = new Set();
    if (!cur) return keys;
    keys.add(cur.key);
    if (cur.pos.turn === me) {
      for (const g of nextBotNodes(cur)) {
        keys.add(g.key);
        // Children that were never listed cannot have running work, so do not list them now.
        for (const k of g._kids ?? []) keys.add(k.key);
      }
    } else for (const k of cur.kids) keys.add(k.key);
    for (const d of demands) { keys.add(d.node.key); for (const k of d.node.kids) keys.add(k.key); }
    return keys;
  }

  /** What to push aside first: far-off goals, then other positions, then the longest search. */
  const cost = (t) => t.urgent * 1000 + (t.node !== cur) * 100 + t.depth;

  function drop(t) {
    t.dropped = true;
    running.delete(t.slot);
    count.cancelled++;
    t.job.cancel();
  }

  /**
   * Starts whatever the engines should do next. It never keeps the page thread longer than about T.sliceMs:
   * when that time is used up it stops and goes on in a new task, so a frame or a camera picture can get in between.
   */
  function pump() {
    if (dead || pumping || !cur) return;
    pumping = true;
    if (!inside) entryT0 = wall();
    store.touch(cur);
    let more = false;
    try {
      // Stored answers first: the bot can move at any moment and its move should find a finished suggestion.
      // A few are built in any case, also when a busy machine has eaten the time of this run already.
      rebuild(3, T.sliceMs / 2);
      if (sfReady) more = pumpSf();
      more = pumpNets() || more;
      more = rebuild(0, T.sliceMs) || more;
    } finally { pumping = false; }
    if (more) later();
    stats(false);
  }

  function later() {
    if (sliced || dead) return;
    sliced = true;
    page.slices++;
    soon(timed(() => { sliced = false; pump(); }, 'slice'));
  }

  /**
   * Builds the stored suggestions that new facts made out of date: at least `atLeast` of them, then more until
   * `ms` of this run are used. Returns true when some are left.
   */
  function rebuild(atLeast, ms) {
    let n = 0;
    for (const node of stale) {
      if (n >= atLeast && wall() - entryT0 > ms) return true;
      stale.delete(node);
      if (node !== cur && !node.term && store.peek(node.key) === node) { build(node); n++; }
    }
    return false;
  }

  /** Returns true when it ran out of time and should be called again. */
  function pumpSf() {
    const size = sfPool.size || 1;
    for (let guard = 0; guard < 64; guard++) {
      // With one job waiting behind every worker only an urgent goal can start, and those come first.
      const full = running.size >= size + 1;
      let t = null;
      let cut = false;
      for (const g of sfGoals(full)) {
        if (!running.has(g.slot) && !failedOut(g)) { t = g; break; }
        if (over()) { cut = true; break; }
      }
      if (cut) return true;
      if (!t) return false;
      let limit = size + 1;
      if (t.depth > T.fast || t.urgent === 0) limit = size; // one short job may wait in the pool so that no worker sits idle
      if (running.size >= limit) {
        // Something urgent pushes the least urgent running work aside.
        if (t.urgent > 0) return false;
        let worst = null;
        for (const r of running.values()) if (r.urgent > 0 && (!worst || cost(r) > cost(worst))) worst = r;
        if (!worst) return false;
        drop(worst);
      }
      start(t);
      if (t.urgent > 0 && over()) return true;
    }
    return false;
  }

  function start(t) {
    running.set(t.slot, t);
    count.jobs++;
    // Work for the position on the board is urgent for the pool too: it pushes aside the pool's own warm-up
    // searches and anything another caller queued. Think-ahead stays below the pool's urgent mark.
    const pr = t.urgent === 0 ? URGENT : (2 - t.urgent) * 10;
    const opts = { multipv: t.k, depth: t.depth, priority: T.priorityHighFirst ? pr : -pr, pvMax: T.pv };
    // Results on the way are wanted only from the first depth that tells more than what is known already.
    let from = 2;
    if (t.kind === 'open') from = Math.max(T.minShow, (t.node.top?.depth ?? 0) + 1);
    else if (t.kind !== 'sweep') {
      let known = 99;
      for (const u of t.moves) known = Math.min(known, t.node.lines.get(u)?.depth ?? 0);
      from = Math.max(T.minShow, known + 1);
    }
    if (from < t.depth) {
      opts.updateFrom = from;
      opts.onUpdate = timed((r) => {
        if (dead || t.dropped || !r?.lines?.length) return;
        take(t, r, false);
        // No new search starts on a result on the way, but the stored answers it changed are built again now.
        if (stale.size && rebuild(3, T.sliceMs / 2)) later();
      }, 'update:' + t.kind);
    }
    if (t.moves) opts.searchmoves = t.moves;
    try { t.job = sfPool.analyse(t.node.fen, opts); } catch {
      // The pool refuses positions that cannot exist (the tracker can be wrong). Never ask about this one again.
      running.delete(t.slot);
      t.node.broken = true;
      return false;
    }
    const failed = () => {
      const id = idOf(t);
      fails.set(id, (fails.get(id) ?? 0) + 1);
      if (fails.size > 500) fails.delete(fails.keys().next().value);
    };
    t.job.promise.then(timed((r) => {
      if (dead) return;
      const whole = !!r?.lines?.length && r.depth >= t.depth;
      if (t.dropped) { if (whole) take(t, r, true); return; }
      running.delete(t.slot);
      // A search that someone else stopped (pool.cancelAll, a closing pool) still tells something, but it is
      // not finished, so it is filed like the results that arrive on the way.
      if (r?.lines?.length) take(t, r, whole || !r.cancelled);
      // An engine that comes back without the depth asked for must not be asked forever. A search that
      // someone else stopped is simply asked again.
      if (!whole && !r?.cancelled) failed();
      pump();
    }, 'done:' + t.kind), timed(() => {
      if (dead || t.dropped) return;
      running.delete(t.slot);
      failed();
      pump();
    }));
    return true;
  }

  /** Files a Stockfish answer. `end` is false for the shallower results that arrive on the way. */
  function take(t, r, end) {
    const { node } = t;
    // A score marked as a bound is not the score of the move, only a limit for it.
    const lines = r.lines.filter((l) => l && !l.bound);
    if (!lines.length) return;
    const depth = r.depth || t.depth;
    if (!end && t.kind !== 'sweep' && lines.length < t.k) return;
    if (t.kind === 'sweep') takeSweep(t, lines, depth, end);
    else {
      if (!end && depth < T.minShow) return;
      if (node.addLines(lines, depth, t.kind, lines.length >= t.k)) node.fresh = now();
      // A mate or a forced line can end a search early, that is as good as the full depth.
      if (end && depth >= t.depth && t.kind === 'open') node.opened(t.depth);
    }
    if (node === cur) announce();
    // The stored answer follows every finished search. For a position the bot can move into right now it also
    // follows the results on the way, so that its move finds a suggestion that needs no more work.
    else if (t.kind !== 'sweep' && node.pos.turn === me && (end || near.has(node.key))) stale.add(node);
    settleDemands();
  }

  function takeSweep(t, lines, depth, end) {
    const { node } = t;
    node.addLines(lines, depth, 'group');
    node._order = null;
    for (const l of lines) {
      if (depth < 2) break;
      const k = node.kid(l.uci);
      if (!k) continue;
      const f = kidNode(k);
      if (l.pv?.length > 1 && !f.term) {
        const line = { uci: l.pv[1], pv: l.pv.slice(1), ...flipScore(l) };
        if (!f.top || f.top.depth < depth) {
          f.addLines([line], depth - 1, 'group');
          f.fresh = now();
          // While the bot is to move on the board its answers are built as soon as they are deep enough to be
          // shown (in slices), so a bot that moves at once still gets a plain lookup.
          if (end || (node === cur && depth - 1 >= T.minShow)) stale.add(f);
        }
      }
      if (f === cur) announce();
    }
    if (end) {
      node.sweep.done.add(t.part);
      if (node.sweep.done.size === node.sweep.parts.length) node.sweepDepth = T.sweep;
    }
  }

  // ---------------------------------------------------------------- running the nets

  /** Positions that a net should look at, most urgent first, as [engineId, node]. */
  function* netGoals() {
    if (!cur || cur.term) return;
    const show = chosenNet();
    const hum = humanId();
    const all = [...nets.keys()];
    if (cur.pos.turn === me) {
      if (show) yield [show, cur];
      const next = nextBotNodes(cur);
      for (const d of demands) if (hum) yield [hum, d.node];
      for (const id of all) yield [id, cur];
      if (hum) for (const g of next) yield [hum, g];
      if (show) for (const g of next.slice(0, 3)) for (const k of likely(g)) yield [show, kidNode(k)];
      return;
    }
    if (hum) yield [hum, cur];
    if (show) for (const k of likely(cur)) yield [show, kidNode(k)];
    for (const id of all) if (id !== show) for (const k of likely(cur).slice(0, 12)) yield [id, kidNode(k)];
    if (hum) for (const k of likely(cur).slice(0, 3)) { const g = nextBotNodes(kidNode(k))[0]; if (g) yield [hum, g]; }
  }

  /** Returns true when it ran out of time before every free net had its batch. */
  function pumpNets() {
    let more = false;
    for (const [id, e] of nets) {
      if (!e.ready || e.busy || e.fails >= 3) continue;
      // A look that found nothing is not repeated at once. New positions and settings clear the wait.
      if (e.quietUntil > wall()) continue;
      const pid = polId(id);
      const cap = Math.max(4, Math.min(e.engine.maxBatch ?? 64, Math.floor(T.netMs / e.perFen)));
      const batch = [];
      let cut = false;
      for (const [gid, n] of netGoals()) {
        if (gid !== id || n.pol.has(pid) || n.term || batch.includes(n)) continue;
        batch.push(n);
        // The position on the board goes alone, nothing else may slow it down.
        if (n === cur || batch.length >= cap) break;
        // Listing a position for the first time works out its moves. A batch that takes too long to put
        // together goes out as it is, the rest follows in the next one.
        if (over()) { cut = true; break; }
      }
      if (!batch.length) { if (cut) more = true; else e.quietUntil = wall() + T.netQuietMs; continue; }
      askNet(e, pid, batch);
    }
    return more;
  }
  const wakeNets = () => { for (const e of nets.values()) e.quietUntil = 0; };

  function askNet(e, pid, batch) {
    e.busy = true;
    count.netCalls++;
    count.netFens += batch.length;
    const t0 = now();
    Promise.resolve().then(() => e.engine.policy(batch.map((n) => n.fen), { level: settings.level })).then(timed((res) => {
      if (dead) return;
      e.busy = false;
      if (e.fails) { e.fails = 0; world++; }
      const ms = (now() - t0) / batch.length;
      e.perFen = Math.max(0.05, e.perFen * 0.7 + ms * 0.3);
      for (let i = 0; i < batch.length; i++) {
        const n = batch[i];
        n.addPolicy(pid, res?.[i] ?? []);
        n.fresh = now();
        if (n !== cur && n.pos.turn === me) stale.add(n);
      }
      if (batch.includes(cur)) announce();
      settleDemands();
      pump();
    }, 'net'), timed(() => { e.busy = false; e.fails++; world++; pump(); }, 'net'));
  }

  // ---------------------------------------------------------------- line trees

  /** Bot replies to a user's move, the answers to them and one more step on the main line. */
  function tree(from, uci, node) {
    const out = { uci, san: from.sanFor(uci), replies: [] };
    const own = from.lines.get(uci);
    if (own) put(out, own);
    if (node.term) { if (node.term === 'mate') { delete out.cp; out.mate = 1; } return out; }
    const known = !!policyOf(node, humanId());
    for (const k of likely(node).slice(0, 3)) {
      const r = reply(node, k, known);
      if (r) out.replies.push(r);
    }
    const main = out.replies[0];
    if (main?.answer) {
      const f = kidNode(node.kid(main.uci));
      const gk = f.kid(main.answer.uci);
      const g = gk && kidNode(gk);
      if (g && !g.term) {
        let nx = g.sweepDepth ? reply(g, likely(g)[0], !!policyOf(g, humanId())) : null;
        const pv = f.lines.get(main.answer.uci)?.pv ?? [];
        if (!nx?.answer && pv[1] && g.kid(pv[1])) {
          nx = { uci: pv[1], san: g.sanFor(pv[1]) };
          const f2 = kidNode(g.kid(pv[1]));
          if (pv[2] && f2.kid(pv[2])) nx.answer = { uci: pv[2], san: f2.sanFor(pv[2]) };
        }
        if (nx) main.next = [nx];
      }
    }
    return out;
  }

  const put = (o, l) => { if (l.mate != null) o.mate = l.mate; else if (l.cp != null) o.cp = l.cp; return o; };

  function reply(node, k, known) {
    const f = kidNode(k);
    const r = { uci: k.uci, san: node.sanFor(k.uci) };
    if (known) r.p = k.p;
    if (f.term) { if (f.term === 'mate') r.mate = -1; else r.cp = 0; return r; }
    const l = node.lines.get(k.uci);
    if (f.topLine) put(r, f.topLine); else if (l) put(r, flipScore(l));
    const a = make(f)?.moves[0];
    if (a) r.answer = put({ uci: a.uci, san: a.san }, a);
    return r;
  }

  function settleDemands() {
    for (const d of demands) {
      const g = demandGoals(d).next();
      const waitNet = humanId() && nets.get(humanId()).ready && !policyOf(d.node, humanId()) && nets.get(humanId()).fails < 3;
      if (g.done && !waitNet) d.finish();
    }
  }

  // ---------------------------------------------------------------- stats

  function coverage() {
    if (!cur || cur.term) return { done: 0, total: 0, share: 0, checked: 0 };
    const root = cur.pos.turn === me ? nextBotNodes(cur)[0] : cur;
    if (!root) return { done: 0, total: 0, share: 0, checked: 0 };
    let done = 0;
    let checked = 0;
    let share = 0;
    const l = likely(root);
    for (const k of l) {
      const n = store.peek(k.key);
      if (!answered(n)) continue;
      done++;
      share += k.p;
      if (n.term || n.top.depth >= T.fast) checked++;
    }
    return { done, total: l.length, share: Math.min(1, share), checked };
  }

  function stats(force) {
    if (!listeners.stats.size) return;
    const t = now();
    if (!force && t - lastStats < T.statsMs) return;
    const s = snapshot();
    const g = `${s.coverage.done}/${s.coverage.total}/${s.coverage.checked}/${s.hits}/${s.lookups}`;
    if (!force && g === statsSig) return;
    statsSig = g;
    lastStats = t;
    fire('stats', s);
  }

  function snapshot() {
    return { ...count, page: { ...page, hist: [...page.hist], seconds: (wall() - page.t0) / 1000 }, coverage: coverage(), positions: store.size, running: running.size, botMix: { ...mix }, fen: cur?.fen ?? null };
  }

  // ---------------------------------------------------------------- public

  const plyOf = (n) => n.pos.full * 2 + n.pos.turn;

  function remember(node) {
    const ply = plyOf(node);
    while (history.length && history[history.length - 1].ply >= ply) history.pop(); // stepped back or new game
    if (history.length && ply - history[history.length - 1].ply > 8) history = [];
    history.push({ ply, key: node.key });
  }

  function setPosition(fen, { myColor } = {}) {
    if (dead || typeof fen !== 'string' || fen.length < 15) return null;
    const t0 = now();
    const side = myColor == null ? me : myColor[0] === 'b' ? 1 : 0;
    const key = keyOf(fen);
    let node = store.peek(key);
    const prev = cur;
    if (prev && node === prev && side === me && fen === node.fen) {
      return node.pos.turn === me ? dress(node, build(node, keep), true) : null;
    }
    me = side;
    store.epoch++;
    if (!node) node = store.get(key, fen);
    else if (node.fen !== fen) node.setFen(fen);
    cur = node;
    store.pin = node; // think-ahead fills the cache, the position on the board never falls out of it
    keep = null;
    seenAt = t0;
    let out = null;
    if (node.pos.turn === me) {
      tableVer = node.top ? node.ver : 0;
      const val = build(node);
      out = dress(node, val, true);
      count.lookups++;
      if (out) { count.hits++; keep = sticky(val); lastOut = val; } else lastOut = null;
      const ms = now() - t0;
      count.lookupMs += ms;
      count.lookupMax = Math.max(count.lookupMax, ms);
    } else { tableVer = 0; lastOut = null; }
    remember(node);
    // Everything else waits until the caller has drawn the answer (the caller draws in the same task, this runs
    // as the next one). Without an answer it starts at once. `soon` and not a timer: setting a timer was half the
    // cost of a lookup, and a timer of 0 ms is held back for 1 to 4 ms by browsers.
    const rest = timed(() => { if (cur === node) moved(prev, node, fen); }, 'moved');
    if (out) soon(rest); else queueMicrotask(rest);
    return out;
  }

  function moved(prev, node, fen) {
    if (dead) return;
    store.touch(node);
    wakeNets();
    near = new Set();
    if (node.pos.turn !== me && !node.term) {
      for (const k of node.kids) {
        near.add(k.key);
        // What was worked out for these positions while they were two moves away may be newer than their
        // stored answer.
        const n = store.peek(k.key);
        if (n && n.top && n.sug?.ver !== n.ver) stale.add(n);
      }
    }
    if (prev && prev.pos.turn !== me && node.pos.turn === me) {
      const k = prev.kids.find((x) => x.key === node.key);
      if (k) learn(prev, k.uci);
    }
    const keys = relevantKeys();
    for (const t of [...running.values()]) if (!keys.has(t.node.key)) drop(t);
    pump();
    stats(true);
  }

  function setSettings(s) {
    const next = { ...settings };
    if (typeof s?.engineId === 'string' && s.engineId) next.engineId = s.engineId;
    // A level that is not a number would switch every safety margin off, so it is not taken.
    if (Number.isFinite(s?.level)) next.level = Math.min(1, Math.max(0, s.level));
    if (next.engineId === settings.engineId && next.level === settings.level) return;
    settings = next;
    keep = null;
    world++;
    wakeNets();
    if (cur && !dead) {
      announce();
      // The stored answers to the bot's moves were built for the old settings. They are built again in the
      // background from the same facts, so the next lookup is still a plain read.
      if (cur.pos.turn !== me) for (const k of cur.kids) { const n = store.peek(k.key); if (n && n.sug) stale.add(n); }
      queueMicrotask(timed(pump, 'settings'));
    }
  }

  function lines(fen, uci) {
    const from = store.get(keyOf(fen), fen);
    const k = from.kid(uci);
    if (!k) return Promise.reject(new Error(`not a legal move: ${uci}`));
    const node = kidNode(k);
    return new Promise((resolve) => {
      const d = { node };
      d.finish = () => { if (!demands.delete(d)) return; clearTimer(d.timer); resolve(tree(from, uci, node)); };
      demands.add(d);
      if (node.term || dead) { d.finish(); return; }
      d.timer = setTimer(timed(d.finish), T.linesMs);
      if (!cur) { cur = from; store.pin = from; me = from.pos.turn; }
      settleDemands();
      if (demands.has(d)) pump();
    });
  }

  function dispose() {
    dead = true;
    stale.clear();
    for (const t of running.values()) t.job?.cancel();
    running.clear();
    for (const d of [...demands]) d.finish();
    listeners.suggestion.clear();
    listeners.stats.clear();
  }

  return {
    setSettings: timed(setSettings), setPosition: timed(setPosition, 'setPosition'), lines: timed(lines), dispose, setNetEngine,
    on(name, cb) { listeners[name].add(cb); return () => listeners[name].delete(cb); },
    /** The current suggestion with the newest facts, or null. */
    current: () => (cur && cur.pos.turn === me ? dress(cur, build(cur, keep), false) : null),
    stats: snapshot,
    settings: () => ({ ...settings }),
    idle: () => running.size === 0 && [...nets.values()].every((e) => !e.busy),
    debug: { kinds, long, trace, store, likely: (fen) => likely(store.get(keyOf(fen), fen)), running },
  };
}
