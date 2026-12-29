// Joins the parts. Every part is injected, so this file has no DOM and runs in Node with fakes.
//
// One flow, with no button: the camera looks for a board, the board is read from one look, the moves are
// shown, the game is followed move by move, the board leaves the picture, and when a board is back it is
// read again. The watcher (vision/watcher.js) drives it, this file turns its events into what the screen shows.
//
// Fast path, all in one synchronous call to frame():
//   watcher.frame (board corners, grabber.grab, tracker.push) -> brain.setPosition -> ui.set -> ui.setOverlay
// Everything else (reasons, explanations, timings, saving looks, the game line) waits for defer().
//
// explain is { reasonFor, explainMove?, explainCompare? }, finder is { findBoard }.
// sourceSize() -> [w, h] of the camera picture, to scale board corners from the small search picture to camera pixels.
// store is core/store.js (or storage, a stand-in for localStorage). It keeps the looks learned from a start position.
// meter is core/timings.js and watch is core/change.js. With both, every followed move gets a measured delay
// from the first changed camera frame to the drawn move, which is also what the screen shows.
// onFound(corners), onGone(), onPosition(fen, orientation) and onLook(look) are told later, off the fast path.
// probe(row) is for the test rig: it gets the cost of every frame. Leave it out in the app.
//
// What the screen gets besides the position: boardFound, corners (camera pixels, on every frame they change, through
// ui.setOverlay when the screen has it), reading, readProblem ('unknown-look', 'no-board', 'unclear'), squares
// (doubtful squares), turnGuessed, score (the Stockfish score from the user's side), flash { fen, square } when the
// user's own move was bad, others (what the other engines would play, only while that switch is on), stronger
// (Stockfish's move when it is clearly better than the marked one, only while its switch is on), replies
// (the likely reply of the other side, only while its switch is on), premove (a move he can enter while the other side
// thinks, only while its switch is on and only when it is safe), and suggestion.moves[i].reason and .explain.
import { createWatcher as makeWatcher } from './vision/watcher.js';
import { createFollower } from './vision/follow.js';
import { createGameLine } from './core/game-line.js';
import { isMistake } from './core/mistake.js';

const CALIBRATION_KEY = 'chess-helper.looks';
const POSITION_EVENTS = new Set(['start', 'read', 'move', 'correction', 'takeback']);
const UNKNOWN_LOOK = new Set(['unknown-look', 'need-start', 'looks-size-changed']);
const NO_PICTURE = Object.freeze({ rgba: null, width: 0, height: 0 });

export function createController({
  grabber, finder, tracker, brain, ui, explain,
  createWatcher = makeWatcher, secondReader = null,
  now = () => performance.now(),
  defer = (fn) => setTimeout(fn, 0),
  sourceSize = null, storage = null, store = null, meter = null, watch = null,
  onStartCamera = null, onSpeedTest = null, onFound = null, onGone = null, onPosition = null, onLook = null, probe = null,
  settings = { engineId: 'maia', level: 1 }, findEveryMs = 120, findSide = 320, historySize = 200,
  maxMoveDelayMs = 5000, flashWithinMs = 2000, readPatienceMs = 2500, askPatienceMs = 1500,
  steadyAfter = 15, steadyEvery = 4, deadBand = 0.5, boardSize = 128,
  follower = null, share = 0.6, recheckEvery = 45, lead = 0.5,
}) {
  // A grabber that reads the board region once per frame (grabber.band) gets the cheap corner follower.
  const follow = grabber.band ? follower ?? createFollower() : null;
  let current = { ...settings };
  let fen = null, orientation = null, phase = 'searching';
  let suggestion = null, selectedUci = null;
  let others = null;        // [{ id, uci, san, cp | mate, pv, reason?, explain? }] for the shown position, or null
  let stronger = null;      // { id, uci, san, cp | mate, pv, reason?, explain? } for the shown position, or null
  let replies = null;       // [{ after, uci, san, p?, by }] for the shown position, or null. after null: the other side is to move
  let premove = null;       // { uci, san, cp | mate, after, afterSan } while the other side is to move, or null
  let offered = null;       // { fen, uci, next }: the last premove that was shown, where, and the position their move led to
  let generation = 0;       // goes up when the shown position changes, so late answers can be dropped
  let running = false, disposed = false;
  const history = [], looks = [];
  const line = createGameLine();
  // ---- the score of the position, and the check of the user's own move ----
  let score = null, scoreNow = false;      // scoreNow: the score is of the shown position, not still the one before
  let check = null;                        // { g, t, best, square } while the user's last move waits for its verdict
  let flashed = false;

  // ---- what the camera sees ----
  let inView = false;             // the watcher follows a board
  let applied = null;             // the corners the grabber uses, in pixels of the small search picture
  let cornersFull = null;         // the same in camera pixels, for the screen
  let fullW = 0, fullH = 0, srcW = 0, srcH = 0;
  let nextSearchAt = -Infinity;   // looking for a board costs many ms, so it is spaced out
  let steadyRun = 0, sinceCheck = 0, sinceLast = 9, missRun = 0;   // sinceLast: frames since the corners were last checked
  let work = 0, period = 33, lastStart = -1, debt = 0, drops = 0;   // how busy the frames keep the page
  // the cheap corner follower: the band of the frame in work, where the board was aimed at, and the last two
  // measured corner sets with their times (camera pixels), for guessing where the board is in the next frame
  let strip = null, aim = null, viaBand = false, tNow = 0, sinceSure = 0, checks = 0, skips = 0, fallbacks = 0;
  let lastC = null, prevC = null, tLast = 0, tPrev = 0;
  let early = null, waiting = false;     // the band that was asked for before the frame's work, and a frame that waits for its pixels
  // scratch of the frame in work
  let shot = null, findMs = 0, grabMs = 0, missed = false;
  const blank = new Uint8ClampedArray(boardSize * boardSize * 4);
  // ---- the look in progress ----
  let reading = false, problem = null, squares = null, fromTracker = false, turnGuessed = false;
  let seenAt = -1, askedAt = -1, look = null;
  let shownCorners = null;
  const sent = {};

  const later = (fn) => defer(() => { if (!disposed) fn(); });
  const fail = (what, err) => ui.set({ message: `${what} (${err?.message ?? err})` });
  const far = (a, b) => {
    let m = 0;
    for (let i = 0; i < 4; i++) m = Math.max(m, Math.abs(a[i][0] - b[i][0]), Math.abs(a[i][1] - b[i][1]));
    return m;
  };

  // Board corners while a board is followed. A hand never holds still, so they are checked on every frame: a
  // picture that is cut out with the corners of an older frame would be shifted, and the tracker would see every
  // square change. Only a phone that stands still (the corners did not move for a while) is checked less often.
  function checkDue() {
    if (missRun || steadyRun < steadyAfter) return true;      // moving, or the board was not where it should be
    if (++sinceCheck < steadyEvery) return false;
    sinceCheck = 0;
    return true;
  }
  // Where the board should be in the frame in work: the last measured corners, moved on by a part of the last
  // motion (a hand that drifts keeps drifting, a hand that trembles does not). A standing phone: where it was.
  function predict() {
    if (steadyRun >= steadyAfter || !lastC) return cornersFull;
    const span = tLast - tPrev, since = tNow - tLast;
    if (!prevC || !(span > 0 && span < 120 && since > 0 && since < 120)) return lastC;
    const k = lead * since / span;
    return lastC.map((c, i) => [c[0] + k * (c[0] - prevC[i][0]), c[1] + k * (c[1] - prevC[i][1])]);
  }
  function measured(c) {
    prevC = lastC; tPrev = tLast;
    lastC = c; tLast = tNow;
  }
  // The two functions the watcher calls. A frame that is not due costs nothing: no picture is taken and the
  // corners stay as they are.
  function full() {
    const t = now();
    viaBand = false;
    if (inView && follow && cornersFull && fullW && srcW) {
      // One read of the board region. The corners are followed in it and the board is cut out of it.
      // (a grabber that reads the camera's own planes was asked before the work began and has answered by now)
      if (early) { strip = early; early = null; }
      else { aim = predict(); strip = grabber.band(aim); }
      grabMs += now() - t;
      if (!strip) return null;
      viaBand = true;
      return strip;
    }
    if (inView ? !checkDue() : t < nextSearchAt) return NO_PICTURE;
    const f = grabber.grabFull(findSide);
    findMs += now() - t;
    if (!f) return null;
    fullW = f.width; fullH = f.height;
    return f;
  }
  // The corner check on the band. Returns what findBoard returns, in the pixel units of the search picture.
  function followBoard(hint) {
    const t = now();
    const standing = steadyRun >= steadyAfter;
    // A phone on a stand: when nothing moved on the grid lines since the corners were last measured, there is nothing to check.
    if (standing && ++sinceSure < recheckEvery && !follow.moved(strip)) { skips++; findMs += now() - t; return { corners: applied, score: 1 }; }
    let r = follow.follow(strip, aim);
    if (!r) r = follow.follow(strip, cornersFull, { half: 12 });      // a jerk: look further around the old place
    checks++;
    sinceLast = 0;
    if (!r) {
      // Not found near the old place. The full search has the last word (a board that jumped, or one that left).
      fallbacks++;
      follow.forget(); lastC = prevC = null;
      findMs += now() - t;
      const f = grabber.grabFull(findSide);
      if (!f) return null;
      fullW = f.width; fullH = f.height;
      viaBand = false;
      return findBoard(f.rgba, f.width, f.height, hint);
    }
    missRun = 0;
    const kx = fullW / srcW || 1, ky = fullH / srcH || 1;
    const c = r.corners.map(([x, y]) => [x * kx, y * ky]);
    measured(r.corners);
    // Inside the dead band the old corners stay, so a phone on a stand gives the tracker the very same view every frame.
    if (applied && hint === applied && far(c, applied) < deadBand) {
      if (++steadyRun >= steadyAfter) { sinceSure = 0; follow.signature(strip, cornersFull); }
      findMs += now() - t;
      return { corners: applied, score: 1 };
    }
    steadyRun = 0;
    follow.forget();
    findMs += now() - t;
    return { corners: c, score: 1, exact: r.corners };
  }
  let exact = null;        // the corners of the frame in work in camera pixels, when the follower measured them
  function findBoard(rgba, width, height, hint) {
    if (viaBand && hint) { const r = followBoard(hint); exact = r?.exact ?? null; return r; }
    exact = null;
    if (!rgba) return hint ? { corners: hint, score: 1 } : null;
    const t = now();
    // corners from the frame just before need only a small fix
    const r = finder.findBoard(rgba, width, height, hint && sinceLast === 1 ? { corners: hint, quick: true } : hint);
    const ms = now() - t;
    sinceLast = 0;
    findMs += ms;
    if (!hint) { nextSearchAt = now() + Math.min(600, Math.max(findEveryMs, 2 * findMs)); return r; }
    if (!r) { missed = true; missRun++; return r; }
    missRun = 0;
    // Inside the dead band the old corners stay, so a phone on a stand gives the tracker the very same view every frame.
    if (applied && hint === applied && far(r.corners, applied) < deadBand) { steadyRun++; return { corners: applied, score: r.score }; }
    steadyRun = 0;
    return r;
  }
  function board(corners) {
    if (corners !== applied) {
      applied = corners;
      const [w, h] = sourceSize?.() ?? [fullW, fullH];
      const sx = (w || fullW) / fullW, sy = (h || fullH) / fullH;
      cornersFull = exact ?? corners.map(([x, y]) => [x * sx, y * sy]);
      grabber.setCorners(cornersFull);
      if (!exact) { lastC = prevC = null; follow?.forget(); }      // corners from the full search: the motion is not known
    }
    const t = now();
    // with a band in hand the board is cut out of it, the picture is not read a second time
    shot = follow ? grabber.warp(cornersFull) : grabber.grab();
    grabMs += now() - t;
    return shot ? shot.board : blank;
  }
  const watcher = createWatcher({ tracker, findBoard });

  // ---- the marks on the camera picture ----
  // Called on every frame. It only does something when the corners changed, and then it is one call.
  function overlay() {
    const c = inView && !missed ? cornersFull : null;
    if (c === shownCorners) return;
    shownCorners = c;
    if (ui.setOverlay) ui.setOverlay({ corners: c, orientation: orientation ?? 'white' });
    else ui.set({ corners: c });
  }

  // ---- the words the screen shows around the position ----
  function uiPhase() {
    // A game that was read stays on the screen while the board is away or is being read again.
    if (!inView || phase === 'searching') return fen ? 'lost' : 'searching';
    if (phase === 'tracking' && squares?.length) return 'unsure';
    return phase;
  }
  function status(patch = {}) {
    const next = { phase: uiPhase(), boardFound: inView, reading, readProblem: problem, squares, turnGuessed };
    for (const k in next) if (sent[k] !== next[k]) patch[k] = sent[k] = next[k];
    return patch;
  }
  function sendStatus() {
    const patch = status();
    for (const k in patch) { ui.set(patch); return; }
  }

  // ---- reasons and explanations, never on the path of the move ----
  const words = new Map();    // position, move and line -> { reason, explain }
  const wordKey = (f, m, best) => `${f}|${m.uci}|${m.pv ? m.pv.slice(0, 4).join(' ') : ''}|${m.mate ?? ''}|${m.cp == null ? '' : Math.round(m.cp / 40)}|${best ? best.uci : ''}`;
  // Cheap: puts the words that are already known on the moves. prev is the answer shown before for the same
  // position, its words stay until the new ones are worked out, so the text never blinks away.
  function dress(s, prev) {
    if (!s?.moves?.length) return s;
    const best = s.moves[0];
    let changed = false;
    const moves = s.moves.map((m, i) => {
      const w = words.get(wordKey(s.fen ?? fen, m, i ? best : null)) ?? prev?.moves?.find((p) => p.uci === m.uci);
      if (!w) return m;
      const reason = m.reason || w.reason, text = w.explain;
      if (reason === m.reason && (text === undefined || text === m.explain)) return m;
      changed = true;
      return { ...m, ...(reason ? { reason } : null), ...(text !== undefined ? { explain: text } : null) };
    });
    return changed ? { ...s, moves } : s;
  }
  function makeWords(f, m, best, all, lastMove) {
    const ctx = { pv: m.pv, cp: m.cp, mate: m.mate, bestCp: (best ?? m).cp, humanP: m.humanP, lastMove };
    let reason = m.reason || '', text = '';
    if (!reason) try { reason = explain.reasonFor?.(f, m.uci, ctx) || ''; } catch { /* a move without a reason is still a good move */ }
    try { text = explain.explainMove?.(f, m.uci, ctx) || ''; } catch { /* no words */ }
    if (best && explain.explainCompare) {
      try {
        const why = explain.explainCompare(f, best, m, { alternatives: all, bestCp: best.cp, mate: best.mate, pv: best.pv, lastMove });
        if (why) text = text && text.length + why.length < 170 ? `${text} ${why}` : why;
      } catch { /* the move's own words stay */ }
    }
    return { reason, explain: text };
  }
  // The same for the moves of the other engines. A move that is among the shown ones needs no words of its own.
  function dressOthers(list, prev = null) {
    const best = suggestion?.moves?.[0] ?? null;
    let changed = false;
    const out = list.map((m) => {
      const w = words.get(wordKey(fen, m, best)) ?? prev?.find((p) => p.uci === m.uci);
      if (!w || (w.reason === m.reason && w.explain === m.explain)) return m;
      changed = true;
      return { ...m, reason: w.reason, explain: w.explain };
    });
    return changed ? out : list;
  }
  // One move per turn of the event loop, so camera frames get in between.
  function queueWords() {
    const g = generation;
    const step = () => {
      const s = suggestion;
      if (g !== generation || !s?.moves?.length) return;
      const f = s.fen ?? fen, best = s.moves[0];
      const i = s.moves.findIndex((m, k) => !words.has(wordKey(f, m, k ? best : null)));
      const more = i < 0 && stronger ? [...(others ?? []), stronger] : others;
      const other = i < 0 ? more?.find((o) => !s.moves.some((m) => m.uci === o.uci) && !words.has(wordKey(f, o, best))) : null;
      if (i < 0 && !other) return;
      const m = other ?? s.moves[i];
      let lastMove = null;
      try { lastMove = tracker.state().lastMove ?? null; } catch { /* not known */ }
      if (words.size > 400) words.clear();
      words.set(wordKey(f, m, i ? best : null), makeWords(f, m, i ? best : null, s.moves, lastMove));
      if (other) {
        const o = others && dressOthers(others);
        if (o !== others) { others = o; ui.set({ others }); }
        const [b] = stronger ? dressOthers([stronger]) : [null];
        if (b !== stronger) { stronger = b; ui.set({ stronger }); }
        later(step);
        return;
      }
      const d = dress(s);
      if (d !== s) { suggestion = d; ui.set({ suggestion }); }
      later(step);
    };
    later(step);
  }

  // ---- how long a look takes, from the board in the picture to the drawn moves ----
  const top = (s) => (s?.moves ?? []).map((m) => m.uci).join(' ');
  function noteAnswer(s) {
    if (!look || look.fen !== fen || !s?.moves?.length) return;
    const t = now();
    if (look.firstAt == null) { look.firstAt = t; look.firstStage = s.stage; look.firstBy = s.moves[0].by ?? null; }
    if (look.checkedAt == null && (s.stage === 'refined' || s.stage === 'table')) look.checkedAt = t;
    if (look.moves !== top(s) || look.finalAt == null) { look.moves = top(s); look.finalAt = t; look.finalStage = s.stage; look.finalBy = s.moves[0].by ?? null; look.best = s.moves[0].uci; }
    look.updates = (look.updates ?? 0) + 1;
  }

  // Fast path. Looks the answer up and draws it. Returns the two times it took.
  // played is { fresh, from, mine } for a camera event: a fresh reading, the one move that led here, and
  // whether that was the user's own move.
  function showPosition(newFen, newOrientation, played = null) {
    const prev = newFen === fen ? suggestion : null;   // the same position again: what is shown stays valid
    const side = orientation, had = fen;
    const other = newFen !== fen || (newOrientation ?? side) !== side;
    const drop = { ...(others && other && { others: null }), ...(stronger && other && { stronger: null }), ...(replies && other && { replies: null }), ...(premove && other && { premove: null }) };
    // A premove the app itself offered is never called a mistake.
    const wasOffered = !!offered && played?.from?.fen === offered.next && played.from.uci === offered.uci;
    if (other && offered) offered = !offered.next && played?.from?.fen === offered.fen ? { ...offered, next: newFen } : null;
    const best = played?.mine && !wasOffered ? brain.known?.(played.from.fen)?.best ?? null : null;
    fen = newFen;
    orientation = newOrientation ?? orientation ?? 'white';
    selectedUci = null;
    if (other) others = stronger = replies = premove = null;
    generation++;
    const t0 = now();
    suggestion = dress(brain.setPosition(fen, { myColor: orientation === 'black' ? 'b' : 'w', from: played?.from }) ?? (prev?.fen === fen ? prev : null), prev);
    const s = brain.score?.() ?? null;
    scoreNow = !!s;
    // until the new score is in the bar keeps the old one, but not across a fresh reading or a change of sides
    score = s ?? (had && side === orientation && !played?.fresh ? score : null);
    check = best ? { g: generation, t: t0, best, square: played.from.uci.slice(2, 4) } : null;
    const t1 = now();
    ui.set(status({
      fen, orientation, turn: fen.split(' ')[1], score, ...(flashed && !played?.from && { flash: null }), ...drop,
      suggestion, selectedUci: null, lineTree: null, message: '',
    }));
    const t2 = now();
    noteAnswer(suggestion);
    queueWords();
    if (onPosition) { const g = generation; later(() => { if (g === generation) onPosition(fen, orientation); }); }
    return { lookup: t1 - t0, draw: t2 - t1 };
  }

  // The user's move gets its verdict when the score is in and the still picture has confirmed the move (the tracker
  // decides a move while the piece still slides, and may correct it). A newer position drops the question.
  function judge(state) {
    if (check.g !== generation || now() - check.t > flashWithinMs) { check = null; return; }
    if (!scoreNow || state.phase !== 'tracking' || state.confidence !== 1 || squares?.length) return;
    const { best, square } = check;
    check = null;
    if (isMistake(best, score)) { flashed = true; ui.set({ flash: { fen, square } }); }
  }

  function saveLooks() {
    if (!storage && !store) return;
    later(() => {
      try {
        const saved = tracker.exportCalibration();
        if (store) { if (saved && typeof saved.then !== 'function') store.set('calibration', saved); }
        else storage.setItem(CALIBRATION_KEY, JSON.stringify(saved));
      } catch { /* full or blocked */ }
    });
  }

  // ---- where a reading of the board comes from ----
  // The tracker reads the board by itself and says so with a 'read' event. takeReading is the one place such a
  // reading enters the app, whoever made it. A second reader plugs in as
  //   secondReader(boardRGBA, context) -> a verdict, or null, or a promise of it
  // It is asked off the fast path about the picture the tracker saw, never inside a camera frame.
  function takeReading(r) {
    squares = r.unsureSquares?.length ? r.unsureSquares.slice(0, 8) : null;
    fromTracker = false;
    turnGuessed = r.turnKnown === false;
    reading = false; problem = null; askedAt = -1;
    if (look && look.readAt == null) { look.readAt = now(); look.source = r.source ?? null; look.kept = r.kept ?? null; look.lookName = r.look ?? null; look.turnKnown = r.turnKnown !== false; look.confidence = r.confidence ?? null; }
  }
  // vision/second-reader.js is that reader with the rules of who is believed. It gets (boardRGBA, { own, tracker,
  // shown, orientation, look }) and answers with a verdict: ok with a fen to go on from (same: it is what the screen
  // shows), retract (the readers are sure of different positions, nothing may be shown), squares, again.
  // askSecond(read) checks a reading the tracker took. askSecond(null) is called once a frame while there is
  // something to ask: no reading yet, a doubt of the tracker, or a check that wants one more picture.
  let asking = false, unchecked = null, uncheckedAt = 0, askAfter = 0, calm = false;
  function askSecond(own) {
    if (own) { unchecked = own; uncheckedAt = generation; } else if (unchecked && uncheckedAt !== generation) unchecked = null;
    own = unchecked;
    if (!secondReader || !shot || asking || (!own && now() < askAfter)) return;
    asking = true;
    const picture = shot.board.slice(), g = generation, l = look;
    later(async () => {
      let r = null;
      try { r = await secondReader(picture, { own, tracker: tracker.state(), shown: phase === 'searching' ? null : fen, orientation, look: l?.boardAt ?? 0 }); } catch { askAfter = now() + 500; }
      asking = false;
      if (unchecked === own && (g !== generation || !r?.again)) unchecked = null;
      if (disposed || !r || g !== generation || l !== look || !inView) return;      // the screen moved on while it read
      askAfter = now() + (r.waitMs ?? 0);
      if (l) { if (!(r.same && r.by === 'watch' && l.by)) l.by = r.by ?? l.by ?? null; l.second = r.action; }
      if (r.ok && r.fen) {
        calm = !!r.same;
        if (r.same) { tracker.agree?.(); if (squares && !fromTracker) { squares = null; sendStatus(); } return; }      // both say what the screen shows
        // the tracker goes on from this reading, and keeps the game when the reading fits it
        const ev = tracker.take ? tracker.take(r.fen, r.orientation, r) : (tracker.reset(r.fen, r.orientation), []);
        const st = tracker.state(), e = ev.find((x) => x.type === 'read');
        phase = 'tracking';
        takeReading({ ...r, ...e, source: 'second-reader', kept: e?.kept ?? false });
        if (look) look.fen = st.fen ?? r.fen;
        if (ev.length) later(() => { for (const x of ev) line.feed(x); });
        showPosition(st.fen ?? r.fen, r.orientation, { fresh: !e?.kept });
      } else if (r.retract && fen) {
        // sure of different positions: the move comes off the screen and the board is read again until they agree
        tracker.lookAgain?.(); tracker.distrust?.(fen);
        squares = r.squares?.length ? r.squares.slice(0, 8) : null; fromTracker = false;
        seenAt = now(); reading = true;
        syncFromTracker();
      } else if (own && r.squares?.length) {
        squares = [...new Set([...(squares ?? []), ...r.squares])].slice(0, 8);
        fromTracker = false;
        sendStatus();
      }
    });
  }

  function boardCame(t) {
    inView = true; missed = false; steadyRun = 0; sinceCheck = 0; missRun = 0;
    watch?.reset();
    seenAt = now(); askedAt = -1;
    if (problem) problem = null;
    look = { boardAt: seenAt, tBoard: t, fen: null, readAt: null, firstAt: null, checkedAt: null, finalAt: null };
    looks.push(look);
    if (looks.length > 50) looks.shift();
    if (onFound) { const c = cornersFull; later(() => onFound(c)); }
  }
  function boardLeft() {
    inView = false; applied = null; cornersFull = null; reading = false; missRun = 0;
    lastC = prevC = null; strip = null; follow?.forget();
    if (problem !== 'no-board') problem = null;
    look = null;
    if (onGone) later(() => onGone());
  }
  // The picture changed size (the phone was turned). Corners in the old picture mean nothing now.
  function turned() {
    watcher.reset();
    tracker.lookAgain?.();
    if (inView) boardLeft();
    nextSearchAt = -Infinity;
  }

  // What a camera event means for the score. Only one single move on from a certain position can be judged.
  function step(e, read, count, sure) {
    if (read || e.type === 'start') return { fresh: !read?.kept };
    if (e.type !== 'move' || count !== 1 || !fen || !e.uci) return null;
    const me = orientation === 'black' ? 'b' : 'w';
    return { from: { fen, uci: e.uci }, mine: sure && fen.split(' ')[1] === me && e.fen.split(' ')[1] !== me };
  }

  // Call once per camera frame. meta is what requestVideoFrameCallback gives (captureTime), when there is one.
  // Returns the timings when a new position was drawn, else null.
  function frame(meta) {
    if (disposed) return null;
    const t0 = now();
    // A slow phone lets whole frames go. Frames are dropped, never kept for later.
    // The budget: the camera frames may use up to `share` of the page's time. Every frame's work is put on a
    // bill, and time passing pays the bill off at that rate. While more than one frame's allowance is unpaid the
    // frame is let go untouched, so the screen, the answers of the engines and the taps get their turn.
    const gap = lastStart >= 0 ? Math.min(200, t0 - lastStart) : period;
    if (lastStart >= 0) period += 0.1 * (gap - period);
    lastStart = t0;
    debt = Math.max(0, debt - share * gap);
    if (debt > share * period) { drops++; if (probe) probe({ t0, dropped: true }); return null; }
    if (waiting) { drops++; return null; }       // the frame before still waits for its pixels
    let tFrame = meta ? meta.captureTime ?? meta.presentationTime ?? t0 : t0;
    if (!(tFrame <= t0)) tFrame = t0;
    tNow = tFrame;
    grabber.hold?.();        // one camera picture for everything this frame does
    // A grabber may hand the board region over a moment later (the camera's own planes, see grabber.js). It is
    // asked now, with the place the board should be at, and the work goes on when the pixels are there.
    let soon = null;
    if (grabber.prepare) {
      const following = inView && follow && cornersFull && fullW && srcW;
      early = null;
      try { soon = grabber.prepare(following ? (aim = predict()) : null); } catch { soon = null; }
    }
    if (soon && typeof soon.then === 'function') {
      waiting = true;
      const go = (b) => {
        waiting = false;
        if (disposed) { grabber.release?.(); return; }
        early = b || null;
        try { work1(t0, tFrame, now() - t0); } catch (err) { fail('A frame failed', err); } finally { early = null; grabber.release?.(); }
      };
      soon.then(go, () => go(null));
      return null;
    }
    try { return work1(t0, tFrame, 0); } finally { grabber.release?.(); }
  }
  function work1(t0, tFrame, waited) {
    shot = null; findMs = 0; grabMs = waited; missed = false; sinceLast++; strip = null; exact = null;
    if (sourceSize) {
      const [w, h] = sourceSize();
      if (w && (w !== srcW || h !== srcH)) { if (srcW) turned(); srcW = w; srcH = h; }
    }
    const events = watcher.frame({ t: tFrame, full, board });
    const t1 = now();
    if (shot) watch?.push(shot.board, tFrame);
    if (meter) {
      if (findMs) meter.mark('find', findMs);
      if (shot) { meter.mark('grab', grabMs); meter.mark('diff', Math.max(0, t1 - t0 - grabMs - findMs)); }
    }

    let position = null, trouble = null, started = false, read = null, count = 0;
    const sure = phase === 'tracking' && !turnGuessed && !squares?.length && !reading;      // the shown position was certain
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (e.type === 'board') boardCame(tFrame);
      else if (e.type === 'gone') boardLeft();
      else if (POSITION_EVENTS.has(e.type)) {
        position = e; trouble = null; count++;
        if (e.type === 'start' && !e.joined) started = true;
        if (e.type === 'read') read = e;
      } else trouble = e;
    }
    if (events.length) { const list = events; later(() => { for (const e of list) line.feed(e); }); }

    let timings = null;
    if (position) {
      phase = 'tracking';
      if (read) takeReading(read);
      else if (position.type !== 'start') { squares = null; turnGuessed = false; }
      if (look && look.fen == null) look.fen = position.fen;
      const { lookup, draw } = showPosition(position.fen, position.orientation, step(position, read, count, sure));
      const end = now();
      // The tracker does the diff and the decision in one call. It may report the split in
      // tracker.timings, otherwise the whole call counts as diff.
      const decide = tracker.timings?.decide ?? 0;
      timings = {
        grab: grabMs, diff: Math.max(0, t1 - t0 - grabMs - findMs - decide), decide, lookup, draw, total: end - t0,
        ...(findMs > 0 && { find: findMs }),
      };
      // Time the picture waited before we took it, when the grabber uses the same clock.
      if (shot && shot.tCapture <= t0) timings.camera = t0 - shot.tCapture;
      // From the first camera frame that showed the change to the drawn move. The tracker may say
      // when it first saw the change (tChange), otherwise the change watch does.
      let move = null;
      const seen = Number.isFinite(position.tChange) ? (watch?.take(), position.tChange) : watch?.take() ?? null;
      if (position.type === 'move' && !read && seen != null && end - seen >= 0 && end - seen < maxMoveDelayMs) move = end - seen;
      if (meter) {
        meter.mark('lookup', lookup); meter.mark('draw', draw);
        if (timings.camera != null) meter.mark('camera', timings.camera);
        if (move != null) meter.moveDelay(seen, end);
      }
      history.push({ type: position.type, uci: position.uci, early: position.early, ...timings, ...(move != null && { move }) });
      if (history.length > historySize) history.shift();
      // The number on the screen is the whole delay of the move when it could be measured.
      const shown = move == null ? timings : { ...timings, work: timings.total, total: move, move };
      later(() => ui.set({ timings: shown }));
      if (started) saveLooks();
      if (read && read.source !== 'start') askSecond(read);
    }

    // the marks follow the board in the same frame
    const t3 = now();
    overlay();
    if (meter) { if (shownCorners) meter.mark('overlay', now() - t3); meter.frame(); }

    const state = tracker.state();
    phase = state.phase;
    if (check) judge(state);
    if (trouble?.type === 'unsure') {
      // The tracker asks about an unknown board look early. One bad picture while the phone still swings is no
      // reason to say so on the screen, that waits until the board has been in the picture for a while (below).
      if (!UNKNOWN_LOOK.has(trouble.reason)) { squares = trouble.squares?.length ? trouble.squares : null; fromTracker = true; }
    } else if (fromTracker && phase !== 'unsure') { squares = null; fromTracker = false; }   // the tracker found its way again
    // a reader that watches looks at the followed game now and then, and at once when the tracker sees something it cannot explain
    const watching = secondReader?.watches && phase !== 'searching';
    if (watching && calm && state.restless) { calm = false; askAfter = 0; }
    if (secondReader && shot && inView && (unchecked || watching || phase === 'searching' || (phase === 'unsure' && fromTracker))) askSecond(null);
    if (inView && phase === 'searching') {
      if (!problem) {
        reading = true;
        // A board is in the picture for a while and no reading came out of it. An unknown look is said soon. A picture
        // that is only moving or not clear keeps the calm "Reading the board, hold still" for longer.
        const unknown = UNKNOWN_LOOK.has(state.reason);
        if (t0 - seenAt > (unknown ? readPatienceMs : 2.4 * readPatienceMs)) {
          problem = unknown ? 'unknown-look' : 'unclear';
          reading = false;
          askSecond(null);
        }
      }
    } else reading = false;
    if (!inView && askedAt >= 0 && t0 - askedAt > askPatienceMs) { problem = 'no-board'; askedAt = -1; }
    const patch = status();
    if (trouble?.type === 'lost') patch.message = 'Lost the board. Point the camera at it.';
    else if (trouble?.type === 'occluded') patch.message = 'Something is covering the board.';
    for (const k in patch) { ui.set(patch); break; }
    const spent = now() - t0;
    work += 0.15 * (spent - work);
    // one very long frame (a full board search on a busy phone) costs the next two or three frames at most
    debt = Math.min(debt + spent, 4 * share * period);
    // for the test rig only: what this frame cost, step by step
    if (probe) probe({ t0, find: findMs, grab: grabMs, rest: spent - findMs - grabMs, total: spent, inView, steady: steadyRun >= steadyAfter, position: !!position, phase });
    return timings;
  }

  // The user changes the game while the board is out of the picture: the tracker takes the shown game up again first.
  function resume() {
    if (fen && tracker.state().phase === 'searching') tracker.reset(fen, orientation);
  }

  // After the user changed something in the tracker.
  function syncFromTracker() {
    const s = tracker.state();
    phase = s.phase;
    if (s.fen && phase !== 'searching') showPosition(s.fen, s.orientation);
    else {
      const drop = { ...(others && { others: null }), ...(stronger && { stronger: null }), ...(replies && { replies: null }), ...(premove && { premove: null }) };
      fen = null; suggestion = null; selectedUci = null; others = stronger = replies = premove = offered = null; score = null; scoreNow = false; check = null; generation++;
      if (s.orientation) orientation = s.orientation;
      ui.set(status({ fen: null, score: null, flash: null, suggestion: null, selectedUci: null, lineTree: null, message: '', ...drop }));
    }
  }

  function changeSettings(patch) {
    current = { ...current, ...patch };
    brain.setSettings({ ...current });
    ui.set({ settings: { ...current } });
    if (fen) showPosition(fen, orientation);
  }

  // Forget the game and look at the picture with fresh eyes.
  function restart() {
    tracker.reset();
    watcher.reset();
    line.clear();
    if (inView) boardLeft();
    watch?.reset();
    grabber.setCorners(null);
    squares = null; turnGuessed = false; problem = null; reading = false; askedAt = -1;
    nextSearchAt = -Infinity;
    overlay();
    syncFromTracker();
  }

  // Read the board once more, now. With a board in the picture the tracker reads it from scratch (the game is kept
  // when the reading fits it). Without one the search runs at once, and after a moment the screen says that no board is seen.
  function readAgain() {
    problem = null;
    if (inView) {
      tracker.lookAgain?.();
      phase = tracker.state().phase;
      seenAt = now();
      reading = phase === 'searching';
      look = { boardAt: seenAt, tBoard: seenAt, fen: null, readAt: null, firstAt: null, checkedAt: null, finalAt: null, asked: true };
      looks.push(look);
    } else {
      nextSearchAt = -Infinity;
      askedAt = now();
    }
    sendStatus();
  }

  const handlers = {
    pickEngine: (engineId) => changeSettings({ engineId }),
    setLevel: (level) => changeSettings({ level }),
    async selectMove(uci) {
      if (!fen) return;
      selectedUci = uci || null;
      const g = generation;
      ui.set({ selectedUci, lineTree: null });
      if (!uci) return;
      try {
        const lineTree = await brain.lines(fen, uci);
        if (!disposed && g === generation && selectedUci === uci) ui.set({ lineTree });
      } catch (err) {
        if (!disposed && g === generation && selectedUci === uci) fail('Could not get the next moves', err);
      }
    },
    // The screen opens its own piece picker for the square. Nothing changes until setPiece arrives.
    tapSquare() {},
    setPiece({ square, piece }) {
      resume();
      tracker.setPiece(square, piece ?? null);
      if (squares) { squares = squares.filter((s) => s !== square); if (!squares.length) squares = null; }
      line.clear();
      syncFromTracker();
    },
    flip() {
      resume();
      const side = tracker.state().orientation ?? orientation ?? 'white';
      tracker.setOrientation(side === 'white' ? 'black' : 'white');
      line.clear();
      syncFromTracker();
      shownCorners = null;     // the marks are drawn for the other side now
      overlay();
    },
    setTurn(turn) { resume(); tracker.setTurn?.(turn); turnGuessed = false; line.clear(); syncFromTracker(); },
    readNow: readAgain,
    findBoard: readAgain,
    reset: restart,
    recalibrate() {
      try { storage?.removeItem(CALIBRATION_KEY); } catch { /* blocked */ }
      store?.set('calibration', null);
      restart();
    },
    startCamera: () => onStartCamera?.(),
    openSpeedTest: () => onSpeedTest?.(),
  };
  for (const [name, cb] of Object.entries(handlers)) ui.on(name, cb);

  brain.on('suggestion', (s) => {
    if (disposed || !s || s.fen !== fen) return;   // about an older position
    suggestion = dress(s, suggestion);
    ui.set({ suggestion });
    noteAnswer(suggestion);
    if (look?.fen === fen && onLook) { const l = look; later(() => onLook(l)); }
    queueWords();
  });

  // Comes after the moves, one engine at a time. An empty list means the switch went off or nothing is known.
  brain.on('others', (o) => {
    if (disposed || !o || o.fen !== fen) return;      // about an older position
    if (!o.list.length && !others) return;
    others = o.list.length ? dressOthers(o.list, others) : null;
    ui.set({ others });
    if (others) queueWords();
  });

  // Stockfish's move while it is clearly better than the marked one. null when it no longer is, or when the switch went off.
  brain.on('stronger', (s) => {
    if (disposed || !s || s.fen !== fen) return;      // about an older position
    if (!s.move && !stronger) return;
    stronger = s.move ? dressOthers([s.move], stronger && [stronger])[0] : null;
    ui.set({ stronger });
    if (stronger) queueWords();
  });

  // What the other side will most likely play. Comes after the moves, an empty list means it is not wanted any more.
  brain.on('reply', (r) => {
    if (disposed || !r || r.fen !== fen) return;      // about an older position
    if (!r.list.length && !replies) return;
    replies = r.list.length ? r.list : null;
    ui.set({ replies });
  });

  // A move he can enter while the other side thinks. move null when there is none any more.
  brain.on('premove', (p) => {
    if (disposed || !p || p.fen !== fen) return;      // about an older position
    if (!p.move && !premove) return;
    premove = p.move;
    if (premove) offered = { fen, uci: premove.uci, next: null };
    ui.set({ premove });
  });

  brain.on('score', (s) => {
    if (disposed || !s || s.fen !== fen) return;
    scoreNow = true;
    if (score && score.cp === s.cp && score.mate === s.mate) return;
    score = s.mate != null ? { mate: s.mate } : { cp: s.cp };
    ui.set({ score });
  });

  try {
    const saved = store ? store.get('calibration') : storage?.getItem(CALIBRATION_KEY);
    if (saved) tracker.importCalibration(store ? saved : JSON.parse(saved));
  } catch { /* old or broken data, the tracker learns again */ }
  brain.setSettings({ ...current });
  ui.set(status({ settings: { ...current } }));

  return {
    frame,
    // schedule asks for the next frame, for example (cb) => video.requestVideoFrameCallback(cb).
    // A frame that takes long makes the next ones wait in the camera, never in a queue here: each call works on
    // the newest picture only.
    start(schedule = (cb) => requestAnimationFrame(cb)) {
      if (running || disposed) return;
      running = true;
      const loop = (_ts, meta) => {
        if (!running) return;
        schedule(loop);     // first, so one bad frame cannot stop the loop
        try { frame(meta); } catch (err) { fail('A frame failed', err); }
      };
      schedule(loop);
    },
    // The camera stopped. The game stays, the board counts as out of view until pictures come again.
    stop() {
      running = false;
      if (disposed) return;
      watcher.reset();
      if (inView || phase !== 'searching') tracker.lookAgain?.();
      phase = tracker.state().phase;
      if (inView) boardLeft();
      srcW = srcH = 0;
      nextSearchAt = -Infinity;
      overlay();
      sendStatus();
    },
    get running() { return running; },
    setSettings: changeSettings,
    // Show a plain message, for the parts outside the controller (camera, engines, offline copy).
    say(message) { if (!disposed) ui.set({ message }); },
    readNow: readAgain,
    /** The moves from the start position for a question to the human net about this position, or null. */
    priorMoves: (f) => line.priorFor(f),
    timings: () => history.slice(),
    /** Every look at a board: when it came into the picture, was read, and when the first and the final move were drawn. */
    looks: () => looks.map((l) => ({ ...l })),
    /** How busy the camera frames keep the page: ms of work per frame, ms between frames, frames let go. */
    load: () => ({ work, period, drops, steady: steadyRun >= steadyAfter, checks, skips, fallbacks }),
    /** What the marks on the camera picture are drawn from right now. */
    overlay: () => ({ corners: shownCorners, orientation, uci: phase !== 'searching' && inView ? (selectedUci ?? suggestion?.moves?.[0]?.uci ?? null) : null }),
    state: () => ({ phase, fen, orientation, suggestion, others, stronger, replies, premove, selectedUci, settings: { ...current }, inView, reading, readProblem: problem, squares, turnGuessed, corners: cornersFull }),
    dispose() { running = false; disposed = true; brain.dispose(); },
  };
}
