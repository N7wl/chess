// Pure move tracker. Contract: docs/DESIGN.md.
//
// Fast path, every frame: the background colour of each square (corner patches) is compared with the
// learned colour. The two squares of the last move shift colour in the same way (yellow on the default
// theme, green or blue on others, the shift is learned, never assumed). Two shifted squares that form a
// legal move are the early decision. Nothing else is read in the fast path.
// Slow path, only on a quiet picture: every square is compared with the learned picture of the piece
// that should stand on it (templates cut from the user's own screen at the start position).
// That verifies or repairs the early decision, names promotions, finds takebacks, and can read a
// whole board from zero to join a game that is already running (readBoard).
import { Chess } from '../core/chess.js';
import { LOOKS as BUILT_IN } from './looks.js';
import { boardOf, marksOn, kindOf } from './marks.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const LETTERS = ' PNBRQKpnbrqk';
const codeOf = (color, type) => LETTERS.indexOf(color === 'w' ? type.toUpperCase() : type);
const FALLBACK = [5, 4, 3, 2, 1, 6];       // stand-in looks for a piece that was never seen, same colour
const median = (a) => { const s = Float32Array.from(a).sort(); return s[s.length >> 1]; };

export function createTracker(opts = {}) {
  const TINT = opts.tint ?? 0.13;          // colour shift that counts as a highlight, as a share of the light square brightness
  const SETTLE = opts.settleFrames ?? 3;   // quiet frames before the picture is verified
  const LOST_MS = opts.lostMs ?? 4000;
  const DOUBLE = opts.doubleLook ?? true;  // look twice when the new highlight shares a square with the old one
  const REREAD_MS = opts.rereadMs ?? 1000; // how long 'unsure' lasts before the whole board is read again
  const ASK_MS = opts.askMs ?? 1200;       // searching this long without known looks asks for the start position
  const MIN_QUALITY = opts.minQuality ?? 0.4;   // below this no known look explains the pieces in the picture
  const TWICE = opts.twiceRead ?? 0.25;    // a reading that is not sure is taken when the next look says the same and both are at least this sure.
                                           // With a second reader next to this one (vision/second-reader.js) the app sets it to 0.6 and leaves weak readings to the two together.
  let distrusted = null, distrustedAt = -1e9, lastT = 0;   // a piece placement the second reader spoke against: not taken again for a while

  // per square buffers
  const bg = new Float32Array(192), abg = new Float32Array(192), base = new Float32Array(192), abase = new Float32Array(192), bg4 = new Float32Array(192);
  const slope = new Float32Array(64);       // light change across each square, from tops()
  const bgP = new Float32Array(768), accP = new Float32Array(768), baseP = new Float32Array(768);      // the four corner patches on their own
  const dq = new Float32Array(64).fill(0.004), lg = new Float32Array(64).fill(1);
  const tint = new Uint8Array(64), tintAge = new Uint8Array(64), orphanT = new Float64Array(64).fill(-1e9), redT = new Float64Array(64).fill(-1e9), mm = new Uint8Array(64), blind = new Uint8Array(64), gain = new Float32Array([1, 1, 1]);
  const pos = new Int8Array(64), prevPos = new Int8Array(64), tmp = new Int8Array(64);
  const pairIdx = new Int16Array(4096);
  const Dc = new Float32Array(64 * 13), dcur = new Float32Array(64), bestD = new Float32Array(64), bestC = new Int8Array(64);
  // learned looks
  const sb = new Float32Array(6);          // light and dark square colour when the looks were learned
  const tv = new Float32Array(6), tvKnown = [false, false];   // highlight colour shift per square shade
  // marks: what this page paints besides the last move, when the board is one that vision/marks.js knows. seeded: the
  // highlight colour is the one expected on that board and was not seen yet. tint: 1 the last move, 2 a premove, 3 a
  // clicked piece or a king in check (of 2 and 3 nothing follows, and what stands there is not checked)
  let marks = null; const seeded = [false, false];
  const has = new Uint8Array(26), src = new Int8Array(26).fill(-1);
  let N = 0, S = 0, acc = null, tplP = null, tplA = null, Eoff = null, lightY = 200, haveLooks = false;

  let chess, fen, orientation, phase, calibrated, moves, prevMoves, dirty, pending;
  let lastA, lastB, lastMove, stable, frames, tintSeen, confirmed, confidence, T1 = 10;
  let pairKey, pairFrames, badFrames, occludedAt, occludedSent, unsureSent, badSince, tN, tA, tB, cN, rN = 0, soloKey = -1, soloFrames = 0, searchedKey;
  let uncal = 0, restless = false, calm = false, tintChanged = false, dbg = '', reason = null, turnGuessed = false, searchSince = -1, asked = false, lastRead = -1e9, badList = [], verifiedAt = -1;

  function clearRun() {
    moves = []; prevMoves = null; dirty = true; pending = null;
    lastA = lastB = -1; lastMove = null; stable = frames = 0; tintSeen = false; confirmed = true; confidence = 0;
    pairKey = -1; pairFrames = badFrames = 0; occludedAt = -1; occludedSent = unsureSent = false; badSince = -1; searchedKey = '';
    restless = false; uncal = 0; reason = null; turnGuessed = false; searchSince = -1; asked = false; badList = []; tint.fill(0); tintAge.fill(0); orphanT.fill(-1e9); redT.fill(-1e9); rN = 0; soloKey = -1; verifiedAt = -1; calm = false;
  }
  function reset(f, o) {
    clearRun(); calibrated = false; distrusted = null;
    if (f) { chess = new Chess(f); fen = f; orientation = o || 'white'; phase = 'tracking'; loadPos(chess, pos); }
    else { chess = new Chess(START); fen = START; orientation = o || 'white'; phase = 'searching'; pos.fill(0); }
  }

  const sqIdx = (s) => {
    const f = s.charCodeAt(0) - 97, r = s.charCodeAt(1) - 49;
    return orientation === 'white' ? (7 - r) * 8 + f : r * 8 + 7 - f;
  };
  const idxSq = (i) => {
    const x = i & 7, y = i >> 3;
    return orientation === 'white' ? 'abcdefgh'[x] + (8 - y) : 'abcdefgh'[7 - x] + (y + 1);
  };
  const shade = (i) => ((i & 7) + (i >> 3)) & 1;   // 0 light, 1 dark, the same in both orientations

  function loadPos(c, out) {
    out.fill(0);
    for (const row of c.board()) for (const p of row) if (p) out[sqIdx(p.square)] = codeOf(p.color, p.type);
  }

  // Everything a legal move does to the board, as [square, new content] pairs
  function cook(c) {
    return c.moves({ verbose: true }).map((m) => {
      const from = sqIdx(m.from), to = sqIdx(m.to);
      const set = [from, 0, to, codeOf(m.color, m.promotion || m.piece)];
      let alt = -1;
      const r = m.from[1];
      if (m.flags.includes('e')) set.push(sqIdx(m.to[0] + r), 0);
      if (m.flags.includes('k')) { alt = sqIdx('h' + r); set.push(alt, 0, sqIdx('f' + r), codeOf(m.color, 'r')); }
      if (m.flags.includes('q')) { alt = sqIdx('a' + r); set.push(alt, 0, sqIdx('d' + r), codeOf(m.color, 'r')); }
      return { uci: m.from + m.to + (m.promotion || ''), san: m.san, after: m.after, promotion: m.promotion, from, to, alt, set };
    });
  }
  // Rules work is put off to the frame after a decision, so a decision itself stays cheap
  function refresh() {
    if (pending) { chess.move(pending); pending = null; }
    moves = cook(chess); dirty = false;
    pairIdx.fill(-1);
    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      if (m.promotion && m.promotion !== 'q') continue;
      pairIdx[m.from * 64 + m.to] = pairIdx[m.to * 64 + m.from] = i;
      if (m.alt >= 0) pairIdx[m.from * 64 + m.alt] = pairIdx[m.alt * 64 + m.from] = i;
    }
  }

  function resize(n) {
    N = n; S = N >> 3;
    acc = new Float32Array(N * N * 3); tplP = new Float32Array(26 * S * S * 3); tplA = new Float32Array(26 * S * S); Eoff = new Float32Array(2 * S * S * 3);
    has.fill(0); src.fill(-1); haveLooks = false; calibrated = false; stable = 0;
  }

  // Corner patches of every square, from the frame (RGBA, step 4) or from the averaged picture (RGB, step 3).
  // out gets the mean of the four patches, outP each patch on its own (a piece may cover one or two of them).
  function patches(d, st, out, outP) {
    const W = N * st, m = Math.max(1, S >> 4), c = Math.max(2, (S * 3) >> 4), n = c * c, far = (S - 2 * m - c);
    for (let i = 0; i < 64; i++) {
      const o = (i >> 3) * S * W + (i & 7) * S * st, k = i * 3;
      let tr = 0, tg = 0, tb = 0;
      for (let q = 0; q < 4; q++) {
        const p0 = o + (m + (q >> 1) * far) * W + (m + (q & 1) * far) * st;
        let r = 0, g = 0, b = 0;
        for (let y = 0; y < c; y++) { let p = p0 + y * W; for (let x = 0; x < c; x++, p += st) { r += d[p]; g += d[p + 1]; b += d[p + 2]; } }
        const j = i * 12 + q * 3;
        outP[j] = r / n; outP[j + 1] = g / n; outP[j + 2] = b / n;
        tr += r; tg += g; tb += b;
      }
      out[k] = tr / (4 * n); out[k + 1] = tg / (4 * n); out[k + 2] = tb / (4 * n);
    }
  }

  // Clean background of every square in the averaged picture. Pieces reach the square corners (wide bases,
  // crown tips), so corner patches are not clean. Instead take the pixels along the top, left and right edge of
  // the square (the bottom edge is where piece bases sit) and, per colour channel, average the third of them
  // that lies closest together. Background pixels agree with each other, piece pixels do not.
  // The slow path uses this, the fast path uses the cheaper four corner patches.
  let ringIdx = null, ringSort = null;
  function tops(out) {
    const W = N * 3, m = Math.max(1, S >> 4), w = S - 2 * m, n = 3 * w - 3;
    if (!ringIdx || ringIdx.length !== n) {
      ringIdx = new Int32Array(n); ringSort = new Float32Array(n);
      let j = 0;
      for (let x = 0; x < w; x++) ringIdx[j++] = m * W + (m + x) * 3;
      for (let y = 1; y < w - 1; y++) { ringIdx[j++] = (m + y) * W + m * 3; ringIdx[j++] = (m + y) * W + (m + w - 1) * 3; }
      ringIdx[j++] = (m + w - 1) * W + m * 3;
    }
    const k = Math.max(3, (n / 3) | 0);
    for (let i = 0; i < 64; i++) {
      const o = (i >> 3) * S * W + (i & 7) * S * 3;
      for (let c = 0; c < 3; c++) {
        for (let j = 0; j < n; j++) ringSort[j] = acc[o + ringIdx[j] + c];
        ringSort.sort();
        let at = 0, best = Infinity;
        for (let j = 0; j + k <= n; j++) { const r = ringSort[j + k - 1] - ringSort[j]; if (r < best) { best = r; at = j; } }
        let v = 0;
        for (let j = at; j < at + k; j++) v += ringSort[j];
        out[i * 3 + c] = v / k;
      }
    }
  }

  // Per frame: square backgrounds, and a motion test. Motion is the change of a few pixels in the middle of
  // each square, divided by the square brightness (so flicker bands do not count), against the square's own noise level.
  let prevS = null, seen = 0;
  function features(d) {
    const W = N * 4, lo = (S * 3) >> 4, hi = S - lo, st = Math.max(2, (hi - lo) / 5 | 0), per = Math.ceil((hi - lo) / st) ** 2;
    if (!prevS || prevS.length !== 64 * per) { prevS = new Float32Array(64 * per); seen = 0; }
    patches(d, 4, bg, bgP);
    let moved = false, j = 0;
    for (let i = 0; i < 64; i++) {
      const o = (i >> 3) * S * W + (i & 7) * S * 4, k = i * 3, inv = 1 / (bg[k] + bg[k + 1] + bg[k + 2] + 3);
      let v = 0;
      for (let y = lo; y < hi; y += st) { let p = o + y * W + lo * 4; for (let x = lo; x < hi; x += st, p += st * 4, j++) { const n = (d[p] + d[p + 1] + d[p + 2]) * inv, e = n - prevS[j]; prevS[j] = n; v += e < 0 ? -e : e; } }
      v /= per;
      if (seen < 2) { dq[i] = seen ? v : 0.004; continue; }      // the first pair of frames sets the noise level
      const lim = dq[i] * (seen < 10 ? 2.6 : 1.9); if (v > (lim > 0.012 ? lim : 0.012)) moved = true;
      const c = dq[i] * 1.5 + 0.004; dq[i] += (seen < 8 ? 0.3 : 0.1) * ((v < c ? v : c) - dq[i]);
    }
    return moved || seen++ < 1;
  }
  // Running average of the picture while it is quiet. This is what the slow path reads.
  function settle(d, moved) {
    if (moved) { stable = 0; calm = false; } else stable++;
    // once the quiet picture has been verified, the average and the checks run on every fourth frame only
    if (calm && stable > SETTLE + 1 && (frames & 3)) return;
    const n = acc.length;
    if (!stable) for (let p = 0, j = 0; j < n; p += 4, j += 3) { acc[j] = d[p]; acc[j + 1] = d[p + 1]; acc[j + 2] = d[p + 2]; }
    else {
      const a = Math.max(0.2, 1 / (stable + 1));
      for (let p = 0, j = 0; j < n; p += 4, j += 3) { acc[j] += a * (d[p] - acc[j]); acc[j + 1] += a * (d[p + 1] - acc[j + 1]); acc[j + 2] += a * (d[p + 2] - acc[j + 2]); }
    }
  }

  // ---------- learned looks ----------

  function shadeMedians(out) {
    const a = new Float32Array(32);
    for (let s = 0; s < 2; s++) for (let c = 0; c < 3; c++) {
      let n = 0;
      for (let i = 0; i < 64; i++) if (shade(i) === s) a[n++] = abg[i * 3 + c];
      out[s * 3 + c] = median(a);
    }
  }
  const chroma1 = (r, g, b) => { const m = (r + g + b) / 3; return Math.abs(r - m) + Math.abs(g - m) + Math.abs(b - m); };
  // How far a square colour is from what plain light can do to the shade colour. Glare adds white (up to the
  // sensor limit), shadow and flicker scale. What is left over is a real colour change, such as the highlight.
  const burnt = (k) => abg[k] > 249 || abg[k + 1] > 249 || abg[k + 2] > 249;      // the sensor is at its limit there, the colour cannot be judged
  function shift(r, g, b, r0, g0, b0) {
    const k = (r + g + b - r0 - g0 - b0) / 3;
    if (k > 0) {
      let kk = k;
      for (let n = 0; n < 2; n++) { const over = Math.max(0, r0 + kk - 255) + Math.max(0, g0 + kk - 255) + Math.max(0, b0 + kk - 255); kk += over / 3; }   // what clipping takes away
      const res = Math.abs(r - Math.min(255, r0 + kk)) + Math.abs(g - Math.min(255, g0 + kk)) + Math.abs(b - Math.min(255, b0 + kk));
      // a highlight changes the colour far more than the brightness. Strong glare does the opposite, and what is
      // left over there is only the sensor running into its limit.
      return res < 0.6 * k ? 0 : res;
    }
    const f = (r + g + b) / (r0 + g0 + b0 || 1);
    return Math.abs(r - r0 * f) + Math.abs(g - g0 * f) + Math.abs(b - b0 * f);
  }

  // the board is known by its colours: what the last move, a premove and a clicked piece look like on it
  function seedMarks() {
    const board = boardOf(sb);
    marks = board && marksOn(board, sb);
    for (let s = 0; s < 2; s++) {
      if (!marks && seeded[s]) tvKnown[s] = false;
      seeded[s] = !!marks && !tvKnown[s];
      if (seeded[s]) { tv.set(marks.last[s], s * 3); tvKnown[s] = true; }
    }
  }
  function buildSrc() {
    for (let c = 1; c < 13; c++) for (let s = 0; s < 2; s++) {
      let j = has[c * 2 + s] ? c * 2 + s : has[c * 2 + 1 - s] ? c * 2 + 1 - s : -1;
      if (j < 0) for (const f of FALLBACK) { const x = (c > 6 ? f + 6 : f) * 2; if (has[x + s]) { j = x + s; break; } if (has[x + 1 - s]) { j = x + 1 - s; break; } }
      src[c * 2 + s] = j;
    }
  }

  // Learn square colours and piece pictures from the averaged picture, whose contents are known (pos)
  function calibrate() {
    tops(abg); patches(acc, 3, bg4, accP); shadeMedians(sb);
    lightY = Math.max(20, (sb[0] + sb[1] + sb[2]) / 3);
    const SS = S * S, lim = TINT * lightY, odd = new Uint8Array(64);
    for (let i = 0; i < 64; i++) {
      const s = shade(i) * 3, k = i * 3;
      odd[i] = !burnt(k) && shift(abg[k], abg[k + 1], abg[k + 2], sb[s], sb[s + 1], sb[s + 2]) > lim ? 1 : 0;   // highlighted right now
      for (let c = 0; c < 3; c++) {
        const off = odd[i] ? sb[s + c] - abg[k + c] : 0;       // take a highlight that is on right now out again
        abase[k + c] = abg[k + c] + off; base[k + c] = bg4[k + c] + off;
        for (let q = 0; q < 4; q++) baseP[i * 12 + q * 3 + c] = accP[i * 12 + q * 3 + c] + off;
      }
    }
    gain[0] = gain[1] = gain[2] = 1; lg.fill(1);
    const cnt = new Float32Array(26), ecnt = [0, 0];
    Eoff.fill(0); tplP.fill(0); tplA.fill(0); has.fill(0);
    for (let i = 0; i < 64; i++) {
      if (odd[i]) continue;
      const s = shade(i), k = i * 3, x0 = (i & 7) * S, y0 = (i >> 3) * S;
      if (!pos[i]) {
        ecnt[s]++;
        for (let y = 0, t = s * SS * 3; y < S; y++) for (let x = 0, a = ((y0 + y) * N + x0) * 3; x < S; x++, a += 3, t += 3) {
          Eoff[t] += acc[a] - abg[k]; Eoff[t + 1] += acc[a + 1] - abg[k + 1]; Eoff[t + 2] += acc[a + 2] - abg[k + 2];
        }
      } else {
        const j = pos[i] * 2 + s; cnt[j]++;
        for (let y = 0, t = j * SS * 3; y < S; y++) for (let x = 0, a = ((y0 + y) * N + x0) * 3; x < S; x++, a += 3, t += 3) {
          tplP[t] += acc[a] - (abg[k] - sb[s * 3]); tplP[t + 1] += acc[a + 1] - (abg[k + 1] - sb[s * 3 + 1]); tplP[t + 2] += acc[a + 2] - (abg[k + 2] - sb[s * 3 + 2]);
        }
      }
    }
    for (let s = 0; s < 2; s++) if (ecnt[s]) for (let t = s * SS * 3, e = t + SS * 3; t < e; t++) Eoff[t] /= ecnt[s];
    const cut = 0.15 * lightY, like = new Uint8Array(SS), B = new Float32Array(SS * 3);
    for (let j = 2; j < 26; j++) if (cnt[j]) { has[j] = 1; for (let t = j * SS * 3, e = t + SS * 3; t < e; t++) tplP[t] /= cnt[j]; }
    // Turn every picture into colour times cover plus cover (alpha), so it can be laid over any square colour.
    for (let j = 2; j < 26; j++) {
      if (!has[j]) continue;
      const s = j & 1, o = j * SS * 3, e = s * SS * 3, twin = has[j ^ 1] ? (j ^ 1) * SS * 3 : -1, e2 = (1 - s) * SS * 3;
      for (let t = 0; t < SS * 3; t++) B[t] = sb[s * 3 + (t % 3)] + Eoff[e + t];
      if (twin >= 0) {
        // seen on a light and on a dark square: cover is how little the picture follows the square colour
        for (let t = 0; t < SS; t++) {
          const t3 = t * 3;
          let num = 0, den = 0;
          for (let c = 0; c < 3; c++) { const db = B[t3 + c] - sb[(1 - s) * 3 + c] - Eoff[e2 + t3 + c]; num += (tplP[o + t3 + c] - tplP[twin + t3 + c]) * db; den += db * db; }
          const al = Math.min(1, Math.max(0, 1 - num / (den || 1)));
          tplA[j * SS + t] = al < 0.12 ? 0 : al > 0.88 ? 1 : al;
        }
      } else {
        // seen on one shade only: piece pixels are those not connected to the square edge through
        // background-like pixels, and pixels on the rim of the piece are partly see-through
        const stack = [];
        for (let t = 0; t < SS; t++) {
          const t3 = t * 3;
          like[t] = Math.abs(tplP[o + t3] - B[t3]) + Math.abs(tplP[o + t3 + 1] - B[t3 + 1]) + Math.abs(tplP[o + t3 + 2] - B[t3 + 2]) <= cut ? 1 : 0;
        }
        // The same piece of the other colour has the same outline and stands on the other square shade at the
        // start (queens and kings). Where either of the two differs from its square, there is piece. This saves a
        // pale piece on a pale square, whose body cannot be told from the square.
        const mate = (j >= 14 ? j - 12 : j + 12) ^ 1;
        if (has[mate] && !has[mate ^ 1]) {
          const ms = mate & 1, mo = mate * SS * 3, me = ms * SS * 3;
          for (let t = 0; t < SS; t++) {
            const t3 = t * 3;
            if (Math.abs(tplP[mo + t3] - sb[ms * 3] - Eoff[me + t3]) + Math.abs(tplP[mo + t3 + 1] - sb[ms * 3 + 1] - Eoff[me + t3 + 1]) + Math.abs(tplP[mo + t3 + 2] - sb[ms * 3 + 2] - Eoff[me + t3 + 2]) > cut) like[t] = 0;
          }
        }
        for (let x = 0; x < S; x++) stack.push(x, (S - 1) * S + x, x * S, x * S + S - 1);
        while (stack.length) {
          const t = stack.pop();
          if (like[t] !== 1) continue;
          like[t] = 2;
          const x = t % S;
          if (x > 0) stack.push(t - 1); if (x < S - 1) stack.push(t + 1); if (t >= S) stack.push(t - S); if (t < SS - S) stack.push(t + S);
        }
        for (let t = 0; t < SS; t++) {
          if (like[t] === 2) { tplA[j * SS + t] = 0; continue; }
          const x = t % S, y = (t / S) | 0;
          let rim = false, far = -1, ft = t;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= S || Y >= S) continue;
            const u = Y * S + X, u3 = u * 3;
            if (like[u] === 2) { if (!dx || !dy) rim = true; continue; }
            const v = Math.abs(tplP[o + u3] - B[u3]) + Math.abs(tplP[o + u3 + 1] - B[u3 + 1]) + Math.abs(tplP[o + u3 + 2] - B[u3 + 2]);
            if (v > far) { far = v; ft = u; }
          }
          let al = 1;
          if (rim && ft !== t) {
            let num = 0, den = 0;
            for (let c = 0; c < 3; c++) { const dc = tplP[o + ft * 3 + c] - B[ft * 3 + c]; num += (tplP[o + t * 3 + c] - B[t * 3 + c]) * dc; den += dc * dc; }
            al = Math.min(1, Math.max(0.3, num / (den || 1)));
          }
          tplA[j * SS + t] = al;
        }
      }
    }
    // keep colour times cover: picture minus the part of the square that shows through
    for (let j = 2; j < 26; j++) if (has[j]) {
      const s = j & 1, o = j * SS * 3, e = s * SS * 3;
      for (let t = 0; t < SS; t++) { const u = 1 - tplA[j * SS + t]; for (let c = 0; c < 3; c++) tplP[o + t * 3 + c] -= u * (sb[s * 3 + c] + Eoff[e + t * 3 + c]); }
    }
    buildSrc(); seedMarks();
    calibrated = haveLooks = true;
  }

  // the background of square i, against the plain colour of its shade, is painted, but not for the last move: the red of a
  // premove or of a king in check, or a mark that only this board has
  function isRed(i, now) {
    const k = i * 3, s = shade(i) * 3;
    const dr = (abg[k] - now[s]) / gain[0], dg = (abg[k + 1] - now[s + 1]) / gain[1], db = (abg[k + 2] - now[s + 2]) / gain[2], m = (dr + dg + db) / 3;
    if (burnt(k)) return false;
    if (dr - m > 0.12 * lightY && dg - m < -0.2 * (dr - m)) return true;
    const kind = marks && kindOf(marks, s / 3, dr - m, dg - m, db - m, m);
    return kind === 'premove' || kind === 'selected';
  }
  // Known looks, new camera placement: take the square colours from the picture in front of us
  function rebaseFromPicture(only) {
    tops(abg); patches(acc, 3, bg4, accP);
    const now = new Float32Array(6); shadeMedians(now);
    for (let c = 0; c < 3; c++) gain[c] = (now[c] + now[3 + c]) / (sb[c] + sb[3 + c] || 1);
    const lim = TINT * lightY;
    for (let i = 0; i < 64; i++) {
      const s = shade(i) * 3, k = i * 3;
      // only: the squares known to carry a highlight. Without it every square with a colour shift counts, glare spots too.
      const odd = only ? only.includes(i) || isRed(i, now) : !burnt(k) && shift(abg[k] / gain[0], abg[k + 1] / gain[1], abg[k + 2] / gain[2], now[s] / gain[0], now[s + 1] / gain[1], now[s + 2] / gain[2]) > lim;
      for (let c = 0; c < 3; c++) {
        const off = odd ? now[s + c] - abg[k + c] : 0;
        abase[k + c] = (abg[k + c] + off) / gain[c]; base[k + c] = (bg4[k + c] + off) / gain[c];
        for (let q = 0; q < 4; q++) baseP[i * 12 + q * 3 + c] = (accP[i * 12 + q * 3 + c] + off) / gain[c];
      }
    }
    calibrated = true;
  }

  // ---------- reading the picture ----------

  // Per channel exposure against the learned squares. A second pass ignores squares that changed.
  function exposure(b, base) {
    let r = 0, g = 0, u = 0, r0 = 0, g0 = 0, u0 = 0;
    for (let k = 0; k < 192; k += 3) { r += b[k]; g += b[k + 1]; u += b[k + 2]; r0 += base[k]; g0 += base[k + 1]; u0 += base[k + 2]; }
    let gr = r / r0, gg = g / g0, gb = u / u0;
    r = g = u = r0 = g0 = u0 = 0;
    const lim = lightY * 0.12 * gg;
    for (let k = 0; k < 192; k += 3) {
      if (Math.abs(b[k] - base[k] * gr) + Math.abs(b[k + 2] - base[k + 2] * gb) > lim) continue;
      r += b[k]; g += b[k + 1]; u += b[k + 2]; r0 += base[k]; g0 += base[k + 1]; u0 += base[k + 2];
    }
    if (g0 > 0) { gr = r / r0; gg = g / g0; gb = u / u0; }
    gain[0] = gr; gain[1] = gg; gain[2] = gb;
  }

  // Which squares carry the highlight, which changed in another way (cN). Works on the current frame.
  // A square is highlighted when at least two of its four corner patches show the colour shift, because the
  // piece that just arrived may cover the other two.
  function flags() {
    exposure(bg, base);
    const lim = TINT * lightY, big = 0.2 * lightY, g0 = 1 / gain[0], g1 = 1 / gain[1], g2 = 1 / gain[2];
    tN = cN = rN = 0; tA = tB = -1; tintChanged = false; let lastRed = -1;
    // the red of a premove (or of a square marked by hand) is not the highlight of a played move
    const redLim = 0.12 * lightY, tintIsRed = (tvKnown[0] && tv[0] > 0 && tv[1] < -0.2 * tv[0]) || (tvKnown[1] && tv[3] > 0 && tv[4] < -0.2 * tv[3]);
    for (let i = 0, k = 0; i < 64; i++, k += 3) {
      const s = shade(i), was = tint[i], v = s * 3, known = tvKnown[s];
      const v0 = tv[v], v1 = tv[v + 1], v2 = tv[v + 2], vv = v0 * v0 + v1 * v1 + v2 * v2 || 1, va = Math.abs(v0) + Math.abs(v1) + Math.abs(v2);
      const need = known ? (was ? 0.35 : 0.6) : (was ? 0.8 : 1) * lim;
      let hits = 0, reds = 0, pre = 0, sel = 0;
      for (let q = 0, j = i * 12; q < 4; q++, j += 3) {
        const dr = bgP[j] * g0 - baseP[j], dg = bgP[j + 1] * g1 - baseP[j + 1], db = bgP[j + 2] * g2 - baseP[j + 2];
        const m = (dr + dg + db) / 3, cr = dr - m, cg = dg - m, cb = db - m;
        if (cr > redLim && cg < -0.2 * cr && !tintIsRed) { reds++; continue; }
        if (marks) {
          const kind = kindOf(marks, s, cr, cg, cb, m);
          if (kind === 'premove') { pre++; continue; }
          if (kind === 'selected') { sel++; continue; }
          if (seeded[s]) { if (kind === 'last') hits++; continue; }       // never seen yet: anything close to what is expected counts
        }
        if (known) {
          const p = (cr * v0 + cg * v1 + cb * v2) / vv;
          if (p > need && Math.abs(cr - p * v0) + Math.abs(cg - p * v1) + Math.abs(cb - p * v2) < 0.6 * va * (p > 1 ? p : 1)) hits++;
        } else if (Math.abs(cr) + Math.abs(cg) + Math.abs(cb) > need) hits++;
      }
      const on = hits >= 2;
      if (reds >= 2 || pre >= 2 || (pre && sel && pre >= sel)) { if (was < 2) tintChanged = true; tint[i] = 2; if (reds >= 2) lastRed = i; rN++; continue; }
      if (sel >= 2 || (pre && sel)) { if (was < 2) tintChanged = true; tint[i] = 3; continue; }
      if (on !== (was === 1)) tintChanged = true;
      if (on) { tint[i] = 1; tN++; if (tA < 0) tA = i; else tB = i; }
      else {
        tint[i] = 0;
        const dr = bg[k] * g0 - base[k], dg = bg[k + 1] * g1 - base[k + 1], db = bg[k + 2] * g2 - base[k + 2], m = (dr + dg + db) / 3;
        if (Math.abs(dr - m) + Math.abs(dg - m) + Math.abs(db - m) > 1.5 * lim || Math.abs(m) > big) cN++;
      }
    }
    // a premove is two squares. One red square with a king on it is a king in check.
    if (rN === 1 && lastRed >= 0 && tint[lastRed] === 2 && (pos[lastRed] === 6 || pos[lastRed] === 12)) { tint[lastRed] = 3; rN = 0; }
    if (rN) for (let i = 0; i < 64; i++) if (tint[i] === 2) redT[i] = lastT;
  }

  // How much of the highlight colour square i still shows in this frame, 0 to about 1. flags() asks for a clear yes or no
  // per corner, this is the plain average, so a washed-out highlight still counts for something.
  function tintLeft(i) {
    const s = shade(i), v = s * 3, v0 = tv[v], v1 = tv[v + 1], v2 = tv[v + 2], vv = v0 * v0 + v1 * v1 + v2 * v2;
    let sum = 0;
    for (let q = 0, j = i * 12; q < 4; q++, j += 3) {
      const dr = bgP[j] / gain[0] - baseP[j], dg = bgP[j + 1] / gain[1] - baseP[j + 1], db = bgP[j + 2] / gain[2] - baseP[j + 2], m = (dr + dg + db) / 3;
      const p = tvKnown[s] && vv > 0 ? ((dr - m) * v0 + (dg - m) * v1 + (db - m) * v2) / vv : chroma1(dr, dg, db) / (2 * TINT * lightY);
      sum += p < 0 ? 0 : p > 1 ? 1 : p;
    }
    return sum / 4;
  }

  // How far the averaged picture of square i is from showing the given piece (0 for empty). Cached per verify.
  function D(i, code) {
    const ci = i * 13 + code;
    let v = Dc[ci];
    if (v >= 0) return v;
    const s = shade(i), j = code ? src[code * 2 + s] : -1, k = i * 3;
    if (code && j < 0) return (Dc[ci] = 80);
    const m = Math.max(1, S >> 4), w = S - 2 * m, SS = S * S;
    const l = lg[i], g0 = gain[0] * l, g1 = gain[1] * l, g2 = gain[2] * l;
    const b0 = abg[k], b1 = abg[k + 1], b2 = abg[k + 2];
    const o0 = abase[k] - sb[s * 3], o1 = abase[k + 1] - sb[s * 3 + 1], o2 = abase[k + 2] - sb[s * 3 + 2];
    const eo = s * SS * 3, po = j * SS * 3, mo = j * SS, x0 = (i & 7) * S + m, y0 = (i >> 3) * S + m;
    v = 0;
    for (let y = 0; y < w; y++) {
      let a = ((y0 + y) * N + x0) * 3, t = (y + m) * S + m;
      for (let x = 0; x < w; x++, a += 3, t++) {
        const t3 = t * 3;
        let e0 = b0 + Eoff[eo + t3] * g0, e1 = b1 + Eoff[eo + t3 + 1] * g1, e2 = b2 + Eoff[eo + t3 + 2] * g2;
        if (code) {
          const al = tplA[mo + t];
          if (al) { const u = 1 - al; e0 = (tplP[po + t3] + al * o0) * g0 + u * e0; e1 = (tplP[po + t3 + 1] + al * o1) * g1 + u * e1; e2 = (tplP[po + t3 + 2] + al * o2) * g2 + u * e2; }
        }
        if (e0 > 255) e0 = 255; if (e1 > 255) e1 = 255; if (e2 > 255) e2 = 255;
        const x0_ = acc[a] - e0, x1_ = acc[a + 1] - e1, x2_ = acc[a + 2] - e2;
        v += (x0_ < 0 ? -x0_ : x0_) + (x1_ < 0 ? -x1_ : x1_) + (x2_ < 0 ? -x2_ : x2_);
      }
    }
    return (Dc[ci] = v / (w * w * 3));
  }
  function classify(i) {
    if (bestC[i] >= 0) return;
    let b = 0, bv = Infinity;
    for (let c = 0; c < 13; c++) { const v = D(i, c); if (v < bv) { bv = v; b = c; } }
    bestC[i] = b; bestD[i] = bv;
  }
  // Does square i show the given content well enough
  function okSq(i, code) {
    if (tint[i] > 1) return true;
    const d = D(i, code);
    if (d <= T1 || blind[i]) return true;
    classify(i);
    return bestC[i] === code || d <= bestD[i] * 1.2 + 0.5;
  }

  // Prepare the slow path for the averaged picture: backgrounds, exposure, local brightness, cache
  function look() {
    tops(abg); exposure(abg, abase);
    Dc.fill(-1); bestC.fill(-1);
    const row = new Float32Array(8), rn = new Float32Array(8);
    for (let i = 0, k = 0; i < 64; i++, k += 3) {
      const e = abase[k] * gain[0] + abase[k + 1] * gain[1] + abase[k + 2] * gain[2], n = abg[k] + abg[k + 1] + abg[k + 2];
      blind[i] = Math.min(abg[k], abg[k + 1], abg[k + 2]) > 242 ? 1 : 0;
      if (!tint[i] && Math.abs(n / e - 1) < 0.2) { lg[i] = n / e; row[i >> 3] += n / e; rn[i >> 3]++; } else lg[i] = 0;
    }
    for (let i = 0; i < 64; i++) if (!lg[i]) lg[i] = rn[i >> 3] ? row[i >> 3] / rn[i >> 3] : 1;
  }
  function measure() {
    look();
    for (let i = 0; i < 64; i++) dcur[i] = D(i, pos[i]);
    T1 = 1.8 * median(dcur) + 0.012 * lightY * gain[1];
    let bad = 0;
    for (let i = 0; i < 64; i++) { mm[i] = okSq(i, pos[i]) ? 0 : 1; bad += mm[i]; }
    return bad;
  }

  // follow slow glare and white balance drift on quiet squares
  function adapt() {
    patches(acc, 3, bg4, accP);
    for (let i = 0; i < 64; i++) if (!tint[i]) for (let k = i * 3, c = 0; c < 3; c++) {
      abase[k + c] += 0.05 * (abg[k + c] / gain[c] - abase[k + c]); base[k + c] += 0.2 * (bg4[k + c] / gain[c] - base[k + c]);
      for (let q = 0, j = i * 12 + c; q < 4; q++, j += 3) baseP[j] += 0.2 * (accP[j] / gain[c] - baseP[j]);
    }
  }
  // remember what the highlight does to a light and to a dark square
  function learnTint() {
    for (const i of [lastA, lastB]) {
      if (i < 0 || tint[i] !== 1) continue;
      const k = i * 3, s = shade(i), v = s * 3;
      const dr = abg[k] / gain[0] - abase[k], dg = abg[k + 1] / gain[1] - abase[k + 1], db = abg[k + 2] / gain[2] - abase[k + 2], m = (dr + dg + db) / 3;
      if (chroma1(dr, dg, db) < TINT * lightY) continue;
      const a = tvKnown[s] && !seeded[s] ? 0.3 : 1;
      seeded[s] = false;
      tv[v] += a * (dr - m - tv[v]); tv[v + 1] += a * (dg - m - tv[v + 1]); tv[v + 2] += a * (db - m - tv[v + 2]); tvKnown[s] = true;
    }
  }

  function put(p, m) { const s = m.set; for (let j = 0; j < s.length; j += 2) p[s[j]] = s[j + 1]; }

  // Score every move against the picture. Returns the best move when it explains all squares.
  function bestOf(list, from) {
    let best = null, bs = Infinity, second = Infinity;
    for (const m of list) {
      let v = 0;
      for (let j = 0; j < m.set.length; j += 2) { const s = m.set[j]; if (tint[s] < 2) v += D(s, m.set[j + 1]) - D(s, from[s]); }
      if (v < bs) { second = bs; bs = v; best = m; } else if (v < second) second = v;
    }
    if (!best || bs >= 0) return null;
    tmp.set(from); put(tmp, best);
    for (let i = 0; i < 64; i++) if (!okSq(i, tmp[i])) return null;
    best.margin = second - bs;
    return best;
  }
  // The same pawn move with the promotion piece that fits the picture. A queen is the rule, another piece
  // must fit far better, because a new queen is often only known from the other square shade.
  function namePromo(list, m) {
    if (!m || !m.promotion) return m;
    let queen = m, best = null, bv = Infinity;
    for (const x of list) if (x.promotion && x.from === m.from && x.to === m.to) {
      if (x.promotion === 'q') { queen = x; continue; }
      const v = D(x.to, x.set[3]); if (v < bv) { bv = v; best = x; }
    }
    const out = best && queen.promotion === 'q' && bv < 0.6 * D(queen.to, queen.set[3]) ? best : queen.promotion === 'q' ? queen : best ?? m;
    out.margin = m.margin; return out;
  }

  function apply(m, t, early, conf) {
    prevPos.set(pos); put(pos, m); prevMoves = moves;
    lastA = m.from; lastB = m.to; lastMove = m.uci; fen = m.after; pending = m.san; dirty = true;
    confirmed = !early; confidence = conf; badFrames = 0; unsureSent = false; badSince = -1; phase = 'tracking'; pairFrames = 0; pairKey = -1; searchedKey = '';
    reason = null; badList = []; verifiedAt = -1; calm = false; orphanT.fill(-1e9);
    return { type: 'move', uci: m.uci, san: m.san, fen, t, early, confidence: conf };
  }
  function flush() { if (pending) { chess.move(pending); pending = null; } }
  function resync() {        // rebuild from chess.js after an undo
    fen = chess.fen(); loadPos(chess, pos); const h = chess.history({ verbose: true }), l = h[h.length - 1];
    lastMove = l ? l.from + l.to + (l.promotion || '') : null; lastA = l ? sqIdx(l.from) : -1; lastB = l ? sqIdx(l.to) : -1;
    if (l) { const c = new Chess(l.before); prevMoves = cook(c); loadPos(c, prevPos); } else prevMoves = null;
    confirmed = true; dirty = true; badFrames = 0; searchedKey = ''; unsureSent = false; badSince = -1; phase = 'tracking'; reason = null; badList = [];
  }
  function correct(m, t) {
    flush(); chess.undo(); pos.set(prevPos); moves = prevMoves;
    apply(m, t, false, 0.95);
    return { type: 'correction', fen, uci: m.uci, t };
  }

  // The start position: two busy rows, four empty rows, two busy rows, and no highlighted square
  function tryStart(t) {
    tops(abg);
    const now = new Float32Array(6); shadeMedians(now);
    if (now[0] + now[1] + now[2] < (now[3] + now[4] + now[5]) * 1.06) { dbg = 'start: top left not light'; return null; }         // the top left square is light
    const m = Math.max(1, S >> 4), w = S - 2 * m, busy = new Float32Array(64);
    let top = 0, bot = 0;
    const ly = Math.max(20, (now[0] + now[1] + now[2]) / 3);
    for (let i = 0; i < 64; i++) {
      const k = i * 3, s = shade(i) * 3, x0 = (i & 7) * S + m, y0 = (i >> 3) * S + m;
      if (!burnt(k) && shift(abg[k], abg[k + 1], abg[k + 2], now[s], now[s + 1], now[s + 2]) > TINT * ly) { dbg = 'start: highlight on ' + i; return null; }   // a highlight means a move was made
      // busy means edges inside the square. A smooth glare slope has none, a piece has many.
      let v = 0, l = 0;
      for (let y = 1; y < w; y++) for (let x = 1, a = ((y0 + y) * N + x0 + 1) * 3 + 1; x < w; x++, a += 3) {
        const g = acc[a]; v += Math.abs(g - acc[a - 3]) + Math.abs(g - acc[a - N * 3]); l += g;
      }
      busy[i] = v / ((w - 1) * (w - 1) * 2);
      if (i < 16) top += l; else if (i >= 48) bot += l;
    }
    const e = Float32Array.from(busy.subarray(16, 48)).sort(), b = new Float32Array(32);
    b.set(busy.subarray(0, 16)); b.set(busy.subarray(48), 16); b.sort();
    // two squares on each side may be washed out by glare
    if (b[2] < e[29] * 1.3 + 0.004 * ly || Math.abs(top - bot) < 0.02 * ly * 16 * (w - 1) * (w - 1)) { dbg = `start: rows busy ${b[2].toFixed(1)} empty ${e[29].toFixed(1)} sides ${((top - bot) / (16 * (w - 1) * (w - 1))).toFixed(1)}`; return null; }
    // learn the looks on trial, and take them back when the picture is not the start position after all
    const keep = haveLooks ? snapshot() : null, keepActive = active, keepO = orientation, keepPos = pos.slice(), keepBase = base.slice(), keepA = abase.slice(), keepP = baseP.slice(), keepGain = gain.slice(), keepCal = calibrated;
    orientation = bot > top ? 'white' : 'black';
    loadPos(new Chess(START), pos); calibrate();
    // every square must look more like its own content than like anything else
    look(); T1 = 0;
    let off = 0;
    for (let i = 0; i < 64 && off < 2; i++) { classify(i); if (bestC[i] !== pos[i] && bestD[i] < 0.7 * D(i, pos[i]) - 0.5 && !blind[i]) off++; }
    if (off >= 2 || (off && !blindCount())) {
      if (keep) { restoreLook(keep); active = keepActive; } else { haveLooks = false; has.fill(0); }
      dbg = 'start: squares do not fit'; orientation = keepO; pos.set(keepPos); base.set(keepBase); abase.set(keepA); baseP.set(keepP); gain.set(keepGain); calibrated = keepCal; Dc.fill(-1); bestC.fill(-1);
      return null;
    }
    const o = orientation;
    clearRun(); orientation = o; chess = new Chess(START); fen = START; loadPos(chess, pos);
    refresh(); phase = 'tracking'; confidence = 1; tvKnown[0] = tvKnown[1] = false; seedMarks(); prior = null;
    stash(true);
    return [{ type: 'start', fen, orientation, t }, { type: 'read', fen, orientation, turn: 'w', turnKnown: true, confidence: 1, unsureSquares: [], source: 'start', look: library[active].name, t }];
  }
  const blindCount = () => { let n = 0; for (let i = 0; i < 64; i++) n += blind[i]; return n; };

  // Two moves between two looks (a premove, or a covered camera)
  function twoPly() {
    for (const a of moves) {
      let ok = true;
      for (let j = 0; j < a.set.length; j += 2) { const s = a.set[j]; if (s !== tA && s !== tB && !okSq(s, a.set[j + 1])) { ok = false; break; } }
      if (!ok) continue;
      const mid = pos.slice(); put(mid, a);
      const m = bestOf(cook(new Chess(a.after)).filter((x) => !tintSeen || tN !== 2 || ((x.from === tA || x.to === tA || x.alt === tA) && (x.from === tB || x.to === tB || x.alt === tB))), mid);
      if (m) return [a, m];
    }
    return null;
  }

  // ---------- library of looks ----------
  // A look is what one board theme with one piece set looks like. 'learned' looks come from a start position this
  // camera has seen (exact, per square shade). 'built-in' looks ship with the app: one small picture per piece with
  // the square colour taken out (colour times cover, plus cover), so they can be laid over any plain square colour.
  const library = [];
  let active = -1, uses = 0, prior = null, pendingFen = null;
  const lum3 = (a, o = 0) => (a[o] + a[o + 1] + a[o + 2]) / 3;
  const snapshot = () => ({ S, lightY, sb: sb.slice(), tv: tv.slice(), tvKnown: [...tvKnown], has: has.slice(), P: tplP.slice(), A: tplA.slice(), E: Eoff.slice() });
  function restoreLook(e) {
    lightY = e.lightY; sb.set(e.sb); tv.set(e.tv); tvKnown[0] = e.tvKnown[0]; tvKnown[1] = e.tvKnown[1];
    has.set(e.has); tplP.set(e.P); tplA.set(e.A); Eoff.set(e.E); buildSrc(); seeded[0] = seeded[1] = false; seedMarks(); haveLooks = true;
  }
  // how different two boards are: dark square over light square per colour channel, which no exposure changes
  const sigDist = (a, b) => Math.abs(a[3] / a[0] - b[3] / b[0]) + Math.abs(a[4] / a[1] - b[4] / b[1]) + Math.abs(a[5] / a[2] - b[5] / b[2]);
  // keep the looks just learned from a start position, in place of an older entry for the same board
  // start: they were learned from a start position the tracker saw by itself, so it is certain which piece is which
  function stash(start = false) {
    const e = { kind: 'learned', start, ...snapshot(), used: ++uses };
    let k = library.findIndex((x) => x.kind === 'learned' && x.S === S && sigDist(x.sb, e.sb) < 0.06);
    if (k < 0) {
      const mine = library.filter((x) => x.kind === 'learned');
      if (mine.length >= 4) library.splice(library.indexOf(mine.reduce((m, x) => (x.used < m.used ? x : m))), 1);
      k = library.push(e) - 1;
    } else library[k] = e;
    e.name = `learned ${sb.slice(0, 3).map((v) => Math.round(v)).join('-')}`;
    active = k;
  }
  function syncActive() { const e = library[active]; if (e && e.kind === 'learned') { e.tv = tv.slice(); e.tvKnown = [...tvKnown]; } }
  // make a look the working one. now: the light and dark square colour of the picture in front of us
  function loadLook(k, now) {
    const e = library[k];
    if (e.kind === 'learned') restoreLook(e);
    else {
      const SS = S * S, g = lum3(now) / e.lightY || 1;
      for (let c = 0; c < 6; c++) sb[c] = now[c] / g;
      lightY = Math.max(20, lum3(sb)); tv.fill(0); tvKnown[0] = tvKnown[1] = false; Eoff.fill(0); has.fill(0);
      for (let code = 1; code < 13; code++) if (e.has[code]) for (let sh = 0; sh < 2; sh++) {
        const j = code * 2 + sh; has[j] = 1;
        tplP.set(e.P.subarray(code * SS * 3, (code + 1) * SS * 3), j * SS * 3); tplA.set(e.A.subarray(code * SS, (code + 1) * SS), j * SS);
      }
      buildSrc(); seedMarks(); haveLooks = true;
    }
    e.used = ++uses; active = k;
  }
  const hex = (a, scale) => Array.from(a, (v) => Math.max(0, Math.min(255, Math.round(v * scale))).toString(16).padStart(2, '0')).join('');
  const unhex = (str, scale) => { const out = new Float32Array(str.length >> 1); for (let i = 0; i < out.length; i++) out[i] = parseInt(str.substr(i * 2, 2), 16) / scale; return out; };
  /** The working look as a built-in entry (numbers only): for every piece its cover and its colour times cover. */
  function exportLook(name = 'look') {
    if (!haveLooks) return null;
    const SS = S * S, P = new Float32Array(13 * SS * 3), A = new Float32Array(13 * SS), ok = new Array(13).fill(0);
    for (let code = 1; code < 13; code++) {
      const js = [code * 2, code * 2 + 1].filter((j) => has[j]);
      if (!js.length) continue;
      ok[code] = 1;
      for (const j of js) {
        for (let t = 0; t < SS * 3; t++) P[code * SS * 3 + t] += tplP[j * SS * 3 + t] / js.length;
        for (let t = 0; t < SS; t++) A[code * SS + t] += tplA[j * SS + t] / js.length;
      }
    }
    return { v: 1, kind: 'built-in', name, S, lightY: Math.round(lum3(sb) * 10) / 10, has: ok.join(''), A: hex(A, 255), P: hex(P, 1) };
  }
  function addLook(o) {
    if (!o || o.kind !== 'built-in' || !(o.S > 0) || typeof o.A !== 'string' || o.A.length !== 13 * o.S * o.S * 2 || o.P?.length !== 13 * o.S * o.S * 6) return false;
    if (N && S !== o.S) return false;
    if (!N) resize(o.S * 8);
    const at = library.findIndex((x) => x.kind === 'built-in' && x.name === o.name);
    const e = { kind: 'built-in', name: o.name, S: o.S, lightY: o.lightY, has: Array.from(o.has, Number), A: unhex(o.A, 255), P: unhex(o.P, 1), used: 0 };
    if (at >= 0) library[at] = e; else library.push(e);
    return true;
  }

  // ---------- reading a whole board at one look ----------
  const sqName = (i, o) => { const x = i & 7, y = i >> 3; return o === 'white' ? 'abcdefgh'[x] + (8 - y) : 'abcdefgh'[7 - x] + (y + 1); };
  const pieceName = (c) => (c ? (c > 6 ? 'b' : 'w') + 'PNBRQK'[(c - 1) % 6] : null);
  // One reading with the working look. Returns { ok, ... } with `fit`, how well the look explains the picture.
  function readWith() {
    rebaseFromPicture();
    const now = new Float32Array(6); shadeMedians(now);
    const hot = [], hotV = new Float32Array(64);
    for (let i = 0, k = 0; i < 64; i++, k += 3) {
      const s = shade(i) * 3;
      hotV[i] = burnt(k) ? 0 : shift(abg[k] / gain[0], abg[k + 1] / gain[1], abg[k + 2] / gain[2], now[s] / gain[0], now[s + 1] / gain[1], now[s + 2] / gain[2]);
      tint[i] = hotV[i] > TINT * lightY ? 1 : 0;
      if (tint[i] && !isRed(i, now)) hot.push(i);          // a premove says nothing about the last move
    }
    lg.fill(1);
    for (let i = 0; i < 64; i++) blind[i] = Math.min(abg[i * 3], abg[i * 3 + 1], abg[i * 3 + 2]) > 242 ? 1 : 0;
    // how much the light changes across each square (a glare slope), from the backgrounds of the squares around it
    for (let i = 0; i < 64; i++) {
      const e = (j) => (tint[j] ? NaN : abg[j * 3] + abg[j * 3 + 1] + abg[j * 3 + 2] - now[shade(j) * 3] - now[shade(j) * 3 + 1] - now[shade(j) * 3 + 2]) / 3;
      const x = i & 7, y = i >> 3, here = e(i);
      const d = (a, c) => { const u = a >= 0 ? e(a) : NaN, v = c >= 0 ? e(c) : NaN; return !isNaN(u) && !isNaN(v) ? Math.abs(u - v) / 2 : !isNaN(u) && !isNaN(here) ? Math.abs(u - here) : !isNaN(v) && !isNaN(here) ? Math.abs(v - here) : 0; };
      slope[i] = Math.max(d(x > 0 ? i - 1 : -1, x < 7 ? i + 1 : -1), d(y > 0 ? i - 8 : -1, y < 7 ? i + 8 : -1));
    }
    const got = new Int8Array(64), conf = new Float32Array(64), raw = new Float32Array(64), unit = lightY * gain[1];
    let fit = 0, nfit = 0;
    const scan = () => {
      Dc.fill(-1); bestC.fill(-1); fit = nfit = 0;
      for (let i = 0; i < 64; i++) {
        classify(i); got[i] = bestC[i];
        let second = Infinity;
        for (let c = 0; c < 13; c++) if (c !== bestC[i] && D(i, c) < second) second = D(i, c);
        conf[i] = blind[i] ? 0 : Math.min(1, Math.max(0, ((second + 0.01 * unit) / (bestD[i] + 0.01 * unit) - 1) / 0.4));
        // under a glare slope a pale piece on a pale square can vanish, so such a square is never called sure
        raw[i] = conf[i];
        if (slope[i] > 0.07 * unit) conf[i] = Math.min(conf[i], 0.3);
        if (!blind[i]) { fit += bestD[i]; nfit++; }
      }
      fit = nfit ? fit / nfit / unit : 1;
    };
    scan();
    if (library[active].kind === 'built-in') {
      // a built-in look does not know this camera's exposure: match the brightness of the solid piece pixels and read again
      let obs = 0, exp = 0;
      for (let i = 0; i < 64; i++) {
        if (!got[i] || conf[i] < 0.3) continue;
        const j = src[got[i] * 2 + shade(i)], SS = S * S, x0 = (i & 7) * S, y0 = (i >> 3) * S;
        for (let t = 0; t < SS; t++) if (tplA[j * SS + t] > 0.95) { const a = ((y0 + ((t / S) | 0)) * N + x0 + (t % S)) * 3; obs += acc[a] + acc[a + 1] + acc[a + 2]; exp += tplP[j * SS * 3 + t * 3] + tplP[j * SS * 3 + t * 3 + 1] + tplP[j * SS * 3 + t * 3 + 2]; }
      }
      const k = exp > 0 ? obs / exp / gain[1] : 1;
      if (k > 0.5 && k < 2 && Math.abs(k - 1) > 0.04) { for (let c = 0; c < 6; c++) sb[c] /= k; rebaseFromPicture(); lg.fill(1); scan(); }
    }
    const white = (i) => got[i] > 0 && got[i] < 7;
    // which colour sits at the bottom: the side whose pieces are lower in the picture
    const bottom = () => {
      let wy = 0, wn = 0, by = 0, bn = 0;
      for (let i = 0; i < 64; i++) { if (got[i] > 6) { by += i >> 3; bn++; } else if (got[i]) { wy += i >> 3; wn++; } }
      return wn && bn && Math.abs(wy / wn - by / bn) > 0.4 ? (wy / wn > by / bn ? 'white' : 'black') : orientation;
    };
    // The highlighted last move: one square empty, the other holds a piece that can have come from there in one
    // move (castling and promotion included). Glare can make more squares look highlighted, so every pair of
    // candidates is tried and the strongest that fits wins. Returns [from, to] or [from, to, clicked] or null.
    const lastPair = (o) => {
      const fr = (i) => { const x = i & 7, y = i >> 3; return o === 'white' ? [x, 7 - y] : [7 - x, y]; };       // file and rank, 0..7
      const canMove = (from, to) => {
        const [f0, r0] = fr(from), [f1, r1] = fr(to), dx = Math.abs(f1 - f0), dy = Math.abs(r1 - r0), code = got[to], kind = (code - 1) % 6, up = code < 7 ? 1 : -1;
        const clear = () => { const n = Math.max(dx, dy), sx = Math.sign((to & 7) - (from & 7)), sy = Math.sign((to >> 3) - (from >> 3)); for (let k = 1; k < n; k++) if (got[from + k * (sx + 8 * sy)]) return false; return true; };
        if (kind === 0) return (r1 - r0) * up === 1 ? dx <= 1 : dx === 0 && (r1 - r0) * up === 2 && r0 === (up > 0 ? 1 : 6) && clear();
        if (r1 === (up > 0 ? 7 : 0) && r0 === (up > 0 ? 6 : 1) && dx <= 1 && kind !== 5) return true;          // a pawn that promoted
        if (kind === 1) return dx * dy === 2;
        if (kind === 2) return dx === dy && clear();
        if (kind === 3) return (dx === 0 || dy === 0) && clear();
        if (kind === 4) return (dx === dy || dx === 0 || dy === 0) && clear();
        return Math.max(dx, dy) === 1 || (dy === 0 && dx === 2 && f0 === 4);
      };
      const cand = hot.slice().sort((x, y) => hotV[y] - hotV[x]).slice(0, 8);
      let best = null, bv = 0;
      for (let x = 0; x < cand.length; x++) for (let y = x + 1; y < cand.length; y++) {
        const a = cand[x], b = cand[y];
        if (!got[a] === !got[b]) continue;
        const to = got[a] ? a : b, from = got[a] ? b : a, v = Math.min(hotV[a], hotV[b]);
        if (v > bv && canMove(from, to)) { bv = v; best = [from, to]; }
      }
      if (!best) return null;
      // a third highlighted square with a piece of the side to move is a clicked piece
      for (const i of cand) if (i !== best[0] && i !== best[1] && got[i] && white(i) !== white(best[1]) && hotV[i] > 0.6 * bv) return [best[0], best[1], i];
      return best;
    };
    // squares that only look highlighted (glare) were read with the wrong square colour: read those again
    {
      const real = lastPair(bottom()) ?? (hot.length <= 3 ? hot : []);
      // (a lamp makes a square brighter. One in another colour that is darker is painted, a clicked piece on a Lichess board say)
      const sum3 = (v, k) => v[k] + v[k + 1] + v[k + 2], painted = hot.filter((i) => !real.includes(i) && sum3(abg, i * 3) < 0.88 * sum3(now, shade(i) * 3));
      if (hot.length > real.length + painted.length) { rebaseFromPicture(real.concat(painted)); lg.fill(1); scan(); }
    }
    // chess rules: one king each, no pawn on the first or last row, at most 8 pawns and 16 pieces a side.
    // Where the first reading breaks a rule, the square in question takes its next best reading.
    const fixed = new Set();
    const next = (i, allow) => { let b = got[i], bv = Infinity; for (let c = 0; c < 13; c++) if (c !== got[i] && allow(c) && D(i, c) < bv) { bv = D(i, c); b = c; } return b; };
    const change = (i, c) => { got[i] = c; fixed.add(i); };
    for (let round = 0; round < 6; round++) {
      const before = fixed.size;
      for (const k of [6, 12]) {
        const at = []; for (let i = 0; i < 64; i++) if (got[i] === k) at.push(i);
        if (at.length > 1) { at.sort((x, y) => D(x, k) - D(y, k)); for (const i of at.slice(1)) change(i, next(i, (c) => c !== k)); }
        else if (!at.length) { let b = -1, bv = Infinity; for (let i = 0; i < 64; i++) { const v = D(i, k) - bestD[i]; if (!fixed.has(i) && v < bv) { bv = v; b = i; } } if (b >= 0) change(b, k); }
      }
      for (let i = 0; i < 64; i++) if ((i < 8 || i >= 56) && (got[i] === 1 || got[i] === 7)) change(i, next(i, (c) => c !== 1 && c !== 7));
      for (const [pawn, lo, hi] of [[1, 1, 6], [7, 7, 12]]) {
        const pawns = [], all = [];
        for (let i = 0; i < 64; i++) { if (got[i] === pawn) pawns.push(i); if (got[i] >= lo && got[i] <= hi) all.push(i); }
        pawns.sort((x, y) => conf[x] - conf[y]); all.sort((x, y) => conf[x] - conf[y]);
        for (const i of pawns.slice(0, Math.max(0, pawns.length - 8))) change(i, next(i, (c) => c !== pawn));
        for (const i of all.slice(0, Math.max(0, all.length - 16))) if (got[i] !== lo + 5) change(i, next(i, (c) => c < lo || c > hi));
      }
      if (fixed.size === before) break;
    }
    for (const i of fixed) conf[i] = Math.min(conf[i], 0.15);
    const count = new Int8Array(13);
    for (let i = 0; i < 64; i++) count[got[i]]++;
    const low = Array.from(conf).sort((x, y) => x - y), weak = low.filter((v) => v < 0.15).length;
    const overall = (low[0] + low[1] + low[2] + low[3]) / 4;
    // how sure the reading is about the pieces as a group. A look that does not belong to this piece set gives
    // weak answers on most pieces, the right look gives strong answers on nearly all of them.
    const pc = []; for (let i = 0; i < 64; i++) if (got[i]) pc.push(raw[i]);
    pc.sort((x, y) => x - y);
    const quality = pc.length ? pc[(pc.length * 0.3) | 0] : 0;
    const part = { fit, quality, look: library[active].name, theme: active, source: library[active].kind === 'learned' ? 'saved-look' : 'built-in' };
    if (count[6] !== 1 || count[12] !== 1) return { ok: false, reason: 'not-a-position', ...part };
    const o = bottom();
    const doubtful = [], squares = {};
    for (let i = 0; i < 64; i++) { const n = sqName(i, o); squares[n] = { piece: pieceName(got[i]), confidence: Math.round(conf[i] * 100) / 100 }; if (conf[i] < 0.35) doubtful.push(n); }
    if (weak > 4) return { ok: false, reason: 'unclear', doubtful, ...part };
    const at = (file, rank) => got[o === 'white' ? (7 - rank) * 8 + file : rank * 8 + 7 - file];   // rank 0..7
    let rows = '';
    for (let r = 7; r >= 0; r--) {
      let gap = 0;
      for (let f = 0; f < 8; f++) { const c = at(f, r); if (!c) gap++; else { rows += (gap || '') + LETTERS[c]; gap = 0; } }
      rows += (gap || '') + (r ? '/' : '');
    }
    // castling is taken as still allowed when king and rook stand on their home squares
    let castle = '';
    if (at(4, 0) === 6) { if (at(7, 0) === 4) castle += 'K'; if (at(0, 0) === 4) castle += 'Q'; }
    if (at(4, 7) === 12) { if (at(7, 7) === 10) castle += 'k'; if (at(0, 7) === 10) castle += 'q'; }
    // whose turn: the side that did not make the highlighted move. En passant only after a highlighted double pawn step.
    let turn = null, last = null, ep = '-', guessed = false;
    const pair = lastPair(o) ?? [];
    if (pair.length) {
      const [from, to] = pair;
      turn = white(to) ? 'b' : 'w'; last = sqName(from, o) + sqName(to, o);
      if ((got[to] === 1 || got[to] === 7) && last[0] === last[2] && Math.abs(last[1] - last[3]) === 2) ep = last[0] + (+last[1] + +last[3]) / 2;
    } else if (hot.length === 2) return { ok: false, reason: 'moving', ...part };     // two highlighted squares and no move fits: a piece is still sliding
    else if (hot.length === 1 && got[hot[0]]) turn = white(hot[0]) ? 'w' : 'b';       // a clicked piece belongs to the side to move
    if (!turn) {
      if (rows === START.split(' ')[0]) turn = 'w';
      else { turn = o === 'white' ? 'w' : 'b'; guessed = true; }      // no highlight: guess that the user is to move, and say so
    }
    const build = (tn, e) => { try { return new Chess(`${rows} ${tn} ${castle || '-'} ${e} 0 1`); } catch { return null; } };
    // the side that just moved may not be in check
    const legal = (c) => { if (!c) return false; const f = c.fen().split(' '); f[1] = f[1] === 'w' ? 'b' : 'w'; f[3] = '-'; try { return !new Chess(f.join(' ')).isCheck(); } catch { return false; } };
    let c = build(turn, ep) ?? build(turn, '-');
    if (!legal(c) && guessed) { turn = turn === 'w' ? 'b' : 'w'; c = build(turn, '-'); if (legal(c)) guessed = false; }
    if (!legal(c)) return { ok: false, reason: 'not-a-position', doubtful, ...part };
    return {
      ok: true, fen: c.fen(), orientation: o, turn, turnKnown: !guessed, turnGuessed: guessed, confidence: Math.round(Math.max(0.05, overall * (fixed.size ? 0.8 : 1)) * 100) / 100,
      squares, doubtful, unsureSquares: doubtful, lastMove: last, hot: pair, repaired: fixed.size, ...part,
      highlights: hot.map((i) => sqName(i, o) + ':' + Math.round(100 * hotV[i] / (TINT * lightY)) / 100),
    };
  }

  /**
   * Reads the whole board from the averaged picture (or the picture just given to readNow). Tries the saved looks whose
   * square colours fit and then the built-in looks, and returns the reading that explains the picture best:
   * { ok: true, fen, orientation, turn, turnKnown, confidence, squares: { e4: { piece: 'wP' | null, confidence } }, doubtful: [squares],
   *   lastMove, source: 'saved-look' | 'built-in', look, fit } or { ok: false, reason, doubtful? }.
   * reason: 'need-start' (no look at all), 'unknown-look' (no look fits this board), 'moving', 'unclear', 'not-a-position'.
   * Slow path (a few ms). Does not change what the tracker follows.
   */
  function readBoard(force) {
    if (!library.length) return { ok: false, reason: 'need-start' };
    if (!acc || (!force && stable < 2)) return { ok: false, reason: 'moving' };
    syncActive();
    const keep = haveLooks ? snapshot() : null, keepActive = active, keepBase = base.slice(), keepA = abase.slice(), keepP = baseP.slice(), keepGain = gain.slice(), keepLg = lg.slice(), keepCal = calibrated, keepT = tint.slice();
    tops(abg);
    const now = new Float32Array(6); shadeMedians(now);
    const order = library.map((e, k) => ({ k, d: e.kind === 'learned' ? (e.S === S ? sigDist(e.sb, now) : 9) : 1 })).filter((x) => x.d < (library[x.k].kind === 'learned' ? 0.3 : 2)).sort((x, y) => x.d - y.d);
    let best = null;
    for (const { k } of order) {
      if (library[k].S !== S) continue;
      loadLook(k, now);
      const r = readWith(); r.now = now;
      if (!best || (r.ok && !best.ok) || (r.ok === best.ok && r.fit < best.fit)) best = r;
      if (r.ok && r.quality >= 0.8 && library[k].kind === 'learned') break;      // this camera's own look, and it fits
    }
    if (keep) restoreLook(keep); else { haveLooks = false; has.fill(0); }
    active = keepActive; base.set(keepBase); abase.set(keepA); baseP.set(keepP); gain.set(keepGain); lg.set(keepLg); calibrated = keepCal; tint.set(keepT); Dc.fill(-1); bestC.fill(-1);
    // a look that does not fit explains the squares badly, whatever position comes out
    if (!best || best.quality < MIN_QUALITY || (best.ok && best.repaired && best.confidence < 0.2)) return { ok: false, reason: 'unknown-look', fit: best?.fit, quality: best?.quality, doubtful: best?.doubtful };
    return best;
  }
  /** One-look read of a board picture (or the average of several): see readBoard. Nothing in the tracker changes. */
  function readNow(boards) {
    const list = Array.isArray(boards) ? boards : boards ? [boards] : [];
    if (!list.length) return readBoard(true);
    const n = Math.sqrt(list[0].length >> 2) | 0;
    if (n !== N) { if (library.some((e) => e.S * 8 === n) || !library.length) resize(n); else return { ok: false, reason: 'looks-size-changed' }; }
    const keepAcc = acc.slice();
    acc.fill(0);
    for (const d of list) for (let p = 0, j = 0; j < acc.length; p += 4, j += 3) { acc[j] += d[p] / list.length; acc[j + 1] += d[p + 1] / list.length; acc[j + 2] += d[p + 2] / list.length; }
    const r = readBoard(true);
    acc.set(keepAcc);
    return r;
  }

  const readEvent = (r, t, extra) => ({ type: 'read', fen: r.fen, orientation: r.orientation, turn: r.turn, turnKnown: r.turnKnown, lastMove: r.lastMove ?? null, confidence: r.confidence, unsureSquares: r.doubtful, source: r.source, look: r.look, t, ...extra });
  // Take over a position that readBoard found
  function adopt(r, t) {
    clearRun(); orientation = r.orientation; chess = new Chess(r.fen); fen = chess.fen(); loadPos(chess, pos);
    loadLook(r.theme, r.now); rebaseFromPicture(r.hot); refresh();
    phase = 'tracking'; confidence = r.confidence; turnGuessed = r.turnGuessed; lastMove = r.lastMove; prior = null;
    if (r.hot.length >= 2) { lastA = r.hot[0]; lastB = r.hot[1]; tintSeen = true; for (const i of r.hot) tint[i] = 1; }
    if (turnGuessed) reason = 'turn-guessed';
    if (r.doubtful.length) badList = r.doubtful;
    return { type: 'start', fen, orientation, t, joined: true, turn: r.turn, turnKnown: r.turnKnown, turnGuessed, confidence };
  }
  // The moves (at most two) that lead from a game to the given piece placement, or null
  function pathTo(c, target) {
    const place = (f) => f.split(' ')[0];
    if (place(c.fen()) === target) return [];
    const first = c.moves({ verbose: true });
    for (const m of first) if (place(m.after) === target) return [m];
    for (const m of first) for (const n of new Chess(m.after).moves({ verbose: true })) if (place(n.after) === target) return [m, n];
    return null;
  }
  // A reading while searching. When the board was only out of view for a while and the reading is the position we
  // followed, or one or two legal moves on from it, the game goes on with its history. Otherwise it starts fresh here.
  function arrive(r, t) {
    const old = prior, path = old && old.orientation === r.orientation ? pathTo(old.chess, r.fen.split(' ')[0]) : null;
    if (!path) { const e = adopt(r, t); return [e, readEvent(r, t, { kept: false })]; }
    clearRun(); orientation = r.orientation; chess = old.chess;
    const out = [];
    for (const m of path) { chess.move(m.san); out.push({ type: 'move', uci: m.from + m.to + (m.promotion || ''), san: m.san, fen: chess.fen(), t, early: false, confidence: r.confidence }); }
    fen = chess.fen(); loadPos(chess, pos); loadLook(r.theme, r.now); rebaseFromPicture(r.hot); refresh();
    phase = 'tracking'; confidence = r.confidence; prior = null;
    const l = chess.history({ verbose: true }).at(-1);
    lastMove = l ? l.from + l.to + (l.promotion || '') : null;
    if (r.hot.length >= 2) { lastA = r.hot[0]; lastB = r.hot[1]; tintSeen = true; for (const i of r.hot) tint[i] = 1; }
    out.push(readEvent({ ...r, fen, turn: fen.split(' ')[1], turnKnown: true }, t, { kept: true }));
    return out;
  }
  /**
   * Go on from a reading somebody else made (the second reader, vision/second-reader.js). Like a reading of its own:
   * when it is the game that was followed before, or one or two legal moves on, the history is kept ('read' with
   * kept: true after the moves), otherwise the game starts fresh here. Returns the events. The looks of the pieces
   * are matched to the picture in the next quiet frames, as after reset(fen).
   */
  function take(f, o, info = {}) {
    const t = lastT, place = f.split(' ')[0], old = prior ?? (phase !== 'searching' ? { chess, orientation } : null);
    const path = old && old.orientation === o ? pathTo(old.chess, place) : null;
    const known = info.turnKnown !== false, extra = { source: 'second-reader', look: info.look ?? null, turnKnown: known, confidence: info.confidence ?? 0.9, unsureSquares: info.unsureSquares ?? [], lastMove: info.lastMove ?? null };
    if (path) {
      const c = new Chess(old.chess.fen()), moved = [];
      for (const m of path) { c.move(m.san); moved.push({ type: 'move', uci: m.from + m.to + (m.promotion || ''), san: m.san, fen: c.fen(), t, early: false, confidence: extra.confidence }); }
      // the same pieces with the other side to move is not the same game, unless the turn of the reading was only a guess
      if (c.turn() === f.split(' ')[1] || !known) {
        const keep = old.chess;
        for (const m of path) keep.move(m.san);
        clearRun(); calibrated = false; distrusted = null; prior = null;
        chess = keep; fen = chess.fen(); orientation = o; phase = 'tracking'; loadPos(chess, pos); confidence = extra.confidence;
        const l = chess.history({ verbose: true }).at(-1);
        lastMove = l ? l.from + l.to + (l.promotion || '') : null;
        return [...moved, { type: 'read', fen, orientation, turn: fen.split(' ')[1], t, ...extra, turnKnown: true, kept: true }];
      }
    }
    if (old && old.orientation === o && known && phase !== 'searching') {
      // the position from before our last move is back: the move is taken back, the game stays
      flush();
      const undone = chess.undo();
      if (undone && chess.fen().split(' ').slice(0, 2).join(' ') === f.split(' ').slice(0, 2).join(' ')) { resync(); return [{ type: 'takeback', fen, t }]; }
      if (undone) chess.move(undone.san);
    }
    reset(f, o); prior = null; confidence = extra.confidence; lastMove = extra.lastMove;
    turnGuessed = !known; if (turnGuessed) reason = 'turn-guessed';
    return [{ type: 'start', fen, orientation, t, joined: true, turn: fen.split(' ')[1], turnKnown: known, turnGuessed, confidence }, { type: 'read', fen, orientation, turn: fen.split(' ')[1], t, ...extra, kept: false }];
  }
  /** The board went out of view. Keep the game aside, search again, and read from scratch when a board is back. */
  function lookAgain() {
    if (phase !== 'searching') { flush(); syncActive(); prior = { chess, orientation }; }
    const o = orientation;
    clearRun(); orientation = o; phase = 'searching'; calibrated = false; pos.fill(0); pendingFen = null; stable = 0;
    seen = 0;       // a new view has its own shake and noise, learn that level again
    chess = new Chess(START); fen = prior ? prior.chess.fen() : START;
  }

  // The highlight pair is not a move for the side we think is to move. When the turn was a guess, try the other side.
  function flipTurn(key) {
    flush();
    const f = chess.fen().split(' '); f[1] = f[1] === 'w' ? 'b' : 'w'; f[3] = '-';
    let c; try { c = new Chess(f.join(' ')); } catch { return false; }
    const list = cook(c);
    if (!list.some((m) => (m.from * 64 + m.to === key || m.to * 64 + m.from === key) )) return false;
    chess = c; fen = c.fen(); turnGuessed = false; reason = null; refresh();
    return true;
  }

  // A highlight was seen that no decided move explains (the bot moved onto a premove square, say), and now a
  // new pair shows. Find the one move that explains the old highlight and makes the new pair legal.
  function twoByOrphans(orph) {
    look(); T1 = Math.max(T1, 0.012 * lightY * gain[1]);
    let found = null, n = 0, most = 0;
    for (const a of moves) {
      let touch = 0;
      for (const o of orph) if (a.from === o || a.to === o || a.alt === o) touch++;
      if (!touch || touch < most) continue;
      // the squares this move changes must really look changed, a clicked piece that never moved does not count
      let ok = true;
      for (let j = 0; j < a.set.length && ok; j += 2) { const q = a.set[j]; if (q !== tA && q !== tB && a.set[j + 1] !== pos[q]) ok = D(q, a.set[j + 1]) + 0.5 < D(q, pos[q]); }
      if (!ok) continue;
      const m = cook(new Chess(a.after)).find((x) => (!x.promotion || x.promotion === 'q') && ((x.from === tA && (x.to === tB || x.alt === tB)) || (x.from === tB && (x.to === tA || x.alt === tA))));
      if (!m) continue;
      if (touch > most) { most = touch; n = 0; }
      n++; found = [a, m];
    }
    return n === 1 ? found : null;
  }
  // Our last decision cannot be right and no single other move fits: take it back and try two moves instead
  function retryTwo(t) {
    flush();
    const h = chess.history();
    if (!h.length || !prevMoves) return null;
    const san = h[h.length - 1], keepPos = pos.slice(), keepMoves = moves;
    chess.undo(); pos.set(prevPos); moves = prevMoves;
    const two = twoPly();
    if (!two) { chess.move(san); pos.set(keepPos); moves = keepMoves; return null; }
    const e1 = apply(two[0], t, false, 0.8); refresh();
    const e2 = apply(moves.find((y) => y.uci === two[1].uci), t, false, 0.8);
    return [{ type: 'correction', fen: e1.fen, uci: e1.uci, t }, e2];
  }

  // the two highlighted squares were premove squares a moment ago, and it is still the bot's turn (the user sits at the bottom)
  let newest = null;
  const firedPremove = (t) => t - redT[tA] < 900 && t - redT[tB] < 900 && fen.split(' ')[1] !== orientation[0];

  const NONE = Object.freeze([]);
  function push(d, t) {
    lastT = t;
    const n = Math.sqrt(d.length >> 2) | 0;
    if (n !== N) { const looks = haveLooks; resize(n); if (looks) reason = 'looks-size-changed'; }
    const moved = features(d);
    if (phase === 'searching' || !calibrated) settle(d, moved);
    frames++;
    if (phase === 'searching') {
      if (searchSince < 0) searchSince = t;
      if (stable >= 2) {
        const e = tryStart(t); if (e) return e;
        if (!library.length) reason = 'need-start';
        else if (t - lastRead >= 40) {
          lastRead = t;
          const r = readBoard();
          // a sure reading is taken at once, a less sure one when the next look says the same
          if (r.ok && distrusted && t - distrustedAt < 3000 && r.fen.split(' ')[0] === distrusted) { reason = 'checking'; pendingFen = null; badList = r.doubtful; }
          else if (r.ok) { if ((r.confidence >= 0.5 && r.confidence >= TWICE && r.turnKnown) || (r.fen === pendingFen && r.confidence >= TWICE)) return arrive(r, t); pendingFen = r.fen; reason = r.confidence >= 0.25 ? 'checking' : 'unclear'; badList = r.doubtful; }
          else { reason = r.reason; pendingFen = null; }
        }
      }
      if (!asked && t - searchSince > ASK_MS && (reason === 'need-start' || reason === 'unknown-look')) {
        asked = true;
        return [{ type: 'unsure', squares: [], reason, t }];      // show the start position of a game once for this board look
      }
      return NONE;
    }
    if (dirty) refresh();
    if (!calibrated) {
      // a hand that never holds still must not keep a known game from being followed
      if (stable < SETTLE && !(haveLooks && ++uncal > 3)) return NONE;
      uncal = 0;
      // The last move is known: only its two squares carry a highlight. A lamp mirrored in the glass must not count as one.
      if (haveLooks) rebaseFromPicture(lastMove ? [sqIdx(lastMove.slice(0, 2)), sqIdx(lastMove.slice(2, 4))] : undefined); else { calibrate(); stash(); }
      flags();
      if (tN === 2) { lastA = tA; lastB = tB; tintSeen = true; }
      else if (lastMove && tint[sqIdx(lastMove.slice(0, 2))] + tint[sqIdx(lastMove.slice(2, 4))] === 1) { lastA = sqIdx(lastMove.slice(0, 2)); lastB = sqIdx(lastMove.slice(2, 4)); tintSeen = true; }
      return NONE;
    }
    flags();
    newest = d;
    restless = cN > 2 || (tN > 0 && !(lastA >= 0 && tint[lastA] === 1 && tint[lastB] === 1 && tN === 2));
    settle(d, moved || tintChanged);   // a highlight that comes or goes is a change even when no pixel in a square centre moved

    // something covers the board, keep the game and wait
    if (cN > 6 || tN > 8) {
      if (occludedAt < 0) occludedAt = t;
      if (!occludedSent && t - occludedAt > 120) { occludedSent = true; return [{ type: 'occluded', t }]; }
      if (phase !== 'lost' && t - occludedAt > LOST_MS) { phase = 'lost'; return [{ type: 'lost', t }]; }
      return NONE;
    }
    if (occludedAt >= 0) { occludedAt = -1; occludedSent = false; if (phase === 'lost') phase = 'tracking'; }

    // the highlight of our last move is still showing (a clicked piece may add a third highlighted square)
    const held = lastA >= 0 && tint[lastA] > 0 && tint[lastB] > 0 && tN <= 3 && (tint[lastA] === 1 || tint[lastB] === 1);
    const samePair = tN === 2 && held && tint[lastA] === 1 && tint[lastB] === 1;
    // highlighted squares that our last move does not explain, remembered for a short while
    if (tN <= 4) for (let i = 0; i < 64; i++) {
      if (tint[i] !== 1) { tintAge[i] = 0; continue; }
      if (tintAge[i] < 250) tintAge[i]++;
      if (tintAge[i] >= 2 && i !== lastA && i !== lastB) orphanT[i] = t;
    }
    // fast decision: exactly two highlighted squares that form a legal move
    if (tN === 2 && !samePair) {
      const key = tA * 64 + tB;
      if (key === pairKey) pairFrames++; else { pairKey = key; pairFrames = 1; }
      let orph = null;
      for (let i = 0; i < 64; i++) if (i !== tA && i !== tB && t - orphanT[i] < 1500) (orph ??= []).push(i);
      if (orph) {
        if (pairFrames < 2) return NONE;
        if (pairFrames === 2) {
          const two = twoByOrphans(orph);
          if (two) {
            tintSeen = true; turnGuessed = false;
            const e1 = apply(two[0], t, true, 0.8); refresh();
            return [e1, apply(moves.find((y) => y.uci === two[1].uci), t, true, 0.8)];
          }
        }
      }
      let idx = pairIdx[key];
      // the squares of a premove light up while we still wait for the bot: its move came first and was not seen, so
      // look at the pieces before deciding
      if (firedPremove(t)) idx = -1;
      else if (idx < 0 && turnGuessed && pairFrames >= 2 && flipTurn(key)) idx = pairIdx[key];
      if (idx >= 0) {
        // sharing a square with the old highlight may be a half drawn screen, so look twice
        const shares = tA === lastA || tA === lastB || tB === lastA || tB === lastB;
        // A clicked piece lights up too. When the old move ended where this one would capture and its first square only
        // looks dark because the camera washed it out, that is a click on a piece and not a move: wait for a clear picture.
        const other = !shares ? -1 : lastA === tA || lastA === tB ? lastB : lastA;
        // (only the player at the bottom clicks, a move of the other side is never held up)
        const player = (fen.split(' ')[1] === 'w') === (orientation === 'white');
        if (other >= 0 && player && tintLeft(other) > 0.22) return NONE;
        if (!(DOUBLE && shares) || pairFrames >= 2) { tintSeen = true; turnGuessed = false; return [apply(moves[idx], t, true, shares ? 0.9 : 0.95)]; }
        return NONE;
      }
    }
    // the bot moved onto or away from a premove square: only the other square of its move shows the highlight
    if (rN && tN === 1 && !held && tA !== lastA && tA !== lastB) {
      if (tA === soloKey) soloFrames++; else { soloKey = tA; soloFrames = 1; }
      if (soloFrames >= 2 && soloFrames < 12) {
        look(); T1 = Math.max(T1, 0.012 * lightY * gain[1]);
        const fits = moves.filter((x) => (!x.promotion || x.promotion === 'q') && ((x.from === tA && tint[x.to] === 2) || (x.to === tA && tint[x.from] === 2)) && D(tA, x.set[x.set.findIndex((q, j) => j % 2 === 0 && q === tA) + 1]) < D(tA, pos[tA]));
        if (fits.length === 1) { soloKey = -1; tintSeen = true; turnGuessed = false; return [apply(fits[0], t, true, 0.85)]; }
      }
    } else soloKey = -1;
    if (stable < SETTLE || (calm && stable > SETTLE + 1 && (frames & 3))) return NONE;

    // the picture is quiet, verify
    const bad = measure();
    const mine = held || !tintSeen || tN === 0;       // the picture shows the position we track, not a newer move
    if (bad > 20 && fen !== START) { const s = tryStart(t); if (s) return s; }   // a new game was set up
    if (mine && !confirmed && lastMove && lastMove.length === 5) {
      const cur = prevMoves.find((m) => m.uci === lastMove), m = cur && namePromo(prevMoves, cur);
      if (m && m.uci !== lastMove) return [correct(m, t)];
    }
    if (!bad) {
      if (mine) { confirmed = true; confidence = 1; adapt(); if (held) learnTint(); }
      badFrames = 0; unsureSent = false; badSince = -1; badList = []; verifiedAt = t; calm = true;
      if (phase === 'unsure') { phase = 'tracking'; reason = turnGuessed ? 'turn-guessed' : null; }
      return NONE;
    }
    calm = false;
    if (badSince < 0) badSince = t;
    if (++badFrames < 2) return NONE;
    // stepping back on screen
    if (confirmed && prevMoves && lastMove && !held) {
      let ok = true;
      for (let i = 0; i < 64 && ok; i++) ok = okSq(i, prevPos[i]);
      if (ok) { flush(); if (chess.undo()) { resync(); return [{ type: 'takeback', fen, t }]; } }
    }
    // costly searches run once per distinct picture, with a few retries
    const key = tA + ',' + tB + ',' + tN + ',' + bad;
    if (key !== searchedKey || badFrames % 15 === 0) {
      searchedKey = key;
      // a premove that takes our last move back lights up the very same two squares, with the move of the bot in between
      const back = samePair && firedPremove(t) ? twoPly() : null;
      if (back) { const e = apply(back[0], t, false, 0.8); refresh(); return [e, apply(moves.find((y) => y.uci === back[1].uci), t, false, 0.8)]; }
      if (!confirmed && held) {
        const m = namePromo(prevMoves, bestOf(prevMoves, prevPos));
        if (m && m.uci !== lastMove) return [correct(m, t)];
        const two = tN === 2 ? retryTwo(t) : null;
        if (two) return two;
      } else if (!tintSeen || tN === 0 || (tN === 2 && !held)) {
        const m = tN === 2 ? null : namePromo(moves, bestOf(moves, pos));       // no highlight to go by, contents only
        if (m) return [apply(m, t, false, m.margin > T1 ? 0.9 : 0.6)];
        const two = twoPly();
        const alone = !two && tN === 2 && firedPremove(t) && pairIdx[tA * 64 + tB] >= 0 ? moves[pairIdx[tA * 64 + tB]] : null;
        if (alone && alone.set.every((q, j) => j % 2 || okSq(q, alone.set[j + 1]))) return [apply(alone, t, false, 0.8)];
        if (two) { const e = apply(two[0], t, false, 0.8); refresh(); const x = moves.find((y) => y.uci === two[1].uci); return [e, apply(x, t, false, 0.8)]; }
      } else if (tN === 1 && tA !== lastA && tA !== lastB) {
        // only one square of a new highlight shows, the other is lost in glare: take the one move that touches
        // this square and fits everything that can be seen
        const fits = moves.filter((x) => (x.from === tA || x.to === tA || x.alt === tA) && (!x.promotion || x.promotion === 'q') && x.set.every((q, j) => j % 2 || okSq(q, x.set[j + 1])));
        const m = fits.length === 1 ? fits[0] : bestOf(fits, pos);
        if (m && (fits.length === 1 || m.margin > T1)) { tintSeen = true; return [apply(namePromo(moves, m), t, false, 0.7)]; }
      }
    }
    // Nothing explains the picture for a second: read the whole board again and take it when it is a clear
    // legal position. This is how the tracker finds its way back after it lost the thread.
    if (library.length && t - badSince >= REREAD_MS && t - lastRead >= 400) {
      lastRead = t;
      const r = readBoard();
      if (r.ok && r.confidence >= 0.5 && r.orientation === orientation && r.fen.split(' ')[0] !== fen.split(' ')[0]) {
        const e = adopt(r, t);
        return [{ type: 'correction', fen: e.fen, t, reread: true }, readEvent(r, t, { kept: false })];
      }
    }
    if (badFrames > 20 && !unsureSent) {
      unsureSent = true; phase = 'unsure'; confidence = 0.3; reason = 'squares-do-not-match';
      badList = []; for (let i = 0; i < 64; i++) if (mm[i]) badList.push(idxSq(i));
      return [{ type: 'unsure', squares: badList, reason, t }];
    }
    return NONE;
  }

  function rebase() {        // after a manual change the past no longer applies
    fen = chess.fen(); loadPos(chess, pos); prevMoves = null; confirmed = true; dirty = true; badFrames = 0; searchedKey = ''; unsureSent = false; badSince = -1; phase = 'tracking';
    reason = null; badList = []; turnGuessed = false;
  }
  const round = (a, k = 10) => Array.from(a, (v) => Math.round(v * k) / k);
  /** The looks learned from start positions (up to four board themes), for localStorage. Built-in looks are not included. */
  function exportCalibration() {
    syncActive();
    const themes = library.filter((e) => e.kind === 'learned').map((e) => ({ start: !!e.start, S: e.S, lightY: e.lightY, sb: round(e.sb), tv: round(e.tv), tvKnown: [...e.tvKnown], has: [...e.has], P: round(e.P, 1), A: round(e.A, 100), E: round(e.E, 1), used: e.used, name: e.name }));
    return themes.length ? { v: 3, themes } : null;
  }
  function importCalibration(o) {
    if (!o || o.v !== 3 || !Array.isArray(o.themes) || !o.themes.length) return false;
    let n = 0;
    for (const e of o.themes) {
      const SS = e.S * e.S;
      if (!(e.S > 0) || e.sb?.length !== 6 || e.has?.length !== 26 || e.P?.length !== 26 * SS * 3 || e.A?.length !== 26 * SS || e.E?.length !== 2 * SS * 3) continue;
      if (!N) resize(e.S * 8);
      if (e.S !== S) continue;
      const x = { kind: 'learned', start: e.start === true, S: e.S, lightY: e.lightY, sb: Float32Array.from(e.sb), tv: Float32Array.from(e.tv ?? [0, 0, 0, 0, 0, 0]), tvKnown: [!!e.tvKnown?.[0], !!e.tvKnown?.[1]], has: Uint8Array.from(e.has), P: Float32Array.from(e.P), A: Float32Array.from(e.A), E: Float32Array.from(e.E), used: e.used ?? 0, name: e.name ?? 'learned' };
      const at = library.findIndex((y) => y.kind === 'learned' && sigDist(y.sb, x.sb) < 0.06);
      if (at >= 0) library[at] = x; else library.push(x);
      uses = Math.max(uses, x.used); n++;
    }
    if (!n) return false;
    if (reason === 'need-start') reason = null;
    // a game given with reset(fen) is verified with the newest of these looks
    if (!haveLooks || !calibrated) { const k = library.reduce((m, e, i) => (e.kind === 'learned' && (m < 0 || e.used > library[m].used) ? i : m), -1); if (k >= 0) { restoreLook(library[k]); active = k; calibrated = false; } }
    return true;
  }
  for (const l of opts.looks ?? (opts.builtIn === false ? [] : BUILT_IN)) addLook(l);
  reset(opts.fen, opts.orientation);
  return {
    push, reset, take, readNow, readBoard: () => readBoard(false), lookAgain, exportLook, addLook,
    /**
     * The second reader looked at the picture and it shows the position we follow. A doubt is over, and when the light
     * changed so much that the square colours no longer fit, they are taken from the newest picture.
     */
    agree() {
      if (phase === 'searching' || !calibrated || !newest || !N) return;
      const odd = cN > 6 || tN > 8 || phase === 'lost';
      if (phase === 'unsure' || phase === 'lost') { phase = 'tracking'; reason = turnGuessed ? 'turn-guessed' : null; }
      badList = []; badSince = -1; badFrames = 0; occludedAt = -1; occludedSent = false;
      if (odd) { for (let p = 0, j = 0; j < acc.length; p += 4, j += 3) { acc[j] = newest[p]; acc[j + 1] = newest[p + 1]; acc[j + 2] = newest[p + 2]; } stable = 0; rebaseFromPicture(lastA >= 0 ? [lastA, lastB] : []); }
    },
    /** The second reader says this position is not what the picture shows: while searching, do not take it again for 3 seconds. */
    distrust(f) { distrusted = f ? f.split(' ')[0] : null; distrustedAt = lastT; },
    looks: () => library.map((e) => ({ name: e.name, kind: e.kind })),
    _debug: () => ({ dbg, stable, noiseQ: median(dq), tN, tA, tB, cN, T1, bad: [...mm].map((v, i) => v ? idxSq(i) : null).filter(Boolean), gain: [...gain], tv: [...tv], tvKnown: [...tvKnown], D, classify, bestC, bestD, pos }),
    // verified: within the last moments the quiet picture matched the followed position square by square
    // fromStart: the looks in use were learned from a start position
    state: () => ({ fromStart: !!library[active]?.start, verified: phase === 'tracking' && verifiedAt >= 0 && lastT - verifiedAt < 700, restless, resumable: phase === 'searching' && !!prior, phase, fen, orientation, turn: fen.split(' ')[1], lastMove, confidence, reason, turnGuessed, turnKnown: !turnGuessed, squares: badList, hasLooks: library.length > 0, look: active >= 0 ? library[active].name : null }),
    setPiece(square, piece) {
      flush(); chess.remove(square);
      if (piece) chess.put({ color: piece[0], type: piece[1].toLowerCase() }, square);
      rebase();
    },
    setTurn(c) {
      flush(); const f = chess.fen().split(' '); if (f[1] === c) { turnGuessed = false; return; }
      f[1] = c; f[3] = '-'; chess = new Chess(f.join(' '), { skipValidation: true }); rebase();
    },
    setOrientation(o) {
      if (o === orientation) return;
      flush(); orientation = o; lastA = lastB = -1; rebase();
      calibrated = false;
    },
    undo() { flush(); if (!chess.undo()) return false; resync(); return true; },
    exportCalibration, importCalibration,
  };
}
