// One or two plain sentences about a move, for the bottom of the screen. Pure rules, no DOM, no network.
// "You" is always the side that makes the move. Every claim is checked on the board or read off the engine line.
import { Chess } from '../core/chess.js';
import {
  sqOf, colorOf, other, kind, val, raysFor, parseFen, hits, attackers, kingSq, inCheck, play,
  gainOn, exchange, moves, hasMove, material,
} from './board.js';

const MAX = 160;
const NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const NUM = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const name = (p) => NAME[kind(p)];
const sq = (s) => String.fromCharCode(97 + (s & 7)) + (8 - (s >> 3));
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const num = (x) => (Number.isFinite(x) ? x : null);
const uciOf = (m) => (typeof m === 'string' ? m : (m && m.uci) || '');
const lastRow = (s) => s < 8 || s > 55;
const and = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h ^ (h >>> 13)) >>> 0;
}

export function explainMove(fen, uci, ctx) {
  try {
    const x = look(fen, uci, ctx || {});
    if (!x) return '';
    const first = what(x);
    for (const why of reasons(x, first)) {
      if (why && first.text.length + why.length + 1 <= MAX) return `${first.text} ${why}`;
    }
    return first.text;
  } catch {
    return '';
  }
}

// ---------- facts about the move ----------

function look(fen, uci, ctx) {
  const { b, turn: me, ep } = parseFen(fen);
  const from = sqOf(uci), to = sqOf(uci.slice(2, 4)), promo = uci[4], p = b[from], foe = other(me);
  if (!p || colorOf(p) !== me) return null;
  let game = null;
  try { game = new Chess(fen); } catch { /* a position chess.js does not accept, go on without the line */ }
  if (game) try { step(game, uci); } catch { return null; }

  const k = kind(p), n = play(b, from, to, promo);
  if (inCheck(n, me)) return null;
  const isEp = k === 'p' && !b[to] && (from & 7) !== (to & 7) && to === ep;
  const x = {
    b, n, me, foe, from, to, k, p, promo, ctx, game, isEp,
    castling: fen.split(' ')[2] || '-', clock: fen.split(' ')[4],
    cp: num(ctx.cp), mate: num(ctx.mate),
    taken: isEp ? (me === 'w' ? 'p' : 'P') : b[to],
    takenAt: isEp ? (from & 56) | (to & 7) : to,
    ep: k === 'p' && Math.abs(from - to) === 16 ? (from + to) / 2 : -1,
    check: inCheck(n, foe), wasInCheck: inCheck(b, me),
  };
  const last = uciOf(ctx.lastMove);
  x.lastTo = /^[a-h][1-8][a-h][1-8]/.test(last) ? sqOf(last.slice(2, 4)) : -1;
  x.lastSide = last[0] !== last[2];
  const seed = hash(`${fen} ${uci}`);
  let turn = 0;
  x.pick = (...list) => list[(seed >>> (3 * turn++ % 24)) % list.length];
  // "the knight", or "the knight from b1" when another one could go to the same square.
  const twin = attackers(b, to, me).some((s) => s !== from && b[s] === p && (k !== 'p' || x.taken));
  x.mine = `your ${NAME[k]}${twin ? ` from ${sq(from)}` : ''}`;
  x.bare = `${NAME[k]}${twin ? ` from ${sq(from)}` : ''}`;
  x.over = !hasMove(n, foe, x.ep);
  if (x.over) return x;

  x.risk = gainOn(n, to, foe);
  x.takers = legalAttackers(n, to, foe);
  x.trap = x.risk > 0 ? poisoned(x) : '';
  x.safe = !x.risk || !!x.trap;
  x.replies = replies(x);
  x.foeMate = mateMove(n, foe, x.ep);
  x.line = readLine(x);
  x.sum = x.line ? settle(x) : null;
  x.fresh = newTargets(x);
  return x;
}

const step = (game, u) => game.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
const legalAttackers = (b, s, c) => attackers(b, s, c).filter((a) => !inCheck(play(b, a, s), c));

function replies(x) {
  const out = [];
  for (const [f, t] of moves(x.n, x.foe, x.ep)) {
    const a = play(x.n, f, t);
    if (!inCheck(a, x.foe)) out.push([f, t, a]);
  }
  return out;
}
const mayCastle = (x) => !x.check && (x.foe === 'w' ? /[KQ]/ : /[kq]/).test(x.castling);

// First move of side c that mates at once, or null.
function mateMove(b, c, ep = -1) {
  const foe = other(c), king = kingSq(b, foe);
  if (king < 0) return null;
  for (const [f, t] of moves(b, c, ep)) {
    if (t === king) continue;
    const n = play(b, f, t);
    const e = kind(b[f]) === 'p' && Math.abs(f - t) === 16 ? (f + t) / 2 : -1;
    if (inCheck(n, foe) && !inCheck(n, c) && !hasMove(n, foe, e)) return [f, t];
  }
  return null;
}

// The piece could be taken, but every way to take it loses more. Returns the reason, or ''.
function poisoned(x) {
  let why = '';
  for (const a of x.takers) {
    const after = play(x.n, a, x.to), lost = val(x.n[x.to]);
    const m = mateMove(after, x.me);
    if (m) { why ||= `that would allow mate on ${sq(m[1])}`; continue; }
    if (inCheck(after, x.me)) return '';
    let best = 0, at = -1;
    for (let s = 0; s < 64; s++) {
      if (!after[s] || colorOf(after[s]) === x.me || kind(after[s]) === 'k') continue;
      const g = gainOn(after, s, x.me);
      if (g > best) { best = g; at = s; }
    }
    if (best <= lost || at === x.to) return '';
    why ||= `they would lose the ${name(after[at])} on ${sq(at)}`;
  }
  return why;
}

// Plays the engine line with chess.js. Each step keeps the board before and after it.
function readLine(x) {
  const pv = x.ctx.pv;
  if (!x.game || !Array.isArray(pv) || pv[0] !== sq(x.from) + sq(x.to) + (x.promo || '')) return null;
  const list = [{ me: true, from: x.from, to: x.to, p: x.p, taken: x.taken, before: x.b, after: x.n, promo: x.promo }];
  let cur = x.n;
  const most = x.mate > 1 ? Math.min(9, 2 * x.mate - 1) : 6;
  for (const u of pv.slice(1, most)) {
    let m;
    try { m = step(x.game, u); } catch { break; }
    const from = sqOf(m.from), to = sqOf(m.to), after = play(cur, from, to, m.promotion);
    list.push({
      me: m.color === x.me, from, to, p: cur[from], before: cur, after, promo: m.promotion, castle: /[kq]/.test(m.flags),
      taken: m.captured ? (m.color === 'w' ? m.captured : m.captured.toUpperCase()) : '',
      check: m.san.endsWith('+'), mate: m.san.endsWith('#'),
    });
    cur = after;
  }
  return list.length > 1 ? list : null;
}

// Material at the end of the line, with captures that are still hanging counted against you.
function settle(x) {
  const end = x.line[x.line.length - 1], start = material(x.b, x.me);
  let now = material(end.after, x.me), open = 0, last = end.after;
  if (!end.me && end.taken && gainOn(last, end.to, x.me)) { // play your recapture too
    const a = legalAttackers(last, end.to, x.me).sort((p, q) => val(last[p]) - val(last[q]))[0];
    last = play(last, a, end.to);
    now = material(last, x.me);
  }
  if (end.me || end.taken || x.cp === null) open = (worst(last, x.me, x.foe, 1) || { g: 0 }).g;
  now -= open;
  // What you could still win back when it is your turn at the end of the line.
  let more = 0;
  if (!end.me && last === end.after) for (let s = 0; s < 64; s++) if (last[s] && colorOf(last[s]) === x.foe && kind(last[s]) !== 'k') more = Math.max(more, gainOn(last, s, x.me));
  // The line is short. When the score does not agree with a gain, something is still to come, so do not claim it.
  if (now > start && x.cp !== null && x.cp < now * 60 - 30) return null;
  const known = material(last, x.me) === now, tookBack = x.line.filter((l) => !l.me && l.taken).length;
  return { gain: now - start, high: now - start + more, balance: now, words: known ? exact(x.b, last, x.me, x.line) : 'material', foeTook: tookBack };
}
function exact(a, z, me, line) {
  if (line.some((l) => l.promo)) return 'material';
  const count = (b, c) => {
    const o = { p: 0, m: 0, r: 0, q: 0 }, last = {};
    for (const q of b) if (q && kind(q) !== 'k' && colorOf(q) === c) { const k = kind(q); o[k === 'n' || k === 'b' ? 'm' : k]++; last[k] = 1; }
    return o;
  };
  const foe = other(me), a1 = count(a, me), z1 = count(z, me), a2 = count(a, foe), z2 = count(z, foe);
  const won = [], lost = [], W = { q: 'queen', r: 'rook', m: 'piece', p: 'pawn' };
  for (const k of ['q', 'r', 'm', 'p']) {
    const d = (a2[k] - z2[k]) - (a1[k] - z1[k]);
    if (d) (d > 0 ? won : lost).push([Math.abs(d), W[k]]);
  }
  const say = ([c, w]) => (c === 1 ? `a ${w}` : `${NUM[c]} ${w}s`);
  if (!won.length || won.length > 2 || lost.length > 1) return 'material';
  return and(won.map(say)) + (lost.length ? ` for ${say(lost[0])}` : '');
}

// Enemy pieces you could win next that you could not win before the move, best first.
function newTargets(x) {
  const out = [];
  for (let s = 0; s < 64; s++) {
    if (!x.n[s] || colorOf(x.n[s]) === x.me || kind(x.n[s]) === 'k') continue;
    const g = gainOn(x.n, s, x.me);
    if (g > 0 && g > gainOn(x.b, s, x.me)) {
      const by = legalAttackers(x.n, s, x.me);
      out.push({ s, g, by: by.includes(x.to) ? x.to : by.sort((a, c) => val(x.n[a]) - val(x.n[c]))[0] });
    }
  }
  return out.sort((a, c) => c.g - a.g || val(x.n[c.s]) - val(x.n[a.s]));
}
// Loss next turn on each of your squares.
function worst(b, me, foe, min) {
  let at = -1, v = min - 1;
  for (let s = 0; s < 64; s++) {
    if (!b[s] || colorOf(b[s]) !== me || kind(b[s]) === 'k') continue;
    const g = gainOn(b, s, foe);
    if (g > v) { v = g; at = s; }
  }
  return at < 0 ? null : { s: at, g: v };
}

// ---------- first sentence, what the move does ----------

const on = (b, s) => `${name(b[s])} on ${sq(s)}`;
const say = (key, text, more = {}) => ({ key, text, ...more });

function what(x) {
  const { b, n, me, foe, from, to, k, pick, check } = x, at = sq(to), Mine = cap(x.mine), T = `the ${x.bare}`;
  if (x.over) {
    if (!check) return say('draw', `${Mine} to ${at} ends the game in a draw because they have no legal move.`);
    const by = attackers(n, kingSq(n, foe), me);
    if (x.promo) return say('mate', `The pawn becomes a ${NAME[x.promo]} on ${at} and it is checkmate. The king cannot get away.`);
    if (!by.includes(to)) return say('mate', `${Mine} goes to ${at} and the ${on(n, by[0])} gives checkmate. The king has no way out.`);
    return say('mate', pick(`${Mine} on ${at} gives checkmate. The king has no way out.`,
      `This is checkmate. ${Mine} on ${at} gives check and the king cannot escape.`,
      `${Mine} goes to ${at} and it is checkmate. Nothing can stop the check.`));
  }
  if (k === 'p' && lastRow(to)) {
    return say('queen', `Your pawn ${x.taken ? `takes the ${name(x.taken)} and ` : ''}becomes a ${NAME[x.promo || 'q']} on ${at}${check ? ' with check' : ''}.`);
  }
  if (x.taken) return capture(x);
  if (k === 'k' && Math.abs(from - to) === 2) {
    return say('castle', `You castle on the ${to > from ? 'king' : 'queen'} side${check ? ' with check' : ''}, so ${pick('the king is safer and the rook joins the game', 'the king is tucked away and the rook comes out')}.`);
  }

  const aims = n[to] ? hits(n, to).filter((s) => n[s] && colorOf(n[s]) === foe && kind(n[s]) !== 'k' && kind(n[s]) !== 'p' && exchange(n, to, s) > 0)
    .sort((a, c) => val(n[c]) - val(n[a])) : [];
  if (x.wasInCheck && k === 'k') {
    return say('escape', pick(`Your king steps out of check to ${at}.`, `Your king leaves the check and goes to ${at}.`));
  }
  if (x.wasInCheck && !check) {
    const extra = x.safe && aims.length ? ` and attacks the ${on(n, aims[0])}` : '';
    return say('escape', `${Mine} blocks the check on ${at}${extra}.`, { told: extra ? [aims[0]] : [] });
  }
  if (check) {
    const by = attackers(n, kingSq(n, foe), me);
    if (!by.includes(to)) {
      return say('check', `${Mine} moves to ${at} and the ${on(n, by[0])} gives check${x.safe && aims.length ? `, while the ${on(n, aims[0])} is attacked too` : ''}.`, { told: aims, fork: x.safe && aims.slice(0, 1) });
    }
    if (x.safe && aims.length) {
      return say('fork', pick(`${Mine} gives check on ${at} and attacks the ${on(n, aims[0])} at the same time.`,
        `This is a fork. ${Mine} on ${at} checks the king and attacks the ${on(n, aims[0])}.`), { told: aims, fork: aims.slice(0, 1) });
    }
    if (by.length > 1) return say('check', `${Mine} goes to ${at} and two of your pieces give check at once.`);
    if (!x.safe) return say('offer', `${Mine} gives check on ${at}, but it can be taken there.`);
    return say('check', pick(`${Mine} gives check on ${at}.`, `${Mine} goes to ${at} with check.`));
  }
  if (x.safe && aims.length > 1) {
    const two = aims.slice(0, 2);
    return say('fork', pick(`${Mine} goes to ${at} and attacks the ${on(n, two[0])} and the ${on(n, two[1])} at the same time.`,
      `This is a fork. ${Mine} on ${at} attacks the ${on(n, two[0])} and the ${on(n, two[1])}.`), { told: aims, fork: two });
  }

  const mateBefore = mateMove(b, foe);
  if (mateBefore && !x.foeMate) {
    return say('stop', pick(`${Mine} to ${at} stops the ${name(b[mateBefore[0]])} from giving mate on ${sq(mateBefore[1])}.`,
      `They were threatening mate on ${sq(mateBefore[1])}, and ${T} to ${at} stops it.`));
  }
  // A piece of yours that could be won before the move and is fine now.
  let saved = -1, loss = 0;
  for (let s = 0; s < 64; s++) {
    if (!b[s] || colorOf(b[s]) !== me || kind(b[s]) === 'k') continue;
    const g = gainOn(b, s, foe);
    if (g > loss && (s === from ? x.safe : g > gainOn(n, s, foe) && gainOn(n, s, foe) === 0)) { saved = s; loss = g; }
  }
  if (saved >= 0 && (loss >= 2 || kind(b[saved]) === 'p')) {
    const by = legalAttackers(b, saved, foe).sort((a, c) => val(b[a]) - val(b[c]))[0];
    if (loss >= 2 || x.lastTo === by) {
      const danger = x.lastTo === by && by >= 0 ? `The ${on(b, by)} just attacked` : '';
      const extra = x.safe && aims.length ? aims[0] : -1;
      if (saved === from) {
        return say('save', danger ? `${danger} your ${NAME[k]}, so it moves to ${at}${extra >= 0 ? ` and attacks the ${on(n, extra)}` : ''}.`
          : extra >= 0 && extra === by ? `${Mine} gets out of danger and attacks the ${on(n, extra)} back from ${at}.`
          : extra >= 0 ? `${Mine} gets away from the ${on(b, by)} and attacks the ${on(n, extra)} from ${at}.`
            : pick(`${Mine} was in danger from the ${on(b, by)}, so it moves to ${at}.`, `${Mine} gets away from the ${on(b, by)} and is safe on ${at}.`),
        { told: extra >= 0 ? [extra] : [] });
      }
      const guards = hits(n, to).includes(saved);
      if (danger) return say('save', `${danger} your ${on(b, saved)}, and ${T} to ${at} ${guards ? 'defends it' : 'keeps it safe'}.`, { guard: saved });
      return say('save', guards ? pick(`${Mine} on ${at} defends the ${on(b, saved)}, which was under attack.`, `${Mine} goes to ${at} to defend your ${on(b, saved)}.`)
        : `${Mine} to ${at} keeps your ${on(b, saved)} safe from the ${on(b, by)}.`, { guard: saved });
    }
  }
  if (x.safe) {
    const m = mateMove(n, me);
    if (m) return say('threat', pick(`${Mine} goes to ${at} and threatens mate on ${sq(m[1])}.`, `${Mine} on ${at} sets up a threat of mate on ${sq(m[1])}.`));
    const pin = pinned(x);
    if (pin) return say('pin', pick(`${Mine} goes to ${at} and pins the ${on(n, pin[0])} to the ${name(n[pin[1]])}.`, `${Mine} on ${at} pins the ${on(n, pin[0])} against the ${name(n[pin[1]])}.`), { pin, told: [pin[0]] });
    const big = x.fresh.find((f) => kind(n[f.s]) !== 'p');
    if (big) {
      if (big.by === to) return say('attack', pick(`${Mine} goes to ${at} and attacks the ${on(n, big.s)}.`, `${Mine} attacks the ${on(n, big.s)} from ${at}.`), { told: [big.s] });
      if (hits(n, big.by).includes(from) || !hits(b, big.by).includes(big.s)) {
        return say('attack', `${Mine} moves to ${at} and opens the way for the ${on(n, big.by)} to attack the ${on(n, big.s)}.`, { told: [big.s] });
      }
    }
  }
  if (x.risk >= 2 && !x.trap) return say('offer', pick(`${Mine} goes to ${at}, where it can be taken.`, `This puts ${x.mine} on ${at}, where they can take it.`));
  const fork = forkMove(b, foe);
  if (fork && !forkMove(n, foe)) {
    return say('stop', `${Mine} to ${at} stops the fork by the ${name(b[fork[0]])} on ${sq(fork[1])}.`);
  }
  return quiet(x);
}

function capture(x) {
  const { b, n, me, foe, from, to, k, taken, pick } = x, at = sq(to), Mine = cap(x.mine), v = val(taken);
  const net = exchange(b, from, to), T = name(taken), chk = x.check ? ' with check' : '';
  const free = !x.takers.length, line = x.sum ? x.sum.gain : null;
  const recent = x.clock === undefined || x.clock === '0';
  const back = x.lastTo >= 0 ? x.lastTo === to && recent && (kind(taken) !== 'p' || x.lastSide) && !x.isEp : recent && !x.isEp && material(b, me) === -v;
  if (x.isEp) return say('take', `Your pawn on ${sq(from)} takes the pawn that just passed it on ${sq(x.takenAt)}${chk}.`);
  if (x.wasInCheck && attackers(b, kingSq(b, me), foe).includes(to)) {
    return say('take', `${Mine} takes the ${T} on ${at} that was giving check${free ? ', and nothing can take back' : ''}.`, { free });
  }
  if (back && net >= 0) {
    const level = material(n, me) === 0 && !x.risk;
    return say('back', pick(`You take back on ${at} with the ${x.bare}${chk}`, `${Mine} takes back the ${T} on ${at}${chk}`) + (level ? ', and material is level again.' : '.'), { level });
  }
  if (net < 0 && !x.trap) {
    const pull = x.takers.every((s) => kind(n[s]) === 'k');
    return say('sac', `You give up the ${x.bare} for the ${T} on ${at}${chk}${pull ? ' to pull the king out' : ''}.`);
  }
  const won = line === null || line >= 1;
  if (free) {
    return say('take', won ? pick(`${Mine} takes the ${T} on ${at}${chk}, and nothing can take back.`, `The ${T} on ${at} is free, so ${x.mine} takes it${chk}.`)
      : `${Mine} takes the ${T} on ${at}${chk}.`, { free });
  }
  if (net >= 1 && val(b[from]) < v && won) return say('take', `${Mine} takes the ${T} on ${at}${chk}, and a ${T} is worth more than a ${NAME[k]}.`, { good: true });
  if (net === 0 && kind(taken) === k) return say('trade', pick(`This trades ${NAME[k]}s on ${at}${chk}, using ${x.mine}.`, `${Mine} takes on ${at}${chk} and offers a trade of ${NAME[k]}s.`));
  if (net === 0) return say('trade', `This trades ${x.mine} for the ${T} on ${at}${chk}.`);
  return say('take', `${Mine} takes the ${T} on ${at}${chk}${net >= 1 && won && !x.trap && !x.check ? ', which is not defended well enough' : ''}.`, { good: net >= 1 });
}

// Front and back square of a new pin made by the piece that moved, or null.
function pinned(x) {
  const find = (b, s) => {
    const k = kind(b[s]);
    if (k !== 'b' && k !== 'r' && k !== 'q') return null;
    for (const r of raysFor(k, s)) {
      let front = -1;
      for (const t of r) {
        const q = b[t];
        if (!q) continue;
        if (colorOf(q) !== x.foe) break;
        if (front >= 0) {
          if (kind(q) === 'k' || (kind(q) === 'q' && k !== 'q')) return [front, t];
          break;
        }
        if ('pkq'.includes(kind(q))) break;
        front = t;
      }
    }
    return null;
  };
  const p = find(x.n, x.to), old = p && find(x.b, x.from);
  return p && !(old && old[0] === p[0]) ? p : null;
}

// A knight or pawn step of side c that safely hits two bigger pieces, or null.
function forkMove(b, c) {
  const d = c === 'w' ? -8 : 8;
  for (let s = 0; s < 64; s++) {
    const k = b[s] && colorOf(b[s]) === c ? kind(b[s]) : '';
    if (k !== 'n' && k !== 'p') continue;
    for (const t of k === 'n' ? hits(b, s) : [s + d]) {
      if (b[t] && (k === 'p' || colorOf(b[t]) === c || kind(b[t]) === 'k')) continue;
      const n = play(b, s, t);
      let big = 0;
      for (const h of hits(n, t)) if (n[h] && colorOf(n[h]) !== c && val(n[h]) > (k === 'n' ? 3 : 1)) big++;
      if (big >= 2 && gainOn(n, t, other(c)) === 0 && !inCheck(n, c)) return [s, t];
    }
  }
  return null;
}

function passed(b, s) {
  const c = colorOf(b[s]), d = c === 'w' ? -1 : 1, f0 = s & 7;
  for (let r = (s >> 3) + d; r >= 0 && r < 8; r += d) {
    for (let f = Math.max(0, f0 - 1); f <= Math.min(7, f0 + 1); f++) if (b[r * 8 + f] === (c === 'w' ? 'p' : 'P')) return false;
    if (b[r * 8 + f0] === (c === 'w' ? 'P' : 'p')) return false;
  }
  return true;
}
const dist = (a, c) => Math.max(Math.abs((a & 7) - (c & 7)), Math.abs((a >> 3) - (c >> 3)));
const edge = (s) => Math.max(Math.abs((s & 7) - 3.5), Math.abs((s >> 3) - 3.5)) * 10 + Math.abs((s & 7) - 3.5) + Math.abs((s >> 3) - 3.5);
const MID = [27, 28, 35, 36];

function quiet(x) {
  const { b, n, me, foe, from, to, k, pick } = x, at = sq(to), Mine = cap(x.mine);
  const file = to & 7, row = to >> 3, home = me === 'w' ? 7 : 0, d = me === 'w' ? -8 : 8;
  const king = kingSq(n, me), pieces = n.filter((q) => q && !'pk'.includes(kind(q))).length;
  const P = me === 'w' ? 'P' : 'p', F = me === 'w' ? 'p' : 'P';

  if (k === 'p') {
    if (passed(n, to)) {
      const left = me === 'w' ? row : 7 - row;
      return say('push', `Your passed pawn moves up to ${at}, ${left === 1 ? 'one step' : `${NUM[left]} steps`} from becoming a queen.`);
    }
    const hit = hits(n, to).filter((s) => n[s] === F);
    if (hit.length) return say('break', pick(`Your pawn goes to ${at} and challenges the ${on(n, hit[0])}.`, `Your pawn on ${at} attacks the ${on(n, hit[0])}.`), { told: hit });
    if (MID.includes(to)) return say('centre', pick(`Your pawn takes space in the centre on ${at}.`, `The pawn to ${at} gives you a strong hold on the centre.`));
    const helps = hits(n, to).filter((s) => n[s] && colorOf(n[s]) === me && kind(n[s]) !== 'k' && !hits(b, from).includes(s));
    const mid = helps.find((s) => MID.includes(s)), backs = mid === undefined ? null : say('support', `Your pawn on ${at} backs up the ${on(n, mid)}.`);
    if (backs && attackers(n, mid, foe).length) return backs;
    const kept = hits(n, to).find((s) => !n[s] && (s >> 3 === (me === 'w' ? 4 : 3)) && attackers(n, s, foe).some((a) => 'nb'.includes(kind(n[a]))) && !hits(b, from).includes(s));
    if (kept !== undefined) {
      const who = n[attackers(n, kept, foe).find((a) => 'nb'.includes(kind(n[a])))];
      return say('keep', `Your pawn goes to ${at} and keeps the ${name(who)} away from ${sq(kept)}.`);
    }
    if (backs) return backs;
    if (pieces > 4 && king >> 3 === home && Math.abs((king & 7) - file) <= 1 && (king & 7) !== 4 && dist(king, from) === 1) return say('air', `The pawn to ${at} gives your king a square to escape to.`);
    if (helps.length) return say('support', `Your pawn on ${at} backs up the ${on(n, helps[0])}.`);
    if ([d - 1, d + 1].some((o) => hits(n, to).includes(to + o) && MID.includes(to + o))) return say('centre', `Your pawn on ${at} helps you control the centre.`);
    return say('space', pick(`Your pawn goes to ${at} and takes some space.`, `The pawn moves up to ${at} and gains space.`));
  }
  if (k === 'k') {
    if (pieces > 4) return say('king', `Your king goes to ${at}.`);
    const run = n.findIndex((q, s) => q === F && (me === 'w' ? s > 31 : s < 32) && passed(n, s) && dist(to, s) < dist(from, s));
    if (run >= 0) return say('king', `Your king moves to ${at}, closer to the passed ${on(n, run)}.`);
    const own = n.findIndex((q, s) => q === P && passed(n, s) && dist(to, s) < dist(from, s));
    if (own >= 0) return say('king', `Your king moves to ${at} to help the passed ${on(n, own)}.`);
    if (edge(to) < edge(from)) return say('king', `Your king walks to ${at}, nearer the centre where it is stronger.`);
    return say('king', `Your king goes to ${at}.`);
  }
  if ('nb'.includes(k) && from >> 3 === home && row !== home) {
    const c = hits(n, to).filter((s) => MID.includes(s)).length;
    return say('develop', c ? pick(`Your ${x.bare} comes out to ${at} and helps control the centre.`, `This brings ${x.mine} into the game on ${at}, facing the centre.`)
      : pick(`Your ${x.bare} comes out to ${at}.`, `This brings ${x.mine} into the game on ${at}.`));
  }
  if (k === 'r' || k === 'q') {
    let own = false, theirs = false;
    for (let r = 0; r < 8; r++) { const q = n[r * 8 + file]; if (q === P) own = true; if (q === F) theirs = true; }
    if (k === 'r' && row === (me === 'w' ? 1 : 6)) return say('rook', `${Mine} gets in on ${at}, deep in their side of the board.`);
    if (k === 'r' && !own && file !== (from & 7)) return say('rook', `${Mine} goes to ${at}, ${theirs ? 'where no pawn of yours is in its way' : 'where no pawns are in its way'}.`);
  }
  const swap = hits(n, to).find((t) => n[t] && colorOf(n[t]) === foe && kind(n[t]) === k && legalAttackers(n, to, foe).includes(t));
  if (swap !== undefined && !x.risk) return say('swap', `${Mine} goes to ${at} and offers to trade ${NAME[k]}s.`);
  const see = hits(n, to).filter((s) => !n[s] || colorOf(n[s]) === foe).length, saw = hits(b, from).filter((s) => !b[s] || colorOf(b[s]) === foe).length;
  const guard = hits(n, to).find((s) => n[s] && colorOf(n[s]) === me && kind(n[s]) !== 'k' && !hits(b, from).includes(s) && attackers(n, s, foe).length);
  if (guard !== undefined) return say('guard', `${Mine} goes to ${at} and gives the ${on(n, guard)} more cover.`);
  if (see > saw) return say('better', pick(`${Mine} goes to ${at}, where it reaches more squares.`, `${Mine} gets a better view of the board from ${at}.`));
  if (k === 'q' && from >> 3 === home) return say('move', `Your queen comes out to ${at}.`);
  return say('move', (row - (from >> 3)) * d < 0 ? `${Mine} steps back to ${at}.` : `${Mine} goes to ${at}.`);
}

// ---------- second sentence, why it works ----------

function* reasons(x, first) {
  if (x.over) return;
  const { n, me, foe, to, k, pick, cp, mate, ctx, line, sum } = x, told = first.told || [], at = sq(to);
  const best = num(ctx.bestCp), gap = best !== null && cp !== null ? best - cp : 0;
  const it = first.key === 'castle' ? 'the rook' : 'it';

  if (x.foeMate) { yield `Watch out, they can give mate on ${sq(x.foeMate[1])} next.`; yield 'Watch out, it allows mate.'; return; }
  if (mate > 0) yield* mateLine(x);
  if (mate !== null && mate < 0) { yield 'They still have a forced mate, but this makes them find it.'; return; }
  const final = line && line[line.length - 1];
  if (final && final.mate && final.me) yield mateIf(line);
  if (cp !== null && cp <= -150) {
    if (gap >= 100) yield pick('This leaves you worse off than the top move does.', 'The top move holds on better than this one.');
    else if (cp <= -600) yield pick('You are losing, but this keeps the fight going.', 'The position is very hard, but this keeps you in the game.', 'You are far behind, but there is still play left.');
    else yield pick('You are still worse, but this keeps the damage small.', 'You are behind here, but this helps you hold on.', 'You stay behind, but it is one of the better tries.');
  }
  if (gap >= 150 && (cp < 500 || gap >= 500)) yield cp >= 100 ? 'You stay ahead, but the top move is clearly stronger.' : 'The top move is clearly stronger here.';

  if (first.fork && first.fork.length && cannotSave(x, first.fork)) {
    yield first.key === 'fork' && first.fork.length > 1 ? 'They cannot save both.' : `They cannot save the ${name(n[first.fork[0]])}.`;
  }
  if (x.trap) yield `${x.takers.length === 1 ? `The ${name(n[x.takers[0]])} cannot take it` : 'It cannot be taken'} because ${x.trap}.`;
  // Without a score nobody has checked the move, so say what is left hanging.
  if (cp === null && mate === null && !line && !x.check) {
    const w = worst(n, me, foe, 2), got = x.taken ? val(x.taken) : 0;
    if (w && w.g > got && !(w.s === to && x.trap)) {
      if (w.s === to && (first.key === 'offer' || first.key === 'sac')) yield 'Be sure you get something for it.';
      else yield `Be careful, they can still win the ${on(n, w.s)}.`;
    }
  }
  if (sum && sum.gain >= 1) yield* winning(x, first);
  if (sum && sum.gain === 0 && x.taken && sum.foeTook && !['back', 'trade', 'sac'].includes(first.key)) yield 'They can win it back, so nobody gains material.';
  if ((first.key === 'offer' || first.key === 'sac') && cp !== null) yield cp >= 50 ? 'It costs material, but your position is good enough to pay for it.' : cp > -50 ? 'It costs material, but the game stays balanced.' : '';
  if (x.check && x.replies.length === 1) {
    const [f, t] = x.replies[0];
    yield `Their only answer is ${n[t] ? `to take on ${sq(t)} with the ${name(n[f])}` : `the ${name(n[f])} to ${sq(t)}`}.`;
  }
  if (first.pin) yield kind(n[first.pin[1]]) === 'k' ? `The ${name(n[first.pin[0]])} cannot step aside, because the king is behind it.` : `If the ${name(n[first.pin[0]])} steps aside, the queen behind it can be taken.`;

  const also = x.safe && x.fresh.find((f) => !told.includes(f.s));
  if (also && !['trade', 'back'].includes(first.key)) {
    const T = on(n, also.s);
    yield also.by === to ? pick(`It also attacks the ${T}.`, `Next ${it} can take the ${T}.`) : `Now your ${name(n[also.by])} can go after the ${T}.`;
  }
  if (sum && sum.gain > -1) yield* answer(x);
  // Taking a protected piece.
  if (!x.taken && !x.risk && x.takers.length && k !== 'k' && first.key !== 'swap') {
    const a = x.takers.slice().sort((p, q) => val(n[p]) - val(n[q]))[0], after = play(n, a, to);
    const by = legalAttackers(after, to, me).sort((p, q) => val(after[p]) - val(after[q]))[0];
    if (by !== undefined && val(n[a]) >= val(n[to])) yield `If the ${name(n[a])} takes it, your ${name(after[by])} takes back.`;
  }
  if (first.key === 'back' || first.key === 'trade') { if (cp !== null) yield score(cp, pick); }
  yield plan(x, first);
  if (k === 'k' && first.key !== 'castle' && (me === 'w' ? /[KQ]/ : /[kq]/).test(x.castling)) yield 'After this you can no longer castle.';
  yield follow(x);
  if (num(ctx.humanP) !== null && ctx.humanP < 0.05 && gap <= 10 && cp >= 100) yield 'This one is easy to miss.';
  if (cp !== null) yield score(cp, pick);
}

function score(cp, pick) {
  if (cp >= 500) return pick('You are winning, so there is no need to rush.', 'You stay far ahead.');
  if (cp >= 150) return pick('You keep a clear advantage.', 'You stay well ahead.');
  if (cp >= 50) return pick('You stay a little better.', 'You keep a small edge.');
  if (cp > -50) return pick('The game stays about even.', 'Both sides are about equal after this.');
  return cp > -150 ? pick('You are a little worse, but the game is still open.', 'You are slightly behind, but nothing is lost.') : '';
}

const went = (s) => (s.castle ? 'castles' : s.taken ? `takes on ${sq(s.to)}` : `goes to ${sq(s.to)}`);
function mateIf(line) {
  const z = line[line.length - 1], end = `your ${name(z.p)} gives mate on ${sq(z.to)}`;
  return line.length === 3 ? `If the ${name(line[1].p)} ${went(line[1])}, ${end}.` : `If play goes on as expected, ${end}.`;
}
function* mateLine(x) {
  const { mate, line } = x, z = line && line[line.length - 1];
  const real = z && z.mate && z.me && line.length === 2 * mate - 1;
  if (mate < 2) return;
  const N = NUM[mate] ? `mate in ${NUM[mate]}` : 'a forced mate';
  if (real) {
    const r = line[1], who = name(r.p);
    if (mate === 2) {
      const reply = r.taken ? `the ${who} takes on ${sq(r.to)}` : `the ${who} ${who === 'king' ? 'steps' : 'goes'} to ${sq(r.to)}`;
      yield `It is mate in two. After ${reply}, your ${name(z.p)} gives mate on ${sq(z.to)}.`;
    }
    yield `It is ${N}, and your ${name(z.p)} finishes it on ${sq(z.to)}.`;
  }
  yield `It leads to ${N}.`;
}

// After every reply you can still win one of these pieces.
function cannotSave(x, targets) {
  if (mayCastle(x)) return false;
  return x.replies.every(([f, t, a]) => {
    const paid = val(x.n[t]);
    return targets.some((s) => {
      const now = s === f ? t : s;
      return a[now] && colorOf(a[now]) === x.foe && gainOn(a, now, x.me) > paid;
    });
  });
}

// How the reply in the line reads, as the start of an "If" sentence.
function ifReply(x, r) {
  const who = name(r.p);
  if (r.castle) return 'If they castle';
  if (r.taken) return r.to === x.to ? `If the ${who} takes it` : `If the ${who} takes on ${sq(r.to)}`;
  if (hits(x.n, x.to).includes(r.from) && kind(r.p) !== 'k') return `If the ${who} moves away to ${sq(r.to)}`;
  return `If the ${who} goes to ${sq(r.to)}`;
}
function* winning(x, first) {
  const { line, sum } = x, [, r, m] = line;
  const own = x.taken ? val(x.taken) : 0;
  if (m && m.taken && exchange(m.before, m.from, m.to, m.promo) >= 1 && !(own >= sum.gain && !r.taken)) {
    const what = r.taken && m.to === r.to ? `take back with the ${name(m.p)}` : `take the ${name(m.taken)} on ${sq(m.to)}`;
    const done = material(m.after, x.me) - material(x.b, x.me) === sum.gain && !line.slice(3).some((l) => l.taken);
    if (r.taken && m.to === r.to && !done) yield* trades(x, first, own);
    if (r.taken && m.to === r.to && done && sum.words !== 'material') yield `${ifReply(x, r)}, you take back and have won ${sum.words}.`;
    else yield `${ifReply(x, r)}, you ${what}.`;
  }
  if (sum.foeTook) yield* trades(x, first, own);
  else if (own < sum.gain && sum.words !== 'material') yield `If play goes on as expected, you win ${sum.words}.`;
}

function* trades({ sum }, first, own) {
  if (own === sum.gain && first.free) return;
  const up = sum.balance === 1 && sum.words === 'a pawn';
  yield `After the trade${sum.foeTook > 1 ? 's' : ''} you ${up ? 'are a pawn up' : `have won ${sum.words}`}.`;
}

// The reply takes something and you take back.
function* answer(x) {
  const [, r, m] = x.line;
  if (r && m && r.taken && m.taken && m.to === r.to) yield `${ifReply(x, r)}, your ${name(m.p)} takes back.`;
}

// The simple idea behind a quiet move.
function plan(x, first) {
  const { b, n, me, foe, from, to, k, castling, pick } = x, home = me === 'w' ? 56 : 0, king = home + 4;
  if (k !== 'k' && n[king] === (me === 'w' ? 'K' : 'k') && !inCheck(n, me)) {
    for (const [flag, path, walk] of [[me === 'w' ? 'K' : 'k', [5, 6], [5, 6]], [me === 'w' ? 'Q' : 'q', [1, 2, 3], [2, 3]]]) {
      if (!castling.includes(flag) || !path.includes(from - home)) continue;
      const clear = path.every((f) => !n[home + f]) && walk.every((f) => !attackers(n, home + f, foe).length);
      if (first.key === 'develop') return clear ? pick('Now you are ready to castle.', 'It also clears the way to castle.') : 'It also makes room to castle.';
      return clear ? 'It clears the way to castle.' : 'It makes room to castle.';
    }
  }
  if (k === 'p' && ['centre', 'break', 'space', 'support'].includes(first.key)) {
    const opened = [];
    for (const f of [2, 5, 3]) {
      const s = home + f;
      if (n[s] && 'bq'.includes(kind(n[s])) && colorOf(n[s]) === me && hits(n, s).filter((t) => !n[t]).length > hits(b, s).filter((t) => !b[t]).length) opened.push(name(n[s]));
    }
    if (opened.length) return `It opens the way for your ${and(opened)}.`;
    if (first.key === 'break' && x.safe) return pick('If they trade pawns, lines open up for your pieces.', 'It puts pressure on their pawns.');
  }
  if (first.key === 'castle') return '';
  return '';
}

// Your next move in the engine line.
function follow(x) {
  const m = x.line && x.line[2];
  if (!m || m.taken || m.promo || m.mate) return '';
  if (m.castle) return 'Next you can castle.';
  const who = m.from === x.to ? `the same ${name(m.p)}` : `your ${name(m.p)}`;
  return `Next ${who} can go to ${sq(m.to)}${m.check ? ' with check' : ''}.`;
}

// ---------- why one move is better than another ----------

const chance = (cp, mate) => (mate !== null && mate !== 0 ? (mate > 0 ? 1 : 0) : 1 / (1 + Math.exp(-0.00368208 * cp)));

function called(x) {
  if (x.k === 'k' && Math.abs(x.from - x.to) === 2) return 'castling';
  return x.taken ? `taking on ${sq(x.to)} with the ${x.bare}` : `the ${x.bare} to ${sq(x.to)}`;
}

// best and other are moves, either uci strings or { uci, cp, mate, pv }. Missing scores are looked up in ctx.
export function explainCompare(fen, best, other, ctx) {
  try {
    const c = ctx || {}, list = Array.isArray(c.alternatives) ? c.alternatives : [];
    const full = (m, top) => {
      const uci = uciOf(m), o = { ...(list.find((a) => a && a.uci === uci) || {}), ...(m && typeof m === 'object' ? m : {}) };
      const own = top && num(o.cp) === null && num(o.mate) === null;
      return { uci, cp: num(own ? c.bestCp ?? c.cp : o.cp), mate: num(own ? c.mate : o.mate), pv: o.pv || (top ? c.pv : undefined), lastMove: c.lastMove };
    };
    const A = full(best, true), B = full(other, false);
    if (!A.uci || !B.uci || A.uci === B.uci || (A.cp === null && A.mate === null) || (B.cp === null && B.mate === null)) return '';
    const drop = chance(A.cp, A.mate) - chance(B.cp, B.mate);
    if (drop < 0.08 && !(A.mate > 0 && !(B.mate > 0))) return '';
    const a = look(fen, A.uci, A), z = look(fen, B.uci, B);
    if (!a || !z) return '';
    const it = called(z), It = cap(it), good = called(a);
    if (a.over && a.check) return `${cap(good)} is mate at once, and ${it} is not.`;
    if (A.mate > 0) return `${cap(good)} forces mate, and ${it} does not.`;
    if (z.over) return `${It} ends in a draw, and ${good} keeps the game going.`;
    if (z.foeMate && !a.foeMate) return `${It} allows mate on ${sq(z.foeMate[1])}, and ${good} does not.`;
    if (B.mate !== null && B.mate < 0) return `${It} runs into a forced mate, and ${good} avoids it.`;
    if (z.sum && z.sum.high <= -1 && (!a.sum || a.sum.gain > z.sum.gain)) return `${It} ends up losing material, and ${good} avoids that.`;
    const got = a.sum && a.sum.gain >= 1 ? a.sum : null;
    if (got && z.sum && z.sum.high < got.gain) return `${cap(good)} wins ${got.words}, and ${it} ${z.sum.high < 1 ? 'does not' : 'wins less'}.`;
    const w = z.check ? null : worst(z.n, z.me, z.foe, 2);
    if (w && w.g > (z.taken ? val(z.taken) : 0) && !(w.s === z.to && z.trap)) {
      const s = w.s === a.from ? a.to : w.s, still = w.s === z.to ? 0 : gainOn(a.n, s, a.foe);
      if (!still) return `${It} leaves your ${on(z.n, w.s)} in danger, and ${good} does not.`;
    }
    if (chance(B.cp, B.mate) < 0.4 && chance(A.cp, A.mate) >= 0.45) return `${It} leaves you worse, and ${good} keeps the game in balance.`;
    if (A.cp >= 150) return `${cap(good)} keeps more of your advantage than ${it}.`;
    return `${cap(good)} gives you a clearly better position than ${it}.`;
  } catch {
    return '';
  }
}
