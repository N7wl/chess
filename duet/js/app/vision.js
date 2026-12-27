// Camera side of the controller. Opens the camera, finds the board, picks the fastest grab mode, plugs the
// tracker in and runs the frame loop. Also everything that can go wrong there: no camera, no permission,
// the page going to the background, the board leaving the picture.
//
// Browser only. The game logic is in game.js and gets the tracker events through `onEvents`.
import { openCamera } from '../vision/camera.js';
import { createGrabber } from '../vision/grabber.js';
import { findBoard, refineCorners } from '../vision/finder.js';
import { scaleCorners } from '../vision/homography.js';
import { KEYS } from './store.js';

const SIZE = 128;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Which setup screen text fits a camera error. */
export function cameraStatusOf(err) {
  const name = err && err.name;
  const msg = String((err && err.message) || '');
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return 'denied';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError' || /no camera access/i.test(msg)) return 'missing';
  return 'error';
}

/** Largest distance between two sets of corners, in pixels. */
function cornerShift(a, b) {
  let m = 0;
  for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]));
  return m;
}
const sideOf = (c) => (Math.hypot(c[1][0] - c[0][0], c[1][1] - c[0][1]) + Math.hypot(c[2][0] - c[3][0], c[2][1] - c[3][1])) / 2;

/**
 * @param {object} o
 * @param {object} o.ui                createUI() result (owns the <video>)
 * @param {object} o.store             createStore() result
 * @param {(events: object[], info: object) => void} o.onEvents  tracker events, called in the frame's task
 * @param {() => void} [o.onLeaveGame] the board is searched from scratch, the setup screen is up again
 * @param {() => { fen: string|null, orientation: string, inGame: boolean }} [o.position]  what the game knows, to pick a game up again
 * @param {(msg: string, err?: any) => void} [o.log]
 * @param {(text: string) => void} [o.say]  short notice for the user, '' clears it
 * @param {string|URL} [o.trackerUrl]
 * @param {(fn: () => any, maxWaitMs?: number) => Promise<any>} [o.gate]  runs worker starts one at a time, see gate.js
 * @param {'webgl'|'2d'|'webcodecs'|null} [o.forceGrab]  skip the benchmark and use this way of grabbing (for comparing them on a phone)
 */
export function createVision({ ui, store, onEvents, onLeaveGame = () => {}, position = () => ({ fen: null, orientation: 'white', inGame: false }), log = () => {}, say = null, gate = (fn) => Promise.resolve().then(fn), forceGrab = null, trackerUrl = new URL('../vision/tracker.js', import.meta.url) }) {
  let status = 'off'; // off | starting | searching | preparing | running | error
  let flow = 0;       // goes up whenever a running search or preparation must stop
  let camera = null;
  let grabber = null;
  let corners = null; // camera pixels, TL TR BR BL
  let manual = false;
  let trackerWhere = null;
  let lost = false;
  let started = false; // the tracker has seen a game since the frame loop began
  let refinding = false;
  let lastFrameAt = 0;
  let frames = 0;
  let bench = null;
  let lockInfo = null;
  let fpsInfo = null;
  let restarts = 0;
  let cornersSavedAt = 0;
  // Worker to page delay of the newest frames (only when the grab runs in the worker). Shows how busy the page is.
  const hops = new Float32Array(256);
  let hopCount = 0;
  const tell = say || ((text) => ui.set({ message: text }));

  const nextFrame = (timeout = 250) => new Promise((resolve) => {
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    const v = ui.video;
    if (v && typeof v.requestVideoFrameCallback === 'function') v.requestVideoFrameCallback(fin); else requestAnimationFrame(fin);
    setTimeout(fin, timeout);
  });

  function saveCorners(force) {
    const t = performance.now();
    if (!corners || (!force && t - cornersSavedAt < 5000)) return;
    cornersSavedAt = t;
    store.set(KEYS.corners, { corners, width: ui.video.videoWidth, height: ui.video.videoHeight });
  }

  function savedCorners() {
    const s = store.get(KEYS.corners);
    if (!s || !Array.isArray(s.corners) || s.corners.length !== 4) return null;
    return s.width === ui.video.videoWidth && s.height === ui.video.videoHeight ? s.corners : null;
  }

  function teardown() {
    if (grabber) { try { grabber.destroy(); } catch (e) { log('grabber.destroy', e); } grabber = null; }
    if (camera) { try { camera.stop(); } catch (e) { log('camera.stop', e); } camera = null; }
    trackerWhere = null;
    lost = false;
  }

  // ------------------------------------------------------------------ finding the board

  /** One look at the picture. Returns corners in camera pixels or null. */
  function lookOnce(tries, hint) {
    const full = grabber.grabFull(480);
    if (!full) return { full: null, found: null };
    const opts = {};
    if (hint) opts.corners = scaleCorners(hint, full.scale);
    // The cheap pass on most tries, the whole chain every fourth.
    if (tries % 4) opts.methods = ['xcorner'];
    const res = findBoard(full.rgba, full.width, full.height, opts);
    if (!res) return { full, found: null };
    let found = scaleCorners(res.corners, 1 / full.scale);
    try {
      // Sharpen the corners on the large frame.
      const big = grabber.grabFull(1280);
      if (big) found = scaleCorners(refineCorners(big.rgba, big.width, big.height, scaleCorners(res.corners, big.scale / full.scale)), 1 / big.scale);
    } catch (e) { log('refineCorners', e); }
    return { full, found, method: res.method, score: res.score };
  }

  /** Looks until the board is found twice in the same place (the phone may still be in the user's hand). */
  async function search(id) {
    status = 'searching';
    let tries = 0;
    let candidate = null;
    const old = corners || savedCorners();
    while (id === flow && !manual) {
      let look = { full: null, found: null };
      try { look = lookOnce(tries, candidate || (tries < 6 ? old : null)); } catch (e) { log('findBoard', e); }
      tries++;
      if (id !== flow || manual) return false;
      if (look.found) {
        if (candidate && cornerShift(candidate, look.found) < sideOf(look.found) / 8 * 0.4) { corners = look.found; return true; }
        candidate = look.found;
        ui.set({ corners: candidate });
      } else {
        if (candidate) { candidate = null; ui.set({ corners: null }); }
        if (look.full && tries % 3 === 0) { try { await camera.easeOverexposure(look.full.rgba); } catch (e) { /* no such control */ } }
        if (tries > 12) await sleep(120); // nothing in sight, look a little less often
      }
      await nextFrame();
    }
    return false;
  }

  // ------------------------------------------------------------------ from corners to a running loop

  async function pickGrabMode(id) {
    if (forceGrab) {
      const got = await grabber.setMode(forceGrab).catch((e) => { log('forced grab mode', e); return null; });
      log(`grab mode forced to ${forceGrab}, got ${got}`);
      return;
    }
    const ua = navigator.userAgent;
    const saved = store.get(KEYS.grab);
    const want = grabber.aa; // what the board size asks for
    const keep = (list) => {
      bench = list;
      const win = list.find((b) => b.chosen);
      if (!win) return false;
      store.set(KEYS.grab, { mode: win.mode, aa: !win.aa || win.aa === want ? 'auto' : win.aa, readback: win.readback || 'sync', ms: win.msPerFrame, ua, at: Date.now() });
      return true;
    };
    if (saved && saved.ua === ua && saved.mode) {
      try {
        if (saved.mode === 'webcodecs') {
          // The worker gets its frames by another route. A short run of that one mode checks its picture against the page's.
          const list = await grabber.benchmark({ frames: 6, variants: [{ mode: 'webcodecs', aa: saved.aa === 'auto' ? want : saved.aa }] });
          if (list[0] && list[0].chosen) { bench = list; return; }
        } else {
          const got = await grabber.setMode(saved.mode, { aa: saved.aa, readback: saved.readback });
          if (got === saved.mode) return;
        }
      } catch (e) { log('saved grab mode', e); }
      if (id !== flow) return;
    }
    tell('Finding the fastest way to read the picture. This takes a few seconds and is only needed once.');
    try {
      keep(await grabber.benchmark());
    } catch (e) {
      log('grabber.benchmark', e); // the grabber stays on the mode it started with
    }
    if (id === flow) tell('');
  }

  async function loadTracker() {
    const r = await grabber.useTracker(trackerUrl, { size: SIZE });
    trackerWhere = r.where;
    if (r.note) log(r.note);
    const cal = store.get(KEYS.calibration);
    let joined = false;
    if (cal) joined = !!(await grabber.tracker.call('importCalibration', cal).catch((e) => { log('importCalibration', e); return false; }));
    // Coming back to a running game (the camera had to be opened again). With learned looks the tracker reads
    // the board itself. Without them it takes the position we had.
    const p = position();
    if (p.inGame && p.fen && !joined) await grabber.tracker.call('reset', p.fen, p.orientation).catch((e) => log('tracker.reset', e));
  }

  function onFrame(info) {
    frames++;
    lastFrameAt = info.tReceived || performance.now();
    if (info.tPosted !== undefined) hops[hopCount++ & 255] = info.tReceived - info.tPosted;
  }

  function hopStats() {
    const n = Math.min(hopCount, 256);
    if (!n) return null;
    const list = Array.from(hops.subarray(0, n)).sort((a, b) => a - b);
    return { n, p50: list[n >> 1], p95: list[Math.min(n - 1, Math.floor(n * 0.95))], max: list[n - 1] };
  }

  function events(list, info) {
    for (let i = 0; i < list.length; i++) {
      const t = list[i].type;
      if (t === 'lost') { lost = true; refind(flow); } else if (t === 'start' || t === 'move') { lost = false; started = true; }
    }
    onEvents(list, info);
  }

  function startLoop() {
    grabber.setAutoRefine(30, { onCorners: (c) => { corners = c; saveCorners(false); } });
    grabber.start({ onEvents: events, onFrame });
    lastFrameAt = performance.now();
    status = 'running';
    tell('');
    ui.set({ busy: false });
    // Until the tracker reports a game, keep checking the corners. A box over the board (chess.com shows one
    // before a game) can make the first find land in the wrong place.
    started = false;
    refind(flow);
  }

  /** Corners are known. Lock the camera, choose the grab mode, load the tracker, run. */
  async function prepare(id) {
    status = 'preparing';
    grabber.setCorners(corners);
    ui.set({ corners, busy: true }); // "Board found. One moment." until the frame loop runs
    saveCorners(true);
    try { lockInfo = await camera.lock({ maxExposureMs: 8 }); } catch (e) { log('camera.lock', e); }
    if (id !== flow) return;
    if (!trackerWhere) {
      try {
        // Both steps can start the grab worker. Wait for other worker starts, but not long: the game comes first.
        await gate(async () => {
          if (id !== flow) return;
          await pickGrabMode(id);
          if (id === flow) await loadTracker();
        }, 3000);
      } catch (e) {
        log('tracker', e);
        status = 'error';
        tell('The part that reads the board did not load. Check the connection and open the app again.');
        return;
      }
      if (id !== flow || !trackerWhere) return;
      grabber.setCorners(corners); // they may have been dragged in the meantime
    }
    startLoop();
  }

  /** The tracker lost the board. Look for it again while the game screen stays up. */
  async function refind(id) {
    if (refinding || manual || !grabber) return;
    refinding = true;
    try {
      let tries = 0;
      while (id === flow && (lost || !started) && grabber) {
        let look = { found: null };
        try { look = lookOnce(tries, corners); } catch (e) { log('findBoard', e); }
        tries++;
        if (id !== flow || !(lost || !started)) break;
        // While waiting for a game only a clear miss counts, so small jitter never moves the picture.
        const limit = lost ? 1.5 : sideOf(look.found || corners) / 8 * 0.4;
        if (look.found && corners && cornerShift(look.found, corners) > limit) {
          corners = look.found;
          grabber.setCorners(corners);
          ui.set({ corners });
          saveCorners(true);
        }
        // With the corners right the tracker finds its way back by itself (start position, or a joined game).
        await sleep(lost ? (look.found ? 700 : 300) : 2000);
      }
    } finally { refinding = false; }
  }

  // ------------------------------------------------------------------ public flows

  async function start() {
    const id = ++flow;
    teardown();
    status = 'starting';
    // With a game on the screen this is a restart, and the setup screen with its own texts is not visible.
    const inGame = position().inGame;
    tell(inGame ? 'Opening the camera again' : '');
    ui.set({ cameraStatus: 'starting', corners: null, busy: false });
    try {
      camera = await openCamera({ video: ui.video });
    } catch (e) {
      if (id !== flow) return;
      status = 'error';
      log('openCamera', e);
      ui.set({ cameraStatus: cameraStatusOf(e) });
      if (inGame) tell('The camera stopped. Open the menu and tap "Find the board again".');
      return;
    }
    if (id !== flow) { camera.stop(); camera = null; return; }
    for (const line of camera.log) log(`camera: ${line}`);
    camera.track.addEventListener('ended', () => { if (id === flow) cameraGone('the camera stream ended'); });
    ui.set({ cameraStatus: 'on' });
    camera.measure(1000).then((m) => { fpsInfo = m; }, () => {});
    try {
      grabber = createGrabber({ source: ui.video, size: SIZE });
      grabber.onerror = (e) => log('grabber', e);
      await grabber.ready;
    } catch (e) {
      if (id !== flow) return;
      status = 'error';
      log('createGrabber', e);
      ui.set({ cameraStatus: 'error' });
      tell('This browser cannot read the camera picture.');
      return;
    }
    if (id !== flow) return;
    if (manual && corners) { await prepare(id); return; }
    if (await search(id)) await prepare(id);
  }

  /** Look for the board from scratch (menu, or the "Find board" button). The camera keeps running. */
  async function recalibrate() {
    if (!camera || !grabber) { await start(); return; }
    const id = ++flow;
    manual = false;
    lost = false;
    try { grabber.stop(); } catch (e) { log('grabber.stop', e); }
    onLeaveGame();
    tell('');
    ui.set({ phase: 'searching', corners: null, unsureSquares: null });
    // The learned looks stay, so a running game is picked up again once the board is back.
    if (trackerWhere) await grabber.tracker.call('reset').catch((e) => log('tracker.reset', e));
    if (id !== flow) return;
    if (await search(id)) await prepare(id);
  }

  /** The user dragged the corners. */
  async function setCorners(c) {
    if (!Array.isArray(c) || c.length !== 4) return;
    manual = true;
    corners = c.map((p) => [p[0], p[1]]);
    if (!camera || !grabber) return;
    if (status === 'running' || status === 'preparing') {
      grabber.setCorners(corners);
      saveCorners(true);
      return;
    }
    const id = ++flow; // stops the automatic search
    await prepare(id);
  }

  function autoCorners() {
    manual = false;
    return recalibrate();
  }

  /** The camera stopped delivering. Phones do that when the page goes to the background. */
  function cameraGone(why) {
    log(`camera: ${why}`);
    if (document.visibilityState !== 'visible') return; // opened again when the page comes back
    restart(why);
  }

  let restarting = false;
  async function restart(why) {
    if (restarting || status === 'off') return;
    restarting = true;
    restarts++;
    log(`camera restart (${why})`);
    try {
      await start();
    } finally { restarting = false; }
  }

  async function onVisible() {
    if (status === 'off' || status === 'starting') return;
    if (status === 'error') return; // the setup screen shows "Try again"
    const dead = !camera || camera.track.readyState === 'ended' || !camera.stream.active;
    if (dead) { restart('the page came back and the camera had stopped'); return; }
    if (ui.video.paused) await ui.video.play().catch(() => {});
    lastFrameAt = performance.now(); // give it a moment before the watchdog judges
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') onVisible(); });

  /** Call about once a second. Opens the camera again when no frame arrived for a while. */
  function watchdog() {
    if (status !== 'running' || document.visibilityState !== 'visible' || restarting) return;
    if (performance.now() - lastFrameAt > 4000) restart('no camera frame for 4 seconds');
  }

  /** For tests and the console. Moves the corners as if the phone had been bumped, without switching to manual. */
  function bump(dx, dy) {
    if (!grabber || !corners) return;
    corners = corners.map((p) => [p[0] + dx, p[1] + dy]);
    grabber.setCorners(corners);
  }

  return {
    start, recalibrate, setCorners, autoCorners, watchdog, bump,
    /** Calls a tracker method wherever the tracker lives. Rejects while no tracker is loaded. */
    tracker: (method, ...args) => (grabber && trackerWhere ? grabber.tracker.call(method, ...args) : Promise.reject(new Error('the tracker is not loaded yet'))),
    get status() { return status; },
    get running() { return status !== 'off' && status !== 'error'; },
    info() {
      return {
        status, manual, lost, frames, restarts, corners, trackerWhere, forceGrab,
        hop: hopStats(),
        camera: camera ? safeCall(() => camera.info()) : null,
        fps: fpsInfo,
        grab: grabber ? safeCall(() => grabber.stats()) : null,
        notes: grabber ? grabber.notes.slice(-6) : [],
        bench: bench ? bench.map((b) => ({ mode: b.mode, aa: b.aa, readback: b.readback, ms: b.msPerFrame, p90: b.p90, chosen: !!b.chosen, rejected: b.rejected, note: b.note })) : null,
        lock: lockInfo ? { applied: lockInfo.applied, notes: lockInfo.notes } : null,
      };
    },
  };
}

function safeCall(fn) { try { return fn(); } catch { return null; } }
