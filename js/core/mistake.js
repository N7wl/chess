// Was the move the user just played a bad one? Pure, runs in Node.
//
// Both scores are Stockfish's and both are seen from the user's side: { cp } in centipawns or { mate }
// (above 0 the user mates, below 0 the user gets mated).
export const LOSS = 150;     // centipawns given away that make a move bad
export const WON = 500;      // still this far ahead after the move: no harm done
export const LOST = -500;    // this far behind before the move: there was little left to lose

const known = (s) => !!s && (Number.isFinite(s.mate) || Number.isFinite(s.cp));
const mates = (s) => Number.isFinite(s.mate) && s.mate > 0;
const mated = (s) => Number.isFinite(s.mate) && s.mate <= 0;

/** best is the score of the best move before the user moved, played the score of the move the user made. */
export function isMistake(best, played) {
  if (!known(best) || !known(played)) return false;
  if (mated(best) || (!mates(best) && best.cp <= LOST)) return false;    // it was lost already
  if (mated(played)) return true;                                        // walked into a mate
  if (mates(played) || played.cp >= WON) return false;                   // still winning easily
  if (mates(best)) return true;                                          // let a mate go, and the win is not clear any more
  return best.cp - played.cp >= LOSS;
}
