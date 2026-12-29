// Think-ahead, safety and move choice. Pure logic, runs in the browser and in Node.
//
// The table holds raw Stockfish lines for positions where the user is to move. The shown moves are picked
// from those lines when an entry is stored, so the net can come in later without a new search.
// Nothing ever waits for the net. Stockfish answers first and the entry is re-ordered when the net is done.
// A higher `priority` number is searched sooner by the pool.
//
// Who orders the user's moves is the chooser: a net, a UCI engine from `proposers` (docs/ENGINES.md) or the
// tiny engine on the page. All three give a short ranked list per position through policy(). Stockfish still
// checks and scores every shown move, and each move says who proposed it in `by`.
//
// Other engines (setOthers, off by default) say what they would play in the position on the board. They are asked
// after the picked engine has its answer, never before, and they never touch the table or the shown moves.
//
// The stronger move (setStronger, off until asked for) is Stockfish's best move when it is clearly better than the marked one
// (core/stronger.js). It is read from the lines that are there already, no search is made for it.
//
// The likely reply (setReply, off by default) is the move the other side will most likely play. The human net is asked
// as a player of that side's rating. The same answer orders the think-ahead, which would have asked the net about these
// positions anyway, so with a human net picked it costs no extra work. Without the net, or for a very strong opponent,
// it is Stockfish's best reply, read from the lines and the table that are there already. No search is made for it.
//
// The premove (setPremove, off by default) is a move the user can enter while the other side still thinks. The rule is in
// core/premove.js and is fed from the table. A few short searches fill what the table does not have. They start when every
// move of the other side has its first answer, and they go with the position.
import { Chess } from '../core/chess.js';
import { lookup as bookLookup } from './book.js';
import { search as miniSearch } from './mini/index.js';
import { rankMoves } from './likely.js';
import { quickSafe } from './safety.js';
import { MAX_OTHERS } from './registry.js';
import { isStronger } from '../core/stronger.js';
import { judgePremove, expectedReply } from '../core/premove.js';

/** Up to this rating the other side is imitated by the human net, above it plays Stockfish's best reply. */
export const REPLY_NET_MAX = 2400;
const BOT = '#bot'; // the human net asked as the other side, a lane of its own next to the net's own one

// Depths are tuned for two single-thread workers on a phone (about 100 to 200 thousand nodes a second each).
const DEFAULTS = {
  quickDepth: 5, // first think-ahead pass, covers every bot move in well under a second
  tableDepth: 8, // second pass
  deepDepth: 11, // third pass, for a slow bot
  fastDepth: 8, // first full answer when the table had nothing
  refineDepth: 14, // final answer on the user's turn
  entryMs: 400, // limit for one think-ahead search
  deepMs: 800,
  refineMs: 1500,
  scoreDepth: 12, // one look at the position after the user's move, when that move had no score yet
  scoreMs: 300,
  multipv: 4,
  shown: 3,
  minHumanP: 0.03,
  extraMoves: 3, // at most this many net moves outside Stockfish's list get their own check
  extraP: 0.06,
  balancedMargin: 30,
  orderWaitMs: 15, // short grace for the net's order of the bot's moves, then simple rules decide
  policyWaitMs: 300, // only for lines()
  netSliceMs: 120, // batches are sized so that the net is free again after about this long
  policyBatch: 8,
  agreeTop: 3, // 'agree' wants a move among this many first choices of the net
  agreeP: 0.1, // with at least this share
  agreeMargin: 40, // and this close to Stockfish's best move
  miniMs: 6,
  instantMs: 10, // whole budget of the first answer without Stockfish
  aheadMoves: 3, // while the user thinks, look past this many of the suggested moves
  aheadDeep: 12, // bot replies per suggested move that also get the second pass
  aheadHuman: 4,
  lineReplies: 4,
  maxEntries: 4000,
  replyNetMax: REPLY_NET_MAX,
};
const HELPERS = { book: bookLookup, mini: miniSearch, likely: rankMoves, quickSafe };
const PRIO = { now: 100, refine: 80, lines: 70, table: 60, score: 50, others: 45, reply: 44, premove: 42, extra: 41, second: 40, deep: 30, ahead: 10 };
/** Ids the brain knows by itself. Any other id is a net from netEngines or a UCI engine from proposers. */
export const MODES = ['stockfish', 'balanced', 'agree', 'instant'];
const INSTANT = 'instant';
const RANK_P = [0.6, 0.25, 0.15];

/** Position part of a FEN, without the move counters. */
export function posKey(fen) {
  let spaces = 0;
  for (let i = 0; i < fen.length; i++) {
    if (fen.charCodeAt(i) === 32 && ++spaces === 4) return fen.slice(0, i);
  }
  return fen;
}

/** One number for ordering. Any mate beats any centipawn score. */
export function scoreOf(s) {
  if (s.mate != null) return s.mate > 0 ? 100000 - s.mate : -100000 - s.mate;
  return s.cp ?? 0;
}

/** How many centipawns below the best move a shown move may be. Always under one pawn. */
export function dropLimit(level) {
  return 90 - 50 * Math.min(1, Math.max(0, level ?? 0.5));
}

export function isSafe(s, best, level) {
  const v = scoreOf(s);
  const b = scoreOf(best);
  if (v >= b) return true;
  if (s.mate != null && s.mate <= 0) return false; // walks into mate, or into a quicker one
  if (best.mate != null && best.mate > 0) return s.mate > 0 || s.cp >= 500; // slower win is still a win
  if (best.mate != null) return true;
  return b - v <= dropLimit(level);
}

/** Balanced mode. Is this move about as strong as the best one? */
export function isClose(s, best, margin) {
  if (best.mate != null && best.mate > 0) return s.mate > 0 && s.mate <= best.mate + 1;
  if (best.mate != null || s.mate != null) return scoreOf(s) >= scoreOf(best);
  return best.cp - s.cp <= margin;
}

/**
 * Pick the shown moves.
 * lines are Stockfish lines from the user's side, policy is the net's list or null.
 * mode 'net' is the net's order over the safe moves, 'stockfish' is Stockfish's order,
 * 'balanced' is the net's order over the moves close to the best one, then Stockfish's order.
 * 'agree' shows only the moves of agreeLines(), and Stockfish's best move alone when there is none.
 */
export function chooseMoves({
  lines, policy, level, sanOf, shown = 3, minP = 0.03, keepUci, mode = policy ? 'net' : 'stockfish', margin = 30,
  agree,
}) {
  const known = lines.filter((l) => sanOf.has(l.uci) && (l.cp != null || l.mate != null))
    .sort((a, b) => scoreOf(b) - scoreOf(a));
  if (!known.length) return [];
  const best = known[0];
  const pOf = new Map((policy ?? []).map((m) => [m.uci, m.p]));
  const safe = known.filter((l) => isSafe(l, best, level));
  const p = (l) => ((pOf.get(l.uci) ?? 0) >= minP ? pOf.get(l.uci) : 0);
  if (mode === 'agree') {
    const both = agreeLines(safe, best, policy, agree);
    safe.length = 0;
    safe.push(...(both.length ? both : [best]));
  } else if (policy?.length && mode !== 'stockfish') {
    // Moves the net hardly considers come last, in Stockfish's order.
    const rank = mode === 'balanced' ? (l) => (isClose(l, best, margin) ? 1 + p(l) : 0) : p;
    safe.sort((a, b) => rank(b) - rank(a) || scoreOf(b) - scoreOf(a));
  } else if (keepUci) {
    // Do not flip the highlighted move over a few centipawns of search noise.
    const i = safe.findIndex((l) => l.uci === keepUci);
    if (i > 0 && scoreOf(best) - scoreOf(safe[i]) <= 15) safe.unshift(...safe.splice(i, 1));
  }
  return safe.slice(0, shown).map((l) => {
    const m = { uci: l.uci, san: sanOf.get(l.uci), pv: l.pv?.length ? [...l.pv] : [l.uci], agree: [], safe: true };
    if (l.mate != null) m.mate = l.mate; else m.cp = l.cp;
    if (pOf.has(l.uci)) m.humanP = pOf.get(l.uci);
    return m;
  });
}

/**
 * The lines that the net ranks high and Stockfish likes too, the net's favourite first.
 * lines are safe lines, best is Stockfish's best one.
 */
export function agreeLines(lines, best, policy, { top = 3, minP = 0.1, margin = 40 } = {}) {
  const liked = new Map((policy ?? []).slice(0, top).filter((m) => m.p >= minP).map((m) => [m.uci, m.p]));
  return lines.filter((l) => liked.has(l.uci) && isClose(l, best, margin))
    .sort((a, b) => liked.get(b.uci) - liked.get(a.uci) || scoreOf(b) - scoreOf(a));
}

const squareName = (i) => 'abcdefgh'[i & 7] + (8 - (i >> 4));

/**
 * Every legal move as { uci, san, after }. The verbose list of chess.js builds two FENs and more for each move,
 * which is slow on a phone, so this uses the internal generator (present in chess.js 1.x) when it is there.
 */
export function listMoves(fen) {
  const c = new Chess(fen);
  if (!c._moves || !c._moveToSan || !c._makeMove || !c._undoMove) {
    return c.moves({ verbose: true }).map((m) => ({ uci: m.from + m.to + (m.promotion ?? ''), san: m.san, after: m.after }));
  }
  const all = c._moves({ legal: true });
  return all.map((m) => {
    const san = c._moveToSan(m, all);
    c._makeMove(m);
    const after = c.fen();
    c._undoMove();
    return { uci: squareName(m.from) + squareName(m.to) + (m.promotion ?? ''), san, after };
  });
}

/** SAN for a few moves, without working out the rest. Moves that are not legal are left out. */
function sanFor(fen, ucis, out = new Map()) {
  const todo = ucis.filter((u) => !out.has(u));
  if (!todo.length) return out;
  const c = new Chess(fen);
  if (!c._moves || !c._moveToSan) {
    for (const m of listMoves(fen)) if (todo.includes(m.uci)) out.set(m.uci, m.san);
    return out;
  }
  const all = c._moves({ legal: true });
  for (const m of all) {
    const u = squareName(m.from) + squareName(m.to) + (m.promotion ?? '');
    if (todo.includes(u)) out.set(u, c._moveToSan(m, all));
  }
  return out;
}

const score = (s) => (s?.mate != null ? { mate: s.mate } : s?.cp != null ? { cp: s.cp } : {});
const colour = (c) => (c === 'black' || c === 'b' ? 'b' : 'w');
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms, null); t.unref?.(); });
const collection = (c) => (!c ? [] : c instanceof Map ? [...c] : Array.isArray(c) ? c.map((e) => [e.id, e]) : Object.entries(c));

/**
 * helpers can replace or switch off (null) the small modules: { book, mini, likely, quickSafe }.
 * engineId 'stockfish', 'balanced', 'agree' and 'instant' are always there (MODES). Any other id is a net from
 * netEngines or a UCI engine from proposers. Both collections are read live, engines come and go while the app runs.
 * spares (id -> engine) holds what was loaded only for setOthers(). It has no say in the shown moves.
 */
export function createBrain({ sfPool, netEngines, proposers, spares, now = () => performance.now(), options, helpers } = {}) {
  const opt = { ...DEFAULTS, ...options };
  const help = { ...HELPERS, ...helpers };
  const listeners = { suggestion: new Set(), stats: new Set(), score: new Set(), others: new Set(), reply: new Set(), stronger: new Set(), premove: new Set() };
  const table = new Map(); // key -> entry
  const noMoves = new Set(); // keys where the game is over
  const tasks = new Set();
  const solving = new Map(); // key -> running solve task
  let lists = new Map(); // key -> legal moves of a bot position
  let lanes = new Map(); // net id -> { cache, pending }
  const netBusy = new Set();
  const netMs = new Map(); // engine -> ms per position
  let settings = { engineId: 'stockfish', level: 0.5 };
  let gen = 0; // goes up when the settings change, entries then pick their moves again
  let cur = null; // { fen, key, myTurn, t0 }
  let coverage;
  let refreshStats = null;
  let others = []; // ids of the other engines that are asked too
  let othersRun = 0;
  let reply = null; // the rating of the other side while its likely reply is wanted, or null
  let replyRun = 0;
  let stronger = false; // is a clearly stronger move of Stockfish wanted
  let premoveOn = false; // is a safe premove wanted
  const premoveWork = { positions: 0, shown: 0, searches: 0, solves: 0 }; // what the switch costs, for the rigs
  let lookupMs = 0;
  let disposed = false;

  const emit = (type, data) => {
    for (const cb of listeners[type]) {
      try { cb(data); } catch (e) { console.error(e); }
    }
  };

  // ---- nets. Engines may be added while the app runs, so this looks at the live collection each time.

  const nets = () => collection(netEngines);
  const net = (id) => nets().find(([k]) => k === id)?.[1] ?? null;

  // The tiny engine as a chooser. One position per turn of the event loop, so camera frames get in between.
  const mini = help.mini && {
    id: INSTANT,
    ready: Promise.resolve(),
    async policy(fens) {
      const out = [];
      for (const fen of fens) {
        await sleep(0);
        try {
          const { lines } = help.mini(fen, { depth: 4, timeMs: opt.miniMs, multipv: RANK_P.length });
          out.push(lines.slice(0, RANK_P.length).map((l, i) => ({ uci: l.uci, p: RANK_P[i] })));
        } catch { out.push([]); }
      }
      return out;
    },
  };
  const spare = (id) => collection(spares).find(([k]) => k === id)?.[1] ?? null;
  /** Anything that can rank moves: a net, a UCI engine or the tiny engine. */
  const imitator = () => (reply != null && reply <= opt.replyNetMax ? net(guide()) ?? spare('maia') : null);
  const provider = (id) => (id === BOT ? imitator() : id === INSTANT ? mini || null : net(id) ?? collection(proposers).find(([k]) => k === id)?.[1] ?? spare(id));

  /** The net that gives humanP and the order of the bot's moves. */
  function guide() {
    const all = nets();
    return (all.find(([k]) => k === settings.engineId) ?? all.find(([k]) => k === 'maia') ?? all[0])?.[0] ?? null;
  }
  /** Who orders the moves of the other side. The guide, or the same net playing at the rating that was set. */
  const orderer = () => (imitator() ? BOT : guide());
  function mode() {
    const id = settings.engineId;
    if (id === 'stockfish') return 'stockfish';
    if (id === 'balanced' || id === 'agree') return id;
    return provider(id) ? 'net' : 'stockfish'; // an engine that is not loaded (yet) leaves the choice to Stockfish
  }
  /** Who orders the user's moves. null means Stockfish alone. */
  function chooser() {
    const m = mode();
    if (m === 'stockfish') return null;
    return m === 'net' ? settings.engineId : guide();
  }
  const agreeOpt = () => ({ top: opt.agreeTop, minP: opt.agreeP, margin: opt.agreeMargin });

  function lane(id) {
    if (!lanes.has(id)) lanes.set(id, { id, cache: new Map(), pending: new Map(), deep: new Set() });
    return lanes.get(id);
  }
  const policyOf = (id, key) => (id ? lanes.get(id)?.cache.get(key) : null) ?? null;

  /**
   * Ask a net or an engine about a position. Resolves to its list, or null when it failed or is no longer wanted.
   * deep asks an engine that can think longer (engine.deep) once more, for the position on the board.
   */
  function want(id, fen, priority, deep = false) {
    const engine = id ? provider(id) : null;
    if (!engine || disposed) return Promise.resolve(null);
    const l = lane(id);
    const key = posKey(fen);
    const again = deep && !!engine.deep && !l.deep.has(key);
    if (l.cache.has(key) && !again) return Promise.resolve(l.cache.get(key));
    let item = l.pending.get(key);
    if (!item) {
      item = { key, fen, priority, deep: again };
      item.promise = new Promise((r) => { item.resolve = r; });
      l.pending.set(key, item);
    }
    item.deep ||= again;
    item.priority = Math.max(item.priority, priority);
    queueMicrotask(() => pumpNet(l));
    return item.promise;
  }

  /** Two lanes can share one net: its own and the one of the other side. The most urgent question goes first. */
  function urgent(engine, l) {
    if (reply == null) return l;
    const top = (x) => Math.max(...[...x.pending.values()].map((q) => q.priority));
    let best = l;
    for (const x of lanes.values()) if (x !== l && x.pending.size && provider(x.id) === engine && (!best.pending.size || top(x) > top(best))) best = x;
    return best;
  }

  // One batch at a time, so a new position never waits behind a long row of old ones.
  async function pumpNet(l) {
    const engine = provider(l.id);
    if (!engine || disposed || lanes.get(l.id) !== l || !l.pending.size || netBusy.has(engine)) return;
    netBusy.add(engine);
    let batch = [];
    let out = [];
    try {
      await engine.ready;
      l = urgent(engine, l);
      const waiting = [...l.pending.values()].sort((a, b) => b.priority - a.priority);
      const size = Math.max(1, Math.min(opt.policyBatch, Math.floor(opt.netSliceMs / (netMs.get(engine) ?? opt.netSliceMs / 2))));
      const first = waiting[0];
      batch = first && (first.priority >= PRIO.now || first.deep) ? [first] : waiting.filter((x) => !x.deep).slice(0, size);
      if (batch.length) {
        const t = now();
        const deep = !!batch[0].deep;
        out = await engine.policy(batch.map((x) => x.fen), { level: settings.level, deep, priority: batch[0].priority, waiting: waiting.length, ...(l.id === BOT && { elo: reply, oppoElo: reply }) });
        if (!deep && out?.every((o) => o)) netMs.set(engine, Math.max(0.1, (now() - t) / batch.length));
      }
    } catch { /* without the net Stockfish decides alone */
      if (!batch.length) batch = [...l.pending.values()];
    }
    netBusy.delete(engine);
    if (disposed) return;
    if (provider(l.id) !== engine) {
      // The engine was shut down while it worked. Nothing is remembered, a later engine asks again.
      for (const x of batch) { if (l.pending.get(x.key) === x) l.pending.delete(x.key); x.resolve(null); }
      for (const next of lanes.values()) pumpNet(next);
      return;
    }
    if (lanes.get(l.id) === l) {
      if (l.cache.size > opt.maxEntries) { l.cache.clear(); l.deep.clear(); }
      batch.forEach((x, i) => {
        // The question was dropped (drop). Whoever still waits for this position stays in line and is asked again.
        if (out?.[i] === null) return;
        const other = l.pending.get(x.key);
        l.pending.delete(x.key);
        if (other && other !== x) batch.push(other); // asked again while this one ran, the same answer serves both
        const got = out?.[i]?.length ? out[i] : null;
        if (x.deep) {
          l.deep.add(x.key);
          if (!got && l.cache.get(x.key)) return; // the longer look gave nothing, the first answer stays
        }
        l.cache.set(x.key, got);
        if (got) onPolicy(l.id, x);
      });
    }
    for (const x of batch) x.resolve(lanes.get(l.id) === l ? l.cache.get(x.key) ?? null : null);
    for (const next of lanes.values()) pumpNet(next);
  }

  function onPolicy(id, { key }) {
    if (id === BOT) return; // about a position of the other side, guessReply() waits for it
    if (others.length && id !== chooser() && !net(id)) return; // only one of the other engines, askOthers() waits for it
    const entry = table.get(key);
    if (!entry) return;
    if (id === chooser() && missing(entry.lines, key, entry.tried).length) addNetMoves(entry);
    else if (cur?.key === key && cur.myTurn) publish(entry, 'refined');
    else pick(entry);
    refreshStats?.();
  }

  // ---- Stockfish

  // A task groups engine jobs so they can be dropped together. A cancelled wait gives null,
  // whatever the pool does with a cancelled promise.
  function createTask(key) {
    const jobs = new Set();
    let stop;
    const stopped = new Promise((r) => { stop = r; });
    const task = {
      key, cancelled: false, asked: 0,
      async search(fen, o) {
        if (task.cancelled || disposed) return null;
        let job;
        try {
          job = sfPool.analyse(fen, o);
          jobs.add(job);
          return await Promise.race([job.promise, stopped]);
        } catch { return null; } finally { jobs.delete(job); }
      },
      cancel() {
        if (task.cancelled) return;
        task.cancelled = true;
        tasks.delete(task);
        if (solving.get(key) === task) solving.delete(key);
        for (const j of jobs) j.cancel();
        stop(null);
      },
      end() { tasks.delete(task); if (solving.get(key) === task) solving.delete(key); },
    };
    tasks.add(task);
    return task;
  }

  /** Moves the chooser likes that Stockfish has not scored in these lines. */
  function missing(lines, key, tried) {
    const pol = policyOf(chooser(), key);
    if (!pol) return [];
    return pol.slice(0, opt.extraMoves)
      .filter((m) => m.p >= opt.extraP && !tried?.has(m.uci) && !lines.some((l) => l.uci === m.uci)).map((m) => m.uci);
  }

  /** Work out the user's answer in a position where the user is to move. Gives a table entry or null. */
  function solve(fen, o) {
    const key = posKey(fen);
    const have = table.get(key);
    if (have && have.asked >= o.depth) return Promise.resolve(have);
    const running = solving.get(key);
    if (running && running.asked >= o.depth) {
      // The same search may be waiting far back in the queue, from when it was only a guess.
      if (running.priority >= o.priority - 1) return running.promise;
      running.cancel();
    }
    const task = createTask(key);
    task.asked = o.depth;
    task.priority = o.priority;
    solving.set(key, task);
    task.promise = runSolve(task, fen, key, o)
      .catch((e) => { console.error(e); return null; })
      .finally(() => task.end());
    return task.promise;
  }

  async function runSolve(task, fen, key, { depth, priority, movetime = opt.entryMs, direct = false, onUpdate }) {
    const main = await task.search(fen, { multipv: opt.multipv, depth, movetime, priority, onUpdate });
    if (task.cancelled || !main) return null;
    if (!main.lines?.length) { if (!main.depth) noMoves.add(key); return null; }
    let lines = main.lines;
    const extra = missing(lines, key);
    if (extra.length) {
      const more = await task.search(fen, { multipv: extra.length, depth, movetime, searchmoves: extra, priority });
      if (task.cancelled) return null;
      if (more?.lines) lines = lines.concat(more.lines.filter((l) => extra.includes(l.uci)));
    }
    task.end();
    return store({ key, fen, lines, asked: depth, depth: main.depth ?? depth, direct });
  }

  /**
   * The chooser's moves came in after Stockfish, or another engine was picked. Check its moves too, at the
   * same depth, then pick again. Each move is asked once per entry.
   */
  async function addNetMoves(entry) {
    const { key, fen } = entry;
    const extra = missing(entry.lines, key, entry.tried);
    if (!extra.length || entry.adding) return;
    entry.adding = true;
    entry.tried ??= new Set();
    for (const u of extra) entry.tried.add(u);
    const isNow = cur?.key === key && cur.myTurn;
    const task = createTask(key);
    const more = await task.search(fen, {
      multipv: extra.length, depth: entry.asked, movetime: opt.entryMs, searchmoves: extra,
      priority: isNow ? PRIO.now : PRIO.extra,
    });
    task.end();
    entry.adding = false;
    if (task.cancelled || !more?.lines) { for (const u of extra) entry.tried.delete(u); return; } // dropped, not answered
    if (table.get(key) !== entry) return;
    entry.lines = entry.lines.concat(more.lines.filter((l) => extra.includes(l.uci)));
    entry.gen = -1;
    if (cur?.key === key && cur.myTurn) publish(entry, 'refined'); else pick(entry);
    addNetMoves(entry); // the chooser may have changed meanwhile
  }
  /** After another engine was picked: its favourites may be known already, but not yet checked. */
  const topUp = (entry) => { if (entry && !entry.adding && missing(entry.lines, entry.key, entry.tried).length) addNetMoves(entry); };

  function store(entry) {
    const old = table.get(entry.key);
    if (old && old.asked >= entry.asked) return old;
    entry.san = old?.san ?? new Map();
    entry.moves = old?.moves;
    pick(entry);
    if (!entry.moves.length) return null;
    table.delete(entry.key);
    table.set(entry.key, entry);
    if (table.size > opt.maxEntries) table.delete(table.keys().next().value);
    return entry;
  }

  /** Choose the shown moves of an entry from its lines and what the nets and engines know by now. */
  function pick(entry) {
    const id = chooser();
    const how = mode();
    const pol = policyOf(id, entry.key);
    sanFor(entry.fen, entry.lines.map((l) => l.uci), entry.san);
    const top = [...entry.lines].sort((a, b) => scoreOf(b) - scoreOf(a))[0];
    entry.best = score(top);
    entry.moves = chooseMoves({
      lines: entry.lines, policy: pol, level: settings.level, sanOf: entry.san, shown: opt.shown,
      minP: opt.minHumanP, keepUci: entry.moves?.[0]?.uci, mode: how, margin: opt.balancedMargin, agree: agreeOpt(),
    });
    // Who proposed each move. A move that only Stockfish's order put on the list is Stockfish's.
    const pOf = new Map((pol ?? []).map((m) => [m.uci, m.p]));
    const lineOf = (m) => entry.lines.find((l) => l.uci === m.uci);
    const both = how === 'agree' && pol
      ? new Set(agreeLines(entry.lines.filter((l) => entry.moves.some((m) => m.uci === l.uci)), top, pol, agreeOpt()).map((l) => l.uci))
      : null;
    const fromChooser = (m) => {
      if (!id || (pOf.get(m.uci) ?? 0) < opt.minHumanP) return false;
      if (how === 'agree') return both.has(m.uci);
      return how !== 'balanced' || isClose(lineOf(m), top, opt.balancedMargin);
    };
    stamp(entry.moves, entry.key, id, fromChooser);
    for (const m of entry.moves) {
      if (both?.has(m.uci)) { m.agree.push('stockfish', id); continue; }
      if (settings.engineId !== 'stockfish' && m.uci === top.uci) m.agree.push('stockfish');
      for (const [other] of nets()) {
        if (other !== settings.engineId && policyOf(other, entry.key)?.[0]?.uci === m.uci) m.agree.push(other);
      }
    }
    entry.gen = gen;
    return entry;
  }

  /** Mark who proposed each move, and take humanP from the human net only (a UCI engine has no real shares). */
  function stamp(moves, key, id, fromChooser, other = 'stockfish') {
    const g = guide();
    const human = g && g !== id ? new Map((policyOf(g, key) ?? []).map((m) => [m.uci, m.p])) : null;
    for (const m of moves) {
      m.by = fromChooser(m) ? id : other;
      if (g === id) continue;
      delete m.humanP;
      if (human?.has(m.uci)) m.humanP = human.get(m.uci);
    }
  }

  // ---- answers

  const suggestion = (moves, stage, t0) => ({
    fen: cur.fen, stage, moves, engine: settings.engineId, ...(coverage == null ? {} : { coverage }), tMs: now() - t0,
  });

  /** Send an entry for the position on the board. */
  function publish(entry, stage) {
    pick(entry);
    if (entry.moves.length) emit('suggestion', suggestion(entry.moves, stage, cur.t0));
    emit('score', { fen: cur.fen, ...entry.best });
    tellStronger(cur, entry);
    replySoon(cur);
  }

  /** Emits 'stronger' { fen, move } when Stockfish's best move is clearly better than the marked one, move null when it no longer is. */
  function tellStronger(pos, entry) {
    if (!stronger || !entry?.moves.length || !pos.myTurn) return;
    const main = entry.moves[0];
    const top = entry.lines.reduce((a, b) => (scoreOf(b) > scoreOf(a) ? b : a));
    const yes = top.uci !== main.uci && isStronger(score(top), score(main), { depth: entry.depth, engineId: settings.engineId });
    const move = yes ? { id: 'stockfish', uci: top.uci, san: entry.san.get(top.uci), ...score(top), pv: top.pv?.length ? [...top.pv] : [top.uci] } : null;
    const key = move && JSON.stringify(move);
    if (key === (pos.strongKey ?? null)) return;
    pos.strongKey = key;
    pos.strong = move;
    emit('stronger', { fen: pos.fen, move });
  }

  // ---- what the other engines would play in the position on the board

  /** Who ranks the moves for an engine of the picker. null means Stockfish alone. */
  const rankerOf = (id) => (id === 'stockfish' ? null : id === 'balanced' || id === 'agree' ? 'maia' : id);
  const checked = (pos, u, depth) => (pos.checks?.get(u)?.depth ?? 0) >= depth;
  const wanted = (pos, entry, id) => (policyOf(rankerOf(id), pos.key) ?? []).slice(0, opt.extraMoves)
    .filter((m) => m.p >= opt.extraP && !entry.lines.some((l) => l.uci === m.uci)).map((m) => m.uci);

  /** The move that would be marked if this engine was the picked one, or null while that is not known. */
  function opinion(pos, entry, id) {
    const ranker = rankerOf(id);
    const pol = policyOf(ranker, pos.key);
    if (ranker && !pol) return null;
    const more = wanted(pos, entry, id);
    if (more.some((u) => !pos.checks?.has(u))) return null;
    // Kept apart from entry.lines, so the shown moves are the same with and without the other engines.
    const lines = entry.lines.concat(more.map((u) => pos.checks.get(u).line).filter(Boolean));
    const sanOf = sanFor(pos.fen, lines.map((l) => l.uci), new Map(entry.san));
    const how = !ranker ? 'stockfish' : id === 'balanced' || id === 'agree' ? id : 'net';
    const m = chooseMoves({
      lines, policy: pol, level: settings.level, sanOf, shown: 1, minP: opt.minHumanP, mode: how,
      margin: opt.balancedMargin, agree: agreeOpt(), keepUci: pos.said?.find((x) => x.id === id)?.uci,
    })[0];
    if (!m) return null;
    // A move that only Stockfish stands behind is not this engine's move.
    const p = pol?.findIndex((x) => x.uci === m.uci) ?? -1;
    if (how === 'net' && !(pol[p]?.p >= opt.minHumanP)) return null;
    if (how === 'agree' && !(p >= 0 && p < opt.agreeTop && pol[p].p >= opt.agreeP)) return null;
    if (ranker !== 'maia') delete m.humanP;
    return { id, uci: m.uci, san: m.san, ...score(m), pv: m.pv, ...(m.humanP != null ? { humanP: m.humanP } : {}) };
  }

  /** Runs beside the work on the shown moves and is dropped with the position. Nothing waits for it. */
  async function askOthers(pos) {
    const run = ++othersRun;
    const live = () => !disposed && cur === pos && run === othersRun;
    await sleep(0); // the frame that draws the main move ends first
    const entry = live() ? table.get(pos.key) : null;
    if (!entry || !pos.myTurn || entry.asked < opt.fastDepth) return; // work() comes back when the main answer is there
    const ids = others.filter((id) => id !== settings.engineId);
    pos.checks ??= new Map(); // move -> { depth, line }
    const tell = () => {
      const list = ids.map((id) => opinion(pos, entry, id)).filter(Boolean);
      const key = JSON.stringify(list);
      if (pos.saidKey === key) return;
      pos.saidKey = key;
      pos.said = list;
      emit('others', { fen: pos.fen, list });
      replySoon(pos); // their moves can be put in focus too
    };
    tell();
    let line = Promise.resolve(); // Stockfish checks one engine's moves at a time
    const check = async (id) => {
      const todo = live() ? wanted(pos, entry, id).filter((u) => !checked(pos, u, entry.asked)) : [];
      if (!todo.length) return;
      const task = createTask(pos.key);
      const r = await task.search(pos.fen, { multipv: todo.length, depth: entry.asked, movetime: opt.entryMs, searchmoves: todo, priority: PRIO.others });
      task.end();
      if (r?.lines) for (const u of todo) pos.checks.set(u, { depth: entry.asked, line: r.lines.find((l) => l.uci === u) ?? null });
    };
    await Promise.all(ids.map(async (id) => {
      const ranker = rankerOf(id);
      if (!ranker || !provider(ranker)) return; // not loaded yet, refreshOthers() asks again
      await want(ranker, pos.fen, PRIO.others, true);
      line = line.then(() => check(id));
      await line;
      if (live()) tell();
    }));
  }

  // ---- the likely reply of the other side

  /** Asks for the guess once the work in hand is done. Many calls in a row make one. */
  function replySoon(pos) {
    if (reply == null || pos.replyDue) return;
    pos.replyDue = true;
    sleep(0).then(() => { pos.replyDue = false; return guessReply(pos); }).catch((e) => console.error(e));
  }

  /** The position after one of the user's moves, or null when the game ends there. */
  function afterMove(pos, uci) {
    pos.after ??= new Map();
    if (!pos.after.has(uci)) {
      const c = new Chess(pos.fen);
      c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      pos.after.set(uci, c.isGameOver() ? null : c.fen());
    }
    return pos.after.get(uci);
  }

  /** Stockfish's best move for the other side out of the think-ahead table, once every move there has an answer. */
  function replyFromTable(fen) {
    const list = lists.get(posKey(fen));
    if (!list?.length || !list.every((m) => isDone(m, 1))) return null;
    const worth = (m) => (m.san.endsWith('#') ? -Infinity : noMoves.has(m.key) ? 0 : scoreOf(table.get(m.key).best));
    return list.reduce((a, b) => (worth(b) < worth(a) ? b : a)).uci;
  }

  /**
   * Emits 'reply' { fen, list: [{ after, uci, san, p?, by }] }. after is the user's move it answers, or null when the
   * other side is to move now. Runs behind the answer for the user and is dropped with the position.
   */
  async function guessReply(pos) {
    const run = ++replyRun;
    const live = () => !disposed && cur === pos && run === replyRun && reply != null;
    if (!live()) return;
    let items;
    if (pos.myTurn) {
      const entry = table.get(pos.key);
      if (!entry || entry.asked < opt.fastDepth) return; // publish() comes back when the main answer is there
      items = [...entry.moves, ...[...(pos.said ?? []), ...(pos.strong ? [pos.strong] : [])].filter((o, i, all) => !entry.moves.some((m) => m.uci === o.uci) && all.findIndex((x) => x.uci === o.uci) === i)]
        .map((m) => ({ after: m.uci, pv: m.pv }));
    } else {
      const line = pos.from && table.get(posKey(pos.from.fen))?.lines.find((l) => l.uci === pos.from.uci);
      items = [{ after: null, pv: line?.pv }];
    }
    const found = new Map();
    const tellReplies = () => {
      const list = items.map((i) => found.get(i.after) ?? pos.replies?.get(i.after)).filter(Boolean);
      const key = JSON.stringify(list);
      if (key === (pos.replyKey ?? '[]')) return;
      pos.replyKey = key;
      pos.replies = new Map(list.map((x) => [x.after, x]));
      emit('reply', { fen: pos.fen, list });
    };
    const ask = (fen, i) => want(BOT, fen, pos.myTurn ? PRIO.reply - (i ? 1 : 0) : PRIO.table + 5);
    for (let i = 0; i < items.length; i++) {
      const fen = items[i].after ? afterMove(pos, items[i].after) : pos.fen;
      if (!fen) continue;
      const pol = await ask(fen, i);
      if (!live()) return;
      const uci = pol?.[0]?.uci ?? items[i].pv?.[1] ?? replyFromTable(fen);
      const san = uci && sanFor(fen, [uci]).get(uci);
      if (san) found.set(items[i].after, { after: items[i].after, uci, san, ...(pol?.[0] && { p: pol[0].p }), by: pol?.[0] ? 'human' : 'stockfish' });
      tellReplies();
      // The first one is out. The rest go to the net together.
      if (!i) for (const x of items.slice(1)) { const f = afterMove(pos, x.after); if (f) ask(f, 1); }
    }
  }

  // ---- a move the user can enter while the other side still thinks

  /** Looks again after every pass of the think-ahead, until one is found. */
  function premoveSoon(pos) {
    if (!premoveOn || pos.myTurn || pos.premoveDone) return;
    if (pos.premoveBusy) { pos.premoveAgain = true; return; }
    pos.premoveBusy = true;
    findPremove(pos).catch((e) => console.error(e)).then(() => {
      pos.premoveBusy = false;
      if (!pos.premoveAgain) return;
      pos.premoveAgain = false;
      premoveSoon(pos);
    });
  }

  /** Emits 'premove' { fen, move } when there is something new to say, move null when there is none any more. */
  function tellPremove(pos, move) {
    if (move) pos.premoveDone = true;
    if ((pos.premove?.uci ?? null) === (move?.uci ?? null)) return;
    pos.premove = move;
    if (move) premoveWork.shown++;
    emit('premove', { fen: pos.fen, move });
  }

  async function findPremove(pos) {
    const live = () => !disposed && cur === pos && premoveOn && !pos.myTurn;
    const list = lists.get(pos.key);
    if (!live() || !list?.length || !list.every((m) => isDone(m, 1))) return;
    // The net was asked for the think-ahead already, this waits for that answer.
    const id = orderer();
    if (id && list.length > 1) await Promise.race([want(id, pos.fen, PRIO.table + 5), sleep(opt.policyWaitMs)]);
    if (!live()) return;
    if (!pos.premoveScores) { pos.premoveScores = new Map(); premoveWork.positions++; }
    const pOf = new Map((policyOf(id, pos.key) ?? []).map((m) => [m.uci, m.p]));
    const can = new Map(); // their move and mine -> legal or not
    const legal = (m, uci) => {
      const k = `${m.uci} ${uci}`;
      if (!can.has(k)) can.set(k, new Chess(m.after).moves({ square: uci.slice(0, 2), verbose: true }).some((x) => x.to === uci.slice(2, 4)));
      return can.get(k);
    };
    const scored = (m, e, uci) => {
      const l = e.lines.find((x) => x.uci === uci && (x.cp != null || x.mate != null));
      const own = pos.premoveScores.get(`${m.uci} ${uci}`);
      return l && !(own?.asked > e.asked) ? { ...score(l), asked: e.asked, depth: e.depth } : own ?? null;
    };
    const look = () => list.map((m) => {
      const base = { uci: m.uci, san: m.san, takes: m.san.includes('x'), ...(pOf.size && { p: pOf.get(m.uci) ?? 0 }) };
      if (over(m)) return { ...base, over: true, best: m.san.endsWith('#') ? { mate: -1 } : { cp: 0 } };
      const e = table.get(m.key);
      if (!e) return base;
      if (e.gen !== gen) pick(e);
      return { ...base, best: e.best, asked: e.asked, depth: e.depth, answer: e.moves[0], can: (uci) => legal(m, uci), scoreOf: (uci) => scored(m, e, uci) };
    });
    const guess = expectedReply(look())?.reply;
    if (!guess || guess.over) return tellPremove(pos, null);
    const by = new Map(list.map((m) => [m.uci, m]));
    // The answer is the picked engine's, so its word on that position is waited for too. It was asked already.
    if (chooser()) await Promise.race([want(chooser(), by.get(guess.uci).after, PRIO.table + 4), sleep(opt.policyWaitMs)]);
    if (!live()) return;
    const task = createTask(pos.key); // goes with the position, unlike the entries of the table
    let r = null;
    for (const depth of [opt.tableDepth, opt.deepDepth]) {
      const movetime = depth > opt.tableDepth ? opt.deepMs : opt.entryMs;
      for (let round = 0; round < 5; round++) {
        r = judgePremove({ replies: look(), depth });
        if (!r?.ask || (depth < opt.deepDepth && r.ask.length === 1)) break; // a single open question goes to the deeper look at once
        await Promise.all(r.ask.map(async ({ after, uci }) => {
          const m = by.get(after);
          if (!uci) { premoveWork.solves++; return solve(m.after, { depth, movetime, priority: PRIO.premove }); }
          premoveWork.searches++;
          const got = await task.search(m.after, { multipv: 1, depth, movetime, searchmoves: [uci], priority: PRIO.premove });
          const l = got?.lines?.find((x) => x.uci === uci);
          if (l) pos.premoveScores.set(`${after} ${uci}`, { ...score(l), asked: depth, depth: got.depth ?? depth });
        }));
        if (!live()) { task.cancel(); return; }
      }
      if (!r) break;
    }
    task.end();
    tellPremove(pos, r?.move ? { uci: r.move.uci, san: r.move.san, ...score(r.move), after: r.after.uci, afterSan: r.after.san } : null);
  }

  // ---- the Stockfish score of the position on the board, always from the user's side

  function tell(pos, s) {
    pos.score = s;
    emit('score', { fen: pos.fen, ...s });
  }

  /** What Stockfish said about a position where the user was to move. null while it only had a glance at it. */
  function known(fen, uci) {
    const e = table.get(posKey(fen));
    if (!e || e.asked < opt.fastDepth || !e.best) return null;
    const l = uci && e.lines.find((x) => x.uci === uci);
    return { best: e.best, played: l && (l.cp != null || l.mate != null) ? score(l) : null };
  }

  /** The bot is to move and the user's move was not among the scored ones. One short search, behind the first think-ahead pass. */
  async function scorePosition(pos, live) {
    if (pos.score || !live()) return;
    const task = createTask(pos.key);
    const r = await task.search(pos.fen, { multipv: 1, depth: opt.scoreDepth, movetime: opt.scoreMs, priority: PRIO.score });
    task.end();
    const l = r?.lines?.[0];
    if (!live() || !l || (l.cp == null && l.mate == null)) return;
    tell(pos, l.mate != null ? { mate: -l.mate } : { cp: -l.cp });      // the search speaks for the bot
  }

  /** A first answer from the book and the tiny engine, a few ms, no worker needed. */
  function instant(pos) {
    if (!help.mini) return null;
    const t0 = now();
    const booked = help.book?.(pos.fen) ?? [];
    const { lines } = help.mini(pos.fen, { depth: booked.length ? 1 : 4, timeMs: opt.miniMs, multipv: booked.length ? 99 : 6 });
    const id = chooser();
    const pol = policyOf(id, pos.key);
    let list = lines;
    let policy = pol;
    if (booked.length) {
      list = lines.filter((l) => booked.some((b) => b.uci === l.uci));
      const sum = booked.reduce((a, b) => a + b.weight, 0);
      if (!pol) policy = booked.map((b) => ({ uci: b.uci, p: b.weight / sum }));
    }
    const sanOf = sanFor(pos.fen, list.map((l) => l.uci));
    let moves = chooseMoves({
      // Book moves are sound whatever the tiny engine thinks of them.
      lines: list, policy, level: settings.level, sanOf, shown: 6, minP: opt.minHumanP, mode: booked.length || pol ? 'net' : 'stockfish',
    });
    if (!booked.length && help.quickSafe) {
      const ok = [];
      for (const m of moves) {
        if (ok.length >= opt.shown || (ok.length && now() - t0 > opt.instantMs)) break;
        if (m.mate > 0 || help.quickSafe(pos.fen, m.uci).safe) ok.push(m);
      }
      moves = ok;
    }
    if (!pol) for (const m of moves) delete m.humanP; // the book's weights are not the net's
    moves = moves.slice(0, opt.shown);
    stamp(moves, pos.key, id, (m) => !!pol && pol.some((x) => x.uci === m.uci && x.p >= opt.minHumanP), INSTANT);
    return moves;
  }

  // ---- think-ahead

  function movesOf(fen) {
    const key = posKey(fen);
    if (!lists.has(key)) {
      if (lists.size > 50) lists = new Map();
      lists.set(key, listMoves(fen).map((m) => ({ ...m, key: posKey(m.after), w: 0 })));
    }
    return lists.get(key);
  }

  /** Sort the bot's moves, most likely first. The net's order wins over the simple rules. */
  function order(fen, list) {
    const pol = policyOf(orderer(), posKey(fen));
    let from = pol;
    if (!from) { try { from = help.likely?.(fen); } catch { /* keep the order */ } }
    const p = new Map((from ?? []).map((m) => [m.uci, m.p]));
    for (const m of list) { m.w = p.get(m.uci) ?? 0; if (pol) m.p = m.w; }
    list.sort((a, b) => b.w - a.w);
    return !!pol;
  }

  const over = (m) => m.san.endsWith('#') || noMoves.has(m.key);
  const isDone = (m, depth) => over(m) || (table.get(m.key)?.asked ?? 0) >= depth;

  /** Answer the bot moves in fen. Stops as soon as `live` says so. passes: [{ depth, priority, movetime, limit }] */
  async function thinkAhead(fen, live, passes, { report = false, human = Infinity, afterFirst = null, afterPass = null } = {}) {
    const t0 = now();
    const list = [...movesOf(fen)];
    const g = guide();
    const id = orderer(); // orders the bot's moves
    const ch = chooser(); // orders the user's answers
    const base = passes[0].priority;
    const asked = want(id, fen, base + 5);
    // A net that is there only for the likely reply is never waited for.
    if (g && !policyOf(id, posKey(fen))) await Promise.race([asked, sleep(opt.orderWaitMs)]);
    if (!live()) return;
    let fromNet = order(fen, list);
    const reorder = () => { if (!fromNet && policyOf(id, posKey(fen))) fromNet = order(fen, list); };
    for (const m of list) topUp(table.get(m.key));
    const total = list.length;
    let first = null;
    if (report) {
      refreshStats = () => {
        if (!live()) return;
        const count = (depth) => list.filter((m) => isDone(m, depth)).length;
        const covered = count(1);
        coverage = total ? covered / total : 1;
        if (coverage === 1) first ??= now() - t0;
        emit('stats', {
          fen, covered, total, coverage, good: count(opt.tableDepth), deep: count(opt.deepDepth),
          human: list.filter((m) => over(m) || policyOf(ch ?? g, m.key)).length, engine: ch ?? 'stockfish',
          tableSize: table.size, thinkMs: now() - t0, coveredMs: first, lookupMs,
        });
      };
      refreshStats();
    }
    // Most likely bot move first. A slow engine covers what it can, Stockfish alone answers the rest.
    const askNet = () => list.slice(0, human).forEach((m, i) => {
      if (over(m)) return;
      want(ch, m.after, base - (i + 1) / 1000);
      if (g && g !== ch) want(g, m.after, base - 1 - (i + 1) / 1000);
    });
    if (ch) (g ? asked : Promise.resolve()).then(() => { if (live()) { reorder(); askNet(); } });
    for (const { depth, priority, movetime, limit = Infinity } of passes) {
      const taken = new Set();
      const worker = async () => {
        while (live()) {
          reorder();
          const i = list.findIndex((m, k) => k < limit && !taken.has(m) && !isDone(m, depth));
          if (i < 0) return;
          taken.add(list[i]);
          await solve(list[i].after, { depth, movetime, priority: priority - i / 1000 });
          if (report) refreshStats?.();
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, sfPool.size || 1) }, worker));
      if (!live()) return;
      if (depth === passes[0].depth) afterFirst?.();
      afterPass?.();
    }
  }

  async function work(pos) {
    const live = () => !disposed && cur === pos;
    if (!live()) return;
    if (pos.myTurn) {
      // The first answer goes out before any other work.
      const have = table.get(pos.key);
      if (!have) {
        const moves = instant(pos);
        if (moves?.length) emit('suggestion', suggestion(moves, 'fast', pos.t0));
      } else if (pos.announce) publish(have, 'table');
      if (!live()) return;
      tellStronger(pos, have);
      topUp(have);
    }
    // Drop running searches and net questions that the new position cannot use.
    const useful = new Set([pos.key]);
    if (!pos.myTurn) for (const m of movesOf(pos.fen)) useful.add(m.key);
    for (const t of [...tasks]) if (!useful.has(t.key)) t.cancel();
    for (const l of lanes.values()) {
      for (const x of [...l.pending.values()]) if (!useful.has(x.key)) { l.pending.delete(x.key); x.resolve(null); }
    }
    // A UCI engine is told too, so that it is free for the new position at once.
    for (const [, e] of collection(proposers)) {
      try { e.drop?.((fen) => useful.has(posKey(fen))); } catch { /* an engine that is going away */ }
    }
    // One of the other engines that can not hear `stop` ends its short search by itself. That costs less than
    // a new worker, and only the newest question waits behind it.
    for (const [, e] of collection(spares)) {
      try { if (e.stops) e.drop?.((fen) => posKey(fen) === pos.key); } catch { /* an engine that is going away */ }
    }
    const game = new Chess(pos.fen);
    if (game.isGameOver()) {
      tell(pos, game.isCheckmate() ? { mate: pos.myTurn ? -1 : 1 } : { cp: 0 });
      return;
    }

    if (!pos.myTurn) {
      replySoon(pos);
      return thinkAhead(pos.fen, live, [
        { depth: opt.quickDepth, priority: PRIO.table, movetime: opt.entryMs },
        { depth: opt.tableDepth, priority: PRIO.second, movetime: opt.entryMs },
        { depth: opt.deepDepth, priority: PRIO.deep, movetime: opt.deepMs },
      ], { report: true, afterFirst: () => scorePosition(pos, live), afterPass: () => { replySoon(pos); premoveSoon(pos); } });
    }

    const ch = chooser();
    const first = want(ch, pos.fen, PRIO.now);
    if (guide() !== ch) want(guide(), pos.fen, PRIO.now - 1);
    // An engine that can think longer looks at the position on the board once more, beside Stockfish.
    if (provider(ch)?.deep) first.then(() => { if (live()) want(ch, pos.fen, PRIO.refine, true); });
    if ((table.get(pos.key)?.asked ?? 0) < opt.fastDepth) {
      const quick = await solve(pos.fen, {
        depth: opt.fastDepth, priority: PRIO.now, direct: true,
        // Show the first shallow result at once, the rest of this search follows soon.
        onUpdate: (u) => {
          if (!live() || u.depth < opt.quickDepth || table.has(pos.key)) return;
          const e = store({ key: pos.key, fen: pos.fen, lines: u.lines, asked: 1, depth: u.depth, direct: true });
          if (e) publish(e, 'fast');
        },
      });
      if (!live()) return;
      if (quick) publish(quick, 'refined');
    }
    if (others.length) askOthers(pos);
    replySoon(pos);
    const ahead = lookPast(pos, table.get(pos.key), live);
    const had = table.get(pos.key);
    const fine = await solve(pos.fen, { depth: opt.refineDepth, movetime: opt.refineMs, priority: PRIO.refine, direct: true });
    if (!live()) return;
    if (fine && fine !== had) publish(fine, 'refined');
    if (others.length && fine && fine !== had) askOthers(pos);
    // The other nets only vote once there is time for it.
    for (const [id] of nets()) want(id, pos.fen, PRIO.ahead);
    await ahead;
    if (live() && fine && fine !== had) await lookPast(pos, fine, live);
  }

  /** The user is thinking. Prepare answers for what comes after the suggested moves. */
  async function lookPast(pos, entry, live) {
    for (const m of [...(entry?.moves ?? [])].slice(0, opt.aheadMoves)) {
      if (!live()) return;
      const c = new Chess(pos.fen);
      c.move({ from: m.uci.slice(0, 2), to: m.uci.slice(2, 4), promotion: m.uci[4] });
      if (c.isGameOver()) continue;
      await thinkAhead(c.fen(), live, [
        { depth: opt.quickDepth, priority: PRIO.ahead, movetime: opt.entryMs },
        { depth: opt.tableDepth, priority: PRIO.ahead - 1, movetime: opt.entryMs, limit: opt.aheadDeep },
      ], { human: opt.aheadHuman });
      replySoon(pos);
    }
  }

  function start(pos) {
    // Runs after the caller has drawn the answer.
    queueMicrotask(() => work(pos).catch((e) => console.error(e)));
  }

  return {
    modes: [...MODES],
    /** An engine was loaded or shut down. The position on the board is answered again with what is there now. */
    refresh() {
      if (disposed) return;
      gen++;
      if (cur) { cur = { ...cur, t0: now(), announce: true, saidKey: null, replyDue: false, premoveBusy: false, premoveDone: false }; start(cur); }
    },

    setSettings(next) {
      const merged = { ...settings, ...next };
      if (merged.engineId === settings.engineId && merged.level === settings.level) return;
      if (merged.level !== settings.level) {
        for (const l of lanes.values()) for (const x of l.pending.values()) x.resolve(null);
        lanes = new Map();
      }
      settings = merged;
      // Questions to an engine that no longer has a say are dropped.
      const keep = new Set([chooser(), guide(), ...others.map(rankerOf), BOT]);
      for (const l of lanes.values()) {
        if (keep.has(l.id)) continue;
        for (const x of l.pending.values()) x.resolve(null);
        l.pending.clear();
      }
      gen++; // the Stockfish lines stay, only the choice from them changes
      if (cur) { cur = { ...cur, t0: now(), announce: true, saidKey: null, replyDue: false, premoveBusy: false, premoveDone: false }; start(cur); }
    },

    /**
     * Picker ids whose move is wanted next to the shown ones, [] for none. The event 'others' { fen, list } brings
     * them, each when it is ready: [{ id, uci, san, cp | mate, pv, humanP? }]. The picked engine is left out.
     */
    setOthers(ids) {
      const next = [...new Set(ids ?? [])].slice(0, MAX_OTHERS);
      if (next.join() === others.join()) return;
      const had = others.length;
      others = next;
      if (cur && next.length) askOthers(cur);
      if (had && !next.length) {
        othersRun++;
        if (cur) { cur.saidKey = null; emit('others', { fen: cur.fen, list: [] }); }
      }
    },
    /** One of the other engines was loaded, or the net for the likely reply. */
    refreshOthers() {
      if (cur && others.length) askOthers(cur);
      if (cur) replySoon(cur);
    },

    /** Is a clearly stronger move of Stockfish wanted (event 'stronger')? Costs no search. */
    setStronger(on) {
      if (!!on === stronger) return;
      stronger = !!on;
      if (!cur) return;
      if (stronger) { tellStronger(cur, table.get(cur.key)); return; }
      if (cur.strong) emit('stronger', { fen: cur.fen, move: null });
      cur.strong = cur.strongKey = null;
    },

    /** The rating of the other side when its likely reply is wanted (event 'reply'), null for not at all. */
    setReply(rating) {
      const next = Number.isFinite(rating) ? rating : null;
      if (next === reply) return;
      reply = next;
      replyRun++;
      const l = lanes.get(BOT);
      lanes.delete(BOT);
      for (const x of l?.pending.values() ?? []) x.resolve(null);
      if (!cur) return;
      if (next != null) { replySoon(cur); return; }
      if (cur.replies?.size) emit('reply', { fen: cur.fen, list: [] });
      cur.replies = cur.replyKey = null;
    },

    /** Is a safe premove wanted (event 'premove') while the other side is to move? */
    setPremove(on) {
      if (!!on === premoveOn) return;
      premoveOn = !!on;
      if (!cur) return;
      if (premoveOn) { cur.premoveDone = false; premoveSoon(cur); return; }
      tellPremove(cur, null);
    },
    premoveWork: () => ({ ...premoveWork }),

    /** from is { fen, uci }, the position before and the one move that led here, when both are known. */
    setPosition(fen, { myColor, from } = {}) {
      if (disposed) return null;
      const t0 = now();
      const key = posKey(fen);
      const myTurn = key.split(' ')[1] === colour(myColor);
      const same = cur && cur.key === key && cur.myTurn === myTurn;
      if (!same) {
        cur = { fen, key, myTurn, t0, from, score: from && !myTurn ? known(from.fen, from.uci)?.played ?? null : null };
        refreshStats = null;
        if (!myTurn) coverage = undefined;
        start(cur);
      }
      if (!myTurn) return null;
      const entry = table.get(key);
      if (entry && entry.gen !== gen) pick(entry);
      lookupMs = now() - t0;
      if (!entry) return null;
      return suggestion(entry.moves, entry.direct && entry.asked < opt.fastDepth ? 'fast' : 'table', t0);
    },

    known,

    /** The score of the position on the board from the user's side, { cp } or { mate }, or null. Also sent as the 'score' event. */
    score: () => (cur ? cur.score ?? (cur.myTurn ? table.get(cur.key)?.best : null) ?? null : null),

    on(type, cb) {
      listeners[type].add(cb);
      return () => listeners[type].delete(cb);
    },

    async lines(fen, uci) {
      const before = new Chess(fen);
      const mv = before.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      const tree = { uci, san: mv.san, replies: [] };
      if (before.isCheckmate()) return { ...tree, mate: 1 };
      if (before.isGameOver()) return { ...tree, cp: 0 };
      const botFen = before.fen();
      const known = table.get(posKey(fen))?.moves.find((m) => m.uci === uci);
      const task = createTask(posKey(fen));
      const scored = known ? Promise.resolve(known)
        : task.search(fen, { multipv: 1, depth: opt.tableDepth, movetime: opt.entryMs, searchmoves: [uci], priority: PRIO.lines })
          .then((r) => r?.lines?.[0]);
      await Promise.race([want(orderer(), botFen, PRIO.now), sleep(opt.policyWaitMs)]);
      const list = [...movesOf(botFen)];
      order(botFen, list);
      tree.replies = await Promise.all(list.slice(0, opt.lineReplies).map(async (r) => {
        const out = { uci: r.uci, san: r.san, ...(r.p != null ? { p: r.p } : {}) };
        const c = new Chess(r.after);
        if (c.isCheckmate()) return { ...out, mate: -1, answer: null };
        if (c.isGameOver()) return { ...out, cp: 0, answer: null };
        const e = await solve(r.after, { depth: opt.tableDepth, priority: PRIO.lines });
        if (!e) return { ...out, answer: null };
        if (e.gen !== gen) pick(e);
        const a = e.moves[0];
        return { ...out, ...e.best, answer: { uci: a.uci, san: a.san, ...score(a) } };
      }));
      const s = await scored;
      task.end();
      return { ...tree, ...score(s) };
    },

    dispose() {
      disposed = true;
      cur = null;
      for (const t of [...tasks]) t.cancel();
      for (const l of lanes.values()) for (const x of l.pending.values()) x.resolve(null);
      lanes.clear();
      table.clear();
      listeners.suggestion.clear();
      listeners.stats.clear();
      listeners.score.clear();
      listeners.others.clear();
      listeners.reply.clear();
      listeners.stronger.clear();
      listeners.premove.clear();
    },
  };
}
