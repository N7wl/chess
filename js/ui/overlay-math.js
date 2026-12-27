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
export function arrowShape(x1, y1, x2, y2, size, out = new Float64Array(14)) {
  const len = Math.hypot(x2 - x1, y2 - y1);
  if (!(len > 0)) return null;
  const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
  const w = size * 0.055, hw = size * 0.17, hl = Math.min(size * 0.36, len * 0.6), t = Math.min(size * 0.3, len - hl);
  const p = (k, d, s) => { out[k * 2] = x1 + ux * d - uy * s; out[k * 2 + 1] = y1 + uy * d + ux * s; };
  p(0, t, w); p(1, len - hl, w); p(2, len - hl, hw); p(3, len, 0); p(4, len - hl, -hw); p(5, len - hl, -w); p(6, t, -w);
  return out;
}

// Everything the screen draws for one move: { from, to, arrow, size } in box pixels. Null without a move.
export function moveShapes(H, uci, orientation) {
  const m = parseUci(uci);
  if (!m || !H) return null;
  const a = squareToScreen(m.from, orientation), b = squareToScreen(m.to, orientation);
  const from = squareQuad(H, a.sx, a.sy), to = squareQuad(H, b.sx, b.sy);
  const p = squareCentre(H, a.sx, a.sy), q = squareCentre(H, b.sx, b.sy);
  const size = (quadSize(from) + quadSize(to)) / 2;
  return { from, to, arrow: arrowShape(p[0], p[1], q[0], q[1], size), size };
}

// The square under a screen point, like 'e4', or null when the point is off the board.
export function squareAt(H, x, y, orientation) {
  const p = H && unproject(H, x, y);
  if (!p || !(p[0] >= 0 && p[0] < 1 && p[1] >= 0 && p[1] < 1)) return null;
  return screenToSquare(Math.floor(p[0] * 8), Math.floor(p[1] * 8), orientation);
}
