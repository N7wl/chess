// Page side of the tracker worker. Same method names as tracker.js, with these differences.
//   push(board, t) returns true when the frame was sent, false when it was dropped.
//     A frame is dropped while the worker is loading or busy, so delay never builds up.
//     The board is copied, so the caller may reuse its array at once.
//   Events arrive through on('events', (events, timing) => ...).
//   state() is instant and gives the newest state the worker sent.
//   reset, setPiece, setTurn, setOrientation, undo and importCalibration return a promise of the new state.
//   exportCalibration returns a promise of the calibration object.
//   ready rejects when the worker cannot start, then the caller can run tracker.js on the page instead.
// Other events: on('state', cb), on('timing', cb), on('error', cb).
// The timing object is reused for every frame. Copy it to keep it.
import { FRAME, CALL, READY } from './tracker-protocol.js';

const defaultWorker = () =>
  new Worker(new URL('./tracker-worker.js', import.meta.url), { type: 'module' });

export function createTrackerClient({
  worker, createWorker = defaultWorker, size = 128, buffers = 2, now = () => performance.now(),
} = {}) {
  const w = worker || createWorker();
  let frameBytes = size * size * 4;
  const pool = Array.from({ length: buffers }, () => new Uint8ClampedArray(frameBytes));
  const listeners = { events: new Set(), state: new Set(), timing: new Set(), error: new Set() };
  const calls = new Map();
  const counts = { sent: 0, dropped: 0, done: 0 };
  const timing = { t: 0, workMs: 0, roundTripMs: 0, waitMs: 0, dropped: 0 };
  let state = { phase: 'searching', fen: null, orientation: null, turn: null, lastMove: null, confidence: 0 };
  let nextId = 1, epoch = 0, isReady = false, dead = null;
  let busyId = 0, sentAt = 0, sentT = 0;

  let readyOk, readyFail;
  const ready = new Promise((ok, fail) => { readyOk = ok; readyFail = fail; });
  ready.catch(() => {});

  function emit(name, a, b) { for (const cb of listeners[name]) cb(a, b); }

  function die(error, quiet) {
    if (dead) return;
    dead = error;
    busyId = 0;
    readyFail(error);
    for (const c of calls.values()) c.fail(error);
    calls.clear();
    w.terminate?.();
    if (!quiet) emit('error', error);
  }

  function takeNews(m) {
    if (m.epoch !== epoch) return;      // about the game before a reset
    if (m.state) { state = m.state; emit('state', state); }
    if (m.events?.length) emit('events', m.events, timing);
  }

  function onFrameDone(m) {
    if (m.id !== busyId) return;
    busyId = 0;
    // Views are made again because a transfer detaches the old one. The pixels are not reallocated.
    if (m.buffer?.byteLength === frameBytes) pool.push(new Uint8ClampedArray(m.buffer));
    counts.done++;
    timing.t = sentT;
    timing.workMs = m.workMs;
    timing.roundTripMs = now() - sentAt;
    timing.waitMs = Math.max(0, timing.roundTripMs - m.workMs);
    timing.dropped = counts.dropped;
    if (m.error) emit('error', new Error(m.error));
    takeNews(m);
    emit('timing', timing);
  }

  function onCallDone(m) {
    const c = calls.get(m.id);
    if (!c) return;
    calls.delete(m.id);
    if (m.error) {
      const error = new Error(m.error);
      c.fail(error);
      emit('error', error);
      return;
    }
    takeNews(m);
    c.ok(c.method === 'exportCalibration' ? m.result : m.state);
  }

  w.onmessage = ({ data: m }) => {
    if (dead) return;
    if (m.type === FRAME) onFrameDone(m);
    else if (m.type === CALL) onCallDone(m);
    else if (m.type === READY) { isReady = true; readyOk(); }
  };
  w.onerror = (e) => die(new Error(e?.message || 'tracker worker failed'));
  w.onmessageerror = () => die(new Error('tracker worker sent an unreadable message'));

  function call(method, ...args) {
    if (dead) { const p = Promise.reject(dead); p.catch(() => {}); return p; }
    const id = nextId++;
    const p = new Promise((ok, fail) => calls.set(id, { method, ok, fail }));
    p.catch(() => {});                  // failures also go to on('error'), so callers need not wait
    try {
      w.postMessage({ type: CALL, id, epoch, method, args });
    } catch (e) {
      calls.get(id).fail(e);
      calls.delete(id);
    }
    return p;
  }

  return {
    ready,
    push(board, t) {
      if (dead || !isReady || busyId) { counts.dropped++; return false; }
      if (board.length !== frameBytes) {   // board size changed, old buffers no longer fit
        frameBytes = board.length;
        pool.length = 0;
      }
      const view = pool.shift() || new Uint8ClampedArray(frameBytes);
      view.set(board);
      busyId = nextId++;
      sentAt = now();
      sentT = t;
      counts.sent++;
      w.postMessage({ type: FRAME, id: busyId, epoch, t, buffer: view.buffer, byteLength: frameBytes }, [view.buffer]);
      return true;
    },
    state: () => state,
    reset(fen, orientation) { epoch++; return call('reset', fen, orientation); },
    setPiece: (square, piece) => call('setPiece', square, piece),
    setTurn: (turn) => call('setTurn', turn),
    setOrientation: (orientation) => call('setOrientation', orientation),
    undo: () => call('undo'),
    exportCalibration: () => call('exportCalibration'),
    importCalibration: (obj) => call('importCalibration', obj),
    on(name, cb) { listeners[name].add(cb); return () => listeners[name].delete(cb); },
    stats: () => ({ ...counts, busy: busyId !== 0 }),
    dispose() { die(new Error('tracker client was closed'), true); },
  };
}
