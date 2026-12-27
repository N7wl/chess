// Pure move tracker. No DOM. Runs in a phone browser (main thread or worker) and in Node.
//
// Input: for every camera frame the warped board image (RGBA, N x N, row 0 = top of the board on the laptop screen).
// Output: events (start, move, correction, takeback, unsure, occluded, lost). See docs/tracker.md.
//
// How it works, in short
//   1. 27 numbers per square (tracker-features.js), brightness-normalised against the neighbourhood.
//   2. Every square has an "observed look" (the last settled picture) and an "expected content" from the
//      tracked position. A square is active when it fits none of the looks it may have right now.
//   3. When squares are active, every legal move is scored. A move predicts new looks for a handful of
//      squares (from, to, rook, en passant victim, the squares that lose the last-move tint). The looks
//      come from templates learned on this very screen (tracker-looks.js). While a piece still slides, the
//      old content is accepted too, so a move is decided on the first frame that shows the new tint.
//   4. The decision is checked when the picture settles. If it does not fit, the tracker searches the
//      explanations one or two moves away (other move, takeback, two quick moves) and repairs, else it
//      reports the squares as unsure.
// The slow full read of all 64 squares is only used to join a game mid-way or after the board was lost.
import { createExtractor, K } from './tracker-features.js';
import { createLooks } from './tracker-looks.js';
import * as R from './tracker-rules.js';
import { createStartDetector } from './tracker-start.js';

const NONE = Object.freeze([]);
const now = (typeof performance !== 'undefined' && performance.now) ? () => performance.now() : () => Date.now();

export const DEFAULTS = {
  size: 128,
  method: 'template',   // 'template' (default) or 'set' (changed-square set matching, kept for comparison)
  actThr: 12,           // a square is active when it is this many noise units away from every look it may have
  actRel: 0.2,          // ... and by at least this share of the smallest "piece or no piece" difference (legal-move dots stay below it)
  stableThr: 9,         // a square is still when it moved less than this between two frames
  gainMin: 40,          // a move must explain at least this much
  marginFrac: 0.4,      // and beat the runner-up by this share of the change predicted on its to square
  marginMin: 40,
  fitRho: 0.4, fitAbs: 14, // a key square fits when its error is below fitRho * (size of the predicted change) + fitAbs
  betaMin: 0.5,         // share of the tint that must be visible on the from and to squares
  persistFrames: 2,     // frames a move must stay on top when the tint cannot prove it
  resStrong: 4,         // a square outside the move that changes this many times its own noise level in the same frame holds a one-frame decision back
  quietMax: 25,         // the slow learning of a square's look follows changes above this size only when they look like a change of light
  relFit: 0.7,          // repair search: a square also passes when the new content fits it this much better than the content tracked so far
  persistNoTintMs: 70,  // without any tint a piece must stand this long on its new square (it may only be passing)
  persistUserMs: 150,   // the user's own move without any tint must stand this long (a dragged piece can hover over a square)
  unsureMs: 600,        // unexplained squares are reported as unsure after this long
  settleMs: 480,        // after this long a slide is over
  stuckMs: 130,         // unexplained, still picture for this long starts the repair search
  retryMs: 320,
  lostMs: 1100,
  coverLostMs: 8000,    // a still cover (info box, menu) is waited out this long before the board counts as lost
  emaObs: 0.12,
  learnRate: 0.3,
  startFrames: 5,
  readEveryMs: 300,
};

const ROLE_FROM = 1, ROLE_TO = 2, ROLE_AUX = 3, ROLE_UNTINT = 4, ROLE_UNSEL = 5;

/**
 * @param {Partial<typeof DEFAULTS>} [opts]
 */
export function createTracker(opts = {}) {
  const P = { ...DEFAULTS, ...opts };
  const N = P.size;
  const ex = createExtractor(N);
  const looks = createLooks(ex, { light: P.light, rimCheck: P.rimCheck, rimSpread: P.rimSpread, rimDev: P.rimDev });
  const T = looks.T;

  // ---- per frame buffers (allocated once)
  const raw = new Float32Array(64 * K), f = new Float32Array(64 * K), prevF = new Float32Array(64 * K), prevRaw = new Float32Array(64 * K);
  const sat = new Float32Array(64), lum = new Float32Array(64), ratio = new Float32Array(64), gain = new Float32Array(64);
  const d0 = new Float32Array(64), tdiff = new Float32Array(64), w = new Float32Array(64);
  const active = new Uint8Array(64), activeList = new Uint8Array(64), actRun = new Uint8Array(64);
  let nActive = 0;
  // ---- per square state
  const obs = new Float32Array(64 * K), obsClean = new Float32Array(64 * K);
  const emptyLook = new Float32Array(64 * K), vE = new Float32Array(64 * 3).fill(1), emptyKnown = new Uint8Array(64);
  const aS = new Float32Array(64 * 3).fill(1);
  const toggled = new Uint8Array(64);
  const predA = new Float32Array(K), predB = new Float32Array(K);
  const obsLum = new Float32Array(64), obsMean = new Float32Array(64 * 3), vS = new Float32Array(64 * 3).fill(1);
  const sig2 = new Float32Array(64).fill(2), invSig = new Float32Array(64).fill(1 / (K * 2));
  const obsC = new Int8Array(64), obsT = new Uint8Array(64), expC = new Int8Array(64), expT = new Uint8Array(64);
  const altA = new Int8Array(64).fill(-1), altB = new Int8Array(64).fill(-1), altC = new Int8Array(64).fill(-1);
  const pend = new Uint8Array(64), pendOk = new Uint8Array(64), deadline = new Float64Array(64), maskUntil = new Float64Array(64);
  const occlSnap = new Float32Array(64 * K), occlCnt = new Uint8Array(64);
  const stillSince = new Float64Array(64).fill(-1);
  const isStuck = (s) => stillSince[s] >= 0 && lastT - stillSince[s] >= P.stuckMs;
  const occl = new Uint8Array(64), unsureSq = new Uint8Array(64), annot = new Uint8Array(64), trust = new Uint8Array(64).fill(1);
  const eminRaw = new Float32Array(64), actLvl = new Float32Array(64).fill(12);
  let selSq = -1, selCand = -1, selCount = 0;
  const colOf = new Uint8Array(64);
  for (let s = 0; s < 64; s++) colOf[s] = ((s & 7) + (s >> 3)) & 1;
  // ---- look cache, valid for one frame
  const eStamp = new Int32Array(64 * 26), eVal = new Float32Array(64 * 26);
  let stamp = 1;
  // ---- rules
  const pos = R.createPosition(), scratchA = R.createPosition(), scratchB = R.createPosition();
  const legal = R.createMoveList(), listA = R.createMoveList(), listB = R.createMoveList();
  const hOff = new Int32Array(R.MAX_MOVES + 1), hSq = new Uint8Array(R.MAX_MOVES * 8), hC = new Int8Array(R.MAX_MOVES * 8), hT = new Uint8Array(R.MAX_MOVES * 8), hRole = new Uint8Array(R.MAX_MOVES * 8);
  const tgtC = new Int8Array(64), tgtT = new Uint8Array(64);
  const s2q = new Uint8Array(64);
  let orientation = 'white', forcedOrientation = null;
  let turnKnown = true;
  let lastA = -1, lastB = -1;          // screen squares that carry the last-move tint
  /** @type {Array<any>} */
  let hist = [], redo = [];
  // ---- phase and timers
  let phase = 'searching';
  let frame = 0, lastT = 0;
  let candMove = -1, candCount = 0, candKind = 0, candSince = 0;
  let stuckSig = 0, stuckTries = 0, stuckTriedAt = -1e9;
  let stuckSince = -1, stuckRetryAt = 0, disturbedSince = -1, occluded = false, covered = false, coverStill = -1;
  let startOk = 0, lastReadT = -1e9, searchStable = 0, avgReady = false;
  let adopt = null;                     // position handed in by reset(fen), taken over on the next frame
  let confidence = 0, lastMove = null, bannedUci = null;
  let events = null;
  const avg = new Float32Array(N * N * 3), rawAvg = new Float32Array(64 * K);
  const resid = new Float32Array(K), tmpLook = new Float32Array(K);
  const timing = { frames: 0, featMs: 0, decideMs: 0, slowMs: 0, slowCalls: 0, maxMs: 0 };
  const counters = { decisions: 0, early: 0, corrections: 0, takebacks: 0, stuck: 0, reads: 0 };

  function setOrientationTables(o) {
    orientation = o;
    for (let s = 0; s < 64; s++) { const qw = (s & 7) + 8 * (7 - (s >> 3)); s2q[s] = o === 'white' ? qw : 63 - qw; }
  }
  setOrientationTables('white');
  const q2s = (q) => s2q[q]; // the mapping is its own inverse

  const emit = (e) => { if (!events) events = []; events.push(e); };

  // ------------------------------------------------------------------ looks and distances

  /**
   * Predicted look of square s with content c and tint t, written to out (27 values).
   * Same content as the settled picture: that picture plus the tint change. Other content: the square's own empty look
   * (seen, or estimated from its neighbours) plus the template difference between c and an empty square. That way a
   * prediction never depends on the template of the piece that happens to stand there now.
   */
  function predict(s, c, t, out) {
    const col = colOf[s], tn = ((c * 2 + col) * 2 + t) * K, o = s * K;
    if (c === obsC[s]) {
      const to = ((c * 2 + col) * 2 + obsT[s]) * K, v0 = vS[s * 3], v1 = vS[s * 3 + 1], v2 = vS[s * 3 + 2];
      for (let i = 0; i < K; i += 3) { out[i] = obs[o + i] + v0 * (T[tn + i] - T[to + i]); out[i + 1] = obs[o + i + 1] + v1 * (T[tn + i + 1] - T[to + i + 1]); out[i + 2] = obs[o + i + 2] + v2 * (T[tn + i + 2] - T[to + i + 2]); }
    } else {
      const to = ((0 * 2 + col) * 2 + 0) * K, v0 = vE[s * 3], v1 = vE[s * 3 + 1], v2 = vE[s * 3 + 2];
      for (let i = 0; i < K; i += 3) { out[i] = emptyLook[o + i] + v0 * (T[tn + i] - T[to + i]); out[i + 1] = emptyLook[o + i + 1] + v1 * (T[tn + i + 1] - T[to + i + 1]); out[i + 2] = emptyLook[o + i + 2] + v2 * (T[tn + i + 2] - T[to + i + 2]); }
    }
  }

  /**
   * Squared distance between the 27 values x and the best a * p + h, where a is a gain near 1 and h one offset for all
   * values (white light added or taken away). A reflection that drifts over the screen, a change of exposure and a
   * brightness error in a learned look change a square in just that way, and must not count as a change of the square.
   * A highlight changes the colour and a piece the pattern of the cells: both stay.
   */
  let A_MIN = 0.6, A_MAX = 1.6;
  let affA = 1, affH = 0;
  function aff(x, xo, p, po) {
    let sx = 0, sp = 0, sxp = 0, spp = 0, sxx = 0;
    for (let i = 0; i < K; i++) { const u = x[xo + i], v = p[po + i]; sx += u; sp += v; sxp += u * v; spp += v * v; sxx += u * u; }
    const cpp = spp - sp * sp / K, cxp = sxp - sx * sp / K, cxx = sxx - sx * sx / K;
    let a = cpp > 20 ? cxp / cpp : 1;
    a = a < A_MIN ? A_MIN : a > A_MAX ? A_MAX : a;
    affA = a; affH = (sx - a * sp) / K;
    const r = cxx - 2 * a * cxp + a * a * cpp;
    return r > 0 ? r : 0;
  }
  // (two switches, so that the two uses can be compared: the looks of candidate contents, and the activity test)
  const relight = P.relight !== false;
  const plain = P.affine !== true && P.affLook !== true, plainAct = P.affine !== true && P.affAct !== true;

  /** Squared distance (in noise units, per feature) between the current square and the predicted look of content c with tint t. */
  function eLook(s, c, t) {
    const key = s * 26 + c * 2 + t;
    if (eStamp[key] === stamp) return eVal[key];
    predict(s, c, t, predC);
    let sum = 0;
    if (plain) { const o = s * K; for (let i = 0; i < K; i++) { const d = f[o + i] - predC[i]; sum += d * d; } }
    else sum = aff(f, s * K, predC, 0);
    const val = sum * invSig[s];
    eStamp[key] = stamp; eVal[key] = val;
    return val;
  }
  const predC = new Float32Array(K);

  /** As eLook, but the cell that fits worst is left out (a mouse pointer, a badge or a label on the square). Not cached. */
  function eLookR(s, c, t) {
    predict(s, c, t, predB);
    const o = s * K;
    let a = 1, h = 0;
    if (!plain) { aff(f, o, predB, 0); a = affA; h = affH; }
    let sum = 0, worst = 0;
    for (let i = 0; i < K; i += 3) {
      const x = f[o + i] - a * predB[i] - h, y = f[o + i + 1] - a * predB[i + 1] - h, z = f[o + i + 2] - a * predB[i + 2] - h, d = x * x + y * y + z * z;
      sum += d; if (d > worst) worst = d;
    }
    return (sum - worst) * invSig[s];
  }

  /** Size of the difference between two predicted looks of a square (same units as eLook). */
  function lookDist(s, c1, t1, c2, t2) {
    if (c1 === c2 && t1 === t2) return 0;
    predict(s, c1, t1, predA); predict(s, c2, t2, predB);
    let sum = 0;
    if (plain) for (let i = 0; i < K; i++) { const d = predA[i] - predB[i]; sum += d * d; }
    else sum = aff(predA, 0, predB, 0);
    return sum * invSig[s];
  }

  let mlBest = 0;
  /** Smallest eLook over the contents the square may show right now if its content becomes cNew with tint tNew. */
  function minLook(s, cNew, tNew, isTo) {
    let m = eLook(s, cNew, tNew); mlBest = cNew;
    const c0 = expC[s];
    let e;
    if (c0 !== cNew) { e = eLook(s, c0, tNew); if (e < m) { m = e; mlBest = c0; } }
    const a = altA[s];
    if (a >= 0) {
      if (a !== cNew && a !== c0) { e = eLook(s, a, tNew); if (e < m) { m = e; mlBest = a; } }
      const b = altB[s];
      if (b >= 0) {
        if (b !== cNew && b !== c0) { e = eLook(s, b, tNew); if (e < m) { m = e; mlBest = b; } }
        const c = altC[s];
        if (c >= 0 && c !== cNew && c !== c0) { e = eLook(s, c, tNew); if (e < m) { m = e; mlBest = c; } }
      }
    }
    if (isTo && cNew !== 0 && c0 !== 0) { e = eLook(s, 0, tNew); if (e < m) { m = e; mlBest = 0; } }
    return m;
  }

  /** Is the tint visibly different from no tint on squares of this colour? */
  function tintDistinct(col) { return looks.tintKnown[col] > 0 && looks.tintStrength(col) > 60; }

  /**
   * Is the background of square s tinted, going by the cells that show plain or tinted background whatever stands or
   * slides on the square? Returns the mean share of the cells that speak (near 0 = plain, near 1 = tinted).
   * -1 = fewer than two cells speak. -2 = some show the tint and others the plain colour: something lies over a part
   * of the square (a piece held over it), no reading.
   */
  function bgTint(s) {
    const col = colOf[s], o = s * K, t0 = (col * 2) * K, t1 = t0 + K, v0 = vE[s * 3], v1 = vE[s * 3 + 1], v2 = vE[s * 3 + 2], tol = 9 * sig2[s];
    let sT = 0, sP = 0, nT = 0, nP = 0;
    for (let i = 0; i < K; i += 3) {
      const da = v0 * (T[t1 + i] - T[t0 + i]), db = v1 * (T[t1 + i + 1] - T[t0 + i + 1]), dc = v2 * (T[t1 + i + 2] - T[t0 + i + 2]);
      const dd = da * da + db * db + dc * dc;
      if (dd < 150) return -1;
      const xa = f[o + i] - emptyLook[o + i], xb = f[o + i + 1] - emptyLook[o + i + 1], xc = f[o + i + 2] - emptyLook[o + i + 2];
      const b = (xa * da + xb * db + xc * dc) / dd;
      // (a cell half under a piece can land anywhere between the two colours: only the ends count)
      if (b < -0.3 || b > 1.3 || (b > 0.25 && b < 0.75)) continue;
      const ra = xa - b * da, rb = xb - b * db, rc = xc - b * dc;
      // (tight: a white piece on a pale square is close to the plain background, and must not pass for it)
      if (ra * ra + rb * rb + rc * rc > (P.cellTol ?? 0.03) * dd + tol) continue;
      if (b > 0.5) { sT += b; nT++; } else { sP += b; nP++; }
    }
    if (nT && nP) return -2;
    if (nT >= 2) return sT / nT;
    if (nP >= 2) return sP / nP;
    return -1;
  }

  /**
   * The background colour of square s in this frame, read from the pixels at its rim (where no piece stands), against
   * the square's own plain look: is it plain, tinted, or something else? This is the most direct reading of the
   * highlight, whatever stands, slides or is held on the square.
   * Returns 1 and sets tpBeta[s] (0 = plain, 1 = tinted) when the rim shows a clean colour on the line from plain to
   * tinted. Returns 2 when it shows another clean colour and the highlight of this square colour is still a guess
   * (tpBeta = 1, the colour is in tpShift). Returns 0 when there is no reading.
   */
  const tpStamp = new Int32Array(64), tpOk = new Uint8Array(64), tpBeta = new Float32Array(64), tpShift = new Float32Array(64 * 3), bcol = new Float32Array(3);
  function tintPix(s) {
    if (tpStamp[s] === stamp) return tpOk[s];
    tpStamp[s] = stamp; tpOk[s] = 0;
    if (P.pixTint === false || !lastRgba || emptyKnown[s] < 2 || w[s] === 0 || sat[s] > 0) return 0;
    if (looks.borderColour(lastRgba, 4, s, bcol, 0) > 0.12) return 0;
    const col = colOf[s], o = s * K, inv = 1 / (gain[s] > 0.05 ? gain[s] : 0.05), TM = looks.Tmean, m0 = (col * 2) * 3, m1 = m0 + 3;
    let p0 = 0, p1 = 0, p2 = 0;
    for (let i = 0; i < K; i += 3) { p0 += emptyLook[o + i]; p1 += emptyLook[o + i + 1]; p2 += emptyLook[o + i + 2]; }
    const xa = bcol[0] * inv - p0 / 9, xb = bcol[1] * inv - p1 / 9, xc = bcol[2] * inv - p2 / 9;
    const da = vE[s * 3] * (TM[m1] - TM[m0]), db = vE[s * 3 + 1] * (TM[m1 + 1] - TM[m0 + 1]), dc = vE[s * 3 + 2] * (TM[m1 + 2] - TM[m0 + 2]);
    const dd = da * da + db * db + dc * dc, tol = 12 * sig2[s] + 20;
    if (dd >= 150) {
      const b = (xa * da + xb * db + xc * dc) / dd;
      const ra = xa - b * da, rb = xb - b * db, rc = xc - b * dc;
      if (b > -0.3 && b < 1.3 && ra * ra + rb * rb + rc * rc <= 0.04 * dd + tol) { tpBeta[s] = b; tpOk[s] = 1; return 1; }
    }
    if (looks.tintKnown[col] < 2) {
      // a clean colour off that line: plain if it is close to the plain look, else a highlight of a colour not seen yet
      const x2 = xa * xa + xb * xb + xc * xc;
      if (x2 <= tol) { tpBeta[s] = 0; tpOk[s] = 1; return 1; }
      const sa = xa / vE[s * 3], sb = xb / vE[s * 3 + 1], sc = xc / vE[s * 3 + 2], chroma = Math.min(chromaShift(col, sa, sb, sc), tintShift(col, sa, sb, sc));
      if (chroma >= 12 && chroma >= 0.3 * (Math.abs(sa) + Math.abs(sb) + Math.abs(sc))) { tpShift[s * 3] = sa; tpShift[s * 3 + 1] = sb; tpShift[s * 3 + 2] = sc; tpBeta[s] = 1; tpOk[s] = 2; return 2; }
    }
    return 0;
  }

  /**
   * Share of the tint that square s shows, given content c: 0 = plain, 1 = tinted. betaSure says whether the reading
   * can be trusted: the square looks like content c in one of its two tint states (or a blend of them), or, while a
   * piece slides in or out, enough cells show the bare background. A dragged piece held over a square gives neither,
   * and the number then means nothing.
   */
  let betaSure = true;
  function beta(s, c) {
    if (tintPix(s)) { betaSure = true; return tpBeta[s]; }
    const E = lookDist(s, c, 1, c, 0);
    let b = 1;
    if (E >= 1e-6) {
      const e0 = eLook(s, c, 0), e1 = eLook(s, c, 1);
      b = (e0 - e1 + E) / (2 * E);
      if ((e0 < e1 ? e0 : e1) <= P.fitRho * E + P.fitAbs) { betaSure = true; return b; }
    }
    if (P.cellTint !== false && emptyKnown[s]) { const bc = bgTint(s); if (bc >= 0) { betaSure = true; return bc; } }
    betaSure = false;
    return b;
  }

  function refreshV(s) {
    const o = s * K;
    let m0 = 0, m1 = 0, m2 = 0;
    for (let i = 0; i < K; i += 3) { m0 += obs[o + i]; m1 += obs[o + i + 1]; m2 += obs[o + i + 2]; }
    m0 /= 9; m1 /= 9; m2 /= 9;
    obsMean[s * 3] = m0; obsMean[s * 3 + 1] = m1; obsMean[s * 3 + 2] = m2;
    obsLum[s] = (m0 + 2 * m1 + m2) * 0.25;
    const mo = ((obsC[s] * 2 + colOf[s]) * 2 + obsT[s]) * 3, me = ((0 * 2 + colOf[s]) * 2 + 0) * 3, TM = looks.Tmean;
    // contrast scale of this square (how much one unit of template difference shows here), see estimateSlopes
    vS[s * 3] = vE[s * 3] = aS[s * 3]; vS[s * 3 + 1] = vE[s * 3 + 1] = aS[s * 3 + 1]; vS[s * 3 + 2] = vE[s * 3 + 2] = aS[s * 3 + 2];
    // the empty look of this square: its own picture while it is empty and plain. A square never seen empty gets the
    // empty template at this square's contrast, shifted so that what stands there now comes out at its real brightness
    // (stray light on the screen adds the same amount to a piece and to the empty square behind it)
    // (not while a mark or a panel lies over it: then obs holds that, and the look from before is kept)
    if (obsC[s] === 0 && obsT[s] === 0) { if (!annot[s]) { for (let i = 0; i < K; i++) emptyLook[o + i] = obs[o + i]; emptyKnown[s] = 2; } }
    else if (obsC[s] === 0 && obsT[s] === 1 && emptyKnown[s] < 2 && !annot[s] && looks.tintKnown[colOf[s]] === 2 && P.emptyFromTinted !== false) {
      // seen empty with the highlight on it, and the highlight of this square colour is known: take it off again
      const t0 = ((0 * 2 + colOf[s]) * 2 + 0) * K, t1 = t0 + K;
      for (let i = 0; i < K; i++) emptyLook[o + i] = obs[o + i] - aS[s * 3 + (i % 3)] * (T[t1 + i] - T[t0 + i]);
      emptyKnown[s] = 2;
    }
    else if (emptyKnown[s] === 0 || (emptyKnown[s] === 1 && !annot[s] && obsT[s] === 0)) {
      // (a tinted square or one with a mark drawn over it is no anchor: the look from before stays)
      const te = ((0 * 2 + colOf[s]) * 2 + 0) * K, sure = !annot[s] && obsT[s] === 0;
      // first choice: what empty squares of the same colour nearby look like right now (two steps away at most)
      const sx = s & 7, sy = s >> 3;
      let n = 0, n0 = 0, n1 = 0, n2 = 0, lo = 1e9, hi = -1e9;
      const LV = looks.V || null, LB = looks.V ? looks.Badd : null;
      if (P.nearEmpty !== false) for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        if ((dx + dy) & 1) continue;
        const x = sx + dx, y = sy + dy;
        if (x < 0 || x > 7 || y < 0 || y > 7) continue;
        const q = y * 8 + x;
        if (q === s || obsC[q] !== 0 || obsT[q] !== 0 || annot[q] || pend[q] || occl[q] || unsureSq[q] || sat[q] > 0) continue;
        // (each square carries the light it had when the looks were learned: a band of flicker, a shadow. That is
        // taken out of the neighbour and the square's own is put in)
        const iv = LV ? 1 / (LV[q] > 0.05 ? LV[q] : 0.05) : 1;
        const q0 = (obsMean[q * 3] - (LB ? LB[q * 3] : 0)) * iv, q1 = (obsMean[q * 3 + 1] - (LB ? LB[q * 3 + 1] : 0)) * iv, q2 = (obsMean[q * 3 + 2] - (LB ? LB[q * 3 + 2] : 0)) * iv;
        if (q1 < lo) lo = q1; if (q1 > hi) hi = q1;
        n0 += q0; n1 += q1; n2 += q2; n++;
      }
      // the neighbours must agree with each other, else the light is uneven here (glare) and they say little
      if (n >= 2 && hi - lo < (P.nearSpread ?? 0.06) * (hi + lo) * 0.5 + 2) {
        const v = LV ? LV[s] : 1;
        n0 = n0 / n * v + (LB ? LB[s * 3] : 0); n1 = n1 / n * v + (LB ? LB[s * 3 + 1] : 0); n2 = n2 / n * v + (LB ? LB[s * 3 + 2] : 0);
        for (let i = 0; i < K; i += 3) { emptyLook[o + i] = n0; emptyLook[o + i + 1] = n1; emptyLook[o + i + 2] = n2; }
      } else for (let ch = 0; ch < 3; ch++) {
        const a = aS[s * 3 + ch], b = sure ? obsMean[s * 3 + ch] - a * TM[mo + ch] : 0;
        for (let i = ch; i < K; i += 3) emptyLook[o + i] = a * T[te + i] + b;
      }
      emptyKnown[s] = 1;
    }
    // smallest difference between an empty square and any piece on it, the yardstick for "something really changed here"
    const col = colOf[s], e0 = ((0 * 2 + col) * 2) * K, v0 = vE[s * 3], v1 = vE[s * 3 + 1], v2 = vE[s * 3 + 2];
    let best = Infinity;
    for (let X = 1; X <= 12; X++) {
      const a = ((X * 2 + col) * 2) * K;
      let sum = 0;
      if (plain) for (let i = 0; i < K; i += 3) { const x = v0 * (T[a + i] - T[e0 + i]), y = v1 * (T[a + i + 1] - T[e0 + i + 1]), z = v2 * (T[a + i + 2] - T[e0 + i + 2]); sum += x * x + y * y + z * z; }
      else {
        for (let i = 0; i < K; i += 3) { predA[i] = v0 * T[a + i]; predA[i + 1] = v1 * T[a + i + 1]; predA[i + 2] = v2 * T[a + i + 2]; predB[i] = v0 * T[e0 + i]; predB[i + 1] = v1 * T[e0 + i + 1]; predB[i + 2] = v2 * T[e0 + i + 2]; }
        sum = Math.min(aff(predA, 0, predB, 0), aff(predB, 0, predA, 0));
      }
      if (sum < best) best = sum;
    }
    eminRaw[s] = best;
    actLvl[s] = Math.max(P.actThr, P.actRel * best * invSig[s]);
  }
  /**
   * Contrast scale of every square, per colour channel: neighbouring light and dark empty squares share the same stray
   * light and differ by (light - dark) x scale, so their difference gives the scale without the stray light. Brightness
   * alone cannot: haze on the screen brightens a dark square by a far larger factor than a light one.
   */
  const pairNum = new Float32Array(112 * 3), pairDen = new Float32Array(112 * 3), pairOk = new Uint8Array(112), useSq = new Uint8Array(64);
  let slopesReady = false;
  function estimateSlopes() {
    const TM = looks.Tmean;
    for (let q = 0; q < 64; q++) useSq[q] = (obsC[q] === 0 && !pend[q] && !occl[q] && !unsureSq[q] && !annot[q] && sat[q] < 0.2) ? 1 : 0;
    let gN0 = 0, gN1 = 0, gN2 = 0, gD0 = 0, gD1 = 0, gD2 = 0;
    for (let p = 0; p < 112; p++) {
      const q = p < 56 ? (p / 7 | 0) * 8 + p % 7 : p - 56, r = p < 56 ? q + 1 : q + 8;
      pairOk[p] = useSq[q] & useSq[r];
      if (!pairOk[p]) continue;
      const mq = ((0 * 2 + colOf[q]) * 2 + obsT[q]) * 3, mr = ((0 * 2 + colOf[r]) * 2 + obsT[r]) * 3;
      for (let ch = 0; ch < 3; ch++) {
        const dx = TM[mq + ch] - TM[mr + ch], dy = obsMean[q * 3 + ch] - obsMean[r * 3 + ch];
        pairNum[p * 3 + ch] = dx * dy; pairDen[p * 3 + ch] = dx * dx;
      }
      gN0 += pairNum[p * 3]; gN1 += pairNum[p * 3 + 1]; gN2 += pairNum[p * 3 + 2]; gD0 += pairDen[p * 3]; gD1 += pairDen[p * 3 + 1]; gD2 += pairDen[p * 3 + 2];
    }
    const gAll = gD0 + gD1 + gD2 > 1 ? (gN0 + gN1 + gN2) / (gD0 + gD1 + gD2) : 1;
    for (let s = 0; s < 64; s++) {
      const sx = s & 7, sy = s >> 3;
      let n0 = 0, n1 = 0, n2 = 0, d0_ = 0, d1 = 0, d2 = 0, n = 0;
      for (let rad = 2; rad <= 3 && n < 4; rad++) {
        n0 = n1 = n2 = d0_ = d1 = d2 = 0; n = 0;
        const x0 = sx - rad < 0 ? 0 : sx - rad, x1 = sx + rad > 7 ? 7 : sx + rad, y0 = sy - rad < 0 ? 0 : sy - rad, y1 = sy + rad > 7 ? 7 : sy + rad;
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          if (x < x1) { const p = y * 7 + x; if (pairOk[p]) { n0 += pairNum[p * 3]; n1 += pairNum[p * 3 + 1]; n2 += pairNum[p * 3 + 2]; d0_ += pairDen[p * 3]; d1 += pairDen[p * 3 + 1]; d2 += pairDen[p * 3 + 2]; n++; } }
          if (y < y1) { const p = 56 + y * 8 + x; if (pairOk[p]) { n0 += pairNum[p * 3]; n1 += pairNum[p * 3 + 1]; n2 += pairNum[p * 3 + 2]; d0_ += pairDen[p * 3]; d1 += pairDen[p * 3 + 1]; d2 += pairDen[p * 3 + 2]; n++; } }
        }
      }
      // a channel in which light and dark squares hardly differ takes the scale of all channels together
      const all = n >= 4 && d0_ + d1 + d2 > 1 ? (n0 + n1 + n2) / (d0_ + d1 + d2) : gAll;
      const lim = n * 400;
      let a0 = n >= 4 && d0_ > lim ? n0 / d0_ : all, a1 = n >= 4 && d1 > lim ? n1 / d1 : all, a2 = n >= 4 && d2 > lim ? n2 / d2 : all;
      a0 = a0 < 0.3 ? 0.3 : a0 > 3 ? 3 : a0; a1 = a1 < 0.3 ? 0.3 : a1 > 3 ? 3 : a1; a2 = a2 < 0.3 ? 0.3 : a2 > 3 ? 3 : a2;
      if (slopesReady) { aS[s * 3] += 0.5 * (a0 - aS[s * 3]); aS[s * 3 + 1] += 0.5 * (a1 - aS[s * 3 + 1]); aS[s * 3 + 2] += 0.5 * (a2 - aS[s * 3 + 2]); }
      else { aS[s * 3] = a0; aS[s * 3 + 1] = a1; aS[s * 3 + 2] = a2; }
    }
    slopesReady = true;
  }
  function refreshAllV() {
    for (let s = 0; s < 64; s++) { const o = s * K; let m0 = 0, m1 = 0, m2 = 0; for (let i = 0; i < K; i += 3) { m0 += obs[o + i]; m1 += obs[o + i + 1]; m2 += obs[o + i + 2]; } obsMean[s * 3] = m0 / 9; obsMean[s * 3 + 1] = m1 / 9; obsMean[s * 3 + 2] = m2 / 9; }
    estimateSlopes();
    for (let s = 0; s < 64; s++) refreshV(s);
    stamp++;
  }

  // ------------------------------------------------------------------ per frame: normalise and find active squares

  const medBuf = new Float32Array(25);
  function median(n) {
    for (let i = 1; i < n; i++) { const x = medBuf[i]; let j = i - 1; while (j >= 0 && medBuf[j] > x) { medBuf[j + 1] = medBuf[j]; j--; } medBuf[j + 1] = x; }
    return n & 1 ? medBuf[n >> 1] : 0.5 * (medBuf[(n >> 1) - 1] + medBuf[n >> 1]);
  }
  // 0 = brightness varies smoothly (3x3 neighbourhood), 1 = bands along the rows, 2 = bands along the columns
  let gainMode = 0, aniH = 0, aniV = 0;
  function localGain(s, useTrust) {
    const sx = s & 7, sy = s >> 3;
    if (gainMode !== 0) {
      // flicker bands: the brightness changes quickly across the bands and hardly along them, so only squares of the
      // same band vote
      for (let rad = 2; rad <= 7; rad++) {
        let n = 0;
        if (gainMode === 1) { const x0 = sx - rad < 0 ? 0 : sx - rad, x1 = sx + rad > 7 ? 7 : sx + rad; for (let x = x0; x <= x1; x++) { const q = sy * 8 + x; if (!useTrust || trust[q]) medBuf[n++] = ratio[q]; } }
        else { const y0 = sy - rad < 0 ? 0 : sy - rad, y1 = sy + rad > 7 ? 7 : sy + rad; for (let y = y0; y <= y1; y++) { const q = y * 8 + sx; if (!useTrust || trust[q]) medBuf[n++] = ratio[q]; } }
        if (n >= 3) return median(n);
      }
    }
    for (let rad = 1; rad <= 3; rad++) {
      let n = 0;
      const y0 = sy - rad < 0 ? 0 : sy - rad, y1 = sy + rad > 7 ? 7 : sy + rad, x0 = sx - rad < 0 ? 0 : sx - rad, x1 = sx + rad > 7 ? 7 : sx + rad;
      if (rad === 3 && !useTrust) break;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const q = y * 8 + x; if (!useTrust || trust[q]) { if (n < 25) medBuf[n++] = ratio[q]; } }
      if (n >= 3 || (!useTrust && n >= 1)) return median(n);
    }
    return 1;
  }
  /** Do the brightness ratios change faster down the board than across it (or the other way round)? */
  function bandDirection() {
    let h = 0, v = 0;
    for (let s = 0; s < 64; s++) {
      if (!trust[s]) continue;
      if ((s & 7) < 7 && trust[s + 1]) { let d = ratio[s] - ratio[s + 1]; if (d < 0) d = -d; h += d > 0.05 ? 0.05 : d; }
      if (s < 56 && trust[s + 8]) { let d = ratio[s] - ratio[s + 8]; if (d < 0) d = -d; v += d > 0.05 ? 0.05 : d; }
    }
    aniH += 0.2 * (h - aniH); aniV += 0.2 * (v - aniV);
    // about 56 pairs each way: 0.45 is a mean step of 0.8 % between neighbours
    if (gainMode === 0) { if (aniV > 0.45 && aniV > 2.2 * aniH) gainMode = 1; else if (aniH > 0.45 && aniH > 2.2 * aniV) gainMode = 2; }
    else if (gainMode === 1) { if (aniV < 0.3 || aniV < 1.5 * aniH) gainMode = 0; }
    else if (aniH < 0.3 || aniH < 1.5 * aniV) gainMode = 0;
  }

  function normalise(t) {
    for (let s = 0, o = 0; s < 64; s++) {
      let l = 0;
      for (let i = 0; i < K; i += 3, o += 3) l += raw[o] + 2 * raw[o + 1] + raw[o + 2];
      lum[s] = l / 36;
      ratio[s] = lum[s] / (obsLum[s] > 1 ? obsLum[s] : 1);
      // squares whose stored look is stale or hidden do not vote on the brightness field
      trust[s] = (pend[s] || occl[s] || unsureSq[s] || annot[s] || sat[s] >= 0.3) ? 0 : 1;
    }
    bandDirection();
    let deviant = 0;
    for (let s = 0; s < 64; s++) { gain[s] = localGain(s, true); if (trust[s] && Math.abs(ratio[s] / gain[s] - 1) > 0.1) { trust[s] = 2; deviant++; } }
    if (deviant) {
      // a square that changed a lot must not pull its neighbours' brightness estimate
      for (let s = 0; s < 64; s++) if (trust[s] === 2) trust[s] = 0;
      for (let s = 0; s < 64; s++) gain[s] = localGain(s, true);
    }
    stamp++;
    nActive = 0;
    for (let s = 0, o = 0; s < 64; s++) {
      const inv = 1 / (gain[s] > 0.05 ? gain[s] : 0.05), is = invSig[s];
      let a = 0, b = 0, worst = 0;
      if (plainAct) {
        for (let cell = 0; cell < 9; cell++) {
          let c = 0;
          for (let i = 0; i < 3; i++, o++) {
            const v = raw[o] * inv; const dt = v - prevF[o]; b += dt * dt;
            f[o] = v;
            const d = v - obs[o]; c += d * d;
          }
          a += c; if (c > worst) worst = c;
        }
      } else {
        const o0 = o;
        for (let i = 0; i < K; i++, o++) { const v = raw[o] * inv; const dt = v - prevF[o]; b += dt * dt; f[o] = v; }
        a = aff(f, o0, obs, o0);
        if (a * is > actLvl[s]) {
          const ga = affA, gh = affH;
          for (let q = o0; q < o; q += 3) { const x = f[q] - ga * obs[q] - gh, y = f[q + 1] - ga * obs[q + 1] - gh, z = f[q + 2] - ga * obs[q + 2] - gh, c = x * x + y * y + z * z; if (c > worst) worst = c; }
        }
      }
      tdiff[s] = b * is;
      // Lighting: the square looks as stored, only a little brighter or with some white light added (a reflection that
      // drifts over the screen, the exposure settling). Then the stored look is re-lit and nothing has changed. The gain
      // may only move a little per frame, so a piece that leaves a square (its pattern goes, which a gain of zero would
      // also "explain") never passes for lighting.
      // (only a slow change counts: a highlight that comes or goes is a jump, even in a frame that blends before and after)
      if (relight && a * is > 4 && a * is < 0.7 * actLvl[s] && b * is < P.stableThr && !pend[s] && !annot[s] && sat[s] === 0) {
        A_MIN = 0.88; A_MAX = 1.14;
        const o0 = s * K, r = aff(f, o0, obs, o0);
        A_MIN = 0.6; A_MAX = 1.6;
        if (r * is < 0.4 * actLvl[s] && r < 0.35 * a) {
          const ga = affA, gh = affH, same = obsC[s] === 0 && obsT[s] === 0;
          for (let q = o0; q < o0 + K; q++) { obs[q] = ga * obs[q] + gh; if (same || emptyKnown[s]) emptyLook[q] = same ? obs[q] : ga * emptyLook[q] + gh; }
          for (let ch = 0; ch < 3; ch++) { obsMean[s * 3 + ch] = ga * obsMean[s * 3 + ch] + gh; vS[s * 3 + ch] *= ga; vE[s * 3 + ch] *= ga; }
          obsLum[s] = ga * obsLum[s] + gh;
          a = r; worst = 0;
        }
      }
      // the cell that differs most is left out: the mouse pointer, a badge in a corner or a dot in the middle changes one
      // cell, a piece that comes or goes changes several
      let d = (P.robustAct === true ? a - worst : a) * is;
      if (pend[s]) { d = minLook(s, expC[s], expT[s], false); if (d > actLvl[s] && P.robustPend !== false) { const r = eLookR(s, expC[s], expT[s]); if (r < d) d = r; } }
      else if (annot[s]) { let c = 0; if (plainAct) for (let i = 0, q = s * K; i < K; i++, q++) { const x = f[q] - obsClean[q]; c += x * x; } else c = aff(f, s * K, obsClean, s * K); c *= is; if (c < d) d = c; }
      d0[s] = d;
      w[s] = (sat[s] >= 0.85 || t < maskUntil[s] || occl[s]) ? 0 : 1;
      const act = w[s] > 0 && d > actLvl[s] ? 1 : 0;
      active[s] = act;
      actRun[s] = act ? (actRun[s] < 250 ? actRun[s] + 1 : 250) : 0;
      if (act) activeList[nActive++] = s;
    }
  }

  function quietUpdate() {
    const a = P.emaObs;
    for (let s = 0; s < 64; s++) {
      // (w = 0: burnt out, covered, or on the path of a sliding piece, which must not be learned as the square's look)
      if (pend[s] || active[s] || occl[s] || unsureSq[s] || w[s] === 0) continue;
      const o = s * K;
      // a legal-move dot in the middle of the square is not the square's look: when the middle cell alone stands out,
      // nothing is learned (the dot sits on the very square the piece is about to move to, and the look of that square
      // is needed again when the piece leaves it)
      if (P.dotGuard === true && d0[s] > 3) {
        const x = f[o + 12] - obs[o + 12], y = f[o + 13] - obs[o + 13], z = f[o + 14] - obs[o + 14];
        if ((x * x + y * y + z * z) * invSig[s] > 0.6 * d0[s]) continue;
      }
      // Only light is learned here: a change well above the noise that a little more or less light does not explain
      // is something on the square (a piece held over it, a dot, a pointer), and following it would wear the stored
      // look away bit by bit
      if (P.quietMax > 0 && d0[s] > P.quietMax && aff(f, o, obs, o) * invSig[s] > 0.35 * d0[s]) continue;
      let e = 0;
      if (obsC[s] === 0 && obsT[s] === 0 && !annot[s]) for (let i = 0; i < K; i++) { const d = f[o + i] - obs[o + i]; e += d * d; emptyLook[o + i] = obs[o + i] += a * d; }
      else for (let i = 0; i < K; i++) { const d = f[o + i] - obs[o + i]; e += d * d; obs[o + i] += a * d; }
      // noise level of this square: follows down fast, up slowly and never by a jump (a faint mark must not pass as noise)
      const cur = sig2[s], m = plainAct ? e / K : d0[s] * cur;
      let s2 = m < cur ? cur + 0.06 * (m - cur) : cur + 0.01 * ((m > 4 * cur ? 4 * cur : m) - cur);
      if (s2 < 0.6) s2 = 0.6;
      sig2[s] = s2; invSig[s] = 1 / (K * s2);
      actLvl[s] = Math.max(P.actThr, P.actRel * eminRaw[s] * invSig[s]);
    }
  }

  // ------------------------------------------------------------------ position bookkeeping

  function buildHyps() {
    legal.n = 0;
    if (turnKnown) R.genLegal(pos, legal, pos.turn);
    else { R.genLegal(pos, legal, 0); R.genLegal(pos, legal, 1, true); }
    const b = pos.board;
    let n = 0;
    for (let i = 0; i < legal.n; i++) {
      hOff[i] = n;
      const from = legal.from[i], to = legal.to[i], promo = legal.promo[i], flag = legal.flag[i];
      const M = b[from], side = M > 6 ? 1 : 0, Pc = promo ? promo + side * 6 : M;
      const sf = q2s(from), st = q2s(to);
      hSq[n] = sf; hC[n] = 0; hT[n] = 1; hRole[n++] = ROLE_FROM;
      hSq[n] = st; hC[n] = Pc; hT[n] = 1; hRole[n++] = ROLE_TO;
      let x1 = -1, x2 = -1;
      if (flag === R.F_CASTLE_K) { x1 = q2s(to + 1); x2 = q2s(to - 1); hSq[n] = x1; hC[n] = 0; hT[n] = 0; hRole[n++] = ROLE_AUX; hSq[n] = x2; hC[n] = R.WR + side * 6; hT[n] = 0; hRole[n++] = ROLE_AUX; }
      else if (flag === R.F_CASTLE_Q) { x1 = q2s(to - 2); x2 = q2s(to + 1); hSq[n] = x1; hC[n] = 0; hT[n] = 0; hRole[n++] = ROLE_AUX; hSq[n] = x2; hC[n] = R.WR + side * 6; hT[n] = 0; hRole[n++] = ROLE_AUX; }
      else if (flag === R.F_EP) { x1 = q2s(side === 0 ? to - 8 : to + 8); hSq[n] = x1; hC[n] = 0; hT[n] = 0; hRole[n++] = ROLE_AUX; }
      for (let k = 0; k < 3; k++) {
        const o = k === 0 ? lastA : k === 1 ? lastB : selSq;
        if (o < 0 || o === sf || o === st || (k === 2 && (o === lastA || o === lastB))) continue;
        if (o === x1 || o === x2) continue; // an aux square is predicted untinted already
        hSq[n] = o; hC[n] = b[s2q[o]]; hT[n] = 0; hRole[n++] = k === 2 ? ROLE_UNSEL : ROLE_UNTINT;
      }
    }
    hOff[legal.n] = n;
    candMove = -1; candCount = 0;
  }

  function fenNow() { return R.toFen(pos); }

  function addAlt(s, c) {
    if (c < 0 || c === expC[s] || c === altA[s] || c === altB[s] || c === altC[s]) return;
    if (altA[s] < 0) altA[s] = c; else if (altB[s] < 0) altB[s] = c; else altC[s] = c;
  }
  function clearAlts(s) { altA[s] = altB[s] = altC[s] = -1; }

  /** The square is now expected to show content c with tint tt. The old acceptable contents stay acceptable while it settles. */
  function expect(s, c, tt, t, isTo, instant) {
    const old = expC[s], a = altA[s], b = altB[s], cc = altC[s];
    clearAlts(s);
    expC[s] = c; expT[s] = tt;
    if (!instant) { addAlt(s, old); addAlt(s, a); addAlt(s, b); addAlt(s, cc); if (isTo && c !== 0 && old !== 0) addAlt(s, 0); }
    pend[s] = (c !== obsC[s] || tt !== obsT[s] || altA[s] >= 0) ? 1 : 0;
    pendOk[s] = 0; deadline[s] = t + P.settleMs;
  }

  /** Squares that a piece sliding from a to b passes over are ignored until the slide is over. */
  function maskPath(a, b, t) {
    const ax = a & 7, ay = a >> 3, bx = b & 7, by = b >> 3, dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    if (len2 <= 1) return;
    const x0 = Math.min(ax, bx), x1 = Math.max(ax, bx), y0 = Math.min(ay, by), y1 = Math.max(ay, by);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const s = y * 8 + x; if (s === a || s === b) continue;
      const tt = ((x - ax) * dx + (y - ay) * dy) / len2, px = ax + tt * dx - x, py = ay + tt * dy - y;
      if (px * px + py * py < 0.3) maskUntil[s] = t + P.settleMs;
    }
  }
  function onPath(a, b, s) {
    const ax = a & 7, ay = a >> 3, bx = b & 7, by = b >> 3, dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy, x = s & 7, y = s >> 3;
    if (len2 === 0) return false;
    let tt = ((x - ax) * dx + (y - ay) * dy) / len2; tt = tt < 0 ? 0 : tt > 1 ? 1 : tt;
    const px = ax + tt * dx - x, py = ay + tt * dy - y;
    return px * px + py * py < 0.55;
  }

  function pushHistory(i, uci, san) {
    const before = R.copyPosition(R.createPosition(), pos);
    hist.push({ before, from: legal.from[i], to: legal.to[i], promo: legal.promo[i], flag: legal.flag[i], uci, san, tintA: lastA, tintB: lastB, verified: false, turnKnown });
  }

  /** Apply legal move i of the current position. */
  function applyMove(i, t, early, conf, quiet) {
    const from = legal.from[i], to = legal.to[i], promo = legal.promo[i], flag = legal.flag[i];
    const uci = R.uciOf(from, to, promo);
    const mover = pos.board[from] > 6 ? 1 : 0;
    let san = uci;
    if (turnKnown) san = R.sanOf(pos, legal, i);
    else { pos.turn = mover; R.genLegal(pos, listA, mover); const j = R.findMove(listA, from, to, promo); if (j >= 0) san = R.sanOf(pos, listA, j); }
    pushHistory(i, uci, san);
    const sf = q2s(from), st = q2s(to);
    for (let k = hOff[i]; k < hOff[i + 1]; k++) expect(hSq[k], hC[k], hT[k], t, hRole[k] === ROLE_TO, false);
    if (early) maskPath(sf, st, t);
    if (early && (flag === R.F_CASTLE_K || flag === R.F_CASTLE_Q)) maskPath(q2s(flag === R.F_CASTLE_K ? to + 1 : to - 2), q2s(flag === R.F_CASTLE_K ? to - 1 : to + 1), t);
    pos.turn = mover;
    R.makeMove(pos, from, to, promo, flag);
    turnKnown = true;
    lastA = sf; lastB = st; selSq = -1;
    if (redo.length) { const top = redo[redo.length - 1]; if (top.uci === uci) redo.pop(); else redo.length = 0; }
    buildHyps();
    confidence = conf; lastMove = uci; bannedUci = null;
    counters.decisions++; if (early) counters.early++;
    if (!quiet) emit({ type: 'move', uci, san, fen: fenNow(), t, early, confidence: conf });
    stuckSince = -1;
    return uci;
  }

  /** Make the expectation equal to position p with tint squares (a, b). Instant: no slide is expected. */
  function adoptPosition(p, a, b, t) {
    R.copyPosition(pos, p);
    lastA = a; lastB = b; selSq = -1;
    for (let s = 0; s < 64; s++) {
      const c = pos.board[s2q[s]], tt = (s === a || s === b) ? 1 : 0;
      if (c !== expC[s] || tt !== expT[s] || altA[s] >= 0) expect(s, c, tt, t, false, true);
    }
    buildHyps();
    stuckSince = -1;
  }

  function undoOne(t) {
    const h = hist.pop();
    redo.push(h);
    turnKnown = h.turnKnown;
    adoptPosition(h.before, h.tintA, h.tintB, t);
    lastMove = hist.length ? hist[hist.length - 1].uci : null;
    return h;
  }

  // ------------------------------------------------------------------ verification of pending squares

  function shiftFit(s, c, tt) {
    // residual after allowing an unknown change of the background colour (a tint we have not seen yet)
    const o = s * K;
    predict(s, c, tt, predA);
    let num0 = 0, num1 = 0, num2 = 0, den = 0;
    for (let cell = 0; cell < 9; cell++) {
      const u = 1 - looks.cov[c * 9 + cell], i = cell * 3;
      resid[i] = f[o + i] - predA[i]; resid[i + 1] = f[o + i + 1] - predA[i + 1]; resid[i + 2] = f[o + i + 2] - predA[i + 2];
      num0 += u * resid[i]; num1 += u * resid[i + 1]; num2 += u * resid[i + 2]; den += u * u;
    }
    den += 0.05;
    const d0_ = num0 / den, d1 = num1 / den, d2 = num2 / den;
    let sum = 0;
    for (let cell = 0; cell < 9; cell++) {
      const u = 1 - looks.cov[c * 9 + cell], i = cell * 3;
      const a = resid[i] - u * d0_, b = resid[i + 1] - u * d1, cc = resid[i + 2] - u * d2;
      sum += a * a + b * b + cc * cc;
    }
    shiftD[0] = d0_; shiftD[1] = d1; shiftD[2] = d2;
    return sum * invSig[s];
  }
  const shiftD = new Float32Array(3);

  /** Take the current picture of square s as its settled, observed look and learn from it. */
  function commitSquare(s, learnIt) {
    const o = s * K, c = expC[s], tt = expT[s], col = colOf[s];
    if (learnIt && looks.ready && sat[s] < 0.2) {
      const tb = (col * 2 + 1) * 3;
      if (c === 0 && tt === 1) {
        // An empty tinted square shows the tint itself: its colour in canonical units is the plain colour plus the
        // difference to this square's own empty look, at this square's contrast.
        if (tdiff[s] < P.stableThr) {
          let m0 = 0, m1 = 0, m2 = 0;
          for (let i = 0; i < K; i += 3) { m0 += f[o + i] - emptyLook[o + i]; m1 += f[o + i + 1] - emptyLook[o + i + 1]; m2 += f[o + i + 2] - emptyLook[o + i + 2]; }
          m0 = looks.bg[tb - 3] + m0 / (9 * vE[s * 3]); m1 = looks.bg[tb - 2] + m1 / (9 * vE[s * 3 + 1]); m2 = looks.bg[tb - 1] + m2 / (9 * vE[s * 3 + 2]);
          const d = chromaShift(col, m0 - looks.bg[tb - 3], m1 - looks.bg[tb - 2], m2 - looks.bg[tb - 1]);
          if (looks.tintKnown[col] < 2) {
            if (d > 12) looks.setTint(col, m0, m1, m2, 2);
            else if (lastT <= deadline[s] && ++tintOffVotes[col] >= 2) looks.setTint(col, looks.bg[tb - 3], looks.bg[tb - 2], looks.bg[tb - 1], 2); // seen twice right after a move: no highlight on this colour
          } else if (d > 12 || looks.tintStrength(col) < 60) {
            looks.bg[tb] += 0.25 * (m0 - looks.bg[tb]); looks.bg[tb + 1] += 0.25 * (m1 - looks.bg[tb + 1]); looks.bg[tb + 2] += 0.25 * (m2 - looks.bg[tb + 2]);
            looks.rebuild();
          }
          needRefreshV = true;
        }
      } else if (tt === 1 && looks.tintKnown[col] === 0) {
        // first sight of a tint on this colour, behind a piece: a rough guess, replaced as soon as an empty tinted square is seen
        shiftFit(s, c, tt);
        let seen = 0; for (let cell = 0; cell < 9; cell++) { const u = 1 - looks.cov[c * 9 + cell]; seen += u * u; }
        if (seen >= 2.5 && chromaShift(col, shiftD[0] / vE[s * 3], shiftD[1] / vE[s * 3 + 1], shiftD[2] / vE[s * 3 + 2]) > 12) {
          looks.setTint(col, looks.bg[tb] + shiftD[0] / vE[s * 3], looks.bg[tb + 1] + shiftD[1] / vE[s * 3 + 1], looks.bg[tb + 2] + shiftD[2] / vE[s * 3 + 2], 1);
          needRefreshV = true;
        }
      } else if (!(tt === 1 && looks.tintKnown[col] < 2) && !(c === 0 && tt === 0)) {
        // (a plain empty square teaches nothing about the templates: its look is kept per square, stray light and all)
        predict(s, c, tt, predA);
        const vv = c === obsC[s] ? vS : vE;
        for (let i = 0; i < K; i++) resid[i] = (f[o + i] - predA[i]) / vv[s * 3 + (i % 3)];
        looks.learn(c, col, tt, resid, P.learnRate);
        needRefreshV = true;
      }
    }
    // (the empty look of a plain empty square is already kept in emptyLook by refreshV and quietUpdate)
    for (let i = 0; i < K; i++) obs[o + i] = f[o + i];
    obsC[s] = c; obsT[s] = tt; pend[s] = 0; pendOk[s] = 0; annot[s] = 0; clearAlts(s);
    // a piece on a square that was never seen empty: the rim of the square shows what the empty square looks like
    if (c !== 0 && tt === 0 && emptyKnown[s] !== 2 && lastRgba && sat[s] === 0 && P.rimEmpty === true && looks.borderColour(lastRgba, 4, s, bcol, 0) <= 0.12) {
      const inv = 1 / (gain[s] > 0.05 ? gain[s] : 0.05);
      for (let i = 0; i < K; i += 3) { emptyLook[o + i] = bcol[0] * inv; emptyLook[o + i + 1] = bcol[1] * inv; emptyLook[o + i + 2] = bcol[2] * inv; }
      emptyKnown[s] = 3;
    }
    // obsLum is kept in "reference brightness" units: f is already divided by the local gain
    refreshV(s);
  }
  let needRefreshV = false;
  /** Size of a colour change (d0, d1, d2) on squares of colour col that is not just "brighter or darker": the part across the square's own colour. */
  function chromaShift(col, d0_, d1, d2) {
    const b0 = looks.bg[col * 6], b1 = looks.bg[col * 6 + 1], b2 = looks.bg[col * 6 + 2], n2 = b0 * b0 + b1 * b1 + b2 * b2 + 1e-6;
    const k = (d0_ * b0 + d1 * b1 + d2 * b2) / n2;
    return Math.abs(d0_ - k * b0) + Math.abs(d1 - k * b1) + Math.abs(d2 - k * b2);
  }
  /**
   * Size of a colour change (d0, d1, d2) on squares of colour col that lighting cannot explain. Lighting is a small
   * change of gain plus white light added (a reflection drifting over the screen brightens a square all over, just as
   * a highlight does, but it adds the same to red, green and blue).
   */
  function tintShift(col, d0_, d1, d2) {
    const b0 = looks.bg[col * 6], b1 = looks.bg[col * 6 + 1], b2 = looks.bg[col * 6 + 2];
    let best = Infinity;
    for (let a = -0.35; a <= 0.151; a += 0.05) {
      const x = d0_ - a * b0, y = d1 - a * b1, z = d2 - a * b2;
      let h = (x + y + z) / 3; if (h < 0) h = 0;
      const r = Math.abs(x - h) + Math.abs(y - h) + Math.abs(z - h);
      if (r < best) best = r;
    }
    return best;
  }
  const tintOffVotes = new Uint8Array(2);
  function verifyPending(t) {
    let anyPending = false, committed = false;
    if (hist.length && hist[hist.length - 1].promo && !hist[hist.length - 1].promoChecked) checkPromotion(t);
    for (let s = 0; s < 64; s++) {
      if (!pend[s]) continue;
      if (t > deadline[s] && altA[s] >= 0) clearAlts(s); // the slide must be over by now, only the final look counts
      if (w[s] === 0 && !(t < maskUntil[s])) { anyPending = true; continue; }
      const c = expC[s], tt = expT[s], col = colOf[s];
      const loose = tt === 1 && looks.tintKnown[col] < 2;
      const eExp = loose ? shiftFit(s, c, tt) : eLook(s, c, tt);
      // rivals: what else the square may be showing
      let rival = Infinity, e;
      if (obsC[s] !== c) { e = loose ? shiftFit(s, obsC[s], tt) : eLook(s, obsC[s], tt); if (e < rival) rival = e; }
      // the same content with the other tint: the next move may already have taken the tint away again
      if (!loose && (obsT[s] !== tt || tintDistinct(col))) { e = eLook(s, c, 1 - tt); if (e < rival) rival = e; }
      for (let k = 0; k < 3; k++) {
        const a = k === 0 ? altA[s] : k === 1 ? altB[s] : altC[s];
        if (a < 0 || a === c) continue;
        e = loose ? shiftFit(s, a, tt) : eLook(s, a, tt); if (e < rival) rival = e;
      }
      const E = lookDist(s, c, tt, obsC[s], obsT[s]);
      // settled when the square is still and clearly closer to its expected look than to anything else it could be showing
      // (a pointer left on the square after a drag spoils one cell: without that cell the square must fit well)
      const ok = tdiff[s] < P.stableThr && (eExp < 0.5 * rival || eExp < actLvl[s] || (!loose && eExp < 2 * rival && eLookR(s, c, tt) < actLvl[s]));
      if (P.debug) P.debug({ verify: s, c, tt, eExp, rival, E, td: tdiff[s], loose, ok, sig2: sig2[s] });
      if (ok) {
        if (++pendOk[s] >= 2) { commitSquare(s, true); committed = true; continue; }
      } else pendOk[s] = 0;
      anyPending = true;
    }
    if (committed) {
      if (needRefreshV) { refreshAllV(); needRefreshV = false; } else stamp++;
      if (!anyPending) {
        for (let i = hist.length - 1; i >= 0 && !hist[i].verified; i--) hist[i].verified = true;
        for (let s = 0; s < 64; s++) maskUntil[s] = 0;
      }
    }
    return anyPending;
  }

  let lastRgba = null, promoStill = 0;
  const PROMO = [0, 0, 0, 0];
  /**
   * A promotion is taken as a queen when it is decided. As soon as the new piece stands still on its square it is
   * read properly from the pixels (queen, rook, bishop or knight) and the move is corrected if it is another piece.
   */
  function checkPromotion(t) {
    if (!hist.length || !lastRgba) return;
    const h = hist[hist.length - 1];
    if (!h.promo || h.promoChecked) return;
    const s = q2s(h.to), side = pos.board[h.to] > 6 ? 6 : 0, tt = expT[s];
    if (w[s] === 0 || tdiff[s] > P.stableThr) { promoStill = 0; return; }
    // wait until a piece of the right colour is there (not the empty square, not the captured piece)
    let bestPiece = Infinity, other = eLook(s, 0, tt);
    for (let k = 2; k <= 5; k++) { const e = eLook(s, k + side, tt); if (e < bestPiece) bestPiece = e; }
    for (let k = 0; k < 3; k++) { const a = k === 0 ? altA[s] : k === 1 ? altB[s] : altC[s]; if (a > 0 && (a > 6 ? 6 : 0) !== side) { const e = eLook(s, a, tt); if (e < other) other = e; } }
    if (bestPiece > other) { promoStill = 0; return; }
    if (++promoStill < 2) return;
    h.promoChecked = true; promoStill = 0;
    const t0 = now();
    for (let k = 0; k < 4; k++) PROMO[k] = 5 - k + side; // Q R B N
    // gain of this square against the canonical look, from the brightness of its own empty look
    looks.setGain(vE[s * 3] * gain[s], vE[s * 3 + 1] * gain[s], vE[s * 3 + 2] * gain[s]);
    const res = looks.readSquare(lastRgba, 4, s, PROMO, [0, 0, 1]);
    timing.slowMs += now() - t0; timing.slowCalls++;
    const got = res.X - side;
    if (got === h.promo || res.second < res.score * 1.2) return;
    // the coarse look must agree that it is not a queen, else the queen stays
    if (eLook(s, res.X, tt) > 0.8 * eLook(s, 5 + side, tt)) return;
    // under-promotion: replay the move with the piece that is really there
    const hh = hist.pop();
    R.copyPosition(pos, hh.before); turnKnown = hh.turnKnown;
    listA.n = 0;
    R.genLegal(pos, listA, hh.before.board[hh.from] > 6 ? 1 : 0);
    const i = R.findMove(listA, hh.from, hh.to, got);
    if (i < 0) { hist.push(hh); R.makeMove(pos, hh.from, hh.to, hh.promo, hh.flag); turnKnown = true; return; }
    const uci = R.uciOf(hh.from, hh.to, got), san = R.sanOf(pos, listA, i);
    hist.push({ ...hh, promo: got, uci, san, promoChecked: true });
    R.makeMove(pos, hh.from, hh.to, got, hh.flag); turnKnown = true;
    expC[s] = res.X;
    stamp++;
    buildHyps();
    lastMove = uci; counters.corrections++;
    emit({ type: 'correction', fen: fenNow(), uci, san, t });
  }

  // ------------------------------------------------------------------ deciding

  let bestI = -1, bestGain = 0, secondGain = 0;
  const TOP = 5, topI = new Int32Array(TOP), topG = new Float64Array(TOP);
  let nTop = 0;
  /** Score every legal move. Keeps the best few, promotions to other pieces count as one move (same picture while the pawn slides). */
  function scoreMoves() {
    nTop = 0;
    const n = legal.n;
    for (let i = 0; i < n; i++) {
      let g = 0;
      for (let k = hOff[i], e = hOff[i + 1]; k < e; k++) {
        const s = hSq[k];
        if (w[s] === 0) continue;
        let e = minLook(s, hC[k], hT[k], hRole[k] === ROLE_TO);
        // while the colour of the highlight is still unknown, a square that fits its new content up to a change of the
        // background colour counts as fitting (else the from square of the very first move explains nothing)
        if (hT[k] === 1 && active[s] && looks.tintKnown[colOf[s]] < 2 && e > actLvl[s]) { const e2 = shiftFit(s, hC[k], 1); if (e2 < e) e = e2; }
        g += d0[s] - e;
      }
      // same from and to as a move already in the list: keep the better one only
      const fr = legal.from[i], to = legal.to[i];
      let dup = -1;
      for (let j = 0; j < nTop; j++) if (legal.from[topI[j]] === fr && legal.to[topI[j]] === to) { dup = j; break; }
      if (dup >= 0) { if (g <= topG[dup] + P.marginMin) continue; // (the queen comes first and stays unless another piece is clearly the better fit)
        for (let j = dup; j < nTop - 1; j++) { topI[j] = topI[j + 1]; topG[j] = topG[j + 1]; } nTop--; }
      if (nTop === TOP && g <= topG[TOP - 1]) continue;
      let j = nTop < TOP ? nTop++ : TOP - 1;
      while (j > 0 && topG[j - 1] < g) { topI[j] = topI[j - 1]; topG[j] = topG[j - 1]; j--; }
      topI[j] = i; topG[j] = g;
    }
    bestI = nTop ? topI[0] : -1; bestGain = nTop ? topG[0] : -Infinity; secondGain = nTop > 1 ? topG[1] : -Infinity;
  }

  const key = { early: false, strong: false, ok: false, eTo: 0, fromSeen: false, toSeen: false, newTint: 0, untinted: false };
  /**
   * Check the squares of move i. The tint is the early proof: the from and to squares get it, the squares of the move
   * before lose it, all in the same instant. Contents only have to fit where the tint cannot speak.
   * Sets key.ok (may be decided), key.strong (may be decided on this single frame) and key.early.
   */
  function checkKeys(i) {
    key.early = false; key.strong = false; key.ok = false; key.eTo = 0; key.fromSeen = false; key.toSeen = false; key.newTint = 0;
    let rejS = -1, kept = 0, gone = 0, fromNew = 0;
    let evidence = 0, fromFits = true, toFits = true, toArrived = true, fromLeft = true, toSpoke = false, doubt = false;
    for (let k = hOff[i], e = hOff[i + 1]; k < e; k++) {
      const role = hRole[k], s = hSq[k]; rejS = s;
      // a square washed out by glare cannot speak for or against a move
      if (w[s] === 0 || sat[s] >= 0.3) continue;
      const em = minLook(s, hC[k], hT[k], role === ROLE_TO), cBest = mlBest;
      if (cBest !== hC[k]) key.early = true;
      const distinct = tintDistinct(colOf[s]);
      if (role === ROLE_UNTINT) {
        // the old tint goes away at the same moment the new one appears: a square that keeps it speaks against any move
        if (distinct && expT[s] === 1) { const b = beta(s, cBest); if (b > 0.75) { if (P.debug) P.debug('key ' + i + ' rejected at 1 sq ' + rejS); return; } if (b < 0.5 && betaSure) { evidence++; if (b < 0.25) gone++; } }
        // ... and it only loses the tint: its piece stays (when a move is taken back, the piece on such a square goes too)
        if (em > actLvl[s]) {
          if (cBest === 0) { if (em > P.fitRho * lookDist(s, 0, 0, 0, 1) + P.fitAbs) { if (P.debug) P.debug('key ' + i + ' rejected at 2 sq ' + rejS); return; } }
          else if (Math.min(eLook(s, 0, 0), eLook(s, 0, 1)) < 0.5 * em) { if (P.debug) P.debug('key ' + i + ' rejected at 3 sq ' + rejS); return; }
        }
        continue;
      }
      if (role === ROLE_UNSEL) {
        // a clicked piece loses its highlight when another piece moves: a square that keeps it speaks against the move
        if (distinct && expT[s] === 1 && beta(s, cBest) > 0.75) { if (P.debug) P.debug('key ' + i + ' rejected at 15 sq ' + rejS); return; }
        continue;
      }
      if (role !== ROLE_FROM && role !== ROLE_TO) continue;
      if (role === ROLE_FROM) key.fromSeen = true; else key.toSeen = true;
      if ((!active[s] || d0[s] <= em) && !pend[s] && !(annot[s] && role === ROLE_FROM) && expT[s] === 0 && hT[k] === 1) {
        // the square still shows what it showed before: no tint has appeared, whatever the templates say comes closest
        if (distinct) { if (P.debug) P.debug('key ' + i + ' rejected at 4 sq ' + rejS); return; }
        key.early = true;
        if (role === ROLE_TO) { toArrived = false; key.eTo = lookDist(s, hC[k], 1, expC[s], 0); } else fromLeft = false;
        continue;
      }
      if (distinct) {
        // a big piece hides most of the tint behind it: there only a clear "no tint" speaks against the move
        const b = beta(s, cBest), sure0 = betaSure, hidden = cBest !== 0 && lookDist(s, cBest, 1, cBest, 0) < 0.4 * lookDist(s, 0, 1, 0, 0);
        // a square that was highlighted before (the clicked piece, or the piece that is now taken) and still is: every
        // other move would have taken its highlight away in the same instant as the other old highlights went
        const sure = betaSure;
        if (expT[s] === 1 && b > 0.75 && sure) kept++;
        // behind a big piece the reading is weak: there other squares must carry the move
        // (a highlight colour that is only guessed from the other square colour proves nothing when the reading is unsure)
        if (b < (hidden ? 0.25 : P.betaMin) && (sure0 || looks.tintKnown[colOf[s]] === 2)) {
          if (!hidden) { if (P.debug) P.debug('key ' + i + ' rejected at 5 sq ' + rejS); return; }
          // ... and a piece that still stands on its from square without a trace of the tint, where the tint would show
          // well above the noise, has not moved
          if (role === ROLE_FROM && cBest === expC[s] && expT[s] === 0 && b < 0.15 && lookDist(s, cBest, 1, cBest, 0) > 4 * actLvl[s]) { if (P.debug) P.debug('key ' + i + ' rejected at 6 sq ' + rejS); return; }
          doubt = true;
        }
        if (expT[s] === 0 && b >= P.betaMin && sure) { evidence++; key.newTint++; if (role === ROLE_TO) toSpoke = true; else fromNew = 1; }
      }
      const E = lookDist(s, cBest, hT[k], expC[s], expT[s]);
      if (role === ROLE_TO) key.eTo = E;
      // while the tint of this square colour has not been seen yet, an unknown change of background colour is allowed
      const loose = hT[k] === 1 && looks.tintKnown[colOf[s]] < 2;
      const fits = (loose ? shiftFit(s, cBest, hT[k]) : em) <= P.fitRho * E + P.fitAbs;
      if (P.debug) P.debug({ ks: s, role, cBest, em, E, d0: d0[s], beta: distinct ? beta(s, cBest) : null, fits, loose, sig2: sig2[s], act: actLvl[s] });
      if (role === ROLE_TO) { toFits = fits; toArrived = cBest === hC[k]; if (cBest !== expC[s] && fits) toSpoke = true; /* the piece taken is gone already */ } else { fromFits = fits; fromLeft = cBest === hC[k]; }
    }
    if (!key.fromSeen && !key.toSeen) { if (P.debug) P.debug('key ' + i + ' rejected at 7 sq ' + rejS); return; }
    if (gone >= 1) evidence += kept;
    // The user's own move: the from square is highlighted when the piece is picked up, not when it is put down. That
    // highlight says nothing about where the piece goes (it may be held over a square for a while).
    if (fromNew && ((pos.board[legal.from[i]] > 6) === (orientation === 'black'))) { evidence--; key.newTint--; }
    if (doubt && evidence < 2) { if (P.debug) P.debug('key ' + i + ' rejected at 8 sq ' + rejS); return; }
    // the to square shows the old piece, nothing, or the new piece. With two or more tint changes agreeing this is not
    // insisted on: a piece that is just sliding in fits none of the three for a few frames
    if (!toFits && evidence < 2) { if (P.debug) P.debug('key ' + i + ' rejected at 9 sq ' + rejS); return; }
    // no tint to go by: the piece must have left its square and stand on the new one (a sliding piece passes over other
    // squares it could also move to, so nothing is decided while it is on its way)
    if (evidence === 0 && (!fromFits || !toArrived || !fromLeft)) { if (P.debug) P.debug('key ' + i + ' rejected at 10 sq ' + rejS); return; }
    // a move is never decided from one square alone unless the tint speaks. A tinted from square alone says nothing: a
    // clicked or lifted piece looks the same
    if ((!key.fromSeen || !key.toSeen) && evidence === 0) { if (P.debug) P.debug('key ' + i + ' rejected at 11 sq ' + rejS); return; }
    if (!key.toSeen && evidence < 2) { if (P.debug) P.debug('key ' + i + ' rejected at 12 sq ' + rejS); return; }
    // ... and so does a lifted piece over a to square that says nothing (it kept the highlight of the move before)
    if (evidence < 2 && !toSpoke && !toArrived) { if (P.debug) P.debug('key ' + i + ' rejected at 13 sq ' + rejS); return; }
    if (!key.fromSeen && evidence < 2 && !toArrived) { if (P.debug) P.debug('key ' + i + ' rejected at 14 sq ' + rejS); return; }
    key.ok = true;
    key.strong = evidence >= 2;
    key.untinted = evidence > key.newTint;
  }

  /** Activity that move i does not explain and that is not on the path of its sliding piece. */
  function residualFor(i) {
    let r = 0;
    const sf = q2s(legal.from[i]), st = q2s(legal.to[i]);
    outer: for (let a = 0; a < nActive; a++) {
      const s = activeList[a];
      for (let k = hOff[i], e = hOff[i + 1]; k < e; k++) if (hSq[k] === s) continue outer;
      if (onPath(sf, st, s)) continue;
      r += d0[s];
    }
    return r;
  }

  /** Is a square outside move i (and off the path of its piece) changing strongly right now? */
  function strongResidual(i) {
    const sf = q2s(legal.from[i]), st = q2s(legal.to[i]);
    outer: for (let a = 0; a < nActive; a++) {
      const s = activeList[a];
      if (annot[s] || unsureSq[s] || pend[s] || w[s] === 0 || d0[s] < P.resStrong * actLvl[s] || tdiff[s] < 0.5 * d0[s]) continue;
      for (let k = hOff[i], e = hOff[i + 1]; k < e; k++) if (hSq[k] === s) continue outer;
      // only a square the same piece could also move to counts: it may be where the piece really goes. Anything
      // else that begins in this frame is another move (the bot's answer), and waiting for it would lose this one
      const q = s2q[s]; let alt = false;
      for (let j = 0; j < legal.n; j++) if (legal.from[j] === legal.from[i] && legal.to[j] === q) { alt = true; break; }
      if (!alt) continue;
      return true;
    }
    return false;
  }

  /** Does a square outside move i show a highlight that was not there before? */
  function strayTint(i) {
    outer: for (let a = 0; a < nActive; a++) {
      const s = activeList[a];
      if (expT[s] !== 0 || pend[s] || !emptyKnown[s] || !tintDistinct(colOf[s])) continue;
      for (let k = hOff[i], e = hOff[i + 1]; k < e; k++) if (hSq[k] === s) continue outer;
      if (beta(s, expC[s]) >= 0.6 && betaSure) return true;
    }
    return false;
  }

  /**
   * Is square s washed out by the bright rim of a reflection? Two of its corners are close to white although the
   * square itself is not that bright. Such a square can say little about what stands on it.
   */
  function veiled(s) {
    if (P.veil === false) return false;
    const o = s * K;
    let n = 0;
    for (let k = 0; k < 4; k++) { const i = o + (k === 0 ? 0 : k === 1 ? 2 : k === 2 ? 6 : 8) * 3; if (raw[i] >= 244 && raw[i + 1] >= 244 && raw[i + 2] >= 244) n++; }
    if (n < 2) return false;
    const b = colOf[s] * 6;
    return Math.min(looks.bg[b], looks.bg[b + 1], looks.bg[b + 2]) < 236;
  }

  /**
   * How well does content c with tint t explain square s when a veil of white light lies over it (the rim of a
   * reflection)? The veil blends every cell towards white by a share that changes evenly across the square.
   * Returns the squared distance that is left (noise units, like eLook) and sets veilShare to the mean share.
   */
  const predV = new Float32Array(K);
  let veilShare = 0;
  function veilFit(s, c, t) {
    predict(s, c, t, predV);
    const o = s * K, W = 255 / (gain[s] > 0.05 ? gain[s] : 0.05);
    let m00 = 0, m01 = 0, m02 = 0, m11 = 0, m12 = 0, m22 = 0, b0 = 0, b1 = 0, b2 = 0;
    for (let cell = 0; cell < 9; cell++) {
      const x = (cell % 3) - 1, y = ((cell / 3) | 0) - 1;
      let uu = 0, ru = 0;
      for (let ch = 0; ch < 3; ch++) { const i = cell * 3 + ch, u = W - predV[i], r = f[o + i] - predV[i]; uu += u * u; ru += r * u; }
      m00 += uu; m01 += uu * x; m02 += uu * y; m11 += uu * x * x; m12 += uu * x * y; m22 += uu * y * y;
      b0 += ru; b1 += ru * x; b2 += ru * y;
    }
    m00 += 1; m11 += 1; m22 += 1;
    // solve the 3 x 3 system (symmetric)
    const c00 = m11 * m22 - m12 * m12, c01 = m02 * m12 - m01 * m22, c02 = m01 * m12 - m02 * m11;
    const det = m00 * c00 + m01 * c01 + m02 * c02;
    let a0 = 0, a1 = 0, a2 = 0;
    if (det > 1e-6) {
      const c11 = m00 * m22 - m02 * m02, c12 = m01 * m02 - m00 * m12, c22 = m00 * m11 - m01 * m01;
      a0 = (c00 * b0 + c01 * b1 + c02 * b2) / det; a1 = (c01 * b0 + c11 * b1 + c12 * b2) / det; a2 = (c02 * b0 + c12 * b1 + c22 * b2) / det;
    }
    let sum = 0, mean = 0;
    for (let cell = 0; cell < 9; cell++) {
      const x = (cell % 3) - 1, y = ((cell / 3) | 0) - 1;
      let a = a0 + a1 * x + a2 * y; a = a < 0 ? 0 : a > 0.97 ? 0.97 : a;
      mean += a;
      for (let ch = 0; ch < 3; ch++) { const i = cell * 3 + ch, d = f[o + i] - predV[i] - a * (W - predV[i]); sum += d * d; }
    }
    veilShare = mean / 9;
    return sum * invSig[s];
  }

  /** Is square s inside or next to a reflection (a burnt-out or washed-out square)? Worked out once per frame. */
  const glareNear = new Uint8Array(64), glareCore = new Uint8Array(64);
  let glareStamp = -1;
  function nearGlare(s) {
    if (glareStamp !== stamp) {
      glareStamp = stamp;
      for (let q = 0; q < 64; q++) glareCore[q] = sat[q] >= 0.3 || veiled(q) ? 1 : 0;
      for (let q = 0; q < 64; q++) {
        const x = q & 7, y = q >> 3; let g = 0;
        for (let dy = -1; dy <= 1 && !g; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && xx < 8 && yy >= 0 && yy < 8 && glareCore[yy * 8 + xx]) { g = 1; break; } }
        glareNear[q] = g;
      }
    }
    return glareNear[s] === 1;
  }

  /** Gain and fit of the picture described by tgtC / tgtT (a whole position). */
  const tg = { gain: 0, ok: false, uncovered: 0, n: 0, bad: -1, why: 0 };
  function evalTarget(strict) {
    let g = 0, ok = true, uncovered = 0, n = 0, stray = 0;
    for (let s = 0; s < 64; s++) {
      const c = tgtC[s], tt = tgtT[s];
      if (c === expC[s] && tt === expT[s]) {
        if (active[s] && !unsureSq[s]) {
          // (a square that only got a veil of light from a reflection nearby is no sign of another position)
          if (!strict && P.veilFit !== false && nearGlare(s) && veilFit(s, c, tt) < Math.max(actLvl[s], 0.15 * d0[s]) && veilShare > 0.03) continue;
          if (isStuck(s)) uncovered++; else stray += d0[s];
        }
        continue;
      }
      if (w[s] === 0) continue;
      n++;
      let e = eLook(s, c, tt), veil = 0;
      if (!strict && P.veilFit !== false && e > actLvl[s] && active[s] && nearGlare(s)) {
        const e2 = veilFit(s, c, tt), sh = veilShare;
        if (e2 < e && sh > 0.03) {
          // the content tracked so far must fit clearly worse under a veil of its own. When both need a heavy veil
          // the square is washed out and says nothing either way
          const eX = veilFit(s, expC[s], expT[s]), shX = veilShare;
          if (sh > 0.7 && shX > 0.5) { e = e2; veil = sh; }
          else if (e2 < 0.5 * eX) { e = e2; veil = sh < 0.7 ? sh : 0.7; }
        }
      }
      // (a highlight colour that is only a guess: any even change of the background passes)
      if (tt === 1 && looks.tintKnown[colOf[s]] < 2 && e > actLvl[s]) { const e2 = shiftFit(s, c, 1); if (e2 < e) e = e2; }
      g += d0[s] - e;
      if (!ok || sat[s] >= 0.3 || (!strict && (veil > 0.7 || veiled(s)))) continue;
      const E = lookDist(s, c, tt, obsC[s], obsT[s]);
      if (c === obsC[s] && c === expC[s] && c !== 0 && tintDistinct(colOf[s])) {
        // the same piece, only the highlight comes or goes: how its look changes with the highlight is known only
        // roughly (it shows around the piece), so the highlight is read directly
        const b = beta(s, c);
        if (betaSure ? (tt === 1 ? b < 0.5 : b > 0.5) : (e > P.fitRho * E + P.fitAbs && e > 3 * actLvl[s])) { ok = false; tg.bad = s; tg.why = 4; }
      } else if (e > P.fitRho * E + P.fitAbs && e > actLvl[s] && !(P.relFit > 0 && !strict && active[s] && e < P.relFit * eLook(s, expC[s], expT[s]))) { ok = false; tg.bad = s; tg.why = 1; }
      else if (tintDistinct(colOf[s])) {
        // the highlight must be where the position puts it and nowhere else (a piece that was picked up leaves its
        // square highlighted and empty: that is no position, it is a hand in the air)
        const b = beta(s, c);
        if (strict && tt !== expT[s]) { if (tt === 1 ? b < P.betaMin : b > 1 - P.betaMin) { ok = false; tg.bad = s; tg.why = 2; } }
        else if (betaSure && (tt === 1 ? b < 0.3 : b > 0.7)) { ok = false; tg.bad = s; tg.why = 3; }
      }
    }
    // on the fast path nothing is stuck yet: there a little stray activity elsewhere (a band, a shake) is let pass, a
    // change of the size of a moving piece is not
    if (strict && stray > 0.15 * g) uncovered++;
    tg.gain = g; tg.ok = ok && n > 0; tg.uncovered = uncovered; tg.n = n;
    return tg;
  }
  function targetFrom(p, a, b) {
    for (let s = 0; s < 64; s++) { tgtC[s] = p.board[s2q[s]]; tgtT[s] = (s === a || s === b) ? 1 : 0; }
  }

  function userToMove() { return turnKnown && (pos.turn === 0) === (orientation === 'white'); }

  function decide(t) {
    scoreMoves();
    if (P.debug) P.debug({ t, frame, nActive, act: Array.from(activeList.subarray(0, nActive)), bestI, best: bestI >= 0 ? R.uciOf(legal.from[bestI], legal.to[bestI], legal.promo[bestI]) : '', bestGain, secondGain, d0: Array.from(activeList.subarray(0, nActive), (s) => Math.round(d0[s])) });
    // takeback of the last one, two or three moves (stepping back in a finished game, "take back" against a bot, or the
    // undoing of a move that was decided too early)
    let undoGain = -Infinity, undoK = 0;
    for (let k = 1; k <= 3 && k <= hist.length; k++) {
      const h = hist[hist.length - k];
      targetFrom(h.before, h.tintA, h.tintB);
      evalTarget(true);
      if (tg.ok && tg.uncovered === 0 && tg.gain > undoGain) { undoGain = tg.gain; undoK = k; }
    }
    // the takeback picture has to fit on every square that changes, tints included, which a forward move rarely does by chance
    if (undoK > 0 && undoGain >= P.gainMin && undoGain >= 0.9 * bestGain) {
      if (candKind === 2 && candMove === undoK) candCount++; else { candKind = 2; candMove = undoK; candCount = 1; }
      const strong = tintDistinct(0) && tintDistinct(1); // evalTarget has then checked the tint on every square that changes tint
      if (strong || candCount >= P.persistFrames) {
        for (let k = 0; k < undoK; k++) {
          const wasVerified = hist[hist.length - 1].verified;
          undoOne(t);
          if (wasVerified) { counters.takebacks++; emit({ type: 'takeback', fen: fenNow(), t }); }
          else { counters.corrections++; emit({ type: 'correction', fen: fenNow(), t }); }
        }
        candKind = 0; candCount = 0;
        return true;
      }
      return false;
    }
    if (bestI < 0 || bestGain < P.gainMin) { candKind = 0; candCount = 0; return false; }
    // the best-scoring move that passes its own check is the candidate. Moves that fail the check (no tint where it must
    // be, tint where it must be gone) are no rivals, whatever they score.
    let pick = -1, pickG = 0, kEarly = false, kStrong = false, kETo = 0, kNew = 0, kUn = false, lead = 0;
    for (let r = 0; r < nTop; r++) {
      const g = topG[r];
      if (pick >= 0) {
        // a rival far enough behind ends the search
        if (pickG - (g > 0 ? g : 0) >= P.marginMin && pickG - (g > 0 ? g : 0) >= P.marginFrac * kETo) { lead = pickG - (g > 0 ? g : 0); break; }
      } else if (g < P.gainMin) break;
      if (bannedUci && R.uciOf(legal.from[topI[r]], legal.to[topI[r]], legal.promo[topI[r]]) === bannedUci) continue;
      checkKeys(topI[r]);
      if (P.debug && r === 0) P.debug({ key: { ...key } });
      if (!key.ok) { if (pick >= 0 && r === nTop - 1) lead = pickG; continue; }
      if (pick < 0) { pick = topI[r]; pickG = g; kEarly = key.early; kStrong = key.strong; kETo = key.eTo; kNew = key.newTint; kUn = key.untinted; lead = pickG; if (r === TOP - 1) lead = 0; }
      else { lead = pickG - (g > 0 ? g : 0); break; }
    }
    if (pick < 0) { candKind = 0; candCount = 0; return false; }
    bestI = pick; bestGain = pickG;
    if (lead < P.marginMin || lead < P.marginFrac * kETo) { candKind = 0; candCount = 0; return false; }
    key.early = kEarly; key.strong = kStrong; key.eTo = kETo; key.ok = true; key.newTint = kNew; key.untinted = kUn;
    const res = residualFor(bestI);
    if (res > 1.5 * bestGain + 200) { candKind = 0; candCount = 0; return false; }
    // a highlight that has appeared on a square the move does not touch belongs to another move (or to a piece that
    // was clicked this instant): this move is not the whole story
    if (strayTint(bestI)) { if (P.debug) P.debug('stray tint beside ' + R.uciOf(legal.from[bestI], legal.to[bestI], 0)); candKind = 0; candCount = 0; return false; }
    if (candKind === 1 && candMove === bestI) candCount++; else { candKind = 1; candMove = bestI; candCount = 1; candSince = t; }
    if (key.strong && hist.length) {
      // the tint of this move would sit exactly where a takeback puts it: one more frame tells the two apart
      const h = hist[hist.length - 1], sf = q2s(legal.from[bestI]), st = q2s(legal.to[bestI]);
      if ((sf === h.tintA && st === h.tintB) || (sf === h.tintB && st === h.tintA)) key.strong = false;
    }
    // a piece that was picked up is in the air somewhere over the board and hides what is under it: no decision
    // from a single frame then
    if (key.strong && selSq >= 0 && expC[selSq] !== 0 && expT[selSq] === 1 && eLook(selSq, 0, 1) < 0.5 * eLook(selSq, expC[selSq], 1)) key.strong = false;
    // a square the move does not touch is changing a lot in this very frame (a frame caught half way through the
    // screen's redraw shows part of the real move there): one more frame settles it
    // (a piece that has left and arrived is a finished move whatever else begins in the same frame: the bot's answer)
    if (key.strong && key.early && P.resStrong > 0 && strongResidual(bestI)) key.strong = false;
    if (!key.strong) {
      if (candCount < P.persistFrames) return false;
      if (key.newTint === 0 && !key.untinted && t - candSince < (userToMove() ? P.persistUserMs : P.persistNoTintMs)) return false;
    }
    const conf = Math.max(0.05, Math.min(1, lead / (key.eTo + lead + 1) + 0.5)) * (key.strong ? 1 : 0.8);
    applyMove(bestI, t, key.early, conf, false);
    candKind = 0;
    return true;
  }

  /**
   * A clicked piece gets the same tint as a last move. That is not a move: remember it as a known state of that square,
   * so that it is neither reported nor mistaken for something else, and so that the move that follows is predicted right.
   */
  function checkSelection(t) {
    let found = -1, ft = 0;
    for (let a = 0; a < nActive; a++) {
      const s = activeList[a];
      if (pend[s] || !tintDistinct(colOf[s])) continue;
      const c = expC[s], tt = 1 - expT[s];
      if (tt === 1 ? c === 0 : s !== selSq) continue; // only a piece gets selected, and only the selected square loses its tint without a move
      const e = eLook(s, c, tt), E = lookDist(s, c, tt, c, expT[s]);
      if (E < 3 * actLvl[s] || e > 0.35 * d0[s] || tdiff[s] > P.stableThr) continue; // the tint must be clearly visible and explain the change
      const b = beta(s, c);
      if (tt === 1 ? b < 0.7 : b > 0.3) continue;
      // a clicked piece is still there: the square must not look more like the highlighted empty square a lifted or
      // moved piece leaves behind (white pieces on light squares differ little from it)
      if (tt === 1 && e > 0.5 * eLook(s, 0, 1)) continue;
      found = s; ft = tt; break;
    }
    if (found < 0) { selCand = -1; selCount = 0; return false; }
    if (selCand === found) selCount++; else { selCand = found; selCount = 1; }
    if (selCount < 2) return false;
    expect(found, expC[found], ft, t, false, true);
    commitSquare(found, false);
    if (ft) { if (selSq >= 0 && selSq !== found && selSq !== lastA && selSq !== lastB && expT[selSq]) { expect(selSq, expC[selSq], 0, t, false, true); } selSq = found; }
    else if (selSq === found) selSq = -1;
    selCand = -1; selCount = 0;
    buildHyps();
    return true;
  }

  /**
   * Before any tint has been seen: a square whose piece has just gone, flat but with another background colour than an
   * empty square, shows the tint for the first time. Take it as a first guess right away, so that the very
   * first move can already be decided from its tint. The guess is replaced when an empty tinted square has settled.
   */
  function isTarget(s) {
    const q = s2q[s];
    for (let i = 0; i < legal.n; i++) if (legal.to[i] === q) return true;
    return false;
  }
  function discoverTint(t) {
    let found = false;
    for (let a = 0; a < nActive; a++) {
      const s = activeList[a], col = colOf[s], c = expC[s];
      // (the first frame of a change can be a blend of before and after: the second one, or a still one, is taken)
      if (pend[s] || looks.tintKnown[col] === 2 || (tdiff[s] > P.stableThr && actRun[s] < 2)) continue;
      // a colour that was only guessed (from a piece half lifted off its square, or from the other square colour) is
      // guessed again from a still, empty square that it does not explain
      const again = looks.tintKnown[col] === 1;
      if (again && (P.reguess === false || tdiff[s] > P.stableThr || actRun[s] < 3 || eLook(s, 0, 1) < 4 * actLvl[s])) continue;
      // an empty square that changes colour all over, and that a piece can move to: the highlight of a move whose piece
      // is still on its way (the bot's first move shows nothing else for the length of the slide)
      if (c === 0 && !isTarget(s)) continue;
      const Epc = eminRaw[s] * invSig[s];
      for (let k = 0; k < 2; k++) {
        // k = 0: the square is empty now (its piece has left, or it is the target of a move). k = 1: the piece still
        // stands there and only the background changed: a piece of the side to move that was clicked. (A mark drawn on
        // another piece must not pass for the highlight. A wrong guess is replaced after the first move.)
        const cc = k === 0 ? 0 : c;
        if (k === 1) {
          if (again) break;
          if (c === 0 || !turnKnown || (c > 6 ? 1 : 0) !== pos.turn) break;
          let seen = 0; for (let cell = 0; cell < 9; cell++) { const u = 1 - looks.cov[c * 9 + cell]; seen += u * u; }
          if (seen < 2.5) break;
        }
        const e = shiftFit(s, cc, 0);
        const vv = cc === obsC[s] ? vS : vE, b = (col * 2 + (again ? 0 : 1)) * 3; // (the shift is measured from the plain colour)
        const sd0 = shiftD[0] / vv[s * 3], sd1 = shiftD[1] / vv[s * 3 + 1], sd2 = shiftD[2] / vv[s * 3 + 2], chroma = Math.min(chromaShift(col, sd0, sd1, sd2), tintShift(col, sd0, sd1, sd2));
        if (e > (k === 1 ? 2 * P.actThr : Math.max(2 * P.actThr, 0.2 * Epc)) || chroma < 12) continue;
        // a highlight changes the colour, not just the brightness (a piece held over the square darkens it)
        if (k === 1 && chroma < 0.3 * (Math.abs(sd0) + Math.abs(sd1) + Math.abs(sd2))) continue;
        looks.setTint(col, looks.bg[b] + shiftD[0] / vv[s * 3], looks.bg[b + 1] + shiftD[1] / vv[s * 3 + 1], looks.bg[b + 2] + shiftD[2] / vv[s * 3 + 2], 1);
        if (looks.tintKnown[1 - col] < 2 && (again || looks.tintKnown[1 - col] === 0)) {
          // the other square colour: same overlay, assumed half transparent
          const p = col * 6, q = (1 - col) * 6;
          let r = [0, 0, 0];
          for (let ch = 0; ch < 3; ch++) { let ov = 2 * looks.bg[p + 3 + ch] - looks.bg[p + ch]; ov = ov < 0 ? 0 : ov > 400 ? 400 : ov; r[ch] = 0.5 * looks.bg[q + ch] + 0.5 * ov; }
          looks.setTint(1 - col, r[0], r[1], r[2], 1);
        }
        found = true;
        break;
      }
      if (found) break;
    }
    if (found) refreshAllV();
    return found;
  }

  /**
   * Two moves in one frame: the user's move and a bot that answers at once. The highlight is then on the squares of the
   * second move, which is not legal in the tracked position. Every first move after which a move between the two
   * highlighted squares is legal is tried: the squares of the first move must show their final content, the two
   * highlighted squares may still show the second piece on its way.
   */
  const two = { a: -1, b: -1, n: 0 };
  function newTints() {
    two.n = 0; two.a = two.b = -1;
    for (let k = 0; k < nActive; k++) {
      const s = activeList[k];
      if (expT[s] !== 0 || pend[s] || !tintDistinct(colOf[s])) continue;
      let c = expC[s];
      // (the piece may have left, or another may be arriving: go by the content that fits best with the tint)
      if (c !== 0 && eLook(s, 0, 1) < eLook(s, c, 1)) c = 0;
      const b = beta(s, c);
      if (b < 0.6 || !betaSure) continue;
      if (two.n === 0) two.a = s; else if (two.n === 1) two.b = s;
      two.n++;
    }
    return two.n;
  }
  let twoCand = -1, twoCount = 0;
  function fastTwo(t) {
    if (!turnKnown || newTints() !== 2) { twoCand = -1; return false; }
    const qa = s2q[two.a], qb = s2q[two.b];
    // an ordinary move between the two squares is the business of decide()
    for (let i = 0; i < legal.n; i++) if ((legal.from[i] === qa && legal.to[i] === qb) || (legal.from[i] === qb && legal.to[i] === qa)) { twoCand = -1; return false; }
    // the old highlights must be gone (else this is a clicked piece next to something else)
    for (let k = 0; k < 2; k++) { const o = k ? lastB : lastA; if (o < 0 || o === two.a || o === two.b || !tintDistinct(colOf[o])) continue; const b = beta(o, expC[o]); if (b > 0.4 && betaSure) { twoCand = -1; return false; } }
    let best = -1, bestJ = -1, bestG = P.gainMin, second = -Infinity;
    for (let i = 0; i < legal.n; i++) {
      if (legal.promo[i] && legal.promo[i] !== 5) continue;
      R.copyPosition(scratchA, pos);
      R.makeMove(scratchA, legal.from[i], legal.to[i], legal.promo[i], legal.flag[i]);
      listB.n = 0; R.genLegal(scratchA, listB, scratchA.turn);
      for (let j = 0; j < listB.n; j++) {
        if (!((listB.from[j] === qa && listB.to[j] === qb) || (listB.from[j] === qb && listB.to[j] === qa))) continue;
        if (listB.promo[j] && listB.promo[j] !== 5) continue;
        R.copyPosition(scratchB, scratchA);
        R.makeMove(scratchB, listB.from[j], listB.to[j], listB.promo[j], listB.flag[j]);
        const sf = q2s(listB.from[j]), st = q2s(listB.to[j]);
        // gain and fit: strict on the squares of the first move, loose on the two highlighted squares
        let g = 0, ok = true, n = 0;
        for (let s = 0; s < 64 && ok; s++) {
          const c = scratchB.board[s2q[s]], tt = (s === sf || s === st) ? 1 : 0;
          if (c === expC[s] && tt === expT[s]) { if (active[s] && !onPath(sf, st, s)) ok = false; continue; }
          if (w[s] === 0) continue;
          if (s === sf || s === st) {
            // the piece of the second move may still stand on its from square or be on its way to the to square
            let e = eLook(s, c, 1);
            const c1 = scratchA.board[s2q[s]], e1 = eLook(s, c1, 1); if (e1 < e) e = e1;
            if (s === st) { const e0 = eLook(s, 0, 1); if (e0 < e) e = e0; }
            g += d0[s] - e;
            continue;
          }
          n++;
          const e = eLook(s, c, tt);
          g += d0[s] - e;
          const E = lookDist(s, c, tt, obsC[s], obsT[s]);
          if (e > P.fitRho * E + P.fitAbs && e > actLvl[s]) ok = false;
        }
        if (!ok || n === 0) continue;
        if (g > bestG) { second = bestG > P.gainMin ? bestG : second; bestG = g; best = i; bestJ = (listB.from[j] << 8) | listB.to[j] | (listB.promo[j] << 16); }
        else if (g > second) second = g;
      }
    }
    if (best < 0 || (second > -Infinity && bestG - second < Math.max(P.marginMin, 0.25 * bestG))) { twoCand = -1; return false; }
    // two frames in a row (the first one can be a blend of before and after)
    const id = best * 65536 + (bestJ & 65535);
    if (twoCand === id) twoCount++; else { twoCand = id; twoCount = 1; }
    if (twoCount < 2) return false;
    twoCand = -1;
    applyMove(best, t, false, 0.7, false);
    const j = R.findMove(legal, (bestJ >> 8) & 255, bestJ & 255, bestJ >> 16);
    if (j >= 0) applyMove(j, t, true, 0.7, false);
    counters.two = (counters.two || 0) + 1;
    return true;
  }

  // "set" method, kept only to compare: decide from which squares changed, without looking at what they changed into.
  function decideSet(t) {
    let found = -1, count = 0;
    for (let i = 0; i < legal.n; i++) {
      const sf = q2s(legal.from[i]), st = q2s(legal.to[i]);
      if (!active[sf] || !active[st]) continue;
      let ok = true;
      outer: for (let a = 0; a < nActive; a++) {
        const s = activeList[a];
        for (let k = hOff[i], e = hOff[i + 1]; k < e; k++) if (hSq[k] === s) continue outer;
        if (onPath(sf, st, s)) continue;
        ok = false; break;
      }
      if (!ok) continue;
      if (found >= 0 && (legal.from[found] !== legal.from[i] || legal.to[found] !== legal.to[i])) count++;
      if (found < 0) { found = i; count = 1; }
    }
    if (count !== 1) { candCount = 0; return false; }
    if (candMove === found) candCount++; else { candMove = found; candCount = 1; }
    if (candCount < P.persistFrames) return false;
    applyMove(found, t, true, 0.5, false);
    return true;
  }

  // ------------------------------------------------------------------ repair search (slow path, only when stuck)

  function allActiveStill() {
    for (let a = 0; a < nActive; a++) if (tdiff[activeList[a]] > P.stableThr) return false;
    return true;
  }

  function resolveStuck(t, rgba) {
    counters.stuck++;
    const t0 = now();
    let done = false;
    try { done = searchRepair(t) || replaceGuess(t) || checkRestart(t, rgba); if (done) stuckSince = -1; else done = acceptPending(t) || auditSquares(t, rgba); } finally { timing.slowMs += now() - t0; timing.slowCalls++; }
    return done;
  }

  /**
   * Nothing explains the picture better than the tracked position, and a square that should have settled long ago is
   * still closer to its expected look than to anything else, only not by much (a poor template, glare). Take it as settled.
   */
  function acceptPending(t) {
    let any = false;
    for (let s = 0; s < 64; s++) {
      if (!pend[s] || t <= deadline[s] || w[s] === 0 || tdiff[s] > P.stableThr) continue;
      const c = expC[s], tt = expT[s];
      const eExp = eLook(s, c, tt);
      let rival = Infinity;
      if (obsC[s] !== c) rival = eLook(s, obsC[s], tt);
      if (obsT[s] !== tt) { const e = eLook(s, c, obsT[s]); if (e < rival) rival = e; }
      if (obsC[s] !== c && obsT[s] !== tt) { const e = eLook(s, obsC[s], obsT[s]); if (e < rival) rival = e; }
      if (eExp < 0.85 * rival) { commitSquare(s, false); any = true; }
    }
    if (any) { refreshAllV(); for (let i = hist.length - 1; i >= 0 && !hist[i].verified; i--) hist[i].verified = true; }
    return any;
  }

  // The repair search. The tracked position does not explain the picture and the picture is still. Every position that
  // is reached by taking back up to two moves and then playing up to two (or by taking back three) is compared with the
  // picture: all squares that would differ from the tracked position must show what that position puts there. Squares
  // that cannot be seen (glare, a cover) say nothing for or against. This finds a missed move, two missed moves, a wrong
  // last move, a wrong move before the last one, and takebacks.
  const rp = { g: 0, k: 0, m: 0, f1: 0, t1: 0, p1: 0, f2: 0, t2: 0, p2: 0, sig: 0 };
  const baseTmp = R.createPosition();
  function sigOf(p, a, b) { let h = 7 + a * 131 + b * 517; const bd = p.board; for (let q = 0; q < 64; q++) h = (h * 31 + bd[q]) | 0; return h; }
  const tailId = new Int32Array(24), tailG = new Float64Array(24); let nTail = 0;
  function hiddenSq(s) { return w[s] === 0 || sat[s] >= 0.3 || occl[s] !== 0 || veiled(s); }

  /**
   * A move that was guessed on hidden squares (see searchRepair) and does not fit what shows there now: try every
   * other move in its place, play the later moves again, and take the one position that fits the picture.
   */
  function replaceGuess(t) {
    const nh = hist.length;
    for (let hi = nh - 1; hi >= 0 && hi >= nh - 16; hi--) {
      const h = hist[hi];
      if (!h.guess || !h.turnKnown) continue;
      let bestG = P.gainMin, secondG = -Infinity, bf = -1, bt = -1, bp = 0;
      listA.n = 0; R.genLegal(h.before, listA, h.before.turn);
      for (let i = 0; i < listA.n; i++) {
        if (listA.promo[i] && listA.promo[i] !== 5) continue;
        if (listA.from[i] === h.from && listA.to[i] === h.to) continue;
        R.copyPosition(scratchA, h.before);
        R.makeMove(scratchA, listA.from[i], listA.to[i], listA.promo[i], listA.flag[i]);
        let fine = true;
        for (let k = hi + 1; k < nh && fine; k++) {
          const hk = hist[k];
          listB.n = 0; R.genLegal(scratchA, listB, scratchA.turn);
          const j = R.findMove(listB, hk.from, hk.to, hk.promo);
          if (j < 0) fine = false; else R.makeMove(scratchA, listB.from[j], listB.to[j], listB.promo[j], listB.flag[j]);
        }
        if (!fine) continue;
        if (hi === nh - 1) targetFrom(scratchA, q2s(listA.from[i]), q2s(listA.to[i])); else targetFrom(scratchA, lastA, lastB);
        evalTarget(false);
        if (!tg.ok || tg.uncovered !== 0) continue;
        if (tg.gain > bestG) { secondG = bestG > P.gainMin ? bestG : secondG; bestG = tg.gain; bf = listA.from[i]; bt = listA.to[i]; bp = listA.promo[i]; }
        else if (tg.gain > secondG) secondG = tg.gain;
      }
      if (bf < 0 || bestG - secondG < P.marginMin) continue;
      // carry it out: back to the guess, the other move in its place, the later moves again
      const later = [];
      for (let k = hi + 1; k < nh; k++) later.push(hist[k].from, hist[k].to, hist[k].promo);
      for (let k = nh - 1; k >= hi; k--) undoOne(t);
      redo.length = 0;
      let i = R.findMove(legal, bf, bt, bp);
      if (i < 0) return false;
      applyMove(i, t, false, 0.6, true);
      for (let k = 0; k < later.length; k += 3) { i = R.findMove(legal, later[k], later[k + 1], later[k + 2]); if (i < 0) break; applyMove(i, t, false, 0.6, true); }
      counters.corrections++; counters.repairs = (counters.repairs || 0) + 1;
      emit({ type: 'correction', fen: fenNow(), uci: R.uciOf(bf, bt, bp), t, via: 'repair' });
      return true;
    }
    return false;
  }
  function touches(from, to) { const a = q2s(from), b = q2s(to); return active[a] || active[b] || pend[a] || pend[b] || unsureSq[a] || unsureSq[b]; }
  function searchRepair(t) {
    let bestG = P.gainMin, secondG = -Infinity, found = false;
    const nh = hist.length;
    nTail = 0;
    const consider = (g, k, m, i, j, sig) => {
      if (P.debugRepair) P.debugRepair({ g: Math.round(g), k, m, a: m >= 1 ? R.uciOf(listA.from[i], listA.to[i], listA.promo[i]) : '', b: m >= 2 ? R.uciOf(listB.from[j], listB.to[j], listB.promo[j]) : '' });
      // (best gain per "last move": positions that differ only in a move before it, on hidden squares, are told apart below)
      const tail = k === 0 && m === 2 ? 1 + listB.from[j] + listB.to[j] * 64 + listB.promo[j] * 4096 : -1 - (sig & 0xffff);
      let at = -1; for (let q = 0; q < nTail; q++) if (tailId[q] === tail) { at = q; break; }
      if (at < 0 && nTail < tailId.length) { at = nTail++; tailId[at] = tail; tailG[at] = -Infinity; }
      if (at >= 0 && g > tailG[at]) tailG[at] = g;
      if (g > bestG) {
        if (found && sig !== rp.sig) secondG = bestG;
        bestG = g; found = true;
        rp.g = g; rp.k = k; rp.m = m; rp.sig = sig;
        if (m >= 1) { rp.f1 = listA.from[i]; rp.t1 = listA.to[i]; rp.p1 = listA.promo[i]; }
        if (m >= 2) { rp.f2 = listB.from[j]; rp.t2 = listB.to[j]; rp.p2 = listB.promo[j]; }
      } else if (g > secondG && sig !== rp.sig) secondG = g;
    };
    for (let k = 0; k <= 3 && k <= nh; k++) {
      const h = k ? hist[nh - k] : null, base = k ? h.before : pos, known = k ? h.turnKnown : turnKnown;
      if (k) {
        targetFrom(base, h.tintA, h.tintB); evalTarget(false);
        if (tg.ok && tg.uncovered === 0) consider(tg.gain - 5 * (k - 1), k, 0, 0, 0, sigOf(base, h.tintA, h.tintB));
        if (k === 3) break;
      }
      listA.n = 0;
      if (known) R.genLegal(base, listA, base.turn); else { R.genLegal(base, listA, 0); R.genLegal(base, listA, 1, true); }
      for (let i = 0; i < listA.n; i++) {
        if (listA.promo[i] && listA.promo[i] !== 5) continue;
        const f1 = listA.from[i], t1 = listA.to[i];
        const near1 = touches(f1, t1);
        R.copyPosition(scratchA, base);
        scratchA.turn = base.board[f1] > 6 ? 1 : 0;
        R.makeMove(scratchA, f1, t1, listA.promo[i], listA.flag[i]);
        if (near1) {
          targetFrom(scratchA, q2s(f1), q2s(t1)); evalTarget(false);
          if (tg.ok && tg.uncovered === 0) consider(tg.gain - 3 * k, k, 1, i, 0, sigOf(scratchA, q2s(f1), q2s(t1)));
        }
        if (k === 2 && !near1) continue; // (bounds the work: of two replayed moves the first one must be near the trouble)
        listB.n = 0; R.genLegal(scratchA, listB, scratchA.turn);
        for (let j = 0; j < listB.n; j++) {
          if (listB.promo[j] && listB.promo[j] !== 5) continue;
          const f2 = listB.from[j], t2 = listB.to[j];
          if (!near1 && !touches(f2, t2)) continue;
          if (k === 0 && !touches(f2, t2) && !touches(f1, t1)) continue;
          R.copyPosition(scratchB, scratchA);
          R.makeMove(scratchB, f2, t2, listB.promo[j], listB.flag[j]);
          targetFrom(scratchB, q2s(f2), q2s(t2)); evalTarget(false);
          if (P.debugRepair && tg.gain > 2000 && !(tg.ok && tg.uncovered === 0)) P.debugRepair('no: k' + k + ' ' + R.uciOf(f1, t1, 0) + ' ' + R.uciOf(f2, t2, 0) + ' gain ' + Math.round(tg.gain) + ' ok ' + tg.ok + ' bad ' + tg.bad + ' why ' + tg.why + ' uncovered ' + tg.uncovered);
          if (tg.ok && tg.uncovered === 0) consider(tg.gain - 5 - 3 * k, k, 2, i, j, sigOf(scratchB, q2s(f2), q2s(t2)));
        }
      }
    }
    let promoAt = -1, guess = false;
    if (found && bestG - secondG < P.marginMin) {
      // Two different positions explain the picture about equally well. When they agree on the last move, and the move
      // before it lies on squares that cannot be seen (glare), the game goes on with the best guess for the hidden move:
      // the side to move and the rest of the board are right, and the guess is put right when the squares show again.
      if (P.guessHidden !== false && rp.k === 0 && rp.m === 2 && hiddenSq(q2s(rp.f1)) && hiddenSq(q2s(rp.t1))) {
        const tail = 1 + rp.f2 + rp.t2 * 64 + rp.p2 * 4096;
        let other = -Infinity; for (let q = 0; q < nTail; q++) if (tailId[q] !== tail && tailG[q] > other) other = tailG[q];
        if (bestG - other >= P.marginMin) guess = true;
      }
      if (P.debugRepair) P.debugRepair((guess ? 'guess ' : 'ambiguous ') + Math.round(bestG) + ' ' + Math.round(secondG));
      if (!guess) found = false;
    }
    let best = null;
    if (found) {
      // carry it out: take back k moves, then play the moves found
      const k = rp.k, m = rp.m;
      let allVerified = true;
      for (let q = 1; q <= k; q++) if (!hist[nh - q].verified) allVerified = false;
      const asCorrection = k > 0 && !allVerified;
      for (let q = 0; q < k; q++) {
        undoOne(t);
        if (m === 0 || !asCorrection) { if (asCorrection) { counters.corrections++; emit({ type: 'correction', fen: fenNow(), t }); } else { counters.takebacks++; emit({ type: 'takeback', fen: fenNow(), t }); } }
      }
      if (m) redo.length = 0;
      for (let q = 0; q < m; q++) {
        const i = R.findMove(legal, q ? rp.f2 : rp.f1, q ? rp.t2 : rp.t1, q ? rp.p2 : rp.p1);
        if (i < 0) break;
        const uci = applyMove(i, t, false, guess ? 0.3 : 0.6, asCorrection);
        if (guess && q === 0) { hist[hist.length - 1].guess = true; counters.guesses = (counters.guesses || 0) + 1; }
        if (asCorrection) { counters.corrections++; emit({ type: 'correction', fen: fenNow(), uci, san: hist[hist.length - 1].san, t, via: 'repair' }); }
      }
      counters.repairs = (counters.repairs || 0) + 1;
      return true;
    }
    const consider2 = (kind, g, a, b) => { if (g > bestG2) { bestG2 = g; best = { kind, a, b }; } };
    let bestG2 = P.gainMin;
    // E. a pawn promoted a few moves ago to another piece than was read (a rook taken for a bishop): the move seen now
    //    is legal only for the other piece
    for (let k = nh - 1; k >= 0 && k >= nh - 8; k--) if (hist[k].promo) { promoAt = k; break; }
    if (promoAt >= 0 && hist[promoAt].turnKnown) {
      const h = hist[promoAt];
      for (let X = 5; X >= 2; X--) {
        if (X === h.promo) continue;
        R.copyPosition(scratchA, h.before);
        let fine = true;
        for (let k = promoAt; k < nh && fine; k++) {
          const hk = hist[k];
          listA.n = 0; R.genLegal(scratchA, listA, scratchA.turn);
          const j = R.findMove(listA, hk.from, hk.to, k === promoAt ? X : hk.promo);
          if (j < 0) fine = false; else R.makeMove(scratchA, listA.from[j], listA.to[j], listA.promo[j], listA.flag[j]);
        }
        if (!fine) continue;
        R.genLegal(scratchA, listB, scratchA.turn);
        for (let j = 0; j < listB.n; j++) {
          if (listB.promo[j] && listB.promo[j] !== 5) continue;
          R.copyPosition(scratchB, scratchA);
          R.makeMove(scratchB, listB.from[j], listB.to[j], listB.promo[j], listB.flag[j]);
          targetFrom(scratchB, q2s(listB.from[j]), q2s(listB.to[j])); evalTarget(false);
          if (tg.ok && tg.uncovered === 0) consider2('promo', tg.gain - 6, X, listB.from[j] | (listB.to[j] << 8) | (listB.promo[j] << 16));
        }
      }
    }
    if (!best) return false;
    if (best.kind === 'promo') {
      const seq = [];
      while (hist.length > promoAt) { const h = hist[hist.length - 1]; seq.push(h.from, h.to, h.promo); undoOne(t); }
      redo.length = 0;
      let first = true;
      for (let k = seq.length - 3; k >= 0; k -= 3) {
        const i = R.findMove(legal, seq[k], seq[k + 1], first ? best.a : seq[k + 2]);
        if (i < 0) break;
        applyMove(i, t, false, 0.6, true);
        if (first) hist[hist.length - 1].promoChecked = true;
        first = false;
      }
      counters.corrections++;
      emit({ type: 'correction', fen: fenNow(), uci: hist.length > promoAt ? hist[promoAt].uci : undefined, san: hist.length > promoAt ? hist[promoAt].san : undefined, t });
      const j = R.findMove(legal, best.b & 255, (best.b >> 8) & 255, best.b >> 16);
      if (j >= 0) applyMove(j, t, false, 0.6, false);
    }
    return true;
  }

  // ------------------------------------------------------------------ start position, restart, joining

  // the start position test lives in tracker-start.js (pixel statistics, not on the fast path)
  const startDet = createStartDetector(ex, P.debugStart);

  const startPos = R.parseFen(R.START_FEN);
  const contentsBuf = new Int8Array(64), skipBuf = new Uint8Array(64), mustSee = new Uint8Array(64);

  function rgbaToAvg(rgba) { for (let i = 0, j = 0; i < avg.length; i += 3, j += 4) { avg[i] = rgba[j]; avg[i + 1] = rgba[j + 1]; avg[i + 2] = rgba[j + 2]; } }

  /** Begin tracking from position p. The current frame becomes the observed look of every square. */
  function beginTracking(p, t, tintA, tintB, knownTurn) {
    R.copyPosition(pos, p);
    turnKnown = knownTurn;
    lastA = tintA; lastB = tintB; selSq = -1;
    hist = []; redo = [];
    for (let s = 0; s < 64; s++) {
      const c = pos.board[s2q[s]];
      obsC[s] = expC[s] = c; obsT[s] = expT[s] = (s === tintA || s === tintB) ? 1 : 0;
      pend[s] = 0; pendOk[s] = 0; clearAlts(s); maskUntil[s] = 0; occl[s] = 0; occlCnt[s] = 0; unsureSq[s] = 0; annot[s] = 0;
      for (let i = 0; i < K; i++) { obs[s * K + i] = raw[s * K + i]; prevF[s * K + i] = raw[s * K + i]; }
    }
    estimateEmptyLooks();
    // the empty look of a square with a piece on it: measured at the rim of the square, where the background shows
    if (lastRgba && P.rimEmpty === true) for (let s = 0; s < 64; s++) {
      if (obsC[s] === 0 || obsT[s] !== 0 || sat[s] > 0) continue;
      if (looks.borderColour(lastRgba, 4, s, bcol, 0) > 0.12) continue;
      for (let i = 0; i < K; i += 3) { emptyLook[s * K + i] = bcol[0]; emptyLook[s * K + i + 1] = bcol[1]; emptyLook[s * K + i + 2] = bcol[2]; }
      emptyKnown[s] = 3;
    }
    refreshAllV();
    phase = 'tracking'; occluded = false; covered = false; stuckSince = -1; disturbedSince = -1; lastMove = null; confidence = 1;
    canResume = true; resumeOk = 0;
    buildHyps();
  }

  /** Forget the stored empty looks: refreshAllV builds them again from the picture stored in obs. */
  function estimateEmptyLooks() { emptyKnown.fill(0); slopesReady = false; }

  function calibrateStart(t) {
    setOrientationTables(forcedOrientation || startDet.orientation);
    for (let s = 0; s < 64; s++) { contentsBuf[s] = startPos.board[s2q[s]]; skipBuf[s] = startDet.skip[s]; }
    if (P.debugCal) { let m = 'start skips'; for (let s = 0; s < 64; s++) if (skipBuf[s]) m += ' ' + s; P.debugCal(m + ' | lit ' + Array.from(startDet.lit).map((v, s) => (v ? s + ':' + v : '')).filter(Boolean).join(' ')); }
    if (!looks.calibrate(avg, contentsBuf, skipBuf)) return false;
    if (P.debugCal) P.debugCal('have ' + Array.from(looks.have).join('') + ' light ' + looks.light);
    for (let s = 0; s < 64; s++) { sig2[s] = Math.max(0.6, noiseEst); invSig[s] = 1 / (K * sig2[s]); }
    beginTracking(startPos, t, -1, -1, true);
    emit({ type: 'start', fen: fenNow(), orientation, t });
    return true;
  }

  let noiseEst = 2, canResume = false, resumeOk = 0;
  function searchStep(rgba, t) {
    // running average of the picture and a stillness test
    let diff = 0;
    for (let i = 0; i < 64 * K; i++) { const d = raw[i] - prevRaw[i]; diff += d * d; prevRaw[i] = raw[i]; }
    diff /= 64 * K;
    const still = diff < Math.max(14, 6 * noiseEst);
    if (still) { searchStable++; noiseEst += 0.2 * (diff * 0.5 - noiseEst); } else searchStable = 0;
    const a = searchStable <= 1 ? 1 : Math.max(0.2, 1 / searchStable);
    for (let i = 0; i < 64 * K; i++) rawAvg[i] += a * (raw[i] - rawAvg[i]);
    if (a >= 1) rgbaToAvg(rgba);
    else for (let i = 0, j = 0; i < avg.length; i += 3, j += 4) { avg[i] += a * (rgba[j] - avg[i]); avg[i + 1] += a * (rgba[j + 1] - avg[i + 1]); avg[i + 2] += a * (rgba[j + 2] - avg[i + 2]); }
    if (adopt) { takeOver(rgba, t); return; }
    // lost with a game in hand: when the board shows the tracked position again, the game simply goes on
    if (phase === 'lost' && canResume) {
      normalise(t);
      prevF.set(f);
      if (nActive <= 3 && still) {
        if (++resumeOk >= 3) {
          resumeOk = 0; phase = 'tracking'; stuckSince = -1; disturbedSince = -1; covered = false; occluded = false;
          emit({ type: 'start', fen: fenNow(), orientation, t, resumed: true });
          return;
        }
      } else resumeOk = 0;
    }
    if (!still) { startOk = 0; return; }
    if (startDet.check(avg, 3, rawAvg, sat)) {
      if (++startOk >= P.startFrames && searchStable >= P.startFrames) { startOk = 0; if (calibrateStart(t)) return; }
      return;
    }
    startOk = 0;
    // join a running game: needs looks learned earlier (importCalibration) and a still picture
    if (looks.ready && searchStable >= P.startFrames && t - lastReadT >= P.readEveryMs) {
      lastReadT = t;
      const t0 = now();
      const ok = tryJoin(t);
      timing.slowMs += now() - t0; timing.slowCalls++; counters.reads++;
      if (ok) return;
    }
  }

  const joinPos = R.createPosition();
  function tryJoin(t) {
    const rd = looks.readBoard(avg, 3, rawAvg);
    if (!rd) return false;
    // Queens and kings are the pieces most easily mixed up (both start on one square colour only). Each side has exactly
    // one king: among the squares read as king or queen, the one that looks most like a king is the king.
    for (let side = 0; side < 2; side++) {
      const Kc = R.WK + side * 6, Qc = R.WQ + side * 6;
      let nK = 0, bestS = -1, bestR = Infinity;
      for (let s = 0; s < 64; s++) {
        const c = rd.contents[s]; if (c !== Kc && c !== Qc) continue;
        if (c === Kc) nK++;
        const r = looks.matchSquare(avg, 3, s, Kc, rd.tint[s], rd.shift, null) / Math.max(1e-6, looks.matchSquare(avg, 3, s, Qc, rd.tint[s], rd.shift, null));
        if (r < bestR) { bestR = r; bestS = s; }
      }
      if (nK !== 1 && bestS >= 0) for (let s = 0; s < 64; s++) { const c = rd.contents[s]; if (c === Kc || c === Qc) rd.contents[s] = s === bestS ? Kc : Qc; }
    }
    // which way round: the side whose pawns stand lower on the screen is at the bottom
    let wk = 0, bk = 0, pawnsW = 0, pawnsB = 0, n = 0, rowW = 0, rowB = 0;
    for (let s = 0; s < 64; s++) {
      const c = rd.contents[s]; if (!c) continue;
      n++;
      if (c === R.WK) wk++; else if (c === R.BK) bk++;
      else if (c === R.WP) { pawnsW++; rowW += s >> 3; } else if (c === R.BP) { pawnsB++; rowB += s >> 3; }
    }
    if (wk !== 1 || bk !== 1 || pawnsW > 8 || pawnsB > 8 || n > 32) return false;
    // a board that is partly burnt out by a reflection cannot be read as a whole: what stands under it would be made up
    if (P.joinGuard !== false) for (let s = 0; s < 64; s++) if (sat[s] >= 0.3) return false;
    let o = forcedOrientation;
    // (a board does not turn round in the middle of a game: after a loss of the picture the side stays)
    if (!o && canResume && P.joinGuard !== false) o = orientation;
    if (!o) {
      if (pawnsW && pawnsB) o = rowW / pawnsW >= rowB / pawnsB ? 'white' : 'black';
      else { let ks = 0; for (let s = 0; s < 64; s++) if (rd.contents[s] === R.WK) ks = s; o = (ks >> 3) >= 4 ? 'white' : 'black'; }
    }
    setOrientationTables(o);
    joinPos.board.fill(0);
    for (let s = 0; s < 64; s++) joinPos.board[s2q[s]] = rd.contents[s];
    for (let q = 0; q < 8; q++) if (R.typeOf(joinPos.board[q]) === 1 || R.typeOf(joinPos.board[56 + q]) === 1) return false; // pawn on a back rank
    // whose turn: the piece on a tinted square moved last
    let ta = -1, tb = -1, nt = 0;
    for (let s = 0; s < 64; s++) if (rd.tint[s]) { nt++; if (ta < 0) ta = s; else tb = s; }
    let known = false; joinPos.turn = 0; joinPos.ep = -1;
    if (nt === 2) {
      const ca = rd.contents[ta], cb = rd.contents[tb];
      const toS = ca !== 0 && cb === 0 ? ta : cb !== 0 && ca === 0 ? tb : -1;
      if (toS >= 0) {
        const fromS = toS === ta ? tb : ta, c = rd.contents[toS];
        joinPos.turn = c > 6 ? 0 : 1; known = true;
        const qf = s2q[fromS], qt = s2q[toS];
        if (R.typeOf(c) === 1 && Math.abs(qf - qt) === 16) joinPos.ep = (qf + qt) >> 1;
      }
    } else { ta = tb = -1; }
    if (nt !== 2) { ta = tb = -1; }
    joinPos.castle = R.plausibleCastle(joinPos.board); joinPos.half = 0; joinPos.full = 1;
    // the position must be still for one more read before it is trusted
    const fen = R.toFen(joinPos);
    if (fen !== lastJoinFen) { lastJoinFen = fen; lastReadT = t - P.readEveryMs * 0.6; return false; }
    lastJoinFen = '';
    for (let s = 0; s < 64; s++) { sig2[s] = Math.max(0.6, noiseEst); invSig[s] = 1 / (K * sig2[s]); }
    beginTracking(joinPos, t, ta, tb, known);
    emit({ type: 'start', fen: fenNow(), orientation, t, joined: true, turnKnown: known });
    return true;
  }
  let lastJoinFen = '';

  /** Take over a position given by reset(fen). Learns the looks from this frame when none are known yet. */
  function takeOver(rgba, t) {
    const a = adopt; adopt = null;
    setOrientationTables(a.orientation || forcedOrientation || orientation);
    for (let s = 0; s < 64; s++) { contentsBuf[s] = a.pos.board[s2q[s]]; skipBuf[s] = sat[s] >= 0.3 ? 1 : 0; }
    if (!looks.ready) {
      // Looks are learned from this very picture. The highlight of the last move is on it: an empty square whose colour
      // stands apart from the other empty squares of its kind is left out of the learning and shows the tint colour.
      const med = new Float32Array(6), list = [], tintedSq = [];
      for (let col = 0; col < 2; col++) for (let ch = 0; ch < 3; ch++) {
        list.length = 0;
        for (let s = 0; s < 64; s++) if (contentsBuf[s] === 0 && colOf[s] === col && !skipBuf[s]) { let m = 0; for (let i = ch; i < K; i += 3) m += raw[s * K + i]; list.push(m / 9); }
        list.sort((x, y) => x - y);
        med[col * 3 + ch] = list.length ? list[list.length >> 1] : 0;
      }
      for (let s = 0; s < 64; s++) {
        if (contentsBuf[s] !== 0 || skipBuf[s]) continue;
        const col = colOf[s];
        let m0 = 0, m1 = 0, m2 = 0; for (let i = 0; i < K; i += 3) { m0 += raw[s * K + i]; m1 += raw[s * K + i + 1]; m2 += raw[s * K + i + 2]; }
        m0 /= 9; m1 /= 9; m2 /= 9;
        const g = (med[col * 3] + 2 * med[col * 3 + 1] + med[col * 3 + 2]) / Math.max(1, m0 + 2 * m1 + m2); // brightness taken out
        const d = Math.abs(m0 * g - med[col * 3]) + Math.abs(m1 * g - med[col * 3 + 1]) + Math.abs(m2 * g - med[col * 3 + 2]);
        if (d > 45) { tintedSq.push(s, m0 / Math.max(1, med[col * 3]), m1 / Math.max(1, med[col * 3 + 1]), m2 / Math.max(1, med[col * 3 + 2])); skipBuf[s] = 1; }
      }
      rgbaToAvg(rgba);
      if (!looks.calibrate(avg, contentsBuf, skipBuf)) { emit({ type: 'lost', t }); phase = 'lost'; return; }
      if (tintedSq.length <= 8) for (let k = 0; k < tintedSq.length; k += 4) {
        const col = colOf[tintedSq[k]], b = col * 6;
        if (looks.tintKnown[col] < 2) looks.setTint(col, looks.bg[b] * tintedSq[k + 1], looks.bg[b + 1] * tintedSq[k + 2], looks.bg[b + 2] * tintedSq[k + 3], 2);
      }
    }
    for (let s = 0; s < 64; s++) { sig2[s] = 2; invSig[s] = 1 / (K * 2); }
    // find the last-move tint, if the looks know it
    let ta = -1, tb = -1;
    if (looks.tintKnown[0] || looks.tintKnown[1]) {
      looks.estimateGain(rgba, 4, contentsBuf);
      const one = [0], res = {};
      for (let s = 0; s < 64; s++) { one[0] = contentsBuf[s]; looks.readSquare(rgba, 4, s, one, [0, 0, 1], res); if (res.t) { if (ta < 0) ta = s; else if (tb < 0) tb = s; else { ta = tb = -2; break; } } }
      if (ta < 0 || tb < 0) ta = tb = -1;
    }
    beginTracking(a.pos, t, ta, tb, true);
    emit({ type: 'start', fen: fenNow(), orientation, t, given: true });
  }

  /** While tracking: has a new game been set up (the picture is a start position again)? */
  function checkRestart(t, rgba) {
    if (nActive < 6) return false;
    // every square that tells the tracked position from a start position must be seen as it is in a start position
    let differ = 0;
    for (let s = 0; s < 64; s++) { const home = s < 16 || s >= 48; mustSee[s] = home !== (expC[s] !== 0) ? 1 : 0; differ += mustSee[s]; }
    if (differ < 2) return false;
    if (!startDet.check(rgba, 4, raw, sat, mustSee)) return false;
    rgbaToAvg(rgba);
    if (calibrateStart(t)) return true;
    return false;
  }

  /** Stuck with squares that no move explains. Decide what they are: something lying over the board, marks drawn by the user, or really unknown. */
  function auditSquares(t, rgba) {
    // a compact block of squares: something covers the board (game-over box, promotion chooser)
    if (nActive >= 6) {
      let x0 = 8, x1 = -1, y0 = 8, y1 = -1;
      for (let a = 0; a < nActive; a++) { const s = activeList[a], x = s & 7, y = s >> 3; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      if (nActive >= 0.6 * area) {
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const s = y * 8 + x; occl[s] = 1; occlCnt[s] = 0; unsureSq[s] = 0; for (let i = 0; i < K; i++) occlSnap[s * K + i] = f[s * K + i]; }
        if (!occluded) emit({ type: 'occluded', t });
        occluded = true;
        return true;
      }
      if (nActive >= 14) return false; // too much, the caller will count towards "lost"
    }
    // few squares: same content with another background (arrow, red mark) is taken as it is, anything else is reported
    let nUnknown = 0, nNew = 0, healed = false;
    for (let a = 0; a < nActive; a++) {
      const s = activeList[a];
      if (!isStuck(s)) continue;
      // all but one cell show the square as it should be: a pointer or a badge sat on it when its look was stored, or
      // sits on it now. The look is stored anew.
      // (not for an empty square: there the one cell is a legal-move dot, and the stored look is the clean one)
      if (!pend[s] && expC[s] !== 0 && eLookR(s, expC[s], expT[s]) < actLvl[s]) { for (let i = 0; i < K; i++) obs[s * K + i] = f[s * K + i]; refreshV(s); unsureSq[s] = 0; toggled[s] = 0; healed = true; continue; }
      const e = shiftFit(s, expC[s], expT[s]);
      // size of "piece or no piece" on this square (for an empty square: the piece that shows least on it)
      const E = expC[s] === 0 ? eminRaw[s] * invSig[s] : lookDist(s, 0, expT[s], expC[s], expT[s]);
      const side = expC[s] > 6 ? 1 : 0;
      // same content, other background: the fit must be close and the colour change of a plausible size (a piece that left is not a "change of background")
      const vv = vS[s * 3 + 1] > 0.3 ? vS[s * 3 + 1] : 0.3;
      const sameContent = !pend[s] && e < Math.max(P.actThr * 2, 0.2 * E) && (Math.abs(shiftD[0]) + Math.abs(shiftD[1]) + Math.abs(shiftD[2])) / vv < 300;
      // the highlight of the last move going away (or one coming) is the trace of a move that is not decided yet, never
      // a mark drawn on the square: it stays as it is, to be explained by that move
      // (the change must really be the highlight: most of it gone once the other tint state is assumed)
      if (sameContent && tintDistinct(colOf[s]) && eLook(s, expC[s], 1 - expT[s]) < 0.3 * d0[s]) { toggled[s] = 1; continue; }
      toggled[s] = 0;
      if (sameContent) {
        if (!annot[s]) for (let i = 0; i < K; i++) obsClean[s * K + i] = obs[s * K + i];
        for (let i = 0; i < K; i++) obs[s * K + i] = f[s * K + i];
        annot[s] = 1; unsureSq[s] = 0;
      } else { nUnknown++; if (!unsureSq[s]) nNew++; }
    }
    stamp++;
    if (nUnknown === 0) return true;
    if (chooserLikely()) return true; // the promotion chooser is open, the move follows
    if (nUnknown > 8 || t - stuckSince < P.unsureMs) return false;
    if (nNew === 0) return true; // already reported
    const names = [];
    for (let s = 0; s < 64; s++) if (active[s] && isStuck(s) && !annot[s] && !toggled[s]) { unsureSq[s] = 1; names.push(R.sqName(s2q[s])); }
    if (!names.length) return true;
    phase = 'unsure';
    emit({ type: 'unsure', squares: names, t });
    return true;
  }

  /** A pawn about to promote was picked up and the squares in front of it changed: the piece chooser is showing. */
  function chooserLikely() {
    for (let q = 0; q < 64; q++) {
      const c = pos.board[q];
      if (!(c === R.WP && (q >> 3) === 6) && !(c === R.BP && (q >> 3) === 1)) continue;
      if (turnKnown && (c > 6 ? 1 : 0) !== pos.turn) continue;
      if (!active[s2q[q]]) continue;
      // every unexplained square must be in the pawn's file or next to it, within four ranks of the last rank
      const file = q & 7, white = c === R.WP;
      let ok = true;
      for (let a = 0; a < nActive && ok; a++) {
        const qa = s2q[activeList[a]], fa = qa & 7, ra = qa >> 3;
        if (Math.abs(fa - file) > 1 || (white ? ra < 3 : ra > 4)) ok = false;
      }
      if (ok) return true;
    }
    return false;
  }

  // ------------------------------------------------------------------ the tracking step

  function trackStep(rgba, t) {
    const anyPending = verifyPending(t);
    // squares under a box are released when the box changes or goes away, squares reported as unsure when they look as expected again
    if (occluded || phase === 'unsure') {
      let anyOccl = false, anyUnsure = false;
      for (let s = 0; s < 64; s++) {
        if (occl[s]) {
          let c = 0; for (let i = 0, q = s * K; i < K; i++, q++) { const x = f[q] - occlSnap[q]; c += x * x; }
          const changed = c * invSig[s] > actLvl[s] * 2, back = d0[s] <= actLvl[s];
          if ((changed || back) && tdiff[s] < P.stableThr) { if (++occlCnt[s] >= 2) occl[s] = 0; } else occlCnt[s] = 0;
          if (occl[s]) anyOccl = true;
        }
        if (unsureSq[s]) { if (d0[s] <= actLvl[s] && tdiff[s] < P.stableThr) unsureSq[s] = 0; else anyUnsure = true; }
      }
      occluded = anyOccl || covered;
      if (phase === 'unsure' && !anyUnsure) phase = 'tracking';
    }
    if (nActive === 0) {
      quietUpdate();
      stillSince.fill(-1);
      stuckSince = -1; disturbedSince = -1; candKind = 0; candCount = 0;
      return;
    }
    if (nActive > 26) {
      // the whole picture moved (shake, blur, exposure jump), something covers or dims the board (an info box, a menu),
      // or the board is gone
      candKind = 0; candCount = 0;
      if (disturbedSince < 0) { disturbedSince = t; coverStill = -1; }
      const still = allActiveStill();
      if (!still) coverStill = -1; else if (coverStill < 0) coverStill = t;
      if (t - disturbedSince > P.stuckMs && still && t >= stuckRetryAt) {
        stuckRetryAt = t + P.retryMs;
        if (checkRestart(t, rgba)) return;
        // the same position, seen a little differently (the warp jumped): take the new picture as the reference
        if (rebaseIfSame()) return;
        // a still picture that is not the board as it was: something lies over it. The position is kept and the game
        // goes on when the board shows again.
        if (!covered && t - coverStill >= P.stuckMs) { covered = true; occluded = true; emit({ type: 'occluded', t }); }
      }
      // lost: the picture keeps moving for a while, or stays covered for a long time. Then a start position or a
      // readable board is looked for again.
      if (t - disturbedSince > (covered ? P.coverLostMs : P.lostMs)) { covered = false; phase = 'lost'; searchStable = 0; startOk = 0; emit({ type: 'lost', t }); }
      return;
    }
    if (covered) { covered = false; let any = false; for (let s = 0; s < 64; s++) if (occl[s]) any = true; occluded = any; }
    disturbedSince = -1;
    if ((looks.tintKnown[0] < 2 || looks.tintKnown[1] < 2) && P.method !== 'set') discoverTint(t);
    const decided = P.method === 'set' ? decideSet(t) : decide(t);
    quietUpdate();
    if (decided) return;
    if (P.method !== 'set' && checkSelection(t)) { stuckSince = -1; return; }
    if (P.method !== 'set' && P.fastTwo !== false && fastTwo(t)) return;
    // nothing decided: are there squares that have been unexplained and still for a while (whatever else is moving)?
    let nStuck = 0, oldest = Infinity, sig = 0;
    for (let s = 0; s < 64; s++) {
      if (!active[s] || tdiff[s] > P.stableThr) { stillSince[s] = -1; continue; }
      if (stillSince[s] < 0) stillSince[s] = t;
      if (pend[s] && t <= deadline[s]) continue; // a slide is still expected to change this square
      if (t - stillSince[s] >= P.stuckMs) { nStuck++; sig = (sig * 31 + s + 1) | 0; if (stillSince[s] < oldest) oldest = stillSince[s]; }
    }
    if (nStuck === 0) { stuckSince = -1; stuckSig = 0; stuckTries = 0; return; }
    stuckSince = oldest;
    // the same squares as at the last try that found nothing: the search is tried again less and less often
    if (sig !== stuckSig) { stuckSig = sig; stuckTries = 0; const soon = stuckTriedAt + P.retryMs; if (stuckRetryAt > soon) stuckRetryAt = soon; }
    if (t >= stuckRetryAt) {
      stuckTriedAt = t;
      const done = resolveStuck(t, rgba);
      stuckTries = done || P.backoff === false ? 0 : stuckTries < 3 ? stuckTries + 1 : 3;
      stuckRetryAt = t + P.retryMs * (1 << stuckTries);
    }
    if (nStuck >= 14 && t - oldest > P.lostMs) { phase = 'lost'; searchStable = 0; startOk = 0; emit({ type: 'lost', t }); }
  }

  /** Many squares differ but every one still shows its expected content: the camera view shifted. Take the new looks. */
  function rebaseIfSame() {
    let worst = 0;
    for (let s = 0; s < 64; s++) {
      if (w[s] === 0) continue;
      const E = lookDist(s, expC[s] === 0 ? 1 : 0, expT[s], expC[s], expT[s]);
      const r = d0[s] / (E + 1);
      if (r > worst) worst = r;
    }
    if (worst > 0.3) return false;
    for (let s = 0; s < 64; s++) { if (pend[s] || w[s] === 0) continue; for (let i = 0; i < K; i++) obs[s * K + i] = f[s * K + i]; refreshV(s); }
    stamp++;
    disturbedSince = -1; stuckSince = -1;
    return true;
  }

  // ------------------------------------------------------------------ public API

  /**
   * Feed one frame. Returns the events of this frame (an empty shared array when there are none).
   * @param {Uint8ClampedArray|Uint8Array} rgba N*N*4 bytes
   * @param {number} tMs time of the frame in ms
   */
  function push(rgba, tMs) {
    const t0 = now();
    events = null; frame++; lastT = tMs; lastRgba = rgba;
    ex.extract(rgba, raw, sat);
    let t1;
    if (phase === 'searching' || phase === 'lost' || adopt) {
      t1 = now();
      searchStep(rgba, tMs);
    } else {
      normalise(tMs);
      t1 = now();
      trackStep(rgba, tMs);
      prevF.set(f);
    }
    const t2 = now();
    timing.frames++; timing.featMs += t1 - t0; timing.decideMs += t2 - t1;
    if (t2 - t0 > timing.maxMs) timing.maxMs = t2 - t0;
    return events || NONE;
  }

  function state() {
    const st = { phase, fen: phase === 'searching' ? null : fenNow(), orientation, turn: pos.turn ? 'b' : 'w', turnKnown, lastMove, confidence, occluded };
    if (phase === 'unsure') { st.squares = []; for (let s = 0; s < 64; s++) if (unsureSq[s]) st.squares.push(R.sqName(s2q[s])); }
    return st;
  }

  function reset(fen, orient) {
    canResume = false;
    hist = []; redo = []; lastMove = null; occluded = false; covered = false; stuckSince = -1; disturbedSince = -1; startOk = 0; searchStable = 0; lastJoinFen = '';
    pend.fill(0); occl.fill(0); unsureSq.fill(0); annot.fill(0); maskUntil.fill(0);
    if (orient) forcedOrientation = orient;
    if (fen) { adopt = { pos: R.parseFen(fen), orientation: orient || null }; phase = 'searching'; }
    else { adopt = null; phase = 'searching'; if (!orient) forcedOrientation = null; }
  }

  const PIECE_CODE = { P: 1, N: 2, B: 3, R: 4, Q: 5, K: 6 };
  /** The user fixed a square. piece like 'wP' or 'bK', or null for empty. */
  function setPiece(square, piece) {
    if (phase === 'searching' || phase === 'lost') return;
    const q = R.sqFromName(square), s = q2s(q);
    const c = piece ? PIECE_CODE[piece[1].toUpperCase()] + (piece[0] === 'b' ? 6 : 0) : 0;
    pos.board[q] = c;
    pos.castle &= R.plausibleCastle(pos.board);
    expC[s] = obsC[s] = c; clearAlts(s); pend[s] = 0; unsureSq[s] = 0; annot[s] = 0;
    obsT[s] = expT[s];
    for (let i = 0; i < K; i++) obs[s * K + i] = f[s * K + i];
    refreshV(s); stamp++;
    let any = false; for (let k = 0; k < 64; k++) if (unsureSq[k]) any = true;
    if (!any && phase === 'unsure') phase = 'tracking';
    buildHyps();
  }
  function setTurn(turn) { pos.turn = turn === 'b' ? 1 : 0; turnKnown = true; pos.ep = -1; buildHyps(); }
  function setOrientation(o) {
    if (o !== 'white' && o !== 'black') return;
    forcedOrientation = o;
    if (o === orientation || phase === 'searching' || phase === 'lost') { if (phase === 'searching' || phase === 'lost') setOrientationTables(o); return; }
    // the colours were read the wrong way round, so the learned looks are wrong too: start over, keeping the forced side
    looks.ready = false;
    reset(undefined, o);
  }
  /** Take back the last decided move (the user says it was wrong). The same move is not chosen again right away. */
  function undo() {
    if (!hist.length || phase === 'searching' || phase === 'lost') return;
    const h = undoOne(lastT); redo.length = 0;
    bannedUci = h.uci;
    for (let s = 0; s < 64; s++) unsureSq[s] = 0;
    if (phase === 'unsure') phase = 'tracking';
  }

  function exportCalibration() { return looks.exportCalibration(); }
  function importCalibration(obj) { return looks.importCalibration(obj); }

  /** Timing and counters since the last call with reset = true. Times are ms per frame. */
  function stats(resetNow = false) {
    const n = Math.max(1, timing.frames);
    const out = { frames: timing.frames, featMs: timing.featMs / n, decideMs: timing.decideMs / n, pushMs: (timing.featMs + timing.decideMs) / n, maxMs: timing.maxMs, slowMs: timing.slowMs, slowCalls: timing.slowCalls, ...counters };
    if (resetNow) { timing.frames = 0; timing.featMs = 0; timing.decideMs = 0; timing.slowMs = 0; timing.slowCalls = 0; timing.maxMs = 0; for (const k in counters) counters[k] = 0; }
    return out;
  }

  /** Debug only: everything known about one screen square. */
  function explain(s, extra = []) {
    const r3 = (a, o) => { const out = []; for (let i = 0; i < K; i += 3) out.push(Math.round(a[o + i]) + ',' + Math.round(a[o + i + 1]) + ',' + Math.round(a[o + i + 2])); return out.join(' '); };
    predict(s, expC[s], expT[s], predA);
    const o = { s, name: R.sqName(s2q[s]), expC: expC[s], expT: expT[s], obsC: obsC[s], obsT: obsT[s], pend: pend[s], alts: [altA[s], altB[s], altC[s]], active: active[s], w: w[s], occl: occl[s], unsure: unsureSq[s], annot: annot[s], sat: +sat[s].toFixed(2), gain: +gain[s].toFixed(3), sig2: +sig2[s].toFixed(2), actLvl: +actLvl[s].toFixed(0), d0: +d0[s].toFixed(0), tdiff: +tdiff[s].toFixed(0), emptyKnown: emptyKnown[s], aS: [aS[s * 3], aS[s * 3 + 1], aS[s * 3 + 2]].map((x) => +x.toFixed(2)), tint: Array.from(looks.tintKnown) };
    o.f = r3(f, s * K); o.obs = r3(obs, s * K); o.pred = r3(predA, 0); o.empty = r3(emptyLook, s * K);
    o.e = {};
    for (const c of new Set([0, expC[s], obsC[s], ...extra])) for (let tt = 0; tt < 2; tt++) o.e[c + '/' + tt] = Math.round(eLook(s, c, tt));
    return o;
  }

  return { push, state, reset, setPiece, setTurn, setOrientation, undo, exportCalibration, importCalibration, stats, _debug: { explain, occl, annot, sat, unsureSq, actLvl, aS, emptyLook, emptyKnown, obsT, looks, raw, d0, active, expC, obsC, pend, sig2, w, gain, f, obs, legal, pos: () => pos, hist: () => hist } };
}
