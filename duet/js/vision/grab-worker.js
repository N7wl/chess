// Worker side of the grabber's 'webcodecs' mode. Owns the fast path off the page's thread:
// camera frame -> warp on an OffscreenCanvas -> (optional) tracker.push -> tiny message to the page.
// Started by grabber.js as a module worker. The message protocol is described in docs/finder.md.

import { GLWarper, Canvas2DWarper, PlaneWarper, testWebGL2, restoreTracker } from './grab-warpers.js';
import { refineFromBoard } from './finder.js';

let size = 128, aa = 'taps4', readback = 'sync'; // readback: 'sync' WebGL, 'crop' WebGL on the board's box only, 'copy' raw planes
let warper = null, kind = null, broken = null;
let corners = null, cw = 0, ch = 0;
let tracker = null, lastPush = -Infinity;
let active = false, wantBoard = false, statsEvery = 1;
let offset = 0; // worker clock + offset = page clock
let clockOffset = null; // frame.timestamp / 1000 + clockOffset = capture time on the page clock, learned by the page
let frameId = 0, lastTs = null;
let hintGap = 0, gapN = 0, busyMs = 0; // microseconds between camera frames, as the camera promises
const gaps = new Float64Array(32);
let lostByGap = 0, replaced = 0; // frames that never reached us, frames replaced by a newer one
let probe = null, sample = null;
let refine = { every: 0, minDrift: 0.02, maxDrift: 0.3 };
let processed = 0, closed = 0, ackFeed = false;
let reader = null, ownTrack = null, closing = false;
const pool = [];

// The newest frame waits here while an older one is being worked on. There is never more than one, so the tracker
// always gets the newest picture and a slow device falls behind by dropping frames, not by showing old ones.
let latest = null, busy = false, kicked = false, idleSince = 0;
const kick = new MessageChannel();
kick.port1.onmessage = () => { kicked = false; run(); };

const post = (m, transfer) => self.postMessage(m, transfer || []);

function caps() {
  const webgl2 = testWebGL2();
  let canvas2d = false;
  try { canvas2d = !!new OffscreenCanvas(2, 2).getContext('2d'); } catch (e) { canvas2d = false; }
  return { webgl2, canvas2d, trackProcessor: typeof self.MediaStreamTrackProcessor === 'function', videoFrame: typeof self.VideoFrame === 'function' };
}

function makeWarper(prefer) {
  if (warper) warper.dispose();
  warper = null;
  if (prefer === 'copy') { warper = new PlaneWarper({ size }); kind = 'copy'; }
  if (!warper && prefer !== '2d') {
    try { warper = new GLWarper(new OffscreenCanvas(size, size), { size, aa, crop: prefer === 'crop' }); kind = prefer === 'crop' ? 'webgl crop' : 'webgl'; } catch (e) { warper = null; }
  }
  if (!warper) { warper = new Canvas2DWarper({ size, aa }); kind = '2d'; }
  broken = null;
  if (corners) warper.setCorners(corners, cw, ch);
}

/** The next slower but safer way when this one failed. */
function saferWarper(why) {
  const next = kind === 'copy' || kind === 'webgl crop' ? 'sync' : kind === 'webgl' ? '2d' : null;
  if (!next) { broken = why; return false; }
  post({ type: 'note', message: `${kind} cannot read camera frames (${why}), trying ${next}` });
  makeWarper(next);
  return true;
}

function takeBuffer() {
  return pool.pop() || new Uint8ClampedArray(size * size * 4);
}

/** Capture time on the page clock when the browser tells us, else null. */
function captureTimeOf(frame, tArrive) {
  // The frame timestamps of a track processor run on a clock of their own. The page matches a few of our frames
  // with its own frame callbacks (which carry a capture time in Chrome) and sends us the constant difference.
  if (clockOffset !== null && typeof frame.timestamp === 'number') {
    const t = frame.timestamp / 1000 + clockOffset;
    const d = tArrive + offset - t;
    if (d >= -5 && d < 1000) return t;
  }
  try {
    const md = typeof frame.metadata === 'function' ? frame.metadata() : null;
    const ct = md && md.captureTime;
    if (typeof ct === 'number' && ct > 0) {
      // The registry does not pin down whose clock this is in a worker. Accept either if it is plausible.
      const fit = [ct, ct + offset].filter((t) => { const d = tArrive + offset - t; return d >= -5 && d < 2000; });
      if (fit.length) return Math.max(...fit);
    }
  } catch (e) { /* no metadata */ }
  return null;
}

/** Frames the camera made but that never reached us show up as gaps in the time stamps. */
function countGap(ts) {
  if (typeof ts !== 'number') return;
  if (lastTs !== null) {
    const d = ts - lastTs;
    if (d > 0) {
      gaps[gapN++ % gaps.length] = d;
      const g = Array.from(gaps.subarray(0, Math.min(gapN, gaps.length))).sort((p, q) => p - q);
      let step = g[g.length >> 2]; // lower quartile, a gap with lost frames in it is longer, a jittery one shorter
      // When we are too slow for the camera every gap has lost frames in it. Then the promised rate is the better guide.
      if (hintGap > 0 && step > 1.6 * hintGap && busyMs * 1000 > 0.8 * hintGap) step = hintGap;
      if (gapN > 4 && d > 1.6 * step) lostByGap += Math.round(d / step) - 1;
    }
  }
  lastTs = ts;
}

/** Every frame enters here. The one that was waiting is dropped. */
function offer(frame, meta) {
  if (closing) { frame.close(); return; }
  const tArrive = performance.now();
  if (probe) {
    probe.out.push({ ts: frame.timestamp, tArrive: tArrive + offset });
    if (probe.out.length >= probe.n) { const p = probe; probe = null; post({ type: 'reply', id: p.id, ok: true, result: p.out }); }
  }
  if (meta.frameId === undefined) countGap(frame.timestamp);
  if (latest) { latest.frame.close(); closed++; replaced++; }
  latest = { frame, meta, tArrive };
  if (busy || kicked) return;
  // Idle until now means that nothing newer can be waiting behind this frame, so start at once. Otherwise let the
  // frames that piled up arrive first (they replace each other above) and then take the newest.
  if (tArrive - idleSince > 2) run(); else { kicked = true; kick.port2.postMessage(0); }
}

async function run() {
  if (busy || !latest) return;
  busy = true;
  const { frame, meta, tArrive } = latest;
  latest = null;
  try { await handleFrame(frame, meta, tArrive); } catch (e) { post({ type: 'error', code: 'frame', message: e.message }); } finally {
    frame.close(); closed++;
    busy = false; idleSince = performance.now();
    busyMs += (idleSince - tArrive - busyMs) * 0.2;
    if (ackFeed) post({ type: 'ack', closed });
    if (latest && !kicked) { kicked = true; kick.port2.postMessage(0); }
  }
}

async function handleFrame(frame, meta, tArrive) {
  if (broken || (!active && !sample) || !corners) return;
  const fw = frame.displayWidth || frame.width, fh = frame.displayHeight || frame.height;
  if (fw !== cw || fh !== ch) {
    // The corners belong to another frame size (a rotated or resized stream). Do not guess.
    if (!handleFrame.warned) { handleFrame.warned = true; post({ type: 'error', code: 'size', message: `frame is ${fw}x${fh}, corners are for ${cw}x${ch}`, width: fw, height: fh }); }
    return;
  }
  const out = wantBoard && active ? takeBuffer() : undefined;
  if (warper.isLost()) makeWarper(readback); // the graphics context was taken away, a stale picture would come back
  let board = null;
  const t0 = performance.now();
  while (!board) {
    try {
      board = warper.grab(frame, out);
      if (board.then) board = await board;
    } catch (e) {
      board = null;
      if (!saferWarper(e.message)) { post({ type: 'error', code: 'grab', message: `the worker cannot draw camera frames: ${broken}` }); return; }
    }
  }
  if (warper.isLost()) return;
  const t1 = performance.now();
  if (sample) {
    const s = sample; sample = null;
    const copy = new Uint8ClampedArray(board);
    post({ type: 'reply', id: s.id, ok: true, result: { board: copy, canvas: kind } }, [copy.buffer]);
  }
  if (!active) return;
  if (refine.every > 0 && ++processed % refine.every === 0) {
    const fix = refineFromBoard(board, size, corners);
    if (fix.ok && fix.drift > refine.minDrift && fix.drift < refine.maxDrift) {
      corners = fix.corners;
      warper.setCorners(corners, cw, ch);
      post({ type: 'corners', corners, drift: fix.drift });
    }
  }
  let tCapture = meta.tCapture, captureKnown = meta.captureKnown ?? false;
  if (tCapture === undefined) {
    const ct = captureTimeOf(frame, tArrive);
    captureKnown = ct !== null;
    tCapture = captureKnown ? ct : tArrive + offset;
  }
  const t2 = performance.now();
  let events = null, msTrack = 0;
  if (tracker) {
    // The tracker needs a clock that never runs backwards, also when the capture clock becomes known in between.
    lastPush = Math.max(lastPush + 0.01, tCapture);
    events = tracker.push(board, lastPush);
    msTrack = performance.now() - t2;
  }
  frameId++;
  const id = meta.frameId ?? frameId;
  const hasEvents = events && events.length > 0;
  if (!hasEvents && !out && statsEvery > 1 && id % statsEvery !== 0) return;
  const tDone = performance.now() + offset;
  const msg = { type: 'frame', frameId: id, ts: frame.timestamp, tCapture, captureKnown, tPresent: meta.tPresent ?? null, tArrive: tArrive + offset, tGrab: t0 + offset, ms: t1 - t0, msTrack, tDone, events: hasEvents ? events : null, dropped: lostByGap + replaced, tPosted: tDone };
  if (out) { msg.board = board; post(msg, [board.buffer]); } else post(msg);
}

async function pump(readable) {
  reader = readable.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      offer(value, {});
    }
  } catch (e) {
    post({ type: 'error', code: 'stream', message: `camera stream failed: ${e.message}` });
  }
  post({ type: 'ended' });
}

async function reply(id, fn) {
  try {
    const result = await fn();
    post({ type: 'reply', id, ok: true, result: result === undefined ? null : result });
  } catch (e) {
    post({ type: 'reply', id, ok: false, error: e && e.message ? e.message : String(e) });
  }
}

self.onmessage = (e) => {
  const m = e.data;
  switch (m.type) {
    case 'init':
      size = m.size || 128; aa = m.aa || 'taps4'; readback = m.readback || 'sync'; statsEvery = m.statsEvery || 1;
      offset = performance.timeOrigin - m.originMain;
      post({ type: 'ready', caps: caps(), timeOrigin: performance.timeOrigin });
      break;
    case 'corners':
      corners = m.corners; cw = m.width; ch = m.height; handleFrame.warned = false;
      if (!warper) makeWarper(readback);
      else warper.setCorners(corners, cw, ch);
      break;
    case 'config':
      if (m.active !== undefined) active = m.active;
      if (m.wantBoard !== undefined) wantBoard = m.wantBoard;
      if (m.statsEvery !== undefined) statsEvery = m.statsEvery;
      if (m.refine !== undefined) refine = m.refine;
      if (m.aa !== undefined && m.aa !== aa) { aa = m.aa; if (warper) warper.setAA(aa); }
      if (m.readback !== undefined && m.readback !== readback) { readback = m.readback; makeWarper(readback); }
      if (m.frameRate) hintGap = 1e6 / m.frameRate;
      if (m.resetCounts) { lostByGap = 0; replaced = 0; lastTs = null; gapN = 0; }
      break;
    case 'clock':
      clockOffset = m.offset;
      break;
    case 'clockProbe':
      probe = { id: m.id, n: m.frames || 10, out: [] };
      break;
    case 'stream':
      pump(m.readable);
      break;
    case 'track':
      ownTrack = m.track;
      try { pump(new self.MediaStreamTrackProcessor({ track: m.track, maxBufferSize: 1 }).readable); } catch (err) { post({ type: 'error', code: 'track', message: `no track processor in the worker: ${err.message}` }); }
      break;
    case 'frame':
      ackFeed = true;
      offer(m.frame, { tCapture: m.tCapture, captureKnown: m.captureKnown, frameId: m.frameId, tPresent: m.tPresent });
      break;
    case 'buffer':
      if (pool.length < 4 && m.buffer.byteLength === size * size * 4) pool.push(new Uint8ClampedArray(m.buffer));
      break;
    case 'useTracker':
      reply(m.id, async () => {
        const mod = await import(m.url);
        tracker = mod.createTracker(m.opts);
        if (m.state) restoreTracker(tracker, m.state);
        lastPush = -Infinity;
        return { where: 'worker' };
      });
      break;
    case 'tracker':
      reply(m.id, () => {
        if (!tracker) throw new Error('no tracker loaded in the worker');
        return tracker[m.method](...(m.args || []));
      });
      break;
    case 'dropTracker':
      tracker = null;
      break;
    case 'sample': // the board of the next frame, for the picture check of the benchmark
      if (!warper) makeWarper(readback);
      sample = { id: m.id };
      break;
    case 'close':
      closing = true; active = false;
      (async () => {
        // Every frame has to be let go before the worker ends, the camera has only a few buffers.
        if (reader) await reader.cancel().catch(() => {});
        if (ownTrack) ownTrack.stop();
        while (busy) await new Promise((r) => setTimeout(r, 5));
        if (latest) { latest.frame.close(); latest = null; }
        if (warper) warper.dispose();
        post({ type: 'closed' });
        self.close();
      })();
      break;
    default:
      break;
  }
};
