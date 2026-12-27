// Reasons for the moves of a brain Suggestion (see docs/DESIGN.md, engine/brain.js).
// The brain gives each move its line and score. This adds the one short reason per move that the screen shows,
// and makes sure the three moves do not all say the same thing.
import { allReasons } from './reasons.js';

const MATE = 100000;
/** Score of a suggested move as one number, from the user's side. A mate counts as a very large score. */
const scoreOf = (m) => (m.mate != null ? (m.mate > 0 ? MATE - m.mate : -MATE - m.mate) : m.cp);

// The brain hands out the same `moves` array for as long as a stored suggestion does not change, so the reasons
// of a suggestion that was shown before cost one lookup.
const memo = new WeakMap();

/**
 * One reason per move, in the order of suggestion.moves.
 * A phrase is not used twice when a move has another true phrase to offer.
 * @param {{ fen: string, moves: Array<{ uci: string, cp?: number, mate?: number, pv?: string[] }> }} suggestion
 * @param {string} [prevFen] the position before the bot's last move. With it a recapture reads
 *                           "takes back the knight" and not "wins a knight"
 * @returns {string[]}
 */
export function suggestionReasons(suggestion, prevFen) {
  if (!suggestion?.moves?.length) return [];
  const hit = memo.get(suggestion.moves);
  if (hit && hit.fen === suggestion.fen && hit.prevFen === prevFen) return hit.reasons;
  const { fen, moves } = suggestion;
  // Stockfish's best move is always one of the moves, so the best score among them is the best in the position.
  let bestCp;
  for (const m of moves) { const s = scoreOf(m); if (s != null && (bestCp === undefined || s > bestCp)) bestCp = s; }
  const used = new Set();
  const reasons = moves.map((m) => {
    let list;
    try {
      list = allReasons(fen, m.uci, { pv: m.pv, cp: m.cp, mate: m.mate, bestCp, prevFen }, 6);
    } catch { list = []; } // a move that is not legal in this position, which the brain never hands out
    const pick = list.find((r) => !used.has(r)) ?? list[0] ?? '';
    if (pick) used.add(pick);
    return pick;
  });
  memo.set(moves, { fen, prevFen, reasons });
  return reasons;
}

/**
 * The suggestion with `reason` filled in on every move. The brain's own objects are not changed.
 * @returns the same shape as the input, or null for no suggestion
 */
export function withReasons(suggestion, prevFen) {
  if (!suggestion) return null;
  const reasons = suggestionReasons(suggestion, prevFen);
  return { ...suggestion, moves: suggestion.moves.map((m, i) => ({ ...m, reason: reasons[i] })) };
}
