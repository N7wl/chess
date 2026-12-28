// Two readers look at the same board picture. This file decides what the app may believe.
//
// Reader A is the hand-tuned one inside the tracker (vision/tracker.js with the built-in looks). Reader B is the
// trained one (vision/reader-ml.js). They fail in different ways, so two equal answers are very likely right, and
// a sure answer of one against a sure answer of the other is a reason to show nothing yet.
//
//   both say the same on every square          -> take it at once ('both')
//   A has no sure reading, B is sure           -> take B's ('B'), after a second look from another frame that says
//                                                 the same, and only when B is very sure (`aloneConfidence`)
//   A sure and B sure, but different            -> no move. The squares they differ on are doubtful, the next frames
//                                                 are read too and the majority of up to five frames wins ('vote')
//   A sure, B not sure and not against it      -> A's stays ('A')
//   nobody sure                                 -> 'hold': the screen says to hold still
// A position that breaks the chess rules is never taken, whoever read it.
//
// Pure: no DOM, no camera, no worker. createArbiter is the decision, createSecondReader wraps it into the
// `secondReader(boardRGBA, context)` the controller asks (controller.js, askSecond). The numbers in DEFAULTS were
// tuned with rig/two-readers.mjs on one set of camera seeds and reported on another (docs/SPEED-REPORT.md).
import { Chess } from '../core/chess.js';

export const DEFAULTS = {
  bSure: 0.9,            // B is sure: no unsure square, nothing repaired, not in motion, confidence above this
  aSure: 0.6,            // A is sure: a reading at or above this confidence. Measured: right every time at 0.6 and above, wrong 1 time in 200 between 0.5 and 0.6, 1 in 9 under 0.35
  aloneConfidence: 0.97, // B without A behind it is only taken at or above this. Its two sure and wrong boards in the measurements were at 0.91 and 0.93
  looksEasy: 2,          // looks of B alone, from different frames, that must agree before its reading is taken
  looksHard: 2,          // the same when conditions look hard (A tried and failed, or has another opinion)
  keepLooks: 3,          // a first sure look of B waits this many frames for the second one
  window: 5,             // frames of one vote
  majority: 3,           // votes a reading needs to win
  lead: 2,               // and its lead over the next one to win before the window is over
};
/** How main.js makes the tracker when the second reader is on: it takes a reading by itself only when its reader is sure. */
export const TRACKER_WITH_SECOND = Object.freeze({ twiceRead: DEFAULTS.aSure });

// ---------------------------------------------------------------- squares

const FILES = 'abcdefgh';
/** Name of the square at screen index i (row 0 is the top of the picture) for the colour at the bottom. */
export const nameAt = (i, orientation) => (orientation === 'black' ? FILES[7 - (i & 7)] + ((i >> 3) + 1) : FILES[i & 7] + (8 - (i >> 3)));
export const indexOf = (name, orientation) => {
  const f = name.charCodeAt(0) - 97, r = name.charCodeAt(1) - 49;
  return orientation === 'black' ? r * 8 + 7 - f : (7 - r) * 8 + f;
};
/** FEN piece placement -> 64 FEN letters ('' is empty) the way they stand in the picture. */
export function screenOf(placement, orientation) {
  const out = new Array(64).fill('');
  let i = 0;
  for (const ch of placement) {
    if (ch === '/') continue;
    if (ch >= '1' && ch <= '8') { i += +ch; continue; }
    if (i < 64) out[orientation === 'black' ? 63 - i : i] = ch;
    i++;
  }
  return out;
}
export function placementOf(screen, orientation) {
  let out = '';
  for (let r = 0; r < 8; r++) {
    let gap = 0;
    for (let f = 0; f < 8; f++) {
      const ch = screen[orientation === 'black' ? 63 - (r * 8 + f) : r * 8 + f];
      if (!ch) { gap++; continue; }
      out += (gap || '') + ch; gap = 0;
    }
    out += (gap || '') + (r < 7 ? '/' : '');
  }
  return out;
}

// ---------------------------------------------------------------- chess rules

const isWhite = (ch) => ch !== '' && ch === ch.toUpperCase();
// Is the square at screen index `at` attacked by the given colour? White pawns walk up the picture when white is at the bottom.
function attacked(screen, at, byWhite, whiteBottom) {
  const x = at & 7, y = at >> 3, own = (ch) => ch !== '' && isWhite(ch) === byWhite, kind = (ch) => ch.toLowerCase();
  const get = (u, v) => (u < 0 || v < 0 || u > 7 || v > 7 ? null : screen[v * 8 + u]);
  const dy = byWhite === whiteBottom ? 1 : -1;        // the attacking pawn stands one row further from its own side
  for (const dx of [-1, 1]) { const p = get(x + dx, y + dy); if (p && own(p) && kind(p) === 'p') return true; }
  for (const [u, v] of [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]) { const p = get(x + u, y + v); if (p && own(p) && kind(p) === 'n') return true; }
  for (let u = -1; u <= 1; u++) for (let v = -1; v <= 1; v++) { if (!u && !v) continue; const p = get(x + u, y + v); if (p && own(p) && kind(p) === 'k') return true; }
  for (const [u, v, line] of [[1, 0, 'r'], [-1, 0, 'r'], [0, 1, 'r'], [0, -1, 'r'], [1, 1, 'b'], [1, -1, 'b'], [-1, 1, 'b'], [-1, -1, 'b']]) {
    for (let k = 1; k < 8; k++) {
      const p = get(x + u * k, y + v * k);
      if (p == null) break;
      if (p === '') continue;
      if (own(p) && (kind(p) === line || kind(p) === 'q')) return true;
      break;
    }
  }
  return false;
}

/**
 * The checks a reading must pass before a move may be shown for it. screen: 64 FEN letters as in the picture.
 * Returns { ok, why, check: { w, b } } where check says which king is attacked.
 *   one king a side, the kings not next to each other, no pawn on the first or last row, at most 8 pawns and 16
 *   pieces a side, extra queens, rooks, bishops and knights only for missing pawns, not both kings in check,
 *   and with a turn given: the side that just moved is not in check.
 */
export function checkRules(screen, orientation = 'white', turn = null) {
  const n = {}, kings = { K: -1, k: -1 };
  for (let i = 0; i < 64; i++) {
    const ch = screen[i]; if (!ch) continue;
    n[ch] = (n[ch] ?? 0) + 1;
    if (ch === 'K' || ch === 'k') kings[ch] = i;
    if ((ch === 'P' || ch === 'p') && (i < 8 || i >= 56)) return { ok: false, why: 'a pawn on the first or last row' };
  }
  if (n.K !== 1 || n.k !== 1) return { ok: false, why: 'not one king a side' };
  for (const side of ['PNBRQK', 'pnbrqk']) {
    const c = (k) => n[side[k]] ?? 0, pawns = c(0), all = pawns + c(1) + c(2) + c(3) + c(4) + 1;
    if (pawns > 8 || all > 16) return { ok: false, why: 'too many pieces' };
    if (Math.max(0, c(1) - 2) + Math.max(0, c(2) - 2) + Math.max(0, c(3) - 2) + Math.max(0, c(4) - 1) > 8 - pawns) return { ok: false, why: 'more promoted pieces than missing pawns' };
  }
  if (Math.max(Math.abs((kings.K & 7) - (kings.k & 7)), Math.abs((kings.K >> 3) - (kings.k >> 3))) <= 1) return { ok: false, why: 'the kings touch' };
  const wb = orientation !== 'black', check = { w: attacked(screen, kings.K, false, wb), b: attacked(screen, kings.k, true, wb) };
  if (check.w && check.b) return { ok: false, why: 'both kings in check', check };
  if (turn && check[turn === 'w' ? 'b' : 'w']) return { ok: false, why: 'the side that just moved is in check', check };
  return { ok: true, why: null, check };
}

/** A full FEN the tracker can take: castling is taken as allowed when king and rook stand at home, as the tracker does. */
export function buildFen(screen, orientation, turn, lastMove = null) {
  const rows = placementOf(screen, orientation), at = (name) => screen[indexOf(name, orientation)];
  let castle = '';
  if (at('e1') === 'K') { if (at('h1') === 'R') castle += 'K'; if (at('a1') === 'R') castle += 'Q'; }
  if (at('e8') === 'k') { if (at('h8') === 'r') castle += 'k'; if (at('a8') === 'r') castle += 'q'; }
  let ep = '-';
  if (lastMove && lastMove[0] === lastMove[2] && Math.abs(lastMove[1] - lastMove[3]) === 2 && at(lastMove.slice(2, 4)).toLowerCase() === 'p') ep = lastMove[0] + (+lastMove[1] + +lastMove[3]) / 2;
  for (const e of ep === '-' ? ['-'] : [ep, '-']) {
    try { return new Chess(`${rows} ${turn} ${castle || '-'} ${e} 0 1`).fen(); } catch { /* try without en passant */ }
  }
  return null;
}

// ---------------------------------------------------------------- what a reader said, in one shape

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
const LETTER = { wP: 'P', wN: 'N', wB: 'B', wR: 'R', wQ: 'Q', wK: 'K', bP: 'p', bN: 'n', bB: 'b', bR: 'r', bQ: 'q', bK: 'k' };
const NOTHING = (who, reason) => ({ who, has: false, sure: false, reason: reason ?? null, unsure: [] });

/** A reading of the tracker: the result of readNow, a 'read' event, or { ok: false, reason }. */
export function fromTracker(a, O = DEFAULTS) {
  if (!a || a.ok === false || !a.fen) return NOTHING('A', a?.reason);
  const [placement, turn] = a.fen.split(' '), orientation = a.orientation ?? 'white', screen = screenOf(placement, orientation);
  const unsure = a.unsureSquares ?? a.doubtful ?? [], confidence = a.confidence ?? 0;
  return {
    who: 'A', has: true, sure: confidence >= O.aSure, screen, key: screen.join(','), orientation, orientationKnown: true,
    // The tracker's reader also calls the turn known from ONE tinted square (a clicked piece). Measured, that is the
    // moved piece of a half hidden highlight more often than not, so only a whole highlighted move counts here.
    turn: a.turn ?? turn, turnKnown: a.turnKnown !== false && (a.lastMove != null || placement === START), lastMove: a.lastMove ?? null, confidence, unsure, inMotion: false, reason: null, look: a.look ?? null,
  };
}
/** A reading of vision/reader-ml.js readBoard. hint: the colour at the bottom to use when the reader cannot tell. */
export function fromLearned(b, O = DEFAULTS, hint = null) {
  if (!b || !b.placement) return NOTHING('B', b ? 'no-position' : null);
  let orientation = b.orientation ?? 'white', lastMove = b.lastMove ?? null, unsure = b.unsure ?? [], turn = b.turn;
  const screen = b.squares ? b.squares.map((s) => (s.piece ? LETTER[s.piece] : '')) : screenOf(b.placement, orientation);
  if (b.orientationKnown === false && hint && hint !== orientation) {
    // the same picture seen from the other side: the squares get their other names
    const turned = (name) => nameAt(indexOf(name, orientation), hint);
    if (lastMove) lastMove = turned(lastMove.slice(0, 2)) + turned(lastMove.slice(2, 4));
    unsure = unsure.map(turned);
    if (!b.turnKnown) turn = hint === 'white' ? 'w' : 'b';
    orientation = hint;
  }
  const confidence = b.confidence ?? 0, repaired = b.repaired?.length ?? 0;
  return {
    who: 'B', has: b.legalCounts !== false, screen, key: screen.join(','), orientation, orientationKnown: b.orientationKnown !== false || !!hint,
    sure: b.legalCounts !== false && !unsure.length && !repaired && !b.inMotion && confidence > O.bSure,
    turn, turnKnown: !!b.turnKnown, lastMove, confidence, unsure, repaired, inMotion: !!b.inMotion, tinted: b.highlight?.length ?? 0, reason: b.inMotion ? 'moving' : null,
  };
}

// ---------------------------------------------------------------- the decision

const HARD_REASONS = new Set(['unclear', 'not-a-position', 'unknown-look', 'squares-do-not-match']);

/**
 * createArbiter(options).push({ own, a, b, reason, hint }) -> verdict. One push per camera frame that was read.
 *   own     the reading the tracker took by itself and the screen shows (a 'read' event), or null
 *   a       a fresh one-look reading of this picture by reader A (tracker.readNow), or null
 *   b       what reader B says about this picture (reader-ml.js readBoard), or null
 *   reason  why the tracker has no reading ('unclear', 'checking', 'moving', ...), when it said so
 *   hint    the colour at the bottom of the game that was followed before, for positions that do not show it
 * verdict: {
 *   action  'accept' | 'again' (one more look) | 'doubt' (the readers disagree) | 'hold' (nobody is sure),
 *   ok      true with 'accept': fen, orientation, turn, turnKnown, confidence, unsureSquares, look (the piece look of reader A, when it took part)
 *   by      'both' | 'B' | 'A' | 'vote', who decided
 *   same    the accepted position is the one `own` showed
 *   retract `own` is shown and must be taken off the screen (the readers disagree about it)
 *   squares the squares the readers differ on
 *   again   ask again with the next frame
 *   hard    conditions looked hard, why  a few words for the debug hook
 * }
 */
export function createArbiter(options = {}) {
  const O = { ...DEFAULTS, ...options };
  let cand = null, votes = null, voteFrames = 0, ownCounted = null, looks = 0, againstRun = 0;

  function reset() { cand = null; votes = null; voteFrames = 0; ownCounted = null; looks = 0; againstRun = 0; }
  const legal = (r) => r.has && checkRules(r.screen, r.orientation).ok;
  const differ = (x, y, orientation) => { const out = []; for (let i = 0; i < 64; i++) if (x.screen[i] !== y.screen[i]) out.push(nameAt(i, orientation)); return out; };
  const out = (action, extra) => ({ action, ok: false, by: null, same: false, retract: false, squares: null, again: action !== 'accept', hard: false, why: '', looks, ...extra });

  // Which way round and whose turn, from all readings of the winning position. The rule asked for was: believe the
  // reader that saw the last-move highlight, and call the turn a guess when they contradict each other. Measured on
  // 15,000 frames, the trained reader had the colour at the bottom right every time and the turn wrong once in 12,000,
  // while the tracker's reader had the bottom wrong in 4 of 1000 and "saw" a highlighted move that was not there in
  // 6 of 100 readings. So B's side and B's highlight are the ones that count, and A's highlight only when A is sure
  // and B saw none, and then as a guess.
  function settle(list, hint) {
    const b = list.find((r) => r.who === 'B'), a = list.find((r) => r.who === 'A'), aSaw = a && a.sure && a.lastMove ? a : null;
    // (B's side is taken even when B says it is not certain of it: with the hint of the game followed before when
    // there is one, see fromLearned. In the measurements A was wrong in exactly those bare endgames.)
    const orientation = (b ?? a).orientation;
    const guessed = list.some((r) => r.orientation !== orientation);
    let turn, turnKnown, lastMove = null;
    const from = (r) => (r.lastMove && r.orientation === orientation ? r.lastMove : null);
    if (b?.turnKnown) { turn = b.turn; turnKnown = !guessed && !(aSaw && aSaw.turnKnown && aSaw.turn !== b.turn); lastMove = from(b); }
    else if (!b && a.turnKnown) { turn = a.turn; turnKnown = true; lastMove = from(a); }
    else if (placementOf(list[0].screen, orientation) === START) { turn = 'w'; turnKnown = true; }
    else if (aSaw?.turnKnown) { turn = aSaw.turn; turnKnown = false; lastMove = from(aSaw); }       // B saw no highlight: A's is a guess
    else { turn = orientation === 'white' ? 'w' : 'b'; turnKnown = false; }
    return { orientation, turn, turnKnown, lastMove };
  }

  function accept(list, by, own, hint, extra = {}) {
    const r = list[0], s = settle(list, hint);
    let rules = checkRules(r.screen, s.orientation, s.turn);
    if (!rules.ok && rules.check && !s.turnKnown && !(rules.check.w && rules.check.b)) {
      // the turn was a guess and the other side is in check: then it is that side's move
      s.turn = s.turn === 'w' ? 'b' : 'w'; s.lastMove = null;
      rules = checkRules(r.screen, s.orientation, s.turn);
      if (rules.ok) s.turnKnown = true;
    }
    const fen = rules.ok ? buildFen(r.screen, s.orientation, s.turn, s.lastMove) : null;
    if (!fen) return out('hold', { why: `breaks the rules: ${rules.why ?? 'not a position'}`, squares: null, ...extra.hold });
    cand = null; votes = null; voteFrames = 0; ownCounted = null;
    const a = list.find((x) => x.who === 'A');
    return out('accept', {
      ok: true, by, fen, orientation: s.orientation, turn: s.turn, turnKnown: s.turnKnown, lastMove: s.lastMove,
      confidence: by === 'both' ? Math.max(0.99, ...list.map((x) => x.confidence)) : by === 'vote' ? 0.9 : r.confidence,
      unsureSquares: by === 'A' && a ? a.unsure.slice() : [], look: a?.look ?? null,
      same: !!own && own.key === r.key && own.orientation === s.orientation && own.turn === s.turn,
      why: extra.why ?? '', hard: !!extra.hard,
    });
  }

  function vote(own, A, B, hint) {
    if (!votes) { votes = new Map(); voteFrames = 0; ownCounted = null; }
    voteFrames++;
    const add = (r) => { const v = votes.get(r.key) ?? { n: 0, list: [] }; v.n++; if (!v.list.some((x) => x.who === r.who)) v.list.push(r); votes.set(r.key, v); };
    // the reading on the screen is one look, it counts once however long it stays there
    if (own && own.sure && ownCounted !== own.key) { ownCounted = own.key; add(own); }
    if (A && A.sure) add(A);
    if (B && B.sure) add(B);
    const order = [...votes.values()].sort((x, y) => y.n - x.n), top = order[0], next = order[1], total = order.reduce((s, v) => s + v.n, 0);
    const wins = top && top.n >= O.majority && (top.n - (next?.n ?? 0) >= O.lead || (voteFrames >= O.window && top.n * 2 > total));
    if (wins) return accept(top.list, 'vote', own, hint, { why: `${top.n} of ${total} looks`, hard: true });
    const squares = top && next ? differ(top.list[0], next.list[0], (own ?? top.list[0]).orientation) : null;
    if (voteFrames >= O.window) { votes = null; voteFrames = 0; ownCounted = null; }      // no majority: start over with fresh looks
    return out('doubt', { retract: !!own, squares, hard: true, why: `the readers disagree${squares ? ' on ' + squares.join(' ') : ''}` });
  }

  function push({ own = null, a = null, b = null, reason = null, hint = null } = {}) {
    looks++;
    const keepLegal = (r) => (r && r.has && !legal(r) ? NOTHING(r.who, 'not-a-position') : r);
    const Own = keepLegal(own ? fromTracker(own, O) : null), A = keepLegal(a ? fromTracker(a, O) : null), B = keepLegal(fromLearned(b, O, hint));
    const As = [Own, A].filter((r) => r && r.has);
    if (votes) return vote(Own?.has ? Own : null, A, B, hint);

    // 1. the same on every square
    const twin = B.has ? As.find((r) => r.key === B.key) : null;
    // (two weak readings that agree can share one mistake, a pale pawn washed out by glare: one of them must be sure)
    if (twin && !B.inMotion && (B.sure || twin.sure)) return accept([B, twin], 'both', Own, hint, { why: 'both readers say the same' });

    if (B.sure) {
      // 2. sure against sure
      if (As.some((r) => r.sure && r.key !== B.key)) return vote(Own?.has ? Own : null, A, B, hint);
      // 3. B alone
      const hard = HARD_REASONS.has(reason) || As.length > 0 || (B.tinted > 0 && !B.lastMove);
      if (B.confidence < O.aloneConfidence) return out('hold', { hard: true, why: 'the trained reader is only just sure and the tracker does not say the same', squares: Own?.has ? differ(Own, B, Own.orientation) : null });
      if (cand && cand.key === B.key && cand.orientation === B.orientation) cand.n++; else cand = { key: B.key, orientation: B.orientation, n: 1, age: 0 };
      if (cand.n >= (hard ? O.looksHard : O.looksEasy)) return accept([B], 'B', Own, hint, { why: cand.n > 1 ? `the trained reader, ${cand.n} looks` : 'the trained reader', hard });
      return out('again', { hard, why: 'the trained reader is sure, one more look', squares: Own?.has ? differ(Own, B, Own.orientation) : null });
    }
    if (cand && ++cand.age >= O.keepLooks) cand = null;

    // 4. A is sure and B is not: A's reading stays unless B is sure of another piece on some square
    const sureA = Own?.sure ? Own : A?.sure ? A : null;
    if (sureA) {
      const against = B.has && !B.inMotion ? differ(sureA, B, sureA.orientation).filter((s) => !B.unsure.includes(s)) : [];
      if (!against.length) return sureA === Own
        ? accept([Own], 'A', Own, hint, { why: 'the tracker is sure, the trained reader is not' })
        : out('hold', { why: 'the tracker will read it', again: true });
      // the squares are marked. A few more pictures are asked for, then the marks stay and the asking stops
      return out('doubt', { squares: against, why: `the trained reader sees something else on ${against.join(' ')}`, hard: true, again: ++againstRun < O.window });
    }
    // 5. nobody is sure
    return out('hold', { squares: Own?.has ? Own.unsure.slice(0, 8) : null, why: B.inMotion ? 'a piece is moving' : 'nobody is sure', hard: true });
  }

  return { push, reset, options: O };
}

// ---------------------------------------------------------------- what the controller asks

/**
 * createSecondReader({ readB, readA, options }) -> secondReader(boardRGBA, context), for the controller option.
 *   readB(boardRGBA, size) -> the result of reader-ml.js readBoard, or a promise of it (a worker)
 *   readA(boardRGBA) -> the result of tracker.readNow, optional. Asked only while the tracker has no reading.
 *   context: { own, tracker: tracker.state(), shown: fen on the screen or null, orientation, look: id of this look }
 * It answers with a verdict of createArbiter (plus ms and waitMs), or null when it is still busy with the picture before.
 */
/**
 * What the tracker shows right now, as a reading for the arbiter: the reading it just took (context.own), or the
 * position it follows and doubts (its squares do not match the picture), or null while it shows nothing.
 */
export function ownReading(ctx) {
  if (ctx.own) return ctx.own;
  const st = ctx.tracker;
  if (!ctx.shown || !st || st.phase === 'searching') return null;
  return { fen: ctx.shown, orientation: ctx.orientation, confidence: st.phase === 'unsure' ? 0 : st.confidence ?? 0, unsureSquares: st.squares ?? [], turnKnown: st.turnKnown, lastMove: st.lastMove ?? null };
}

export function createSecondReader({ readB, readA = null, options = {}, now = () => performance.now() } = {}) {
  if (!readB) throw new Error('createSecondReader needs readB');
  const arbiter = createArbiter(options);
  const counts = { asked: 0, answered: 0, busy: 0, failed: 0, accept: 0, both: 0, B: 0, A: 0, vote: 0, again: 0, doubt: 0, hold: 0, retract: 0, msB: 0, msA: 0 };
  let look, busy = false, last = null;

  async function secondReader(board, ctx = {}) {
    if (busy) { counts.busy++; return null; }
    busy = true; counts.asked++;
    try {
      if (ctx.look !== look) { look = ctx.look; arbiter.reset(); }
      const size = Math.sqrt(board.length >> 2) | 0, t0 = now(), st = ctx.tracker ?? null;
      const answer = Promise.resolve(readB(board, size)).then((b) => ({ b, ms: now() - t0 }));
      const own = ownReading(ctx);
      let a = null, msA = 0;
      if (!own && readA) { const t1 = now(); try { a = readA(board); } catch { a = null; } msA = now() - t1; }
      const { b, ms } = await answer;
      const verdict = arbiter.push({ own, a, b, reason: st?.reason ?? null, hint: ctx.orientation ?? null });
      counts.answered++; counts[verdict.action]++; counts.msB += ms; counts.msA += msA;
      if (verdict.ok) counts[verdict.by]++;
      if (verdict.retract) counts.retract++;
      // Nobody is sure: the next picture is asked for a little later, so a hard board does not keep the phone busy.
      // After an answer that settles it there is nothing to ask for a while (a doubt of the tracker that stays).
      last = { ...verdict, ms: { b: ms, a: msA }, waitMs: verdict.action === 'hold' ? 60 : verdict.again ? 0 : 400 };
      return last;
    } catch (err) {
      counts.failed++;
      throw err;
    } finally { busy = false; }
  }
  secondReader.reset = () => { arbiter.reset(); look = undefined; };
  /** For the debug hook: how often it was asked, who decided, and the last verdict. */
  secondReader.stats = () => ({ ...counts, msB: counts.answered ? counts.msB / counts.answered : 0, msA: counts.answered ? counts.msA / counts.answered : 0, last: last && { action: last.action, by: last.by, why: last.why, hard: last.hard, looks: last.looks, squares: last.squares, ms: last.ms } });
  secondReader.options = arbiter.options;
  return secondReader;
}
