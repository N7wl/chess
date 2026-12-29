// Is Stockfish's best move clearly stronger than the move the app marks? Pure, runs in Node.
//
// Both scores are Stockfish's, both from the user's side and from the same look: { cp } in centipawns or { mate }
// (above 0 the user mates, below 0 the user gets mated).
//
// The gap is smaller than the 1.5 pawns of a bad move (mistake.js) on purpose. The brain never marks a move that is more
// than 40 to 90 centipawns behind the best one (dropLimit in engine/brain.js, 65 at the usual level), so a wider gap
// would never be reached.
export const GAP = 50;           // centipawns between the two moves that count as clearly stronger
export const MIN_DEPTH = 10;     // under this the scores still jump around by more than the gap
export const DECIDED = 500;      // this far ahead or behind the game is decided and the gap means nothing
export const NEAR_MATE = 3;      // a mate this close is worth showing even when the game is won anyway

const known = (s) => !!s && (Number.isFinite(s.mate) || Number.isFinite(s.cp));
const mates = (s) => Number.isFinite(s.mate) && s.mate > 0;
const mated = (s) => Number.isFinite(s.mate) && s.mate <= 0;

/** best is the score of Stockfish's best move, main the score of the marked one. engineId is the picked engine. */
export function isStronger(best, main, { depth = 0, engineId = null } = {}) {
  if (engineId === 'stockfish' || !known(best) || !known(main)) return false;
  if (mated(best) || mates(main)) return false;                                      // lost anyway, or it mates too
  if (mates(best)) return best.mate <= NEAR_MATE || mated(main) || main.cp < DECIDED;  // a mate is certain at any depth
  if (mated(main)) return true;
  if (!(depth >= MIN_DEPTH) || best.cp <= -DECIDED || main.cp >= DECIDED) return false;
  return best.cp - main.cp >= GAP;
}
