// What the trained reader says about a picture is 13 chances for every square. One picture of a hard moment (soft focus,
// stripes, glare) has a square or two wrong nearly every time, so a whole board is seldom right in one look. But the
// mistakes are different in every picture, and while a game is followed only a few positions can come next. So here
//   the chances of several pictures are added up, and
//   the position on the screen is weighed against every legal next move (and pairs of moves), which needs far less
//   certainty than reading 64 squares without a mistake.
// This is what finds a move that the fast highlight test of the tracker missed. Pure, no DOM.
import { Chess } from '../core/chess.js';

import { NC, ORDER, TOP, toEvidence, addEvidence } from './evidence-math.js';
export { NC, ORDER, toEvidence, addEvidence };

/** FEN placement -> 64 class numbers in screen order. */
export function classesOf(fen, orientation) {
  const out = new Uint8Array(64); let i = 0;
  for (const ch of fen) {
    if (ch === ' ') break;
    if (ch === '/') continue;
    if (ch >= '1' && ch <= '8') { i += +ch; continue; }
    out[orientation === 'black' ? 63 - i : i] = ORDER.indexOf(ch); i++;
  }
  return out;
}
const indexOf = (name, orientation) => { const f = name.charCodeAt(0) - 97, r = name.charCodeAt(1) - 49; return orientation === 'black' ? r * 8 + 7 - f : (7 - r) * 8 + f; };

/** Squares where the evidence speaks against `pos` by more than `limit`, and how much it speaks against it in all. */
export function against(ev, pos, limit, skip = null) {
  const squares = []; let gap = 0;
  for (let i = 0; i < 64; i++) {
    if (skip?.has(i)) continue;
    let top = -Infinity; const o = i * NC;
    for (let c = 0; c < NC; c++) if (ev[o + c] > top) top = ev[o + c];
    const d = top - ev[o + pos[i]];
    gap += d; if (d > limit) squares.push(i);
  }
  return { squares, gap };
}

function options(chess, orientation, from) {
  return chess.moves({ verbose: true }).map((m) => {
    const pos = classesOf(m.after, orientation), diff = [];
    for (let i = 0; i < 64; i++) if (pos[i] !== from[i]) diff.push(i);
    return { uci: m.from + m.to + (m.promotion ?? ''), after: m.after, pos, diff, squares: [indexOf(m.from, orientation), indexOf(m.to, orientation)], promotion: m.promotion };
  });
}
const flipped = (fen) => { const f = fen.split(' '); f[1] = f[1] === 'w' ? 'b' : 'w'; f[3] = '-'; try { return new Chess(f.join(' ')); } catch { return null; } };

/**
 * createWatch() -> { look({ probs, highlight, red, fen, orientation, turnGuessed, t }), reset() }
 * One call per picture that was read while a position is on the screen. highlight and red are square indexes in screen
 * order (tinted squares, and premove squares, which say nothing). Answers one of
 *   { say: 'same' }                     the picture shows the position on the screen
 *   { say: 'move', fen, uci, looks }    one or two legal moves were played, fen is the position now
 *   { say: 'back', fen }                the picture shows the position from before the last change again
 *   { say: 'repair', at, to }           a square was read wrongly at the start: every picture since says so. at: screen indexes,
 *                                       to: the classes that stand there really
 *   { say: 'wait', squares, looks }     it does not fit and nothing explains it yet, squares are the ones that differ
 */
export function createWatch({ keep = 6 } = {}) {
  let since = 0;       // when the position on the screen came there
  let shown = null, side = null, list = [], cache = null, before = [];
  // For every square: what all pictures together said for (over 0) or against (under 0) the piece on the screen, since that
  // piece came there. A square that was confirmed for seconds is not given up for a glare spot, one that was only read once
  // and never confirmed is repaired after a few pictures.
  const trust = new Float32Array(64), held = new Uint8Array(64);
  function reset() { shown = null; list = []; cache = null; before = []; trust.fill(0); held.fill(255); }
  reset();
  function look({ probs, highlight = [], red = [], fen, orientation, turnGuessed = false, t = 0 }) {
    if (fen !== shown || orientation !== side) {
      if (shown && orientation === side) { before.unshift(shown); before.length = Math.min(before.length, 3); } else before = [];
      shown = fen; side = orientation; list = []; cache = null; since = t;
    }
    const pos = classesOf(fen, orientation), ev = toEvidence(probs), skip = red.length ? new Set(red) : null;
    for (let i = 0; i < 64; i++) {
      if (held[i] !== pos[i]) { held[i] = pos[i]; trust[i] = 0; }
      if (skip?.has(i)) continue;
      let other = -Infinity; for (let c = 0, o = i * NC; c < NC; c++) if (c !== pos[i] && ev[o + c] > other) other = ev[o + c];
      trust[i] = Math.max(-40, Math.min(400, trust[i] + ev[i * NC + pos[i]] - other));
    }
    const now = against(ev, pos, 0.45 * TOP, skip);
    if (!now.squares.length) {
      // Nothing speaks against it. That is only an answer when the picture says something at all: a smeared one does not.
      let clear = 0; for (let i = 0; i < 64; i++) if (skip?.has(i) || ev[i * NC + pos[i]] > -0.7) clear++;
      if (clear < 58) return { say: 'wait', squares: [], looks: list.length, span: 0, blurred: true };
      list = []; return { say: 'same', looks: 1, clear };
    }
    list.unshift({ ev, t, tint: highlight }); if (list.length > keep) list.length = keep;
    cache ??= { one: options(new Chess(fen), orientation, pos), other: null };

    // How many of the newest pictures to believe: a move that was just played is only in the newest ones.
    for (const n of [1, 2, 3, 4, 6]) {
      if (n > list.length) break;
      const used = list.slice(0, n), sum = n === 1 ? ev : addEvidence(used.map((x) => x.ev)), all = against(sum, pos, 0.45 * TOP, skip), span = t - used[n - 1].t;
      if (!all.squares.length) break;      // together these pictures still show the old position
      const gain = (o, from) => { let v = 0; for (const i of o.diff) if (!skip?.has(i)) v += sum[i * NC + o.pos[i]] - sum[i * NC + from[i]]; return v; };
      const tinted = (o) => used.filter((x) => x.tint.includes(o.squares[0]) && x.tint.includes(o.squares[1])).length;
      const half = (o) => used.filter((x) => x.tint.includes(o.squares[0]) !== x.tint.includes(o.squares[1])).length;
      // is the best one clearly better than the position on the screen, than the next best, and does it leave little unexplained?
      const pick = (cands, need) => {
        cands.sort((a, b) => b.v - a.v);
        const [a, b] = cands;
        if (!a || a.v < need || (b && a.v - b.v < 0.7 * TOP)) return null;
        const left = against(sum, a.pos, 0.6 * TOP * Math.sqrt(n), skip);
        return left.squares.length > 1 || all.gap - a.v > 0.6 * all.gap + 0.5 * TOP ? null : a;
      };
      // The highlight says that the move is on the board and not in the hand of somebody who still drags the piece.
      // Without it the picture has to stay the same for a while. Only the player at the bottom can drag or click: a move
      // of the other side is believed when a second picture shows it too.
      const settled = (o, mine) => {
        const k = tinted(o);
        if (k === n ? n > 1 || o.v > 1.6 * TOP : k >= 2 || (k && n >= 3)) return true;
        if (!mine) return n >= 2 && span >= 60 && o.v > 1.4 * TOP * n;
        return half(o) ? n >= 6 && span > 420 : n >= 4 && span > 300;
      };
      const bottom = (fen.split(' ')[1] === 'w') === (orientation === 'white');
      const sides = [cache.one];
      // The other side to move: when the turn was a guess, or when nothing else explained the picture for a good while.
      // Never the way back to a position we came from, that is a wrong decision of ours or a piece that starts to slide.
      if (turnGuessed || (n >= 4 && t - since > 700)) {
        cache.other ??= (() => { const c = flipped(fen), old = before.map((f) => f.split(' ')[0]); return c ? options(c, orientation, pos).filter((o) => !old.includes(o.after.split(' ')[0])) : []; })();
        sides.push(cache.other);
      }
      let single = 0;      // how well the best single move explains it
      for (const moves of sides) {
        const m = pick(moves.map((o) => ({ ...o, v: (o.v0 = gain(o, pos)) })), 1.3 * TOP);
        for (const o of moves) if (o.v0 > single) single = o.v0;
        if (m && settled(m, bottom === (moves === cache.one))) return { say: 'move', fen: m.after, uci: m.uci, ucis: [m.uci], looks: n, flipped: moves !== cache.one };
      }
      if (n < 2) continue;
      // two moves at once: only first moves that the picture supports are tried
      const two = [], firsts = cache.one.map((o) => ({ o, v: gain(o, pos) })).filter((x) => x.v > 0.5 * TOP && !x.o.promotion?.match(/[nbr]/)).sort((a, b) => b.v - a.v).slice(0, 6);
      for (const { o } of firsts) for (const p of (o.next ??= options(new Chess(o.after), orientation, o.pos))) {
        const diff = []; for (let i = 0; i < 64; i++) if (p.pos[i] !== pos[i]) diff.push(i);
        two.push({ ...p, diff, v: gain({ diff, pos: p.pos }, pos), ucis: [o.uci, p.uci] });
      }
      const seen = new Map();      // the same position by another order of moves counts once
      for (const x of two) { const k = x.pos.join(''); if (!seen.has(k)) seen.set(k, x); }
      const m2 = pick([...seen.values()], 2.2 * TOP);
      // Two moves explain noise more easily than one does. The second one has to add its own two squares, and be lit or stay.
      if (m2 && m2.v - single > 1.2 * TOP * n && (tinted(m2) === n || (n >= 6 && span > 600))) return { say: 'move', fen: m2.after, uci: m2.uci, ucis: m2.ucis, looks: n };
      // (while the piece starts to slide the board still looks like before, so this has to outlast a slide)
      if (n >= 3 && t - since > 450 && span > 120) for (const f of before) {
        const q = classesOf(f, orientation);
        if (against(sum, q, 0.45 * TOP, skip).squares.length === 0) return { say: 'back', fen: f, looks: n };
      }
    }
    // No move explains it. A square that hardly ever looked like what the screen shows there was read wrongly.
    const all = addEvidence(list.map((x) => x.ev)), bad = [];
    for (let i = 0; i < 64; i++) if (trust[i] < -2.6 * TOP) bad.push(i);
    // (a move that could explain a good part of it is waited for, it only lacks a clear highlight so far)
    const hope = cache.one.some((o) => { let v = 0; for (const i of o.diff) if (!skip?.has(i)) v += all[i * NC + o.pos[i]] - all[i * NC + pos[i]]; return v > 1.3 * TOP; });
    if (bad.length && bad.length <= 3 && list.length >= (hope ? 1e9 : 5) && t - since > 500) {
      const to = bad.map((i) => { let b = 0; for (let c = 1; c < NC; c++) if (all[i * NC + c] > all[i * NC + b]) b = c; return b; });
      const sure = bad.every((i, k) => { let next = -Infinity; for (let c = 0; c < NC; c++) if (c !== to[k] && all[i * NC + c] > next) next = all[i * NC + c]; return to[k] !== pos[i] && all[i * NC + to[k]] - next > 1.2 * TOP; });
      // a pale piece washed out by a lamp looks like an empty square, so taking a piece away needs twice the proof
      const enough = bad.every((i, k) => to[k] || trust[i] < -6 * TOP);
      if (sure && enough) return { say: 'repair', at: bad, to, looks: list.length };
    }
    const worst = against(addEvidence(list.map((x) => x.ev)), pos, 0.45 * TOP * Math.sqrt(list.length), skip).squares;
    return { say: 'wait', squares: worst, looks: list.length, span: t - list.at(-1).t };
  }
  return { look, reset };
}
