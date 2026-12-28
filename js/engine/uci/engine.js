// One UCI engine as a proposer for the brain (docs/ENGINES.md, part 4).
// It has the same shape as a net engine: policy(fens, { level }) gives a short ranked list per position.
// The numbers in `p` are only ranks turned into weights, a UCI engine has no real probabilities.
// Stockfish checks and scores whatever comes out of here, so a weak or odd engine can do no harm.
import { createUciPool } from '../sf/pool.js';
import { isUciMove } from '../sf/uci.js';
import { levelValue } from '../registry.js';
import { Chess } from '../../core/chess.js';

export const RANK_P = [0.6, 0.25, 0.15];
// Think-ahead asks about every bot move, so each question is short. All questions of one round share
// `budget` ms, the time a bot usually thinks: with 30 bot moves each one gets 50 ms, never under `min` and
// never over `movetime`. A fast engine ends at the depth limit well before that. What a slow engine does
// not reach in time is answered by Stockfish alone.
const QUICK = { depth: 8, movetime: 150, min: 40, budget: 1500 };
const DEEP = { depth: 12, movetime: 400 };   // the position on the board, once more

const squareName = (i) => 'abcdefgh'[i & 7] + (8 - (i >> 4));

/** The legal moves of a position as a set of UCI strings. */
export function legalMoves(fen) {
  const c = new Chess(fen);
  if (c._moves) return new Set(c._moves({ legal: true }).map((m) => squareName(m.from) + squareName(m.to) + (m.promotion ?? '')));
  return new Set(c.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? '')));
}

/** bestmove first, then the other lines of the last finished depth. Illegal moves and repeats are dropped. */
export function proposals(fen, result, max = 3) {
  const seen = new Set();
  const list = [];
  let legal = null;
  for (const uci of [result?.best, ...(result?.lines ?? []).map((l) => l.uci)]) {
    if (!isUciMove(uci) || seen.has(uci)) continue;
    seen.add(uci);
    try { legal ??= legalMoves(fen); } catch { return []; }
    if (legal.has(uci)) list.push(uci);
    if (list.length >= max) break;
  }
  const sum = RANK_P.slice(0, list.length).reduce((a, b) => a + b, 0) || 1;
  return list.map((uci, i) => ({ uci, p: (RANK_P[i] ?? 0.05) / sum }));
}

/**
 * entry is a registry entry of kind 'uci'. baseUrl is the address of app/.
 * createPool and workerFactory can be replaced for tests.
 */
export function createUciEngine(entry, {
  baseUrl, workerFactory, createPool = createUciPool, quick = QUICK, deep = DEEP, moves = 3, loadTimeoutMs,
} = {}) {
  const pool = createPool({
    name: entry.name ?? entry.id, size: 1,
    workerUrl: baseUrl ? new URL(entry.worker, baseUrl).href : entry.worker,
    workerType: entry.workerType, options: entry.options ?? {}, multipv: !!entry.multipv,
    searchmoves: false, stop: entry.stop !== false,
    ...(workerFactory && { workerFactory }), ...(loadTimeoutMs && { loadTimeoutMs }),
  });
  let spec = null;        // the level option this build really has
  let applied = null;     // the value that was sent last
  let disposed = false;
  let usedMs = null;      // how long a think-ahead question really takes, smoothed
  let share = quick.movetime;   // the time limit of a think-ahead question in this round
  let seen = 0;           // how many questions were waiting when the last one was asked

  const ready = pool.ready.then(() => {
    if (!entry.hasLevels || !entry.levels) return;
    const has = (name) => pool.options?.has?.(name.toLowerCase());
    const list = Array.isArray(entry.levels) ? entry.levels : [entry.levels];
    // An engine that printed no options at all gets the first one on trust.
    spec = list.find((l) => has(l.option)) ?? (pool.options?.size ? null : list[0]) ?? null;
  });
  ready.catch(() => {});

  function setLevel(level) {
    if (!spec) return null;
    const value = levelValue(spec, level, pool.options?.get?.(spec.option.toLowerCase()));
    if (value !== applied) {
      applied = value;
      pool.setOptions({ ...spec.set, [spec.option]: value });
    }
    return value;
  }

  const cap = (n, ...limits) => Math.min(n, ...limits.filter((l) => Number.isFinite(l) && l > 0));
  /** The limits of the next question: { depth, movetime }. */
  function limits(isDeep) {
    const lim = isDeep ? deep : quick;
    return {
      depth: cap(lim.depth, entry.depth),
      movetime: cap(isDeep ? lim.movetime : share, entry.movetime, entry.maxMoveTimeMs),
    };
  }
  /** waiting: how many positions are in line, this one included. More than last time means a new round began. */
  function plan(waiting) {
    if (!(waiting > 0)) return;
    if (waiting > seen && quick.budget) share = Math.round(Math.min(quick.movetime, Math.max(quick.min ?? 1, quick.budget / waiting)));
    seen = waiting;
  }

  // Gives null for a question that was dropped, and [] for one the engine had no answer to.
  async function one(fen, isDeep, priority) {
    const lim = limits(isDeep);
    const t0 = performance.now();
    const job = pool.analyse(fen, { multipv: entry.multipv ? moves : 1, priority, ...lim });
    let result;
    try { result = await job.promise; } catch (err) { return err?.name === 'AbortError' ? null : []; }
    if (!isDeep) {
      const took = performance.now() - t0;
      usedMs = usedMs == null ? took : 0.7 * usedMs + 0.3 * took;
    }
    return proposals(fen, result, moves);
  }

  return {
    id: entry.id,
    kind: 'uci',
    // A second, longer look at the position on the board is worth it, except for an engine that is held
    // back to a level. That one picks with dice, and a second throw would only make the shown move jump.
    deep: !(entry.hasLevels && entry.levels),
    stops: entry.stop !== false,   // it hears `stop` while it searches
    ready,
    pool,
    /** The level option in use, for the screen and the tests: { option, value } or null. */
    get level() { return spec ? { option: spec.option, value: applied } : null; },
    setLevel,
    async policy(fens, { level = 0.5, deep: isDeep = false, priority = 0, waiting = 0 } = {}) {
      if (disposed) throw new Error('engine is disposed');
      await ready;
      setLevel(level);
      if (!isDeep) plan(waiting);
      const out = [];
      for (const fen of fens) out.push(disposed ? [] : await one(fen, isDeep, priority));
      return out;
    },
    limits,
    /** Give up questions that are no longer wanted. keep(fen) says which ones still are. */
    drop: (keep) => pool.cancelAll((job) => !keep(job.fen)),
    stats: () => ({ ...pool.stats(), usedMs, quickMs: limits(false).movetime }),
    async dispose() {
      disposed = true;
      pool.dispose();
    },
  };
}
