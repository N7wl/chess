// Fast static safety checks for a move, no engine needed.
// Moves are UCI strings (e2e4, a7a8q). Scores are centipawns.
import { Chess } from '../core/chess.js';

export const VALUES = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
const MATE_LOSS = 10000;
const SAFE_LIMIT = 100; // losing a pawn or more is not safe
const NAMES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

const KNIGHT = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const LINE = [[1, 0], [-1, 0], [0, 1], [0, -1]];

// Board: 64 cells, a1 = 0, h8 = 63, holding FEN letters or null.
const toIndex = (sq) => sq.charCodeAt(0) - 97 + (sq.charCodeAt(1) - 49) * 8;
const colorOf = (p) => (p < 'a' ? 'w' : 'b');
const other = (c) => (c === 'w' ? 'b' : 'w');
const valueOf = (p) => (p ? VALUES[p.toLowerCase()] : 0);

function parseBoard(fen) {
  const board = new Array(64).fill(null);
  fen.split(' ')[0].split('/').forEach((row, i) => {
    let file = 0;
    for (const ch of row) {
      if (ch >= '1' && ch <= '8') file += Number(ch);
      else board[(7 - i) * 8 + file++] = ch;
    }
  });
  return board;
}

// Squares of every `color` piece attacking `sq`. Rays are walked on the current
// board, so pieces behind one that has already captured (x-rays) show up.
function attackers(board, sq, color) {
  const found = [];
  const f = sq & 7;
  const r = sq >> 3;
  const at = (df, dr) => {
    const x = f + df;
    const y = r + dr;
    return x < 0 || x > 7 || y < 0 || y > 7 ? -1 : y * 8 + x;
  };
  const check = (i, type) => {
    const p = i >= 0 && board[i];
    if (p && colorOf(p) === color && p.toLowerCase() === type) found.push(i);
  };
  const back = color === 'w' ? -1 : 1;
  check(at(-1, back), 'p');
  check(at(1, back), 'p');
  for (const [a, b] of KNIGHT) check(at(a, b), 'n');
  for (const [dirs, slider] of [[DIAG, 'b'], [LINE, 'r']]) {
    for (const [a, b] of dirs) {
      check(at(a, b), 'k');
      for (let n = 1; ; n++) {
        const i = at(a * n, b * n);
        if (i < 0) break;
        const p = board[i];
        if (!p) continue;
        const type = p.toLowerCase();
        if (colorOf(p) === color && (type === slider || type === 'q')) found.push(i);
        break;
      }
    }
  }
  return found;
}

function kingAttacked(board, color) {
  const king = board.indexOf(color === 'w' ? 'K' : 'k');
  return king >= 0 && attackers(board, king, other(color)).length > 0;
}

// Best result for `color` from capturing on `sq`, or 0 if it is better not to.
// Captures that expose the king are skipped, so pins and defended squares count.
function recapture(board, sq, color) {
  const order = attackers(board, sq, color).sort(
    (a, b) => (valueOf(board[a]) || 1e6) - (valueOf(board[b]) || 1e6),
  );
  for (const from of order) {
    const next = board.slice();
    let piece = board[from];
    let gain = valueOf(board[sq]);
    if (piece.toLowerCase() === 'p' && (sq < 8 || sq > 55)) {
      piece = color === 'w' ? 'Q' : 'q';
      gain += VALUES.q - VALUES.p;
    }
    next[from] = null;
    next[sq] = piece;
    if (kingAttacked(next, color)) continue;
    return Math.max(0, gain - recapture(next, sq, other(color)));
  }
  return 0;
}

function seeBoard(source, uci) {
  const from = toIndex(uci.slice(0, 2));
  const to = toIndex(uci.slice(2, 4));
  const board = source.slice();
  let piece = board[from];
  const color = colorOf(piece);
  const type = piece.toLowerCase();
  let gain = valueOf(board[to]);

  if (type === 'p' && (from & 7) !== (to & 7) && !board[to]) {
    const passed = (from & 56) + (to & 7); // en passant
    gain = valueOf(board[passed]);
    board[passed] = null;
  }
  if (type === 'k' && Math.abs(from - to) === 2) {
    const rook = to > from ? to + 1 : to - 2; // castling
    board[(from + to) / 2] = board[rook];
    board[rook] = null;
  }
  if (uci[4]) {
    piece = color === 'w' ? uci[4].toUpperCase() : uci[4].toLowerCase();
    gain += valueOf(piece) - VALUES.p;
  }
  board[from] = null;
  board[to] = piece;
  return gain - recapture(board, to, other(color));
}

// Plays the move with chess.js. Throws if it is not legal.
function play(fen, uci) {
  const chess = new Chess(fen);
  let move = null;
  try {
    move = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  } catch { /* reported below */ }
  if (!move) throw new Error(`Illegal move ${uci} in ${fen}`);
  return { chess, move };
}

function hangingAfter(chess) {
  const board = parseBoard(chess.fen());
  const worst = new Map();
  for (const m of chess.moves({ verbose: true })) {
    if (!m.captured) continue;
    const loss = seeBoard(board, m.from + m.to + (m.promotion || ''));
    if (loss <= 0) continue;
    const square = m.flags.includes('e') ? m.to[0] + m.from[1] : m.to;
    const known = worst.get(square);
    if (!known || loss > known.loss) {
      worst.set(square, { square, piece: m.captured, loss, by: m.from });
    }
  }
  return [...worst.values()].sort((a, b) => b.loss - a.loss);
}

const mateIn = (chess) => chess.moves().find((san) => san.endsWith('#')) || null;

/** Static exchange result in centipawns for the side playing `uci`. */
export function see(fen, uci) {
  play(fen, uci);
  return seeBoard(parseBoard(fen), uci);
}

/**
 * The mover's pieces the opponent can win after `uci`, worst first:
 * [{ square, piece, loss, by }]. Only legal captures count.
 */
export function hangs(fen, uci) {
  return hangingAfter(play(fen, uci).chess);
}

/** True if the opponent has a mate in one after `uci`. */
export function allowsMateInOne(fen, uci) {
  return mateIn(play(fen, uci).chess) !== null;
}

/**
 * Quick verdict: { safe, loss, why }. `loss` is the worst single capture
 * after the move, minus whatever the move itself won.
 */
export function quickSafe(fen, uci) {
  const { chess, move } = play(fen, uci);
  const replies = chess.moves();
  if (!replies.length) {
    const mate = move.san.endsWith('#');
    return { safe: true, loss: 0, why: mate ? 'Checkmate' : 'Stalemate, the game is a draw' };
  }
  const mate = mateIn(chess);
  if (mate) return { safe: false, loss: MATE_LOSS, why: `Allows mate in one with ${mate}` };

  const [worst] = hangingAfter(chess);
  if (!worst) return { safe: true, loss: 0, why: 'Nothing is left hanging' };
  const won = (move.captured ? VALUES[move.captured] : 0)
    + (move.promotion ? VALUES[move.promotion] - VALUES.p : 0);
  const loss = Math.max(0, worst.loss - won);
  const where = `${NAMES[worst.piece]} on ${worst.square}`;
  if (loss >= SAFE_LIMIT) return { safe: false, loss, why: `Leaves the ${where} hanging` };
  return { safe: true, loss, why: `The ${where} can be taken, but the trade is about even` };
}
