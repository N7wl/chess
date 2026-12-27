// Adds the short plain reason to each suggested move. Runs off the fast path.
// The three moves must not all say the same thing, so each move takes its best phrase that no earlier move used.
import { allReasons } from '../explain/index.js';

const cache = new Map(); // `${fen}|${uci}|${pv}|${score}` -> string[]
const CACHE_MAX = 400;

function phrases(fen, m, bestCp, prevFen) {
  const key = `${fen}|${m.uci}|${m.pv ? m.pv.join('') : ''}|${m.cp ?? ''}|${m.mate ?? ''}|${bestCp ?? ''}`;
  let list = cache.get(key);
  if (list) return list;
  const ctx = { pv: m.pv, cp: m.cp, mate: m.mate, bestCp, prevFen };
  try {
    list = allReasons(fen, m.uci, ctx, 4);
  } catch {
    list = []; // an illegal move or a position explain cannot read, the move is then shown without a reason
  }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, list);
  return list;
}

/**
 * @param {object} suggestion  brain Suggestion, scores from the user's side (the user is the mover here)
 * @param {string} [prevFen]   the position before the bot's last move
 * @returns {object} a copy whose moves carry `reason`. The input is not changed, the brain keeps its own objects.
 */
export function withReasons(suggestion, prevFen) {
  if (!suggestion || !suggestion.moves || !suggestion.moves.length) return suggestion;
  const fen = suggestion.fen;
  // Score of the best move. A forced mate for the user counts as far better than any centipawn score.
  let bestCp;
  for (const m of suggestion.moves) {
    const v = typeof m.mate === 'number' ? (m.mate > 0 ? 100000 : -100000) : m.cp;
    if (typeof v === 'number' && (bestCp === undefined || v > bestCp)) bestCp = v;
  }
  const used = new Set();
  const moves = suggestion.moves.map((m) => {
    const list = phrases(fen, m, bestCp, prevFen);
    const reason = list.find((s) => !used.has(s)) ?? list[0] ?? m.reason ?? '';
    if (reason) used.add(reason);
    return { ...m, reason };
  });
  return { ...suggestion, moves };
}
