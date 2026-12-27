// Tiny board used only for the reason text. chess.js is far too slow for this many what-if checks.
// Squares are 0..63, 0 = a8, 63 = h1. Pieces are FEN letters, '' is empty.
export const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
export const sqOf = (s) => (8 - +s[1]) * 8 + s.charCodeAt(0) - 97;
export const colorOf = (p) => (p < 'a' ? 'w' : 'b');
export const other = (c) => (c === 'w' ? 'b' : 'w');
const lower = { P: 'p', N: 'n', B: 'b', R: 'r', Q: 'q', K: 'k', p: 'p', n: 'n', b: 'b', r: 'r', q: 'q', k: 'k' };
export const kind = (p) => lower[p];
export const val = (p) => (p ? VAL[lower[p]] : 0);

const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]], LINE = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const step = (ds) => Array.from({ length: 64 }, (_, s) => ds
  .map(([dx, dy]) => [(s & 7) + dx, (s >> 3) + dy])
  .filter(([x, y]) => x >= 0 && x < 8 && y >= 0 && y < 8).map(([x, y]) => y * 8 + x));
const ray = (ds) => Array.from({ length: 64 }, (_, s) => ds.map(([dx, dy]) => {
  const r = [];
  for (let x = (s & 7) + dx, y = (s >> 3) + dy; x >= 0 && x < 8 && y >= 0 && y < 8; x += dx, y += dy) r.push(y * 8 + x);
  return r;
}).filter((r) => r.length));
const KN = step([[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]);
const KI = step([...DIAG, ...LINE]);
const PW = { w: step([[1, -1], [-1, -1]]), b: step([[1, 1], [-1, 1]]) };
const RB = ray(DIAG), RR = ray(LINE), RQ = RB.map((r, i) => r.concat(RR[i]));
export const raysFor = (k, s) => (k === 'b' ? RB[s] : k === 'r' ? RR[s] : RQ[s]);

export function parseFen(fen) {
  const [rows, turn = 'w', , ep = '-'] = fen.trim().split(/\s+/);
  const b = [];
  for (const ch of rows) {
    if (ch === '/') continue;
    if (ch >= '1' && ch <= '8') for (let i = +ch; i > 0; i--) b.push('');
    else b.push(ch);
  }
  return { b, turn, ep: ep === '-' ? -1 : sqOf(ep) };
}

// Squares hit by the piece standing on s.
export function hits(b, s) {
  const p = b[s], k = kind(p);
  if (k === 'n') return KN[s];
  if (k === 'k') return KI[s];
  if (k === 'p') return PW[colorOf(p)][s];
  const out = [];
  for (const r of raysFor(k, s)) for (const t of r) { out.push(t); if (b[t]) break; }
  return out;
}

export function attackers(b, s, c) {
  const w = c === 'w', out = [];
  for (const t of PW[other(c)][s]) if (b[t] === (w ? 'P' : 'p')) out.push(t);
  for (const t of KN[s]) if (b[t] === (w ? 'N' : 'n')) out.push(t);
  const B = w ? 'B' : 'b', R = w ? 'R' : 'r', Q = w ? 'Q' : 'q';
  for (const r of RB[s]) for (const t of r) if (b[t]) { if (b[t] === B || b[t] === Q) out.push(t); break; }
  for (const r of RR[s]) for (const t of r) if (b[t]) { if (b[t] === R || b[t] === Q) out.push(t); break; }
  for (const t of KI[s]) if (b[t] === (w ? 'K' : 'k')) out.push(t);
  return out;
}
export const kingSq = (b, c) => b.indexOf(c === 'w' ? 'K' : 'k');
export function inCheck(b, c) { const k = kingSq(b, c); return k >= 0 && attackers(b, k, other(c)).length > 0; }

// Returns a new board. Handles castling, en passant and promotion.
export function play(b, from, to, promo) {
  const n = b.slice(), p = n[from], k = kind(p);
  if (k === 'p' && (from & 7) !== (to & 7) && !n[to]) n[(from & 56) | (to & 7)] = '';
  if (k === 'k' && Math.abs(from - to) === 2) {
    const [rf, rt] = to > from ? [to + 1, to - 1] : [to - 2, to + 1];
    n[rt] = n[rf]; n[rf] = '';
  }
  n[to] = p; n[from] = '';
  if (k === 'p' && (to < 8 || to > 55)) n[to] = p === 'P' ? (promo || 'q').toUpperCase() : (promo || 'q');
  return n;
}

// Best result for side c when it may take on s (0 when it is better not to).
export function gainOn(b, s, c) {
  let best = -1, bv = 1e9;
  for (const a of attackers(b, s, c)) {
    const v = val(b[a]);
    if (v < bv && !inCheck(play(b, a, s), c)) { best = a; bv = v; }
  }
  return best < 0 ? 0 : Math.max(0, exchange(b, best, s));
}
// Material won by moving from -> to once all sensible trades there are done.
export function exchange(b, from, to, promo) {
  const p = b[from], ep = kind(p) === 'p' && (from & 7) !== (to & 7) && !b[to];
  const n = play(b, from, to, promo);
  return (ep ? 1 : val(b[to])) + val(n[to]) - val(p) - gainOn(n, to, other(colorOf(p)));
}

export function* moves(b, c, ep = -1) {
  for (let s = 0; s < 64; s++) {
    const p = b[s];
    if (!p || colorOf(p) !== c) continue;
    if (kind(p) === 'p') {
      const d = c === 'w' ? -8 : 8, home = c === 'w' ? 6 : 1;
      if (!b[s + d]) { yield [s, s + d]; if (s >> 3 === home && !b[s + 2 * d]) yield [s, s + 2 * d]; }
      for (const t of PW[c][s]) if (t === ep || (b[t] && colorOf(b[t]) !== c)) yield [s, t];
    } else for (const t of hits(b, s)) if (!b[t] || colorOf(b[t]) !== c) yield [s, t];
  }
}
export function hasMove(b, c, ep) {
  for (const [f, t] of moves(b, c, ep)) if (!inCheck(play(b, f, t), c)) return true;
  return false;
}
export function mateInOne(b, c) {
  const k = kingSq(b, other(c));
  if (k < 0) return false;
  for (const [f, t] of moves(b, c)) {
    if (t === k) continue;
    const n = play(b, f, t);
    if (inCheck(n, other(c)) && !inCheck(n, c) && !hasMove(n, other(c), -1)) return true;
  }
  return false;
}
export function material(b, c) {
  let m = 0;
  for (const p of b) if (p && kind(p) !== 'k') m += colorOf(p) === c ? val(p) : -val(p);
  return m;
}
