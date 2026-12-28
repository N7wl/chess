// Reads a whole position from ONE warped board picture with a small learned classifier (one answer per square),
// then applies chess sanity rules. Pure: no DOM, no network runtime, runs in Node and in the browser.
// The network is a few small convolutions in plain typed arrays, its numbers live in app/models/squares/.
// See docs/READER-ML.md for what it was tested on and how to add a piece set.
import MODEL from '../../models/squares/squares-v1.js';
import { toEvidence } from './evidence-math.js';
import { boardOf, marksOn, kindOf } from './marks.js';

export const CLASSES = [null, 'wP', 'wN', 'wB', 'wR', 'wQ', 'wK', 'bP', 'bN', 'bB', 'bR', 'bQ', 'bK'];
const NC = 13, WP = 1, WK = 6, BP = 7, BK = 12;

// ---------- the network ----------

function decode(b64) {
  if (typeof atob === 'function') { const s = atob(b64), out = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out; }
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

/** Turns a model description (see app/models/squares/) into something that can run. */
export function loadModel(desc = MODEL) {
  const wq = new Int8Array(decode(desc.w).buffer), bb = decode(desc.b), bias = new Float32Array(bb.buffer.slice(0, bb.length - (bb.length % 4)));
  const S = desc.S, margin = desc.margin, D = S + 2 * margin;
  let h = D, c = 3, wo = 0, bo = 0;
  const layers = [];
  for (const L of desc.layers) {
    if (L.t === 'conv') {
      const n = L.co * L.k * L.k * L.ci, w = new Float32Array(n);
      for (let i = 0; i < n; i++) w[i] = wq[wo + i] * L.scale;
      const hp = h + 2 * L.p, ho = Math.floor((hp - L.k) / L.s) + 1;
      layers.push({ ...L, w, b: bias.subarray(bo, bo + L.co), hin: h, hp, ho, pad: L.p ? new Float32Array(hp * hp * L.ci) : null, win: new Float32Array(L.k * L.k * L.ci), out: new Float32Array(ho * ho * L.co) });
      wo += n; bo += L.co; h = ho; c = L.co;
    } else if (L.t === 'pool') {
      const ho = h >> 1;
      layers.push({ ...L, hin: h, ho, c, out: new Float32Array(ho * ho * c) });
      h = ho;
    } else if (L.t === 'fc') {
      const n = L.co * L.ci, w = new Float32Array(n);
      for (let i = 0; i < n; i++) w[i] = wq[wo + i] * L.scale;
      layers.push({ ...L, w, b: bias.subarray(bo, bo + L.co), out: new Float32Array(L.co) });
      wo += n; bo += L.co; h = 1; c = L.co;
    } else throw new Error(`unknown layer ${L.t}`);
  }
  return { desc, S, margin, D, N: 8 * S, layers, input: new Float32Array(D * D * 3), probs: new Float32Array(64 * NC), small: null };
}

/** Runs the network on model.input (D x D x 3, row-major, channels last). Returns the last layer's output. */
export function forward(model) {
  let x = model.input;
  for (const L of model.layers) {
    const out = L.out;
    if (L.t === 'conv') {
      const { ci, co, k, s, p, hin, hp, ho, w, b } = L;
      let src = x;
      if (p) {
        src = L.pad;                                         // the border stays zero
        for (let y = 0; y < hin; y++) src.set(x.subarray(y * hin * ci, (y + 1) * hin * ci), ((y + p) * hp + p) * ci);
      }
      const row = k * ci, step = hp * ci, n = k * row, n4 = n & ~3, win = L.win;
      for (let oy = 0, o = 0; oy < ho; oy++) for (let ox = 0; ox < ho; ox++) {
        // the window under the filter is copied out once, then every filter is a plain dot product with it
        for (let ky = 0, q = (oy * s * hp + ox * s) * ci, t = 0; ky < k; ky++, q += step) for (let i = 0; i < row; i++) win[t++] = src[q + i];
        for (let f = 0, wi = 0; f < co; f++, o++) {
          let a0 = b[f], a1 = 0, a2 = 0, a3 = 0, t = 0;
          for (; t < n4; t += 4, wi += 4) { a0 += win[t] * w[wi]; a1 += win[t + 1] * w[wi + 1]; a2 += win[t + 2] * w[wi + 2]; a3 += win[t + 3] * w[wi + 3]; }
          for (; t < n; t++, wi++) a0 += win[t] * w[wi];
          const acc = a0 + a1 + a2 + a3;
          out[o] = acc > 0 ? acc : 0;
        }
      }
    } else if (L.t === 'pool') {
      const { hin, ho, c } = L;
      for (let oy = 0, o = 0; oy < ho; oy++) for (let ox = 0; ox < ho; ox++) {
        const a = (oy * 2 * hin + ox * 2) * c, d = a + hin * c;
        for (let f = 0; f < c; f++, o++) out[o] = Math.max(x[a + f], x[a + c + f], x[d + f], x[d + c + f]);
      }
    } else {
      const { ci, co, w, b, relu } = L;
      for (let f = 0, wi = 0; f < co; f++) {
        let acc = b[f];
        for (let t = 0; t < ci; t++) acc += x[t] * w[wi++];
        out[f] = relu && acc < 0 ? 0 : acc;
      }
    }
    x = out;
  }
  return x;
}

// ---------- the picture ----------

/** Board picture N x N -> M x M (RGBA). Averages when shrinking, bilinear when growing. */
export function resizeBoard(rgba, N, M, out = new Uint8ClampedArray(M * M * 4)) {
  const k = N / M;
  if (k >= 1.5) {
    for (let y = 0, o = 0; y < M; y++) {
      const y0 = Math.floor(y * k), y1 = Math.max(y0 + 1, Math.floor((y + 1) * k));
      for (let x = 0; x < M; x++, o += 4) {
        const x0 = Math.floor(x * k), x1 = Math.max(x0 + 1, Math.floor((x + 1) * k));
        let r = 0, g = 0, b = 0;
        for (let v = y0; v < y1; v++) for (let u = x0, p = (v * N + x0) * 4; u < x1; u++, p += 4) { r += rgba[p]; g += rgba[p + 1]; b += rgba[p + 2]; }
        const n = (y1 - y0) * (x1 - x0); out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
      }
    }
    return out;
  }
  for (let y = 0, o = 0; y < M; y++) {
    const py = Math.min(N - 1, Math.max(0, (y + 0.5) * k - 0.5)), y0 = Math.min(N - 2, py | 0), fy = py - y0;
    for (let x = 0; x < M; x++, o += 4) {
      const px = Math.min(N - 1, Math.max(0, (x + 0.5) * k - 0.5)), x0 = Math.min(N - 2, px | 0), fx = px - x0, p = (y0 * N + x0) * 4, n4 = N * 4;
      for (let c = 0; c < 3; c++) out[o + c] = rgba[p + c] * (1 - fx) * (1 - fy) + rgba[p + 4 + c] * fx * (1 - fy) + rgba[p + n4 + c] * (1 - fx) * fy + rgba[p + n4 + 4 + c] * fx * fy;
      out[o + 3] = 255;
    }
  }
  return out;
}

/**
 * One brightness factor for the whole board, so a dim or an over-bright picture looks the same to the network:
 * the brightest tenth of the board (pale squares, white pieces) is put at a fixed level.
 */
export function boardGain(rgba, N) {
  const hist = new Uint32Array(256), n = N * N;
  for (let p = 0, e = n * 4; p < e; p += 4) hist[(rgba[p] + rgba[p + 1] * 2 + rgba[p + 2]) >> 2]++;
  let v = 255, left = n * 0.1;
  while (v > 0 && (left -= hist[v]) > 0) v--;
  return Math.min(4, Math.max(0.6, 225 / Math.max(1, v)));
}

/**
 * The 64 square patches as the network sees them: each square plus a margin of its neighbours, brightness fixed,
 * bytes. Past the board edge the edge pixel is repeated. Returns Uint8Array(64 * D * D * 3). N must be 8 * S.
 */
export function squarePatches(rgba, N, S, margin, out = new Uint8Array(64 * (S + 2 * margin) ** 2 * 3)) {
  const D = S + 2 * margin, gain = boardGain(rgba, N), lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.min(255, Math.round(v * gain));
  let o = 0;
  for (let sy = 0; sy < 8; sy++) for (let sx = 0; sx < 8; sx++) for (let y = 0; y < D; y++) {
    const Y = Math.min(N - 1, Math.max(0, sy * S - margin + y));
    for (let x = 0; x < D; x++) {
      const X = Math.min(N - 1, Math.max(0, sx * S - margin + x)), p = (Y * N + X) * 4;
      out[o++] = lut[rgba[p]]; out[o++] = lut[rgba[p + 1]]; out[o++] = lut[rgba[p + 2]];
    }
  }
  return out;
}

/**
 * How much the middle of a square patch varies: the largest spread, over the three colours, between the averages
 * of 4 x 4 blocks that cover the inner two thirds of the square (in brightness levels). A plain empty square
 * gives a few levels (noise), a piece gives 16 or more, unless it is a white piece on a pale square that glare or
 * blur has washed out. flatness.top is then the brightest block average of that square.
 */
export function flatness(patches, i, S, margin) {
  const D = S + 2 * margin, bs = Math.max(2, Math.round(S / 6)), nb = 4, start = margin + ((S - nb * bs) >> 1), base = i * D * D * 3;
  let spread = 0, top = 0;
  for (let c = 0; c < 3; c++) {
    let lo = Infinity, hi = -Infinity;
    for (let by = 0; by < nb; by++) for (let bx = 0; bx < nb; bx++) {
      let sum = 0;
      for (let y = 0; y < bs; y++) for (let x = 0, p = base + ((start + by * bs + y) * D + start + bx * bs) * 3 + c; x < bs; x++, p += 3) sum += patches[p];
      if (sum < lo) lo = sum; if (sum > hi) hi = sum;
    }
    if (hi - lo > spread) spread = hi - lo;
    if (hi > top) top = hi;
  }
  flatness.top = top / (bs * bs);
  return spread / (bs * bs);
}
export const FLAT_BELOW = 6, DARK_BELOW = 200;

let shared = null;
const sharedModel = () => (shared ??= loadModel());

/**
 * Class chances for all 64 squares in screen order: Float32Array(64 * 13), row i holds square (sx = i % 8, sy = i >> 3).
 * The array is reused by the next call with the same model.
 * skipFlat answers flat squares as empty without running the network (see flatness). true does that on the dark
 * squares only, where every piece stands out. 'all' does it on the pale squares too: faster, but a white piece
 * that glare has washed out on a pale square is then called empty without a warning. false never skips.
 */
export function classify(boardRGBA, N, model = sharedModel(), skipFlat = true) {
  const flat = (model.flat ??= new Float32Array(64)), tops = (model.tops ??= new Float32Array(64));
  let img = boardRGBA, n = N;
  if (N !== model.N) { model.small = resizeBoard(boardRGBA, N, model.N, model.small ?? undefined); img = model.small; n = model.N; }
  const { D, input, probs } = model, patches = (model.patches = squarePatches(img, n, model.S, model.margin, model.patches)), len = D * D * 3;
  model.skipped = 0;
  let darker = 0;
  if (skipFlat) {
    // which half of the checkerboard is the dark one
    let sum = 0;
    for (let i = 0; i < 64; i++) { flat[i] = flatness(patches, i, model.S, model.margin); tops[i] = flatness.top; sum += (((i & 7) + (i >> 3)) & 1 ? 1 : -1) * tops[i]; }
    darker = sum < 0 ? 1 : 0;
  }
  for (let i = 0; i < 64; i++) {
    if (skipFlat && flat[i] < FLAT_BELOW && (skipFlat === 'all' || ((((i & 7) + (i >> 3)) & 1) === darker && tops[i] < DARK_BELOW))) {
      probs.fill(0, i * NC, i * NC + NC); probs[i * NC] = 1; model.skipped++;
      continue;
    }
    for (let t = 0, p = i * len; t < len; t++, p++) input[t] = patches[p] * (1 / 255) - 0.5;
    const z = forward(model);
    let m = -Infinity, sum = 0;
    for (let c = 0; c < NC; c++) if (z[c] > m) m = z[c];
    for (let c = 0; c < NC; c++) sum += (probs[i * NC + c] = Math.exp(z[c] - m));
    for (let c = 0; c < NC; c++) probs[i * NC + c] /= sum;
  }
  return probs;
}

// ---------- chess sanity ----------

function counts(pick) {
  const n = new Int32Array(NC);
  for (let i = 0; i < 64; i++) n[pick[i]]++;
  return n;
}
/** How badly a set of picks breaks the rules: 0 means it could be a real position as far as the counts go. */
function broken(n) {
  let v = Math.abs(n[WK] - 1) + Math.abs(n[BK] - 1);
  for (const o of [0, 6]) {
    const pawns = n[WP + o], total = pawns + n[2 + o] + n[3 + o] + n[4 + o] + n[5 + o] + n[6 + o];
    // more than two knights, bishops or rooks, or more than one queen, each cost a pawn
    const extra = Math.max(0, n[2 + o] - 2) + Math.max(0, n[3 + o] - 2) + Math.max(0, n[4 + o] - 2) + Math.max(0, n[5 + o] - 1);
    v += Math.max(0, pawns - 8) + Math.max(0, total - 16) + Math.max(0, extra - Math.max(0, 8 - pawns));
  }
  return v;
}

/**
 * Picks one class per square from the chances and repairs a reading that cannot be a position: exactly one king
 * each, no pawns on the first or last rank, at most 8 pawns and 16 pieces a side, extra queens and so on only
 * as far as pawns are missing. Each repair step is the single cheapest change (by chance) that helps.
 * Returns { pick: Uint8Array(64), repaired: [square index] }.
 */
export function pickAndRepair(probs) {
  const pick = new Uint8Array(64), P = probs, ok = (i, c) => !((c === WP || c === BP) && (i < 8 || i >= 56));
  for (let i = 0; i < 64; i++) {
    let best = 0, bp = -1;
    for (let c = 0; c < NC; c++) if (ok(i, c) && P[i * NC + c] > bp) { bp = P[i * NC + c]; best = c; }
    pick[i] = best;
  }
  const n = counts(pick), repaired = [];
  let v = broken(n);
  for (let guard = 0; v > 0 && guard < 24; guard++) {
    let bi = -1, bc = 0, bcost = Infinity, bv = v;
    for (let i = 0; i < 64; i++) {
      const cur = pick[i], lp = Math.log(Math.max(1e-9, P[i * NC + cur]));
      n[cur]--;
      for (let c = 0; c < NC; c++) {
        if (c === cur || !ok(i, c)) continue;
        n[c]++;
        const nv = broken(n);
        n[c]--;
        if (nv >= v) continue;
        // cost per step of improvement, so one change that fixes two things is preferred
        const cost = (lp - Math.log(Math.max(1e-9, P[i * NC + c]))) / (v - nv);
        if (cost < bcost) { bcost = cost; bi = i; bc = c; bv = nv; }
      }
      n[cur]++;
    }
    if (bi < 0) break;
    n[pick[bi]]--; n[bc]++; pick[bi] = bc; v = bv;
    if (!repaired.includes(bi)) repaired.push(bi);
  }
  return { pick, repaired, legalCounts: v === 0 };
}

// ---------- which way round, and whose move ----------

/**
 * Colour at the bottom of the screen, from where the pieces stand: { score, pawns }, score > 0 means white.
 * Pawns say the most (they only move forward, a pawn on its own second row has not moved), kings and the other
 * pieces a little. With few pawns left this is a weak guess, see orientationKnown.
 */
export function orientationScore(pick) {
  let s = 0, pawns = 0;
  for (let i = 0; i < 64; i++) {
    const c = pick[i]; if (!c) continue;
    const y = (i >> 3) - 3.5, white = c <= 6, t = white ? c : c - 6, w = t === 1 ? 1 : t === 6 ? 2.5 : 0.4;
    if (t === 1) pawns++;
    s += (white ? y : -y) * w + (t === 1 && (i >> 3) === (white ? 6 : 1) ? 1.5 : 0) - (t === 1 && (i >> 3) === (white ? 1 : 6) ? 1.5 : 0);
  }
  return { score: s, pawns };
}

/** The plain colour of every square (pieces mostly leave the rim of a square free), for the tint test. */
function squareColours(rgba, N) {
  const S = N / 8, out = new Float32Array(64 * 3), pts = [[0.14, 0.1], [0.86, 0.1], [0.5, 0.06], [0.1, 0.5], [0.9, 0.5], [0.1, 0.3], [0.9, 0.3]], v = [[], [], []];
  for (let i = 0; i < 64; i++) {
    v[0].length = v[1].length = v[2].length = 0;
    for (const [u, w] of pts) {
      const p = (Math.min(N - 1, Math.floor(((i >> 3) + w) * S)) * N + Math.min(N - 1, Math.floor(((i & 7) + u) * S))) * 4;
      v[0].push(rgba[p]); v[1].push(rgba[p + 1]); v[2].push(rgba[p + 2]);
    }
    for (let c = 0; c < 3; c++) out[i * 3 + c] = v[c].sort((a, b) => a - b)[3];
  }
  return out;
}
/**
 * Squares whose colour is tinted away from the other squares of their shade (the last-move highlight). red gets the squares
 * that carry another mark: a premove, a king in check, and on a Lichess board a clicked piece.
 */
export function tintedSquares(rgba, N, red = null) {
  const col = squareColours(rgba, N), gain = boardGain(rgba, N), base = [[0, 0, 0], [0, 0, 0]], list = [];
  for (const sh of [0, 1]) for (let c = 0; c < 3; c++) {
    const a = []; for (let i = 0; i < 64; i++) if ((((i & 7) + (i >> 3)) & 1) === sh) a.push(col[i * 3 + c]);
    base[sh][c] = a.sort((x, y) => x - y)[16];
  }
  // the square colours as a camera shows them, light first (the board may be a whole square off in a bad picture: then marks stays null)
  const six = [...base[0], ...base[1]], board = boardOf(six), marks = board && marksOn(board, six);
  const all = [];
  for (let i = 0; i < 64; i++) {
    const b = base[((i & 7) + (i >> 3)) & 1], d = [col[i * 3] - b[0], col[i * 3 + 1] - b[1], col[i * 3 + 2] - b[2]], m = (d[0] + d[1] + d[2]) / 3;
    // a tint changes the colour, glare and shadow only change the brightness: take the brightness part out
    const t = (Math.abs(d[0] - m) + Math.abs(d[1] - m) + Math.abs(d[2] - m)) * gain;      // as it would be at normal brightness
    if (d[0] - m > 14 && d[1] - m < -0.2 * (d[0] - m)) { red?.push(i); continue; }      // the red of a premove is not the last move
    const kind = marks && t > 14 ? kindOf(marks, ((i & 7) + (i >> 3)) & 1, d[0] - m, d[1] - m, d[2] - m, m) : null;
    if (kind === 'premove' || kind === 'selected') { red?.push(i); continue; }
    if (marks && kind !== 'last' && t > 22) continue;      // glare or a shadow: on this board the highlight is known
    all.push({ i, t, d: [d[0] - m, d[1] - m, d[2] - m], last: kind === 'last' });
  }
  // A clear highlight is over 48. A real camera washes it out, so when fewer than two squares are that clear, a lower
  // limit is tried: as low as the quiet of the other squares allows. It only counts when exactly two squares stand out.
  for (const x of all) if (x.t > (x.last ? 34 : 48)) list.push(x);
  if (list.length < 2) {
    const noise = all.map((x) => x.t).sort((a, b) => b - a)[8] ?? 0, low = all.filter((x) => x.t > Math.max(22, 2 * noise));
    if (low.length === 2) return low;
  }
  return list;
}

const nameOf = (i, white) => (white ? 'abcdefgh'[i & 7] + (8 - (i >> 3)) : 'abcdefgh'[7 - (i & 7)] + ((i >> 3) + 1));

/** Piece placement part of a FEN from picks in screen order. */
export function placementOf(pick, white = true) {
  let out = '';
  for (let r = 0; r < 8; r++) {
    let gap = 0;
    for (let f = 0; f < 8; f++) {
      const c = pick[white ? r * 8 + f : (7 - r) * 8 + 7 - f];
      if (!c) { gap++; continue; }
      if (gap) { out += gap; gap = 0; }
      const ch = 'PNBRQK'[(c - 1) % 6]; out += c <= 6 ? ch : ch.toLowerCase();
    }
    if (gap) out += gap;
    if (r < 7) out += '/';
  }
  return out;
}

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

/**
 * readBoard(boardRGBA, N, opts) -> the position in the picture.
 *   boardRGBA: N x N RGBA, row 0 is the top of the board as it looks on the screen. N = 192 (24 px a square)
 *     is what the network was trained at, any other N is resampled first.
 *   opts.orientation: 'white' | 'black' when the caller already knows the colour at the bottom.
 *   opts.unsureBelow: squares whose chance is under this are listed as unsure (default 0.9).
 *   opts.model: a model from loadModel(), default the built-in one.
 *   opts.prior: evidence of earlier pictures of the same position (evidence.js, 64 x 13). The answer then has `fused`, the
 *     reading of all the pictures together, in the same shape.
 *   opts.skipFlat: true (default) answers flat dark squares as empty without the network, 'all' flat pale squares
 *     too (fastest, less careful in glare), false runs the network on every square.
 * Returns {
 *   squares: 64 x { piece: 'wP' | ... | null, p } in screen order (index = sy * 8 + sx),
 *   placement: FEN piece placement, fen: a full FEN (castling and en passant unknown: '-'),
 *   orientation: 'white' | 'black', orientationKnown (false when the position says little, as in a bare endgame),
 *   orientationScore,
 *   highlight: [square names] tinted squares, lastMove: 'e2e4' | null when a tinted pair explains a move,
 *   inMotion: true when a move is caught half way (both tinted squares empty), read the next picture instead,
 *   turn: 'w' | 'b', turnKnown, confidence: 0..1 (chance that every square is right),
 *   probs: the chances of this picture alone (64 x 13), tintAt and redAt: tinted and premove squares as screen indexes,
 *   unsure: [square names], repaired: [square names] changed by the sanity rules, legalCounts: boolean
 * }
 */
export function readBoard(boardRGBA, N, opts = {}) {
  const model = opts.model ?? sharedModel(), probs = classify(boardRGBA, N, model, opts.skipFlat ?? true).slice();
  const red = [], tint = tintedSquares(boardRGBA, N, red).sort((a, b) => b.t - a.t), out = interpret(probs, tint, opts);
  out.probs = probs; out.tintAt = tint.map((t) => t.i); out.redAt = red;
  if (opts.prior) {
    const sum = toEvidence(probs), p = new Float32Array(64 * NC);
    for (let i = 0; i < 64; i++) {
      let top = -Infinity, all = 0;
      for (let c = 0; c < NC; c++) { sum[i * NC + c] += opts.prior[i * NC + c]; if (sum[i * NC + c] > top) top = sum[i * NC + c]; }
      for (let c = 0; c < NC; c++) all += (p[i * NC + c] = Math.exp(sum[i * NC + c] - top));
      for (let c = 0; c < NC; c++) p[i * NC + c] /= all;
    }
    out.fused = interpret(p, tint, opts);
  }
  return out;
}
/** From the chances and the tinted squares to a position with the chess rules applied. */
function interpret(probs, tint, opts) {
  const { pick, repaired, legalCounts } = pickAndRepair(probs);
  const { score, pawns } = orientationScore(pick);
  const orientation = opts.orientation ?? (score >= 0 ? 'white' : 'black'), white = orientation === 'white';
  const squares = [], unsure = [], floor = opts.unsureBelow ?? 0.9;
  let logp = 0;
  for (let i = 0; i < 64; i++) {
    const p = probs[i * NC + pick[i]];
    squares.push({ piece: CLASSES[pick[i]], p });
    logp += Math.log(Math.max(1e-6, p));
    if (p < floor) unsure.push(nameOf(i, white));
  }
  const placement = placementOf(pick, white);
  // tinted pair: the piece now stands on one of them, the other is empty
  let lastMove = null, turn = null;
  // both tinted squares empty: the move is still sliding (or being dragged), this picture is not the position yet
  const inMotion = tint.length === 2 && pick[tint[0].i] === 0 && pick[tint[1].i] === 0;
  if (tint.length === 2 && (pick[tint[0].i] === 0) !== (pick[tint[1].i] === 0)) {
    const to = pick[tint[0].i] ? tint[0].i : tint[1].i, from = to === tint[0].i ? tint[1].i : tint[0].i;
    lastMove = nameOf(from, white) + nameOf(to, white);
    turn = pick[to] <= 6 ? 'b' : 'w';
  }
  const turnKnown = turn != null;
  if (!turnKnown) turn = placement === START ? 'w' : white ? 'w' : 'b';       // a guess: people ask for help on their own move
  return {
    squares, placement, fen: `${placement} ${turn} - - 0 1`, orientation,
    orientationKnown: opts.orientation != null || (Math.abs(score) >= 6 && pawns >= 4), orientationScore: score,
    highlight: tint.map((t) => nameOf(t.i, white)), lastMove, turn, turnKnown,
    inMotion, confidence: Math.exp(logp), unsure, repaired: repaired.map((i) => nameOf(i, white)), legalCounts,
  };
}

export const modelInfo = () => { const m = sharedModel(); return { name: m.desc.name, S: m.S, N: m.N, margin: m.margin, params: m.desc.params }; };
