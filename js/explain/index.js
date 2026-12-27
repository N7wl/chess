// Plain-word reasons for a move. Pure, no DOM. See docs/DESIGN.md, "explain".
import { Chess } from '../core/chess.js';
import {
  sqOf, colorOf, other, kind, val, raysFor, parseFen, hits, attackers, inCheck, play,
  gainOn, exchange, hasMove, mateInOne, material,
} from './board.js';

const NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const name = (p) => NAME[kind(p)];
const theOrA = (p) => (kind(p) === 'q' ? 'the queen' : `a ${name(p)}`);

export function reasonFor(fen, uci, ctx = {}) {
  try {
    return reason(fen, uci, ctx || {}) || 'solid move';
  } catch {
    return 'solid move';
  }
}

function reason(fen, uci, ctx) {
  const { b, turn: me, ep } = parseFen(fen);
  const from = sqOf(uci), to = sqOf(uci.slice(2, 4)), promo = uci[4];
  const p = b[from], k = kind(p), foe = other(me);
  if (!p || colorOf(p) !== me || !(to >= 0 && to < 64)) return '';
  const n = play(b, from, to, promo);
  const nextEp = k === 'p' && Math.abs(from - to) === 16 ? (from + to) / 2 : -1;
  const check = inCheck(n, foe);
  if (!hasMove(n, foe, nextEp)) return check ? 'checkmate' : 'ends in a draw';
  if (ctx.mate > 1) return `mate in ${ctx.mate}`;
  if (promo || (k === 'p' && (to < 8 || to > 55))) return `makes a new ${NAME[promo || 'q']}`;

  const isEp = k === 'p' && to === ep && !b[to] && (from & 7) !== (to & 7);
  const taken = isEp ? (me === 'w' ? 'p' : 'P') : b[to];
  const pvGain = gainFromPv(b, me, uci, ctx.pv);
  if (taken) return captureReason(b, me, from, to, taken, pvGain, ctx, fen.split(' ')[4]);
  if (k === 'k' && Math.abs(from - to) === 2) return 'castles to safety';

  const risk = gainOn(n, to, foe);
  const wasInCheck = inCheck(b, me);
  const forked = risk > 0 ? '' : fork(n, to, foe);
  if (forked) return forked;
  if (pvGain >= 1) return winText(pvGain);
  if (wasInCheck) return k === 'k' ? 'gets out of check' : 'blocks the check';
  if (mateInOne(b, foe) && !mateInOne(n, foe)) return 'stops the mate';

  // My pieces that could be won before the move and not after it.
  let saved = -1, savedLoss = 0;
  for (let s = 0; s < 64; s++) {
    if (!b[s] || colorOf(b[s]) !== me || kind(b[s]) === 'k') continue;
    const loss = gainOn(b, s, foe);
    if (loss > savedLoss && loss > gainOn(n, s === from ? to : s, foe)) { saved = s; savedLoss = loss; }
  }
  if (savedLoss >= 2) return `${saved === from ? 'saves' : 'protects'} the ${name(b[saved])}`;
  if (forkThreat(b, foe) && !forkThreat(n, foe)) return 'stops the fork';
  if (check) return 'gives check';
  if (mateInOne(n, me)) return 'threatens mate';
  if (risk >= 2) return `offers the ${name(p)}`;

  const pinned = pin(n, to, foe);
  if (pinned) return pinned;
  // New threats against enemy pieces, from the moved piece or one it opened up.
  let target = -1, tv = 0, pawnHit = false;
  for (let s = 0; s < 64; s++) {
    if (!n[s] || colorOf(n[s]) === me || kind(n[s]) === 'k') continue;
    const g = gainOn(n, s, me);
    if (g > 0 && g > gainOn(b, s, me)) {
      if (kind(n[s]) === 'p') pawnHit = true;
      else if (g > tv) { target = s; tv = g; }
    }
  }
  if (target >= 0) return `attacks the ${name(n[target])}`;
  return quietReason(b, n, me, from, to, k, pawnHit, saved, ctx);
}

function captureReason(b, me, from, to, taken, pvGain, ctx, clock) {
  const mine = b[from], net = exchange(b, from, to), v = val(taken);
  const last = ctx.lastMove && (ctx.lastMove.uci || ctx.lastMove);
  // The last move was a capture if the clock is at 0 and it was not a straight pawn push.
  const fresh = clock === undefined || clock === '0';
  // Without the last move, guess a recapture: the clock says something was just taken and I am behind by exactly this piece.
  const back = typeof last === 'string' ? last.slice(2, 4) === uciSq(to) && fresh && (kind(taken) !== 'p' || last[0] !== last[2]) : fresh && material(b, me) === -v;
  if (back && net >= 0) return 'takes back';
  if (pvGain !== null) {
    if (pvGain >= 1 && pvGain !== net) return winText(pvGain);
    if (pvGain <= 0 && net > 0) return `takes the ${name(taken)}`;
  }
  if (net >= v) return `wins ${theOrA(taken)}`;
  if (net >= 1) return val(mine) < v ? `wins ${theOrA(taken)} for a ${name(mine)}` : `takes the ${name(taken)}`;
  if (net === 0) {
    if (kind(mine) === kind(taken)) return `trades ${name(mine)}s`;
    return v === 3 && val(mine) === 3 ? 'trades pieces' : `takes the ${name(taken)}`;
  }
  return `gives up the ${name(mine)} for a ${name(taken)}`;
}
const uciSq = (s) => String.fromCharCode(97 + (s & 7)) + (8 - (s >> 3));

function winText(g) {
  if (g >= 8) return 'wins the queen';
  if (g >= 5) return 'wins a rook';
  if (g >= 3) return 'wins a piece';
  if (g === 2) return 'wins material';
  return 'wins a pawn';
}

// Material the engine line wins, or null without a usable line. A final capture is ignored, the reply is unknown.
function gainFromPv(b, me, uci, pv) {
  if (!Array.isArray(pv) || pv.length < 3 || pv[0] !== uci) return null;
  const start = material(b, me);
  let cur = b, before = start, last = start;
  for (const u of pv.slice(0, 8)) {
    const f = sqOf(u);
    if (!cur[f]) return null;
    cur = play(cur, f, sqOf(u.slice(2, 4)), u[4]);
    before = last;
    last = material(cur, me);
  }
  return Math.min(before, last) - start;
}

function fork(n, s, foe) {
  const got = [];
  for (const t of hits(n, s)) {
    const q = n[t];
    if (!q || colorOf(q) !== foe || kind(q) === 'p') continue;
    if (kind(q) === 'k' || exchange(n, s, t) > 0) got.push(q);
  }
  if (got.length < 2) return '';
  got.sort((x, y) => val(y) - val(x));
  return kind(got[0]) === kind(got[1]) ? `forks two ${name(got[0])}s` : `forks ${name(got[0])} and ${name(got[1])}`;
}

// Can a knight or pawn of side c jump to a safe square and fork two bigger pieces?
function forkThreat(b, c) {
  const foe = other(c), pawnStep = c === 'w' ? -8 : 8;
  for (let s = 0; s < 64; s++) {
    const k = b[s] && colorOf(b[s]) === c ? kind(b[s]) : '';
    if (k !== 'n' && k !== 'p') continue;
    for (const t of k === 'n' ? hits(b, s) : [s + pawnStep]) {
      if (b[t] && (k === 'p' || colorOf(b[t]) === c)) continue;
      const n = play(b, s, t);
      let big = 0;
      for (const h of hits(n, t)) if (n[h] && colorOf(n[h]) === foe && val(n[h]) > (k === 'n' ? 3 : 1)) big++;
      if (big >= 2 && gainOn(n, t, foe) === 0 && !inCheck(n, c)) return true;
    }
  }
  return false;
}

function pin(n, s, foe) {
  const k = kind(n[s]);
  if (k !== 'b' && k !== 'r' && k !== 'q') return '';
  for (const r of raysFor(k, s)) {
    let front = '';
    for (const t of r) {
      const q = n[t];
      if (!q) continue;
      if (colorOf(q) !== foe) break;
      if (front) {
        if (kind(q) === 'k' || (kind(q) === 'q' && k !== 'q')) return `pins the ${name(front)}`;
        break;
      }
      if (kind(q) === 'p' || kind(q) === 'k' || kind(q) === 'q') break;
      front = q;
    }
  }
  return '';
}

function quietReason(b, n, me, from, to, k, pawnHit, saved, ctx) {
  const foe = other(me), file = to & 7, row = to >> 3, home = me === 'w' ? 7 : 0;
  const myPawn = me === 'w' ? 'P' : 'p', foePawn = me === 'w' ? 'p' : 'P', dir = me === 'w' ? -1 : 1;
  let pieces = 0;
  for (const q of n) if (q && kind(q) !== 'p' && kind(q) !== 'k') pieces++;
  if (k === 'p') {
    let passed = true;
    for (let r = row + dir; r >= 0 && r < 8; r += dir) {
      for (let f = Math.max(0, file - 1); f <= Math.min(7, file + 1); f++) if (n[r * 8 + f] === foePawn) passed = false;
      if (n[r * 8 + file] === myPawn) passed = false;
    }
    if (passed) return 'pushes the passed pawn';
    if ((row === 3 || row === 4) && (file === 3 || file === 4)) return 'takes the centre';
  }
  if ((k === 'n' || k === 'b') && from >> 3 === home && row !== home) return 'brings a piece out';
  if (k === 'r' && file !== (from & 7)) {
    let mine = false, theirs = false;
    for (let r = 0; r < 8; r++) { const q = n[r * 8 + file]; if (q === myPawn) mine = true; if (q === foePawn) theirs = true; }
    if (!mine) return theirs ? 'gives the rook more room' : 'gets the rook on the open line';
  }
  if (k === 'r' && row === (me === 'w' ? 1 : 6)) return 'gets the rook behind their pawns';
  if (k !== 'p' && k !== 'k') {
    for (const t of hits(n, to)) {
      if (n[t] && colorOf(n[t]) === foe && kind(n[t]) === k && attackers(n, to, foe).includes(t)) return `offers to trade ${NAME[k]}s`;
    }
  }
  if (saved >= 0) return `protects the ${name(b[saved])}`;
  if (pawnHit) return 'attacks a pawn';
  if (k === 'k') {
    if (pieces > 4) return 'moves the king to safety';
    return edge(to) < edge(from) ? 'brings the king closer' : 'puts the king on a better square';
  }
  if (k === 'p') {
    const king = n.indexOf(me === 'w' ? 'K' : 'k');
    if (pieces > 4 && king >> 3 === home && Math.abs((king & 7) - file) <= 1 && (king & 7) !== 4) return 'gives the king some room';
    if (row === 3 || row === 4) return 'gains space';
    return 'supports the other pawns';
  }
  if (ctx.cp >= 300) return 'keeps you ahead';
  if (k === 'q' && from >> 3 === home) return 'brings the queen out';
  if ((row - (from >> 3)) * dir < 0) return `moves the ${NAME[k]} back`;
  return `puts the ${NAME[k]} on a better square`;
}
// How far a square is from the middle of the board, in king steps first, then in straight steps.
const edge = (s) => {
  const x = Math.abs((s & 7) - 3.5), y = Math.abs((s >> 3) - 3.5);
  return Math.max(x, y) * 10 + x + y;
};

// Turns an engine line into moves with readable names. Stops at the first move that is not legal.
export function describeLine(fen, pv) {
  const out = [];
  try {
    const game = new Chess(fen);
    for (const uci of pv || []) {
      const m = game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      out.push({ uci, san: m.san });
    }
  } catch { /* the moves so far are still good */ }
  return out;
}

export { explainMove, explainCompare } from './move.js';
