// Small fast chess board for the reason rules. 0x88 squares: index = rank * 16 + file, a1 = 0.
// Pieces are 1..6 = pawn knight bishop rook queen king, positive for white, negative for black.
// Sides are 1 (white) and -1 (black).

export const P = 1, N = 2, B = 3, R = 4, Q = 5, K = 6;
/** Piece values in centipawns. Knight and bishop count the same so swapping them is an equal trade. */
export const VAL = [0, 100, 300, 300, 500, 900, 0];

const CODE = { p: P, n: N, b: B, r: R, q: Q, k: K };
const LETTER = '.pnbrqk';
export const N_DIRS = [33, 31, 18, 14, -33, -31, -18, -14];
export const K_DIRS = [1, -1, 16, -16, 17, 15, -17, -15]; // first four straight, last four diagonal

export const sqName = (s) => String.fromCharCode(97 + (s & 7)) + ((s >> 4) + 1);
export const sqIndex = (n) => (n.charCodeAt(1) - 49) * 16 + n.charCodeAt(0) - 97;
export const letterOf = (p) => LETTER[p < 0 ? -p : p];

/** @returns {{b:Int8Array,turn:number,castle:number,ep:number,wk:number,bk:number,half:number,full:number}} */
export function parseFen(fen) {
  const parts = fen.trim().split(/\s+/);
  const b = new Int8Array(128);
  let r = 7, f = 0, wk = -1, bk = -1;
  for (const c of parts[0]) {
    if (c === '/') { r--; f = 0; continue; }
    const d = c.charCodeAt(0) - 48;
    if (d >= 1 && d <= 8) { f += d; continue; }
    const low = c.toLowerCase();
    const s = r * 16 + f++;
    b[s] = c === low ? -CODE[low] : CODE[low];
    if (b[s] === K) wk = s; else if (b[s] === -K) bk = s;
  }
  const cs = parts[2] || '-';
  const castle = (cs.includes('K') ? 1 : 0) | (cs.includes('Q') ? 2 : 0) | (cs.includes('k') ? 4 : 0) | (cs.includes('q') ? 8 : 0);
  return {
    b, turn: parts[1] === 'b' ? -1 : 1, castle,
    ep: parts[3] && parts[3] !== '-' ? sqIndex(parts[3]) : -1,
    wk, bk, half: +parts[4] || 0, full: +parts[5] || 1,
  };
}

export function clonePos(p) { return { ...p, b: p.b.slice() }; }
export const kingOf = (p, side) => (side > 0 ? p.wk : p.bk);

/** Is `sq` attacked by any piece of `side`? */
export function attacked(b, sq, side) {
  const down = side > 0 ? -16 : 16;
  let s = sq + down - 1;
  if (!(s & 0x88) && b[s] === side) return true;
  s = sq + down + 1;
  if (!(s & 0x88) && b[s] === side) return true;
  const kn = N * side, kg = K * side, q = Q * side;
  for (let i = 0; i < 8; i++) {
    s = sq + N_DIRS[i];
    if (!(s & 0x88) && b[s] === kn) return true;
  }
  for (let i = 0; i < 8; i++) {
    const d = K_DIRS[i], line = (i < 4 ? R : B) * side;
    s = sq + d;
    if (s & 0x88) continue;
    if (b[s] === kg) return true;
    while (!(s & 0x88)) {
      const x = b[s];
      if (x) { if (x === line || x === q) return true; break; }
      s += d;
    }
  }
  return false;
}

/** Squares of every `side` piece that attacks `sq`, cheapest piece first. Pins are not considered. */
export function attackersOf(b, sq, side, out = []) {
  out.length = 0;
  const down = side > 0 ? -16 : 16;
  let s = sq + down - 1;
  if (!(s & 0x88) && b[s] === side) out.push(s);
  s = sq + down + 1;
  if (!(s & 0x88) && b[s] === side) out.push(s);
  for (let i = 0; i < 8; i++) {
    s = sq + N_DIRS[i];
    if (!(s & 0x88) && b[s] === N * side) out.push(s);
  }
  for (let i = 0; i < 8; i++) {
    const d = K_DIRS[i], line = (i < 4 ? R : B) * side;
    s = sq + d;
    if (s & 0x88) continue;
    if (b[s] === K * side) { out.push(s); continue; }
    while (!(s & 0x88)) {
      const x = b[s];
      if (x) { if (x === line || x === Q * side) out.push(s); break; }
      s += d;
    }
  }
  if (out.length > 1) out.sort((x, y) => Math.abs(b[x]) - Math.abs(b[y]));
  return out;
}

/** Squares attacked by the piece standing on `sq` (own pieces included), looking through nothing. */
export function attacksFrom(b, sq, out = []) {
  out.length = 0;
  const x = b[sq], side = x > 0 ? 1 : -1, t = x * side;
  if (t === P) {
    const up = sq + 16 * side;
    if (!((up - 1) & 0x88)) out.push(up - 1);
    if (!((up + 1) & 0x88)) out.push(up + 1);
  } else if (t === N || t === K) {
    const D = t === N ? N_DIRS : K_DIRS;
    for (let i = 0; i < 8; i++) { const s = sq + D[i]; if (!(s & 0x88)) out.push(s); }
  } else if (t) {
    for (let i = t === B ? 4 : 0, e = t === R ? 4 : 8; i < e; i++) {
      for (let s = sq + K_DIRS[i]; !(s & 0x88); s += K_DIRS[i]) { out.push(s); if (b[s]) break; }
    }
  }
  return out;
}

/** Does the piece on `from` attack `to`? */
export function hits(b, from, to) {
  const x = b[from], side = x > 0 ? 1 : -1, t = x * side, d = to - from;
  if (!d || !x) return false;
  if (t === P) return d === 16 * side - 1 || d === 16 * side + 1;
  if (t === N) return N_DIRS.includes(d);
  if (t === K) return K_DIRS.includes(d);
  const step = lineStep(from, to);
  if (!step) return false;
  const straight = step === 1 || step === -1 || step === 16 || step === -16;
  if (t === B ? straight : t === R ? !straight : false) return false;
  for (let s = from + step; s !== to; s += step) if (b[s]) return false;
  return true;
}

/** Step from one square towards another on a shared line, or 0. */
export function lineStep(from, to) {
  const dr = (to >> 4) - (from >> 4), df = (to & 7) - (from & 7);
  if (!dr && !df) return 0;
  if (dr && df && Math.abs(dr) !== Math.abs(df)) return 0;
  return Math.sign(dr) * 16 + Math.sign(df);
}

export const inCheck = (p, side) => attacked(p.b, kingOf(p, side), -side);

/** Play a move in place. Returns the undo record. `promo` is a piece number or 0. */
export function make(p, from, to, promo = 0) {
  const b = p.b, x = b[from], side = x > 0 ? 1 : -1, t = x * side;
  const u = { from, to, x, cap: b[to], capSq: to, rf: -1, rt: -1, castle: p.castle, ep: p.ep, wk: p.wk, bk: p.bk, turn: p.turn, half: p.half, full: p.full };
  b[from] = 0;
  p.ep = -1;
  p.half++;
  if (t === P) {
    p.half = 0;
    if (to === u.ep && !u.cap && (to & 7) !== (from & 7)) { u.capSq = to - 16 * side; u.cap = b[u.capSq]; b[u.capSq] = 0; }
    b[to] = promo ? promo * side : x;
    if (to - from === 32 * side) p.ep = from + 16 * side;
  } else {
    b[to] = x;
    if (t === K) {
      if (side > 0) p.wk = to; else p.bk = to;
      p.castle &= side > 0 ? ~3 : ~12;
      if (to - from === 2) { u.rf = to + 1; u.rt = to - 1; } else if (to - from === -2) { u.rf = to - 2; u.rt = to + 1; }
      if (u.rf >= 0) { b[u.rt] = b[u.rf]; b[u.rf] = 0; }
    }
  }
  if (u.cap) p.half = 0;
  if (p.castle) {
    if (from === 0 || to === 0) p.castle &= ~2;
    if (from === 7 || to === 7) p.castle &= ~1;
    if (from === 112 || to === 112) p.castle &= ~8;
    if (from === 119 || to === 119) p.castle &= ~4;
  }
  if (side < 0) p.full++;
  p.turn = -side;
  return u;
}

export function unmake(p, u) {
  const b = p.b;
  if (u.rf >= 0) { b[u.rf] = b[u.rt]; b[u.rt] = 0; }
  b[u.to] = 0;
  b[u.from] = u.x;
  if (u.cap) b[u.capSq] = u.cap;
  p.castle = u.castle; p.ep = u.ep; p.wk = u.wk; p.bk = u.bk; p.turn = u.turn; p.half = u.half; p.full = u.full;
}

export const mv = (from, to, promo = 0) => from | (to << 8) | (promo << 16);
export const mvFrom = (m) => m & 255, mvTo = (m) => (m >> 8) & 255, mvPromo = (m) => m >> 16;

function pushPawn(out, from, to) {
  const r = to >> 4;
  if (r === 0 || r === 7) out.push(mv(from, to, Q), mv(from, to, N), mv(from, to, R), mv(from, to, B));
  else out.push(mv(from, to));
}

/** Pseudo-legal moves of the piece on `s` (castling is fully checked). */
export function genFrom(p, s, out) {
  const b = p.b, x = b[s], side = x > 0 ? 1 : -1, t = x * side;
  if (t === P) {
    const up = 16 * side, one = s + up;
    if (!(one & 0x88) && !b[one]) {
      pushPawn(out, s, one);
      if ((s >> 4) === (side > 0 ? 1 : 6) && !b[one + up]) out.push(mv(s, one + up));
    }
    for (let k = -1; k <= 1; k += 2) {
      const c = one + k;
      if (!(c & 0x88) && (b[c] * side < 0 || (c === p.ep && p.turn === side))) pushPawn(out, s, c);
    }
  } else if (t === N || t === K) {
    const D = t === N ? N_DIRS : K_DIRS;
    for (let i = 0; i < 8; i++) { const c = s + D[i]; if (!(c & 0x88) && b[c] * side <= 0) out.push(mv(s, c)); }
    if (t === K && s === (side > 0 ? 4 : 116)) {
      const rights = side > 0 ? p.castle & 3 : p.castle >> 2;
      if (rights && !attacked(b, s, -side)) {
        if ((rights & 1) && b[s + 3] === R * side && !b[s + 1] && !b[s + 2] && !attacked(b, s + 1, -side) && !attacked(b, s + 2, -side)) out.push(mv(s, s + 2));
        if ((rights & 2) && b[s - 4] === R * side && !b[s - 1] && !b[s - 2] && !b[s - 3] && !attacked(b, s - 1, -side) && !attacked(b, s - 2, -side)) out.push(mv(s, s - 2));
      }
    }
  } else {
    for (let i = t === B ? 4 : 0, e = t === R ? 4 : 8; i < e; i++) {
      for (let c = s + K_DIRS[i]; !(c & 0x88); c += K_DIRS[i]) {
        const y = b[c] * side;
        if (y > 0) break;
        out.push(mv(s, c));
        if (y < 0) break;
      }
    }
  }
}

export function genPseudo(p, side) {
  const out = [];
  for (let s = 0; s < 120; s++) { if (s & 0x88) { s += 7; continue; } if (p.b[s] * side > 0) genFrom(p, s, out); }
  return out;
}

export function isLegal(p, m, side) {
  const u = make(p, mvFrom(m), mvTo(m), mvPromo(m));
  const ok = !inCheck(p, side);
  unmake(p, u);
  return ok;
}
export const legalMoves = (p, side = p.turn) => genPseudo(p, side).filter((m) => isLegal(p, m, side));
export function hasLegal(p, side) {
  // King first, it is the most common way out of a check.
  const out = [];
  genFrom(p, kingOf(p, side), out);
  for (const m of out) if (isLegal(p, m, side)) return true;
  for (let s = 0; s < 120; s++) {
    if (s & 0x88) { s += 7; continue; }
    const t = p.b[s] * side;
    if (t <= 0 || t === K) continue;
    out.length = 0;
    genFrom(p, s, out);
    for (const m of out) if (isLegal(p, m, side)) return true;
  }
  return false;
}

/** Parse a UCI move and check that it is legal in `p`. Returns the packed move or -1. */
export function readMove(p, uci) {
  if (typeof uci !== 'string' || uci.length < 4) return -1;
  const from = sqIndex(uci), to = sqIndex(uci.slice(2)), promo = uci[4] ? CODE[uci[4].toLowerCase()] || 0 : 0;
  if ((from & 0x88) || (to & 0x88) || p.b[from] * p.turn <= 0) return -1;
  const out = [];
  genFrom(p, from, out);
  const m = mv(from, to, promo);
  return out.includes(m) && isLegal(p, m, p.turn) ? m : -1;
}

const NAMES = ['', '', 'N', 'B', 'R', 'Q', 'K'];
/** SAN of a legal packed move. Leaves `p` with the move played. */
export function sanAndMake(p, m) {
  const from = mvFrom(m), to = mvTo(m), promo = mvPromo(m), side = p.turn, t = Math.abs(p.b[from]);
  let s;
  const isCap = p.b[to] !== 0 || (t === P && to === p.ep && (to & 7) !== (from & 7));
  if (t === K && Math.abs(to - from) === 2) s = to > from ? 'O-O' : 'O-O-O';
  else if (t === P) s = (isCap ? sqName(from)[0] + 'x' : '') + sqName(to) + (promo ? '=' + NAMES[promo] : '');
  else {
    let dis = '';
    if (t !== K) {
      const same = attackersOf(p.b, to, side).filter((q) => q !== from && Math.abs(p.b[q]) === t && isLegal(p, mv(q, to), side));
      if (same.length) {
        const n = sqName(from);
        if (!same.some((q) => (q & 7) === (from & 7))) dis = n[0];
        else if (!same.some((q) => (q >> 4) === (from >> 4))) dis = n[1];
        else dis = n;
      }
    }
    s = NAMES[t] + dis + (isCap ? 'x' : '') + sqName(to);
  }
  make(p, from, to, promo);
  if (inCheck(p, -side)) s += hasLegal(p, -side) ? '+' : '#';
  return s;
}

// ---- static exchange evaluation, legal captures only (pins and checks count) ----

const lastRank = (sq, side) => (sq >> 4) === (side > 0 ? 7 : 0);

/** Cheapest legal capture of `to` by `side`, or -1. */
export function cheapestCapturer(p, to, side) {
  const b = p.b, list = attackersOf(b, to, side);
  const old = b[to];
  for (let i = 0; i < list.length; i++) {
    const f = list[i], x = b[f];
    b[f] = 0; b[to] = x;
    const ok = !attacked(b, x === K * side ? to : kingOf(p, side), -side);
    b[f] = x; b[to] = old;
    if (ok) return f;
  }
  return -1;
}

/** Net gain of taking `to` with the piece on `from`, both sides then taking on best terms. May be negative. */
export function captureValue(p, from, to, side) {
  const b = p.b, x = b[from], old = b[to];
  const pr = x === P * side && lastRank(to, side);
  let v = VAL[Math.abs(old)] + (pr ? VAL[Q] - VAL[P] : 0);
  b[from] = 0; b[to] = pr ? Q * side : x;
  if (x === K * side) { if (side > 0) p.wk = to; else p.bk = to; }
  v -= exchange(p, to, -side);
  if (x === K * side) { if (side > 0) p.wk = from; else p.bk = from; }
  b[from] = x; b[to] = old;
  return v;
}

/** Best gain for `side` from captures on `to`, 0 when taking does not pay. */
export function exchange(p, to, side) {
  const f = cheapestCapturer(p, to, side);
  if (f < 0) return 0;
  let v = captureValue(p, f, to, side);
  if (v <= 0) {
    // Rarely the cheapest taker is the wrong one, because it opens a line for the other side. Try the rest.
    for (const g of attackersOf(p.b, to, side)) {
      if (g !== f && legalCapture(p, g, to, side)) v = Math.max(v, captureValue(p, g, to, side));
    }
  }
  return v > 0 ? v : 0;
}

export function legalCapture(p, from, to, side) {
  const b = p.b, x = b[from], old = b[to];
  b[from] = 0; b[to] = x;
  const ok = !attacked(b, x === K * side ? to : kingOf(p, side), -side);
  b[from] = x; b[to] = old;
  return ok;
}
