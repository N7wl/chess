// Camera frame -> small warped board image, as fast as the device allows.
//
// Modes. Each has a `readback`, the way the pixels leave the frame.
//   webgl      on the page. A shader samples the video texture through the homography into an N x N target.
//              'sync' uploads the whole frame, 'crop' only the board's box (through a VideoFrame).
//   2d         on the page. drawImage of the board's box into a 2D canvas, getImageData, lookup-table warp.
//   webcodecs  a worker owns the whole fast path, tracker included, and only a tiny message reaches the page.
//              'copy' reads the camera planes directly (no canvas at all), 'crop' and 'sync' use WebGL as above.
//              Frames come from a MediaStreamTrackProcessor (Chrome on the page with the stream moved to the worker,
//              Safari inside the worker with the track moved) or, without one, as VideoFrames made on the page.
//
// Rules every mode keeps
//   The newest frame is always the one that is processed. A frame that waits is dropped when a newer one comes.
//   Every frame is processed at most once and in order. The time given to the tracker never runs backwards.
//   The board image has the same sampling in every mode.
//
// The warps are in grab-warpers.js, the choice of a mode in grab-bench.js, the worker in grab-worker.js. The worker's
// message protocol is in docs/finder.md.

import { warpToBoard } from './homography.js';
import { frameDelay } from './camera.js';
import { refineFromBoard } from './finder.js';
import { GLWarper, Canvas2DWarper, makeCanvas, sourceSize, grabFullFrame, aaFor, testWebGL2, restoreTracker, TAPS } from './grab-warpers.js';
import { boardAgreement, agrees, scoreVariants, chooseVariant, startLoad } from './grab-bench.js';

export { GLWarper, Canvas2DWarper, PlaneWarper, makeCanvas, sourceSize, grabFullFrame, aaFor, AA_MODES } from './grab-warpers.js';
export { chooseVariant, scoreVariants, boardAgreement } from './grab-bench.js';

const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function quantile(a, p) {
  const s = Array.from(a).sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : NaN;
}
const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

/** What this browser offers. */
export function grabberSupport() {
  return {
    webgl2: testWebGL2(),
    worker: typeof Worker === 'function',
    offscreenCanvas: typeof OffscreenCanvas === 'function',
    videoFrame: typeof VideoFrame === 'function',
    trackProcessorOnPage: typeof globalThis.MediaStreamTrackProcessor === 'function',
    frameCallback: typeof HTMLVideoElement !== 'undefined' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype,
  };
}

/**
 * Create a grabber.
 * @param {object} o
 * @param {HTMLVideoElement|HTMLCanvasElement|OffscreenCanvas|ImageBitmap} o.source where the frames come from
 * @param {number} [o.size] N, the board image is N x N RGBA, default 128
 * @param {'auto'|'webgl'|'2d'|'webcodecs'} [o.mode] 'auto' starts with webgl (2d when there is no WebGL2), benchmark() then picks
 * @param {'auto'|'taps1'|'taps4'|'taps16'|'mipmap'} [o.aa] anti-aliasing of the warp. 'auto' (default) follows
 *   how much the board is shrunk, see aaFor
 * @param {'sync'|'crop'|'copy'} [o.readback] default 'copy' for webcodecs and 'sync' for the others,
 *   see the top of this file
 * @param {MediaStreamTrack} [o.track] camera track for the webcodecs mode, taken from source.srcObject when missing
 * @param {string|URL} [o.workerUrl] where grab-worker.js lives, default next to this file
 */
export function createGrabber(o = {}) {
  const size = o.size ?? 128;
  const support = grabberSupport();
  const origin = performance.timeOrigin;
  const statsEvery = o.statsEvery ?? 1;
  let source = o.source;
  let aaAuto = !o.aa || o.aa === 'auto';
  let mode = null, aa = aaAuto ? 'taps4' : o.aa, readback = 'sync';
  let gl = null, glLostAt = -Infinity, c2d = null;
  let corners = null, cornerSize = [0, 0];
  const fullState = {}, refState = {};
  let worker = null, workerCaps = null, workerFeed = null, workerReady = null, clockState = 'unknown';
  let pending = new Map(), nextId = 1;
  let sent = 0, acked = 0, waiting = null; // VideoFrame feed: frames handed over, frames the worker let go, newest frame held back
  let tracker = null, trackerWhere = null, trackerUrl = null, trackerOpts = null, trackerPref = 'auto', lastPush = -Infinity;
  let lastKnown = null; // { fen, orientation } from the tracker's events, in case the worker dies with the tracker in it
  let looks = null; // the worker tracker's calibration, fetched now and then for the same reason
  let loop = null; // { onFrame, onEvents, wantBoard, running, bench }
  let pace = null, watch = null;
  let frameId = 0, lastPresented = -1, dropped = 0, lastWorkerMsg = 0;
  let benching = false;
  const st = { frames: 0, grabMs: 0, trackMs: 0, delayMs: null, delayKnown: false, tFirst: 0, tLast: 0 };
  let refine = { every: 0, minDrift: 0.02, maxDrift: 0.3 };
  let onCorners = null;
  let lastWorkerBoard = null;
  const notes = [];
  const note = (s) => { if (notes[notes.length - 1] !== s) notes.push(s); if (notes.length > 50) notes.shift(); };

  function getTrack() {
    if (o.track) return o.track;
    const so = source && source.srcObject;
    return so && so.getVideoTracks ? so.getVideoTracks()[0] : null;
  }
  function isVideo() { return !!source && typeof source.requestVideoFrameCallback === 'function'; }

  // ---- warps on the page -----------------------------------------------------------------------------
  function ensureGL() {
    const crop = readback === 'crop' && support.videoFrame;
    if (gl && (gl.crop !== crop || gl.isLost())) { gl.dispose(); gl = null; }
    if (!gl) { gl = new GLWarper(makeCanvas(size, size), { size, aa, crop }); if (corners) gl.setCorners(corners, cornerSize[0], cornerSize[1]); }
    return gl;
  }
  function ensure2D() {
    if (!c2d) { c2d = new Canvas2DWarper({ size, aa, oversample: o.oversample }); if (corners) c2d.setCorners(corners, cornerSize[0], cornerSize[1]); }
    return c2d;
  }

  // ---- worker plumbing -------------------------------------------------------------------------------
  function post(msg, transfer) { if (worker) worker.postMessage(msg, transfer || []); }
  function request(msg, transfer, timeout = 0) {
    return new Promise((resolve, reject) => {
      if (!worker) { reject(new Error('no worker')); return; }
      const id = nextId++;
      const t = timeout && setTimeout(() => { if (pending.delete(id)) reject(new Error('the worker did not answer')); }, timeout);
      pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      post({ ...msg, id }, transfer);
    });
  }
  function remember(events) {
    if (trackerWhere === 'worker' && events.some((e) => e.type === 'start')) setTimeout(saveLooks, 1000);
    for (const e of events) if (e.fen) lastKnown = { fen: e.fen, orientation: e.orientation || (lastKnown && lastKnown.orientation) || null };
  }
  function saveLooks() {
    if (trackerWhere === 'worker') request({ type: 'tracker', method: 'exportCalibration', args: [] }, undefined, 1500).then((c) => { looks = c || looks; }, () => {});
  }
  function pushMain(board, tCapture) {
    // The tracker needs a clock that never runs backwards, also when the capture time becomes known in between.
    lastPush = Math.max(lastPush + 0.01, tCapture);
    return tracker.push(board, lastPush);
  }
  /** Bookkeeping and callbacks for one processed frame, whichever side it came from. */
  function deliver(info, grabbed) {
    st.frames++; st.grabMs += (grabbed - st.grabMs) / Math.min(st.frames, 60); st.trackMs += ((info.msTrack || 0) - st.trackMs) / Math.min(st.frames, 60);
    if (!st.tFirst) st.tFirst = info.tGrab;
    st.tLast = info.tGrab;
    if (info.captureKnown) { st.delayKnown = true; st.delayMs = info.tGrab - info.tCapture; }
    const events = info.events;
    if (events && events.length) { remember(events); if (loop.onEvents) loop.onEvents(events, info); }
    if (loop && loop.onFrame) loop.onFrame(info);
  }
  function onWorkerMessage(e) {
    const m = e.data;
    if (m.type === 'frame') {
      lastWorkerMsg = now();
      dropped = m.dropped ?? dropped;
      if (m.board) {
        if (lastWorkerBoard && lastWorkerBoard.buffer.byteLength) post({ type: 'buffer', buffer: lastWorkerBoard.buffer }, [lastWorkerBoard.buffer]);
        lastWorkerBoard = m.board;
      }
      if (!loop || mode !== 'webcodecs') return;
      const info = { frameId: m.frameId, ts: m.ts, tCapture: m.tCapture, captureKnown: m.captureKnown, tPresent: m.tPresent, tArrive: m.tArrive, tGrab: m.tGrab, ms: m.ms, msTrack: m.msTrack || 0, tDone: m.tDone, board: m.board || null, events: m.events || null, tPosted: m.tPosted, tReceived: now() };
      if (tracker && trackerWhere === 'main' && m.board && !benching) {
        const t0 = now();
        info.events = pushMain(m.board, m.tCapture);
        info.tDone = now();
        info.msTrack = info.tDone - t0;
      }
      deliver(info, m.ms);
    } else if (m.type === 'ack') {
      acked = m.closed;
      if (waiting) { const w = waiting; waiting = null; send(w); }
    } else if (m.type === 'corners') {
      // The worker corrected a small drift by itself.
      corners = m.corners;
      if (gl) gl.setCorners(corners, cornerSize[0], cornerSize[1]);
      if (c2d) c2d.setCorners(corners, cornerSize[0], cornerSize[1]);
      if (onCorners) onCorners(corners, m.drift);
    } else if (m.type === 'reply') {
      const p = pending.get(m.id);
      if (p) { pending.delete(m.id); if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error)); }
    } else if (m.type === 'note') {
      note(`worker: ${m.message}`);
    } else if (m.type === 'error') {
      note(`worker: ${m.message}`);
      const [w, h] = sourceSize(source);
      // The page still sees the frame size the corners were made for, so the worker's stream is the odd one (rotated).
      const oddStream = m.code === 'size' && w === cornerSize[0] && h === cornerSize[1];
      if ((oddStream || m.code === 'grab' || m.code === 'track' || m.code === 'stream') && !benching && loop) leaveWorker(m.message);
      else if (grabber.onerror) grabber.onerror(new Error(m.message));
    } else if (m.type === 'ended') {
      note('worker: the camera stream ended');
    }
  }
  function startWorker() {
    if (workerReady) return workerReady;
    workerReady = new Promise((resolve, reject) => {
      if (!support.worker || !support.offscreenCanvas) { reject(new Error('no worker or OffscreenCanvas')); return; }
      try {
        worker = new Worker(o.workerUrl || new URL('./grab-worker.js', import.meta.url), { type: 'module' });
      } catch (e) { reject(e); return; }
      const timer = setTimeout(() => reject(new Error('worker did not start')), 8000);
      worker.onerror = (e) => { clearTimeout(timer); reject(new Error(`worker failed to load: ${e.message || 'error'}`)); };
      worker.onmessage = (e) => {
        if (e.data.type !== 'ready') return;
        clearTimeout(timer);
        workerCaps = e.data.caps;
        worker.onmessage = onWorkerMessage;
        resolve(workerCaps);
      };
      post({ type: 'init', size, aa, readback, originMain: origin, statsEvery });
    });
    workerReady.catch(() => { if (worker) worker.terminate(); worker = null; workerReady = null; });
    return workerReady;
  }
  function closeWorker() {
    if (!worker) return;
    const w = worker;
    w.onerror = null;
    w.onmessage = (e) => { if (e.data.type === 'closed') w.terminate(); };
    w.postMessage({ type: 'close' }); // lets it stop its copy of the camera track
    setTimeout(() => w.terminate(), 1000);
    worker = null; workerReady = null; workerCaps = null; workerFeed = null; clockState = 'unknown'; lastWorkerBoard = null;
    if (waiting) { waiting.frame.close(); waiting = null; }
    sent = 0; acked = 0;
    for (const p of pending.values()) p.reject(new Error('the worker was closed'));
    pending = new Map();
    if (trackerWhere === 'worker') trackerWhere = null;
  }
  /** Give the worker its frames. Track processor when there is one, VideoFrames from the page otherwise. */
  async function feedWorker() {
    if (workerFeed) return workerFeed;
    const track = getTrack();
    if (track && support.trackProcessorOnPage) {
      // Chrome. The processor lives on the page, its stream moves to the worker. One frame of buffer, so a slow
      // consumer always gets the newest frame.
      try {
        const proc = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 });
        post({ type: 'stream', readable: proc.readable }, [proc.readable]);
        workerFeed = 'stream';
      } catch (e) { note(`stream transfer failed: ${e.message}`); }
    }
    if (!workerFeed && track && workerCaps.trackProcessor) {
      // Safari. The processor only exists in workers, a clone of the track moves there.
      let clone = null;
      try {
        clone = track.clone();
        post({ type: 'track', track: clone }, [clone]);
        workerFeed = 'track';
      } catch (e) { if (clone) clone.stop(); note(`track transfer failed: ${e.message}`); }
    }
    if (!workerFeed) {
      if (!support.videoFrame) throw new Error('no MediaStreamTrackProcessor and no VideoFrame, the worker cannot get frames');
      workerFeed = 'videoframe';
    }
    const rate = track && track.getSettings ? track.getSettings().frameRate : 0;
    if (rate) post({ type: 'config', frameRate: rate });
    return workerFeed;
  }
  /** VideoFrame feed. At most three frames are under way, the newest one waits here and replaces an older one. */
  function send(w) {
    if (sent - acked >= 3) {
      if (waiting) { waiting.frame.close(); dropped++; }
      waiting = w;
      return;
    }
    sent++;
    post({ type: 'frame', ...w }, [w.frame]);
  }

  /** The worker does not do its job on this device. Carry on with WebGL on the page, the tracker moves along. */
  let leaving = false;
  async function leaveWorker(why) {
    if (leaving || mode !== 'webcodecs') return;
    leaving = true;
    note(`left the worker: ${why}`);
    try {
      await grabber.setMode(support.webgl2 ? 'webgl' : '2d', { readback: 'sync' });
      if (grabber.onfallback) grabber.onfallback(why);
    } finally { leaving = false; }
  }

  /**
   * Capture times for the worker. A track processor stamps its frames on a clock of its own. The page's frame
   * callback gives a real capture time for the same frames (Chrome). The worker lists a few frames, the page
   * lists a few callbacks, the frames are paired, and the constant
   * difference between the two clocks goes to the worker (see matchClock). Without capture times on the page
   * the delay stays unknown and the worker uses the arrival time.
   */
  function watchCallbacks() {
    const seen = [];
    let on = isVideo();
    const cb = (t, md) => {
      if (!on) return;
      source.requestVideoFrameCallback(cb);
      if (md) seen.push({ capture: md.captureTime > 0 ? md.captureTime : NaN, present: md.presentationTime || t, media: md.mediaTime });
    };
    if (on) source.requestVideoFrameCallback(cb);
    return { seen, stop() { on = false; } };
  }
  async function syncClock() {
    if (!worker || !isVideo() || !workerFeed || workerFeed === 'videoframe' || clockState === 'busy') return clockState;
    clockState = 'busy';
    const w = watchCallbacks();
    let frames = [];
    try { frames = await request({ type: 'clockProbe', frames: 12 }, undefined, 5000); } catch (e) { frames = []; }
    await sleep(60);
    w.stop();
    clockState = 'unknown';
    matchClock(frames, w.seen, (offset) => { if (Number.isFinite(offset)) { post({ type: 'clock', offset }); clockState = 'known'; } });
    return clockState;
  }

  // ---- frame pacing on the page ----------------------------------------------------------------------
  // requestVideoFrameCallback announces every camera frame once. Where it is missing, or when it goes quiet while the
  // video plays on (Safari ties it to the video really being drawn), requestAnimationFrame looks for a new frame.
  function startPacing(cb) {
    stopPacing();
    const p = pace = { rvfc: 0, raf: 0, last: now(), polling: false, time: -1, stopped: false };
    const onRaf = (t) => {
      if (p.stopped) return;
      p.raf = requestAnimationFrame(onRaf);
      if (source && source.currentTime !== undefined) { if (source.currentTime === p.time) return; p.time = source.currentTime; }
      cb(t, null);
    };
    const onVideo = (t, md) => {
      if (p.stopped) return;
      p.rvfc = source.requestVideoFrameCallback(onVideo); // ask again first, so a slow frame never costs the next one
      p.last = now();
      if (p.polling) { p.polling = false; cancelAnimationFrame(p.raf); }
      cb(t, md);
    };
    p.poll = () => { if (!p.polling && !p.stopped) { p.polling = true; p.raf = requestAnimationFrame(onRaf); } };
    if (isVideo()) p.rvfc = source.requestVideoFrameCallback(onVideo); else p.poll();
  }
  function stopPacing() {
    if (!pace) return;
    pace.stopped = true;
    if (pace.rvfc && isVideo()) source.cancelVideoFrameCallback(pace.rvfc);
    if (pace.raf) cancelAnimationFrame(pace.raf);
    pace = null;
  }
  /** Twice a second. Wakes a paused video, replaces a silent frame callback, leaves a silent worker. */
  function startWatch() {
    clearInterval(watch);
    let videoTime = -1, quiet = 0, ticks = 0;
    lastWorkerMsg = now();
    watch = setInterval(() => {
      if (!loop || !visible()) { quiet = 0; lastWorkerMsg = now(); if (pace) pace.last = now(); return; }
      const track = getTrack();
      if (track && (track.muted || track.readyState === 'ended')) { quiet = 0; lastWorkerMsg = now(); return; } // the camera itself is off
      if (source && source.paused && track && source.play) { const p = source.play(); if (p && p.catch) p.catch(() => {}); }
      const t = source ? source.currentTime : undefined, advancing = t !== undefined && t !== videoTime;
      videoTime = t;
      if (pace && isVideo() && !pace.polling && advancing && now() - pace.last > 700) { note('the frame callback went quiet, polling instead'); pace.poll(); }
      if (mode === 'webcodecs' && !benching) {
        if (++ticks % 60 === 0) saveLooks();
        // Two looks in a row, because a page that was blocked sees its timer before the worker's messages.
        if (now() - lastWorkerMsg > Math.max(1500, statsEvery * 120)) quiet++; else quiet = 0;
        if (quiet >= 2) { quiet = 0; leaveWorker('no frames from the worker'); }
      }
    }, 500);
  }

  function onPageFrame(t, md) {
    if (!loop || !loop.running) return;
    if (md) {
      if (lastPresented >= 0 && md.presentedFrames > lastPresented + 1) dropped += md.presentedFrames - lastPresented - 1;
      lastPresented = md.presentedFrames;
    }
    const tNow = now();
    const d = frameDelay(tNow, md);
    const tCapture = d.known ? d.tCapture : tNow;
    const tPresent = md && md.presentationTime ? md.presentationTime : tNow;
    if (mode === 'webcodecs') {
      if (workerFeed !== 'videoframe') return;
      // A drawn canvas costs a copy per VideoFrame, so make none that would only wait. A video just hands out its frame.
      if (!isVideo() && sent > acked) { dropped++; return; }
      let frame;
      try { frame = new VideoFrame(source, { timestamp: Math.round(tNow * 1000) }); } catch (e) { return; } // no frame yet
      send({ frame, tCapture, captureKnown: d.known, tPresent, frameId: ++frameId });
      return;
    }
    const r = grabber.grab();
    if (!r) return;
    r.frameId = ++frameId; r.tCapture = tCapture; r.captureKnown = d.known; r.tPresent = tPresent;
    r.media = md ? md.mediaTime : null;
    if (refine.every > 0 && frameId % refine.every === 0) {
      const fix = refineFromBoard(r.board, size, corners);
      if (fix.ok && fix.drift > refine.minDrift && fix.drift < refine.maxDrift) {
        grabber.setCorners(fix.corners);
        if (onCorners) onCorners(fix.corners, fix.drift);
      }
    }
    r.events = null; r.msTrack = 0;
    if (tracker && trackerWhere === 'main' && !benching) {
      const t0 = now();
      r.events = pushMain(r.board, tCapture);
      r.msTrack = now() - t0;
    }
    r.tDone = now();
    deliver(r, r.ms);
  }

  function nextFrame(timeout = 250) {
    return new Promise((resolve) => {
      let done = false;
      const fin = (md) => { if (!done) { done = true; resolve(md || null); } };
      if (isVideo()) source.requestVideoFrameCallback((t, md) => fin(md)); else requestAnimationFrame(() => fin(null));
      setTimeout(fin, timeout);
    });
  }

  // ---- running and switching -------------------------------------------------------------------------
  /** Point the frames of the running loop at the current mode. Safe to call again. */
  function connect() {
    lastPresented = -1;
    const w = mode === 'webcodecs';
    post({ type: 'config', active: w && !!loop, wantBoard: w && !!loop && (loop.wantBoard || (trackerWhere === 'main' && !benching)) });
    if (!loop || (w && workerFeed !== 'videoframe')) stopPacing(); else startPacing(onPageFrame);
    if (loop) startWatch(); else { clearInterval(watch); watch = null; }
    if (loop && w && !benching && clockState !== 'known') {
      // Learn the capture clock. A few tries, then leave it unknown.
      const mine = loop;
      (async () => {
        for (let i = 0; i < 5 && loop === mine && mode === 'webcodecs' && clockState !== 'known'; i++) {
          await syncClock();
          if (clockState !== 'known') await sleep(1500);
        }
      })();
    }
  }

  /** The worker tries the raw planes first and falls back to WebGL by itself when a frame cannot be read that way. */
  const usual = (m) => (m === 'webcodecs' ? 'copy' : 'sync');

  async function switchTo(m, opt = {}) {
    if (opt.aa === 'auto') { aaAuto = true; if (corners) aa = aaFor(corners, size); } else if (opt.aa) { aa = opt.aa; aaAuto = false; }
    readback = opt.readback || usual(m);
    if (m === 'webcodecs') {
      try {
        await startWorker();
        if (corners) post({ type: 'corners', corners, width: cornerSize[0], height: cornerSize[1] });
        post({ type: 'config', aa, refine, readback, resetCounts: true });
        await feedWorker();
        mode = 'webcodecs';
      } catch (e) {
        note(`webcodecs mode not available: ${e.message}`);
        m = support.webgl2 ? 'webgl' : '2d';
        readback = 'sync';
      }
    }
    if (m === 'webgl') {
      if (readback !== 'crop') readback = 'sync';
      try { ensureGL().setAA(aa); mode = 'webgl'; } catch (e) { note(`webgl mode not available: ${e.message}`); m = '2d'; }
    }
    if (m === '2d') { readback = 'sync'; ensure2D().setAA(aa); mode = '2d'; }
    return mode;
  }

  async function saveTracker() {
    let s = null, calibration = null;
    try {
      const left = trackerWhere === 'worker' ? (k) => request({ type: 'tracker', method: k, args: [] }, undefined, 800) : async (k) => tracker[k]();
      s = await left('state');
      calibration = await left('exportCalibration');
    } catch (e) { /* the worker is gone or this tracker has no such method */ }
    if (!s) s = lastKnown;
    if (!calibration && trackerWhere === 'worker') calibration = looks;
    return s ? { calibration, fen: s.fen || null, orientation: s.orientation || null } : null;
  }

  /** Load the tracker where the frames are now. */
  async function loadTracker(state) {
    let why;
    if (mode === 'webcodecs' && trackerPref !== 'main') {
      try {
        await request({ type: 'useTracker', url: trackerUrl, opts: trackerOpts, state });
        trackerWhere = 'worker'; tracker = null;
        return { where: 'worker' };
      } catch (e) {
        why = `tracker could not load in the worker (${e.message}), running it on the page`;
        note(why);
        if (trackerPref === 'worker') throw e;
      }
    }
    const mod = await import(/* @vite-ignore */ trackerUrl);
    tracker = mod.createTracker(trackerOpts);
    if (state) restoreTracker(tracker, state);
    trackerWhere = 'main'; lastPush = -Infinity;
    if (worker) post({ type: 'dropTracker' });
    return { where: 'main', note: why };
  }

  /** After a mode switch. The tracker follows the frames and keeps what it knows. */
  async function settle() {
    if (benching) return;
    if (trackerUrl) {
      const right = mode === 'webcodecs' ? trackerWhere === 'worker' || (trackerWhere === 'main' && trackerPref === 'main') : trackerWhere === 'main';
      if (!right) { if (loop) post({ type: 'config', active: false }); await loadTracker(await saveTracker()).catch((e) => note(`tracker reload failed: ${e.message}`)); }
    }
    if (mode !== 'webcodecs') closeWorker();
    connect();
  }

  let queue = Promise.resolve();
  /** Mode switches, tracker loads and the benchmark run one after another. */
  function oneAtATime(fn) {
    const p = queue.then(fn);
    queue = p.catch(() => {});
    return p;
  }

  // ---- benchmark -------------------------------------------------------------------------------------
  function refBoard(want) {
    const f = grabFullFrame(source, Infinity, refState);
    return f && f.width === cornerSize[0] ? warpToBoard(f.rgba, f.width, f.height, corners, size, { taps: TAPS[want] || 1 }) : null;
  }

  /** Compare a variant's board with the reference warp of the page's own frame. The best of a few frames counts. */
  async function checkVariant(v, want) {
    let best = null;
    const judge = (ref, board) => { if (!ref || !board) return; const x = boardAgreement(ref, board); if (!best || x.residual < best.residual) best = x; };
    if (v.mode === 'webcodecs') {
      const refs = [];
      let r = null;
      const p = request({ type: 'sample' }, undefined, 3000).then((x) => { r = x; }, (e) => { r = { error: e.message }; });
      post({ type: 'config', active: false });
      if (workerFeed === 'videoframe') onceFrame();
      for (let i = 0; i < 12 && !r; i++) { await nextFrame(); refs.push(refBoard(want)); if (refs.length > 3) refs.shift(); }
      await p;
      if (r.error) return { error: r.error };
      await nextFrame(); refs.push(refBoard(want));
      for (const ref of refs) judge(ref, r.board);
      return best && { ...best, canvas: r.canvas };
    }
    for (let i = 0; i < 3 && !(best && agrees(best)); i++) {
      await nextFrame();
      const g = grabber.grab();
      if (g) judge(refBoard(want), g.board);
    }
    return best;
  }
  function onceFrame() {
    try { send({ frame: new VideoFrame(source, { timestamp: Math.round(now() * 1000) }), tCapture: now(), captureKnown: false, tPresent: now(), frameId: ++frameId }); } catch (e) { /* no frame yet */ }
  }

  /** Run one variant through the same loop the game uses and measure what comes out. */
  async function timeVariant(v, { ms, frames, maxMs, want }) {
    const entry = { ...v, aa: v.aa || want, readback: v.readback || usual(v.mode), msPerFrame: Infinity, p90: Infinity, mainMs: 0, frames: 0 };
    const got = await switchTo(v.mode, { aa: entry.aa, readback: entry.readback });
    if (got !== v.mode || readback !== entry.readback) { entry.note = notes[notes.length - 1] || 'not available here'; return entry; }
    const list = [];
    let warm = 2;
    loop = { onFrame: (i) => { if (warm > 0) warm--; else list.push({ ts: i.ts, tCapture: i.captureKnown ? i.tCapture : NaN, tPresent: i.tPresent, tArrive: i.tArrive, tDone: i.tDone, ms: i.ms, id: i.frameId }); }, onEvents: null, wantBoard: false, running: true };
    const seen = v.mode === 'webcodecs' && workerFeed !== 'videoframe' ? watchCallbacks() : null;
    connect();
    const t0 = now();
    while (!(list.length >= frames && now() - t0 >= ms) && !(list.length >= 3 && now() - t0 >= maxMs) && now() - t0 < maxMs * 2.5) await sleep(15);
    loop.running = false; loop = null;
    connect();
    if (seen) {
      seen.stop();
      matchClock(list, seen.seen, (cap, pre) => {
        for (const f of list) { if (Number.isFinite(cap)) f.tCapture = f.ts / 1000 + cap; f.tPresent = f.ts / 1000 + pre; }
        if (Number.isFinite(cap)) { post({ type: 'clock', offset: cap }); clockState = 'known'; }
      });
    }
    if (readback !== entry.readback) { entry.note = notes[notes.length - 1]; return entry; } // it failed and fell back while running
    if (!list.length) { entry.note = 'no frames came through'; return entry; }
    const q = (f, p) => { const a = list.map(f); return a.every(Number.isFinite) ? quantile(a, p) : undefined; };
    entry.msPerFrame = q((f) => f.ms, 0.5); entry.p90 = q((f) => f.ms, 0.9);
    entry.mainMs = v.mode === 'webcodecs' ? 0 : entry.msPerFrame;
    entry.age = q((f) => f.tDone - f.tCapture, 0.5); entry.age90 = q((f) => f.tDone - f.tCapture, 0.9);
    entry.rel = q((f) => f.tDone - (f.tPresent ?? NaN), 0.5); entry.rel90 = q((f) => f.tDone - (f.tPresent ?? NaN), 0.9);
    entry.frames = list.length;
    entry.gap = list.length > 1 ? (list[list.length - 1].tDone - list[0].tDone) / (list.length - 1) : maxMs;
    entry.fps = 1000 / entry.gap;
    if (v.mode === 'webcodecs') entry.feed = workerFeed;
    for (let i = 1; i < list.length; i++) if (list[i].id <= list[i - 1].id || (list[i].ts !== undefined && list[i].ts <= list[i - 1].ts)) entry.rejected = 'frames out of order';
    return entry;
  }

  async function runBenchmark(opt) {
    if (!corners) throw new Error('benchmark needs corners, call setCorners first');
    const prev = { mode, aa, readback, aaAuto }, running = loop;
    const want = aaAuto ? aaFor(corners, size) : aa;
    const kept = trackerUrl ? await saveTracker() : null;
    const variants = opt.variants || [
      ...(support.webgl2 ? [{ mode: 'webgl', readback: 'sync' }, ...(support.videoFrame ? [{ mode: 'webgl', readback: 'crop' }] : [])] : []),
      { mode: '2d', readback: 'sync' },
      // A canvas lives on the page, sending its pictures to a worker only adds a trip through the graphics process.
      ...(getTrack() && support.worker && support.offscreenCanvas && support.videoFrame ? [{ mode: 'webcodecs', readback: 'copy' }, { mode: 'webcodecs', readback: 'crop' }] : []),
    ];
    const results = [];
    let pick = null;
    benching = true; loop = null; connect();
    const unload = opt.load === false ? () => {} : typeof opt.load === 'function' ? await opt.load() : await startLoad();
    try {
      for (const v of variants) {
        let r;
        try {
          r = await timeVariant(v, { ms: opt.ms ?? 350, frames: opt.frames ?? 10, maxMs: opt.maxMs ?? 900, want });
          if (r.frames > 0 && !r.rejected && opt.check !== false) {
            const c = await checkVariant(r, want);
            if (c && c.error) r.rejected = c.error;
            else if (c) {
              r.check = c.residual; r.checkMean = c.mean;
              if (c.canvas) { r.canvas = c.canvas; if (r.readback === 'copy' && c.canvas !== 'copy') r.rejected = `ran as ${c.canvas}`; if (r.readback === 'crop' && c.canvas !== 'webgl crop') r.rejected = `ran as ${c.canvas}`; }
              if (!agrees(c, opt.checkLimit)) r.rejected = 'the picture does not match the reference';
            }
          }
        } catch (e) { r = { ...v, aa: v.aa || want, msPerFrame: Infinity, p90: Infinity, mainMs: 0, frames: 0, note: e.message }; }
        results.push(r);
      }
    } finally {
      if (typeof unload === 'function') unload();
      loop = null;
    }
    scoreVariants(results);
    pick = chooseVariant(results);
    results.sort((a, b) => (a.score === b.score ? 0 : a.score - b.score));
    for (const r of results) r.chosen = r === pick;
    const to = opt.apply !== false && pick ? pick : prev;
    await switchTo(to.mode, { aa: to.aa, readback: to.readback });
    aaAuto = prev.aaAuto; // keep following the board size
    benching = false; loop = running;
    if (trackerUrl) { trackerWhere = null; await loadTracker(kept).catch((e) => note(`tracker reload failed: ${e.message}`)); }
    await settle();
    return results;
  }

  const grabber = {
    size,
    support,
    notes,
    onerror: null,
    /** Called with a reason when the worker failed during a game and the grabber moved to the page. */
    onfallback: null,
    /** Resolves when the first mode is usable. */
    ready: null,
    get mode() { return mode; },
    get aa() { return aa; },
    get readback() { return readback; },
    /** Where the frames of the webcodecs mode come from: 'stream', 'track' or 'videoframe'. */
    get feed() { return workerFeed; },

    setSource(src) { source = src; },

    /** corners TL, TR, BR, BL in source (camera frame) pixels. Call again when refineCorners moved them. */
    setCorners(c) {
      const [w, h] = sourceSize(source);
      corners = c.map((p) => [p[0], p[1]]);
      cornerSize = [w, h];
      if (aaAuto) {
        const want = aaFor(corners, size);
        if (want !== aa) { aa = want; if (gl) gl.setAA(aa); if (c2d) c2d.setAA(aa); post({ type: 'config', aa }); }
      }
      if (gl) gl.setCorners(corners, w, h);
      if (c2d) c2d.setCorners(corners, w, h);
      post({ type: 'corners', corners, width: w, height: h });
    },

    /**
     * Switch mode. 'webcodecs' starts the worker. Resolves to the mode that is really in use. Works during a game,
     * the loop goes on. The tracker moves along with its learned looks and reads the running game off the board, so it
     *   sends a `start` event with `joined: true`.
     * @param {'webgl'|'2d'|'webcodecs'} m @param {{aa?: string, readback?: 'sync'|'crop'|'copy'}} [opt] pass the fields
     *   of the chosen benchmark entry. A missing readback means 'copy' for
     *   webcodecs and 'sync' for the others
     */
    setMode(m, opt = {}) {
      return oneAtATime(async () => { await switchTo(m, opt); await settle(); return mode; });
    },

    /**
     * Newest frame, warped. Synchronous, for the 'webgl' and '2d' modes. In 'webcodecs' mode the worker pushes
     * frames by itself (see start), grab() then returns the latest board it sent, or null.
     * The board buffer is reused by the next grab, copy it to keep it.
     * @returns {{board: Uint8ClampedArray, tCapture: number, tGrab: number, ms: number}|null}
     */
    grab() {
      if (!corners) return null;
      if (mode === 'webcodecs') {
        return lastWorkerBoard ? { board: lastWorkerBoard, tCapture: st.tLast, tGrab: st.tLast, ms: st.grabMs } : null;
      }
      const [w, h] = sourceSize(source);
      if (!w || !h || (source.readyState !== undefined && source.readyState < 2)) return null;
      if (w !== cornerSize[0] || h !== cornerSize[1]) return null; // the frame size changed, the corners are stale
      const t0 = now();
      let board = null;
      if (mode === 'webgl') {
        try {
          if (gl.isLost()) {
            // The browser took the graphics context (memory pressure, app switch). Make a new one, unless that just happened.
            note('webgl context lost');
            if (t0 - glLostAt < 3000) throw new Error('context lost again');
            glLostAt = t0;
            ensureGL();
          }
          board = gl.grab(source);
          if (gl.isLost()) return null; // nothing was read, the buffer still holds the last frame
        } catch (e) {
          if (readback === 'crop') { note(`crop does not work here (${e.message})`); readback = 'sync'; return grabber.grab(); }
          note(`webgl failed (${e.message}), using 2d`);
          ensure2D().setAA(aa); mode = '2d';
        }
      }
      if (mode === '2d') board = c2d.grab(source);
      return { board, tCapture: t0, tGrab: t0, ms: now() - t0 };
    },

    /** Like grab() with the non-blocking WebGL readback. Resolves at least one task later, so the loop never uses it. */
    async grabAsync() {
      if (!corners || mode !== 'webgl') return grabber.grab();
      const t0 = now();
      const board = await ensureGL().grabAsync(source);
      return { board, tCapture: t0, tGrab: t0, ms: now() - t0 };
    },

    /** Low-res full frame for findBoard. { rgba, width, height, scale } or null. Corners found in it must be divided by scale. */
    grabFull(maxSide = 480) {
      return grabFullFrame(source, maxSide, fullState);
    },

    /**
     * Load the tracker where the fast path runs. In 'webcodecs' mode that is the worker. If the module cannot
     * load there (an import map does not reach workers), it is loaded on the page and the worker sends boards.
     * @param {string|URL} url tracker module, must export createTracker @param {object} [opts] createTracker options
     * @param {{where?: 'auto'|'worker'|'main'}} [how]
     * @returns {Promise<{where: 'worker'|'main', note?: string}>}
     */
    useTracker(url, opts, how = {}) {
      return oneAtATime(async () => {
        trackerUrl = String(url); trackerOpts = opts; trackerPref = how.where ?? 'auto';
        lastKnown = null; looks = null;
        const r = await loadTracker(null);
        connect();
        return r;
      });
    },

    /** Call a tracker method wherever the tracker lives. Always a Promise. */
    tracker: {
      call(method, ...args) {
        if (trackerWhere === 'worker') return request({ type: 'tracker', method, args });
        if (!tracker) return Promise.reject(new Error('no tracker loaded'));
        try { return Promise.resolve(tracker[method](...args)); } catch (e) { return Promise.reject(e); }
      },
      get where() { return trackerWhere; },
    },

    /**
     * Run the fast path. The newest camera frame each time, no frame twice, in order.
     * @param {object} cb
     * @param {(events: object[], info: object) => void} [cb.onEvents] tracker events of a frame (only when there are any)
     * @param {(info: object) => void} [cb.onFrame] every frame. info = { frameId, tCapture, captureKnown, tPresent, tGrab,
     *   ms, msTrack, tDone, board, events }. tDone - tCapture is the age of the frame when the tracker had looked at it
     * @param {boolean} [cb.wantBoard] also deliver the board image in 'webcodecs' mode (costs one transfer per frame)
     */
    start(cb = {}) {
      loop = { onFrame: cb.onFrame || null, onEvents: cb.onEvents || null, wantBoard: !!cb.wantBoard, running: true };
      connect();
    },

    stop() {
      if (loop) loop.running = false;
      loop = null;
      connect();
    },

    /** The corners in use now (they move when the drift fix is on). */
    get corners() { return corners ? corners.map((p) => [p[0], p[1]]) : null; },

    /**
     * Automatic drift fix, off by default. Every `every` frames the warped board image is checked with
     * refineFromBoard (about half a millisecond) and the corners follow when they are off by more than minDrift
     * of a square. Runs where the fast path runs, also inside the worker.
     * @param {number} every 0 turns it off @param {{minDrift?: number, maxDrift?: number, onCorners?: (corners: number[][], drift: number) => void}} [opt]
     */
    setAutoRefine(every, opt = {}) {
      refine = { every: every | 0, minDrift: opt.minDrift ?? 0.02, maxDrift: opt.maxDrift ?? 0.3 };
      onCorners = opt.onCorners || null;
      post({ type: 'config', refine });
    },

    /** Try again to learn the worker's capture clock. Resolves to 'known' or 'unknown'. */
    syncClock,

    /** Running averages. fps is measured from processed frames. delayMs is null when the browser hides the capture time. */
    stats() {
      const span = st.tLast - st.tFirst;
      return { mode, aa, readback, feed: workerFeed, clock: clockState, tracker: trackerWhere, frames: st.frames, fps: span > 0 ? (st.frames - 1) * 1000 / span : 0, grabMs: st.grabMs, trackMs: st.trackMs, delayKnown: st.delayKnown, delayMs: st.delayMs, dropped };
    },
    resetStats() { st.frames = 0; st.grabMs = 0; st.trackMs = 0; st.tFirst = 0; st.tLast = 0; dropped = 0; post({ type: 'config', resetCounts: true }); },

    /**
     * Try every variant on this device through the loop the game uses, with the processor as busy as in a game, and
     * switch to the best one. Needs corners and a playing source. About half a second per variant, five variants.
     * Run it once and remember { mode, aa, readback } of the chosen entry.
     *
     * A variant is out when its board differs from the reference warp of the same scene or when its frames come out of
     * order. Among the rest the lowest score wins, see scoreVariants in grab-bench.js.
     * @param {object} [opt]
     * @param {number} [opt.frames] frames to time at least, default 10 @param {number} [opt.ms] time per variant, default 350
     * @param {number} [opt.maxMs] stop after this when at least 3 frames came, default 900
     * @param {boolean|(() => Promise<() => void>)} [opt.load] busy workers while measuring. Default a stand-in for the
     *   engine workers. false when the engines are searching already, or a function that starts a load and resolves to
     *   its stop function
     * @param {boolean} [opt.apply] false only measures @param {boolean} [opt.check] false skips the picture check
     * @param {{mode: string, aa?: string, readback?: string}[]} [opt.variants]
     * @returns {Promise<object[]>} best first. { mode, aa, readback, msPerFrame, p90, mainMs, frames, fps, gap, age, age90,
     *   rel, rel90, check, score, basis, chosen, rejected?, note?, feed?, canvas? }
     *   age is capture to "tracker could look at it" (undefined when the browser hides the capture time), rel the same
     *   from the moment the frame was shown on the page, check the difference to the reference in grey levels
     */
    benchmark(opt = {}) { return oneAtATime(() => runBenchmark(opt)); },

    destroy() {
      grabber.stop();
      closeWorker();
      if (gl) gl.dispose();
      gl = null; c2d = null; tracker = null;
    },
  };

  grabber.ready = oneAtATime(async () => {
    await switchTo(o.mode && o.mode !== 'auto' ? o.mode : (support.webgl2 ? 'webgl' : '2d'), { readback: o.readback });
    connect();
    return grabber;
  });
  return grabber;
}

/**
 * Pair worker frames with page frame callbacks and derive the clock offset. Pure, exported for the tests.
 * The same camera frame carries the same media time on both sides, apart from a constant. Real frame intervals
 * jitter by microseconds, so the right pairing is the one where that constant repeats. If the intervals are
 * perfectly even, several pairings repeat equally well and the arrival times break the tie.
 * @param {{ts: number, tArrive: number}[]} frames from the worker (ts in microseconds, tArrive on the page clock)
 * @param {{capture: number, present: number, media?: number}[]} seen from the page's frame callbacks (media in seconds)
 *   capture may be missing (Safari), then only the second offset means something
 * @param {(offset: number, presentOffset: number) => void} send called when the pairing is trustworthy.
 *   capture time = ts / 1000 + offset, time shown on the page = ts / 1000 + presentOffset
 * @returns {'known'|'unknown'}
 */
export function matchClock(frames, seen, send) {
  if (frames.length < 4 || seen.length < 4) return 'unknown';
  const gaps = [];
  for (let i = 1; i < frames.length; i++) gaps.push((frames[i].ts - frames[i - 1].ts) / 1000);
  gaps.sort((a, b) => a - b);
  const interval = gaps[gaps.length >> 1] || 33;
  const buckets = new Map();
  for (const f of frames) {
    for (const s of seen) {
      if (typeof s.media !== 'number') continue;
      const k = Math.round((f.ts - s.media * 1e6) / 4); // 4 microsecond buckets
      let b = buckets.get(k) || buckets.get(k - 1) || buckets.get(k + 1);
      if (!b) { b = { n: 0, off: 0, pre: 0, arr: 0 }; buckets.set(k, b); }
      b.n++; b.off += s.capture - f.ts / 1000; b.pre += s.present - f.ts / 1000; b.arr += Math.abs(f.tArrive - s.present);
    }
  }
  let best = null;
  for (const b of buckets.values()) {
    if (b.n < 4) continue;
    if (!best || b.n > best.n + 1 || (b.n >= best.n - 1 && b.arr / b.n < best.arr / best.n)) best = b;
  }
  if (!best) return 'unknown';
  // The frames must have reached the worker and the page within a couple of frame times of each other.
  if (best.arr / best.n > 2.5 * interval) return 'unknown';
  send(best.off / best.n, best.pre / best.n);
  return 'known';
}
