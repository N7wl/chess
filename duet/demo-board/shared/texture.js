// A textured board in the manner of the boards some bots bring along: pale or dark inner borders, grain, and cracks that run
// across squares. Drawn from random numbers, nothing is copied from any site. Used by the Node renderer and the canvas.
import { rng } from './rng.js';

let CRACKS = null;
/** Crack lines as [x0, y0, x1, y1, width] in squares. The same for every board. */
function cracks() {
  if (CRACKS) return CRACKS;
  const r = rng(4711), out = [];
  const walk = (x, y, dir, steps, w, depth) => {
    for (let i = 0; i < steps && x > -0.5 && x < 8.5 && y > -0.5 && y < 8.5; i++) {
      dir += (r() - 0.5) * 0.9;
      const len = 0.15 + r() * 0.3, x1 = x + Math.cos(dir) * len, y1 = y + Math.sin(dir) * len;
      out.push([x, y, x1, y1, w]);
      if (depth < 2 && r() < 0.16) walk(x1, y1, dir + (r() < 0.5 ? 1 : -1) * (0.5 + r() * 0.6), 4 + Math.floor(r() * 9), w * 0.75, depth + 1);
      x = x1; y = y1; w *= 0.985;
    }
  };
  for (let i = 0; i < 9; i++) walk(3.9 + r() * 0.5, 3.9 + r() * 0.5, (i / 9) * 6.283 + r() * 0.4, 14 + Math.floor(r() * 14), 0.016, 0);
  for (let i = 0; i < 6; i++) walk(r() * 8, r() * 8, r() * 6.283, 6 + Math.floor(r() * 10), 0.011, 1);
  return (CRACKS = out);
}

/**
 * One square of the textured board, RGB bytes, q x q pixels. sx, sy count from the top left of the screen.
 * @param {number[]} colour  the average colour, tinted or not
 */
export function stoneTile(sx, sy, q, colour, isDark) {
  const out = new Uint8ClampedArray(q * q * 3);
  const r = rng(1000 + sy * 8 + sx), G = 12; // soft blotches on a 12 x 12 grid, fine grain on top
  const grid = Float32Array.from({ length: (G + 1) * (G + 1) }, () => (r() - 0.5) * 2);
  const near = cracks().filter(([x0, y0, x1, y1]) => Math.max(x0, x1) > sx - 0.05 && Math.min(x0, x1) < sx + 1.05 && Math.max(y0, y1) > sy - 0.05 && Math.min(y0, y1) < sy + 1.05);
  for (let y = 0, d = 0; y < q; y++) for (let x = 0; x < q; x++, d += 3) {
    const u = (x + 0.5) / q, v = (y + 0.5) / q, e = Math.min(u, v, 1 - u, 1 - v); // distance to the edge
    const gx = u * G, gy = v * G, ix = Math.floor(gx), iy = Math.floor(gy), fx = gx - ix, fy = gy - iy, k = iy * (G + 1) + ix;
    let l = 3.5 * ((grid[k] * (1 - fx) + grid[k + 1] * fx) * (1 - fy) + (grid[k + G + 1] * (1 - fx) + grid[k + G + 2] * fx) * fy) + (r() - 0.5) * 9;
    if (isDark) { if (e < 0.05) l -= 26 * (1 - e / 0.05); } else if (e < 0.018) l -= 30; else if (e < 0.075) l += 14; else if (e < 0.09) l -= 5;
    for (const [x0, y0, x1, y1, w] of near) {
      const px = sx + u - x0, py = sy + v - y0, dx = x1 - x0, dy = y1 - y0;
      const h = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy)));
      const c = 1 - Math.hypot(px - h * dx, py - h * dy) / (w * 0.6 + 0.5 / q);
      if (c > 0) l -= 30 * c * w * 45;
    }
    out[d] = colour[0] + l; out[d + 1] = colour[1] + l; out[d + 2] = colour[2] + l * 0.95;
  }
  return out;
}
