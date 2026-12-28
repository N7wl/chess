// Follows the four board corners from one camera frame to the next. Pure logic, no DOM.
//
// The full board search (finder.js) costs many milliseconds. A hand moves the board only a few pixels between two
// frames, so here the old corners (or the corners predicted from the last motion) are only nudged into place:
// near every inner grid point the two square edges that cross there are measured along four very short scan
// lines, and a homography is fitted through the 49 measured points. That is about 1800 pixel reads instead of the
// tens of thousands of the full fix, and it works straight on the small picture of the board region that the
// grabber reads anyway (the "band"), so no second picture of the frame is needed.
//
// A band is { data, width, height, x, y, kx, ky }: RGBA pixels of the camera region that starts at camera pixel
// (x, y), kx and ky band pixels per camera pixel. Corners are TL, TR, BR, BL in camera pixels, as everywhere.
// The top left square of a board on the screen is light, for both orientations. That gives every edge its sign,
// so a board that is off by a whole square, or no board at all, is not followed.

const MIN_STEP = 14;       // brightness step of a square edge that counts, out of 255
// The scan lines cross the grid lines this far from the grid point, in squares, and reach at most REACH squares to
// each side. That keeps them in the corners of the squares, where no piece set draws anything: a big piece that
// comes close to the middle of a square edge has an edge of its own, stronger than the edge of the square.
const NEAR = 0.13;
const REACH = 0.2;

// ---- small homography helpers, no allocation ----

// (u, v) in 0..8 to the quad, closed form. out is a Float64Array(9), row-major.
function quadH(c, out) {
  const x0 = c[0], y0 = c[1], x1 = c[2], y1 = c[3], x2 = c[4], y2 = c[5], x3 = c[6], y3 = c[7];
  const dx1 = x1 - x2, dx2 = x3 - x2, sx = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, sy = y0 - y1 + y2 - y3;
  const det = dx1 * dy2 - dx2 * dy1;
  if (!(Math.abs(det) > 1e-9)) return false;
  const g = (sx * dy2 - dx2 * sy) / det, h = (dx1 * sy - sx * dy1) / det;
  out[0] = (x1 - x0 + g * x1) / 8; out[1] = (x3 - x0 + h * x3) / 8; out[2] = x0;
  out[3] = (y1 - y0 + g * y1) / 8; out[4] = (y3 - y0 + h * y3) / 8; out[5] = y0;
  out[6] = g / 8; out[7] = h / 8; out[8] = 1;
  return true;
}

// Weighted least squares homography through n points, (su, sv) -> (dx, dy). Solves the 8 x 8 normal equations
// in place. Returns false when the points do not carry one.
function fitH(su, sv, dx, dy, w, n, A, b, out) {
  let mu = 0, mv = 0, mx = 0, my = 0, sw = 0;
  for (let i = 0; i < n; i++) { const q = w[i]; mu += q * su[i]; mv += q * sv[i]; mx += q * dx[i]; my += q * dy[i]; sw += q; }
  if (!(sw > 0)) return false;
  mu /= sw; mv /= sw; mx /= sw; my /= sw;
  let ds = 0, dd = 0;
  for (let i = 0; i < n; i++) { const q = w[i]; ds += q * (Math.abs(su[i] - mu) + Math.abs(sv[i] - mv)); dd += q * (Math.abs(dx[i] - mx) + Math.abs(dy[i] - my)); }
  ds = ds / sw || 1; dd = dd / sw || 1;
  A.fill(0); b.fill(0);
  for (let i = 0; i < n; i++) {
    const q = w[i];
    if (!q) continue;
    const u = (su[i] - mu) / ds, v = (sv[i] - mv) / ds, x = (dx[i] - mx) / dd, y = (dy[i] - my) / dd;
    // rows [u v 1 0 0 0 -ux -vx] = x and [0 0 0 u v 1 -uy -vy] = y
    const r0 = [u, v, 1, 0, 0, 0, -u * x, -v * x], r1 = [0, 0, 0, u, v, 1, -u * y, -v * y];
    for (let a = 0; a < 8; a++) {
      const p = r0[a], s = r1[a];
      if (p) { for (let c = a; c < 8; c++) A[a * 8 + c] += q * p * r0[c]; b[a] += q * p * x; }
      if (s) { for (let c = a; c < 8; c++) A[a * 8 + c] += q * s * r1[c]; b[a] += q * s * y; }
    }
  }
  for (let a = 1; a < 8; a++) for (let c = 0; c < a; c++) A[a * 8 + c] = A[c * 8 + a];
  // Gauss with pivoting
  for (let c = 0; c < 8; c++) {
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r * 8 + c]) > Math.abs(A[p * 8 + c])) p = r;
    if (Math.abs(A[p * 8 + c]) < 1e-12) return false;
    if (p !== c) { for (let k = 0; k < 8; k++) { const t = A[c * 8 + k]; A[c * 8 + k] = A[p * 8 + k]; A[p * 8 + k] = t; } const t = b[c]; b[c] = b[p]; b[p] = t; }
    for (let r = c + 1; r < 8; r++) {
      const f = A[r * 8 + c] / A[c * 8 + c];
      if (!f) continue;
      for (let k = c; k < 8; k++) A[r * 8 + k] -= f * A[c * 8 + k];
      b[r] -= f * b[c];
    }
  }
  for (let r = 7; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < 8; k++) s -= A[r * 8 + k] * b[k];
    b[r] = s / A[r * 8 + r];
  }
  // undo the normalisation: H = Td^-1 * h * Ts
  const h0 = b[0], h1 = b[1], h2 = b[2], h3 = b[3], h4 = b[4], h5 = b[5], h6 = b[6], h7 = b[7];
  const a0 = h0 / ds, a1 = h1 / ds, a2 = h2 - (h0 * mu + h1 * mv) / ds;
  const a3 = h3 / ds, a4 = h4 / ds, a5 = h5 - (h3 * mu + h4 * mv) / ds;
  const a6 = h6 / ds, a7 = h7 / ds, a8 = 1 - (h6 * mu + h7 * mv) / ds;
  if (Math.abs(a8) < 1e-9) return false;
  out[0] = (dd * a0 + mx * a6) / a8; out[1] = (dd * a1 + mx * a7) / a8; out[2] = (dd * a2 + mx * a8) / a8;
  out[3] = (dd * a3 + my * a6) / a8; out[4] = (dd * a4 + my * a7) / a8; out[5] = (dd * a5 + my * a8) / a8;
  out[6] = a6 / a8; out[7] = a7 / a8; out[8] = 1;
  return true;
}

/**
 * createFollower() -> { follow(band, corners, opts?), signature(band, corners), moved(band) }
 * One follower keeps its scratch buffers, so a call allocates next to nothing.
 */
export function createFollower({ minPoints = 24, maxResidual = 0.9 } = {}) {
  const H = new Float64Array(9), F = new Float64Array(9), A = new Float64Array(64), b = new Float64Array(8);
  const cb = new Float64Array(8);
  const gx = new Float64Array(81), gy = new Float64Array(81);          // the 9 x 9 grid points in band pixels
  const su = new Float64Array(49), sv = new Float64Array(49), px = new Float64Array(49), py = new Float64Array(49), wt = new Float64Array(49), w0 = new Float64Array(49);
  const line = new Float64Array(64);
  // the signature: where to read, and what was read when the corners were last checked
  const sigAt = new Int32Array(112), sigRef = new Int16Array(112);
  let sigN = 0, sigW = 0, sigH = 0, sigX = 0, sigY = 0;
  let data = null, W = 0, Hh = 0;

  // brightness at a continuous band position, bilinear. The caller keeps the position inside the band.
  function lum(x, y) {
    x -= 0.5; y -= 0.5;
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = (y0 * W + x0) * 4, j = i + W * 4;
    const a = data[i] + 2 * data[i + 1] + data[i + 2], c = data[i + 4] + 2 * data[i + 5] + data[i + 6];
    const d = data[j] + 2 * data[j + 1] + data[j + 2], e = data[j + 4] + 2 * data[j + 5] + data[j + 6];
    return ((a + (c - a) * fx) * (1 - fy) + (d + (e - d) * fx) * fy) * 0.25;
  }

  // Where the edge crosses a scan line: the line runs from (x, y) - half * (ex, ey) to + half * (ex, ey), one
  // band pixel per step. sign is +1 when the brightness must rise along the line. Returns the offset of the edge
  // from the middle in band pixels, or NaN. The strength of the step is left in scanStep, and scanEdge says
  // that the edge sits at the end of the line (it may really be outside).
  let scanStep = 0, scanEdge = false;
  function scan(x, y, ex, ey, half, sign) {
    const n = 2 * half + 1;
    const xa = x - half * ex, ya = y - half * ey, xb = x + half * ex, yb = y + half * ey;
    if (!(xa >= 1 && ya >= 1 && xb >= 1 && yb >= 1 && xa < W - 1 && ya < Hh - 1 && xb < W - 1 && yb < Hh - 1)) { scanStep = 0; return NaN; }
    for (let k = 0; k < n; k++) line[k] = lum(xa + k * ex, ya + k * ey);
    let max = 0, at = 0;
    for (let k = 0; k < n - 1; k++) { const g = sign * (line[k + 1] - line[k]); line[k] = g; if (g > max) { max = g; at = k; } }
    // the whole step across the line must be a real square edge, and it must go the right way
    scanStep = sign * (lum(xb, yb) - lum(xa, ya));
    if (!(max > 2) || scanStep < MIN_STEP) return NaN;
    // Of the steep places the one nearest to the middle is the square edge: the board was aimed at, so its edge is
    // close, and whatever else is steep (the rim of a piece) is further out.
    // (when the steepest place is at the very end of the line the edge may lie outside, then nothing is second-guessed)
    const mid = half - 0.5;
    for (let k = at > 0 && at < n - 2 ? 0 : n; k < n - 1; k++) {
      if (line[k] >= 0.5 * max && Math.abs(k - mid) < Math.abs(at - mid) && (k === 0 || line[k] >= line[k - 1]) && (k === n - 2 || line[k] >= line[k + 1])) at = k;
    }
    max = line[at];
    // centre of the steepest part: the peak and what hangs on to it
    const floor = 0.3 * max;
    let lo = at, hi = at;
    while (lo > 0 && line[lo - 1] > floor) lo--;
    while (hi < n - 2 && line[hi + 1] > floor) hi++;
    let s = 0, m = 0;
    for (let k = lo; k <= hi; k++) { const g = line[k] - floor; s += g; m += g * (k + 0.5); }
    scanEdge = lo === 0 || hi === n - 2;
    return m / s - half;
  }

  /**
   * corners: where the board is expected in this frame, in camera pixels. half: how far the edges may have moved
   * from there, in band pixels. Returns { corners, points, residual, shift } with the measured corners in camera
   * pixels, or null when the board is not there (too few edges, edges at the end of their scan lines, a bad fit).
   */
  function follow(band, corners, opts) {
    let r = once(band, corners, opts);
    // A big step is measured a second time from where it led: an edge near the end of its scan line is not
    // measured well, from the new place it sits in the middle.
    if (r && r.shift > 2.5 * Math.max(1 / band.kx, 1 / band.ky)) {
      const again = once(band, r.corners, opts);
      // Nothing measured from there means the step led one square too far (half of the lines still fit by chance).
      if (!again) return null;
      again.shift = Math.max(...again.corners.map((c, i) => Math.max(Math.abs(c[0] - corners[i][0]), Math.abs(c[1] - corners[i][1]))));
      r = again;
    }
    return r;
  }
  function once(band, corners, { half = 5 } = {}) {
    data = band.data; W = band.width; Hh = band.height;
    const { x: bx, y: by, kx, ky } = band;
    for (let i = 0; i < 4; i++) { cb[i * 2] = (corners[i][0] - bx) * kx; cb[i * 2 + 1] = (corners[i][1] - by) * ky; }
    if (!quadH(cb, H)) return null;
    for (let j = 0, k = 0; j <= 8; j++) for (let i = 0; i <= 8; i++, k++) {
      const q = H[6] * i + H[7] * j + 1;
      gx[k] = (H[0] * i + H[1] * j + H[2]) / q; gy[k] = (H[3] * i + H[4] * j + H[5]) / q;
    }
    let n = 0, atEnd = 0, top = 0;
    for (let j = 1; j < 8; j++) for (let i = 1; i < 8; i++) {
      const k = j * 9 + i, x = gx[k], y = gy[k];
      // one square along the files and along the ranks, here
      const ux = (gx[k + 1] - gx[k - 1]) / 2, uy = (gy[k + 1] - gy[k - 1]) / 2, vx = (gx[k + 9] - gx[k - 9]) / 2, vy = (gy[k + 9] - gy[k - 9]) / 2;
      const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
      if (!(lu > 6 && lv > 6)) continue;
      const eux = ux / lu, euy = uy / lu, evx = vx / lv, evy = vy / lv;
      const reach = Math.max(2, Math.min(half, Math.floor((half > 8 ? 0.3 : REACH) * Math.min(lu, lv))));
      // light squares have an even (file + rank). Left of this point and above it sits square (i - 1, j - 1).
      const s = (i + j) & 1 ? 1 : -1;
      // the edge between two files, crossed a little above and a little below the grid point
      let a = 0, na = 0, sa = 0, b2 = 0, nb = 0, sb = 0, end = false;
      let d = scan(x - NEAR * vx, y - NEAR * vy, eux, euy, reach, s);
      if (d === d) { a += d; na++; sa += scanStep; end = end || scanEdge; }
      d = scan(x + NEAR * vx, y + NEAR * vy, eux, euy, reach, -s);
      if (d === d) { a += d; na++; sa += scanStep; end = end || scanEdge; }
      // the edge between two ranks, crossed a little left and a little right of it
      d = scan(x - NEAR * ux, y - NEAR * uy, evx, evy, reach, s);
      if (d === d) { b2 += d; nb++; sb += scanStep; end = end || scanEdge; }
      d = scan(x + NEAR * ux, y + NEAR * uy, evx, evy, reach, -s);
      if (d === d) { b2 += d; nb++; sb += scanStep; end = end || scanEdge; }
      if (!na || !nb) continue;
      if (end) atEnd++;
      a /= na; b2 /= nb;
      su[n] = i; sv[n] = j;
      px[n] = x + a * eux + b2 * evx; py[n] = y + a * euy + b2 * evy;
      // a point measured on all four lines counts in full, one with a line missing (a piece, a cursor) for less
      const q = Math.min(sa / na, sb / nb) * (na + nb === 4 ? 1 : 0.5) * (end ? 0.5 : 1);
      w0[n] = q;
      if (q > top) top = q;
      n++;
    }
    if (n < minPoints || atEnd > n / 2) return null;
    for (let i = 0; i < n; i++) wt[i] = w0[i] = Math.min(1, w0[i] / (0.6 * top));
    // two rounds: the second one listens less to points that do not fit (an edge of a piece instead of a square)
    let res = 0;
    for (let round = 0; round < 2; round++) {
      if (!fitH(su, sv, px, py, wt, n, A, b, F)) return null;
      let sum = 0, sw = 0;
      for (let i = 0; i < n; i++) {
        const q = F[6] * su[i] + F[7] * sv[i] + 1;
        const ex = (F[0] * su[i] + F[1] * sv[i] + F[2]) / q - px[i], ey = (F[3] * su[i] + F[4] * sv[i] + F[5]) / q - py[i];
        const e2 = ex * ex + ey * ey;
        if (round === 0) { const r = e2 / 0.36; wt[i] = w0[i] / (1 + r * r); }
        else { sum += wt[i] * e2; sw += wt[i]; }
      }
      if (round === 1) res = Math.sqrt(sum / (sw || 1));
    }
    if (!(res <= maxResidual)) return null;
    const out = [];
    let shift = 0;
    for (const [u, v] of [[0, 0], [8, 0], [8, 8], [0, 8]]) {
      const q = F[6] * u + F[7] * v + 1;
      const x = (F[0] * u + F[1] * v + F[2]) / q / kx + bx, y = (F[3] * u + F[4] * v + F[5]) / q / ky + by;
      const c = corners[out.length];
      shift = Math.max(shift, Math.abs(x - c[0]), Math.abs(y - c[1]));
      out.push([x, y]);
    }
    // a board keeps its shape from one frame to the next: all sides of a sane length and the same way round
    const side = (p, q) => Math.hypot(out[p][0] - out[q][0], out[p][1] - out[q][1]);
    const s0 = side(0, 1), s1 = side(1, 2), s2 = side(2, 3), s3 = side(3, 0), lo = Math.min(s0, s1, s2, s3), hi = Math.max(s0, s1, s2, s3);
    if (!(lo > 16 && hi < 2.5 * lo)) return null;
    return { corners: out, points: n, residual: res, shift };
  }

  /**
   * Remembers what the picture looks like on the grid lines for these corners: one reading in the middle of each
   * inner square edge, where the brightness changes most when the picture shifts by a fraction of a pixel.
   */
  function signature(band, corners) {
    data = band.data; W = band.width; Hh = band.height;
    const { x: bx, y: by, kx, ky } = band;
    for (let i = 0; i < 4; i++) { cb[i * 2] = (corners[i][0] - bx) * kx; cb[i * 2 + 1] = (corners[i][1] - by) * ky; }
    sigN = 0; sigW = W; sigH = Hh; sigX = bx; sigY = by;
    if (!quadH(cb, H)) return false;
    const add = (u, v) => {
      const q = H[6] * u + H[7] * v + 1, x = Math.floor((H[0] * u + H[1] * v + H[2]) / q), y = Math.floor((H[3] * u + H[4] * v + H[5]) / q);
      if (x < 0 || y < 0 || x >= W || y >= Hh) return;
      const at = (y * W + x) * 4;
      sigAt[sigN] = at; sigRef[sigN++] = data[at] + 2 * data[at + 1] + data[at + 2];
    };
    for (let i = 1; i < 8; i++) for (let j = 0; j < 8; j++) { add(i, j + 0.5); add(j + 0.5, i); }
    return sigN > 60;
  }

  /**
   * True when the picture moved against the remembered signature, or when there is nothing to compare with.
   * A move on the board changes the readings around one or two squares. A camera that moved changes them
   * everywhere, so only a change in many places counts. The band must be the same region and size as before.
   */
  function moved(band, { step = 36, share = 0.1 } = {}) {
    if (!sigN || band.width !== sigW || band.height !== sigH || band.x !== sigX || band.y !== sigY) return true;
    const d = band.data;
    let n = 0, sum = 0;
    for (let i = 0; i < sigN; i++) sum += d[sigAt[i]] + 2 * d[sigAt[i] + 1] + d[sigAt[i] + 2] - sigRef[i];
    const drift = sum / sigN;      // the whole picture a little brighter or darker (exposure, flicker) is not motion
    for (let i = 0; i < sigN; i++) {
      const v = d[sigAt[i]] + 2 * d[sigAt[i] + 1] + d[sigAt[i] + 2] - sigRef[i] - drift;
      if (v > step || v < -step) n++;
    }
    return n > share * sigN;
  }

  return { follow, signature, moved, forget() { sigN = 0; } };
}
