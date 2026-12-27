// One short plain reason for a chess move, from rules only. See docs/explain.md for the full phrase list.
import {
  parseFen, readMove, make, unmake, mvFrom, mvTo, mvPromo, attacked, attackersOf, attacksFrom, hits, inCheck, kingOf,
  genFrom, isLegal, hasLegal, exchange, captureValue, cheapestCapturer, legalCapture, lineStep,
  VAL, K_DIRS, P, N, B, R, Q, K,
} from './board.js';

/** No phrase is ever longer than this. */
export const MAX_LEN = 28;

const NAME = ['', 'pawn', 'knight', 'bishop', 'rook', 'queen', 'king'];
const abs = Math.abs;
const relRank = (s, side) => (side > 0 ? s >> 4 : 7 - (s >> 4));

// ---------------------------------------------------------------- material

/** What was taken and lost, by piece type. Turns into words once equal pieces cancel out. */
class Ledger {
  constructor() { this.got = new Int8Array(7); this.lost = new Int8Array(7); this.promo = false; }
  take(mine, cap, promo) {
    if (cap) (mine ? this.got : this.lost)[cap]++;
    if (promo) this.promo = true;
  }
  /** Pieces left over on each side after cancelling equal ones, as type lists. */
  net() {
    const g = this.got.slice(), l = this.lost.slice();
    const cancel = (a, b) => { const n = Math.min(g[a], l[b]); g[a] -= n; l[b] -= n; };
    for (let t = P; t <= Q; t++) cancel(t, t);
    cancel(N, B); cancel(B, N);
    const list = (x) => { const o = []; for (let t = Q; t >= P; t--) for (let i = 0; i < x[t]; i++) o.push(t); return o; };
    return [list(g), list(l)];
  }
  /** "a knight", "a rook for a bishop", "two pawns" ... or "material" */
  words() {
    if (this.promo) return 'material';
    const [g, l] = this.net();
    if (g.length === 1 && !l.length) return `a ${NAME[g[0]]}`;
    if (g.length === 1 && l.length === 1) return `a ${NAME[g[0]]} for a ${NAME[l[0]]}`;
    if (g.length === 2 && !l.length) {
      if (g[0] === g[1]) return `two ${NAME[g[0]]}s`;
      if (g[1] !== P && g[0] < R) return 'two pieces';
    }
    return 'material';
  }
}

const promoGain = (promo) => (promo ? VAL[promo] - VAL[P] : 0);

/** The most `side` can win with one run of captures, not counting the one on `skip`. Fills `map` (128 long) with the gain per square when given. */
function gains(p, side, map, skip = -1) {
  let best = 0;
  const b = p.b;
  for (let s = 0; s < 120; s++) {
    if (s & 0x88) { s += 7; continue; }
    const t = -b[s] * side;
    if (t <= 0 || t === K || s === skip) continue;
    const g = exchange(p, s, side);
    if (map) map[s] = g;
    if (g > best) best = g;
  }
  return best;
}

/**
 * Walk a line and note the material after every single move, from the view of `side`, who moves first.
 * `down` is a piece type `side` has just lost (for a move that takes back).
 */
function walk(p, line, side, down) {
  const ev = [], bal = [], undo = [];
  let cur = -VAL[down];
  for (let i = 0; i < line.length && i < 40; i++) {
    const m = readMove(p, line[i]);
    if (m < 0) break;
    const u = make(p, mvFrom(m), mvTo(m), mvPromo(m)), mine = !(i & 1);
    undo.push(u);
    const g = VAL[abs(u.cap)] + promoGain(mvPromo(m));
    cur += mine ? g : -g;
    ev.push({ mine, cap: abs(u.cap), promo: mvPromo(m), to: u.to });
    bal.push(cur);
  }
  // Lines are often cut in the middle of a trade. Settle that with simple captures for whoever moves next.
  let low = cur, high = cur;
  if (undo.length) {
    if (p.turn === side) high += gains(p, side); else low -= gains(p, -side);
  }
  for (let i = undo.length - 1; i >= 0; i--) unmake(p, undo[i]);
  return { ev, bal, low, high, down, n: bal.length };
}

/** First own move after which material stays at least a pawn up for the rest of the line. sign -1 looks at losses. */
function secured(w, sign = 1) {
  let min = sign > 0 ? w.low : -w.high, at = w.n - 1, hit = null;
  for (let i = w.n - 1; i >= 0; i--) {
    const v = w.bal[i] * sign;
    if (v < min || (v === min && i < at)) { min = v; at = i; }
    if (min < 100) break;
    if ((i & 1) === (sign > 0 ? 0 : 1)) hit = { i, gain: min, at, no: (i >> 1) + 1 };
  }
  if (!hit) return null;
  const led = new Ledger();
  if (w.down) led.lost[w.down] = 1;
  for (let i = 0; i <= hit.at; i++) led.take(w.ev[i].mine, w.ev[i].cap, w.ev[i].promo);
  if (sign < 0) { const g = led.got; led.got = led.lost; led.lost = g; }
  const exact = w.bal[hit.at] * sign === hit.gain;
  hit.words = exact ? led.words() : 'material';
  const e = w.ev[hit.i];
  hit.queens = e.promo === Q && hit.gain >= VAL[Q] - VAL[P];
  return hit;
}

/** Best run of captures on one square after a capture there. */
function tradeOn(p, u, promo, side) {
  const led = new Ledger(), undo = [];
  led.take(true, abs(u.cap), promo);
  let net = VAL[abs(u.cap)] + promoGain(promo), who = -side;
  for (;;) {
    const f = cheapestCapturer(p, u.to, who);
    if (f < 0 || captureValue(p, f, u.to, who) <= 0) break;
    const pr = abs(p.b[f]) === P && relRank(u.to, who) === 7 ? Q : 0;
    const x = make(p, f, u.to, pr);
    undo.push(x);
    led.take(who === side, abs(x.cap), pr);
    net += (VAL[abs(x.cap)] + promoGain(pr)) * (who === side ? 1 : -1);
    who = -who;
  }
  for (let i = undo.length - 1; i >= 0; i--) unmake(p, undo[i]);
  return { led, net, n: undo.length };
}

/** The same, but following what the given line really plays on that square. */
function tradeInLine(w) {
  const led = new Ledger(), to = w.ev[0].to;
  let net = 0, i = 0;
  for (; i < w.n && w.ev[i].to === to && w.ev[i].cap; i++) {
    const e = w.ev[i], g = VAL[e.cap] + promoGain(e.promo);
    led.take(e.mine, e.cap, e.promo);
    net += e.mine ? g : -g;
  }
  return { led, net, n: i - 1 };
}

function tradeWords({ led, net, n }) {
  if (!n || led.promo) return null;
  const g = [], l = [];
  for (let t = Q; t >= P; t--) { for (let i = 0; i < led.got[t]; i++) g.push(t); for (let i = 0; i < led.lost[t]; i++) l.push(t); }
  if (g.length === 1 && l.length === 1) {
    if (g[0] === l[0]) return `trades ${NAME[g[0]]}s`;
    if (net === 0) return `trades ${NAME[l[0]]} for ${NAME[g[0]]}`;
    return net < 0 ? `gives ${NAME[l[0]]} for ${NAME[g[0]]}` : null;
  }
  if (net === 0) return 'trades pieces';
  return net < 0 ? 'gives up material' : null;
}

// ---------------------------------------------------------------- patterns

/** The piece on `s` cannot be taken without loss for the other side, not even in an equal trade. */
function solid(p, s, side) {
  const f = cheapestCapturer(p, s, -side);
  return f < 0 || captureValue(p, f, s, -side) < 0;
}

const TMP = [];
/** Pieces (not pawns) and the king that the piece on `s` attacks for real. */
function forkTargets(p, s, side) {
  const list = attacksFrom(p.b, s, TMP).slice(), out = [];
  let n = 0;
  for (const q of list) if (p.b[q] * side < -P) n++;
  if (n < 2) return out;
  for (const q of list) {
    const t = -p.b[q] * side;
    if (t === K) out.push(K);
    else if (t > P && legalCapture(p, s, q, side) && captureValue(p, s, q, side) > 0) out.push(t);
  }
  if (out.length < 2 || !solid(p, s, side)) return [];
  return out.sort((a, b) => b - a);
}

/** Can `side` fork with a pawn, knight or bishop move right now? */
function canFork(p, side) {
  const moves = [];
  for (let s = 0; s < 120; s++) {
    if (s & 0x88) { s += 7; continue; }
    const t = p.b[s] * side;
    if (t < P || t > B) continue;
    moves.length = 0;
    genFrom(p, s, moves);
    for (const m of moves) {
      if (mvPromo(m)) continue;
      const u = make(p, s, mvTo(m));
      const yes = forkTargets(p, u.to, side).length > 1 && !inCheck(p, side);
      unmake(p, u);
      if (yes) return true;
    }
  }
  return false;
}

/** Does `side` have a mate in one if it moves now? */
function mateInOne(p, side) {
  const king = kingOf(p, -side), moves = [];
  for (let s = 0; s < 120; s++) {
    if (s & 0x88) { s += 7; continue; }
    if (p.b[s] * side <= 0) continue;
    moves.length = 0;
    genFrom(p, s, moves);
    for (const m of moves) {
      const u = make(p, s, mvTo(m), mvPromo(m));
      const yes = attacked(p.b, king, side) && !inCheck(p, side) && !hasLegal(p, -side);
      unmake(p, u);
      if (yes) return true;
    }
  }
  return false;
}

/** Could `side` make a queen next move and come out ahead? */
function canQueen(p, side) {
  const b = p.b;
  for (let f = 0; f < 8; f++) {
    const s = (side > 0 ? 96 : 16) + f;
    if (b[s] !== side) continue;
    for (let k = -1; k <= 1; k++) {
      const c = s + 16 * side + k;
      if ((c & 0x88) || (k ? b[c] * side >= 0 : b[c])) continue;
      const u = make(p, s, c, Q);
      const ok = !inCheck(p, side) && VAL[abs(u.cap)] + promoGain(Q) - exchange(p, c, -side) > 0;
      unmake(p, u);
      if (ok) return true;
    }
  }
  return false;
}

/** Squares of own knights, bishops and rooks that are pinned to the king or, by a cheaper piece, to the queen. */
function pinned(p, side) {
  const b = p.b, out = [];
  for (let s = 0; s < 120; s++) {
    if (s & 0x88) { s += 7; continue; }
    const t = b[s] * side;
    if (t !== K && t !== Q) continue;
    for (let i = 0; i < 8; i++) {
      const d = K_DIRS[i];
      let c = s + d;
      while (!(c & 0x88) && !b[c]) c += d;
      if (c & 0x88) continue;
      const x = b[c] * side;
      if (x < N || x > R) continue;
      const first = c;
      c += d;
      while (!(c & 0x88) && !b[c]) c += d;
      if (c & 0x88) continue;
      const y = -b[c] * side;
      if (y === (i < 4 ? R : B) || (y === Q && t === K)) out.push(first);
    }
  }
  return out;
}

/** What a rook, bishop or queen on `s` pins or lines up, looking through the first piece it hits. */
function throughRays(p, s, side) {
  const b = p.b, t = b[s] * side, out = [];
  if (t < B || t > Q) return out;
  for (let i = t === B ? 4 : 0, e = t === R ? 4 : 8; i < e; i++) {
    const d = K_DIRS[i];
    let c = s + d;
    while (!(c & 0x88) && !b[c]) c += d;
    if ((c & 0x88) || b[c] * side > 0) continue;
    const front = c;
    c += d;
    while (!(c & 0x88) && !b[c]) c += d;
    if ((c & 0x88) || b[c] * side > 0) continue;
    out.push({ front, back: c, x: -b[front] * side, y: -b[c] * side, d });
  }
  return out;
}

/** No enemy pawn can stop or take this pawn on its way. */
function passed(b, s, side) {
  for (let c = s + 16 * side; !(c & 0x88); c += 16 * side) {
    for (let k = -1; k <= 1; k++) if (!((c + k) & 0x88) && b[c + k] === -side) return false;
  }
  return true;
}

function pawnsOnFile(b, f, side = 0) {
  let n = 0;
  for (let r = 1; r < 7; r++) { const x = b[r * 16 + f]; if (abs(x) === P && (!side || x === side)) n++; }
  return n;
}

function endgame(b) {
  let sum = 0;
  for (let s = 0; s < 120; s++) {
    if (s & 0x88) { s += 7; continue; }
    const t = abs(b[s]);
    if (t === Q) return false;
    if (t > P && t < K) sum += VAL[t];
  }
  return sum <= 2600;
}

/** How exposed the king is: attacked squares next to it, plus open lines from bishops, rooks and queens. */
function danger(p, side) {
  const k = kingOf(p, side), b = p.b;
  let n = 0;
  for (let i = 0; i < 8; i++) {
    const c = k + K_DIRS[i];
    if (c & 0x88) continue;
    if (attacked(b, c, -side)) n += 2;
    if (b[c] !== side) n++;
  }
  return n;
}

/** Squares off its first row that the king could step to. */
function flights(p, side) {
  const k = kingOf(p, side);
  let n = 0;
  for (let i = 0; i < 8; i++) {
    const c = k + K_DIRS[i];
    if (!(c & 0x88) && relRank(c, side) > 0 && p.b[c] * side <= 0 && !attacked(p.b, c, -side)) n++;
  }
  return n;
}

/** Squares the piece can really use: not own pieces and not covered by enemy pawns. */
function freedom(b, s, side) {
  let n = 0;
  for (const c of attacksFrom(b, s, TMP)) {
    if (b[c] * side > 0) continue;
    const a = c + 16 * side;
    if (!((a - 1) & 0x88) && b[a - 1] === -side) continue;
    if (!((a + 1) & 0x88) && b[a + 1] === -side) continue;
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- the position before the move, shared by all moves

let cache = null;
function before(fen) {
  if (cache && cache.fen === fen) return cache;
  const p = parseFen(fen), me = p.turn;
  const c = { fen, p, me, checked: inCheck(p, me), hangMe: new Int16Array(128), hangOpp: new Int16Array(128), end: endgame(p.b) };
  if (!c.checked) gains(p, -me, c.hangMe);
  gains(p, me, c.hangOpp);
  c.lazy = {};
  cache = c;
  return c;
}
const lazy = (c, key, f) => (key in c.lazy ? c.lazy[key] : (c.lazy[key] = f()));

function lineOf(x) {
  if (!x) return null;
  if (Array.isArray(x)) return { pv: x };
  return x;
}

/** If the move takes back a piece just lost on that square, which type was lost. */
function justLost(prevFen, to, side) {
  if (!prevFen) return 0;
  const x = parseFen(prevFen).b[to] * side;
  return x > 0 ? x : 0;
}

const CENTRE = new Set([0x33, 0x34, 0x43, 0x44]);

/**
 * Every true reason found for a move, best first.
 * @param {string} fen
 * @param {string} uci
 * @param {object} [ctx] all fields optional
 * @param {string[]} [ctx.pv] best line. May start with the move itself or with the reply
 * @param {number} [ctx.cp] score after the move, from the mover's side
 * @param {number} [ctx.mate] mate in n, positive when the mover mates
 * @param {number} [ctx.bestCp] score of the best move here, from the mover's side
 * @param {string[]|{pv?:string[],mate?:number}} [ctx.threat] what the other side would play if the mover passed (also read from ctx.threatsBefore). mate is positive when the other side mates
 * @param {string} [ctx.prevFen] the position before the other side's last move, so a take-back is not called a win
 * @param {number} [limit]
 * @returns {string[]}
 */
export function allReasons(fen, uci, ctx = {}, limit = 99) {
  const c = before(fen), { p, me } = c, opp = -me, b = p.b;
  const m = readMove(p, uci);
  if (m < 0) throw new Error(`illegal move ${uci} in ${fen}`);
  const out = [];
  ctx = ctx || {};
  const from = mvFrom(m), t = mvTo(m), promo = mvPromo(m);
  const type = abs(b[from]), now = promo || type;
  const down = b[t] ? justLost(ctx.prevFen, t, me) : 0;

  let w = null;
  if (ctx.pv && ctx.pv.length) {
    const line = ctx.pv[0] === uci ? ctx.pv : [uci, ...ctx.pv];
    if (line.length > 1) w = walk(p, line, me, down);
    if (w && w.n < 2) w = null;
  }

  // Facts that need the board before the move.
  const pre = {
    mate: () => !c.checked && lazy(c, 'mate', () => mateInOne(p, opp)),
    fork: () => !c.checked && lazy(c, 'fork', () => canFork(p, opp)),
    queen: () => !c.checked && lazy(c, 'queen', () => canQueen(p, opp)),
    pins: () => lazy(c, 'pins', () => pinned(p, me)),
    danger: () => lazy(c, 'danger', () => danger(p, me)),
    flights: () => lazy(c, 'flights', () => flights(p, me)),
  };
  // The lazy ones that may be needed after the move are worked out by undoing it for a moment.
  let u = null;
  const old = (f) => { unmake(p, u); const v = f(); u = make(p, from, t, promo); return v; };

  const wasHits = type >= N && type <= Q ? attacksFrom(b, from).slice() : null;
  const pinsFrom = throughRays(p, from, me);
  const freeBefore = type >= N && type <= Q ? freedom(b, from, me) : 0;
  const passedBefore = type === P && passed(b, from, me);

  u = make(p, from, t, promo);
  try {
    const add = (s) => { if (s && !out.includes(s)) out.push(s); return out.length >= limit; };
    const king = kingOf(p, opp), chk = attacked(b, king, me), cap = abs(u.cap);
    const castled = u.rf >= 0;

    // 1. The game ends, or a forced mate.
    if (!hasLegal(p, opp)) { add(chk ? 'checkmate' : 'draws by stalemate'); return out; }
    if (bare(b) && add('draws, too few pieces left')) return out;
    if (ctx.mate > 1 && add(`mate in ${ctx.mate}`)) return out;
    if (ctx.mate < 0) {
      if (add(ctx.bestCp != null && ctx.bestCp > -5000 ? 'walks into mate' : `gets mated in ${-ctx.mate}`)) return out;
    }

    const win = w && secured(w);
    const loss = w && secured(w, -1);
    if (loss && ctx.bestCp != null && ctx.cp != null && ctx.bestCp - ctx.cp >= 150) {
      if (add(`loses ${loss.words}`)) return out;
    }

    // 2. Material won right now.
    const oppBest = lazyVal(() => gains(p, opp, null, t));
    const alone = cheapestCapturer(p, t, opp) < 0;
    const trade = cap || promo ? tradeOn(p, u, promo, me) : null;
    const wonNow = win && win.i === 0;
    const suffix = chk ? ' with check' : '';
    const say = (s) => (s.length + suffix.length <= MAX_LEN ? s + suffix : s);
    if (promo) {
      const good = w ? wonNow && win.gain >= promoGain(promo) : trade.net >= promoGain(promo);
      if (good && add(say(`makes a new ${NAME[promo]}`))) return out;
    }
    if (cap || promo) {
      if (w) {
        if (wonNow) {
          const free = alone && win.words === `a ${NAME[cap]}` && !down;
          if (add(say(free ? `takes a free ${NAME[cap]}` : `wins ${win.words}`))) return out;
        }
      } else if (trade.net - VAL[down] >= 100 && oppBest() < trade.net - VAL[down]) {
        if (down) trade.led.lost[down]++;
        const words = trade.led.words();
        if (down) trade.led.lost[down]--;
        if (add(say(alone && cap && !promo && !down ? `takes a free ${NAME[cap]}` : `wins ${words}`))) return out;
      }
      if (down && add(`takes back the ${NAME[cap]}`)) return out;
    }

    // 3. Mate threats, forks and double attacks.
    const threat = lineOf(ctx.threat || ctx.threatsBefore);
    const notMated = ctx.cp != null || ctx.mate > 0;
    if (!c.checked) {
      if (threat && threat.mate > 0 && notMated) { if (add('stops mate')) return out; }
      else if ((!chk || notMated) && old(pre.mate) && !mateInOne(p, opp)) { if (add('stops mate')) return out; }
    }
    const safe = exchange(p, t, opp) === 0;
    const forks = castled ? [] : forkTargets(p, t, me);
    if (forks.length > 2 && forks[0] !== K) { if (add('forks three pieces')) return out; }
    else if (forks.length > 1) {
      const [x, y] = forks;
      if (add(x === y ? `forks two ${NAME[x]}s` : `forks ${NAME[x]} and ${NAME[y]}`)) return out;
    }
    if (!chk && mateInOne(p, me) && add('threatens mate')) return out;
    const rays = safe ? throughRays(p, t, me) : [];
    for (const r of rays) {
      // A bigger piece in front of a smaller one: when it steps away the one behind falls.
      if (r.x <= r.y || r.x < R || r.y === P) continue;
      if (pinsFrom.some((o) => o.front === r.front && o.back === r.back)) continue;
      if (r.x !== K && !(legalCapture(p, t, r.front, me) && captureValue(p, t, r.front, me) > 0)) continue;
      const x = b[r.front];
      b[r.front] = 0;
      const ok = r.x === K ? !attacked(b, r.back, opp) || VAL[r.y] > VAL[now] : captureValue(p, t, r.back, me) > 0;
      b[r.front] = x;
      if (ok && add(`lines up ${NAME[r.x]} and ${NAME[r.y]}`)) return out;
    }

    // 4. Material later in the engine's line.
    if (win && win.i > 0 && win.no <= 4 && (win.gain >= 300 || win.no === 2)) {
      if (add(later(win))) return out;
    }
    if (type === P && !promo && relRank(t, me) === 6 && safe && !chk && canQueenFrom(p, t, me) && add('threatens a new queen')) return out;

    // 5. Even trades and pieces given up.
    if (cap && !down) {
      const tw = w && w.ev[1].to === t && w.ev[1].cap ? tradeWords(tradeInLine(w)) : !wonNow && trade.net <= 0 ? tradeWords(trade) : null;
      if (tw && add(tw)) return out;
    }

    // 6. Out of check.
    if (c.checked) {
      if (type === K) { if (add('moves out of check')) return out; }
      else if (!cap && add('blocks the check')) return out;
      else if (cap && add('takes the checking piece')) return out;
    }

    // 7. Own pieces that were in danger.
    if (!c.checked && c.hangMe[from] > 0 && type !== K && safe && (!chk || !attacked(b, t, opp))) {
      if (type > P && add(`saves the ${NAME[type]}`)) return out;
    }
    if (!chk && old(pre.queen) && !canQueen(p, opp) && add('stops a new queen')) return out;
    let threatWords = null, kept = 0, keptBy = false, pawnKept = '';
    if (!c.checked && !chk) {
      for (let s = 0; s < 120; s++) {
        if (s & 0x88) { s += 7; continue; }
        if (c.hangMe[s] > 0 && s !== from && b[s] * me > 0 && s !== t && b[s] * me > kept && exchange(p, s, opp) === 0) {
          kept = b[s] * me; keptBy = hits(b, t, s);
        }
      }
    }
    if (kept) {
      const s = `${keptBy ? 'defends' : 'protects'} the ${NAME[kept]}`;
      if (kept === P) pawnKept = s; else if (add(s)) return out;
    }
    if (!chk && old(pre.fork) && !canFork(p, opp) && add('stops the fork')) return out;
    if (threat && threat.pv && threat.pv.length && w && !loss && w.low > -100 && !c.checked) {
      threatWords = old(() => threatKind(c, threat.pv, opp));
      if (threatWords && !/pawn/.test(threatWords) && add(threatWords)) return out;
    }

    // 8. New attacks on bigger things.
    let hit = 0, open = 0, pawnHit = false;
    for (let s = 0; s < 120; s++) {
      if (s & 0x88) { s += 7; continue; }
      const x = b[s] * opp;
      if (x <= 0 || x === K || c.hangOpp[s] > 0) continue;
      if (safe && hits(b, t, s) && legalCapture(p, t, s, me) && captureValue(p, t, s, me) > 0) {
        if (x === P) pawnHit = true; else if (x > hit) hit = x;
      } else if (x > P && x > open && !castled) {
        for (const a of attackersOf(b, s, me)) {
          const d = lineStep(a, s);
          if (a === t || b[a] * me < B || b[a] * me > Q || !d || lineStep(a, from) !== d || lineStep(from, s) !== d) continue;
          if (legalCapture(p, a, s, me) && captureValue(p, a, s, me) > 0) { open = x; break; }
        }
      }
    }
    if (open > hit && add(`opens fire on the ${NAME[open]}`)) return out;
    if (hit && add(`attacks the ${NAME[hit]}`)) return out;
    if (open && add(`opens fire on the ${NAME[open]}`)) return out;
    for (const r of rays) {
      if (r.x === P || r.x >= r.y || (r.y !== K && VAL[r.y] <= VAL[now])) continue;
      if (r.y !== K && r.y !== Q && r.y !== R) continue;
      if (pinsFrom.some((o) => o.front === r.front && o.back === r.back)) continue;
      if (add(`pins the ${NAME[r.x]}`)) return out;
    }
    if (!castled && !chk && type !== P && type !== K && !cap) {
      const s = attacksFrom(b, t).find((q) => b[q] === -b[t] && legalCapture(p, q, t, opp) && captureValue(p, q, t, opp) === 0);
      if (s !== undefined && add(`offers to trade ${NAME[now]}s`)) return out;
    }

    // 9. Gives something up, or a plain check.
    if (!safe && !cap && now > P && exchange(p, t, opp) >= 200 && add(`offers a ${NAME[now]}`)) return out;
    if (chk) {
      const n = attackersOf(b, king, me).length;
      if (add(n > 1 ? 'double check' : castled || hits(b, t, king) ? 'gives check' : 'uncovers a check')) return out;
    }
    if (cap && add(`takes a ${NAME[cap]}`)) return out;
    if (promo && add(`makes a new ${NAME[promo]}`)) return out;

    // 10. Quiet moves.
    if (castled && add(old(pre.danger) > danger(p, me) ? 'castles, safer king' : 'castles')) return out;
    if (pawnKept && add(pawnKept)) return out;
    if (type === P && c.hangMe[from] > 0 && safe && add('saves the pawn')) return out;
    if (type === P && !promo && safe && passed(b, t, me)) {
      if (!passedBefore && add('makes a passed pawn')) return out;
      if (passedBefore && (c.end || relRank(t, me) >= 4) && add('pushes a passed pawn')) return out;
    }
    const front = t + 16 * me;
    if (type !== P && !(front & 0x88) && b[front] === opp && passed(b, front, opp) && relRank(front, opp) >= 3 && safe && add('blocks a passed pawn')) return out;
    const pins = old(pre.pins);
    if (pins.length && !pins.includes(from) && !chk) {
      const still = pinned(p, me);
      if (pins.some((s) => b[s] * me > 0 && !still.includes(s)) && add('breaks the pin')) return out;
    }

    const home = me > 0 ? 0 : 112;
    if (!castled && type !== K && type !== R && readyToCastle(p, me, home, from) && add('gets ready to castle')) return out;
    if (!c.end) {
      if ((type === N && (from === home + 1 || from === home + 6)) || (type === B && (from === home + 2 || from === home + 5)) || (type === Q && from === home + 3)) {
        if (relRank(t, me) > 0 && safe && add(`brings out the ${NAME[type]}`)) return out;
      }
      if (type === P) {
        if (CENTRE.has(t) && add('claims the centre')) return out;
        const f = t & 7, r = relRank(t, me);
        if (r === 3 && (f === 2 || f === 5) && add('fights for the centre')) return out;
        if (r === 2 && f >= 2 && f <= 5 && add('supports the centre')) return out;
      }
    }
    if (threatWords && add(threatWords)) return out;
    if (win && win.i > 0 && win.no <= 4 && add(later(win))) return out;
    if (pawnHit && add('attacks a pawn')) return out;

    if (type === R && safe) {
      const f = t & 7, g = from & 7;
      if (f !== g && !pawnsOnFile(b, f) && pawnsOnFile(b, g) && add('rook to an open file')) return out;
      if (relRank(t, me) === 6 && relRank(from, me) !== 6 && add('rook into their camp')) return out;
      const other = attacksFrom(b, t).find((q) => b[q] === R * me && (q & 7) === f);
      if (other !== undefined && (from & 7) !== f && add('lines up both rooks')) return out;
      if (f !== g && !pawnsOnFile(b, f, me) && pawnsOnFile(b, g, me) && add('clearer file for the rook')) return out;
    }
    if (type === K && !castled) {
      if (c.end) {
        const near = attacksFrom(b, t).some((q) => b[q] === me && !hits(b, from, q) && lineDist(from, q) > 1 && passed(b, q, me));
        if (near && add('king helps the pawn')) return out;
        if (centreDist(t) < centreDist(from) && add('king heads to the centre')) return out;
      }
      if (old(pre.danger) > danger(p, me) && add('makes the king safer')) return out;
    }
    if (type > P && type < K && !c.end && safe) {
      let gain = 0;
      const nowHits = attacksFrom(b, t);
      for (let i = 0; i < 8; i++) {
        const s = king + K_DIRS[i];
        if (s & 0x88) continue;
        if (nowHits.includes(s)) gain++;
        if (wasHits.includes(s)) gain--;
      }
      if (gain >= 2 && add('aims at their king')) return out;
    }
    if (type > P && type < K && CENTRE.has(t) && !CENTRE.has(from) && safe && add(`${NAME[type]} to the centre`)) return out;
    if (type === P && relRank(t, me) === 2 && relRank(kingOf(p, me), me) === 0 && lineDist(from, kingOf(p, me)) === 1) {
      const file = kingOf(p, me) & 7;
      if (file !== 3 && file !== 4 && !old(pre.flights) && flights(p, me) && add('gives the king room')) return out;
    }
    if (!castled) {
      const line = opened(b, from, t, me);
      if (line && add(`opens up the ${NAME[line]}`)) return out;
    }
    if (type === P) {
      for (let k = -1; k <= 1; k += 2) {
        const s = front + k;
        if ((s & 0x88) || b[s] || hits2(b, s, me, t)) continue;
        const v = attackersOf(b, s, opp).map((q) => abs(b[q])).filter((x) => x === N || x === B);
        if (v.length && relRank(s, me) >= 3 && add(`keeps their ${NAME[v[0]]} out`)) return out;
      }
    }

    // 11. Smaller touches by the moved piece.
    if (safe && type !== K && !castled) {
      let press = 0, back = 0;
      for (const s of attacksFrom(b, t)) {
        const x = b[s] * me;
        if (!x || (wasHits && wasHits.includes(s))) continue;
        if (x < 0 && x !== -K && -x > press && !c.hangOpp[s] && legalCapture(p, t, s, me)) press = -x;
        if (x > 0 && x !== K && x > back && attacked(b, s, opp)) back = x;
      }
      if (back && add(`backs up the ${NAME[back]}`)) return out;
      if (press && add(`puts pressure on a ${NAME[press]}`)) return out;
    }
    if (type > P && type < K && freedom(b, t, me) >= freeBefore + 2 && safe && add(`better square for the ${NAME[type]}`)) return out;
    if (type === P && relRank(t, me) >= 3 && safe && add('gains space')) return out;

    if (type === P && !promo && !safe && !cap && add('offers a pawn')) return out;

    // 12. Nothing special.
    if (out.length) return out;
    if (!chk && safe && oppBest() === 0 && !canQueen(p, opp)) add('solid move');
    else if (type === K) add('moves the king');
    else add('quiet move');
    return out;
  } finally {
    unmake(p, u);
  }
}

/** One short plain reason for a move, never empty. Arguments as in allReasons. */
export function reasonFor(fen, uci, ctx) {
  return allReasons(fen, uci, ctx, 1)[0];
}

// ---------------------------------------------------------------- small helpers

const later = (win) => {
  const s = win.queens ? 'makes a new queen' : `wins ${win.words}`, n = ` in ${win.no}`;
  return (s.length + n.length <= MAX_LEN ? s : s.replace(/ a /g, ' ')) + n;
};
function lazyVal(f) { let v, done = false; return () => { if (!done) { v = f(); done = true; } return v; }; }
const lineDist = (a, z) => Math.max(abs((a & 7) - (z & 7)), abs((a >> 4) - (z >> 4)));
const centreDist = (s) => abs((s & 7) - 3.5) + abs((s >> 4) - 3.5);

/** Only kings, or kings and one knight or bishop. */
function bare(b) {
  let n = 0;
  for (let s = 0; s < 120; s++) {
    if (s & 0x88) { s += 7; continue; }
    const t = abs(b[s]);
    if (!t || t === K) continue;
    if (t === P || t > B || ++n > 1) return false;
  }
  return true;
}

/** Is `s` covered by a pawn of `side` other than the one on `not`? */
function hits2(b, s, side, not) {
  for (let k = -1; k <= 1; k += 2) {
    const c = s - 16 * side + k;
    if (!(c & 0x88) && c !== not && b[c] === side) return true;
  }
  return false;
}

function canQueenFrom(p, s, side) {
  const c = s + 16 * side;
  if (p.b[c]) return false;
  const u = make(p, s, c, Q);
  const ok = !inCheck(p, side) && promoGain(Q) - exchange(p, c, -side) > 0;
  unmake(p, u);
  return ok;
}

/** The moved piece left the last square between king and rook, and castling is still allowed. */
function readyToCastle(p, side, home, from) {
  const b = p.b, rights = side > 0 ? p.castle & 3 : p.castle >> 2;
  if ((rights & 1) && (from === home + 5 || from === home + 6) && !b[home + 5] && !b[home + 6]) {
    if (!attacked(b, home + 4, -side) && !attacked(b, home + 5, -side) && !attacked(b, home + 6, -side)) return true;
  }
  if ((rights & 2) && from >= home + 1 && from <= home + 3 && !b[home + 1] && !b[home + 2] && !b[home + 3]) {
    if (!attacked(b, home + 4, -side) && !attacked(b, home + 3, -side) && !attacked(b, home + 2, -side)) return true;
  }
  return false;
}

/** Best own line piece that sees at least two more squares because `from` is empty now. */
function opened(b, from, t, side) {
  let best = 0;
  for (let i = 0; i < 8; i++) {
    const d = K_DIRS[i];
    let s = from - d;
    while (!(s & 0x88) && !b[s]) s -= d;
    if ((s & 0x88) || s === t) continue;
    const x = b[s] * side;
    if (x !== Q && x !== (i < 4 ? R : B)) continue;
    let n = 0;
    for (let c = from; !(c & 0x88); c += d) { if (b[c] * side > 0) break; n++; if (b[c]) break; }
    if (n >= 2 && (best === 0 || x < best)) best = x;
  }
  return best;
}

/** What the other side's best line (if the mover passed) was after. Board is before the move. */
function threatKind(c, pv, opp) {
  const { p } = c, turn = p.turn, ep = p.ep;
  p.turn = opp; p.ep = -1;
  try {
    const w = walk(p, pv, opp, 0);
    if (!w.n) return null;
    const s = secured(w);
    if (!s || s.no > 3) return null;
    const m = readMove(p, pv[0]), u = make(p, mvFrom(m), mvTo(m), mvPromo(m));
    const fork = forkTargets(p, u.to, opp).length > 1;
    unmake(p, u);
    if (fork) return 'stops the fork';
    return /^a \w+$/.test(s.words) ? `avoids losing ${s.words}` : 'stops the threat';
  } finally { p.turn = turn; p.ep = ep; }
}
