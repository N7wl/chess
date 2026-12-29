// The maths that puts a move on the real board in the camera picture. Pure, runs in Node.
// The board is seen at an angle, so a square is not a square on the screen. Its four corners come from a
// homography, the 3 by 3 matrix that carries the flat board (u and v from 0 to 1) to the four corners
// the board search found.
// Points are [x, y]. Quads are flat arrays [x0, y0, x1, y1, x2, y2, x3, y3] in the order top left, top right,
// bottom right, bottom left.
import { parseUci, squareToScreen, screenToSquare } from './format.js';

// How a picture of vw by vh is laid into a box of bw by bh with object-fit cover.
// A camera pixel (x, y) lands on (x * s + ox, y * s + oy) in the box.
export function coverMap(vw, vh, bw, bh) {
  const s = Math.max(bw / vw, bh / vh);
  return { s, ox: (bw - vw * s) / 2, oy: (bh - vh * s) / 2 };
}

// corners is [[x, y] * 4] in camera pixels, top left, top right, bottom right, bottom left.
// Returns the same corners in box pixels as a quad. out may be a Float64Array(8) to reuse.
export function cornersToBox(corners, map, out = new Float64Array(8)) {
  for (let i = 0; i < 4; i++) {
    out[i * 2] = corners[i][0] * map.s + map.ox;
    out[i * 2 + 1] = corners[i][1] * map.s + map.oy;
  }
  return out;
}

// The homography from the unit board to a quad, as [a, b, c, d, e, f, g, h] with
//   x = (a u + b v + c) / (g u + h v + 1),  y = (d u + e v + f) / (g u + h v + 1)
// (0, 0) is the top left corner of the board, (1, 1) the bottom right. Null when the quad has no area.
export function homography(q, out = new Float64Array(8)) {
  const x0 = q[0], y0 = q[1], x1 = q[2], y1 = q[3], x2 = q[4], y2 = q[5], x3 = q[6], y3 = q[7];
  const dx1 = x1 - x2, dx2 = x3 - x2, sx = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, sy = y0 - y1 + y2 - y3;
  const den = dx1 * dy2 - dx2 * dy1;
  if (!Number.isFinite(den) || Math.abs(den) < 1e-9) return null;
  const g = (sx * dy2 - dx2 * sy) / den, h = (dx1 * sy - sx * dy1) / den;
  out[0] = x1 - x0 + g * x1; out[1] = x3 - x0 + h * x3; out[2] = x0;
  out[3] = y1 - y0 + g * y1; out[4] = y3 - y0 + h * y3; out[5] = y0;
  out[6] = g; out[7] = h;
  return out;
}

// Board point (u, v) to the screen. Writes x and y into out at i.
export function project(H, u, v, out = [0, 0], i = 0) {
  const w = H[6] * u + H[7] * v + 1;
  out[i] = (H[0] * u + H[1] * v + H[2]) / w;
  out[i + 1] = (H[3] * u + H[4] * v + H[5]) / w;
  return out;
}

// Screen point back to the board, the inverse of project. Null when the point has no place on the board plane.
export function unproject(H, x, y) {
  const [a, b, c, d, e, f, g, h] = H;
  // the inverse of the 3 by 3 matrix, up to scale
  const A = e - f * h, B = c * h - b, C = b * f - c * e;
  const D = f * g - d, E = a - c * g, F = c * d - a * f;
  const G = d * h - e * g, I = a * e - b * d, J = b * g - a * h;
  const w = G * x + J * y + I;
  if (Math.abs(w) < 1e-12) return null;
  return [(A * x + B * y + C) / w, (D * x + E * y + F) / w];
}

// The four corners of one square. sx and sy are 0 to 7 from the top left of the board as it is seen.
export function squareQuad(H, sx, sy, out = new Float64Array(8)) {
  project(H, sx / 8, sy / 8, out, 0);
  project(H, (sx + 1) / 8, sy / 8, out, 2);
  project(H, (sx + 1) / 8, (sy + 1) / 8, out, 4);
  project(H, sx / 8, (sy + 1) / 8, out, 6);
  return out;
}
export function squareCentre(H, sx, sy, out = [0, 0]) { return project(H, (sx + 0.5) / 8, (sy + 0.5) / 8, out, 0); }

// The size of a quad as one number, the mean length of its four sides.
export function quadSize(q) {
  let n = 0;
  for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; n += Math.hypot(q[j * 2] - q[i * 2], q[j * 2 + 1] - q[i * 2 + 1]); }
  return n / 4;
}

// A thin arrow from (x1, y1) to (x2, y2) as 7 points in a flat array. size is the square size on the screen.
// The tail starts a little off the first point so the piece under it stays visible. Null for no length.
// look is the half width of the shaft and of the head, the length of the head and the gap at the tail, in squares.
export const MAIN_ARROW = { w: 0.055, hw: 0.17, hl: 0.36, tail: 0.3 };
export const OTHER_ARROW = { w: 0.03, hw: 0.115, hl: 0.27, tail: 0.3 };      // the move of another engine, about half as thick
export const STRONG_ARROW = { w: 0.04, hw: 0.14, hl: 0.31, tail: 0.3 };      // the same when it is clearly stronger
export const NEXT_ARROW = { w: 0.075, hw: 0.2, hl: 0.36, tail: 0.3 };         // a premove. Only its outline is drawn, so it needs room inside
export function arrowShape(x1, y1, x2, y2, size, out = new Float64Array(14), look = MAIN_ARROW) {
  const len = Math.hypot(x2 - x1, y2 - y1);
  if (!(len > 0)) return null;
  const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
  const w = size * look.w, hw = size * look.hw, hl = Math.min(size * look.hl, len * 0.6), t = Math.min(size * look.tail, len - hl);
  const p = (k, d, s) => { out[k * 2] = x1 + ux * d - uy * s; out[k * 2 + 1] = y1 + uy * d + ux * s; };
  p(0, t, w); p(1, len - hl, w); p(2, len - hl, hw); p(3, len, 0); p(4, len - hl, -hw); p(5, len - hl, -w); p(6, t, -w);
  return out;
}

// Everything the screen draws for one move: { from, to, arrow, size } in box pixels. Null without a move.
export function moveShapes(H, uci, orientation, look = MAIN_ARROW) {
  const m = parseUci(uci);
  if (!m || !H) return null;
  const a = squareToScreen(m.from, orientation), b = squareToScreen(m.to, orientation);
  const from = squareQuad(H, a.sx, a.sy), to = squareQuad(H, b.sx, b.sy);
  const p = squareCentre(H, a.sx, a.sy), q = squareCentre(H, b.sx, b.sy);
  const size = (quadSize(from) + quadSize(to)) / 2;
  return { from, to, arrow: arrowShape(p[0], p[1], q[0], q[1], size, undefined, look), size };
}

// Where the arrows of the other engines run, so that no arrow hides another one. In squares from the top left of the
// board as it is seen, so this is worked out once per answer and not per camera frame.
// main is the marked move, ucis the other ones. Returns [{ uci, x1, y1, x2, y2, sx, sy, alone }], sx and sy are the target.
//   An arrow that would lie on the line of one before it moves sideways, by SIDE of a square.
//   An arrow to a square that one before it points at from elsewhere stops a little short, by SHORT of a square.
//   alone false: that target square is marked already.
export const SIDE = 0.25, SHORT = 0.36;
export function arrowLanes(main, ucis, orientation) {
  const line = (uci) => {
    const m = parseUci(uci);
    if (!m) return null;
    const a = squareToScreen(m.from, orientation), b = squareToScreen(m.to, orientation);
    return { uci, x1: a.sx + 0.5, y1: a.sy + 0.5, x2: b.sx + 0.5, y2: b.sy + 0.5, sx: b.sx, sy: b.sy, alone: true };
  };
  const placed = [line(main)].filter(Boolean), out = [];
  for (const uci of ucis) {
    const l = line(uci);
    if (!l) continue;
    const len = Math.hypot(l.x2 - l.x1, l.y2 - l.y1), ux = (l.x2 - l.x1) / len, uy = (l.y2 - l.y1) / len;
    const along = (x, y) => (x - l.x1) * ux + (y - l.y1) * uy, aside = (x, y) => (y - l.y1) * ux - (x - l.x1) * uy;
    const taken = [];
    for (const p of placed) {
      const d1 = aside(p.x1, p.y1), d2 = aside(p.x2, p.y2), a = along(p.x1, p.y1), b = along(p.x2, p.y2);
      if (Math.abs(d1) < 0.6 && Math.abs(d2) < 0.6 && Math.min(len, Math.max(a, b)) - Math.max(0, Math.min(a, b)) > 0.1) taken.push((d1 + d2) / 2);
      else if (p.sx === l.sx && p.sy === l.sy) l.short = true;
      if (p.sx === l.sx && p.sy === l.sy) l.alone = false;
    }
    const s = [0, SIDE, -SIDE, 2 * SIDE, -2 * SIDE].find((v) => taken.every((d) => Math.abs(v - d) > SIDE * 0.9)) ?? 0;
    l.x1 -= uy * s; l.y1 += ux * s; l.x2 -= uy * s; l.y2 += ux * s;
    if (l.short) { l.x2 -= ux * SHORT; l.y2 -= uy * SHORT; }
    placed.push(l);
    out.push(l);
  }
  return out;
}

// The square under a screen point, like 'e4', or null when the point is off the board.
export function squareAt(H, x, y, orientation) {
  const p = H && unproject(H, x, y);
  if (!p || !(p[0] >= 0 && p[0] < 1 && p[1] >= 0 && p[1] < 1)) return null;
  return screenToSquare(Math.floor(p[0] * 8), Math.floor(p[1] * 8), orientation);
}
