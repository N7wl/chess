// Finds the chess board in a camera frame. Pure logic, no DOM.
//
// How it works. Every inner grid point of a board is a small X where two light and two dark
// squares meet, and pieces almost never cover it. We find those X points on a low-res luma image,
// grow a lattice from them, fit a homography and pick the 8 x 8 window with the best checker score.
//
// Coordinates are continuous. Pixel (i, j) covers [i, i+1) x [j, j+1), so a full frame board has
// the corners (0,0) (w,0) (w,h) (0,h). Corner order is TL, TR, BR, BL as seen on the laptop screen.
// The top left square of the screen is always light, for both orientations. That fixes the parity.

const LOW_SIDE = 320;
const MIN_CONTRAST = 8;

// ---------- homography ----------

function solve(A, b, n) {
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-12) return null;
    [A[c], A[p]] = [A[p], A[c]];
    [b[c], b[p]] = [b[p], b[c]];
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / A[c][c];
      if (!f) continue;
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const x = new Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k];
    x[r] = s / A[r][r];
  }
  return x;
}

// Weighted least squares fit, src [u, v] -> dst [x, y]. Needs 4 or more points. Row-major 3 x 3 or null.
function fitHomography(src, dst, w) {
  const n = src.length;
  if (n < 4) return null;
  // Normalise both sides so the normal equations stay well conditioned.
  const norm = (pts) => {
    let cx = 0, cy = 0, d = 0;
    for (const p of pts) { cx += p[0] / n; cy += p[1] / n; }
    for (const p of pts) d += Math.hypot(p[0] - cx, p[1] - cy) / n;
    return [cx, cy, d || 1];
  };
  const [su, sv, sd] = norm(src), [dx, dy, dd] = norm(dst);
  const A = Array.from({ length: 8 }, () => new Array(8).fill(0)), b = new Array(8).fill(0);
  const add = (row, t, wt) => {
    for (let i = 0; i < 8; i++) {
      if (!row[i]) continue;
      for (let j = 0; j < 8; j++) A[i][j] += wt * row[i] * row[j];
      b[i] += wt * row[i] * t;
    }
  };
  for (let i = 0; i < n; i++) {
    const wt = w ? w[i] : 1;
    if (!wt) continue;
    const u = (src[i][0] - su) / sd, v = (src[i][1] - sv) / sd;
    const x = (dst[i][0] - dx) / dd, y = (dst[i][1] - dy) / dd;
    add([u, v, 1, 0, 0, 0, -u * x, -v * x], x, wt);
    add([0, 0, 0, u, v, 1, -u * y, -v * y], y, wt);
  }
  const h = solve(A, b, 8);
  if (!h) return null;
  // Undo the normalisation: H = Tdst^-1 * h * Tsrc
  const T = [1 / sd, 0, -su / sd, 0, 1 / sd, -sv / sd, 0, 0, 1];
  const H = mul([dd, 0, dx, 0, dd, dy, 0, 0, 1], mul([...h, 1], T));
  if (Math.abs(H[8]) < 1e-12) return null;
  return H.map((k) => k / H[8]);
}

function mul(a, b) {
  const o = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  }
  return o;
}

export function applyHomography(H, u, v) {
  const w = H[6] * u + H[7] * v + H[8];
  return [(H[0] * u + H[1] * v + H[2]) / w, (H[3] * u + H[4] * v + H[5]) / w];
}

/** Homography from board pixels (0..N, 0..N) to frame pixels. Row-major array of 9, H[8] = 1. Null if degenerate. */
export function computeHomography(corners, N) {
  return fitHomography([[0, 0], [N, 0], [N, N], [0, N]], corners);
}

const cornersOf = (H, a = 0, b = 0) =>
  [[a, b], [a + 8, b], [a + 8, b + 8], [a, b + 8]].map(([u, v]) => applyHomography(H, u, v));

// ---------- warp ----------

/** Reference CPU warp. Returns an N x N RGBA Uint8ClampedArray. Averages when the board is larger than N. */
export function warpToBoard(rgba, w, h, corners, N) {
  const out = new Uint8ClampedArray(N * N * 4);
  const H = computeHomography(corners, N);
  if (!H) return out;
  const side = Math.max(...corners.map((c, i) => dist(c, corners[(i + 1) % 4])));
  const ss = Math.max(1, Math.min(4, Math.round(side / N)));
  const inv = 1 / (ss * ss);
  for (let y = 0, o = 0; y < N; y++) for (let x = 0; x < N; x++, o += 4) {
    let r = 0, g = 0, b = 0;
    for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
      const u = x + (sx + 0.5) / ss, v = y + (sy + 0.5) / ss;
      const q = H[6] * u + H[7] * v + H[8];
      const px = Math.min(w - 1, Math.max(0, (H[0] * u + H[1] * v + H[2]) / q - 0.5));
      const py = Math.min(h - 1, Math.max(0, (H[3] * u + H[4] * v + H[5]) / q - 0.5));
      const x0 = px | 0, y0 = py | 0, fx = px - x0, fy = py - y0;
      const i = (y0 * w + x0) * 4;
      const dx = x0 + 1 < w ? 4 : 0, dy = y0 + 1 < h ? w * 4 : 0;
      const a = (1 - fx) * (1 - fy), c = fx * (1 - fy), d = (1 - fx) * fy, e = fx * fy;
      r += rgba[i] * a + rgba[i + dx] * c + rgba[i + dy] * d + rgba[i + dx + dy] * e;
      g += rgba[i + 1] * a + rgba[i + dx + 1] * c + rgba[i + dy + 1] * d + rgba[i + dx + dy + 1] * e;
      b += rgba[i + 2] * a + rgba[i + dx + 2] * c + rgba[i + dy + 2] * d + rgba[i + dx + dy + 2] * e;
    }
    out[o] = r * inv; out[o + 1] = g * inv; out[o + 2] = b * inv; out[o + 3] = 255;
  }
  return out;
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// ---------- luma image ----------

// Box average by the whole factor k.
function toLuma(rgba, w, h, k) {
  const W = Math.floor(w / k), H = Math.floor(h / k), d = new Float32Array(W * H);
  const f = 1 / (k * k * 256);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let s = 0;
    for (let j = 0; j < k; j++) {
      let i = ((y * k + j) * w + x * k) * 4;
      for (let n = 0; n < k; n++, i += 4) s += 77 * rgba[i] + 150 * rgba[i + 1] + 29 * rgba[i + 2];
    }
    d[y * W + x] = s * f;
  }
  return { d, w: W, h: H };
}

function blur(img) {
  const { d, w, h } = img, t = new Float32Array(d.length), o = new Float32Array(d.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    t[i] = (d[x ? i - 1 : i] + 2 * d[i] + d[x < w - 1 ? i + 1 : i]) / 4;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    o[i] = (t[y ? i - w : i] + 2 * t[i] + t[y < h - 1 ? i + w : i]) / 4;
  }
  return { d: o, w, h };
}

// Bilinear, continuous coordinates. NaN outside the frame.
function sample(img, x, y) {
  x -= 0.5; y -= 0.5;
  const { d, w, h } = img;
  if (!(x > -1 && y > -1 && x < w && y < h)) return NaN;
  x = Math.min(w - 1.001, Math.max(0, x)); y = Math.min(h - 1.001, Math.max(0, y));
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
  return (d[i] * (1 - fx) + d[i + 1] * fx) * (1 - fy) + (d[i + w] * (1 - fx) + d[i + w + 1] * fx) * fy;
}

// ---------- checker score ----------

const RING = [[.14, .14], [.5, .1], [.86, .14], [.9, .5], [.86, .86], [.5, .9], [.14, .86], [.1, .5]];
const median = (a) => { a.sort((p, q) => p - q); return a[a.length >> 1]; };

// H maps square units to the image. Reads the rim of each square, since pieces sit in the middle.
// 1 is a perfect checker with a light top left square, about 0 is no pattern.
function scoreH(img, H, a = 0, b = 0) {
  const c = new Float64Array(64), v = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    v.length = 0;
    for (const [u, t] of RING) {
      const [px, py] = applyHomography(H, a + x + u, b + y + t);
      const s = sample(img, px, py);
      if (s === s) v.push(s);
    }
    c[y * 8 + x] = v.length > 5 ? median(v) : NaN;
  }
  const diffs = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    const s = (x + y) & 1 ? -1 : 1, i = y * 8 + x;
    if (x < 7) diffs.push(s * (c[i] - c[i + 1]) || 0);
    if (y < 7) diffs.push(s * (c[i] - c[i + 8]) || 0);
  }
  const m = median(diffs.slice());
  if (m < MIN_CONTRAST) return 0;
  let sum = 0;
  for (const d of diffs) sum += Math.max(-1, Math.min(1, d / (0.6 * m)));
  return sum / diffs.length;
}

/** Checker score of a quad, about 1 for a real board and about 0 for anything else. */
export function checkerScore(rgba, width, height, corners) {
  const H = computeHomography(corners, 8);
  return H ? scoreH(toLuma(rgba, width, height, 1), H) : 0;
}

// ---------- X points and lattice ----------

// X points as { x, y, r, s }. s is +1 when the top left and bottom right squares are the light ones.
function findXPoints(img, r) {
  const { d, w, h } = img, R = new Float32Array(w * h);
  let max = 0;
  const m = r + 1;
  for (let y = m; y < h - m; y++) for (let x = m; x < w - m; x++) {
    const i = y * w + x;
    const p = d[i - r * w - r], q = d[i + r * w + r], s = d[i - r * w + r], t = d[i + r * w - r];
    const S = p + q - s - t;
    const v = Math.abs(S) - 0.7 * (Math.abs(p - q) + Math.abs(s - t));
    if (v > 0) { R[i] = S > 0 ? v : -v; if (v > max) max = v; }
  }
  const min = Math.max(MIN_CONTRAST, max * 0.12), pts = [];
  for (let y = m; y < h - m; y++) for (let x = m; x < w - m; x++) {
    const i = y * w + x, v = Math.abs(R[i]);
    if (v < min) continue;
    const s = Math.sign(R[i]);
    let top = true, sw = 0, sx = 0, sy = 0;
    for (let j = -r; j <= r && top; j++) for (let k = -r; k <= r; k++) {
      const n = i + j * w + k;
      if (n < 0 || n >= R.length) continue;
      const q = R[n] * s;
      if (q > v || (q === v && n < i)) { top = false; break; }
      if (q > 0.4 * v) { sw += q; sx += q * k; sy += q * j; }
    }
    if (top) pts.push({ x: x + 0.5 + sx / sw, y: y + 0.5 + sy / sw, r: v, s });
  }
  return pts.sort((a, b) => b.r - a.r).slice(0, 400);
}

function nearest(pts, x, y, s, tol) {
  let best = null, bd = tol * tol;
  for (const p of pts) {
    if (p.s !== s) continue;
    const d = (p.x - x) ** 2 + (p.y - y) ** 2;
    if (d < bd) { bd = d; best = p; }
  }
  return best;
}

// Closest X point of the other sign in a 35 degree cone around +x (axis 0) or +y (axis 1).
function neighbour(pts, p, axis) {
  let best = null, bd = 1e9;
  for (const q of pts) {
    if (q.s === p.s) continue;
    const dx = q.x - p.x, dy = q.y - p.y, a = axis ? dy : dx, c = axis ? dx : dy;
    if (a < 6 || Math.abs(c) > 0.7 * a) continue;
    const d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = q; }
  }
  return best;
}

function growLattice(pts, seed) {
  const r = neighbour(pts, seed, 0), d = neighbour(pts, seed, 1);
  if (!r || !d) return null;
  const u = [r.x - seed.x, r.y - seed.y], v = [d.x - seed.x, d.y - seed.y];
  const ratio = Math.hypot(...u) / Math.hypot(...v);
  if (ratio < 0.5 || ratio > 2) return null;
  const start = { p: seed, i: 0, j: 0, u, v }, seen = new Map([['0,0', start]]), used = new Set([seed]);
  const queue = [start];
  while (queue.length && seen.size < 90) {
    const n = queue.shift();
    for (const [di, dj] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
      const i = n.i + di, j = n.j + dj, key = i + ',' + j;
      if (seen.has(key) || Math.abs(i) > 7 || Math.abs(j) > 7) continue;
      const step = di ? n.u : n.v, sg = di + dj;
      const q = nearest(pts, n.p.x + sg * step[0], n.p.y + sg * step[1], -n.p.s, 0.22 * Math.hypot(...step));
      if (!q || used.has(q)) continue;
      const mix = (o, x, y) => [0.5 * o[0] + 0.5 * x, 0.5 * o[1] + 0.5 * y];
      const mx = sg * (q.x - n.p.x), my = sg * (q.y - n.p.y);
      const m = { p: q, i, j, u: di ? mix(n.u, mx, my) : n.u, v: dj ? mix(n.v, mx, my) : n.v };
      seen.set(key, m); used.add(q); queue.push(m);
    }
  }
  return [...seen.values()];
}

// Fit with outlier down-weighting. tol is in destination pixels.
function robustFit(src, dst, w0, tol) {
  let w = w0.slice(), H = null;
  for (let k = 0; k < 4; k++) {
    H = fitHomography(src, dst, w);
    if (!H) return null;
    w = w0.map((q, i) => {
      const e = dist(applyHomography(H, ...src[i]), dst[i]);
      return q / (1 + (e / tol) ** 4);
    });
  }
  return H;
}

// ---------- refine ----------

// Re-measures the 49 inner grid points around the current guess and refits. H maps square units to img.
function refineH(img, H, rounds, first = 0) {
  // Starts wide to catch drift, then narrows so that pieces next to a grid point cannot pull it.
  const K = 5;
  for (let round = 0; round < rounds; round++) {
    const [D, STEP] = [[0.15, 0.07], [0.11, 0.04], [0.08, 0.024]][Math.min(round + first, 2)];
    const src = [], dst = [], wt = [];
    let top = 0, cell = 0;
    for (let j = 1; j < 8; j++) for (let i = 1; i < 8; i++) {
      const c = applyHomography(H, i, j), e = applyHomography(H, i + 1, j), f = applyHomography(H, i, j + 1);
      const ux = e[0] - c[0], uy = e[1] - c[1], vx = f[0] - c[0], vy = f[1] - c[1];
      cell = Math.max(cell, Math.hypot(ux, uy));
      const ax = D * (ux + vx), ay = D * (uy + vy), bx = D * (ux - vx), by = D * (uy - vy);
      const s = (i + j) & 1 ? -1 : 1, val = [];
      let max = 0;
      for (let q = -K; q <= K; q++) for (let p = -K; p <= K; p++) {
        const x = c[0] + STEP * (p * ux + q * vx), y = c[1] + STEP * (p * uy + q * vy);
        const A = sample(img, x + ax, y + ay), B = sample(img, x - ax, y - ay);
        const C = sample(img, x + bx, y + by), E = sample(img, x - bx, y - by);
        const g = s * (A + B - C - E) - 0.7 * (Math.abs(A - B) + Math.abs(C - E));
        const v = g > 0 ? g : 0;
        val.push(v, x, y);
        if (v > max) max = v;
      }
      if (max < MIN_CONTRAST) continue;
      let sw = 0, sx = 0, sy = 0;
      for (let n = 0; n < val.length; n += 3) {
        const v = val[n] - 0.4 * max;
        if (v > 0) { sw += v; sx += v * val[n + 1]; sy += v * val[n + 2]; }
      }
      src.push([i, j]); dst.push([sx / sw, sy / sw]); wt.push(max);
      if (max > top) top = max;
    }
    if (src.length < 12) return round ? H : null;
    const next = robustFit(src, dst, wt.map((v) => v / top), 0.06 * cell);
    if (!next) return H;
    H = next;
  }
  return H;
}

/**
 * Small drift fix while tracking. Handles drift up to about a third of a square. Never returns a worse fit.
 * quick is for a check on every camera frame: it skips the wide first look and does two rounds instead of four,
 * which halves the cost and still catches a drift of a fifth of a square.
 */
export function refineCorners(rgba, width, height, corners, quick = false) {
  const side = Math.max(...corners.map((c, i) => dist(c, corners[(i + 1) % 4])));
  const k = Math.max(1, Math.floor(side / 320));
  const img = toLuma(rgba, width, height, k);
  const H = computeHomography(corners.map(([x, y]) => [x / k, y / k]), 8);
  if (!H) return corners;
  const R = quick ? refineH(img, H, 2, 1) : refineH(img, H, 4);
  if (!R || scoreH(img, R) < scoreH(img, H) - 0.02) return corners;
  return cornersOf(R).map(([x, y]) => [x * k, y * k]);
}

// ---------- find ----------

function sane(c, w, h) {
  const m = 0.02 * Math.max(w, h);
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const p = c[i], q = c[(i + 1) % 4], r = c[(i + 2) % 4];
    if (!(p[0] > -m && p[1] > -m && p[0] < w + m && p[1] < h + m)) return false;
    sign += (q[0] - p[0]) * (r[1] - q[1]) - (q[1] - p[1]) * (r[0] - q[0]) > 0 ? 1 : 0;
  }
  return sign === 4;
}

function findIn(img, r) {
  const soft = blur(img), pts = findXPoints(soft, r);
  if (pts.length < 9) return null;
  let best = null;
  const done = new Set();
  let tries = 0;
  for (const seed of pts) {
    if (done.has(seed)) continue;
    if (++tries > 60) break;
    const lat = growLattice(pts, seed);
    if (!lat || lat.length < 9) continue;
    for (const n of lat) done.add(n.p);
    const src = lat.map((n) => [n.i, n.j]), dst = lat.map((n) => [n.p.x, n.p.y]);
    const is = src.map((p) => p[0]), js = src.map((p) => p[1]);
    const i0 = Math.min(...is), i1 = Math.max(...is), j0 = Math.min(...js), j1 = Math.max(...js);
    if (i1 - i0 < 2 || j1 - j0 < 2) continue;
    const H = robustFit(src, dst, src.map(() => 1), 1.5);
    if (!H) continue;
    // Try each 8 x 8 window that touches the lattice, only with a light top left square.
    for (let b = j0 - 7; b <= j1 - 1; b++) for (let a = i0 - 7; a <= i1 - 1; a++) {
      const sign = (a + b) & 1 ? -seed.s : seed.s;     // sign of inner point (1,1) must be +
      if (sign !== 1) continue;
      const c = cornersOf(H, a, b);
      if (!sane(c, img.w, img.h)) continue;
      const score = scoreH(soft, H, a, b);
      if (!best || score > best.score) best = { score, H: computeHomography(c, 8) };
    }
    if (best && best.score > 0.93) break;
  }
  if (!best || best.score < 0.4 || !best.H) return null;
  const R = refineH(img, best.H, 4);
  if (R && sane(cornersOf(R), img.w, img.h)) {
    const s = scoreH(soft, R);
    if (s >= best.score - 0.02) best = { score: s, H: R };
  }
  // A window that is two squares off still scores about 0.75, so a cut-off board must not pass.
  return best.score >= 0.8 ? best : null;
}

/**
 * Finds the board. hint may hold { corners } from an earlier frame, which is tried first.
 * hint { corners, quick: true } says the corners are from the frame just before: a cheaper fix is tried first.
 * Returns { corners, score } with corners TL, TR, BR, BL in frame pixels, or null.
 */
export function findBoard(rgba, width, height, hint) {
  const old = hint && (Array.isArray(hint) ? hint : hint.corners);
  if (old && old.length === 4) {
    for (const quick of hint.quick ? [true, false] : [false]) {
      const corners = refineCorners(rgba, width, height, old, quick);
      const score = checkerScore(rgba, width, height, corners);
      if (score > 0.85 && sane(corners, width, height)) return { corners, score };
    }
  }
  const big = Math.max(width, height), k = Math.max(1, Math.round(big / LOW_SIDE));
  // Second pass at double resolution for a small or distant board.
  for (const [f, r] of k > 1 ? [[k, 4], [k >> 1, 4], [k, 2]] : [[1, 4], [1, 2]]) {
    const hit = findIn(toLuma(rgba, width, height, f), r);
    if (!hit) continue;
    let corners = cornersOf(hit.H).map(([x, y]) => [x * f, y * f]);
    if (f > 1) corners = refineCorners(rgba, width, height, corners);
    return { corners, score: hit.score };
  }
  return null;
}
