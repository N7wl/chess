// Is the game over in this position, and what should the screen say. Off the fast path.
import { Chess } from '../core/chess.js';

/**
 * @param {string} fen
 * @param {'w'|'b'} myColor
 * @returns {string} '' while the game goes on. Only what the position itself shows: a resignation, a lost clock
 *   or a draw by repetition cannot be seen in one position.
 */
export function resultOf(fen, myColor) {
  let g;
  try { g = new Chess(fen); } catch { return ''; } // a position being fixed by hand may be impossible for a moment
  if (g.isCheckmate()) return g.turn() === myColor ? 'Checkmate. The bot wins.' : 'Checkmate. You win.';
  if (g.isStalemate()) return 'Draw by stalemate.';
  if (g.isInsufficientMaterial()) return 'Draw. Too few pieces left.';
  return '';
}
