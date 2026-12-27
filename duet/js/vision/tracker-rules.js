// Small, allocation-free chess rules for the move tracker.
// The tracker scores every legal move on camera frames, so it needs legal moves in a few
// microseconds and it must keep working on odd positions (a square fixed by a tap, a missing
// king). chess.js needs about 2 ms for a verbose move list, which is far too slow here.
// The tests check this file against chess.js (perft, FEN and SAN on thousands of moves).
//
// Squares are 0..63, a1 = 0, b1 = 1, ... h8 = 63 (file + 8 * rank).
// Pieces are 0 = empty, 1..6 = white P N B R Q K, 7..12 = black p n b r q k.

export const EMPTY = 0;
export const WP = 1, WN = 2, WB = 3, WR = 4, WQ = 5, WK = 6;
export const BP = 7, BN = 8, BB = 9, BR = 10, BQ = 11, BK = 12;
export const PIECE_CHARS = '.PNBRQKpnbrqk';
export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export const F_NORMAL = 0, F_DOUBLE = 1, F_EP = 2, F_CASTLE_K = 3, F_CASTLE_Q = 4;

const KNIGHT_T = [], KING_T = [], RAYS = []; // RAYS[sq][dir] = squares along the ray, dirs 0..3 orthogonal, 4..7 diagonal
{
  const kn = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  const kg = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]];
  for (let sq = 0; sq < 64; sq++) {
    const f = sq & 7, r = sq >> 3;
    const a = [], b = [], rays = [];
    for (const [df, dr] of kn) { const nf = f + df, nr = r + dr; if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) a.push(nf + 8 * nr); }
    for (const [df, dr] of kg) {
      const nf = f + df, nr = r + dr; if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) b.push(nf + 8 * nr);
      const ray = []; let x = f + df, y = r + dr;
      while (x >= 0 && x < 8 && y >= 0 && y < 8) { ray.push(x + 8 * y); x += df; y += dr; }
      rays.push(Uint8Array.from(ray));
    }
    KNIGHT_T.push(Uint8Array.from(a)); KING_T.push(Uint8Array.from(b)); RAYS.push(rays);
  }
}

export const MAX_MOVES = 256;

/** A move list with fixed capacity, reused between calls. */
export function createMoveList() {
  return { n: 0, from: new Uint8Array(MAX_MOVES), to: new Uint8Array(MAX_MOVES), promo: new Uint8Array(MAX_MOVES), flag: new Uint8Array(MAX_MOVES) };
}

export function createPosition() {
  return { board: new Int8Array(64), turn: 0, castle: 0, ep: -1, half: 0, full: 1 };
}

export function copyPosition(dst, src) {
  dst.board.set(src.board); dst.turn = src.turn; dst.castle = src.castle; dst.ep = src.ep; dst.half = src.half; dst.full = src.full;
  return dst;
}

export const colorOf = (p) => (p > 6 ? 1 : 0);
export const typeOf = (p) => (p > 6 ? p - 6 : p); // 1..6 = P N B R Q K
export const sqName = (sq) => 'abcdefgh'[sq & 7] + ((sq >> 3) + 1);
export const sqFromName = (s) => (s.charCodeAt(0) - 97) + 8 * (s.charCodeAt(1) - 49);

/** Parse a FEN into pos. Lenient: missing fields get defaults. Returns pos. */
export function parseFen(fen, pos = createPosition()) {
  const parts = String(fen).trim().split(/\s+/);
  pos.board.fill(0);
  let r = 7, f = 0;
  for (const ch of parts[0]) {
    if (ch === '/') { r--; f = 0; } else if (ch >= '1' && ch <= '8') f += ch.charCodeAt(0) - 48;
    else { const p = PIECE_CHARS.indexOf(ch); if (p > 0 && r >= 0 && f < 8) pos.board[f + 8 * r] = p; f++; }
  }
  pos.turn = parts[1] === 'b' ? 1 : 0;
  pos.castle = 0;
  const c = parts[2] || '-';
  if (c.includes('K')) pos.castle |= 1; if (c.includes('Q')) pos.castle |= 2; if (c.includes('k')) pos.castle |= 4; if (c.includes('q')) pos.castle |= 8;
  pos.ep = parts[3] && parts[3] !== '-' ? sqFromName(parts[3]) : -1;
  pos.half = parts[4] ? parseInt(parts[4], 10) || 0 : 0;
  pos.full = parts[5] ? parseInt(parts[5], 10) || 1 : 1;
  return pos;
}

/** Is square sq attacked by side `by` (0 white, 1 black)? */
export function attacked(b, sq, by) {
  const f = sq & 7;
  if (by === 0) {
    if (f > 0 && sq >= 9 && b[sq - 9] === WP) return true;
    if (f < 7 && sq >= 7 && b[sq - 7] === WP) return true;
  } else {
    if (f > 0 && sq + 7 < 64 && b[sq + 7] === BP) return true;
    if (f < 7 && sq + 9 < 64 && b[sq + 9] === BP) return true;
  }
  const o = by * 6;
  let t = KNIGHT_T[sq];
  for (let i = 0; i < t.length; i++) if (b[t[i]] === WN + o) return true;
  t = KING_T[sq];
  for (let i = 0; i < t.length; i++) if (b[t[i]] === WK + o) return true;
  const rays = RAYS[sq];
  for (let d = 0; d < 8; d++) {
    const ray = rays[d], slider = d < 4 ? WR + o : WB + o, queen = WQ + o;
    for (let i = 0; i < ray.length; i++) {
      const p = b[ray[i]];
      if (p !== 0) { if (p === slider || p === queen) return true; break; }
    }
  }
  return false;
}

function kingSquare(b, side) {
  const k = side ? BK : WK;
  for (let i = 0; i < 64; i++) if (b[i] === k) return i;
  return -1;
}

export function inCheck(pos, side = pos.turn) {
  const k = kingSquare(pos.board, side);
  return k >= 0 && attacked(pos.board, k, side ^ 1);
}

// Is the pseudo-legal move legal (own king not left in check)? Plays it on the board and takes it back.
function legalAfter(pos, from, to, flag, side) {
  const b = pos.board, moved = b[from], captured = b[to];
  let epSq = -1, epPiece = 0;
  b[to] = moved; b[from] = 0;
  if (flag === F_EP) { epSq = side === 0 ? to - 8 : to + 8; epPiece = b[epSq]; b[epSq] = 0; }
  const k = typeOf(moved) === 6 ? to : kingSquare(b, side);
  const ok = k < 0 || !attacked(b, k, side ^ 1);
  b[from] = moved; b[to] = captured;
  if (epSq >= 0) b[epSq] = epPiece;
  return ok;
}

function push(list, pos, from, to, promo, flag, side) {
  if (list.n >= MAX_MOVES) return;
  if (!legalAfter(pos, from, to, flag, side)) return;
  const i = list.n++;
  list.from[i] = from; list.to[i] = to; list.promo[i] = promo; list.flag[i] = flag;
}

/**
 * All legal moves for `side` (default: the side to move). Appends to the list when `append` is set.
 * promo is 0 or the piece type 2..5 (N B R Q).
 */
export function genLegal(pos, list, side = pos.turn, append = false) {
  if (!append) list.n = 0;
  const b = pos.board, o = side * 6;
  for (let from = 0; from < 64; from++) {
    const p = b[from];
    if (p === 0 || (p > 6 ? 1 : 0) !== side) continue;
    const t = p - o, f = from & 7, r = from >> 3;
    if (t === 1) {
      const dir = side === 0 ? 8 : -8, startR = side === 0 ? 1 : 6, lastR = side === 0 ? 6 : 1;
      const one = from + dir;
      if (one >= 0 && one < 64) {
        if (b[one] === 0) {
          if (r === lastR) { for (let pr = 5; pr >= 2; pr--) push(list, pos, from, one, pr, F_NORMAL, side); }
          else {
            push(list, pos, from, one, 0, F_NORMAL, side);
            if (r === startR && b[one + dir] === 0) push(list, pos, from, one + dir, 0, F_DOUBLE, side);
          }
        }
        for (let df = -1; df <= 1; df += 2) {
          const nf = f + df; if (nf < 0 || nf > 7) continue;
          const to = one + df, q = b[to];
          if (q !== 0 && (q > 6 ? 1 : 0) !== side) {
            if (r === lastR) { for (let pr = 5; pr >= 2; pr--) push(list, pos, from, to, pr, F_NORMAL, side); }
            else push(list, pos, from, to, 0, F_NORMAL, side);
          } else if (to === pos.ep && q === 0 && pos.ep >= 0 && r === (side === 0 ? 4 : 3)) {
            const victim = b[side === 0 ? to - 8 : to + 8];
            if (victim === (side === 0 ? BP : WP)) push(list, pos, from, to, 0, F_EP, side);
          }
        }
      }
    } else if (t === 2 || t === 6) {
      const tt = t === 2 ? KNIGHT_T[from] : KING_T[from];
      for (let i = 0; i < tt.length; i++) {
        const to = tt[i], q = b[to];
        if (q === 0 || (q > 6 ? 1 : 0) !== side) push(list, pos, from, to, 0, F_NORMAL, side);
      }
      if (t === 6) {
        const home = side === 0 ? 4 : 60, rook = WR + o;
        if (from === home && !attacked(b, home, side ^ 1)) {
          const kBit = side === 0 ? 1 : 4, qBit = side === 0 ? 2 : 8;
          if ((pos.castle & kBit) && b[home + 3] === rook && b[home + 1] === 0 && b[home + 2] === 0 && !attacked(b, home + 1, side ^ 1)) {
            push(list, pos, home, home + 2, 0, F_CASTLE_K, side);
          }
          if ((pos.castle & qBit) && b[home - 4] === rook && b[home - 1] === 0 && b[home - 2] === 0 && b[home - 3] === 0 && !attacked(b, home - 1, side ^ 1)) {
            push(list, pos, home, home - 2, 0, F_CASTLE_Q, side);
          }
        }
      }
    } else {
      const rays = RAYS[from], d0 = t === 3 ? 4 : 0, d1 = t === 4 ? 4 : 8;
      for (let d = d0; d < d1; d++) {
        const ray = rays[d];
        for (let i = 0; i < ray.length; i++) {
          const to = ray[i], q = b[to];
          if (q === 0) push(list, pos, from, to, 0, F_NORMAL, side);
          else { if ((q > 6 ? 1 : 0) !== side) push(list, pos, from, to, 0, F_NORMAL, side); break; }
        }
      }
    }
  }
  return list.n;
}

/** Play a move on pos (no legality check). `side` defaults to the colour of the moving piece. */
export function makeMove(pos, from, to, promo, flag) {
  const b = pos.board, p = b[from], side = p > 6 ? 1 : 0, o = side * 6, t = p - o;
  const captured = b[to];
  b[to] = promo ? promo + o : p; b[from] = 0;
  if (flag === F_EP) b[side === 0 ? to - 8 : to + 8] = 0;
  else if (flag === F_CASTLE_K) { b[to - 1] = b[to + 1]; b[to + 1] = 0; }
  else if (flag === F_CASTLE_Q) { b[to + 1] = b[to - 2]; b[to - 2] = 0; }
  if (t === 6) pos.castle &= side === 0 ? ~3 : ~12;
  if (from === 0 || to === 0) pos.castle &= ~2;
  if (from === 7 || to === 7) pos.castle &= ~1;
  if (from === 56 || to === 56) pos.castle &= ~8;
  if (from === 63 || to === 63) pos.castle &= ~4;
  pos.ep = flag === F_DOUBLE ? (from + to) >> 1 : -1;
  pos.half = (t === 1 || captured !== 0 || flag === F_EP) ? 0 : pos.half + 1;
  if (side === 1) pos.full++;
  pos.turn = side ^ 1;
}

const scratchList = createMoveList();

/** FEN of pos. Like chess.js, the en passant square is written only when a capture there is legal. */
export function toFen(pos) {
  const b = pos.board;
  let s = '';
  for (let r = 7; r >= 0; r--) {
    let run = 0;
    for (let f = 0; f < 8; f++) {
      const p = b[f + 8 * r];
      if (p === 0) run++; else { if (run) { s += run; run = 0; } s += PIECE_CHARS[p]; }
    }
    if (run) s += run;
    if (r) s += '/';
  }
  let c = '';
  if (pos.castle & 1) c += 'K'; if (pos.castle & 2) c += 'Q'; if (pos.castle & 4) c += 'k'; if (pos.castle & 8) c += 'q';
  let ep = '-';
  if (pos.ep >= 0) {
    const side = pos.turn, pawn = side === 0 ? WP : BP, f = pos.ep & 7;
    const r0 = side === 0 ? pos.ep - 8 : pos.ep + 8;
    for (let df = -1; df <= 1 && ep === '-'; df += 2) {
      const nf = f + df; if (nf < 0 || nf > 7) continue;
      const from = r0 + df;
      if (from >= 0 && from < 64 && b[from] === pawn && legalAfter(pos, from, pos.ep, F_EP, side)) ep = sqName(pos.ep);
    }
  }
  return `${s} ${pos.turn ? 'b' : 'w'} ${c || '-'} ${ep} ${pos.half} ${pos.full}`;
}

export function uciOf(from, to, promo) {
  return sqName(from) + sqName(to) + (promo ? ' nbrq'[promo - 1] : '');
}

const sanPos = createPosition();

/** SAN of move i of `list`, which must be the legal move list of pos for the side that moves. */
export function sanOf(pos, list, i) {
  const from = list.from[i], to = list.to[i], promo = list.promo[i], flag = list.flag[i];
  const b = pos.board, p = b[from], t = typeOf(p);
  let s;
  if (flag === F_CASTLE_K) s = 'O-O';
  else if (flag === F_CASTLE_Q) s = 'O-O-O';
  else {
    const capture = b[to] !== 0 || flag === F_EP;
    if (t === 1) {
      s = (capture ? 'abcdefgh'[from & 7] + 'x' : '') + sqName(to) + (promo ? '=' + ' NBRQ'[promo - 1] : '');
    } else {
      let same = 0, sameFile = 0, sameRank = 0;
      for (let j = 0; j < list.n; j++) {
        if (j === i || list.to[j] !== to || b[list.from[j]] !== p) continue;
        same++;
        if ((list.from[j] & 7) === (from & 7)) sameFile++;
        if ((list.from[j] >> 3) === (from >> 3)) sameRank++;
      }
      let dis = '';
      if (same) dis = sameFile === 0 ? 'abcdefgh'[from & 7] : sameRank === 0 ? String((from >> 3) + 1) : sqName(from);
      s = ' NBRQK'[t - 1] + dis + (capture ? 'x' : '') + sqName(to);
    }
  }
  copyPosition(sanPos, pos);
  makeMove(sanPos, from, to, promo, flag);
  if (inCheck(sanPos, sanPos.turn)) s += genLegal(sanPos, scratchList, sanPos.turn) === 0 ? '#' : '+';
  return s;
}

/** Index of the move in the list, or -1. promo is the piece type 2..5 or 0. */
export function findMove(list, from, to, promo = 0) {
  for (let i = 0; i < list.n; i++) if (list.from[i] === from && list.to[i] === to && list.promo[i] === promo) return i;
  return -1;
}

export function parseUci(uci) {
  return { from: sqFromName(uci.slice(0, 2)), to: sqFromName(uci.slice(2, 4)), promo: uci.length > 4 ? ' nbrq'.indexOf(uci[4]) + 1 : 0 };
}

/** Castling rights that the pieces on the board still allow (used when a position is read from the screen). */
export function plausibleCastle(b) {
  let c = 0;
  if (b[4] === WK) { if (b[7] === WR) c |= 1; if (b[0] === WR) c |= 2; }
  if (b[60] === BK) { if (b[63] === BR) c |= 4; if (b[56] === BR) c |= 8; }
  return c;
}
