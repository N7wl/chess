// Pure helpers for the board picture. No DOM, runs in Node too.
// Board units: one square is 1 x 1, (0,0) is the top left corner of the board as drawn.

/** 'e4' -> [sx, sy] screen square, both 0..7. `orientation` is the colour at the bottom. */
export function squareToXY(square, orientation) {
  const f = square.charCodeAt(0) - 97;
  const r = square.charCodeAt(1) - 49;
  return orientation === 'black' ? [7 - f, r] : [f, 7 - r];
}

/** Screen square -> 'e4', or null outside the board. */
export function xyToSquare(sx, sy, orientation) {
  if (!(sx >= 0 && sx < 8 && sy >= 0 && sy < 8)) return null;
  const x = Math.floor(sx);
  const y = Math.floor(sy);
  const f = orientation === 'black' ? 7 - x : x;
  const r = orientation === 'black' ? y : 7 - y;
  return String.fromCharCode(97 + f, 49 + r);
}

/** FEN -> 64 entries like 'wP' or null, index = rank8..rank1, a..h (a8 = 0, h1 = 63). */
export function fenToPieces(fen) {
  const out = new Array(64).fill(null);
  if (!fen) return out;
  let i = 0;
  for (const ch of fen) {
    if (ch === ' ' || i > 63) break;
    if (ch === '/') continue;
    if (ch >= '1' && ch <= '8') { i += ch.charCodeAt(0) - 48; continue; }
    const up = ch.toUpperCase();
    out[i++] = (ch === up ? 'w' : 'b') + up;
  }
  return out;
}

export const squareIndex = (sq) => (56 - sq.charCodeAt(1)) * 8 + sq.charCodeAt(0) - 97;

/** Changes one square of a FEN (piece 'wP' or null). Only the placement field changes. */
export function fenWithPiece(fen, square, piece) {
  const p = fenToPieces(fen);
  p[squareIndex(square)] = piece;
  let s = '';
  for (let r = 0; r < 8; r++) {
    let gap = 0;
    for (let f = 0; f < 8; f++) {
      const c = p[r * 8 + f];
      if (!c) { gap++; continue; }
      if (gap) { s += gap; gap = 0; }
      s += c[0] === 'w' ? c[1] : c[1].toLowerCase();
    }
    if (gap) s += gap;
    if (r < 7) s += '/';
  }
  const rest = fen.split(' ').slice(1);
  return [s, ...rest].join(' ');
}

/** Same position ignoring the move counters. */
export function sameFen(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.split(' ', 3).join(' ') === b.split(' ', 3).join(' ');
}

/**
 * Outline of an arrow from one square centre to another, as 7 points [x, y, ...].
 * w = shaft width, head = head length and width, cut = how far it stops before the target centre.
 */
export function arrowPoints(from, to, orientation, { w = 0.24, head = 0.62, start = 0.18, cut = 0 } = {}) {
  const [ax, ay] = squareToXY(from, orientation);
  const [bx, by] = squareToXY(to, orientation);
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const x0 = ax + 0.5 + ux * start;
  const y0 = ay + 0.5 + uy * start;
  const tip = len - cut;
  const tx = ax + 0.5 + ux * tip;
  const ty = ay + 0.5 + uy * tip;
  const nx = tx - ux * head * 0.86;
  const ny = ty - uy * head * 0.86;
  const h = w / 2;
  const g = head / 2;
  return [
    x0 - uy * h, y0 + ux * h,
    nx - uy * h, ny + ux * h,
    nx - uy * g, ny + ux * g,
    tx, ty,
    nx + uy * g, ny - ux * g,
    nx + uy * h, ny - ux * h,
    x0 + uy * h, y0 - ux * h,
  ];
}

/**
 * Where to put the number of each arrow so that no two numbers cover each other.
 * moves = [[from, to], ...] in order of importance. Returns [[x, y], ...].
 */
export function badgeSpots(moves, orientation, minGap = 0.55) {
  const spots = [];
  for (const [from, to] of moves) {
    const [ax, ay] = squareToXY(from, orientation);
    const [bx, by] = squareToXY(to, orientation);
    let best = null;
    let bestGap = -1;
    // The number of a one-square move sits on its tail, or it would hide the whole arrow.
    const short = Math.max(Math.abs(bx - ax), Math.abs(by - ay)) === 1;
    for (const t of short ? [-0.12, 0.2, 0.4, 0.6, 0.8] : [0.45, 0.35, 0.55, 0.25, 0.65, 0.12]) {
      const p = [ax + 0.5 + (bx - ax) * t, ay + 0.5 + (by - ay) * t];
      let gap = 99;
      for (const s of spots) gap = Math.min(gap, Math.hypot(s[0] - p[0], s[1] - p[1]));
      if (gap > bestGap) { best = p; bestGap = gap; }
      if (gap >= minGap) { best = p; break; }
    }
    spots.push(best);
  }
  return spots;
}

/** Score text from the user's point of view. {cp: 80} -> '+0.8', {mate: 3} -> 'M3'. */
export function formatScore(m) {
  if (!m) return '';
  if (typeof m.mate === 'number') return m.mate < 0 ? `−M${-m.mate}` : `M${m.mate}`;
  if (typeof m.cp !== 'number') return '';
  const v = Math.round(m.cp / 10) / 10;
  if (Math.abs(v) < 0.05) return '0.0';
  const s = Math.abs(v) >= 10 ? Math.abs(v).toFixed(0) : Math.abs(v).toFixed(1);
  return (v > 0 ? '+' : '−') + s;
}

/** True when four corners make a proper convex shape in the order TL, TR, BR, BL. */
export function convexQuad(c) {
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = c[i];
    const [bx, by] = c[(i + 1) % 4];
    const [cx, cy] = c[(i + 2) % 4];
    if ((bx - ax) * (cy - by) - (by - ay) * (cx - bx) <= 0) return false;
  }
  return true;
}
