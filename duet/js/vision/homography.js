// Homography helpers for the board finder and the grabber. Pure, runs in Node and in the browser.
//
// Coordinates. Image points are continuous pixel coordinates. Pixel (i, j) covers [i, i+1) x [j, j+1), its
// centre is (i + 0.5, j + 0.5). Board coordinates run 0..8 across the files and 0..8 down the ranks as the
// board looks on the screen, (0, 0) is the top-left corner of the board, (8, 8) the bottom-right.
// Corners are always [TL, TR, BR, BL].
//
// A homography is a Float64Array(9), row-major, mapping (x, y, 1) -> (u, v, w), result (u / w, v / w).

/** Solve A x = b in place by Gaussian elimination with partial pivoting. Returns x or null if singular. */
function solveLinear(A, b, n) {
  for (let c = 0; c < n; c++) {
    let p = c;
    let best = Math.abs(A[c * n + c]);
    for (let r = c + 1; r < n; r++) {
      const v = Math.abs(A[r * n + c]);
      if (v > best) { best = v; p = r; }
    }
    if (best < 1e-12) return null;
    if (p !== c) {
      for (let k = c; k < n; k++) { const t = A[c * n + k]; A[c * n + k] = A[p * n + k]; A[p * n + k] = t; }
      const t = b[c]; b[c] = b[p]; b[p] = t;
    }
    const d = 1 / A[c * n + c];
    for (let r = c + 1; r < n; r++) {
      const f = A[r * n + c] * d;
      if (f === 0) continue;
      for (let k = c; k < n; k++) A[r * n + k] -= f * A[c * n + k];
      b[r] -= f * b[c];
    }
  }
  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r * n + k] * x[k];
    x[r] = s / A[r * n + r];
  }
  return x;
}

function normaliser(pts) {
  let cx = 0, cy = 0;
  const n = pts.length;
  for (const p of pts) { cx += p[0]; cy += p[1]; }
  cx /= n; cy /= n;
  let d = 0;
  for (const p of pts) d += Math.hypot(p[0] - cx, p[1] - cy);
  d = d / n || 1;
  const s = Math.SQRT2 / d;
  return { s, cx, cy };
}

/**
 * Least-squares homography from N >= 4 point pairs (src -> dst). Hartley-normalised, h33 fixed to 1.
 * @param {number[][]} src @param {number[][]} dst @param {ArrayLike<number>} [weights]
 * @returns {Float64Array|null}
 */
export function fitHomography(src, dst, weights) {
  const n = src.length;
  if (n < 4 || dst.length !== n) return null;
  const a = normaliser(src);
  const b = normaliser(dst);
  const M = new Float64Array(64);
  const rhs = new Float64Array(8);
  const r1 = new Float64Array(8);
  const r2 = new Float64Array(8);
  for (let i = 0; i < n; i++) {
    const x = (src[i][0] - a.cx) * a.s, y = (src[i][1] - a.cy) * a.s;
    const u = (dst[i][0] - b.cx) * b.s, v = (dst[i][1] - b.cy) * b.s;
    const w = weights ? weights[i] : 1;
    r1[0] = x; r1[1] = y; r1[2] = 1; r1[3] = 0; r1[4] = 0; r1[5] = 0; r1[6] = -u * x; r1[7] = -u * y;
    r2[0] = 0; r2[1] = 0; r2[2] = 0; r2[3] = x; r2[4] = y; r2[5] = 1; r2[6] = -v * x; r2[7] = -v * y;
    for (let p = 0; p < 8; p++) {
      const a1 = r1[p] * w, a2 = r2[p] * w;
      if (a1 !== 0) { for (let q = 0; q < 8; q++) M[p * 8 + q] += a1 * r1[q]; rhs[p] += a1 * u; }
      if (a2 !== 0) { for (let q = 0; q < 8; q++) M[p * 8 + q] += a2 * r2[q]; rhs[p] += a2 * v; }
    }
  }
  const h = solveLinear(M, rhs, 8);
  if (!h) return null;
  // Undo the normalisation. H = Tb^-1 * Hn * Ta
  const Hn = [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  const Ta = [a.s, 0, -a.s * a.cx, 0, a.s, -a.s * a.cy, 0, 0, 1];
  const TbInv = [1 / b.s, 0, b.cx, 0, 1 / b.s, b.cy, 0, 0, 1];
  const H = mul3(TbInv, mul3(Hn, Ta));
  const k = H[8];
  if (Math.abs(k) < 1e-12) return null;
  for (let i = 0; i < 9; i++) H[i] /= k;
  return H;
}

/** Exact homography from four point pairs. */
export function solveHomography(src4, dst4) {
  return fitHomography(src4, dst4);
}

export function mul3(a, b) {
  const o = new Float64Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  return o;
}

export function invert3(m) {
  const a = m[0], b = m[1], c = m[2], d = m[3], e = m[4], f = m[5], g = m[6], h = m[7], i = m[8];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-18) return null;
  const s = 1 / det;
  return new Float64Array([
    A * s, (c * h - b * i) * s, (b * f - c * e) * s,
    B * s, (a * i - c * g) * s, (c * d - a * f) * s,
    C * s, (b * g - a * h) * s, (a * e - b * d) * s,
  ]);
}

/** Apply a homography to a point. */
export function applyH(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

/**
 * Homography from board image pixels to source image pixels.
 * (0, 0) -> TL, (N, 0) -> TR, (N, N) -> BR, (0, N) -> BL. Use N = 8 for board (square) coordinates.
 * @param {number[][]} corners TL, TR, BR, BL in source pixels
 * @param {number} [N]
 */
export function computeHomography(corners, N = 8) {
  return solveHomography([[0, 0], [N, 0], [N, N], [0, N]], corners);
}

/** Homography from the unit square (0..1) to source texture coordinates (0..1), column-major for WebGL. */
export function unitToUvMatrix(corners, width, height) {
  const uv = corners.map((p) => [p[0] / width, p[1] / height]);
  const H = solveHomography([[0, 0], [1, 0], [1, 1], [0, 1]], uv);
  if (!H) return null;
  return new Float32Array([H[0], H[3], H[6], H[1], H[4], H[7], H[2], H[5], H[8]]);
}

function sampleOffsets(taps) {
  const o = [];
  for (let b = 0; b < taps; b++) for (let a = 0; a < taps; a++) o.push([(a + 0.5) / taps - 0.5, (b + 0.5) / taps - 0.5]);
  return o;
}

/**
 * Reference CPU warp. Returns the N x N RGBA board image, row 0 is the top of the board.
 * Output pixel (i, j) is the mean of taps x taps bilinear samples spread over its footprint.
 * This is the image every grabber mode must reproduce.
 * @param {Uint8ClampedArray|Uint8Array} rgba @param {number} w @param {number} h
 * @param {number[][]} corners TL, TR, BR, BL @param {number} [N] @param {{taps?: number}} [opts]
 * @returns {Uint8ClampedArray}
 */
export function warpToBoard(rgba, w, h, corners, N = 128, opts = {}) {
  const taps = opts.taps || 1;
  const out = new Uint8ClampedArray(N * N * 4);
  const H = computeHomography(corners, N);
  if (!H) return out;
  const offs = sampleOffsets(taps);
  const inv = 1 / offs.length;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      let r = 0, g = 0, b = 0;
      for (let t = 0; t < offs.length; t++) {
        const bx = i + 0.5 + offs[t][0], by = j + 0.5 + offs[t][1];
        const ww = H[6] * bx + H[7] * by + H[8];
        let x = (H[0] * bx + H[1] * by + H[2]) / ww - 0.5;
        let y = (H[3] * bx + H[4] * by + H[5]) / ww - 0.5;
        if (x < 0) x = 0; else if (x > w - 1) x = w - 1;
        if (y < 0) y = 0; else if (y > h - 1) y = h - 1;
        let x0 = x | 0, y0 = y | 0;
        if (x0 > w - 2) x0 = Math.max(0, w - 2);
        if (y0 > h - 2) y0 = Math.max(0, h - 2);
        const fx = x - x0, fy = y - y0;
        const p = (y0 * w + x0) * 4, q = p + w * 4;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        r += rgba[p] * w00 + rgba[p + 4] * w10 + rgba[q] * w01 + rgba[q + 4] * w11;
        g += rgba[p + 1] * w00 + rgba[p + 5] * w10 + rgba[q + 1] * w01 + rgba[q + 5] * w11;
        b += rgba[p + 2] * w00 + rgba[p + 6] * w10 + rgba[q + 2] * w01 + rgba[q + 6] * w11;
      }
      const o = (j * N + i) * 4;
      out[o] = r * inv; out[o + 1] = g * inv; out[o + 2] = b * inv; out[o + 3] = 255;
    }
  }
  return out;
}

/**
 * Bounding box of the board in the source image, padded and clamped. Integer pixels.
 * @returns {{x: number, y: number, w: number, h: number}}
 */
export function boardBounds(corners, width, height, pad = 2) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of corners) {
    if (p[0] < x0) x0 = p[0];
    if (p[0] > x1) x1 = p[0];
    if (p[1] < y0) y0 = p[1];
    if (p[1] > y1) y1 = p[1];
  }
  x0 = Math.max(0, Math.floor(x0 - pad)); y0 = Math.max(0, Math.floor(y0 - pad));
  x1 = Math.min(width, Math.ceil(x1 + pad)); y1 = Math.min(height, Math.ceil(y1 + pad));
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/**
 * Lookup table for the 2D-canvas grabber. The source is a crop of the camera frame (box, in camera pixels)
 * that was drawn scaled to cw x ch. For every output pixel and tap the table holds the index of the top-left
 * source pixel and four 8-bit bilinear weights that sum to 256.
 * @returns {{idx: Uint32Array, wts: Uint16Array, taps: number, N: number, cw: number, ch: number}}
 */
export function buildWarpLUT(corners, box, cw, ch, N = 128, taps = 1) {
  const H = computeHomography(corners, N);
  const offs = sampleOffsets(taps);
  const T = offs.length;
  const idx = new Uint32Array(N * N * T);
  const wts = new Uint16Array(N * N * T * 4);
  const sx = cw / box.w, sy = ch / box.h;
  let k = 0;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      for (let t = 0; t < T; t++, k++) {
        const bx = i + 0.5 + offs[t][0], by = j + 0.5 + offs[t][1];
        const ww = H[6] * bx + H[7] * by + H[8];
        let x = ((H[0] * bx + H[1] * by + H[2]) / ww - box.x) * sx - 0.5;
        let y = ((H[3] * bx + H[4] * by + H[5]) / ww - box.y) * sy - 0.5;
        if (x < 0) x = 0; else if (x > cw - 1) x = cw - 1;
        if (y < 0) y = 0; else if (y > ch - 1) y = ch - 1;
        let x0 = x | 0, y0 = y | 0;
        if (x0 > cw - 2) x0 = Math.max(0, cw - 2);
        if (y0 > ch - 2) y0 = Math.max(0, ch - 2);
        const fx = x - x0, fy = y - y0;
        idx[k] = (y0 * cw + x0) * 4;
        let w10 = Math.round(fx * (1 - fy) * 256), w01 = Math.round((1 - fx) * fy * 256), w11 = Math.round(fx * fy * 256);
        let w00 = 256 - w10 - w01 - w11;
        if (w00 < 0) { // three weights rounded up, take the excess off the largest
          if (w11 >= w10 && w11 >= w01) w11 += w00; else if (w10 >= w01) w10 += w00; else w01 += w00;
          w00 = 0;
        }
        wts[k * 4] = w00; wts[k * 4 + 1] = w10; wts[k * 4 + 2] = w01; wts[k * 4 + 3] = w11;
      }
    }
  }
  return { idx, wts, taps: T, N, cw, ch };
}

/** Apply a table from buildWarpLUT. src is the cw x ch RGBA crop. Writes into out (N * N * 4). */
export function applyWarpLUT(lut, src, out) {
  const { idx, wts, taps, N, cw } = lut;
  const row = cw * 4;
  const n = N * N;
  if (taps === 1) {
    for (let k = 0, o = 0, wk = 0; k < n; k++, o += 4, wk += 4) {
      const p = idx[k], q = p + row;
      const a = wts[wk], b = wts[wk + 1], c = wts[wk + 2], d = wts[wk + 3];
      out[o] = (src[p] * a + src[p + 4] * b + src[q] * c + src[q + 4] * d + 128) >> 8;
      out[o + 1] = (src[p + 1] * a + src[p + 5] * b + src[q + 1] * c + src[q + 5] * d + 128) >> 8;
      out[o + 2] = (src[p + 2] * a + src[p + 6] * b + src[q + 2] * c + src[q + 6] * d + 128) >> 8;
      out[o + 3] = 255;
    }
    return out;
  }
  const div = 1 / (256 * taps);
  for (let k = 0, o = 0, e = 0; k < n; k++, o += 4) {
    let r = 0, g = 0, bl = 0;
    for (let t = 0; t < taps; t++, e++) {
      const p = idx[e], q = p + row, wk = e * 4;
      const a = wts[wk], b = wts[wk + 1], c = wts[wk + 2], d = wts[wk + 3];
      r += src[p] * a + src[p + 4] * b + src[q] * c + src[q + 4] * d;
      g += src[p + 1] * a + src[p + 5] * b + src[q + 1] * c + src[q + 5] * d;
      bl += src[p + 2] * a + src[p + 6] * b + src[q + 2] * c + src[q + 6] * d;
    }
    out[o] = r * div + 0.5; out[o + 1] = g * div + 0.5; out[o + 2] = bl * div + 0.5; out[o + 3] = 255;
  }
  return out;
}

/** Signed area of a polygon (positive when the points run clockwise on a y-down screen). */
export function quadArea(c) {
  let a = 0;
  for (let i = 0; i < c.length; i++) {
    const p = c[i], q = c[(i + 1) % c.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

/** True when the four points form a convex quad with a non-trivial area. */
export function isConvexQuad(c, minArea = 16) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = c[i], b = c[(i + 1) % 4], d = c[(i + 2) % 4];
    const cr = (b[0] - a[0]) * (d[1] - b[1]) - (b[1] - a[1]) * (d[0] - b[0]);
    if (cr === 0) return false;
    const s = cr > 0 ? 1 : -1;
    if (sign === 0) sign = s; else if (s !== sign) return false;
  }
  return Math.abs(quadArea(c)) >= minArea;
}

/**
 * Put four points in the order TL, TR, BR, BL as the quad looks upright in the image.
 * Works for any input order. Used after the user drags corners, and by the finder.
 */
export function orderCorners(pts) {
  let cx = 0, cy = 0;
  for (const p of pts) { cx += p[0]; cy += p[1]; }
  cx /= 4; cy /= 4;
  // Clockwise on a y-down screen is increasing atan2.
  const s = pts.map((p) => [p[0], p[1]]).sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let best = 0, bestScore = -Infinity;
  for (let r = 0; r < 4; r++) {
    const tl = s[r], tr = s[(r + 1) % 4], br = s[(r + 2) % 4], bl = s[(r + 3) % 4];
    // The top edge should point right, the left edge should point down.
    const score = (tr[0] - tl[0]) + (br[0] - bl[0]) + (bl[1] - tl[1]) + (br[1] - tr[1]);
    if (score > bestScore) { bestScore = score; best = r; }
  }
  return [s[best], s[(best + 1) % 4], s[(best + 2) % 4], s[(best + 3) % 4]];
}

/** Index of the corner handle under (x, y), or -1. Picks the nearest corner within the radius. */
export function hitTestCorner(corners, x, y, radius = 24) {
  let best = -1, bd = radius * radius;
  for (let i = 0; i < corners.length; i++) {
    const d = (corners[i][0] - x) ** 2 + (corners[i][1] - y) ** 2;
    if (d <= bd) { bd = d; best = i; }
  }
  return best;
}

/** True when (x, y) lies inside the quad. */
export function pointInQuad(corners, x, y) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = corners[i], b = corners[(i + 1) % 4];
    const cr = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
    if (cr === 0) continue;
    const s = cr > 0 ? 1 : -1;
    if (sign === 0) sign = s; else if (s !== sign) return false;
  }
  return true;
}

/**
 * Move one corner while the user drags it. Returns new corners (same order, not re-sorted) or the old ones
 * if the move would make the quad concave or tiny. Call orderCorners when the drag ends.
 */
export function moveCorner(corners, index, x, y, width = Infinity, height = Infinity) {
  const next = corners.map((p) => [p[0], p[1]]);
  next[index] = [Math.min(Math.max(x, 0), width), Math.min(Math.max(y, 0), height)];
  return isConvexQuad(next, 64) ? next : corners;
}

/** A starting quad for the manual fallback. A centred square that covers `frac` of the short side. */
export function defaultCorners(width, height, frac = 0.6) {
  const s = Math.min(width, height) * frac / 2;
  const cx = width / 2, cy = height / 2;
  return [[cx - s, cy - s], [cx + s, cy - s], [cx + s, cy + s], [cx - s, cy + s]];
}

/** Scale corners between two frame sizes (for example from the 480 px finder frame to the camera frame). */
export function scaleCorners(corners, sx, sy = sx) {
  return corners.map((p) => [p[0] * sx, p[1] * sy]);
}

/** Which board square (sx 0..7, sy 0..7) an image point falls on, or null when it is off the board. */
export function imageToSquare(corners, x, y) {
  const H = computeHomography(corners, 8);
  const inv = H && invert3(H);
  if (!inv) return null;
  const [bx, by] = applyH(inv, x, y);
  if (bx < 0 || by < 0 || bx >= 8 || by >= 8) return null;
  return { sx: Math.floor(bx), sy: Math.floor(by) };
}

/**
 * Largest corner distance between two corner sets, in units of one board square (measured with `truth`).
 * Used by the tests. Both sets must be in the same order.
 */
export function cornerErrorSquares(found, truth) {
  const H = computeHomography(truth, 8);
  const inv = H && invert3(H);
  if (!inv) return Infinity;
  const ideal = [[0, 0], [8, 0], [8, 8], [0, 8]];
  let worst = 0;
  for (let i = 0; i < 4; i++) {
    const [bx, by] = applyH(inv, found[i][0], found[i][1]);
    const d = Math.hypot(bx - ideal[i][0], by - ideal[i][1]);
    if (d > worst) worst = d;
  }
  return worst;
}
