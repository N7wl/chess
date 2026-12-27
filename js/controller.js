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
//
// What the screen gets besides the position: boardFound, corners (camera pixels, on every frame they change, through
// ui.setOverlay when the screen has it), reading, readProblem ('unknown-look', 'no-board', 'unclear'), squares
// (doubtful squares), turnGuessed, and suggestion.moves[i].reason and .explain.
import { createWatcher as makeWatcher } from './vision/watcher.js';
import { createGameLine } from './core/game-line.js';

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
  onStartCamera = null, onSpeedTest = null, onFound = null, onGone = null, onPosition = null, onLook = null,
  settings = { engineId: 'maia', level: 1 }, findEveryMs = 120, findSide = 320, historySize = 200,
  maxMoveDelayMs = 5000, readPatienceMs = 2500, askPatienceMs = 1500,
  steadyAfter = 15, steadyEvery = 4, deadBand = 0.5, boardSize = 128,
}) {
  let current = { ...settings };
  let fen = null, orientation = null, phase = 'searching';
  let suggestion = null, selectedUci = null;
  let generation = 0;       // goes up when the shown position changes, so late answers can be dropped
  let running = false, disposed = false;
  const history = [], looks = [];
  const line = createGameLine();

  // ---- what the camera sees ----
  let inView = false;             // the watcher follows a board
  let applied = null;             // the corners the grabber uses, in pixels of the small search picture
  let cornersFull = null;         // the same in camera pixels, for the screen
  let fullW = 0, fullH = 0, srcW = 0, srcH = 0;
  let nextSearchAt = -Infinity;   // looking for a board costs many ms, so it is spaced out
  let steadyRun = 0, sinceCheck = 0, sinceLast = 9, missRun = 0;   // sinceLast: frames since the corners were last checked
  let work = 0, period = 33, lastStart = -1, dropped = false, drops = 0;   // how busy the frames keep the page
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
  // The two functions the watcher calls. A frame that is not due costs nothing: no picture is taken and the
  // corners stay as they are.
  function full() {
    const t = now();
    if (inView ? !checkDue() : t < nextSearchAt) return NO_PICTURE;
    const f = grabber.grabFull(findSide);
    findMs += now() - t;
    if (!f) return null;
    fullW = f.width; fullH = f.height;
    return f;
  }
  function findBoard(rgba, width, height, hint) {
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
      cornersFull = corners.map(([x, y]) => [x * sx, y * sy]);
      grabber.setCorners(cornersFull);
    }
    const t = now();
    shot = grabber.grab();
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
  // One move per turn of the event loop, so camera frames get in between.
  function queueWords() {
    const g = generation;
    const step = () => {
      const s = suggestion;
      if (g !== generation || !s?.moves?.length) return;
      const f = s.fen ?? fen, best = s.moves[0];
      const i = s.moves.findIndex((m, k) => !words.has(wordKey(f, m, k ? best : null)));
      if (i < 0) return;
      const m = s.moves[i];
      let lastMove = null;
      try { lastMove = tracker.state().lastMove ?? null; } catch { /* not known */ }
      if (words.size > 400) words.clear();
      words.set(wordKey(f, m, i ? best : null), makeWords(f, m, i ? best : null, s.moves, lastMove));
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
  function showPosition(newFen, newOrientation) {
    const prev = newFen === fen ? suggestion : null;   // the same position again: what is shown stays valid
    fen = newFen;
    orientation = newOrientation ?? orientation ?? 'white';
    selectedUci = null;
    generation++;
    const t0 = now();
    suggestion = dress(brain.setPosition(fen, { myColor: orientation === 'black' ? 'b' : 'w' }) ?? (prev?.fen === fen ? prev : null), prev);
    const t1 = now();
    ui.set(status({
      fen, orientation, turn: fen.split(' ')[1],
      suggestion, selectedUci: null, lineTree: null, message: '',
    }));
    const t2 = now();
    noteAnswer(suggestion);
    queueWords();
    if (onPosition) { const g = generation; later(() => { if (g === generation) onPosition(fen, orientation); }); }
    return { lookup: t1 - t0, draw: t2 - t1 };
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
  // reading enters the app, whoever made it. A second reader (for example vision/reader-ml.js) plugs in as
  //   secondReader(boardRGBA) -> { ok, fen, orientation, turnKnown?, confidence, unsureSquares? } or null, or a promise of it
  // It is asked off the fast path about the picture the tracker saw. When the tracker could not read the board the
  // second reading is taken. When both read it, the squares they disagree on are marked as doubtful.
  function takeReading(r) {
    squares = r.unsureSquares?.length ? r.unsureSquares.slice(0, 8) : null;
    fromTracker = false;
    turnGuessed = r.turnKnown === false;
    reading = false; problem = null; askedAt = -1;
    if (look && look.readAt == null) { look.readAt = now(); look.source = r.source ?? null; look.kept = r.kept ?? null; look.lookName = r.look ?? null; look.turnKnown = r.turnKnown !== false; look.confidence = r.confidence ?? null; }
  }
  const placement = (f) => {
    const out = [];
    for (const ch of f.split(' ')[0]) { if (ch === '/') continue; if (ch >= '1' && ch <= '8') for (let i = 0; i < +ch; i++) out.push(''); else out.push(ch); }
    return out;
  };
  function askSecond(own) {
    if (!secondReader || !shot) return;
    const picture = shot.board.slice(), g = generation;
    later(async () => {
      let r = null;
      try { r = await secondReader(picture); } catch { return; }
      if (disposed || g !== generation || !r?.ok || !r.fen) return;
      if (!own) {
        // the tracker has no reading: go on with this one
        if ((r.confidence ?? 0) < 0.5 || !inView) return;
        tracker.reset(r.fen, r.orientation);
        phase = 'tracking';
        takeReading({ ...r, source: r.source ?? 'second-reader', kept: false });
        if (look) look.fen = r.fen;
        showPosition(r.fen, r.orientation);
        return;
      }
      if (r.orientation && r.orientation !== orientation) return;
      const a = placement(own.fen), b = placement(r.fen), diff = [];
      for (let i = 0; i < 64; i++) if (a[i] !== b[i]) diff.push('abcdefgh'[i & 7] + (8 - (i >> 3)));
      if (!diff.length) return;
      squares = [...new Set([...(squares ?? []), ...diff])].slice(0, 8);
      fromTracker = false;
      sendStatus();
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

  // Call once per camera frame. meta is what requestVideoFrameCallback gives (captureTime), when there is one.
  // Returns the timings when a new position was drawn, else null.
  function frame(meta) {
    if (disposed) return null;
    const t0 = now();
    // A slow phone: when the work of a frame takes most of the time between two frames, every other frame is let
    // go untouched, so the screen and the engines get their turn. Frames are dropped, never kept for later.
    if (lastStart >= 0) period += 0.1 * (Math.min(200, t0 - lastStart) - period);
    lastStart = t0;
    if (work > 0.6 * period && !dropped) { dropped = true; drops++; return null; }
    dropped = false;
    grabber.hold?.();        // one camera picture for everything this frame does
    try { return work1(t0, meta); } finally { grabber.release?.(); }
  }
  function work1(t0, meta) {
    let tFrame = meta ? meta.captureTime ?? meta.presentationTime ?? t0 : t0;
    if (!(tFrame <= t0)) tFrame = t0;
    shot = null; findMs = grabMs = 0; missed = false; sinceLast++;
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

    let position = null, trouble = null, started = false, read = null;
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (e.type === 'board') boardCame(tFrame);
      else if (e.type === 'gone') boardLeft();
      else if (POSITION_EVENTS.has(e.type)) {
        position = e; trouble = null;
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
      const { lookup, draw } = showPosition(position.fen, position.orientation);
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
    if (trouble?.type === 'unsure') {
      // The tracker asks about an unknown board look early. One bad picture while the phone still swings is no
      // reason to say so on the screen, that waits until the board has been in the picture for a while (below).
      if (!UNKNOWN_LOOK.has(trouble.reason)) { squares = trouble.squares?.length ? trouble.squares : null; fromTracker = true; }
    } else if (fromTracker && phase !== 'unsure') { squares = null; fromTracker = false; }   // the tracker found its way again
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
    work += 0.15 * (now() - t0 - work);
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
      fen = null; suggestion = null; selectedUci = null; generation++;
      if (s.orientation) orientation = s.orientation;
      ui.set(status({ fen: null, suggestion: null, selectedUci: null, lineTree: null, message: '' }));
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
    load: () => ({ work, period, drops, steady: steadyRun >= steadyAfter }),
    /** What the marks on the camera picture are drawn from right now. */
    overlay: () => ({ corners: shownCorners, orientation, uci: phase !== 'searching' && inView ? (selectedUci ?? suggestion?.moves?.[0]?.uci ?? null) : null }),
    state: () => ({ phase, fen, orientation, suggestion, selectedUci, settings: { ...current }, inView, reading, readProblem: problem, squares, turnGuessed, corners: cornersFull }),
    dispose() { running = false; disposed = true; brain.dispose(); },
  };
}
