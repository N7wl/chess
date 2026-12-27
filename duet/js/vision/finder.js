// Board finder. Pure, runs in Node and in the browser. No DOM.
//
// findBoard looks at a small camera frame (longest side about 480 px) and returns the four outer corners of
// the chess board on the laptop screen. It runs once at the start and again only when the tracker says `lost`.
// refineCorners is the cheap drift fix that can run now and then off the fast path.
//
// Main method ("xcorner"). The 49 inner crossings of a chess board are X-corners (saddle points of the
// brightness). They sit at the corners of the squares, so the pieces do not hide them. We find saddle points
// with a Hessian test, keep the ones whose ring of neighbours shows two full light/dark cycles, grow a
// projective lattice from a seed quad, pick which 8 x 8 window of that lattice is the board by how well the
// cells alternate, and finish with a sub-pixel fit of all crossings.
// Fallback method ("lines"). Long grid lines from a gradient Hough transform, see findBoardLines below.
//
// Image coordinates are continuous pixels, the centre of pixel (i, j) is (i + 0.5, j + 0.5).

import { fitHomography, applyH, invert3, computeHomography, isConvexQuad } from './homography.js';

const RING_N = 16;
const RING_C1 = new Float32Array(RING_N), RING_S1 = new Float32Array(RING_N);
const RING_C2 = new Float32Array(RING_N), RING_S2 = new Float32Array(RING_N);
for (let k = 0; k < RING_N; k++) {
  const a = (k / RING_N) * 2 * Math.PI;
  RING_C1[k] = Math.cos(a); RING_S1[k] = Math.sin(a); RING_C2[k] = Math.cos(2 * a); RING_S2[k] = Math.sin(2 * a);
}

/**
 * Grey image from RGBA. mode 'luma' is the default, 'min' (darkest channel) helps pale themes,
 * 'r' | 'g' | 'b' pick one channel.
 */
export function toGray(rgba, w, h, mode = 'luma', out) {
  const n = w * h;
  const g = out || new Float32Array(n);
  if (mode === 'luma') {
    for (let i = 0, p = 0; i < n; i++, p += 4) g[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
  } else if (mode === 'min') {
    for (let i = 0, p = 0; i < n; i++, p += 4) { const r = rgba[p], gg = rgba[p + 1], b = rgba[p + 2]; g[i] = r < gg ? (r < b ? r : b) : (gg < b ? gg : b); }
  } else {
    const c = mode === 'r' ? 0 : mode === 'g' ? 1 : 2;
    for (let i = 0, p = c; i < n; i++, p += 4) g[i] = rgba[p];
  }
  return g;
}

/** Separable [1 4 6 4 1] / 16 blur (sigma about 1). */
export function blur5(src, w, h, dst, tmp) {
  tmp = tmp || new Float32Array(w * h);
  dst = dst || new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 2; x < w - 2; x++) {
      const i = r + x;
      tmp[i] = (src[i - 2] + src[i + 2] + 4 * (src[i - 1] + src[i + 1]) + 6 * src[i]) * 0.0625;
    }
    tmp[r] = src[r]; tmp[r + 1] = src[r + 1]; tmp[r + w - 2] = src[r + w - 2]; tmp[r + w - 1] = src[r + w - 1];
  }
  const w2 = 2 * w;
  for (let y = 2; y < h - 2; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) {
      const i = r + x;
      dst[i] = (tmp[i - w2] + tmp[i + w2] + 4 * (tmp[i - w] + tmp[i + w]) + 6 * tmp[i]) * 0.0625;
    }
  }
  for (let x = 0; x < w; x++) {
    dst[x] = tmp[x]; dst[w + x] = tmp[w + x]; dst[(h - 2) * w + x] = tmp[(h - 2) * w + x]; dst[(h - 1) * w + x] = tmp[(h - 1) * w + x];
  }
  return dst;
}

/** Half-size image by 2 x 2 averaging. */
function halve(src, w, h) {
  const w2 = w >> 1, h2 = h >> 1;
  const out = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    for (let x = 0; x < w2; x++) {
      const i = (2 * y) * w + 2 * x;
      out[y * w2 + x] = (src[i] + src[i + 1] + src[i + w] + src[i + w + 1]) * 0.25;
    }
  }
  return { g: out, w: w2, h: h2 };
}

function bil(g, w, h, x, y) {
  if (x < 0) x = 0; else if (x > w - 1.001) x = w - 1.001;
  if (y < 0) y = 0; else if (y > h - 1.001) y = h - 1.001;
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
  const i = y0 * w + x0;
  return (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + w] * (1 - fx) + g[i + w + 1] * fx) * fy;
}

/**
 * Ring test around (x, y), in pixel-index coordinates. An X-corner looks the same after a half turn, so its
 * ring signal has only even harmonics. An edge or an L-corner has a strong first harmonic.
 * @returns {{a1: number, a2: number, phase: number}} harmonic amplitudes (grey levels) and the phase of the second one
 */
function ringTest(g, w, h, x, y, r) {
  let c1 = 0, s1 = 0, c2 = 0, s2 = 0;
  for (let k = 0; k < RING_N; k++) {
    const v = bil(g, w, h, x + r * RING_C1[k], y + r * RING_S1[k]);
    c1 += v * RING_C1[k]; s1 += v * RING_S1[k]; c2 += v * RING_C2[k]; s2 += v * RING_S2[k];
  }
  const k = 2 / RING_N;
  return { a1: Math.hypot(c1, s1) * k, a2: Math.hypot(c2, s2) * k, phase: Math.atan2(s2, c2) };
}

/** Sub-pixel position of the saddle near integer pixel (x, y) from a quadratic fit. Returns [dx, dy] or null. */
function saddleOffset(b, w, x, y) {
  const i = y * w + x;
  const gx = (b[i + 1] - b[i - 1]) * 0.5, gy = (b[i + w] - b[i - w]) * 0.5;
  const hxx = b[i + 1] - 2 * b[i] + b[i - 1], hyy = b[i + w] - 2 * b[i] + b[i - w];
  const hxy = (b[i + w + 1] - b[i + w - 1] - b[i - w + 1] + b[i - w - 1]) * 0.25;
  const det = hxx * hyy - hxy * hxy;
  if (det > -1e-9) return null;
  const dx = -(hyy * gx - hxy * gy) / det, dy = -(hxx * gy - hxy * gx) / det;
  if (Math.abs(dx) > 1.5 || Math.abs(dy) > 1.5) return null;
  return [dx, dy];
}

/**
 * X-corner candidates of a blurred grey image.
 * @returns {{x: number, y: number, s: number, a2: number, phase: number}[]} pixel-index coordinates, sub-pixel
 */
export function findSaddles(b, w, h, opts = {}) {
  const maxPoints = opts.maxPoints ?? 500;
  const ringR = opts.ringR ?? 2.5;
  const minAmp = opts.minAmp ?? 1.2;
  const S = new Float32Array(w * h);
  let top = 0;
  for (let y = 3; y < h - 3; y++) {
    for (let x = 3; x < w - 3; x++) {
      const i = y * w + x;
      const hxx = b[i + 1] - 2 * b[i] + b[i - 1], hyy = b[i + w] - 2 * b[i] + b[i - w];
      const hxy = (b[i + w + 1] - b[i + w - 1] - b[i - w + 1] + b[i - w - 1]) * 0.25;
      const s = hxy * hxy - hxx * hyy;
      if (s > 0) { S[i] = s; if (s > top) top = s; }
    }
  }
  // Local maxima in a 5 x 5 window above a low floor.
  const floor = Math.max(opts.floor ?? 0.15, top * 1e-4);
  const cand = [];
  for (let y = 4; y < h - 4; y++) {
    for (let x = 4; x < w - 4; x++) {
      const i = y * w + x;
      const s = S[i];
      if (s < floor) continue;
      if (s < S[i - 1] || s <= S[i + 1] || s < S[i - w] || s <= S[i + w] || s < S[i - w - 1] || s < S[i - w + 1] || s <= S[i + w - 1] || s <= S[i + w + 1]) continue;
      if (s < S[i - 2] || s <= S[i + 2] || s < S[i - 2 * w] || s <= S[i + 2 * w]
        || s < S[i - 2 * w - 1] || s < S[i - 2 * w + 1] || s <= S[i + 2 * w - 1] || s <= S[i + 2 * w + 1]
        || s < S[i - w - 2] || s <= S[i - w + 2] || s < S[i + w - 2] || s <= S[i + w + 2]
        || s < S[i - 2 * w - 2] || s < S[i - 2 * w + 2] || s <= S[i + 2 * w - 2] || s <= S[i + 2 * w + 2]) continue;
      cand.push(i);
    }
  }
  cand.sort((p, q) => S[q] - S[p]);
  const pts = [];
  const limit = Math.min(cand.length, maxPoints * 3);
  for (let c = 0; c < limit && pts.length < maxPoints; c++) {
    const i = cand[c];
    const x = i % w, y = (i - x) / w;
    const off = saddleOffset(b, w, x, y);
    if (!off) continue;
    const px = x + off[0], py = y + off[1];
    const r = ringTest(b, w, h, px, py, ringR);
    if (r.a2 < minAmp || r.a2 < 1.5 * r.a1) continue;
    pts.push({ x: px, y: py, s: S[i], a2: r.a2, phase: r.phase });
  }
  return pts;
}

const key = (i, j) => (i + 64) * 128 + (j + 64);

/**
 * Grow a projective lattice from a seed quad. Returns { H, nodes: Map(key -> point index), ... } or null.
 * H maps lattice coordinates (integers at the crossings) to image pixels.
 */
function growLattice(pts, seed, phase0) {
  let nodes = new Map();
  nodes.set(key(0, 0), seed[0]); nodes.set(key(1, 0), seed[1]); nodes.set(key(0, 1), seed[2]); nodes.set(key(1, 1), seed[3]);
  let H = null, imin = 0, imax = 1, jmin = 0, jmax = 1;
  const src = [], dst = [];
  for (let iter = 0; iter < 12; iter++) {
    src.length = 0; dst.length = 0;
    for (const [k, idx] of nodes) {
      src.push([((k / 128) | 0) - 64, (k % 128) - 64]);
      dst.push([pts[idx].x, pts[idx].y]);
    }
    const Hn = fitHomography(src, dst);
    const Hi = Hn && invert3(Hn);
    if (!Hi) break;
    H = Hn;
    const tol = nodes.size >= 12 ? 0.16 : 0.22;
    const next = new Map(), errs = new Map();
    const lo_i = Math.max(imin - 1, imax - 8), hi_i = Math.min(imax + 1, imin + 8);
    const lo_j = Math.max(jmin - 1, jmax - 8), hi_j = Math.min(jmax + 1, jmin + 8);
    for (let q = 0; q < pts.length; q++) {
      const p = pts[q];
      const ww = Hi[6] * p.x + Hi[7] * p.y + Hi[8];
      if (ww <= 1e-9) continue;
      const u = (Hi[0] * p.x + Hi[1] * p.y + Hi[2]) / ww, v = (Hi[3] * p.x + Hi[4] * p.y + Hi[5]) / ww;
      const ri = Math.round(u), rj = Math.round(v);
      if (ri < lo_i || ri > hi_i || rj < lo_j || rj > hi_j) continue;
      const e = Math.hypot(u - ri, v - rj);
      if (e > tol) continue;
      const want = ((ri + rj) & 1) ? -1 : 1;
      if (Math.cos(phase0 - p.phase) * want < 0.2) continue;
      const k = key(ri, rj);
      if (!errs.has(k) || e < errs.get(k)) { errs.set(k, e); next.set(k, q); }
    }
    if (next.size < 4) break;
    let same = next.size === nodes.size;
    if (same) for (const [k, v] of next) if (nodes.get(k) !== v) { same = false; break; }
    nodes = next;
    imin = jmin = Infinity; imax = jmax = -Infinity;
    for (const k of nodes.keys()) {
      const i = ((k / 128) | 0) - 64, j = (k % 128) - 64;
      if (i < imin) imin = i; if (i > imax) imax = i; if (j < jmin) jmin = j; if (j > jmax) jmax = j;
    }
    if (same) break;
  }
  if (!H || nodes.size < 4) return null;
  // Final fit and residual with the last node set.
  src.length = 0; dst.length = 0;
  for (const [k, idx] of nodes) { src.push([((k / 128) | 0) - 64, (k % 128) - 64]); dst.push([pts[idx].x, pts[idx].y]); }
  H = fitHomography(src, dst) || H;
  let rss = 0;
  for (let n = 0; n < src.length; n++) { const p = applyH(H, src[n][0], src[n][1]); rss += (p[0] - dst[n][0]) ** 2 + (p[1] - dst[n][1]) ** 2; }
  return { H, nodes, imin, imax, jmin, jmax, count: nodes.size, rms: Math.sqrt(rss / src.length) };
}

/** Best lattice among the saddle points, or null. */
function fitLattice(pts, minSq, maxSq, opts = {}) {
  const n = pts.length;
  if (n < 9) return null;
  const K = 6;
  const nbr = new Int32Array(n * K).fill(-1);
  const nd = new Float32Array(n * K).fill(Infinity);
  const max2 = maxSq * maxSq * 1.7, min2 = minSq * minSq * 0.5;
  for (let a = 0; a < n; a++) {
    const pa = pts[a];
    for (let b = 0; b < n; b++) {
      if (a === b) continue;
      const dx = pts[b].x - pa.x, dy = pts[b].y - pa.y;
      const d = dx * dx + dy * dy;
      if (d > max2 || d < min2) continue;
      let slot = K - 1;
      if (d >= nd[a * K + slot]) continue;
      while (slot > 0 && nd[a * K + slot - 1] > d) { nd[a * K + slot] = nd[a * K + slot - 1]; nbr[a * K + slot] = nbr[a * K + slot - 1]; slot--; }
      nd[a * K + slot] = d; nbr[a * K + slot] = b;
    }
  }
  const used = new Uint8Array(n);
  let best = null;
  let grown = 0;
  const maxGrow = opts.maxGrow ?? 120;
  for (let p = 0; p < n && grown < maxGrow; p++) {
    const P = pts[p];
    for (let ia = 0; ia < K && grown < maxGrow; ia++) {
      const a = nbr[p * K + ia];
      if (a < 0) break;
      if (Math.cos(P.phase - pts[a].phase) > -0.3) continue;
      const ax = pts[a].x - P.x, ay = pts[a].y - P.y, la = Math.sqrt(nd[p * K + ia]);
      for (let ib = 0; ib < K; ib++) {
        const b = nbr[p * K + ib];
        if (b < 0) break;
        if (b === a) continue;
        const bx = pts[b].x - P.x, by = pts[b].y - P.y, lb = Math.sqrt(nd[p * K + ib]);
        const cr = ax * by - ay * bx;
        if (cr <= 0) continue;
        if (la > 1.9 * lb || lb > 1.9 * la) continue;
        if (Math.abs(ax * bx + ay * by) > 0.75 * la * lb) continue;
        if (Math.cos(P.phase - pts[b].phase) > -0.3) continue;
        // Fourth corner near p + a + b, same polarity as p.
        const tx = P.x + ax + bx, ty = P.y + ay + by;
        const tol2 = (0.3 * Math.min(la, lb)) ** 2;
        let d = -1, dd = tol2;
        for (let q = 0; q < n; q++) {
          const e = (pts[q].x - tx) ** 2 + (pts[q].y - ty) ** 2;
          if (e < dd) { dd = e; d = q; }
        }
        if (d < 0 || d === p || d === a || d === b) continue;
        if (Math.cos(P.phase - pts[d].phase) < 0.3) continue;
        if (used[p] && used[a] && used[b] && used[d]) continue;
        grown++;
        const lat = growLattice(pts, [p, a, b, d], P.phase);
        if (!lat) continue;
        if (lat.count >= 9) for (const idx of lat.nodes.values()) used[idx] = 1;
        if (!best || lat.count > best.count || (lat.count === best.count && lat.rms < best.rms)) best = lat;
        if (best.count >= 46) { best.grown = grown; return best; }
      }
    }
  }
  if (best) best.grown = grown;
  return best;
}

/**
 * Choose which 8 x 8 block of lattice cells is the board. Cells inside the board alternate light and dark,
 * cells outside do not. Returns the lattice coordinates (oi, oj) of the board's top-left corner and a score.
 */
function chooseWindow(b, w, h, lat) {
  const { H, imin, imax, jmin, jmax } = lat;
  // Windows worth testing. Normally the crossings span 7 x 7 and only a few shifts fit. False crossings next to
  // the board can widen the span, so every window that still holds most of the crossings is tried.
  const oi0 = Math.min(imax - 8, imin - 1), oi1 = Math.max(imin, imax - 7), oj0 = Math.min(jmax - 8, jmin - 1), oj1 = Math.max(jmin, jmax - 7);
  const ci0 = oi0 - 1, ci1 = oi1 + 8, cj0 = oj0 - 1, cj1 = oj1 + 8; // cell index ranges worth looking at
  const nx = ci1 - ci0 + 1, ny = cj1 - cj0 + 1;
  const val = new Float32Array(nx * ny).fill(NaN);
  const wc = H[6] * (imin + imax) / 2 + H[7] * (jmin + jmax) / 2 + H[8];
  const smp = [[0.18, 0.18], [0.82, 0.18], [0.18, 0.82], [0.82, 0.82]];
  const v4 = [0, 0, 0, 0];
  for (let cj = cj0; cj <= cj1; cj++) {
    for (let ci = ci0; ci <= ci1; ci++) {
      let ok = true;
      for (let s = 0; s < 4 && ok; s++) {
        const u = ci + smp[s][0], v = cj + smp[s][1];
        const ww = H[6] * u + H[7] * v + H[8];
        if (ww * wc <= 0 || Math.abs(ww) < 0.15 * Math.abs(wc)) { ok = false; break; }
        const x = (H[0] * u + H[1] * v + H[2]) / ww, y = (H[3] * u + H[4] * v + H[5]) / ww;
        if (x < 1 || y < 1 || x > w - 2 || y > h - 2) { ok = false; break; }
        v4[s] = bil(b, w, h, x, y);
      }
      if (!ok) continue;
      // Median of the four corner samples, a coordinate label or a piece edge spoils at most one or two.
      const a = v4.slice().sort((p, q) => p - q);
      val[(cj - cj0) * nx + (ci - ci0)] = (a[1] + a[2]) * 0.5;
    }
  }
  const alt = new Float32Array(nx * ny);
  const raw = new Float32Array(nx * ny).fill(NaN);
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const c = val[y * nx + x];
      if (Number.isNaN(c)) continue;
      let s = 0, k = 0;
      if (x > 0 && !Number.isNaN(val[y * nx + x - 1])) { s += val[y * nx + x - 1]; k++; }
      if (x < nx - 1 && !Number.isNaN(val[y * nx + x + 1])) { s += val[y * nx + x + 1]; k++; }
      if (y > 0 && !Number.isNaN(val[(y - 1) * nx + x])) { s += val[(y - 1) * nx + x]; k++; }
      if (y < ny - 1 && !Number.isNaN(val[(y + 1) * nx + x])) { s += val[(y + 1) * nx + x]; k++; }
      if (k < 2) continue;
      const par = ((x + ci0 + y + cj0) & 1) ? -1 : 1;
      raw[y * nx + x] = par * (c - s / k);
    }
  }
  // Contrast and sign from the cells that are surely on the board (between found crossings).
  const core = [];
  let sum = 0;
  for (let cj = jmin; cj < jmax; cj++) for (let ci = imin; ci < imax; ci++) {
    const r = raw[(cj - cj0) * nx + (ci - ci0)];
    if (!Number.isNaN(r)) { core.push(Math.abs(r)); sum += r; }
  }
  if (core.length < 4) return null;
  core.sort((p, q) => p - q);
  const K = Math.max(1, core[core.length >> 1]);
  const sign = sum >= 0 ? 1 : -1;
  for (let i = 0; i < alt.length; i++) {
    const r = raw[i];
    alt[i] = Number.isNaN(r) ? -0.5 : Math.max(-1, Math.min(1, sign * r / K));
  }
  let best = null, second = -Infinity;
  for (let oj = oj0; oj <= oj1; oj++) {
    for (let oi = oi0; oi <= oi1; oi++) {
      let sc = 0;
      for (let y = 0; y < 8; y++) {
        const row = (oj + y - cj0) * nx + (oi - ci0);
        for (let x = 0; x < 8; x++) sc += alt[row + x];
      }
      let inside = 0, outside = 0;
      for (const k of lat.nodes.keys()) {
        const i = ((k / 128) | 0) - 64, j = (k % 128) - 64;
        if (i > oi && i < oi + 8 && j > oj && j < oj + 8) inside++; else outside++;
      }
      sc += 0.5 * inside - 1.0 * outside;
      // Board edge. Just outside the board the picture stops following the pattern, so a board cell and the
      // cell beyond the edge differ less often than two board cells do, but they do differ for at least one
      // of the two square colours. A window that hangs over the edge loses this on one side.
      let edge = 0;
      for (let t = 0; t < 8; t++) {
        edge += edgeDiff(val, nx, ny, oi + t - ci0, oj - cj0, 0, -1, K) + edgeDiff(val, nx, ny, oi + t - ci0, oj + 7 - cj0, 0, 1, K)
          + edgeDiff(val, nx, ny, oi - ci0, oj + t - cj0, -1, 0, K) + edgeDiff(val, nx, ny, oi + 7 - ci0, oj + t - cj0, 1, 0, K);
      }
      sc += 0.4 * edge;
      if (!best || sc > best.score) { if (best) second = Math.max(second, best.score); best = { oi, oj, score: sc, inside }; } else if (sc > second) second = sc;
    }
  }
  if (!best) return null;
  best.margin = best.score - second;
  best.sign = sign;
  best.contrast = K;
  return best;
}

// Twelve sample points on a ring just inside the rim of a square. The pieces sit in the middle of a square and
// their bases touch the bottom edge at most, so most of the ring shows the square's own colour.
const RIM = (() => {
  const t = [0.16, 0.39, 0.61, 0.84], o = [];
  for (const a of t) { o.push([a, 0.16]); o.push([a, 0.84]); }
  for (const a of [0.39, 0.61]) { o.push([0.16, a]); o.push([0.84, a]); }
  return o;
})();

function edgeDiff(val, nx, ny, x, y, dx, dy, K) {
  const x2 = x + dx, y2 = y + dy;
  if (x2 < 0 || y2 < 0 || x2 >= nx || y2 >= ny) return 0.5;
  const a = val[y * nx + x], b = val[y2 * nx + x2];
  if (Number.isNaN(a)) return 0;
  if (Number.isNaN(b)) return 0.5;
  return Math.min(1, Math.abs(a - b) / K);
}

/**
 * Check a board hypothesis against the picture. Samples every square near its four corners (the pieces sit
 * in the middle) and counts how many squares are lighter or darker than their neighbours the way a chess
 * board demands. A keyboard, a table of text or a tiled wallpaper fails this.
 * @returns {{altFrac: number, flatFrac: number, edgeFrac: number, contrast: number}} altFrac is the share of
 *   squares that alternate, flatFrac the share of squares whose four corner samples agree (a real square is one
 *   flat colour), edgeFrac the same as altFrac for the worst of the four outer rows and columns, beyond how far
 *   the pattern continues past the worst edge (0 none, 1 a full row of proper squares, so the quad is shifted)
 */
export function verifyOnGray(b, w, h, corners) {
  const H = computeHomography(corners, 8);
  if (!H) return { altFrac: 0, flatFrac: 0, edgeFrac: 0, beyond: 0, contrast: 0 };
  // A 10 x 10 block of cells, the board plus one ring around it. NaN where a cell leaves the picture.
  const G = 10;
  const val = new Float32Array(G * G).fill(NaN), spread = new Float32Array(G * G);
  const v = new Float32Array(RIM.length);
  for (let j = -1; j <= 8; j++) for (let i = -1; i <= 8; i++) {
    let ok = true;
    for (let s = 0; s < RIM.length; s++) {
      const bx = i + RIM[s][0], by = j + RIM[s][1];
      const ww = H[6] * bx + H[7] * by + H[8];
      const x = (H[0] * bx + H[1] * by + H[2]) / ww - 0.5, y = (H[3] * bx + H[4] * by + H[5]) / ww - 0.5;
      if (ww <= 0 || x < 0 || y < 0 || x > w - 1 || y > h - 1) { ok = false; break; }
      v[s] = bil(b, w, h, x, y);
    }
    if (!ok) continue;
    v.sort();
    const k = (j + 1) * G + i + 1;
    val[k] = (v[5] + v[6]) * 0.5;
    spread[k] = v[9] - v[2];
  }
  // How much a cell differs from its neighbours, signed so that a proper chess square comes out positive.
  const rawAt = (i, j, inside) => {
    const c = val[(j + 1) * G + i + 1];
    if (Number.isNaN(c)) return NaN;
    let s = 0, k = 0;
    for (const [di, dj] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      const ni = i + di, nj = j + dj;
      if (inside && (ni < 0 || nj < 0 || ni > 7 || nj > 7)) continue;
      if (ni < -1 || nj < -1 || ni > 8 || nj > 8) continue;
      const n = val[(nj + 1) * G + ni + 1];
      if (Number.isNaN(n)) continue;
      s += n; k++;
    }
    if (k < 2) return NaN;
    return (((i + j) & 1) ? -1 : 1) * (c - s / k);
  };
  const raw = new Float32Array(64);
  let sum = 0;
  for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) {
    const r = rawAt(i, j, true);
    raw[j * 8 + i] = Number.isNaN(r) ? 0 : r; sum += raw[j * 8 + i];
  }
  const sign = sum >= 0 ? 1 : -1;
  const K = median(Array.from(raw, Math.abs));
  let good = 0, flat = 0;
  const edge = [0, 0, 0, 0]; // top row, bottom row, left column, right column
  for (let i = 0; i < 64; i++) {
    const g = raw[i] * sign > 0.3 * K;
    if (g) {
      good++;
      if (i < 8) edge[0]++;
      if (i >= 56) edge[1]++;
      if (i % 8 === 0) edge[2]++;
      if (i % 8 === 7) edge[3]++;
    }
    if (spread[(Math.floor(i / 8) + 1) * G + (i % 8) + 1] < 0.5 * K) flat++;
  }
  // Does the pattern go on beyond an edge? Around a real board it stops. One plain background colour can pass
  // for the light squares or for the dark ones, never for both, so both must go on for a side to count.
  let beyond = 0;
  for (let side = 0; side < 4; side++) {
    let light = 0, dark = 0;
    for (let t = 0; t < 8; t++) {
      const i = side === 2 ? -1 : side === 3 ? 8 : t, j = side === 0 ? -1 : side === 1 ? 8 : t;
      const r = rawAt(i, j, false);
      if (Number.isNaN(r) || r * sign <= 0.3 * K || spread[(j + 1) * G + i + 1] >= 0.5 * K) continue;
      if (((i + j) & 1) === 0) light++; else dark++;
    }
    beyond = Math.max(beyond, Math.min(light, dark) / 4);
  }
  return { altFrac: good / 64, flatFrac: flat / 64, contrast: K, edgeFrac: Math.min(edge[0], edge[1], edge[2], edge[3]) / 8, beyond };
}

/** Rotate the corner list so the board is upright for the camera. Input must run around the quad. */
function uprightOrder(c) {
  // Make the order clockwise on a y-down screen first.
  let area = 0;
  for (let i = 0; i < 4; i++) { const p = c[i], q = c[(i + 1) % 4]; area += p[0] * q[1] - q[0] * p[1]; }
  const s = area >= 0 ? c : [c[0], c[3], c[2], c[1]];
  let best = 0, bs = -Infinity;
  for (let r = 0; r < 4; r++) {
    const tl = s[r], tr = s[(r + 1) % 4], br = s[(r + 2) % 4], bl = s[(r + 3) % 4];
    const sc = (tr[0] - tl[0]) + (br[0] - bl[0]) + (bl[1] - tl[1]) + (br[1] - tr[1]);
    if (sc > bs) { bs = sc; best = r; }
  }
  return [s[best], s[(best + 1) % 4], s[(best + 2) % 4], s[(best + 3) % 4]];
}

function median(a) {
  if (!a.length) return 0;
  const s = Array.from(a).sort((p, q) => p - q);
  return s[s.length >> 1];
}

/**
 * Sub-pixel fit of the 49 inner crossings near where `corners` says they are.
 * @param {Float32Array} b blurred grey image @param {number[][]} corners TL, TR, BR, BL (continuous pixels)
 * @returns {{corners: number[][], found: number, rms: number, ok: boolean, contrast: number}}
 */
export function refineOnGray(b, w, h, corners, opts = {}) {
  const fail = { corners, found: 0, rms: Infinity, ok: false, contrast: 0 };
  const H0 = computeHomography(corners, 8);
  if (!H0) return fail;
  const search = opts.search ?? 0.33;
  const cand = [];
  let polSum = 0;
  let patch = new Float32Array(32 * 32);
  for (let j = 1; j <= 7; j++) {
    for (let i = 1; i <= 7; i++) {
      const p = applyH(H0, i, j);
      const pu = applyH(H0, i + 0.5, j), pv = applyH(H0, i, j + 0.5);
      const eu = [(pu[0] - p[0]) * 2, (pu[1] - p[1]) * 2], ev = [(pv[0] - p[0]) * 2, (pv[1] - p[1]) * 2];
      const s = Math.min(Math.hypot(eu[0], eu[1]), Math.hypot(ev[0], ev[1]));
      const x = p[0] - 0.5, y = p[1] - 0.5; // to pixel-index coordinates
      if (x < 5 || y < 5 || x > w - 6 || y > h - 6) continue;
      const rho = 0.22;
      const d1 = [rho * (eu[0] + ev[0]), rho * (eu[1] + ev[1])], d2 = [rho * (eu[0] - ev[0]), rho * (eu[1] - ev[1])];
      const R = Math.max(1.5, Math.min(opts.maxSearchPx ?? 12, search * s));
      const r0 = Math.ceil(R);
      const xc = Math.round(x), yc = Math.round(y);
      const ringR = Math.max(1.8, Math.min(3.5, 0.22 * s));
      const par = ((i + j) & 1) ? -1 : 1;
      const xa = Math.max(3, xc - r0 - 1), xb = Math.min(w - 4, xc + r0 + 1), ya = Math.max(3, yc - r0 - 1), yb = Math.min(h - 4, yc + r0 + 1);
      const sw = xb - xa + 1, sh = yb - ya + 1;
      if (sw < 3 || sh < 3) continue;
      if (patch.length < sw * sh) patch = new Float32Array(sw * sh);
      for (let yy = ya; yy <= yb; yy++) {
        for (let xx = xa; xx <= xb; xx++) {
          const q = yy * w + xx;
          const hxx = b[q + 1] - 2 * b[q] + b[q - 1], hyy = b[q + w] - 2 * b[q] + b[q - w];
          const hxy = (b[q + w + 1] - b[q + w - 1] - b[q - w + 1] + b[q - w - 1]) * 0.25;
          patch[(yy - ya) * sw + (xx - xa)] = hxy * hxy - hxx * hyy;
        }
      }
      // Every local maximum of the saddle response in the window is a candidate for this crossing.
      for (let yy = 1; yy < sh - 1; yy++) {
        for (let xx = 1; xx < sw - 1; xx++) {
          const q = yy * sw + xx, sv = patch[q];
          if (sv <= 0) continue;
          const ax = xx + xa, ay = yy + ya;
          if ((ax - x) ** 2 + (ay - y) ** 2 > R * R + 0.5) continue;
          if (sv < patch[q - 1] || sv <= patch[q + 1] || sv < patch[q - sw] || sv <= patch[q + sw]
            || sv < patch[q - sw - 1] || sv < patch[q - sw + 1] || sv <= patch[q + sw - 1] || sv <= patch[q + sw + 1]) continue;
          const off = saddleOffset(b, w, ax, ay);
          if (!off) continue;
          const fx = ax + off[0], fy = ay + off[1];
          const ring = ringTest(b, w, h, fx, fy, ringR);
          if (ring.a2 < 1.5 * ring.a1) continue;
          const pol = (bil(b, w, h, fx + d1[0], fy + d1[1]) + bil(b, w, h, fx - d1[0], fy - d1[1]) - bil(b, w, h, fx + d2[0], fy + d2[1]) - bil(b, w, h, fx - d2[0], fy - d2[1])) * par;
          polSum += pol;
          cand.push({ i, j, x: fx + 0.5, y: fy + 0.5, s, a2: ring.a2, pol, d: Math.hypot(fx - x, fy - y) / s });
        }
      }
    }
  }
  if (cand.length < 10) return fail;
  const sign = polSum >= 0 ? 1 : -1;
  const amp = median(cand.filter((c) => c.pol * sign > 0).map((c) => c.pol * sign));
  // One candidate per crossing. The right polarity, then the strongest pattern.
  const bestOf = new Map();
  for (const c of cand) {
    if (c.pol * sign < 0.25 * amp) continue;
    const k = c.i * 8 + c.j;
    const o = bestOf.get(k);
    if (!o || c.pol * sign * (1 - c.d) > o.pol * sign * (1 - o.d)) bestOf.set(k, c);
  }
  let pts = Array.from(bestOf.values());
  if (pts.length < 10) return { ...fail, found: pts.length };
  let H = null, rms = Infinity;
  for (let pass = 0; pass < 3; pass++) {
    H = fitHomography(pts.map((c) => [c.i, c.j]), pts.map((c) => [c.x, c.y]));
    if (!H) return fail;
    const res = pts.map((c) => { const q = applyH(H, c.i, c.j); return Math.hypot(q[0] - c.x, q[1] - c.y) / c.s; });
    const med = median(res);
    const lim = Math.max(0.03, Math.min(0.15, 3 * med));
    rms = Math.sqrt(res.reduce((a, r) => a + r * r, 0) / res.length);
    const keep = pts.filter((c, k) => res[k] <= lim);
    if (keep.length === pts.length || keep.length < 10) break;
    pts = keep;
  }
  // The crossings must cover the board in both directions, or the fit is not trustworthy.
  let i0 = 9, i1 = 0, j0 = 9, j1 = 0;
  for (const c of pts) { if (c.i < i0) i0 = c.i; if (c.i > i1) i1 = c.i; if (c.j < j0) j0 = c.j; if (c.j > j1) j1 = c.j; }
  const ok = pts.length >= (opts.minFound ?? 12) && i1 - i0 >= 3 && j1 - j0 >= 3;
  if (!ok) return { ...fail, found: pts.length };
  const out = [applyH(H, 0, 0), applyH(H, 8, 0), applyH(H, 8, 8), applyH(H, 0, 8)];
  if (!isConvexQuad(out)) return { ...fail, found: pts.length };
  return { corners: out, found: pts.length, rms, ok: true, contrast: amp / 2, H, pts };
}

function cropGray(rgba, w, h, corners, mode) {
  // Grey and blur only around the board. Returns the patch and its offset.
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of corners) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  const pad = 6;
  x0 = Math.max(0, Math.floor(x0) - pad); y0 = Math.max(0, Math.floor(y0) - pad);
  x1 = Math.min(w, Math.ceil(x1) + pad); y1 = Math.min(h, Math.ceil(y1) + pad);
  const cw = x1 - x0, ch = y1 - y0;
  if (cw < 16 || ch < 16) return null;
  const g = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    let p = ((y + y0) * w + x0) * 4;
    const r = y * cw;
    if (mode === 'min') {
      for (let x = 0; x < cw; x++, p += 4) g[r + x] = Math.min(rgba[p], rgba[p + 1], rgba[p + 2]);
    } else {
      for (let x = 0; x < cw; x++, p += 4) g[r + x] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    }
  }
  return { b: blur5(g, cw, ch), cw, ch, x0, y0 };
}

/**
 * Like refineCorners, with the fit details.
 * @returns {{corners: number[][], found: number, rms: number, ok: boolean, contrast: number}}
 *   found is how many of the 49 crossings were used, rms is in squares, ok false means the input corners came back
 */
export function refineCornersDetailed(rgba, width, height, corners, opts = {}) {
  const c = cropGray(rgba, width, height, corners, opts.gray);
  if (!c) return { corners, found: 0, rms: Infinity, ok: false, contrast: 0 };
  const local = corners.map((p) => [p[0] - c.x0, p[1] - c.y0]);
  const r = refineOnGray(c.b, c.cw, c.ch, local, opts);
  if (!r.ok) return { ...r, corners };
  return { corners: r.corners.map((p) => [p[0] + c.x0, p[1] + c.y0]), found: r.found, rms: r.rms, ok: true, contrast: r.contrast };
}

/**
 * Small drift fix while tracking. Looks for each inner crossing within a third of a square of where the
 * given corners put it and refits. Returns the given corners unchanged when the fit is not trustworthy.
 * Costs about a millisecond on a 480 px frame. The frame may be any size, corners are in its pixels.
 * @param {Uint8ClampedArray|Uint8Array} rgba @param {number} width @param {number} height
 * @param {number[][]} corners TL, TR, BR, BL @returns {number[][]} corners
 */
export function refineCorners(rgba, width, height, corners, opts) {
  return refineCornersDetailed(rgba, width, height, corners, opts).corners;
}

/**
 * A board-sized quad that sits on the grid but maybe one or two squares off. Fit the crossings, let the
 * window test pick the right 8 x 8 block, fit again. Returns the refine result or null.
 */
function settleOnGrid(b, w, h, corners) {
  let ref = refineOnGray(b, w, h, corners);
  for (let round = 0; round < 2 && ref.ok; round++) {
    const H = ref.H;
    const Hidx = new Float64Array([H[0] - 0.5 * H[6], H[1] - 0.5 * H[7], H[2] - 0.5 * H[8], H[3] - 0.5 * H[6], H[4] - 0.5 * H[7], H[5] - 0.5 * H[8], H[6], H[7], H[8]]);
    const nodes = new Map();
    let imin = 9, imax = -1, jmin = 9, jmax = -1;
    for (const c of ref.pts) {
      nodes.set(key(c.i, c.j), 1);
      if (c.i < imin) imin = c.i; if (c.i > imax) imax = c.i; if (c.j < jmin) jmin = c.j; if (c.j > jmax) jmax = c.j;
    }
    const win = chooseWindow(b, w, h, { H: Hidx, nodes, imin, imax, jmin, jmax });
    if (!win) return null;
    if (win.oi === 0 && win.oj === 0) return ref;
    const moved = [applyH(H, win.oi, win.oj), applyH(H, win.oi + 8, win.oj), applyH(H, win.oi + 8, win.oj + 8), applyH(H, win.oi, win.oj + 8)];
    if (!isConvexQuad(moved)) return null;
    ref = refineOnGray(b, w, h, moved);
  }
  return ref.ok ? ref : null;
}

/**
 * Drift fix from the warped board image itself, no extra camera read. In the N x N board image the crossings
 * should sit exactly on multiples of N / 8. Where they really are tells how far the corners have drifted.
 * Costs a fraction of a millisecond for N = 128, so it can run every few frames, also inside the worker.
 * @param {Uint8ClampedArray} board N x N RGBA from the grabber @param {number} N
 * @param {number[][]} corners the camera-frame corners the board image was warped with
 * @returns {{corners: number[][], drift: number, found: number, ok: boolean}} drift is the largest corner move in squares.
 *   ok false means the fit was not trustworthy and the given corners come back.
 */
export function refineFromBoard(board, N, corners) {
  const unit = [[0, 0], [N, 0], [N, N], [0, N]];
  const g = new Float32Array(N * N);
  for (let i = 0, p = 0; i < N * N; i++, p += 4) g[i] = 0.299 * board[p] + 0.587 * board[p + 1] + 0.114 * board[p + 2];
  const r = refineOnGray(blur5(g, N, N), N, N, unit, { search: 0.3 });
  if (!r.ok) return { corners, drift: 0, found: r.found, ok: false };
  const H = computeHomography(corners, N);
  if (!H) return { corners, drift: 0, found: r.found, ok: false };
  let drift = 0;
  const out = r.corners.map((c, k) => {
    drift = Math.max(drift, Math.hypot(c[0] - unit[k][0], c[1] - unit[k][1]) / (N / 8));
    return applyH(H, c[0], c[1]);
  });
  if (!isConvexQuad(out)) return { corners, drift: 0, found: r.found, ok: false };
  return { corners: out, drift, found: r.found, ok: true };
}

/** One pass of the X-corner method on a grey image. Returns a result in that image's pixels, or null. */
function xcornerPass(g, w, h, hint, dbg) {
  const b = blur5(g, w, h);
  const pts = findSaddles(b, w, h, { maxPoints: hint.maxPoints ?? 500 });
  if (dbg) { dbg.points = pts; dbg.saddles = pts.length; }
  const maxSq = hint.maxSquare ?? Math.min(w, h) / 7;
  const minSq = hint.minSquare ?? 6;
  const lat = fitLattice(pts, minSq, maxSq);
  if (dbg) { dbg.lattice = lat ? lat.count : 0; dbg.grown = lat ? lat.grown : -1; }
  if (!lat || lat.count < 10 || lat.imax - lat.imin < 2 || lat.jmax - lat.jmin < 2) return null;
  if (dbg) for (const idx of lat.nodes.values()) pts[idx].used = true;
  const win = chooseWindow(b, w, h, lat);
  if (!win) return null;
  if (dbg) dbg.window = win;
  const { H } = lat;
  const raw = [applyH(H, win.oi, win.oj), applyH(H, win.oi + 8, win.oj), applyH(H, win.oi + 8, win.oj + 8), applyH(H, win.oi, win.oj + 8)]
    .map((p) => [p[0] + 0.5, p[1] + 0.5]);
  if (!isConvexQuad(raw, 64 * minSq * minSq * 0.5)) return null;
  const ordered = uprightOrder(raw);
  const ref = refineOnGray(b, w, h, ordered);
  const corners = ref.ok ? ref.corners : ordered;
  const found = ref.ok ? ref.found : Math.min(win.inside, 12);
  return finish(b, w, h, corners, found, 'xcorner', dbg);
}

/** Acceptance limits of the board check. Exported so the evaluation can explore them. */
export const LIMITS = { alt: 0.62, flat: 0.3, edge: 0, beyond: 0.4, found: 16 };

/** Verify a candidate and give it a score. Returns null when it does not look like a chess board. */
function finish(b, w, h, corners, found, method, dbg) {
  const ver = verifyOnGray(b, w, h, corners);
  if (dbg) dbg.verify = ver;
  const lim = LIMITS;
  // The whole board must be in the picture.
  for (const c of corners) if (c[0] < -1 || c[1] < -1 || c[0] > w + 1 || c[1] > h + 1) return null;
  if (ver.altFrac < lim.alt || ver.flatFrac < lim.flat || ver.edgeFrac < lim.edge || ver.beyond > lim.beyond || found < lim.found) return null;
  // Score. Share of the crossings found, how many squares alternate the way a board must, how flat they are.
  const score = Math.max(0, Math.min(1, 0.4 * Math.min(1, found / 40) + 0.35 * Math.min(1, Math.max(0, (ver.altFrac - 0.55) / 0.35)) + 0.25 * Math.min(1, ver.flatFrac / 0.8)));
  return { corners, score, found, method, altFrac: ver.altFrac, flatFrac: ver.flatFrac, edgeFrac: ver.edgeFrac, beyond: ver.beyond, contrast: ver.contrast };
}

/**
 * Find the chess board in a camera frame.
 * @param {Uint8ClampedArray|Uint8Array} rgba frame pixels @param {number} width @param {number} height
 * @param {object} [hint] { corners?: last known corners, tried first. minSquare?, maxSquare?: square size limits in
 *   pixels. minScore?: default 0.3. methods?: ['xcorner', 'lines']. debug?: object that receives diagnostics }
 * @returns {{corners: number[][], score: number, found: number, method: string}|null}
 *   corners are TL, TR, BR, BL of the board as it looks upright to the camera, in continuous frame pixels.
 *   score runs 0..1. found is how many of the 49 inner crossings support the answer.
 */
export function findBoard(rgba, width, height, hint = {}) {
  const dbg = hint.debug || null;
  const minScore = hint.minScore ?? 0.35;
  // Fast path. The last known corners are still about right.
  let luma = null;
  if (hint.corners) {
    // The crossings must be there and the quad must pass the same board check as a fresh find, so a view that
    // slid over by a whole square is not mistaken for the old one.
    luma = toGray(rgba, width, height, 'luma');
    const b = blur5(luma, width, height);
    const r = refineOnGray(b, width, height, hint.corners);
    if (r.ok && r.found >= 24) {
      const res = finish(b, width, height, r.corners, r.found, 'hint', null);
      if (res && res.score >= Math.max(minScore, 0.5)) return res;
    }
  }
  const methods = hint.methods || ['xcorner', 'xcorner-min', 'xcorner-half', 'lines'];
  let best = null;
  for (const m of methods) {
    let res = null;
    if (m === 'xcorner' || m === 'xcorner-min') {
      const g = m === 'xcorner' ? (luma || toGray(rgba, width, height, 'luma')) : toGray(rgba, width, height, 'min');
      if (m === 'xcorner') luma = g;
      res = xcornerPass(g, width, height, hint, m === 'xcorner' ? dbg : null);
    } else if (m === 'xcorner-half') {
      // Half size. Helps a blurred or noisy picture of a large board.
      luma = luma || toGray(rgba, width, height, 'luma');
      const hf = halve(luma, width, height);
      const sub = { ...hint, minSquare: (hint.minSquare ?? 6), maxSquare: (hint.maxSquare ?? Math.min(width, height) / 7) / 2 };
      const r = xcornerPass(hf.g, hf.w, hf.h, sub, null);
      if (r) {
        // The answer must also hold on the full-size picture. A blurred keyboard can pass for a board at half size,
        // at full size its key gaps are lines, not crossings.
        const up = r.corners.map((p) => [p[0] * 2, p[1] * 2]);
        const bFull = blur5(luma, width, height);
        const fine = refineOnGray(bFull, width, height, up);
        if (fine.ok) res = finish(bFull, width, height, fine.corners, fine.found, 'xcorner-half', null);
      }
    } else if (m === 'lines') {
      luma = luma || toGray(rgba, width, height, 'luma');
      res = findBoardLines(luma, width, height, hint);
    }
    if (res) res.method = res.method === 'xcorner' && m !== 'xcorner' ? m : res.method;
    if (res && (!best || res.score > best.score)) best = res;
    if (best && best.score >= (hint.goodScore ?? 0.55)) break;
  }
  if (dbg) dbg.best = best;
  if (!best || best.score < minScore) return null;
  return best;
}

/** Intersection of two lines given as (theta, rho) with x cos(theta) + y sin(theta) = rho. */
function lineCross(l1, l2) {
  const a = Math.cos(l1.th), b = Math.sin(l1.th), c = Math.cos(l2.th), d = Math.sin(l2.th);
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-6) return null;
  return [(l1.rho * d - b * l2.rho) / det, (a * l2.rho - c * l1.rho) / det];
}

/**
 * Lines of a blurred grey image from a gradient Hough transform. Every strong edge pixel votes at the angle
 * of its own gradient, so the transform is cheap and the peaks are clean. By default a line only scores for the
 * part of its edge that is balanced by edge facing the other way (a "checker" line). The line between two rows
 * of squares flips direction at every square, so it scores in full. A window border, a key row or the screen
 * edge faces one way all along and scores nothing. opts.plain turns this off.
 * @returns {{th: number, rho: number, votes: number}[]} strongest first, in pixel-index coordinates
 */
export function houghLines(b, w, h, opts = {}) {
  const NT = 180;
  const D = Math.ceil(Math.hypot(w, h));
  const NR = 2 * D + 1;
  const acc = new Float32Array(NT * NR), sig = new Float32Array(NT * NR);
  const cosT = new Float32Array(NT), sinT = new Float32Array(NT);
  for (let t = 0; t < NT; t++) { cosT[t] = Math.cos(t * Math.PI / NT); sinT[t] = Math.sin(t * Math.PI / NT); }
  // Edge threshold from the gradient histogram.
  const mags = new Float32Array(w * h);
  const hist = new Uint32Array(256);
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x;
      const gx = b[i + 1] - b[i - 1], gy = b[i + w] - b[i - w];
      const m = Math.sqrt(gx * gx + gy * gy);
      mags[i] = m;
      hist[m > 255 ? 255 : m | 0]++;
    }
  }
  let cut = 255, cnt = 0;
  const want = w * h * (opts.edgeShare ?? 0.12);
  while (cut > 2 && cnt < want) cnt += hist[cut--];
  const thr = Math.max(opts.minGrad ?? 3, cut);
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x;
      const m = mags[i];
      if (m < thr) continue;
      const gx = b[i + 1] - b[i - 1], gy = b[i + w] - b[i - w];
      let ang = Math.atan2(gy, gx);
      if (ang < 0) ang += Math.PI;
      const tf = ang * NT / Math.PI;
      const wgt = m > 4 * thr ? 4 * thr : m;
      for (let dt = -1; dt <= 1; dt++) {
        let t = Math.round(tf) + dt;
        let sgn = 1;
        if (t < 0) { t += NT; sgn = -1; } else if (t >= NT) { t -= NT; sgn = -1; }
        const rho = (x * cosT[t] + y * sinT[t]);
        const r = Math.round(rho) + D;
        const v = wgt * (dt === 0 ? 1 : 0.6);
        acc[t * NR + r] += v;
        // Signed by which way the edge faces. On a line between squares the two directions cancel.
        sig[t * NR + r] += (gx * cosT[t] + gy * sinT[t] >= 0 ? v : -v);
        void sgn;
      }
    }
  }
  // Smooth a little along rho, then take local maxima.
  const sm = new Float32Array(NT * NR);
  for (let t = 0; t < NT; t++) for (let r = 1; r < NR - 1; r++) {
    const i = t * NR + r;
    const a = acc[i] + 0.5 * (acc[i - 1] + acc[i + 1]), sg = Math.abs(sig[i]) + 0.5 * (Math.abs(sig[i - 1]) + Math.abs(sig[i + 1]));
    sm[i] = opts.plain ? a : a - sg;
  }
  const peaks = [];
  let top = 0;
  for (let i = 0; i < sm.length; i++) if (sm[i] > top) top = sm[i];
  const floor = top * (opts.peakShare ?? 0.04);
  for (let t = 0; t < NT; t++) {
    for (let r = 2; r < NR - 2; r++) {
      const v = sm[t * NR + r];
      if (v < floor) continue;
      let isMax = true;
      for (let dt = -3; dt <= 3 && isMax; dt++) {
        let t2 = t + dt, r0 = r;
        if (t2 < 0) { t2 += NT; r0 = 2 * D - r; } else if (t2 >= NT) { t2 -= NT; r0 = 2 * D - r; }
        for (let dr = -3; dr <= 3; dr++) {
          if (dt === 0 && dr === 0) continue;
          const r2 = r0 + dr;
          if (r2 < 0 || r2 >= NR) continue;
          const o = sm[t2 * NR + r2];
          if (o > v || (o === v && (dt < 0 || (dt === 0 && dr < 0)))) { isMax = false; break; }
        }
      }
      if (!isMax) continue;
      // Parabolic sub-bin position along rho.
      const l = sm[t * NR + r - 1], rr = sm[t * NR + r + 1];
      const den = l - 2 * v + rr;
      const off = den < 0 ? 0.5 * (l - rr) / den : 0;
      peaks.push({ th: t * Math.PI / NT, rho: r - D + off, votes: v });
    }
  }
  peaks.sort((p, q) => q.votes - p.votes);
  return peaks.slice(0, opts.maxLines ?? 110);
}

/** Best sets of seven evenly spaced (in the projective sense) inner grid lines within one direction family. */
function evenLineSets(fam, centre, minSq, maxSq, keep = 3) {
  // Mean direction, doubled-angle average.
  let sx = 0, sy = 0;
  for (const l of fam) { sx += Math.cos(2 * l.th) * l.votes; sy += Math.sin(2 * l.th) * l.votes; }
  const mean = Math.atan2(sy, sx) / 2;
  const nx = Math.cos(mean), ny = Math.sin(mean);
  const ls = [];
  for (const l of fam) {
    const c = Math.cos(l.th), sn = Math.sin(l.th);
    const den = nx * c + ny * sn;
    if (Math.abs(den) < 0.5) continue;
    ls.push({ ...l, t: (l.rho - (centre[0] * c + centre[1] * sn)) / den });
  }
  ls.sort((p, q) => p.t - q.t);
  const n = ls.length;
  if (n < 5) return [];
  const ts = ls.map((l) => l.t);
  const nearest = (t) => {
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ts[m] < t) lo = m; else hi = m; }
    return Math.abs(ts[lo] - t) <= Math.abs(ts[hi] - t) ? lo : hi;
  };
  let maxV = 1;
  for (const l of ls) if (l.votes > maxV) maxV = l.votes;
  const out = [];
  const pred = new Float64Array(7);
  // Model t(k) = (a k + b) / (c k + 1), k = 0..6. Fix it with three lines at k = 0, m and 6.
  for (let i0 = 0; i0 < n - 2; i0++) {
    for (let i6 = i0 + 2; i6 < n; i6++) {
      const span = ts[i6] - ts[i0];
      if (span < 6 * minSq * 0.6 || span > 6 * maxSq * 1.2) continue;
      for (let im = i0 + 1; im < i6; im++) {
        for (let m = 2; m <= 4; m++) {
          const b = ts[i0], t6 = ts[i6], tm = ts[im];
          // 6 a - 6 t6 c = t6 - b ; m a - m tm c = tm - b
          const det = -6 * m * tm + 6 * t6 * m;
          if (Math.abs(det) < 1e-9) continue;
          const a = (-(t6 - b) * m * tm + 6 * t6 * (tm - b)) / det;
          const c = (6 * (tm - b) - m * (t6 - b)) / det;
          if (Math.abs(c) > 0.1) continue; // spacing ratio end to end stays below about 2.5
          for (let k = 0; k <= 6; k++) pred[k] = (a * k + b) / (c * k + 1);
          let matched = 0, wsum = 0, err = 0;
          const idxs = [];
          for (let k = 0; k <= 6; k++) {
            const sp = k < 6 ? pred[k + 1] - pred[k] : pred[k] - pred[k - 1];
            const q = nearest(pred[k]);
            const e = Math.abs(ts[q] - pred[k]);
            if (sp > 0 && e <= 0.15 * sp) { matched++; wsum += ls[q].votes / maxV; err += e / sp; idxs.push(q); } else idxs.push(-1);
          }
          if (matched < 5) continue;
          out.push({ score: matched + wsum / 7 - err, a, b, c, idxs, ls, mean, key: `${i0}:${i6}` });
        }
      }
    }
  }
  out.sort((p, q) => q.score - p.score);
  const seen = new Set(), res = [];
  for (const o of out) { if (seen.has(o.key)) continue; seen.add(o.key); res.push(o); if (res.length >= keep) break; }
  return res;
}

/** Line k of a set, the detected one when there is a match, else the predicted one. */
function setLine(set, k, centre) {
  const q = set.idxs[k];
  if (q >= 0) return set.ls[q];
  const t = (set.a * k + set.b) / (set.c * k + 1);
  const nx = Math.cos(set.mean), ny = Math.sin(set.mean);
  const px = centre[0] + t * nx, py = centre[1] + t * ny;
  return { th: set.mean, rho: px * nx + py * ny, votes: 0 };
}

/**
 * Second finder. Grid lines from a gradient Hough transform that only counts "checker" lines (lines whose
 * edge flips direction along the way, as the lines between the squares do), two direction families, and in
 * each family the seven lines that are evenly spaced under perspective. The few best combinations are checked
 * against the picture with the same crossing fit, window choice and square test as the main method.
 * @param {Float32Array} gray grey image (not blurred) @returns {{corners: number[][], score: number, found: number, method: string}|null}
 */
export function findBoardLines(gray, w, h, hint = {}) {
  const b = blur5(gray, w, h);
  const lines = houghLines(b, w, h);
  if (hint.debug) hint.debug.lines = lines;
  if (lines.length < 10) return null;
  const maxSq = hint.maxSquare ?? Math.min(w, h) / 7;
  const minSq = hint.minSquare ?? 6;
  // Two direction families. The strongest direction, then the strongest one at least 35 degrees away.
  const hist = new Float32Array(36);
  for (const l of lines) hist[Math.min(35, Math.floor(l.th / Math.PI * 36))] += l.votes;
  const smooth = (i) => hist[(i + 35) % 36] * 0.5 + hist[i] + hist[(i + 1) % 36] * 0.5;
  let d1 = 0;
  for (let i = 1; i < 36; i++) if (smooth(i) > smooth(d1)) d1 = i;
  let d2 = -1;
  for (let i = 0; i < 36; i++) {
    const diff = Math.min(Math.abs(i - d1), 36 - Math.abs(i - d1));
    if (diff < 7) continue;
    if (d2 < 0 || smooth(i) > smooth(d2)) d2 = i;
  }
  if (d2 < 0) return null;
  const famOf = (d) => lines.filter((l) => { const i = l.th / Math.PI * 36 - 0.5; const diff = Math.min(Math.abs(i - d), 36 - Math.abs(i - d)); return diff <= 4.5; }).slice(0, 26);
  const centre = [w / 2, h / 2];
  const A = evenLineSets(famOf(d1), centre, minSq, maxSq), B = evenLineSets(famOf(d2), centre, minSq, maxSq);
  let best = null;
  const src = [], dst = [];
  for (const sa of A) {
    for (const sb of B) {
      // Crossing (i, j), i and j 1..7, is where line i - 1 of one family meets line j - 1 of the other.
      src.length = 0; dst.length = 0;
      for (let i = 0; i < 7; i++) {
        for (let j = 0; j < 7; j++) {
          const q = lineCross(setLine(sa, i, centre), setLine(sb, j, centre));
          if (!q) continue;
          src.push([i + 1, j + 1]); dst.push([q[0] + 0.5, q[1] + 0.5]);
        }
      }
      const H = fitHomography(src, dst);
      if (!H) continue;
      const quad = [applyH(H, 0, 0), applyH(H, 8, 0), applyH(H, 8, 8), applyH(H, 0, 8)];
      if (!isConvexQuad(quad, 64 * minSq * minSq * 0.5)) continue;
      const ref = settleOnGrid(b, w, h, quad);
      if (!ref) continue;
      const res = finish(b, w, h, uprightOrder(ref.corners), ref.found, 'lines', null);
      if (res && (!best || res.score > best.score)) best = res;
      if (best && best.score > 0.9) return best;
    }
  }
  return best;
}
