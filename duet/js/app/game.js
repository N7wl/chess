// The game controller. Tracker events come in, the best move goes on the screen.
//
// Fast path (onEvents). One Map lookup in the brain and one draw call, in the same task as the camera frame.
// Everything else (reasons, the two other moves, the result, storage) runs after the frame is painted.
// No DOM in here, the UI and the clock are passed in, so the whole file runs in Node tests.
import { stepsOf } from './timings.js';
import { withReasons } from './reasons.js';
import { resultOf } from './result.js';

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/** Side to move of a FEN, without splitting the string. */
export function turnOf(fen) {
  const i = fen.indexOf(' ');
  return fen.charCodeAt(i + 1) === 98 ? 'b' : 'w';
}

/** Same pieces, side to move and castling rights. Move counters and the en passant square are ignored. */
export function samePosition(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const cut = (f) => { let i = f.indexOf(' '); i = f.indexOf(' ', i + 1); i = f.indexOf(' ', i + 1); return i < 0 ? f : f.slice(0, i); };
  return cut(a) === cut(b);
}

const POSITIONAL = { move: 1, start: 1, correction: 1, takeback: 1 };

/**
 * @param {object} o
 * @param {object} o.ui        createUI() result
 * @param {object} o.brain     createBrain() result
 * @param {object} [o.pool]    Stockfish pool, for newGame()
 * @param {(method: string, ...args: any[]) => Promise<any>} o.tracker  calls a tracker method wherever the tracker lives
 * @param {object} o.timings   createTimings() result
 * @param {() => number} [o.now]
 * @param {(fn: () => void) => void} [o.afterPaint]  runs fn once the current frame is on the screen
 * @param {(msg: string, err?: any) => void} [o.log]
 * @param {(event: object) => void} [o.onStart]      a game was recognised (learned looks can be stored now)
 * @param {(steps: object, record: object) => void} [o.onTiming]
 * @param {(text: string) => void} [o.say]            puts a short notice in the message strip, '' clears it
 */
export function createGame({ ui, brain, pool = null, tracker, timings, now = () => performance.now(), afterPaint = (fn) => setTimeout(fn, 0), log = () => {}, onStart = () => {}, onTiming = () => {}, say = null }) {
  const S = {
    inGame: false,        // the game screen is up (a start was seen)
    phase: 'searching',   // what the UI shows: searching | tracking | unsure | lost
    fen: null,
    prevFen: null,        // position before the last move, for the wording of take-backs
    lastMove: null,
    orientation: 'white',
    gen: 0,               // goes up with every new position, slow work of an older one is dropped
    shownFen: null,       // position whose best move is on the screen
    pending: null,        // bot move whose answer was not in the table: { fen, info, tLookup0, tLookup1, uci }
    result: '',
    notice: '',           // which notice of ours is in the message strip: '' | 'occluded' | 'joined' | 'turn' | 'reading'
    lastEventAt: 0,
    games: 0,
  };
  const myColor = () => (S.orientation === 'black' ? 'b' : 'w');
  const tell = say || ((text) => ui.set({ message: text }));
  /** One notice of ours at a time. kind '' clears it. */
  function notice(kind, text = '') {
    if (S.notice === kind) return;
    S.notice = kind;
    tell(text);
  }
  const safe = (what, fn) => { try { return fn(); } catch (e) { log(what, e); return undefined; } };

  /** The numbers of the delay table in the menu. null clears a row. */
  function uiTimings(steps) {
    return { camera: steps.camera ?? null, grab: steps.grab, track: steps.track, hop: steps.hop ?? null, lookup: steps.lookup, draw: steps.draw, total: steps.total, diff: null, decide: null };
  }

  function record(kind, shown, steps, uci, fen) {
    const r = timings.add({ kind, shown, steps, uci, fen, t: now() });
    if (kind === 'bot' && shown !== 'none') safe('onTiming', () => onTiming(steps, r));
    return r;
  }

  /** A bot move that never got its answer before the next position came. */
  function dropPending() {
    if (!S.pending) return;
    const p = S.pending;
    S.pending = null;
    record('bot', 'none', stepsOf(p.info, { tLookup0: p.tLookup0, tLookup1: p.tLookup1, drawMs: 0, tEnd: p.tLookup1 }), p.uci, p.fen);
  }

  // ------------------------------------------------------------------ fast path

  /**
   * One position event of the tracker.
   * @param {object} e     tracker event (move, start, correction, takeback)
   * @param {object} info  frame info of the grabber, for the timings
   * @param {boolean} draw false for an event that is already overtaken by a later one in the same frame
   */
  function position(e, info, draw) {
    const fen = e.fen;
    const isStart = e.type === 'start';
    if (isStart && e.orientation) S.orientation = e.orientation;
    const me = myColor();
    // 1. Look the answer up. This is the whole "thinking" at this moment.
    const tLookup0 = now();
    const sug = brain.setPosition(fen, { myColor: me });
    const tLookup1 = now();
    const mine = turnOf(fen) === me;
    const lastMove = e.type === 'move' ? e.uci : (e.uci || null);
    const first = !S.inGame;
    let drawMs = 0;
    let shown = false;
    // 2. Draw it, before anything else.
    if (draw && !first && !isStart && mine && sug && sug.moves.length) {
      const m = sug.moves[0];
      drawMs = ui.showBest(m.uci, m.san, { cp: m.cp, mate: m.mate, fen, lastMove });
      shown = true;
    }
    const tEnd = now();

    // 3. Bookkeeping. Cheap, no allocation worth speaking of.
    dropPending();
    const prevFen = e.type === 'move' ? S.fen : null;
    const gen = ++S.gen;
    S.fen = fen; S.prevFen = prevFen; S.lastMove = lastMove; S.lastEventAt = tEnd;
    // A move while "unsure" leaves that to the tracker (the poll follows its phase). After "lost" a move means it is back.
    if (isStart || S.phase !== 'unsure') S.phase = 'tracking';
    S.shownFen = shown ? fen : null;
    if (isStart) {
      S.inGame = true; S.result = '';
      if (!e.joined) S.games++;
    }
    if (!draw) return;

    const kind = e.type === 'move' ? (mine ? 'bot' : 'mine') : 'other';
    if (!shown) {
      // Nothing to highlight yet. Show the new position at once: the waiting state, or "Working" until the
      // first search answers. A start draws the whole screen, also when the side at the bottom changed.
      const p = { phase: S.phase, fen, lastMove, turn: turnOf(fen) };
      if (isStart || first) Object.assign(p, { orientation: S.orientation, result: '', suggestion: null, selectedUci: null, lineTree: null, unsureSquares: null });
      S.inGame = true;
      ui.set(p);
      if (mine && sug && sug.moves.length) {
        // A start with the answer ready (the engines were warm before the game began).
        const m = sug.moves[0];
        ui.showBest(m.uci, m.san, { cp: m.cp, mate: m.mate, fen, lastMove });
        S.shownFen = fen;
      } else if (kind === 'bot') {
        S.pending = { fen, info: { ...info, board: null, events: null }, tLookup0, tLookup1, uci: e.uci };
      }
    }
    let rec = null;
    if (shown) rec = record(kind, 'table', stepsOf(info, { tLookup0, tLookup1, drawMs, tEnd }), e.uci, fen);
    else if (kind !== 'bot') rec = record(kind, 'none', stepsOf(info, { tLookup0, tLookup1, drawMs: 0, tEnd: now() }), e.uci, fen);

    // 4. The rest, once the frame is on the screen.
    afterPaint(() => { if (gen === S.gen) safe('slow path', () => slow(e, sug, mine, rec)); });
  }

  /**
   * Tracker events of one camera frame. Called inside the frame's own task. Never throws.
   * @param {object[]} events @param {object} info grabber frame info
   */
  function onEvents(events, info) {
    try {
      let last = -1;
      for (let i = events.length - 1; i >= 0; i--) if (POSITIONAL[events[i].type]) { last = i; break; }
      for (let i = 0; i < events.length; i++) {
        const e = events[i];
        if (POSITIONAL[e.type]) position(e, info, i === last);
        else other(e);
      }
    } catch (err) {
      log('tracker events', err);
    }
  }

  // ------------------------------------------------------------------ slow path

  function slow(e, sug, mine, rec) {
    const fen = S.fen;
    const p = { phase: S.phase, fen, lastMove: S.lastMove, turn: turnOf(fen) };
    if (mine && sug) p.suggestion = withReasons(sug, S.prevFen);
    if (rec && rec.kind === 'bot') p.timings = uiTimings(rec.steps);
    const result = resultOf(fen, myColor());
    if (result !== S.result) { S.result = result; p.result = result; }
    if (e.type === 'start') p.orientation = S.orientation;
    ui.set(p);
    if (e.type === 'start' && e.joined) {
      if (e.turnKnown === false) notice('turn', 'Joined the game. Whose turn is it? Open Fix to set it.');
      else notice('joined', 'Joined the game. Check the board.');
    } else if (S.notice !== 'occluded' || e.type === 'start') notice('');
    if (e.type === 'start') {
      // A new game. A game that was only joined again keeps the engine's memory.
      if (!e.joined && pool && pool.newGame) safe('newGame', () => pool.newGame());
      safe('onStart', () => onStart(e));
    }
  }

  let waiting = null; // { s, rec } the newest suggestion that is not yet drawn in full
  /** Newer or better data of the brain for the position on the board. At most one full draw per frame. */
  function onSuggestion(s) {
    try {
      if (!S.inGame || !S.fen || !s || !s.moves || !s.moves.length) return;
      if (!samePosition(s.fen, S.fen) || turnOf(S.fen) !== myColor()) return;
      let rec = null;
      if (S.shownFen !== S.fen) {
        // The answer was not in the table when the bot moved. Show it the moment the first search has it.
        const m = s.moves[0];
        const drawMs = ui.showBest(m.uci, m.san, { cp: m.cp, mate: m.mate, fen: S.fen, lastMove: S.lastMove });
        const tEnd = now();
        S.shownFen = S.fen;
        const p = S.pending;
        if (p && p.fen === S.fen) {
          S.pending = null;
          rec = record('bot', 'late', stepsOf(p.info, { tLookup0: p.tLookup0, tLookup1: p.tLookup1, drawMs, tEnd }), p.uci, p.fen);
        }
      }
      if (waiting) { waiting.s = s; if (rec) waiting.rec = rec; return; }
      waiting = { s, rec };
      afterPaint(() => {
        const w = waiting;
        waiting = null;
        safe('suggestion', () => {
          if (!w || !S.inGame || !samePosition(w.s.fen, S.fen)) return;
          const p = { suggestion: withReasons(w.s, S.prevFen) };
          if (w.rec) p.timings = uiTimings(w.rec.steps);
          ui.set(p);
        });
      });
    } catch (err) {
      log('suggestion', err);
    }
  }
  const offSuggestion = brain.on('suggestion', onSuggestion);

  // ------------------------------------------------------------------ the other tracker events

  function other(e) {
    if (e.type === 'unsure') {
      if (!S.inGame) return;
      S.phase = 'unsure';
      ui.set({ phase: 'unsure', unsureSquares: e.squares || null });
    } else if (e.type === 'lost') {
      S.phase = 'lost';
      if (S.inGame) ui.set({ phase: 'lost', unsureSquares: null });
    } else if (e.type === 'occluded') {
      if (!S.inGame || S.result) return;
      notice('occluded', 'Something covers the board');
    }
  }

  /**
   * Takes the tracker's own view of the position (after a fix by hand, and as a slow safety net).
   * @param {object} st tracker.state()
   * @param {boolean} [force] also when the position is the one we already have
   */
  function adopt(st, force = false) {
    if (!st) return;
    if (st.phase === 'searching' || !st.fen) {
      if (S.inGame) notice('reading', 'Reading the board again');
      return;
    }
    if (!S.inGame) return; // the game screen only comes up on a start event
    const p = {};
    if (st.orientation && st.orientation !== S.orientation) { S.orientation = st.orientation; p.orientation = st.orientation; }
    if (st.phase !== S.phase) {
      S.phase = st.phase; p.phase = st.phase;
      if (st.phase === 'tracking') p.unsureSquares = null;
    }
    if (st.phase === 'unsure') p.unsureSquares = st.squares || null;
    if ((S.notice === 'occluded' && !st.occluded) || S.notice === 'reading') notice('');
    if (force || !samePosition(st.fen, S.fen) || 'orientation' in p) {
      dropPending();
      S.gen++;
      S.fen = st.fen; S.prevFen = null; S.lastMove = st.lastMove || null; S.shownFen = null;
      const me = myColor();
      const sug = brain.setPosition(st.fen, { myColor: me });
      Object.assign(p, { fen: st.fen, lastMove: S.lastMove, turn: turnOf(st.fen) });
      if (sug && turnOf(st.fen) === me) { p.suggestion = withReasons(sug, null); S.shownFen = st.fen; }
      const result = resultOf(st.fen, me);
      if (result !== S.result) { S.result = result; p.result = result; }
    }
    if (Object.keys(p).length) ui.set(p);
  }

  /** Ask the tracker where it stands. Used after every change made by hand. */
  async function sync(force) {
    const gen = S.gen;
    const st = await tracker('state');
    if (gen !== S.gen) return; // a camera frame brought news in the meantime, that wins
    safe('adopt', () => adopt(st, force));
  }

  /**
   * Slow safety net, a couple of times a second. Brings phase, unsure squares and notices in line with the
   * tracker, and the position too if an event was ever lost on the way.
   */
  async function poll() {
    if (!S.inGame && S.phase !== 'lost') return;
    try {
      const gen = S.gen;
      const at = S.lastEventAt;
      const st = await tracker('state');
      if (gen !== S.gen || at !== S.lastEventAt || !st) return;
      if (st.phase === 'lost') { if (S.phase !== 'lost') { S.phase = 'lost'; if (S.inGame) ui.set({ phase: 'lost', unsureSquares: null }); } return; }
      adopt(st, false);
    } catch (e) { /* the tracker is not loaded yet or the worker is busy starting, the next poll will do */ }
  }

  // ------------------------------------------------------------------ what the user changes by hand

  const fix = (what, fn) => fn().then(() => sync(true)).catch((e) => log(what, e));

  const hand = {
    setPiece: ({ square, piece }) => fix('setPiece', () => tracker('setPiece', square, piece)),
    setTurn: (c) => fix('setTurn', () => tracker('setTurn', c)),
    undo: () => fix('undo', () => tracker('undo')),
    flip: () => {
      const o = S.orientation === 'white' ? 'black' : 'white';
      return fix('flip', async () => {
        await tracker('setOrientation', o);
        // The tracker learned the pieces with the colours the wrong way round, so it reads the board again.
        S.orientation = o;
        ui.set({ orientation: o });
        brain.setPosition(S.fen || START_FEN, { myColor: myColor() });
      });
    },
    // "Back to start position". The board on the laptop shows the start position, take it as that.
    reset: () => tracker('reset', START_FEN, S.orientation).catch((e) => log('reset', e)),
    selectMove: (uci) => {
      if (!uci) return;
      const fen = S.fen;
      Promise.resolve().then(() => brain.lines(fen, uci)).then((tree) => {
        if (S.fen === fen && ui.state.selectedUci === uci) ui.set({ lineTree: tree });
      }).catch((e) => log('lines', e));
    },
  };

  /** The board is being looked for again from scratch. Back to the setup screen. */
  function leaveGame() {
    dropPending();
    S.inGame = false; S.phase = 'searching'; S.gen++; S.shownFen = null;
    notice('');
  }

  return {
    onEvents, poll, sync, hand, leaveGame,
    state: S,
    myColor,
    dispose() { offSuggestion(); },
  };
}
