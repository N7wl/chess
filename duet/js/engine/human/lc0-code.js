// The lc0 input and output format: 112 input planes and 1858 policy moves. Pure, runs anywhere.
// Checked against lc0 v0.31.2 (src/neural/encoder.cc, src/chess/bitboard.cc), see docs/human.md.
import { parseFen, legalMoves, uciOf, keyOf } from '../brain-rules.js';

export const PLANES = 112;
/** Floats per position. */
export const INPUT_SIZE = PLANES * 64;
export const POLICY_SIZE = 1858;
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -';

// Squares here are lc0 squares, a1 = 0, h1 = 7, h8 = 63, always seen from the side to move.

const MOVE_INDEX = new Int16Array(4096).fill(-1);
const PROMO_INDEX = new Int16Array(64 * 4).fill(-1); // [from file][to file][0 q, 1 r, 2 b]
/** The 1858 moves as text, side to move plays up the board. */
export const MOVES = [];
{
  const name = (s) => 'abcdefgh'[s & 7] + ((s >> 3) + 1);
  for (let f = 0; f < 64; f++) {
    for (let t = 0; t < 64; t++) {
      const dx = Math.abs((f & 7) - (t & 7));
      const dy = Math.abs((f >> 3) - (t >> 3));
      if (f === t || !(dx === 0 || dy === 0 || dx === dy || dx + dy === 3)) continue;
      MOVE_INDEX[f * 64 + t] = MOVES.length;
      MOVES.push(name(f) + name(t));
    }
  }
  for (let f = 0; f < 8; f++) {
    for (let t = Math.max(0, f - 1); t <= Math.min(7, f + 1); t++) {
      for (let p = 0; p < 3; p++) {
        PROMO_INDEX[(f * 8 + t) * 4 + p] = MOVES.length;
        MOVES.push(name(48 + f) + name(56 + t) + 'qrb'[p]);
      }
    }
  }
}

/** Index of a move (from brain-rules) in the policy output. Castling is "king takes own rook", promotion to a knight has no letter. */
export function policyIndex(p, m) {
  const flip = p.turn ? 0 : 0x70; // 0x88 squares count from a8
  const from = m.from ^ flip;
  let to = m.to ^ flip;
  if ((p.b[m.from] & 7) === 6) {
    if (m.to - m.from === 2) to = (m.to + 1) ^ flip;
    else if (m.from - m.to === 2) to = (m.to - 2) ^ flip;
  }
  if (m.promo && m.promo !== 2) return PROMO_INDEX[((from & 7) * 8 + (to & 7)) * 4 + (m.promo === 5 ? 0 : m.promo === 4 ? 1 : 2)];
  return MOVE_INDEX[((from >> 4) * 8 + (from & 7)) * 64 + (to >> 4) * 8 + (to & 7)];
}

const parsed = (x) => (typeof x === 'string' ? parseFen(x) : x);

/**
 * Writes the planes of one position into out at offset. The place must be zero already.
 * @param {string|object} fen      the position to judge
 * @param {string[]} [history]     earlier positions of the game, oldest first, without the position itself
 *
 * lc0 fills missing history with the oldest known position ("fen only"), but leaves it empty when that is the start
 * position. When the last move was a two step pawn move, the filled positions show the pawn on its old square.
 */
export function encodePlanes(fen, out, offset = 0, history = null) {
  const now = parsed(fen);
  const us = now.turn;
  const flip = us ? 0 : 0x70;
  const known = history ? history.length : 0;
  let pos = now;
  let text = typeof fen === 'string' ? fen : null;
  let isStart = false;
  for (let i = 0; i < 8; i++) {
    const at = known - i; // history[at] is the position i half moves ago
    const real = at >= 0 || i === 0;
    if (i > 0 && real) { text = history[at]; pos = parsed(text); }
    if (i === 0 || real) isStart = !!text && at <= 0 && keyOf(text) === START;
    if (!real && isStart) break;
    const base = offset + i * 13 * 64;
    const b = pos.b;
    for (let s = 0; s < 128; s++) {
      if (s & 0x88) { s += 7; continue; }
      const x = b[s];
      if (!x) continue;
      const q = s ^ flip;
      out[base + (((x >> 3) === us ? 0 : 6) + (x & 7) - 1) * 64 + (q >> 4) * 8 + (q & 7)] = 1;
    }
    if (real && known && text && repeated(history, at, text)) out.fill(1, base + 12 * 64, base + 13 * 64);
    if (!real && pos.ep >= 0) {
      const file = pos.ep & 7;
      // the pawn that just moved belongs to the side that is not to move in that position
      const mine = pos.turn !== us;
      const plane = base + (mine ? 0 : 6) * 64;
      out[plane + (mine ? 24 : 32) + file] = 0;
      out[plane + (mine ? 8 : 48) + file] = 1;
    }
  }
  const aux = offset + 104 * 64;
  const c = now.castling;
  const [k, q, tk, tq] = us ? [4, 8, 1, 2] : [1, 2, 4, 8];
  if (c & q) out.fill(1, aux, aux + 64);
  if (c & k) out.fill(1, aux + 64, aux + 128);
  if (c & tq) out.fill(1, aux + 128, aux + 192);
  if (c & tk) out.fill(1, aux + 192, aux + 256);
  if (us) out.fill(1, aux + 256, aux + 320);
  if (now.half) out.fill(now.half, aux + 320, aux + 384);
  out.fill(1, aux + 448, aux + 512);
}

function repeated(history, at, text) {
  const k = keyOf(text);
  for (let j = Math.min(at, history.length) - 2; j >= 0; j -= 2) if (keyOf(history[j]) === k) return true;
  return false;
}

/** Softmax over the moves of one position, most likely first. scores[offset + i] belongs to moves[i] (UCI). */
export function rank(moves, scores, offset = 0) {
  const out = new Array(moves.length);
  let max = -Infinity;
  for (let i = 0; i < moves.length; i++) if (scores[offset + i] > max) max = scores[offset + i];
  let sum = 0;
  for (let i = 0; i < moves.length; i++) { const p = Math.exp(scores[offset + i] - max); out[i] = { uci: moves[i], p }; sum += p; }
  for (const o of out) o.p /= sum;
  return out.sort((a, b) => b.p - a.p);
}

/** Legal moves of a position with their places in the policy output. */
export function legalIndexes(fen) {
  const p = parsed(fen);
  const moves = legalMoves(p);
  return { moves: moves.map(uciOf), index: moves.map((m) => policyIndex(p, m)) };
}

/** All 1858 scores of one position -> [{ uci, p }], legal moves only, most likely first. */
export function decodePolicy(fen, scores, offset = 0) {
  const { moves, index } = legalIndexes(fen);
  return rank(moves, index.map((i) => scores[offset + i]));
}
