// Messages between tracker-client.js (page) and tracker-worker.js (worker), plus the worker side logic.
// Pure, so it also runs in Node.
//
// page -> worker
//   { type: 'frame', id, epoch, t, buffer, byteLength }   buffer is transferred, RGBA board pixels
//   { type: 'call', id, epoch, method, args }             method is one of CALLS
// worker -> page
//   { type: 'ready' }
//   { type: 'frame', id, epoch, buffer, events, state, workMs, error }   buffer is transferred back
//   { type: 'call', id, epoch, result, events, state, error }
//
// state is null on a frame reply when nothing changed. epoch goes up on every reset, so
// the page can throw away answers about the game before the reset.
// The two threads have different performance.now() origins. Only durations (workMs) cross over.
// Event times come from the page's own frame time t.

export const FRAME = 'frame';
export const CALL = 'call';
export const READY = 'ready';

export const CALLS = Object.freeze([
  'reset', 'setPiece', 'setTurn', 'setOrientation', 'undo', 'exportCalibration', 'importCalibration',
]);

const NO_EVENTS = [];
const errorText = (e) => String((e && e.message) || e);

// Runs a tracker behind messages. post(message, transferList) sends to the page.
// The tracker must copy any pixels it wants to keep, the frame buffer goes back after push.
export function createTrackerHost(tracker, post, now = () => performance.now()) {
  let phase, fen, confidence;

  function snapshot() {
    const s = tracker.state();
    phase = s?.phase; fen = s?.fen; confidence = s?.confidence;
    return s;
  }

  function onFrame(m) {
    const start = now();
    let events = NO_EVENTS, state = null, error = null;
    try {
      events = tracker.push(new Uint8ClampedArray(m.buffer, 0, m.byteLength), m.t) || NO_EVENTS;
      const p = phase, f = fen, c = confidence;
      const s = snapshot();
      if (events.length || p !== phase || f !== fen || c !== confidence) state = s;
    } catch (e) { error = errorText(e); }
    post({ type: FRAME, id: m.id, epoch: m.epoch, buffer: m.buffer, events, state, workMs: now() - start, error }, [m.buffer]);
  }

  function onCall(m) {
    let result, events = NO_EVENTS, state = null, error = null;
    try {
      if (!CALLS.includes(m.method)) throw new Error(`unknown tracker call ${m.method}`);
      const r = tracker[m.method](...(m.args || []));
      if (m.method === 'exportCalibration') result = r;
      else if (Array.isArray(r)) events = r;
      state = snapshot();
    } catch (e) { error = errorText(e); }
    post({ type: CALL, id: m.id, epoch: m.epoch, result, events, state, error }, []);
  }

  return function handle(m) {
    if (m?.type === FRAME) onFrame(m);
    else if (m?.type === CALL) onCall(m);
  };
}
