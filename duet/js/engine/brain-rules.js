// Small, fast chess rules for the brain: legal moves, FEN of every child position, SAN.
// chess.js needs 3 ms or more on a desktop to list the moves of one middlegame position with their
// child FENs, which would block the page on a phone. This does the same in about 0.05 ms and is
// checked against chess.js move by move in tests/brain/rules.test.mjs.

const NAMES = ' pnbrqk';
const CODE = { p: 1, n: 2, b: 3, r: 4, q: 5, k: 6 };
const KNIGHT = [-33, -31, -18, -14, 14, 18, 31, 33];
const DIAG = [-17, -15, 15, 17];
const ORTHO = [-16, -1, 1, 16];
const ROYAL = [...DIAG, ...ORTHO];
const FILES = 'abcdefgh';

/** 0x88 square, a8 = 0, h1 = 0x77. */
const sqName = (s) => FILES[s & 15] + (8 - (s >> 4));
const sqOf = (n) => (n.charCodeAt(0) - 97) + ((8 - (n.charCodeAt(1) - 48)) << 4);

/**
 * Position. White pieces are 1..6, black pieces 9..14 (p n b r q k), 0 is empty. turn 0 is white.
 * castling bits: 1 K, 2 Q, 4 k, 8 q.
 */
export function parseFen(fen) {
  const f = fen.trim().split(/\s+/);
  const b = new Uint8Array(128);
  const kings = [-1, -1];
  let s = 0;
  for (const c of f[0]) {
    if (c === '/') s = (s & 0x70) + 16;
    else if (c <= '9') s += +c;
    else {
      const l = c.toLowerCase();
      const col = l === c ? 1 : 0;
      b[s] = CODE[l] + col * 8;
      if (l === 'k') kings[col] = s;
      s++;
    }
  }
  const cr = f[2] ?? '-';
  let castling = 0;
  if (cr.includes('K')) castling |= 1;
  if (cr.includes('Q')) castling |= 2;
  if (cr.includes('k')) castling |= 4;
  if (cr.includes('q')) castling |= 8;
  return { b, kings, turn: f[1] === 'b' ? 1 : 0, castling, ep: f[3] && f[3] !== '-' ? sqOf(f[3]) : -1, half: +(f[4] ?? 0) || 0, full: +(f[5] ?? 1) || 1 };
}

export function toFen(p) {
  let out = '';
  for (let r = 0; r < 8; r++) {
    let e = 0;
    for (let c = 0; c < 8; c++) {
      const x = p.b[(r << 4) | c];
      if (!x) { e++; continue; }
      if (e) { out += e; e = 0; }
      out += x > 8 ? NAMES[x - 8] : NAMES[x].toUpperCase();
    }
    if (e) out += e;
    if (r < 7) out += '/';
  }
  const c = p.castling;
  const cr = (c & 1 ? 'K' : '') + (c & 2 ? 'Q' : '') + (c & 4 ? 'k' : '') + (c & 8 ? 'q' : '') || '-';
  return `${out} ${p.turn ? 'b' : 'w'} ${cr} ${p.ep >= 0 ? sqName(p.ep) : '-'} ${p.half} ${p.full}`;
}

/** Cache key: the first four FEN fields. */
export function keyOf(fen) {
  let n = 0;
  for (let i = 0; i < fen.length; i++) if (fen.charCodeAt(i) === 32 && ++n === 4) return fen.slice(0, i);
  return fen;
}

/** Is square s attacked by side `by`? */
export function attacked(b, s, by) {
  const o = by * 8;
  const pd = by ? -16 : 16; // a white pawn attacks towards smaller indexes, so it sits below the target
  let t = s + pd - 1;
  if (!(t & 0x88) && b[t] === o + 1) return true;
  t = s + pd + 1;
  if (!(t & 0x88) && b[t] === o + 1) return true;
  for (const d of KNIGHT) { t = s + d; if (!(t & 0x88) && b[t] === o + 2) return true; }
  for (const d of ROYAL) { t = s + d; if (!(t & 0x88) && b[t] === o + 6) return true; }
  for (const d of DIAG) {
    for (t = s + d; !(t & 0x88); t += d) { const x = b[t]; if (x) { if (x === o + 3 || x === o + 5) return true; break; } }
  }
  for (const d of ORTHO) {
    for (t = s + d; !(t & 0x88); t += d) { const x = b[t]; if (x) { if (x === o + 4 || x === o + 5) return true; break; } }
  }
  return false;
}

export const inCheck = (p) => p.kings[p.turn] >= 0 && attacked(p.b, p.kings[p.turn], p.turn ^ 1);

const ROOK_BIT = new Uint8Array(128);
ROOK_BIT[0x77] = 1; ROOK_BIT[0x70] = 2; ROOK_BIT[0x07] = 4; ROOK_BIT[0x00] = 8;

/** Plays m on a copy. The en passant square is set only when it can really be used, like chess.js. */
export function play(p, m) {
  const q = playRaw(p, m);
  if (q.ep >= 0 && !epUsable(q)) q.ep = -1;
  return q;
}

function playRaw(p, m) {
  const b = p.b.slice();
  const kings = [p.kings[0], p.kings[1]];
  const us = p.turn;
  const pc = b[m.from];
  const kind = pc & 7;
  const cap = b[m.to];
  let ep = -1;
  let half = p.half + 1;
  b[m.from] = 0;
  b[m.to] = m.promo ? m.promo + us * 8 : pc;
  if (kind === 1) {
    half = 0;
    if (m.to === p.ep) b[m.to + (us ? -16 : 16)] = 0;
    if (Math.abs(m.to - m.from) === 32) ep = (m.to + m.from) >> 1;
  } else if (kind === 6) {
    kings[us] = m.to;
    if (m.to - m.from === 2) { b[m.to + 1] = 0; b[m.to - 1] = 4 + us * 8; }
    else if (m.from - m.to === 2) { b[m.to - 2] = 0; b[m.to + 1] = 4 + us * 8; }
  }
  if (cap) half = 0;
  let c = p.castling;
  if (kind === 6) c &= us ? 3 : 12;
  c &= ~(ROOK_BIT[m.from] | ROOK_BIT[m.to]);
  return { b, kings, turn: us ^ 1, castling: c, ep, half, full: p.full + us };
}

function epUsable(q) {
  const d = q.turn ? -16 : 16;
  for (const s of [q.ep + d - 1, q.ep + d + 1]) {
    if (!(s & 0x88) && q.b[s] === 1 + q.turn * 8 && legal(q, { from: s, to: q.ep, promo: 0 })) return true;
  }
  return false;
}

function legal(p, m) {
  // Make and unmake on the same board, only the squares that matter for king safety.
  const { b } = p;
  const pc = b[m.from];
  const cap = b[m.to];
  const us = p.turn;
  let eps = -1;
  b[m.from] = 0;
  b[m.to] = pc;
  if ((pc & 7) === 1 && m.to === p.ep) { eps = m.to + (us ? -16 : 16); b[eps] = 0; }
  const k = (pc & 7) === 6 ? m.to : p.kings[us];
  const ok = k < 0 || !attacked(b, k, us ^ 1);
  b[m.from] = pc;
  b[m.to] = cap;
  if (eps >= 0) b[eps] = 1 + (us ^ 1) * 8;
  return ok;
}

/** All legal moves as { from, to, promo } (promo is a piece code or 0). */
export function legalMoves(p) {
  const { b, turn: us } = p;
  const out = [];
  const add = (from, to, promo = 0) => { const m = { from, to, promo }; if (legal(p, m)) out.push(m); };
  const pawn = (from, to) => { if (to < 8 || to >= 0x70) { const m = { from, to, promo: 5 }; if (legal(p, m)) for (const x of [5, 4, 3, 2]) out.push({ from, to, promo: x }); } else add(from, to); };
  for (let s = 0; s < 128; s++) {
    if (s & 0x88) { s += 7; continue; }
    const x = b[s];
    if (!x || (x >> 3) !== us) continue;
    const kind = x & 7;
    if (kind === 1) {
      const d = us ? 16 : -16;
      const one = s + d;
      if (!(one & 0x88) && !b[one]) {
        pawn(s, one);
        if ((s >> 4) === (us ? 1 : 6) && !b[one + d]) add(s, one + d);
      }
      for (const t of [one - 1, one + 1]) {
        if (t & 0x88) continue;
        if ((b[t] && (b[t] >> 3) !== us) || (t === p.ep && !b[t])) pawn(s, t);
      }
    } else if (kind === 2 || kind === 6) {
      for (const d of kind === 2 ? KNIGHT : ROYAL) {
        const t = s + d;
        if (!(t & 0x88) && (!b[t] || (b[t] >> 3) !== us)) add(s, t);
      }
      if (kind === 6 && s === (us ? 0x04 : 0x74)) {
        const ks = us ? 4 : 1;
        const rk = 4 + us * 8;
        const foe = us ^ 1;
        if ((p.castling & (ks * 3)) && !attacked(b, s, foe)) {
          if ((p.castling & ks) && b[s + 3] === rk && !b[s + 1] && !b[s + 2] && !attacked(b, s + 1, foe)) add(s, s + 2);
          if ((p.castling & (ks * 2)) && b[s - 4] === rk && !b[s - 1] && !b[s - 2] && !b[s - 3] && !attacked(b, s - 1, foe)) add(s, s - 2);
        }
      }
    } else {
      for (const d of kind === 3 ? DIAG : kind === 4 ? ORTHO : ROYAL) {
        for (let t = s + d; !(t & 0x88); t += d) {
          if (!b[t]) { add(s, t); continue; }
          if ((b[t] >> 3) !== us) add(s, t);
          break;
        }
      }
    }
  }
  return out;
}

export const uciOf = (m) => sqName(m.from) + sqName(m.to) + (m.promo ? NAMES[m.promo] : '');

/** The legal move for a UCI string, or null. */
export function findMove(p, uci, moves = legalMoves(p)) {
  for (const m of moves) if (uciOf(m) === uci) return m;
  return null;
}

/** SAN with check and mate marks. */
export function sanOf(p, m, moves = legalMoves(p)) {
  const pc = p.b[m.from];
  const kind = pc & 7;
  let s;
  if (kind === 6 && Math.abs(m.to - m.from) === 2) s = m.to > m.from ? 'O-O' : 'O-O-O';
  else {
    const cap = p.b[m.to] || (kind === 1 && m.to === p.ep);
    if (kind === 1) s = cap ? FILES[m.from & 15] : '';
    else {
      s = NAMES[kind].toUpperCase();
      let file = false;
      let rank = false;
      let other = false;
      for (const o of moves) {
        if (o.to !== m.to || o.from === m.from || p.b[o.from] !== pc) continue;
        other = true;
        if ((o.from & 15) === (m.from & 15)) file = true;
        if ((o.from >> 4) === (m.from >> 4)) rank = true;
      }
      if (other) s += file && rank ? sqName(m.from) : file ? 8 - (m.from >> 4) : FILES[m.from & 15];
    }
    if (cap) s += 'x';
    s += sqName(m.to);
    if (m.promo) s += '=' + NAMES[m.promo].toUpperCase();
  }
  const q = play(p, m);
  if (inCheck(q)) s += legalMoves(q).length ? '+' : '#';
  return s;
}

/**
 * True for a position that no game can reach and no engine should be asked about: a king is missing, or the
 * side that is not to move stands in check (the side to move could take the king). The tracker can hand over
 * such a position when it has the turn or a piece wrong.
 */
export function impossible(p) {
  if (p.kings[0] < 0 || p.kings[1] < 0) return true;
  return attacked(p.b, p.kings[p.turn ^ 1], p.turn);
}

/**
 * The quiet move that leads from position p to the position with this cache key, or null.
 * Only looks at the board, so the caller must confirm the move with play(). Used to find repetitions fast:
 * only a quiet piece move can bring an earlier position back, and then exactly two squares differ.
 */
export function quietMoveTo(p, key) {
  const { b } = p;
  let s = 0;
  let from = -1;
  let to = -1;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    if (c === 32) break;
    if (c === 47) { s = (s & 0x70) + 16; continue; }
    if (c <= 57) {
      for (let n = c - 48; n > 0; n--, s++) {
        if (b[s]) { if (from >= 0) return null; from = s; }
      }
      continue;
    }
    const code = c >= 97 ? CODE[String.fromCharCode(c)] + 8 : CODE[String.fromCharCode(c + 32)];
    if (b[s] !== code) {
      if (b[s] || to >= 0) return null;
      to = s;
    }
    s++;
  }
  if (from < 0 || to < 0) return null;
  const pc = b[from];
  if ((pc >> 3) !== p.turn || (pc & 7) === 1) return null;
  return sqName(from) + sqName(to);
}

/** 'mate' | 'draw' | 'illegal' | null, from the position alone. */
export function terminal(p, moves = legalMoves(p)) {
  if (impossible(p)) return 'illegal';
  if (!moves.length) return inCheck(p) ? 'mate' : 'draw';
  let minor = 0;
  for (let s = 0; s < 128; s++) {
    const k = p.b[s] & 7;
    if (!k || k === 6) continue;
    if (k !== 2 && k !== 3) return null;
    if (++minor > 1) return null;
  }
  return 'draw';
}
