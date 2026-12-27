// Start position test for the move tracker. No colours and no piece shapes are assumed.
//
// A square "holds a piece" when the pixels in its middle differ from each other. The cell means of the fast path are too
// coarse for that: a white piece on a light square moves them by about 3 %, which is the size of a coordinate label or of
// moire. So this test looks at the pixels themselves:
//   - the pixel variance inside a window in the middle of the square (the labels sit in the corners, outside of it),
//   - after a brightness ramp was taken out (the soft edge of a reflection is a ramp, a piece is not),
//   - divided by the squared difference between neighbouring light and dark squares (so a dim screen, a vignette and
//     stray light do not change the number much).
// Start position: 32 such squares in the two outer rows at the top and at the bottom, 32 flat ones in between, a
// checkerboard in the middle rows and eight look-alikes in each pawn row.
// It runs only while the tracker searches (and when many squares change at once), never on the fast path.
import { K } from './tracker-features.js';

export function createStartDetector(ex, debug) {
  const N = ex.N, S = ex.S;
  // the window: the middle of the square without its four corners (labels sit in corners, and the warp may be off by a
  // tenth of a square)
  const X0 = Math.round(S * 0.19), X1 = S - X0, Y0 = X0, Y1 = S - Math.round(S * 0.125), CUT = Math.round(S * 0.19);
  const offs = [], dxs = [], dys = [];
  const xm = (X0 + X1 - 1) / 2, ym = (Y0 + Y1 - 1) / 2;
  let vx = 0, vy = 0;
  for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) {
    if ((x < X0 + CUT || x >= X1 - CUT) && (y < Y0 + CUT || y >= Y1 - CUT)) continue;
    offs.push(y * N + x); dxs.push(x - xm); dys.push(y - ym);
    vx += (x - xm) * (x - xm); vy += (y - ym) * (y - ym);
  }
  const nPix = offs.length, OFF = Int32Array.from(offs), DX = Float32Array.from(dxs), DY = Float32Array.from(dys);
  // the four corners of the square, where no piece reaches: burnt there means glare (a white piece is clipped too, but
  // only where it stands)
  const cOff = [];
  {
    const e = Math.max(1, Math.round(S / 16)), c = 3 * e;
    for (let y = e; y < S - e; y++) for (let x = e; x < S - e; x++) if ((x < e + c || x >= S - e - c) && (y < e + c || y >= S - e - c)) cOff.push(y * N + x);
  }
  const COFF = Int32Array.from(cOff);

  const rv = new Float32Array(64), mean = new Float32Array(64 * 3), lumW = new Float32Array(64), burnt = new Float32Array(64);
  const c2 = new Float32Array(64), ns = new Float32Array(64), lit = new Uint8Array(64), sortBuf = new Float32Array(32);
  const skip = new Uint8Array(64);
  const nf = new Float32Array(64 * K), cstruct = new Float32Array(64), meanE = new Float32Array(2 * K), cnt = new Int32Array(2);
  const colOf = new Uint8Array(64);
  for (let s = 0; s < 64; s++) colOf[s] = ((s & 7) + (s >> 3)) & 1;
  const out = { check, measure, skip, ns, lit, orientation: 'white', why: '' };

  /** Pixel statistics of every square. img holds N*N pixels with `stride` values each (3 = RGB floats, 4 = RGBA bytes). */
  function measure(img, stride) {
    for (let s = 0; s < 64; s++) {
      const bx0 = (s & 7) * S, by0 = (s >> 3) * S;
      let tot = 0, hot = 0, l = 0;
      const base = (by0 * N + bx0) * stride;
      for (let c = 0; c < 3; c++) {
        let m = 0, q = 0, bx = 0, by = 0;
        for (let k = 0; k < nPix; k++) { const v = img[base + OFF[k] * stride + c]; m += v; q += v * v; bx += DX[k] * v; by += DY[k] * v; }
        m /= nPix; mean[s * 3 + c] = m; l += c === 1 ? 2 * m : m;
        tot += q / nPix - m * m - (bx * bx / vx + by * by / vy) / nPix;
      }
      for (let k = 0; k < COFF.length; k++) { const i = base + COFF[k] * stride; if (img[i] > 251.5 && img[i + 1] > 251.5 && img[i + 2] > 251.5) hot++; }
      rv[s] = tot > 0 ? tot / 3 : 0; burnt[s] = hot / COFF.length; lumW[s] = l / 4;
    }
  }
  const d2 = (a, b) => { const x = mean[a * 3] - mean[b * 3], y = mean[a * 3 + 1] - mean[b * 3 + 1], z = mean[a * 3 + 2] - mean[b * 3 + 2]; return (x * x + y * y + z * z) / 3; };
  function quantile(from, to, q, useSkip) {
    let n = 0;
    for (let s = from; s < to; s++) if (!useSkip || !skip[s]) sortBuf[n++] = ns[s];
    if (!n) return 0;
    const a = sortBuf.subarray(0, n); a.sort();
    return a[Math.min(n - 1, Math.floor(n * q))];
  }
  const fail = (m) => { out.why = m; if (debug) debug('start: ' + m); return false; };

  /**
   * Does the picture show a start position? Fills `skip` (squares that cannot be seen and are taken on trust) and
   * `orientation`.
   * @param img    pixels, see measure
   * @param stride 3 or 4
   * @param raw    the 27 cell features of every square for the same picture (tracker-features.js)
   * @param sat    burnt-out share per square from the extractor
   * @param mustSee optional Uint8Array(64): squares that may not be taken on trust
   */
  function check(img, stride, raw, sat, mustSee) {
    measure(img, stride);
    // contrast between neighbouring squares of the four middle rows, handed on to the outer rows column by column
    for (let s = 16; s < 48; s++) {
      const sx = s & 7, sy = s >> 3; let c = 0, k = 0;
      if (sx > 0) { c += d2(s, s - 1); k++; }
      if (sx < 7) { c += d2(s, s + 1); k++; }
      if (sy > 2) { c += d2(s, s - 8); k++; }
      if (sy < 5) { c += d2(s, s + 8); k++; }
      c2[s] = c / k;
    }
    for (let s = 0; s < 16; s++) c2[s] = c2[16 + (s & 7)];
    for (let s = 48; s < 64; s++) c2[s] = c2[40 + (s & 7)];
    for (let s = 0; s < 64; s++) ns[s] = rv[s] / (c2[s] + 4);
    // brightness of the empty light and dark squares (medians over the middle rows)
    let nl = 0, nd = 0;
    for (let s = 16; s < 48; s++) if (!colOf[s]) sortBuf[nl++] = lumW[s];
    let a = sortBuf.subarray(0, nl); a.sort(); const m0 = a[nl >> 1];
    for (let s = 16; s < 48; s++) if (colOf[s]) sortBuf[nd++] = lumW[s];
    a = sortBuf.subarray(0, nd); a.sort(); const m1 = a[nd >> 1];
    const con = Math.abs(m0 - m1);
    if (con < 6 || con < 0.04 * (m0 + m1)) return fail('no checkerboard contrast');
    // squares under a reflection: burnt out, or (middle rows) clearly brighter than the other squares of their colour
    lit.fill(0); skip.fill(0);
    for (let s = 0; s < 64; s++) {
      if (sat[s] >= 0.3 || burnt[s] >= 0.5) { lit[s] = 2; continue; }
      if (s >= 16 && s < 48 && lumW[s] - (colOf[s] ? m1 : m0) > 0.25 * con) lit[s] = 1;
    }
    const nearLit = (s) => {
      const sx = s & 7, sy = s >> 3;
      for (let y = sy - 2 < 0 ? 0 : sy - 2; y <= (sy + 2 > 7 ? 7 : sy + 2); y++) for (let x = sx - 2 < 0 ? 0 : sx - 2; x <= (sx + 2 > 7 ? 7 : sx + 2); x++) if (lit[y * 8 + x]) return true;
      return false;
    };
    // flat level: three quarters up the middle rows (moire and noise set it), a piece must stand clear of it
    for (let s = 16; s < 48; s++) if (lit[s] === 2) skip[s] = 1;
    const flat = quantile(16, 48, 0.75, true), limit = Math.max(2 * flat, 0.004);
    let odd = 0, hidden = 0;
    for (let s = 16; s < 48; s++) {
      if (skip[s]) { hidden++; continue; }
      if (ns[s] > limit) { skip[s] = 1; if (nearLit(s)) hidden++; else odd++; }
    }
    if (odd > 1) return fail('pieces in the middle rows (' + odd + '), flat ' + (flat * 1e3).toFixed(2));
    if (hidden > 12) return fail('too much of the middle is hidden');
    let bad = 0;
    for (let s = 0; s < 64; s++) {
      if (s >= 16 && s < 48) continue;
      if (lit[s] === 2) { skip[s] = 1; bad++; continue; }
      if (ns[s] < limit) {
        // washed out by a reflection: still more than an empty square shows, or nothing can be said
        if (!nearLit(s) || ns[s] < Math.max(1.5 * flat, 0.0012)) return fail('square ' + s + ' of the outer rows looks empty ' + (ns[s] * 1e3).toFixed(2) + ' limit ' + (limit * 1e3).toFixed(2));
        skip[s] = 1; bad++;
      }
    }
    if (bad > 8) return fail('too much of the outer rows is hidden');
    // squares the caller must see for itself (a tracker that follows a game asks: is this really a new game?): none of
    // them may be taken on trust
    if (mustSee) for (let s = 0; s < 64; s++) if (mustSee[s] && skip[s]) return fail('square ' + s + ' must be seen and is not');
    // the middle rows are a checkerboard: squares of one colour look alike, the two colours differ
    for (let s = 0, o = 0; s < 64; s++, o += K) {
      let m0_ = 0, m1_ = 0, m2_ = 0;
      for (let i = 0; i < K; i += 3) { m0_ += raw[o + i]; m1_ += raw[o + i + 1]; m2_ += raw[o + i + 2]; }
      const l = (m0_ + 2 * m1_ + m2_) / 36, inv = 1 / (l > 2 ? l : 2);
      m0_ /= 9; m1_ /= 9; m2_ /= 9;
      let sum = 0, worst = 0;
      for (let i = 0; i < K; i += 3) {
        const x = (raw[o + i] - m0_) * inv, y = (raw[o + i + 1] - m1_) * inv, z = (raw[o + i + 2] - m2_) * inv, d = x * x + y * y + z * z;
        sum += d; if (d > worst) worst = d;
        nf[o + i] = raw[o + i] * inv; nf[o + i + 1] = raw[o + i + 1] * inv; nf[o + i + 2] = raw[o + i + 2] * inv;
      }
      cstruct[s] = (sum - worst) / 24;
    }
    meanE.fill(0); cnt[0] = cnt[1] = 0;
    for (let s = 16; s < 48; s++) { if (skip[s] || lit[s]) continue; const p = colOf[s]; cnt[p]++; for (let i = 0; i < K; i++) meanE[p * K + i] += nf[s * K + i]; }
    if (cnt[0] < 5 || cnt[1] < 5) return fail('too few empty squares');
    for (let p = 0; p < 2; p++) for (let i = 0; i < K; i++) meanE[p * K + i] /= cnt[p];
    let within = 0, between = 0;
    for (let i = 0; i < K; i++) { const d = meanE[i] - meanE[K + i]; between += d * d; }
    for (let s = 16; s < 48; s++) { if (skip[s] || lit[s]) continue; const p = colOf[s]; let d = 0; for (let i = 0; i < K; i++) { const x = nf[s * K + i] - meanE[p * K + i]; d += x * x; } within += d / (cnt[0] + cnt[1]); }
    if (between < 6 * within && con < 0.08 * (m0 + m1)) return fail('no checkerboard');
    // the two pawn rows: the same piece eight times, so squares of the same colour look alike (one may differ)
    for (let k = 0; k < 2; k++) for (let p = 0; p < 2; p++) {
      const rowY = k ? 6 : 1;
      let alike = 0, seen = 0;
      for (let x = 0; x < 8; x++) {
        const s = rowY * 8 + x; if (colOf[s] !== p || skip[s]) continue;
        seen++;
        let partners = 0;
        for (let x2 = 0; x2 < 8; x2++) {
          const s2 = rowY * 8 + x2; if (s2 === s || colOf[s2] !== p || skip[s2]) continue;
          let d = 0; for (let i = 0; i < K; i++) { const v = nf[s * K + i] - nf[s2 * K + i]; d += v * v; }
          if (d / K <= 0.6 * Math.min(cstruct[s], cstruct[s2]) + 0.0008) partners++;
        }
        if (partners >= 1) alike++;
      }
      if (seen >= 3 && alike < Math.max(2, seen - 2)) return fail('pawn rows differ');
    }
    // lighter pieces at the bottom means the user plays white (squares under a reflection do not vote)
    let top = 0, topRef = 0, bot = 0, botRef = 0;
    for (let s = 0; s < 16; s++) {
      if (!skip[s] && !lit[16 + (s & 7)] && !lit[24 + (s & 7)]) { top += lumW[s]; topRef += lumW[s + 16]; }
      if (!skip[s + 48] && !lit[32 + (s & 7)] && !lit[40 + (s & 7)]) { bot += lumW[s + 48]; botRef += lumW[s + 32]; }
    }
    if (topRef < 1 || botRef < 1) return fail('cannot tell the side');
    out.orientation = bot / botRef >= top / topRef ? 'white' : 'black';
    out.why = '';
    return true;
  }
  return out;
}
