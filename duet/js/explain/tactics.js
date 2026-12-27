// Cheap material checks that other modules may use before asking an engine.
import {
  parseFen, readMove, make, mvFrom, mvTo, mvPromo, sqName, sqIndex, attackersOf, exchange, letterOf, VAL, K, P,
} from './board.js';

function load(fen, uci) {
  const p = parseFen(fen), m = readMove(p, uci);
  if (m < 0) throw new Error(`illegal move ${uci} in ${fen}`);
  return { p, m };
}

/** Value won or lost for the pawn or piece `u` just moved, in centipawns, after the best run of captures on its square. */
export function seeAfter(p, u, promo) {
  const side = u.x > 0 ? 1 : -1;
  return VAL[Math.abs(u.cap)] + (promo ? VAL[promo] - VAL[P] : 0) - exchange(p, u.to, -side);
}

/**
 * Static exchange evaluation of a move, in centipawns for the mover. Works for quiet moves too
 * (a knight put where a pawn can take it gives -300). Pinned pieces do not count as takers.
 */
export function see(fen, uci) {
  const { p, m } = load(fen, uci);
  return seeAfter(p, make(p, mvFrom(m), mvTo(m), mvPromo(m)), mvPromo(m));
}

/**
 * Every piece of the mover that the other side can win by simple captures after the move, worst loss first.
 * @returns {{square:string, piece:string, loss:number}[]} piece is a letter like 'n'
 */
export function hangingAfter(fen, uci) {
  const { p, m } = load(fen, uci), side = p.turn, out = [];
  make(p, mvFrom(m), mvTo(m), mvPromo(m));
  for (let s = 0; s < 120; s++) {
    if (s & 0x88) { s += 7; continue; }
    const t = p.b[s] * side;
    if (t <= 0 || t === K) continue;
    const loss = exchange(p, s, -side);
    if (loss > 0) out.push({ square: sqName(s), piece: letterOf(t), loss });
  }
  return out.sort((a, b) => b.loss - a.loss);
}

/** Squares of the pieces that attack a square, cheapest first. @returns {{w:string[], b:string[]}} */
export function attackers(fen, square) {
  const p = parseFen(fen), s = sqIndex(square);
  return { w: attackersOf(p.b, s, 1).map(sqName), b: attackersOf(p.b, s, -1).map(sqName) };
}
