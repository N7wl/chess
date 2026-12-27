// Learned looks for the move tracker.
//
// Nothing about the board theme or the piece set is hard-coded. From one picture with known contents
// (the start position, or a position given by the user) this file learns
//   - the colour of empty light and dark squares,
//   - for each of the 12 pieces a small cut-out: per pixel how much of the square the piece covers
//     (alpha) and its colour (premultiplied). A piece that is seen on both square colours gets its
//     alpha from the difference of the two pictures ("triangulation"). Queens and kings start on one
//     colour only, so they borrow the outline from the same piece of the other side.
// With that, the look of any piece on any background (plain or last-move tint) can be predicted:
//   look = pieceColour + (1 - alpha) * background.
// The fast path only uses the 27 cell means per square (see tracker-features.js), where the same
// formula holds, so predicting a look is a few multiplications. The pixel cut-outs are used by the
// slow reader (joining mid-game, checking a promotion, auditing a square).
import { K } from './tracker-features.js';

export const N_CONTENT = 13; // 0 = empty, 1..12 = pieces as in tracker-rules.js

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

export function createLooks(ex, opts = {}) {
  const S = ex.S, P = S * S;
  const L = {
    S,
    ready: false,
    bg: new Float32Array(2 * 2 * 3),              // [col][tint][ch], col 0 = light square
    tintKnown: new Uint8Array(2),                 // per square colour: 0 unknown, 1 guessed from the other colour, 2 seen
    cov: new Float32Array(N_CONTENT * 9),         // cell coverage per piece
    pre: new Float32Array(N_CONTENT * K),         // cell premultiplied colour per piece
    corr: new Float32Array(N_CONTENT * 4 * K),    // correction learned from real sightings, per (piece, col, tint)
    corrN: new Uint16Array(N_CONTENT * 4),
    T: new Float32Array(N_CONTENT * 4 * K),       // the templates used on the fast path
    Tmean: new Float32Array(N_CONTENT * 4 * 3),
    alpha: new Float32Array(N_CONTENT * P),
    pm: new Float32Array(N_CONTENT * P * 3),
    have: new Uint8Array(N_CONTENT),
  };

  /** Offset of the template for content X on square colour col with tint t. */
  const tOff = (X, col, t) => ((X * 2 + col) * 2 + t) * K;

  function rebuild() {
    for (let X = 0; X < N_CONTENT; X++) for (let col = 0; col < 2; col++) for (let t = 0; t < 2; t++) {
      const o = tOff(X, col, t), b = (col * 2 + t) * 3;
      let m0 = 0, m1 = 0, m2 = 0;
      for (let c = 0; c < 9; c++) {
        const k = 1 - L.cov[X * 9 + c];
        for (let ch = 0; ch < 3; ch++) {
          let v = L.pre[X * K + c * 3 + ch] + k * L.bg[b + ch] + L.corr[o + c * 3 + ch];
          if (v < 0) v = 0;
          L.T[o + c * 3 + ch] = v;
          if (ch === 0) m0 += v; else if (ch === 1) m1 += v; else m2 += v;
        }
      }
      const mo = ((X * 2 + col) * 2 + t) * 3;
      L.Tmean[mo] = m0 / 9; L.Tmean[mo + 1] = m1 / 9; L.Tmean[mo + 2] = m2 / 9;
    }
  }

  /** Set the tinted background of one square colour (canonical units). level 1 = guess, 2 = seen. */
  function setTint(col, r, g, b, level) {
    const o = (col * 2 + 1) * 3;
    L.bg[o] = r; L.bg[o + 1] = g; L.bg[o + 2] = b;
    L.tintKnown[col] = level;
    if (level === 2 && L.tintKnown[1 - col] < 2) {
      // Guess the other colour's tint: the tint is an overlay, tinted = bg + a * (overlay - bg), a about one half.
      const a = 0.5, p = (col * 2) * 3, q = ((1 - col) * 2) * 3;
      let diff = 0; for (let ch = 0; ch < 3; ch++) diff += Math.abs(L.bg[o + ch] - L.bg[p + ch]);
      for (let ch = 0; ch < 3; ch++) {
        if (diff < 10) { L.bg[q + 3 + ch] = L.bg[q + ch]; continue; } // no highlight on this colour, so none on the other
        let ov = (L.bg[o + ch] - (1 - a) * L.bg[p + ch]) / a;
        ov = ov < 0 ? 0 : ov > 400 ? 400 : ov;
        L.bg[q + 3 + ch] = (1 - a) * L.bg[q + ch] + a * ov;
      }
      L.tintKnown[1 - col] = 1;
    }
    // corrections learned for a tint that has now changed are stale
    for (let c2 = 0; c2 < 2; c2++) {
      if (c2 !== col && L.tintKnown[c2] !== 1) continue;
      for (let X = 0; X < N_CONTENT; X++) { L.corr.fill(0, tOff(X, c2, 1), tOff(X, c2, 1) + K); L.corrN[(X * 2 + c2) * 2 + 1] = 0; }
    }
    rebuild();
  }

  /** How different is the tinted look of an empty square from the plain one (squared distance per feature, canonical units). */
  function tintStrength(col) {
    const p = (col * 2) * 3;
    let s = 0;
    for (let ch = 0; ch < 3; ch++) { const d = L.bg[p + 3 + ch] - L.bg[p + ch]; s += d * d; }
    return s / 3;
  }

  /** Learn from a verified sighting: resid is (seen - predicted) / local scale, 27 values. */
  function learn(X, col, t, resid, rate) {
    const o = tOff(X, col, t), n = (X * 2 + col) * 2 + t;
    const a = L.corrN[n] === 0 ? Math.max(rate, 0.6) : rate;
    for (let i = 0; i < K; i++) L.corr[o + i] += a * resid[i];
    if (L.corrN[n] < 65535) L.corrN[n]++;
    // refresh this one template
    const b = (col * 2 + t) * 3;
    let m0 = 0, m1 = 0, m2 = 0;
    for (let c = 0; c < 9; c++) {
      const k = 1 - L.cov[X * 9 + c];
      for (let ch = 0; ch < 3; ch++) {
        let v = L.pre[X * K + c * 3 + ch] + k * L.bg[b + ch] + L.corr[o + c * 3 + ch];
        if (v < 0) v = 0;
        L.T[o + c * 3 + ch] = v;
        if (ch === 0) m0 += v; else if (ch === 1) m1 += v; else m2 += v;
      }
    }
    L.Tmean[n * 3] = m0 / 9; L.Tmean[n * 3 + 1] = m1 / 9; L.Tmean[n * 3 + 2] = m2 / 9;
  }

  // Background sample of a square: pixels where a piece hardly ever is (two columns at each side, one row at the top).
  const bOff = [];
  {
    const e = Math.max(1, Math.round(S / 16));
    for (let y = 2 * e; y < 11 * e; y++) for (let x = e; x < 3 * e; x++) { bOff.push(y * ex.N + x); bOff.push(y * ex.N + S - 1 - x); }
    for (let y = e; y < 2 * e; y++) for (let x = 3 * e; x < S - 3 * e; x++) bOff.push(y * ex.N + x);
  }
  const bLum = new Float32Array(bOff.length), bIdx = new Uint16Array(bOff.length);
  const byLum = (a, b) => bLum[a] - bLum[b];
  /**
   * Colour of the square's own background, from its border pixels. img holds `stride` values per pixel (3 or 4).
   * Returns how far apart the pixels taken as background lie in brightness, as a share of their brightness (a small
   * number means a clean sample).
   */
  function borderColour(img, stride, s, out, o) {
    const base = ((s >> 3) * S * ex.N + (s & 7) * S) * stride, n = bOff.length;
    for (let k = 0; k < n; k++) { const i = base + bOff[k] * stride; bLum[k] = img[i] + 2 * img[i + 1] + img[i + 2]; bIdx[k] = k; }
    bIdx.sort(byLum);
    // the background is flat, the rim of a piece is not: the third of the pixels that lie closest together in brightness
    const wdt = Math.ceil(n / 3);
    let at = 0, tight = Infinity;
    for (let k = 0; k + wdt <= n; k++) { const d = bLum[bIdx[k + wdt - 1]] - bLum[bIdx[k]]; if (d < tight) { tight = d; at = k; } }
    // ... and everything near that third counts (moire and noise spread the background, and it must not be the calmest
    // part of them alone that is averaged)
    const mid = 0.5 * (bLum[bIdx[at]] + bLum[bIdx[at + wdt - 1]]), tol = Math.max(1.5 * tight, 0.07 * mid, 12);
    let r = 0, g = 0, b = 0, c = 0;
    for (let k = 0; k < n; k++) { if (Math.abs(bLum[k] - mid) > tol) continue; const i = base + bOff[k] * stride; r += img[i]; g += img[i + 1]; b += img[i + 2]; c++; }
    out[o] = r / c; out[o + 1] = g / c; out[o + 2] = b / c;
    return tight / Math.max(4, mid);
  }

  /**
   * Light model of the calibration picture, square by square: seen = gain * canonical + stray light.
   * Every square shows a bit of its own background beside the piece, so the empty colour of all 64 squares is measured,
   * not extrapolated from the empty rows. Neighbouring light and dark squares share the stray light, so their
   * difference gives the gain; what is left of the background is stray light (a reflection). Flicker bands change the
   * gain from row to row (or column to column): then only neighbours along the band are compared. Without stray light
   * the gain is simply the brightness of the square's background.
   */
  function lightByBorder(img, contents, skip, V, Badd) {
    const bs = new Float32Array(64 * 3), ok = new Uint8Array(64), lum = new Float32Array(64), sp = new Float32Array(64);
    const med = [[], [], [], [], [], []];
    for (let s = 0; s < 64; s++) {
      if (skip && skip[s]) continue;
      sp[s] = borderColour(img, 3, s, bs, s * 3);
      if (bs[s * 3] > 250 && bs[s * 3 + 1] > 250 && bs[s * 3 + 2] > 250) continue;
      ok[s] = 1; lum[s] = (bs[s * 3] + 2 * bs[s * 3 + 1] + bs[s * 3 + 2]) / 4;
      if (contents[s] === 0) { const col = ((s & 7) + (s >> 3)) & 1; for (let ch = 0; ch < 3; ch++) med[col * 3 + ch].push(bs[s * 3 + ch]); }
    }
    if (med[0].length < 1 || med[3].length < 1) return false;
    L.bg.fill(0);
    for (let k = 0; k < 6; k++) { med[k].sort((a, b) => a - b); L.bg[(k < 3 ? 0 : 6) + (k % 3)] = med[k][med[k].length >> 1]; }
    const Bl = L.bg.subarray(0, 3), Bd = L.bg.subarray(6, 9);
    const D = [Bl[0] - Bd[0], Bl[1] - Bd[1], Bl[2] - Bd[2]], D2 = D[0] * D[0] + D[1] * D[1] + D[2] * D[2];
    const lumB = [(Bl[0] + 2 * Bl[1] + Bl[2]) / 4, (Bd[0] + 2 * Bd[1] + Bd[2]) / 4];
    const colOf = (s) => ((s & 7) + (s >> 3)) & 1;
    // plain model: gain from the brightness of the background alone
    for (let s = 0; s < 64; s++) { V[s] = ok[s] ? Math.max(0.2, Math.min(4, lum[s] / Math.max(1, lumB[colOf(s)]))) : 1; Badd[s * 3] = Badd[s * 3 + 1] = Badd[s * 3 + 2] = 0; }
    L.light = 'gain';
    if (D2 < 300) return true; // light and dark squares too much alike to tell gain from stray light
    // do the brightness steps run along the rows or along the columns? (squares of the same colour, two apart)
    let aniH = 0, aniV = 0, nH = 0, nV = 0;
    for (let s = 0; s < 64; s++) {
      if (!ok[s]) continue;
      if ((s & 7) < 6 && ok[s + 2]) { aniH += Math.min(0.1, Math.abs(Math.log(lum[s] / lum[s + 2]))); nH++; }
      if (s < 48 && ok[s + 16]) { aniV += Math.min(0.1, Math.abs(Math.log(lum[s] / lum[s + 16]))); nV++; }
    }
    aniH /= Math.max(1, nH); aniV /= Math.max(1, nV);
    const useH = !(aniH > 0.012 && aniH > 2.2 * aniV), useV = !(aniV > 0.012 && aniV > 2.2 * aniH);
    // A big piece reaches into the rim of its square (a queen, a blurred picture), and then the sample is partly piece.
    // Light changes smoothly from square to square, or in bands: a sample on a piece square that is unclean, or that
    // stands out from the squares of its own colour two steps away (along the bands), is replaced by what those say.
    if (opts.rimCheck !== false) {
      const fix = [];
      const along = (s, d, lim) => {
        // value at s from its neighbours at distance d and 2d on both sides: between them, or carried on from one side
        const a = lim(s, -d) ? s - d : -1, b = lim(s, d) ? s + d : -1;
        const good = (q) => q >= 0 && ok[q] && sp[q] < 0.06;
        if (good(a) && good(b)) return [a, b, 0.5, 0.5, 0];
        const q = good(a) ? a : good(b) ? b : -1; if (q < 0) return null;
        const dd = q === a ? -d : d, q2 = lim(q, dd) && good(q + dd) ? q + dd : -1;
        return q2 >= 0 ? [q, q2, 2, -1, 0] : [q, q, 1, 0, 0];
      };
      const limH = (s, d) => { const x = (s & 7) + d; return x >= 0 && x < 8; }, limV = (s, d) => { const y = (s >> 3) + d / 8; return y >= 0 && y < 8; };
      for (let s = 0; s < 64; s++) {
        if (!ok[s] || contents[s] === 0) continue;
        const h = useH ? along(s, 2, limH) : null, v = useV ? along(s, 16, limV) : null;
        if (!h && !v) continue;
        const e = [0, 0, 0]; let n = 0;
        for (const r of [h, v]) { if (!r) continue; for (let ch = 0; ch < 3; ch++) e[ch] += r[2] * bs[r[0] * 3 + ch] + r[3] * bs[r[1] * 3 + ch]; n++; }
        const el = (e[0] + 2 * e[1] + e[2]) / (4 * n);
        if (el > 4 && (sp[s] >= (opts.rimSpread ?? 0.06) || Math.abs(lum[s] - el) > (opts.rimDev ?? Infinity) * el)) fix.push(s, e[0] / n, e[1] / n, e[2] / n);
      }
      for (let k = 0; k < fix.length; k += 4) { const s = fix[k]; bs[s * 3] = fix[k + 1]; bs[s * 3 + 1] = fix[k + 2]; bs[s * 3 + 2] = fix[k + 3]; lum[s] = (bs[s * 3] + 2 * bs[s * 3 + 1] + bs[s * 3 + 2]) / 4; }
      if (fix.length) for (let s = 0; s < 64; s++) V[s] = ok[s] ? Math.max(0.2, Math.min(4, lum[s] / Math.max(1, lumB[colOf(s)]))) : 1;
    }
    // gain of each square from the contrast with its neighbours, then the stray light
    const gC = new Float32Array(64), has = new Uint8Array(64), hs = new Float32Array(64 * 3);
    const pair = (s, n) => { const sg = colOf(s) === 0 ? 1 : -1; return sg * ((bs[s * 3] - bs[n * 3]) * D[0] + (bs[s * 3 + 1] - bs[n * 3 + 1]) * D[1] + (bs[s * 3 + 2] - bs[n * 3 + 2]) * D[2]) / D2; };
    for (let s = 0; s < 64; s++) {
      if (!ok[s]) continue;
      const sx = s & 7, sy = s >> 3;
      let gh = 0, nh = 0, gv = 0, nv = 0;
      if (useH) { if (sx > 0 && ok[s - 1]) { gh += pair(s, s - 1); nh++; } if (sx < 7 && ok[s + 1]) { gh += pair(s, s + 1); nh++; } }
      if (useV) { if (sy > 0 && ok[s - 8]) { gv += pair(s, s - 8); nv++; } if (sy < 7 && ok[s + 8]) { gv += pair(s, s + 8); nv++; } }
      // a pair on one side only is biased by any slope of the gain: both sides, or nothing
      let g = 0, n = 0;
      if (nh === 2) { g += gh / 2; n++; }
      if (nv === 2) { g += gv / 2; n++; }
      if (n) { gC[s] = g / n; has[s] = 1; }
    }
    // squares at the rim (or beside a hidden square) take the stray light of their neighbours
    let nHas = 0;
    for (let s = 0; s < 64; s++) {
      if (!has[s]) continue;
      nHas++;
      const g = Math.max(0.2, Math.min(4, gC[s])), B = colOf(s) ? Bd : Bl;
      for (let ch = 0; ch < 3; ch++) hs[s * 3 + ch] = bs[s * 3 + ch] - g * B[ch];
    }
    if (nHas < 12) return true;
    const hl = [];
    for (let s = 0; s < 64; s++) if (has[s]) hl.push((hs[s * 3] + 2 * hs[s * 3 + 1] + hs[s * 3 + 2]) / 4);
    hl.sort((a, b) => a - b);
    const spread = hl[Math.floor(hl.length * 0.9)] - hl[Math.floor(hl.length * 0.1)];
    // no stray light worth the name: the plain model is exact for bands and vignette and stays
    if (spread < 0.05 * (lumB[0] + lumB[1]) * 0.5) return true;
    L.light = 'stray';
    for (let pass = 0; pass < 8; pass++) {
      let left = 0;
      for (let s = 0; s < 64; s++) {
        if (has[s] || !ok[s]) continue;
        const sx = s & 7, sy = s >> 3;
        let n = 0, h0 = 0, h1 = 0, h2 = 0;
        for (let y = Math.max(0, sy - 1); y <= Math.min(7, sy + 1); y++) for (let x = Math.max(0, sx - 1); x <= Math.min(7, sx + 1); x++) { const q = y * 8 + x; if (has[q] === 1) { h0 += hs[q * 3]; h1 += hs[q * 3 + 1]; h2 += hs[q * 3 + 2]; n++; } }
        if (!n) { left++; continue; }
        hs[s * 3] = h0 / n; hs[s * 3 + 1] = h1 / n; hs[s * 3 + 2] = h2 / n; has[s] = 2;
      }
      for (let s = 0; s < 64; s++) if (has[s] === 2) has[s] = 1;
      if (!left) break;
    }
    for (let s = 0; s < 64; s++) {
      if (!ok[s] || !has[s]) continue;
      // stray light only adds: where the estimate is negative the gain carries the difference
      const B = colOf(s) ? Bd : Bl;
      let lh = 0;
      for (let ch = 0; ch < 3; ch++) { let h = hs[s * 3 + ch]; h = h < 0 ? 0 : h > 0.9 * bs[s * 3 + ch] ? 0.9 * bs[s * 3 + ch] : h; Badd[s * 3 + ch] = h; lh += ch === 1 ? 2 * h : h; }
      V[s] = Math.max(0.2, Math.min(4, (lum[s] - lh / 4) / Math.max(1, lumB[colOf(s)])));
    }
    return true;
  }

  /**
   * How unlike do equal pieces on equal square colours look after the light (V, Badd) is taken out? Mean squared
   * difference of the middle of the squares from their group mean (0 = all alike). -1 when there is nothing to compare.
   */
  function lightScore(img, contents, skip, V, Badd) {
    const N = ex.N, a = S >> 2, b = S - a, nG = N_CONTENT * 2;
    const mean = new Float32Array(64 * 3), gs = new Float32Array(nG * 3), gn = new Uint8Array(nG);
    for (let s = 0; s < 64; s++) {
      const X = contents[s]; if (X === 0 || (skip && skip[s])) continue;
      const sx = s & 7, sy = s >> 3, g = X * 2 + ((sx + sy) & 1), inv = 1 / V[s];
      let r = 0, gg = 0, bl = 0, n = 0;
      for (let y = a; y < b; y++) for (let x = a; x < b; x++) { const i = ((sy * S + y) * N + sx * S + x) * 3; r += img[i]; gg += img[i + 1]; bl += img[i + 2]; n++; }
      mean[s * 3] = (r / n - Badd[s * 3]) * inv; mean[s * 3 + 1] = (gg / n - Badd[s * 3 + 1]) * inv; mean[s * 3 + 2] = (bl / n - Badd[s * 3 + 2]) * inv;
      gs[g * 3] += mean[s * 3]; gs[g * 3 + 1] += mean[s * 3 + 1]; gs[g * 3 + 2] += mean[s * 3 + 2]; gn[g]++;
    }
    let sum = 0, cnt = 0;
    for (let s = 0; s < 64; s++) {
      const X = contents[s]; if (X === 0 || (skip && skip[s])) continue;
      const g = X * 2 + (((s & 7) + (s >> 3)) & 1); if (gn[g] < 2) continue;
      for (let ch = 0; ch < 3; ch++) { const d = mean[s * 3 + ch] - gs[g * 3 + ch] / gn[g]; sum += d * d; }
      cnt++;
    }
    return cnt >= 4 ? sum / cnt : -1;
  }

  /** Older light model: one smooth falloff fitted on the empty squares, plus a bell-shaped stray light. Kept for comparison. */
  function lightByFit(img, contents, skip, V, Badd) {
    const N = ex.N, m = ex.margin;
    // 1. brightness falloff over the board, fitted on the empty squares: log(lum) = c_light | c_dark + a*x + b*y + k*r^2
    const A = new Float64Array(25), bvec = new Float64Array(5), row = new Float64Array(5);
    const sqMean = new Float32Array(64 * 3);
    let nEmpty = [0, 0];
    for (let s = 0; s < 64; s++) {
      const sx = s & 7, sy = s >> 3;
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = sy * S + m; y < sy * S + S - m; y++) for (let x = sx * S + m; x < sx * S + S - m; x++) { const o = (y * N + x) * 3; r += img[o]; g += img[o + 1]; b += img[o + 2]; n++; }
      sqMean[s * 3] = r / n; sqMean[s * 3 + 1] = g / n; sqMean[s * 3 + 2] = b / n;
      if (contents[s] !== 0 || (skip && skip[s])) continue;
      const col = (sx + sy) & 1; nEmpty[col]++;
      const lum = Math.log(Math.max(1, (r + 2 * g + b) / (4 * n)));
      const x = sx - 3.5, y = sy - 3.5;
      row[0] = col === 0 ? 1 : 0; row[1] = col; row[2] = x; row[3] = y; row[4] = x * x + y * y;
      for (let i = 0; i < 5; i++) { bvec[i] += row[i] * lum; for (let j = 0; j < 5; j++) A[i * 5 + j] += row[i] * row[j]; }
    }
    if (nEmpty[0] < 1 || nEmpty[1] < 1) return false;
    if (nEmpty[0] + nEmpty[1] >= 12) {
      for (let i = 0; i < 5; i++) A[i * 5 + i] += i >= 2 ? 0.05 : 1e-6; // mild ridge on the slope terms
      const sol = solve5(A, bvec);
      if (sol) for (let s = 0; s < 64; s++) { const x = (s & 7) - 3.5, y = (s >> 3) - 3.5; V[s] = Math.exp(Math.max(-0.7, Math.min(0.7, sol[2] * x + sol[3] * y + sol[4] * (x * x + y * y)))); }
    }
    // 1b. stray light on the screen (a reflection) adds to the picture instead of multiplying it. The difference between
    //     neighbouring light and dark squares does not feel it, so the falloff is fitted once more on that difference
    //     and what is left over on the empty squares is the stray light.
    let hazy = false;
    {
      const ok = new Uint8Array(64), lumS = new Float32Array(64), con = new Float32Array(64);
      for (let s = 0; s < 64; s++) {
        ok[s] = contents[s] === 0 && !(skip && skip[s]) && sqMean[s * 3] < 250 && sqMean[s * 3 + 1] < 250 && sqMean[s * 3 + 2] < 250 ? 1 : 0;
        lumS[s] = (sqMean[s * 3] + 2 * sqMean[s * 3 + 1] + sqMean[s * 3 + 2]) / 4;
      }
      const A2 = new Float64Array(25), b2 = new Float64Array(5);
      let nCon = 0;
      for (let s = 0; s < 64; s++) {
        if (!ok[s]) continue;
        const sx = s & 7, sy = s >> 3;
        let c = 0, n = 0;
        if (sx > 0 && ok[s - 1]) { c += Math.abs(lumS[s] - lumS[s - 1]); n++; }
        if (sx < 7 && ok[s + 1]) { c += Math.abs(lumS[s] - lumS[s + 1]); n++; }
        if (sy > 0 && ok[s - 8]) { c += Math.abs(lumS[s] - lumS[s - 8]); n++; }
        if (sy < 7 && ok[s + 8]) { c += Math.abs(lumS[s] - lumS[s + 8]); n++; }
        if (n < 2 || c / n < 4) continue;
        con[s] = c / n; nCon++;
        const x = sx - 3.5, y = sy - 3.5, lc = Math.log(con[s]);
        row[0] = 1; row[1] = x; row[2] = y; row[3] = x * x + y * y; row[4] = 0;
        for (let i = 0; i < 5; i++) { b2[i] += row[i] * lc; for (let j = 0; j < 5; j++) A2[i * 5 + j] += row[i] * row[j]; }
      }
      if (nCon >= 14) {
        for (let i = 1; i < 4; i++) A2[i * 5 + i] += 0.05;
        A2[24] += 1;
        const sol = solve5(A2, b2);
        if (sol) {
          const V2 = new Float32Array(64);
          for (let s = 0; s < 64; s++) { const x = (s & 7) - 3.5, y = (s >> 3) - 3.5; V2[s] = Math.exp(Math.max(-0.7, Math.min(0.7, sol[1] * x + sol[2] * y + sol[3] * (x * x + y * y)))); }
          // light minus dark in canonical units, from neighbouring pairs
          const dm = [0, 0, 0]; let nd = 0;
          for (let s = 0; s < 64; s++) {
            if (!ok[s]) continue;
            for (let k = 0; k < 2; k++) {
              const q = k === 0 ? ((s & 7) < 7 ? s + 1 : -1) : (s < 56 ? s + 8 : -1);
              if (q < 0 || !ok[q]) continue;
              const sg = (((s & 7) + (s >> 3)) & 1) === 0 ? 1 : -1; // s light: +
              for (let ch = 0; ch < 3; ch++) dm[ch] += sg * (sqMean[s * 3 + ch] / V2[s] - sqMean[q * 3 + ch] / V2[q]);
              nd++;
            }
          }
          if (nd >= 8) {
            for (let ch = 0; ch < 3; ch++) dm[ch] /= nd;
            // what every empty square would show half way between light and dark, plus its stray light
            const u = new Float32Array(64 * 3), ul = [];
            for (let s = 0; s < 64; s++) {
              if (!ok[s]) continue;
              const sg = (((s & 7) + (s >> 3)) & 1) === 0 ? 0.5 : -0.5;
              for (let ch = 0; ch < 3; ch++) u[s * 3 + ch] = sqMean[s * 3 + ch] / V2[s] - sg * dm[ch];
              ul.push([(u[s * 3] + 2 * u[s * 3 + 1] + u[s * 3 + 2]) / 4, s]);
            }
            ul.sort((p, q) => p[0] - q[0]);
            const nLow = Math.max(3, ul.length >> 3), spread = ul[ul.length - 1 - (ul.length >> 3)][0] - ul[ul.length >> 3][0];
            // Flicker bands also change the brightness from square to square, but they multiply: a light square then
            // moves more than the dark one next to it. Stray light moves both by the same amount.
            let costAdd = 0, costMul = 0;
            {
              const mc = [0, 0, 0];
              for (let i = 0; i < ul.length; i++) for (let ch = 0; ch < 3; ch++) mc[ch] += u[ul[i][1] * 3 + ch] / ul.length;
              const lm = (mc[0] + 2 * mc[1] + mc[2]) / 4, ldm = (dm[0] + 2 * dm[1] + dm[2]) / 4, Ll = Math.max(8, lm + 0.5 * ldm), Dl = Math.max(8, lm - 0.5 * ldm);
              for (let s = 0; s < 64; s++) {
                if (!ok[s]) continue;
                for (let k = 0; k < 2; k++) {
                  const q = k === 0 ? ((s & 7) < 7 ? s + 1 : -1) : (s < 56 ? s + 8 : -1);
                  if (q < 0 || !ok[q]) continue;
                  const rs = (u[s * 3] + 2 * u[s * 3 + 1] + u[s * 3 + 2]) / 4 - lm, rq = (u[q * 3] + 2 * u[q * 3 + 1] + u[q * 3 + 2]) / 4 - lm;
                  const sLight = (((s & 7) + (s >> 3)) & 1) === 0;
                  const dAdd = rs - rq, dMul = (sLight ? rs / Ll - rq / Dl : rs / Dl - rq / Ll) * 0.5 * (Ll + Dl);
                  costAdd += dAdd * dAdd; costMul += dMul * dMul;
                }
              }
            }
            // (measured on the synthetic clips: bands alone give 1.0 to 1.2 for this ratio, stray light 0.5 to 0.65)
            if (spread > 8 && costAdd < 0.8 * costMul) {
              hazy = true;
              const mid = [0, 0, 0];
              for (let i = 0; i < nLow; i++) for (let ch = 0; ch < 3; ch++) mid[ch] += u[ul[i][1] * 3 + ch] / nLow;
              // the stray light of the empty squares, and a bell shaped fit of it for the squares that are not empty
              const A3 = new Float64Array(25), b3 = new Float64Array(5);
              let hMax = 0; const tone = [0, 0, 0]; let toneN = 0;
              for (let s = 0; s < 64; s++) {
                if (!ok[s]) continue;
                let h = 0;
                for (let ch = 0; ch < 3; ch++) { const v = Math.max(0, (u[s * 3 + ch] - mid[ch]) * V2[s]); Badd[s * 3 + ch] = v; h += v / 3; }
                if (h > hMax) hMax = h;
                const x = (s & 7) - 3.5, y = (s >> 3) - 3.5, lh = Math.log(h + 1);
                row[0] = 1; row[1] = x; row[2] = y; row[3] = x * x; row[4] = y * y;
                for (let i = 0; i < 5; i++) { b3[i] += row[i] * lh; for (let j = 0; j < 5; j++) A3[i * 5 + j] += row[i] * row[j]; }
              }
              for (let s = 0; s < 64; s++) if (ok[s]) { const h = (Badd[s * 3] + Badd[s * 3 + 1] + Badd[s * 3 + 2]) / 3; if (h > 0.5 * hMax) { for (let ch = 0; ch < 3; ch++) tone[ch] += Badd[s * 3 + ch] / Math.max(1, h); toneN++; } }
              for (let ch = 0; ch < 3; ch++) tone[ch] = toneN ? tone[ch] / toneN : 1;
              for (let i = 1; i < 5; i++) A3[i * 5 + i] += 0.02;
              const sh = solve5(A3, b3);
              for (let s = 0; s < 64; s++) {
                if (ok[s]) continue;
                const x = (s & 7) - 3.5, y = (s >> 3) - 3.5;
                let h = sh ? Math.exp(sh[0] + sh[1] * x + sh[2] * y + sh[3] * x * x + sh[4] * y * y) - 1 : 0;
                h = h < 0 ? 0 : h > hMax ? hMax : h;
                for (let ch = 0; ch < 3; ch++) Badd[s * 3 + ch] = h * tone[ch];
              }
              for (let s = 0; s < 64; s++) V[s] = V2[s];
              for (let ch = 0; ch < 3; ch++) { L.bg[ch] = mid[ch] + 0.5 * dm[ch]; L.bg[6 + ch] = mid[ch] - 0.5 * dm[ch]; }
            }
          }
        }
      }
    }
    // 2. background colours in canonical units (falloff divided out)
    if (!hazy) {
      L.bg.fill(0);
      for (let s = 0; s < 64; s++) {
        if (contents[s] !== 0 || (skip && skip[s])) continue;
        const col = ((s & 7) + (s >> 3)) & 1;
        for (let ch = 0; ch < 3; ch++) L.bg[col * 6 + ch] += sqMean[s * 3 + ch] / V[s] / nEmpty[col];
      }
    }
    return true;
  }

  /**
   * Learn everything from one picture with known contents.
   * @param img Float32Array N*N*3 (averaged frames) in raw camera units
   * @param contents Int8Array(64) by screen square
   * @param skip optional Uint8Array(64), squares to ignore (glare)
   * @returns {boolean} false when the picture cannot be used
   */
  function calibrate(img, contents, skip) {
    const N = ex.N, m = ex.margin;
    const V = new Float32Array(64).fill(1), Badd = new Float32Array(64 * 3);
    if (opts.light === 'fit') { if (!lightByFit(img, contents, skip, V, Badd)) return false; }
    else {
      if (!lightByBorder(img, contents, skip, V, Badd)) return false;
      if (opts.light !== 'border') {
        // Two light models, one judge: the same piece on the same square colour must look the same everywhere once
        // the light is taken out. The square-by-square model is the default (it follows bands and reflections), the
        // smooth one takes over when it makes the pieces clearly more alike (a blurred, dim picture where the rims
        // of the squares are no clean sample).
        const s1 = lightScore(img, contents, skip, V, Badd);
        const V2 = new Float32Array(64).fill(1), B2 = new Float32Array(64 * 3), bg1 = Float32Array.from(L.bg), mode1 = L.light;
        if (s1 >= 0 && lightByFit(img, contents, skip, V2, B2)) {
          const s2 = lightScore(img, contents, skip, V2, B2);
          L.lightScores = [s1, s2];
          if (s2 >= 0 && s2 < 0.6 * s1 - 2) { V.set(V2); Badd.set(B2); L.light = 'fit'; }
          else { L.bg.set(bg1); L.light = mode1; }
        } else { L.bg.set(bg1); L.light = mode1; }
      }
    }
    for (let col = 0; col < 2; col++) for (let ch = 0; ch < 3; ch++) L.bg[col * 6 + 3 + ch] = L.bg[col * 6 + ch];
    L.tintKnown.fill(0);
    const Lc = L.bg.subarray(0, 3), Dc = L.bg.subarray(6, 9);
    let ld2 = 0; for (let ch = 0; ch < 3; ch++) ld2 += (Lc[ch] - Dc[ch]) ** 2;
    // 3. mean picture of every piece on each square colour
    const sum = new Float32Array(N_CONTENT * 2 * P * 3), cnt = new Uint8Array(N_CONTENT * 2);
    for (let s = 0; s < 64; s++) {
      const X = contents[s]; if (X === 0 || (skip && skip[s])) continue;
      const sx = s & 7, sy = s >> 3, col = (sx + sy) & 1, o = (X * 2 + col) * P * 3, inv = 1 / V[s];
      const h0 = Badd[s * 3], h1 = Badd[s * 3 + 1], h2 = Badd[s * 3 + 2];
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { const i = ((sy * S + y) * N + sx * S + x) * 3, j = o + (y * S + x) * 3; sum[j] += (img[i] - h0) * inv; sum[j + 1] += (img[i + 1] - h1) * inv; sum[j + 2] += (img[i + 2] - h2) * inv; }
      cnt[X * 2 + col]++;
    }
    L.have.fill(0); L.alpha.fill(0); L.pm.fill(0);
    const tri = new Uint8Array(N_CONTENT);
    // 3a. pieces seen on both colours: alpha by triangulation
    for (let X = 1; X < N_CONTENT; X++) {
      const nl = cnt[X * 2], nd = cnt[X * 2 + 1];
      if (!nl || !nd || ld2 < 300) continue;
      const ol = (X * 2) * P * 3, od = (X * 2 + 1) * P * 3;
      for (let p = 0; p < P; p++) {
        let dot = 0;
        for (let ch = 0; ch < 3; ch++) dot += (sum[ol + p * 3 + ch] / nl - sum[od + p * 3 + ch] / nd) * (Lc[ch] - Dc[ch]);
        const a = clamp01(1 - dot / ld2);
        L.alpha[X * P + p] = a;
        for (let ch = 0; ch < 3; ch++) L.pm[(X * P + p) * 3 + ch] = Math.max(0, 0.5 * ((sum[ol + p * 3 + ch] / nl - (1 - a) * Lc[ch]) + (sum[od + p * 3 + ch] / nd - (1 - a) * Dc[ch])));
      }
      tri[X] = 1; L.have[X] = 1;
    }
    // mean body colour and a three colour palette (outline, body, shade) of each side, from the triangulated pieces
    const body = new Float32Array(6); const bodyN = [0, 0];
    const pal = [null, null];
    for (let side = 0; side < 2; side++) {
      const samples = [];
      for (let X = 1 + side * 6; X <= 6 + side * 6; X++) if (tri[X]) {
        for (let p = 0; p < P; p++) {
          const a = L.alpha[X * P + p]; if (a < 0.85) continue;
          const c = [L.pm[(X * P + p) * 3] / a, L.pm[(X * P + p) * 3 + 1] / a, L.pm[(X * P + p) * 3 + 2] / a];
          samples.push(c); bodyN[side]++; for (let ch = 0; ch < 3; ch++) body[side * 3 + ch] += c[ch];
        }
      }
      if (bodyN[side]) for (let ch = 0; ch < 3; ch++) body[side * 3 + ch] /= bodyN[side];
      if (samples.length >= 12) pal[side] = kmeans3(samples);
    }
    // 3b. pieces seen on one colour only (queens and kings at the start). One background cannot give alpha directly.
    // Each pixel is matched to the palette colour whose direction from the background fits best, alpha is the length
    // along that direction. The same piece of the other side gives a second estimate and the two are blended by contrast.
    const est = new Float32Array(N_CONTENT * P), estW = new Float32Array(N_CONTENT * P);
    for (let X = 1; X < N_CONTENT; X++) {
      if (tri[X]) continue;
      const col = cnt[X * 2] ? 0 : cnt[X * 2 + 1] ? 1 : -1; if (col < 0) continue;
      const side = X > 6 ? 1 : 0, B = col === 0 ? Lc : Dc, o = (X * 2 + col) * P * 3, n = cnt[X * 2 + col];
      let tau2 = 0;
      if (bodyN[side]) for (let ch = 0; ch < 3; ch++) tau2 += (body[side * 3 + ch] - B[ch]) ** 2; else tau2 = ld2;
      const tau = Math.max(12, 0.8 * Math.sqrt(tau2));
      for (let p = 0; p < P; p++) {
        const d = [sum[o + p * 3] / n - B[0], sum[o + p * 3 + 1] / n - B[1], sum[o + p * 3 + 2] / n - B[2]];
        const dl = Math.hypot(d[0], d[1], d[2]);
        let a = clamp01(dl / tau), wgt = tau * tau * 0.25;
        if (dl < 5) { a = 0; wgt = 400; }
        else if (pal[side]) {
          let bestCos = 0.55;
          for (const F of pal[side]) {
            const fv = [F[0] - B[0], F[1] - B[1], F[2] - B[2]], n2 = fv[0] * fv[0] + fv[1] * fv[1] + fv[2] * fv[2];
            if (n2 < 150) continue;
            const dot = d[0] * fv[0] + d[1] * fv[1] + d[2] * fv[2], cos = dot / (dl * Math.sqrt(n2));
            if (cos > bestCos) { bestCos = cos; a = clamp01(dot / n2); wgt = n2 * cos * cos; }
          }
        }
        est[X * P + p] = a; estW[X * P + p] = wgt;
      }
      L.have[X] = 1;
    }
    for (let X = 1; X < N_CONTENT; X++) {
      if (tri[X] || !L.have[X]) continue;
      const partner = X > 6 ? X - 6 : X + 6;
      const col = cnt[X * 2] ? 0 : 1, B = col === 0 ? Lc : Dc, o = (X * 2 + col) * P * 3, n = cnt[X * 2 + col];
      for (let p = 0; p < P; p++) {
        let a = est[X * P + p];
        if (tri[partner]) a = L.alpha[partner * P + p];
        else if (L.have[partner]) { const w1 = estW[X * P + p], w2 = estW[partner * P + p]; a = (a * w1 + est[partner * P + p] * w2) / Math.max(1e-6, w1 + w2); }
        L.alpha[X * P + p] = a;
        for (let ch = 0; ch < 3; ch++) L.pm[(X * P + p) * 3 + ch] = Math.max(0, sum[o + p * 3 + ch] / n - (1 - a) * B[ch]);
      }
    }
    // 3c. pieces not on the board at all: outline of the partner (or the average outline), painted in the side's body colour
    let anyHave = 0; for (let X = 1; X < N_CONTENT; X++) anyHave += L.have[X];
    if (!anyHave) return false;
    for (let X = 1; X < N_CONTENT; X++) {
      if (L.have[X]) continue;
      const partner = X > 6 ? X - 6 : X + 6, side = X > 6 ? 1 : 0;
      for (let p = 0; p < P; p++) {
        let a = 0;
        if (L.have[partner]) a = L.alpha[partner * P + p];
        else { let n = 0; for (let Y = 1; Y < N_CONTENT; Y++) if (L.have[Y]) { a += L.alpha[Y * P + p]; n++; } a /= n; }
        L.alpha[X * P + p] = a;
        for (let ch = 0; ch < 3; ch++) L.pm[(X * P + p) * 3 + ch] = a * (bodyN[side] ? body[side * 3 + ch] : side ? 60 : 230);
      }
    }
    // 4. cell-level model
    L.corr.fill(0); L.corrN.fill(0);
    cellsFromPixels();
    rebuild();
    L.ready = true;
    L.V = V; L.Badd = Badd;
    return true;
  }

  function cellsFromPixels() {
    L.cov.fill(0); L.pre.fill(0);
    for (let X = 1; X < N_CONTENT; X++) for (let cy = 0; cy < 3; cy++) for (let cx = 0; cx < 3; cx++) {
      let a = 0, r = 0, g = 0, b = 0, n = 0;
      for (let y = ex.cellStart[cy]; y < ex.cellEnd[cy]; y++) for (let x = ex.cellStart[cx]; x < ex.cellEnd[cx]; x++) {
        const p = X * P + y * S + x; a += L.alpha[p]; r += L.pm[p * 3]; g += L.pm[p * 3 + 1]; b += L.pm[p * 3 + 2]; n++;
      }
      const c = cy * 3 + cx;
      L.cov[X * 9 + c] = a / n; L.pre[X * K + c * 3] = r / n; L.pre[X * K + c * 3 + 1] = g / n; L.pre[X * K + c * 3 + 2] = b / n;
    }
  }

  // ------------------------------------------------------------------ slow reader

  const gG = new Float32Array(3).fill(1); // global per-channel gain of the picture being read, relative to canonical
  const model = new Float32Array(P * 3);

  /**
   * Estimate the global gain of a picture from the colour of its squares (two passes are better: call again with the read contents).
   * @param px pixel array, stride 3 (Float32 RGB) or 4 (RGBA)
   */
  function estimateGain(px, stride, contents) {
    const N = ex.N, m = ex.margin;
    const vals = [[], [], []];
    for (let s = 0; s < 64; s++) {
      if (contents && contents[s] !== 0) continue;
      const sx = s & 7, sy = s >> 3, col = (sx + sy) & 1;
      // a small patch in the top corners, where pieces rarely reach
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = sy * S + m; y < sy * S + m + 2; y++) for (let k = 0; k < 2; k++) for (let x = (k ? sx * S + S - m - 2 : sx * S + m); x < (k ? sx * S + S - m : sx * S + m + 2); x++) { const o = (y * N + x) * stride; r += px[o]; g += px[o + 1]; b += px[o + 2]; n++; }
      const B = L.bg.subarray(col * 6, col * 6 + 3);
      vals[0].push(r / n / Math.max(1, B[0])); vals[1].push(g / n / Math.max(1, B[1])); vals[2].push(b / n / Math.max(1, B[2]));
    }
    if (vals[0].length < 4) return false;
    for (let ch = 0; ch < 3; ch++) { vals[ch].sort((a, b) => a - b); gG[ch] = vals[ch][vals[ch].length >> 1]; }
    return true;
  }
  const setGain = (r, g, b) => { gG[0] = r; gG[1] = g; gG[2] = b; };

  /**
   * Sum of squared differences between the square's pixels and the predicted look of content X with tint t,
   * for the best small shift and a free brightness scale. Per pixel and channel, in raw units.
   */
  function matchSquare(px, stride, s, X, t, shift, out) {
    const N = ex.N, m = ex.margin, sx = s & 7, sy = s >> 3, col = (sx + sy) & 1, b = (col * 2 + t) * 3;
    for (let p = 0; p < P; p++) {
      const k = 1 - L.alpha[X * P + p];
      model[p * 3] = (L.pm[(X * P + p) * 3] + k * L.bg[b]) * gG[0];
      model[p * 3 + 1] = (L.pm[(X * P + p) * 3 + 1] + k * L.bg[b + 1]) * gG[1];
      model[p * 3 + 2] = (L.pm[(X * P + p) * 3 + 2] + k * L.bg[b + 2]) * gG[2];
    }
    let best = Infinity, bdx = 0, bdy = 0, bgam = 1;
    const cx0 = shift ? shift[0] : 0, cy0 = shift ? shift[1] : 0, rad = shift ? shift[2] : 0;
    for (let dy = cy0 - rad; dy <= cy0 + rad; dy++) for (let dx = cx0 - rad; dx <= cx0 + rad; dx++) {
      let sxy = 0, syy = 0, sxx = 0, n = 0;
      for (let y = m; y < S - m; y++) {
        const my = y - dy; if (my < 0 || my >= S) continue;
        for (let x = m; x < S - m; x++) {
          const mx = x - dx; if (mx < 0 || mx >= S) continue;
          const o = ((sy * S + y) * N + sx * S + x) * stride, q = (my * S + mx) * 3;
          const a0 = px[o], a1 = px[o + 1], a2 = px[o + 2], m0 = model[q], m1 = model[q + 1], m2 = model[q + 2];
          sxy += a0 * m0 + a1 * m1 + a2 * m2; syy += m0 * m0 + m1 * m1 + m2 * m2; sxx += a0 * a0 + a1 * a1 + a2 * a2; n += 3;
        }
      }
      if (!n || syy <= 0) continue;
      let gam = sxy / syy; gam = gam < 0.45 ? 0.45 : gam > 2.2 ? 2.2 : gam;
      const ssd = (sxx - 2 * gam * sxy + gam * gam * syy) / n / (gam * gam); // back in canonical-ish units, so dim squares are not favoured
      if (ssd < best) { best = ssd; bdx = dx; bdy = dy; bgam = gam; }
    }
    if (out) { out.dx = bdx; out.dy = bdy; out.gamma = bgam; }
    return best;
  }

  const tmpOut = { dx: 0, dy: 0, gamma: 1 };
  /**
   * Read one square. candidates: array of content codes to try (default all), tints: which tints to try.
   * Returns { X, t, score, second, dx, dy } with score = mean squared error of the best match.
   */
  function readSquare(px, stride, s, candidates, shift, res = {}) {
    const col = ((s & 7) + (s >> 3)) & 1;
    let best = Infinity, second = Infinity, bX = 0, bt = 0, bdx = 0, bdy = 0;
    const nT = L.tintKnown[col] ? 2 : 1;
    for (let i = 0; i < (candidates ? candidates.length : N_CONTENT); i++) {
      const X = candidates ? candidates[i] : i;
      let bestX = Infinity, btX = 0;
      for (let t = 0; t < nT; t++) {
        const e = matchSquare(px, stride, s, X, t, X === 0 ? null : shift, tmpOut);
        if (e < bestX) { bestX = e; btX = t; if (e < best) { bdx = tmpOut.dx; bdy = tmpOut.dy; } }
      }
      if (bestX < best) { second = best; best = bestX; bX = X; bt = btX; } else if (bestX < second) second = bestX;
    }
    res.X = bX; res.t = bt; res.score = best; res.second = second; res.dx = bdx; res.dy = bdy;
    return res;
  }

  const SIDE = [[1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12]];
  const cellRes = { X: 0, t: 0, score: 0, second: 0 };
  /**
   * Coarse read of one square from its 27 cell features: best template under a free brightness scale.
   * Coarse cells do not mind a warp that is off by a pixel, so this is used to tell empty from piece, the side and the tint.
   */
  function classifyCells(feat, s, res = cellRes) {
    const col = ((s & 7) + (s >> 3)) & 1, o = s * K;
    let best = Infinity, second = Infinity, bX = 0, bt = 0;
    const nT = L.tintKnown[col] ? 2 : 1;
    for (let X = 0; X < N_CONTENT; X++) {
      let bestX = Infinity, btX = 0;
      for (let t = 0; t < nT; t++) {
        const to = tOff(X, col, t);
        let sxy = 0, syy = 0, sxx = 0;
        for (let i = 0; i < K; i++) { const m = L.T[to + i] * gG[i % 3], a = feat[o + i]; sxy += a * m; syy += m * m; sxx += a * a; }
        let gam = syy > 0 ? sxy / syy : 1; gam = gam < 0.45 ? 0.45 : gam > 2.2 ? 2.2 : gam;
        const e = (sxx - 2 * gam * sxy + gam * gam * syy) / K / (gam * gam);
        if (e < bestX) { bestX = e; btX = t; }
      }
      if (bestX < best) { second = best; best = bestX; bX = X; bt = btX; } else if (bestX < second) second = bestX;
    }
    res.X = bX; res.t = bt; res.score = best; res.second = second;
    return res;
  }

  /** Global gain from the cell features: median ratio of each square's brightest-corner cell to the empty template. */
  function estimateGainCells(feat, contents) {
    const vals = [[], [], []];
    for (let s = 0; s < 64; s++) {
      if (contents && contents[s] !== 0) continue;
      const col = ((s & 7) + (s >> 3)) & 1, o = s * K;
      // the two top corner cells, where pieces rarely reach
      for (const c of [0, 2]) for (let ch = 0; ch < 3; ch++) vals[ch].push(feat[o + c * 3 + ch] / Math.max(1, L.bg[col * 6 + ch]));
    }
    if (vals[0].length < 8) return false;
    for (let ch = 0; ch < 3; ch++) { vals[ch].sort((a, b) => a - b); gG[ch] = vals[ch][vals[ch].length >> 1]; }
    return true;
  }

  /**
   * Read the whole board (slow path, some ten milliseconds). feat = the 64 x 27 cell features of the same picture.
   * Pass 1 on the cell features says for every square: empty or piece, which side, tinted or not. Pass 2 on the pixels
   * names the piece type among the six of that side, with a small shift search around the shift most squares agree on.
   * Returns { contents, tint, score, margin (runner-up error / best error per square), minMargin, meanScore }.
   */
  function readBoard(px, stride, feat) {
    const contents = new Int8Array(64), tint = new Uint8Array(64), score = new Float32Array(64), margin = new Float32Array(64).fill(9), res = {};
    if (!estimateGainCells(feat, null)) return null;
    for (let pass = 0; pass < 2; pass++) {
      for (let s = 0; s < 64; s++) { classifyCells(feat, s); contents[s] = cellRes.X; tint[s] = cellRes.t; margin[s] = cellRes.second / Math.max(1e-6, cellRes.score); }
      if (pass === 0 && !estimateGainCells(feat, contents)) break;
    }
    // which shift do the pieces agree on
    let sdx = 0, sdy = 0, n = 0;
    for (let s = 0; s < 64 && n < 8; s++) {
      if (!contents[s] || margin[s] < 2) continue;
      readSquare(px, stride, s, SIDE[contents[s] > 6 ? 1 : 0], [0, 0, 2], res);
      sdx += res.dx; sdy += res.dy; n++;
    }
    const shift = n ? [Math.round(sdx / n), Math.round(sdy / n), 1] : [0, 0, 1];
    let total = 0, minMargin = Infinity;
    for (let s = 0; s < 64; s++) {
      if (contents[s]) {
        const tt = tint[s];
        readSquare(px, stride, s, SIDE[contents[s] > 6 ? 1 : 0], shift, res);
        contents[s] = res.X; tint[s] = L.tintKnown[((s & 7) + (s >> 3)) & 1] ? tt : 0; score[s] = res.score;
        margin[s] = Math.min(margin[s], res.second / Math.max(1e-6, res.score));
      }
      total += score[s];
      if (margin[s] < minMargin) minMargin = margin[s];
    }
    return { contents, tint, score, margin, meanScore: total / 64, minMargin, shift };
  }

  // ------------------------------------------------------------------ save and load

  function exportCalibration() {
    if (!L.ready) return null;
    const r1 = (arr) => Array.from(arr, (v) => Math.round(v * 10) / 10);
    return {
      v: 1, S, bg: r1(L.bg), tintKnown: Array.from(L.tintKnown),
      alpha: Array.from(L.alpha, (v) => Math.round(v * 255)), pm: Array.from(L.pm, (v) => Math.round(v)),
      have: Array.from(L.have),
    };
  }
  function importCalibration(obj) {
    if (!obj || obj.v !== 1 || obj.S !== S || !obj.alpha || obj.alpha.length !== L.alpha.length) return false;
    L.bg.set(obj.bg); L.tintKnown.set(obj.tintKnown);
    for (let i = 0; i < L.alpha.length; i++) L.alpha[i] = obj.alpha[i] / 255;
    L.pm.set(obj.pm); L.have.set(obj.have);
    L.corr.fill(0); L.corrN.fill(0);
    cellsFromPixels(); rebuild();
    L.ready = true;
    return true;
  }

  Object.assign(L, { borderColour, tOff, rebuild, setTint, tintStrength, learn, calibrate, estimateGain, estimateGainCells, setGain, matchSquare, readSquare, classifyCells, readBoard, exportCalibration, importCalibration });
  return L;
}

/** Three clusters of colours, started from the darkest, the middle and the lightest sample. */
function kmeans3(samples) {
  const lum = (c) => c[0] + 2 * c[1] + c[2];
  const sorted = [...samples].sort((a, b) => lum(a) - lum(b));
  const cen = [sorted[Math.floor(sorted.length * 0.05)], sorted[sorted.length >> 1], sorted[Math.floor(sorted.length * 0.95)]].map((c) => c.slice());
  for (let it = 0; it < 8; it++) {
    const acc = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
    for (const c of samples) {
      let bk = 0, bd = Infinity;
      for (let k = 0; k < 3; k++) { const d = (c[0] - cen[k][0]) ** 2 + (c[1] - cen[k][1]) ** 2 + (c[2] - cen[k][2]) ** 2; if (d < bd) { bd = d; bk = k; } }
      acc[bk][0] += c[0]; acc[bk][1] += c[1]; acc[bk][2] += c[2]; acc[bk][3]++;
    }
    for (let k = 0; k < 3; k++) if (acc[k][3]) cen[k] = [acc[k][0] / acc[k][3], acc[k][1] / acc[k][3], acc[k][2] / acc[k][3]];
  }
  return cen;
}

function solve5(A, b) {
  const n = 5, M = new Float64Array(n * (n + 1));
  for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) M[i * (n + 1) + j] = A[i * n + j]; M[i * (n + 1) + n] = b[i]; }
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r * (n + 1) + c]) > Math.abs(M[piv * (n + 1) + c])) piv = r;
    if (Math.abs(M[piv * (n + 1) + c]) < 1e-9) return null;
    if (piv !== c) for (let j = 0; j <= n; j++) { const t = M[c * (n + 1) + j]; M[c * (n + 1) + j] = M[piv * (n + 1) + j]; M[piv * (n + 1) + j] = t; }
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r * (n + 1) + c] / M[c * (n + 1) + c];
      for (let j = c; j <= n; j++) M[r * (n + 1) + j] -= f * M[c * (n + 1) + j];
    }
  }
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = M[i * (n + 1) + n] / M[i * (n + 1) + i];
  return x;
}
