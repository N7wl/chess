// Turns a list of moves into a timeline: what the screen shows at any time, plus the ground truth.
// Pure and deterministic (seeded). The chess rules class is passed in, so the same file runs in Node and in the browser.
//
// ScreenState = { board: string[64] ('' | 'wP' ...), tint: number[], dots: number[], rings: number[],
//   sprites: [{ piece, x, y, cx?, cy? }]  (screen squares, top-left corner), hover: number, cursor: [x, y] | null,
//   overlay: null | 'gameover' | { type: 'promotion', x, dir, color }, badge: null | { sq, kind }, ply, clocks,
//   marks: null | [{ id, arrows: [{ from, to, kind }], squares: [index] }], dim: 1 or less while a box covers the board }
import { rng } from './rng.js';
import { sqIndex, toScreen, DIM } from './look.js';

const boardOf = (fen) => {
  const b = [];
  for (const ch of fen.split(' ')[0].replaceAll('/', '')) {
    if (/\d/.test(ch)) for (let i = 0; i < +ch; i++) b.push('');
    else b.push((ch === ch.toLowerCase() ? 'b' : 'w') + ch.toUpperCase());
  }
  return b;
};

/** Default timing. All times in ms. "cap" values shorten long waits so clips stay short. */
export const DEFAULTS = {
  orientation: 'white', seed: 1, animMs: 200, easing: 'ease', startHold: 1200, endHold: 1400,
  userThink: [1000, 8000], botThink: [300, 3000], instantBot: 0.15, thinkCap: Infinity,
  dragShare: 0.5, showDots: true, gameOver: true, review: false, reviewStep: [250, 1200], reviewBack: 0.2,
  capturedStays: true, cursor: true, promotionPicker: 500,
  // Things that are off by default. None of them changes the moves or the random numbers of a clip without them.
  infoBox: 0, // ms that a box covers and dims the board before anything else happens
  idleStart: 0, // ms more that the start position waits, with the mouse moving about
  hints: 0, threats: 0, userMarks: 0, // share of the user's turns with a hint arrow, threat arrows, or an own arrow and red square
  undo: 0, // chance after a bot move that the user takes back both last moves and plays on from there
};

/**
 * @param {object} o  DEFAULTS plus { Chess, moves: string[], startFen?, maxPlies? }
 * @returns {{ duration: number, segments: object[], truth: object[], stateAt(t: number): object, orientation: string, gameOverAt: number|null, startFen: string }}
 */
export function buildTimeline(o) {
  o = { ...DEFAULTS, ...o };
  const r = rng(o.seed);
  const between = ([a, b]) => a + (b - a) * r() ** 1.8; // more short waits than long ones
  const g = o.startFen ? new o.Chess(o.startFen) : new o.Chess();
  const startFen = g.fen();
  const userColor = o.orientation === 'black' ? 'b' : 'w';
  const segments = [];
  const truth = [];
  let cursor = [6, 9];
  let tint = [];
  let board = boardOf(startFen);
  const clocks = { w: 600, b: 600 };
  let ply = 0;
  const seg = (t0, extra = {}) => {
    // a new move cuts off whatever was still planned after it (the old slide snaps to its end)
    while (segments.length > 1 && segments.at(-1).t0 >= t0) segments.pop();
    segments.push({ t0, board, tint, dots: [], rings: [], movers: null, hover: -1, overlay: null, badge: null, cursorFrom: cursor, cursorTo: cursor, cursorMs: 0, ply, clocks: { ...clocks }, ...extra });
  };
  const r2 = rng((o.seed ^ 0x5bd1e995) >>> 0); // for the extras, so that they leave the rest alone
  const extras = []; // [{ t0, t1, marks }], times when something is drawn over the board
  let t = 0;
  seg(0, o.infoBox ? { overlay: 'infobox', dim: DIM } : {});
  t = o.startHold + o.infoBox;
  if (o.infoBox) seg(o.infoBox);
  if (o.idleStart) {
    for (let at = o.infoBox + 300; at + 500 < t + o.idleStart; at += 700 + r2() * 1500) {
      const p = [r2() * 9 - 0.5, r2() * 9 - 0.5];
      seg(at, { cursorTo: p, cursorMs: 300 + r2() * 300 });
      cursor = p;
    }
    t += o.idleStart;
  }
  const moves = o.moves.slice(0, o.maxPlies || Infinity);
  const centre = (i) => { const [x, y] = toScreen(i, o.orientation); return [x + 0.35 + r() * 0.3, y + 0.35 + r() * 0.3]; };

  if (o.review) buildReview();
  else buildGame();

  function apply(uci) {
    const m = g.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    const from = sqIndex(m.from), to = sqIndex(m.to);
    const movers = [{ piece: m.color + m.piece.toUpperCase(), from, to }];
    if (/[kq]/.test(m.flags)) {
      const row = from & ~7;
      movers.push(m.flags.includes('k') ? { piece: m.color + 'R', from: row + 7, to: row + 5 } : { piece: m.color + 'R', from: row, to: row + 3 });
    }
    return { m, from, to, movers };
  }

  /** Arrows and squares while the user thinks, from t0 to t1. */
  function decorate(t0, t1, uci) {
    const any = () => Math.floor(r2() * 64);
    const add = (from, arrows, squares = []) => { if (t1 - from > 60) extras.push({ t0: from, t1, marks: { id: extras.length, arrows, squares } }); };
    if (r2() < o.threats) {
      const other = new o.Chess(g.fen().replace(/ ([wb]) (\S+) \S+/, (_, c, k) => ` ${c === 'w' ? 'b' : 'w'} ${k} -`));
      const all = other.isCheck() ? [] : other.moves({ verbose: true });
      const hits = all.filter((m) => m.captured && m.captured !== 'k').slice(0, 2);
      if (hits.length) add(t0 + 40, hits.map((m) => ({ from: sqIndex(m.from), to: sqIndex(m.to), kind: 'threat' })));
    }
    if (r2() < o.hints) add(t0 + (t1 - t0) * (0.2 + r2() * 0.3), [{ from: sqIndex(uci.slice(0, 2)), to: sqIndex(uci.slice(2, 4)), kind: 'hint' }]);
    if (r2() < o.userMarks) {
      const at = t0 + (t1 - t0) * (0.15 + r2() * 0.3);
      add(at, [], [any()]);
      add(at + 250, [{ from: any(), to: any(), kind: 'user' }].filter((a) => a.from !== a.to));
    }
  }

  function buildGame() {
    let userMovedAt = -1e9, sinceUndo = 0;
    const past = []; // [{ movers }]
    for (let mi = 0; mi < moves.length; mi++) {
      const uci = moves[mi];
      if (o.undo && past.length > 2 && g.turn() === userColor && ++sinceUndo > 2 && r2() < o.undo) {
        // chess.com takes back the bot's move and the user's move together, and slides the pieces home
        sinceUndo = 0;
        const from = truth.length;
        t = Math.max(t, segments.at(-1).t0) + Math.min(400 + r2() * 1500, o.thinkCap);
        const undone = [], home = [];
        for (let k = 0; k < 2; k++) {
          undone.unshift(g.undo().lan);
          for (const mv of past.pop().movers) home.push({ piece: mv.piece, from: mv.to, to: mv.from });
        }
        ply -= 2; mi -= 2;
        const after = boardOf(g.fen()), last = truth.slice(0, from).filter((m) => m.type === 'move' && m.fenAfter === g.fen()).at(-1);
        tint = last ? [last.from, last.to] : [];
        truth.at(-1).tSettled = Math.min(truth.at(-1).tSettled, t);
        const ms = o.animMs;
        if (ms > 0) {
          board = after.slice();
          for (const h of home) board[h.to] = '';
          seg(t, { movers: home.map((h) => ({ ...h, piece: after[h.to] || h.piece, dur: ms })) });
        }
        board = after;
        seg(t + ms);
        truth.push({ t, type: 'takeback', uci: null, undone: undone.at(-1), undoneAll: undone, fenAfter: g.fen(), by: 'user', style: 'undo', animMs: ms, tSettled: t + ms, from: home[0].to, to: home[0].from, flags: '' });
        t += ms;
        userMovedAt = -1e9;
        mi--; // go round again with the user's move
        continue;
      }
      const mine = g.turn() === userColor;
      const legalBefore = mine ? g.moves({ square: uci.slice(0, 2), verbose: true }) : null;
      const before = board, oldTint = tint, color = g.turn();
      const { m, from, to, movers } = apply(uci);
      const after = boardOf(g.fen());
      const rest = before.slice(); // board while the piece is in the air
      for (const mv of movers) rest[mv.from] = '';
      const epSq = m.flags.includes('e') ? to + (color === 'w' ? 8 : -8) : -1;
      if (epSq >= 0) rest[epSq] = '';
      if (m.captured && epSq < 0 && !o.capturedStays) rest[to] = '';
      let tMove, style, think;
      if (mine) {
        think = Math.min(between(o.userThink), o.thinkCap * (0.6 + 0.4 * r()));
        style = r() < o.dragShare ? 'drag' : 'click';
        const p0 = centre(from), p1 = centre(to);
        const tGrab = t + think;
        if (o.hints || o.threats || o.userMarks) { g.undo(); decorate(t, tGrab, uci); g.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }); }
        const reach = Math.min(think * 0.6, 350);
        segments.at(-1).cursorTo = p0; segments.at(-1).cursorMs = reach; segments.at(-1).cursorDelay = tGrab - reach - segments.at(-1).t0;
        const dots = o.showDots ? legalBefore.filter((x) => !x.captured).map((x) => sqIndex(x.to)) : [];
        const rings = o.showDots ? legalBefore.filter((x) => x.captured && !x.flags.includes('e')).map((x) => sqIndex(x.to)) : [];
        const hold = 180 + r() * 450;
        cursor = p0;
        if (style === 'drag') {
          tint = [...oldTint.filter((x) => x !== from), from];
          const held = before.slice(); held[from] = '';
          board = held;
          const bend = [(r() - 0.5) * 1.2, (r() - 0.5) * 1.2];
          seg(tGrab, { dots, rings, movers: [{ piece: movers[0].piece, drag: true, p0, p1, bend, dur: hold * 0.85 }], cursorTo: p1, cursorMs: hold * 0.85, bend });
        } else {
          tint = [...oldTint.filter((x) => x !== from), from];
          seg(tGrab, { dots, rings, cursorTo: p1, cursorMs: hold * 0.85 });
        }
        cursor = p1;
        tMove = tGrab + hold;
        if (m.promotion && o.promotionPicker) {
          const [sx, sy] = toScreen(to, o.orientation);
          const held = before.slice(); held[from] = '';
          board = held;
          seg(tMove, { overlay: { type: 'promotion', x: sx, dir: sy === 0 ? 1 : -1, color } });
          tMove += o.promotionPicker;
          style = 'promotion';
        }
        userMovedAt = tMove;
        if (truth.length) truth.at(-1).tSettled = Math.min(truth.at(-1).tSettled, tGrab);
      } else {
        style = 'bot';
        const instant = r() < o.instantBot;
        think = instant ? r() * 100 : Math.min(between(o.botThink), o.thinkCap * (0.6 + 0.4 * r()));
        tMove = Math.max(t, userMovedAt > 0 ? userMovedAt : 0) + think;
        if (instant) style = 'bot-instant';
        if (truth.length) truth.at(-1).tSettled = Math.min(truth.at(-1).tSettled, tMove);
      }
      clocks[color] = Math.max(1, clocks[color] - Math.round(think / 1000 + r() * 4));
      tint = [from, to];
      past.push({ movers });
      ply++;
      const animated = style.startsWith('bot') || style === 'click' ? o.animMs : 0;
      if (animated > 0) {
        board = rest;
        seg(tMove, { movers: movers.map((mv) => ({ ...mv, dur: animated })) });
      } else if (movers[1] && o.animMs > 0) { // dragged castling: the rook still slides
        board = after.slice(); board[movers[1].to] = '';
        seg(tMove, { movers: [{ ...movers[1], dur: o.animMs }] });
      }
      board = after;
      const tSettled = tMove + (animated || (movers[1] ? o.animMs : 0));
      seg(tSettled);
      truth.push({ t: tMove, type: 'move', uci: m.lan, san: m.san, fenAfter: g.fen(), by: mine ? 'user' : 'bot', style, animMs: tSettled - tMove, tSettled, from, to, think: Math.round(think), flags: m.flags });
      t = mine ? tMove : Math.max(tMove, tSettled * 0.5 + tMove * 0.5);
    }
  }

  /** Looking back at a finished game: arrow keys, jumps with no animation, now and then a few steps back. */
  function buildReview() {
    const kinds = ['best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'blunder'];
    const done = [];
    let i = 0;
    let steps = 0;
    const limit = o.maxPlies || moves.length;
    while (i < moves.length && steps < limit) {
      steps++;
      t += Math.min(between(o.reviewStep), o.thinkCap);
      if (i > 2 && r() < o.reviewBack) {
        const back = Math.min(1 + Math.floor(r() * 3), i - 1);
        for (let k = 0; k < back; k++) {
          const u = g.undo();
          done.pop(); i--; ply--;
          board = boardOf(g.fen());
          tint = done.length ? [done.at(-1).from, done.at(-1).to] : [];
          seg(t, { badge: done.at(-1)?.badge || null });
          truth.push({ t, type: 'takeback', uci: null, undone: u.lan, fenAfter: g.fen(), by: 'user', style: 'review', animMs: 0, tSettled: t, from: sqIndex(u.from), to: sqIndex(u.to), flags: '' });
          if (k < back - 1) t += 150 + r() * 250;
        }
        continue;
      }
      const { m, from, to } = apply(moves[i++]);
      ply++;
      board = boardOf(g.fen());
      tint = [from, to];
      const badge = { sq: to, kind: kinds[Math.floor(r() * kinds.length)] };
      done.push({ from, to, badge });
      seg(t, { badge });
      truth.push({ t, type: 'move', uci: m.lan, san: m.san, fenAfter: g.fen(), by: 'user', style: 'review', animMs: 0, tSettled: t, from, to, flags: m.flags });
    }
  }

  let gameOverAt = null;
  let end = Math.max(t, segments.at(-1).t0);
  if (!o.review && o.gameOver) {
    gameOverAt = end + 500;
    seg(gameOverAt, { overlay: 'gameover' });
    end = gameOverAt;
  }
  const duration = end + o.endHold;

  const ease = o.easing === 'linear' ? (x) => x : (x) => (x < 0.5 ? 2 * x * x : 1 - (2 - 2 * x) ** 2 / 2);
  let hint = 0;
  function find(time) {
    if (segments[hint].t0 > time) hint = 0;
    if (hint === 0) { let a = 0, b = segments.length - 1; while (a < b) { const c = (a + b + 1) >> 1; if (segments[c].t0 <= time) a = c; else b = c - 1; } hint = a; }
    while (hint + 1 < segments.length && segments[hint + 1].t0 <= time) hint++;
    return segments[hint];
  }
  const along = (p0, p1, bend, k) => {
    const s = Math.sin(Math.PI * k);
    return [p0[0] + (p1[0] - p0[0]) * k + (bend ? bend[0] * s : 0), p0[1] + (p1[1] - p0[1]) * k + (bend ? bend[1] * s : 0)];
  };

  function stateAt(time) {
    const s = find(Math.max(0, time));
    const dt = time - s.t0;
    const sprites = [];
    let hover = -1;
    if (s.movers) for (const mv of s.movers) {
      if (mv.drag) {
        const k = Math.min(1, dt / mv.dur);
        const p = along(mv.p0, mv.p1, mv.bend, k < 1 ? (1 - Math.cos(Math.PI * k)) / 2 : 1);
        sprites.push({ piece: mv.piece, x: p[0] - 0.5, y: p[1] - 0.5 });
        const hx = Math.floor(p[0]), hy = Math.floor(p[1]);
        if (hx >= 0 && hx < 8 && hy >= 0 && hy < 8) hover = hy * 8 + hx; // in screen squares
      } else {
        const k = ease(Math.min(1, dt / mv.dur));
        const a = toScreen(mv.from, o.orientation), b = toScreen(mv.to, o.orientation);
        sprites.push({ piece: mv.piece, x: a[0] + (b[0] - a[0]) * k, y: a[1] + (b[1] - a[1]) * k });
      }
    }
    let cur = null;
    if (o.cursor && !o.review) {
      const k = s.cursorMs ? Math.min(1, Math.max(0, (dt - (s.cursorDelay || 0)) / s.cursorMs)) : 1;
      cur = along(s.cursorFrom, s.cursorTo, s.bend, (1 - Math.cos(Math.PI * k)) / 2);
    }
    let marks = null;
    for (const x of extras) if (x.t0 <= time && time < x.t1) (marks ||= []).push(x.marks);
    return { marks, dim: s.dim ?? 1, board: s.board, tint: s.tint, dots: s.dots, rings: s.rings, sprites, hover, cursor: cur, overlay: s.overlay, badge: s.badge, ply: s.ply, clocks: s.clocks, segment: s };
  }

  return { duration, segments, truth, extras, stateAt, orientation: o.orientation, gameOverAt, startFen };
}
