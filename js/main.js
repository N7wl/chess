// Entry of the app. Builds the real parts and hands them to the controller.
//
// Start order, for speed:
//   1. draw the screen at once
//   2. start loading Stockfish and the chosen engine in the background, they stay warm for the whole game.
//      Any other engine is loaded when the user picks it, and the one before it is shut down (docs/ENGINES.md)
//   3. open the camera on the first tap (browsers ask for a tap). When the camera was allowed on an earlier
//      visit it starts by itself
//   4. copy the files for offline use once the engines are up, so nothing downloads twice
// From then on there is one flow with no button: a board in the picture is read, its moves are shown and marked
// on the camera picture, the game is followed, and a board that comes back is read again (controller.js).
// Nothing is loaded in the middle of a game. Every failure becomes a plain message and the app
// keeps working with what is left.
//
// The move tracker runs on the page, not in its worker. One push costs well under a millisecond,
// which is less than posting the 64 KB picture to a worker and waiting for the answer, and the
// controller needs the answer inside the same camera frame.
import { createUI } from './ui/index.js';
import { createStore } from './core/store.js';
import { createTimings } from './core/timings.js';
import { createChangeWatch } from './core/change.js';
import { createFailoverPool, createMiniPool } from './core/mini-pool.js';
import { createController } from './controller.js';
import { createTracker } from './vision/tracker.js';
import { createSecondReader, TRACKER_WITH_SECOND } from './vision/second-reader.js';
import { createLearnedReader } from './vision/reader-ml-client.js';
import * as finder from './vision/finder.js';
import { createBrain, REPLY_NET_MAX } from './engine/brain.js';
import { createRegistry, loadExtra, pickerList, otherEngines, MAX_OTHERS, DEFAULT_ENGINE, EXTRA_PATH } from './engine/registry.js';
import { createEngineLoader } from './engine/loader.js';
import { reasonFor, explainMove, explainCompare } from './explain/index.js';
import { Chess } from './core/chess.js';

const BOARD = 128;
const APP_ROOT = new URL('../', import.meta.url);
const params = new URLSearchParams(location.search);
const debug = params.has('debug');
const now = () => performance.now();
const text = (err) => String(err?.message ?? err);

const root = document.getElementById('app');
const video = document.getElementById('cam');

// ---- 1. the screen, before anything else ----
let ui = createUI(root);
const store = createStore();
const meter = createTimings();
const watch = createChangeWatch({ size: BOARD });

// Notes from the parts outside the game. Shown while no game is followed, a new position clears them.
const notes = { camera: '', engine: 'The chess engine is loading.', net: '', offline: '' };   // shown in this order
let controller = null;
let pwa = null;                    // core/pwa.js once it is loaded: offline copy and wake lock
function note(key, value) {
  notes[key] = value;
  if (controller && controller.state().phase !== 'tracking') controller.say(Object.values(notes).filter(Boolean).join(' '));
}

// ---- debug hook, only with ?debug in the address. The end to end test reads it. ----
// Two readers. The tracker reads the board with its built-in piece looks, the trained reader (reader-ml.js, in a
// worker) reads the same picture, and second-reader.js decides what is believed. With the two together the tracker
// no longer takes a weak reading by itself (twiceRead). ?second=off gives the tracker alone, as it was before.
const twoReaders = params.get('second') !== 'off';
let tracker = createTracker(twoReaders ? { ...TRACKER_WITH_SECOND } : {});
const learned = twoReaders ? createLearnedReader() : null;
let oneLook = null;       // a tracker of its own for one-look reads, so the one that follows the game is never touched
const secondReader = twoReaders ? createSecondReader({
  readB: learned,
  readA: (board) => (oneLook ??= createTracker()).readNow(board),
}) : null;
const hook = debug ? {
  log: [], shown: [], others: [], replies: [], stronger: [], premoves: [], errors: [], boot: { t0: now() }, screen: {}, overlays: [], overlayCalls: 0, states: [], frame: -1, frames: [],
  work: [], cam: { callbacks: 0, first: null, last: null },     // the cost of every frame, and how many pictures the camera handed over
  state: () => ({ ...controller?.state(), tracker: tracker.state(), camera: cameraInfo(), engines: engineInfo(), notes: { ...notes }, second: secondReader ? { ...secondReader.stats(), reader: learned.info() } : null }),
  timings: () => ({ meter: meter.snapshot(), moves: controller?.timings() ?? [] }),
  trace: params.has('trace') ? [] : null,      // what the tracker thought on every frame, for looking into a failed read
  boards: params.get('trace') === 'boards' ? new Map() : null,   // and the board pictures it was given while it could not read
} : null;
if (hook) {
  globalThis.__chessHelper = hook;
  const keep = (list, item) => { list.push(item); if (list.length > 2000) list.shift(); };
  const realTracker = tracker, realUi = ui;
  tracker = {
    ...realTracker,
    // a position or a move that the second reader found
    take(...a) {
      const events = realTracker.take(...a);
      for (const e of events) keep(hook.log, { ...e, by: 'second', tFrame: now(), at: now(), frame: hook.frame });
      return events;
    },
    push(board, t) {
      const events = realTracker.push(board, t);
      if (events.length) for (const e of events) keep(hook.log, { ...e, tFrame: t, at: now(), frame: hook.frame });
      if (hook.trace) {
        const st = realTracker.state(), d = realTracker._debug?.();
        keep(hook.trace, { frame: hook.frame, phase: st.phase, reason: st.reason, stable: d?.stable, conf: st.confidence, corners: controller?.state().corners });
        if (hook.boards && hook.boards.size < 40 && st.phase === 'searching') hook.boards.set(hook.frame, Array.from(board));
      }
      return events;
    },
  };
  // What the marks on the camera picture were drawn from, frame by frame, for the end to end test.
  const noteOverlay = (corners) => {
    hook.overlayCalls++;
    keep(hook.overlays, { at: now(), frame: hook.frame, corners: corners ? corners.map((c) => [c[0], c[1]]) : null, uci: controller?.overlay().uci ?? null, orientation: controller?.state().orientation ?? null });
  };
  ui = {
    ...realUi,
    ...(realUi.setOverlay && { setOverlay(o) { realUi.setOverlay(o); if (o && 'corners' in o) noteOverlay(o.corners); } }),
    set(patch) {
      realUi.set(patch);
      for (const k of ['cameraStatus', 'message', 'phase', 'loading', 'boardFound', 'offlineReady', 'gameOver', 'engines', 'reading', 'readProblem', 'squares', 'turnGuessed', 'theme', 'turn', 'orientation', 'score', 'flash', 'winBar', 'others', 'othersOn', 'othersPick', 'arrows', 'stronger', 'strongerOn', 'replies', 'replyOn', 'oppRating', 'premove', 'premoveOn']) if (k in patch) hook.screen[k] = patch[k];
      if ('corners' in patch && !realUi.setOverlay) noteOverlay(patch.corners);
      if ('preview' in patch) hook.screen.preview = !!patch.preview;
      for (const k of ['phase', 'reading', 'readProblem', 'boardFound', 'turnGuessed']) if (k in patch) { keep(hook.states, { at: now(), frame: hook.frame, [k]: patch[k] }); }
      if (patch.others) keep(hook.others, { at: now(), frame: hook.frame, ids: patch.others.map((o) => o.id), ucis: patch.others.map((o) => o.uci) });
      if (patch.stronger) keep(hook.stronger, { at: now(), frame: hook.frame, fen: controller?.state().fen ?? null, best: controller?.state().suggestion?.moves[0] ?? null, move: patch.stronger });
      if (patch.replies) keep(hook.replies, { at: now(), frame: hook.frame, fen: controller?.state().fen ?? null, list: patch.replies });
      if (patch.premove) keep(hook.premoves, { at: now(), frame: hook.frame, fen: controller?.state().fen ?? null, move: patch.premove });
      if ('fen' in patch || 'suggestion' in patch) {
        const s = patch.suggestion;
        keep(hook.shown, {
          at: now(), fen: patch.fen ?? s?.fen ?? null, hasFen: 'fen' in patch, stage: s?.stage ?? null,
          best: s?.moves?.[0]?.san ?? s?.moves?.[0]?.uci ?? null, n: s?.moves?.length ?? 0,
          engine: s?.engine ?? null, by: s?.moves?.map((m) => m.by ?? null) ?? [], frame: hook.frame,
          ucis: s?.moves?.map((m) => m.uci) ?? [], explain: s?.moves?.map((m) => m.explain ?? null) ?? [],
          turn: patch.turn ?? null, orientation: patch.orientation ?? null,
        });
      }
    },
  };
  addEventListener('error', (e) => keep(hook.errors, text(e.error ?? e.message)));
  addEventListener('unhandledrejection', (e) => keep(hook.errors, text(e.reason)));
}

// ?rec keeps the last 20 seconds of small camera pictures in memory, with a button to save them (vision/recorder.js)
let recorder = null;
if (params.has('rec')) import('./vision/recorder.js').then((m) => {
  recorder = m.createRecorder({ video, state: () => { const s = controller?.state(); return s ? { fen: s.fen, phase: s.phase, inView: s.inView, corners: s.corners, reading: s.reading, problem: s.readProblem, squares: s.squares } : {}; } });
  recorder.button();
  for (const name of ['push', 'take']) { const real = tracker[name]; tracker[name] = (...a) => { const list = real(...a); for (const e of list) recorder.event(e); return list; }; }
}).catch((err) => console.warn('no recorder', err));

// ---- 2. engines ----
// The picker is built from the engine registry: the built-in entries and what app/engines/extra.json adds.
// Stockfish checks and scores every move, so it is always loaded. Besides it only the chosen engine is alive.
const registry = createRegistry();
const netEngines = new Map();      // id -> net engine, the brain reads this live
const proposers = new Map();       // id -> UCI engine, the brain reads this live
const spares = new Map();          // engines that are loaded only for the switch "Other engines"
const engineState = { stockfish: 'loading' };
const engineInfo = () => ({
  ...engineState, nets: { maia: loader.state('maia') }, pool: sfPool.using, stats: sfPool.stats(),
  chosen: loader.chosen, loaded: loader.loaded(), states: loader.states(), list: registry.list().map((e) => e.id),
  level: Object.fromEntries([...proposers].map(([id, e]) => [id, e.level ?? null])),
});

const sfPool = createFailoverPool(
  // ?nosf is for testing the fallback
  params.has('nosf') ? Promise.reject(new Error('Stockfish is switched off')) : import('./engine/sf/pool.js').then((m) => m.createSfPool()),
  () => createMiniPool(),
  (err) => {
    engineState.stockfish = 'failed';
    console.warn('Stockfish failed', err);
    note('engine', 'Stockfish could not start, so a small and weaker engine is used. Reload the page to try again.');
  },
);
ui.set({ loading: { progress: 1, warming: true } });
sfPool.ready.then((which) => {
  if (hook) hook.boot.engineReady = now() - hook.boot.t0;
  if (which === 'primary') { engineState.stockfish = 'ready'; note('engine', ''); }
  ui.set({ loading: null });
  drawPicker();
}, (err) => {
  engineState.stockfish = 'failed';
  ui.set({ loading: { error: true } });
  note('engine', `No chess engine could start (${text(err)}). The board is still followed, but no moves are shown.`);
});

const brain = createBrain({ sfPool, netEngines, proposers, spares });

// The engine modules are fetched in the background. An engine object is handed out at once and gets
// its real part when the module is there, so a broken module only fails that one engine.
const humanModule = import('./engine/human/index.js');
const uciModule = import('./engine/uci/engine.js');
for (const m of [humanModule, uciModule]) m.catch(() => {});
// The human net plays more like a person when it knows how the game went. The controller keeps the moves of a
// game that is followed from its start.
let priorFor = () => null;
function withHistory(fens, o) {
  let any = false;
  const priorMoves = fens.map((f) => { const p = priorFor(f); if (p?.length) any = true; return p ?? []; });
  return any ? { ...o, priorMoves } : o;
}
function lazyEngine(id, module, make, history = false) {
  let real = null, dead = false;
  const ready = module.then(async (m) => {
    if (dead) throw new Error('stopped');
    real = make(m);
    await real.ready;
    if (dead) throw new Error('stopped');
  });
  ready.catch(() => {});
  return {
    id, ready,
    get backend() { return real?.backend ?? null; },
    get deep() { return !!real?.deep; },
    get stops() { return !!real?.stops; },
    get level() { return real?.level ?? null; },
    policy: (fens, o) => (real ? real.policy(fens, history ? withHistory(fens, o) : o) : Promise.reject(new Error('the engine is not loaded'))),
    preload: (level) => real?.preload?.(level),
    drop: (keep) => real?.drop?.(keep),
    stats: () => real?.stats?.() ?? null,
    get limits() { return real?.limits; },
    dispose() { dead = true; return real?.dispose?.(); },
  };
}

const mbText = (n) => (n >= 10485760 ? (n / 1048576).toFixed(0) : (n / 1048576).toFixed(1));
const loader = createEngineLoader({
  registry, nets: netEngines, proposers, spares,
  createNet: (id) => lazyEngine(id, humanModule, (m) => m.createNetEngine(id), true),
  createUci: (entry) => lazyEngine(entry.id, uciModule, (m) => m.createUciEngine(entry, { baseUrl: APP_ROOT })),
  // An extra engine is saved for use without internet the first time it is picked. Stockfish and the
  // human net are part of the offline copy already.
  async fetchFiles(entry, say) {
    if (!entry.extra || !pwa) return;
    say('getting it');
    const result = await pwa.saveFiles([{ path: entry.worker }, ...entry.files], ({ bytesDone, bytesTotal, done, total }) => {
      if (hook) hook.engineProgress = (hook.engineProgress ?? 0) + 1;
      say(bytesTotal ? `${mbText(bytesDone)} of ${mbText(bytesTotal)} MB` : `file ${done} of ${total}`);
    });
    if (hook) (hook.saved ??= {})[entry.id] = result;
  },
  onChange: () => drawPicker(),
  onLoaded(id, engine) {
    if (hook) (hook.boot.loaded ??= {})[id] = now() - hook.boot.t0;
    note('net', '');
    // Load the model of the chosen level now, so the first move of the game does not wait for it.
    engine.preload?.(store.get('level'))?.catch?.(() => {});
    brain.refresh();
  },
  onFailed(entry, err) {
    console.warn(`${entry.name} failed`, err);
    note('net', `${entry.needs === 'net' ? 'The human-style engine' : entry.name} could not load, so Stockfish picks the moves. Tap it again to retry.`);
    brain.refresh();
  },
  onOther(id, engine, err) {
    if (err) { console.warn(`${id} failed`, err); return; }       // its tag stays away, nothing else changes
    if (hook) (hook.boot.loaded ??= {})[id] = now() - hook.boot.t0;
    engine.preload?.(store.get('level'))?.catch?.(() => {});
    brain.refreshOthers();
  },
  onMoved: () => brain.refresh(),
});

// "Other engines": which ones are asked besides the picked one. Nothing at all while the switch is off.
// ?others=1 switches it on for one visit, ?others=maia,lc0 also says which ones, for tests.
const othersAsked = params.get('others');
let othersOn = othersAsked != null ? othersAsked !== '0' : store.get('others');
let othersTicked = othersAsked && !/^[01]$/.test(othersAsked) ? othersAsked.split(',') : store.get('otherEngines');
const othersFor = (picked) => otherEngines(registry, picked, othersTicked);
let othersReady = false;           // nothing is loaded for it before the picked engine and Stockfish are up
function setOthers(picked = loader.chosen ?? savedEngine ?? DEFAULT_ENGINE) {
  const ids = othersFor(picked);
  ui.set({ othersOn, othersPick: ids });
  const use = othersOn && othersReady ? ids : [];
  brain.setOthers(use);
  return withNet(use);
}

// "Likely reply": what the other side will most likely play. The human net guesses it at the rating that was set. With
// another engine picked the net is loaded for it the way one of the other engines is. Above REPLY_NET_MAX Stockfish's
// best reply is used and no net is loaded. Nothing at all while the switch is off.
// ?reply=1 switches it on for one visit, ?reply=1600 also sets the rating, for tests.
const replyAsked = params.get('reply');
let replyOn = replyAsked != null ? replyAsked !== '0' : store.get('reply');
let oppRating = +replyAsked >= 400 ? +replyAsked : store.get('oppRating');
const withNet = (ids) => (replyOn && othersReady && oppRating <= REPLY_NET_MAX && !ids.includes('maia') ? ['maia', ...ids] : ids);
function setReply() {
  ui.set({ replyOn, oppRating });
  brain.setReply(replyOn ? oppRating : null);
  loader.setOthers(setOthers());
}

// "Stronger move": Stockfish's best move when it is clearly better than the marked one. It is read from the check that runs
// anyway, so it loads nothing and searches nothing. ?stronger=0 or ?stronger=1 sets it for one visit, for tests.
const strongerAsked = params.get('stronger');
const strongerOn = strongerAsked != null ? strongerAsked !== '0' : store.get('stronger');

// "Premove": a move he can enter while the other side still thinks, only when it is safe (core/premove.js). Nothing is
// loaded for it and nothing is searched while the switch is off. ?premove=1 or ?premove=0 sets it for one visit, for tests.
const premoveAsked = params.get('premove');
const premoveOn = premoveAsked != null ? premoveAsked !== '0' : store.get('premove');

function drawPicker() {
  const states = loader.states();
  if (engineState.stockfish !== 'ready') states.stockfish = engineState.stockfish;
  ui.set({ engines: pickerList(registry, states, loader.texts()) });
}

// Picking an engine: remember it, load what it needs and shut the one before it down.
let userPicked = false;
function pickEngine(id) {
  userPicked = true;
  store.set('engine', id);
  note('net', '');
  return loader.select(id, setOthers(id));
}

// The saved choice is loaded from the first moment. A saved extra engine has to wait for extra.json.
const extraDone = loadExtra(registry, { url: new URL(EXTRA_PATH, APP_ROOT).href }).then((problems) => {
  for (const p of problems) console.warn('extra engine skipped:', p);
  drawPicker();
});
const savedEngine = store.get('engine');
const firstLoad = (async () => {
  if (savedEngine && !registry.has(savedEngine)) await extraDone;
  if (userPicked) return;
  const id = registry.has(savedEngine) ? savedEngine : DEFAULT_ENGINE;
  if (controller && controller.state().settings.engineId !== id) controller.setSettings({ engineId: id });
  await loader.select(id);
})();
firstLoad.then(() => { if (hook) hook.boot.netsReady = now() - hook.boot.t0; });
Promise.allSettled([firstLoad, sfPool.ready, extraDone]).then(() => { othersReady = true; loader.setOthers(setOthers()); });

// ---- camera and grabber ----
let camera = null, grabber = null, starting = false, grabberKey = '', wanted = false;
let createGrabber = null, openCamera = null, pick = null;
const visionModules = Promise.all([import('./vision/camera.js'), import('./vision/grabber.js'), import('./vision/camera-pick.js')])
  .then(([c, g, p]) => { openCamera = c.openCamera; createGrabber = g.createGrabber; pick = p; });
visionModules.catch(() => {});

const hasRvfc = typeof video.requestVideoFrameCallback === 'function';
const cameraInfo = () => (camera ? {
  width: video.videoWidth, height: video.videoHeight, fps: camera.fps, mode: grabber?.mode ?? null, cameras: camera.cameras?.length ?? 0, picked: !!camera.picked,
  rvfc: hasRvfc, constraints: camera.constraints ?? null, proof: grabber?.proof ?? null, label: camera.track.label,
} : null);

// The controller is built before the camera exists, so it talks to this stand-in.
const lazyGrabber = {
  // one camera picture for all the work of a frame. In a test the number of that very picture is read here.
  hold: () => { const ok = grabber ? grabber.hold() : false; if (ok && hook?.readCode && !hook.codeSoon) hook.readCode(grabber.picture); return ok; },
  release: () => grabber?.release(),
  grab: () => (grabber ? grabber.grab() : null),
  grabFull: (side) => (grabber ? grabber.grabFull(side) : null),
  setCorners: (c) => grabber?.setCorners(c),
  // one read of the board region per frame: the corners are followed in it and the board is cut out of it.
  // ?follow=0 switches the cheap corner follower off, for comparing in tests
  ...(params.get('follow') !== '0' && {
    band: (c) => (grabber ? grabber.band(c) : null), warp: (c) => (grabber ? grabber.warp(c) : null),
    // Called before the work of a frame, with the place the board should be at (or null). The grabber may answer
    // with a promise of the board region read from the camera's own planes. In a test the number of the camera
    // picture is read first, the same way.
    prepare(c) {
      const band = c && grabber ? grabber.bandSoon(c) : null;
      const code = hook?.codeSoon ? hook.codeSoon(grabber?.picture) : null;
      return code ? code.then(() => band) : band;
    },
  }),
};

// The camera picture is the main screen, the screen module puts the video where it wants it. A screen that does not
// show it leaves it on the page as a tiny dot, because a video that is not shown at all can stop giving frames on
// some phones.
const videoHome = video.parentNode;
let parked = false;
function tendVideo() {
  if (!camera) return;
  if (parked) { ui.set({ preview: null }); ui.set({ preview: video }); }
  const shown = video.parentNode !== videoHome && video.getClientRects().length > 0;
  parked = !shown;
  if (parked && video.parentNode !== videoHome) videoHome.append(video);
  video.classList.toggle('adopted', shown);
  video.classList.toggle('small', parked);
  if (video.paused) video.play().catch(() => {});
}
function showPreview(on) {
  if (on) { parked = false; ui.set({ preview: video }); tendVideo(); return; }
  ui.set({ preview: null });
  if (video.parentNode !== videoHome) videoHome.append(video);
  video.classList.remove('adopted', 'small');
  parked = false;
}

function rememberGrabberMode() {
  if (grabber?.mode && grabberKey) store.setFor('grabberModes', grabberKey, grabber.mode);
}

// The next camera picture. requestVideoFrameCallback gives each picture once. Without it (older Safari and
// Firefox) the screen refresh is used and a picture that was already handled is skipped.
let lastPicture = -1, sameCount = 0, framesSeen = 0;
const nextFrame = hasRvfc
  ? (cb) => video.requestVideoFrameCallback((ts, meta) => {
    framesSeen++;
    if (recorder) setTimeout(() => recorder.frame(ts), 0);
    if (hook) { hook.cam.callbacks++; hook.cam.first ??= meta.presentedFrames; hook.cam.last = meta.presentedFrames; }
    cb(ts, meta);
  })
  : (cb) => requestAnimationFrame(function tick(ts) {
    const at = video.currentTime;
    if (at === lastPicture && ++sameCount < 4) { requestAnimationFrame(tick); return; }
    lastPicture = at; sameCount = 0; framesSeen++;
    if (recorder) setTimeout(() => recorder.frame(ts), 0);
    cb(ts);
  });

async function startCamera() {
  wanted = true;
  if (starting || camera) return;
  starting = true;
  ui.set({ cameraStatus: 'starting', message: '' });
  notes.camera = '';
  pwa?.keepAwake().catch(() => {});      // inside the tap when there was one
  try {
    await visionModules;
    // The size of the camera picture. Small is enough for the read and costs the least. The bigger picture looks
    // sharper, it is asked for once this phone was measured to read it just as fast (judgeSize below).
    // ?cam=1280x720 asks for one size, for tests.
    const asked = /^(\d+)x(\d+)$/.exec(params.get('cam') ?? '');
    const size = asked ? { width: +asked[1], height: +asked[2] } : store.getFor('cameraSizes', store.get('camera') ?? 'main') === 'big' ? pick.BIG_SIZE : pick.SMALL_SIZE;
    // A phone in the hand needs focus and exposure that keep adjusting, so nothing is locked.
    // The main back camera is opened, or the one the user switched to on an earlier visit.
    camera = await openCamera({ video, lock: false, ...size, deviceId: store.get('camera') ?? undefined });
  } catch (err) {
    starting = false;
    const blocked = err?.code === 'denied';
    if (blocked) wanted = false;
    ui.set({ cameraStatus: blocked ? 'denied' : 'error' });
    note('camera', err?.name === 'CameraError' ? err.message : `The camera could not start (${text(err)}).`);
    return;
  }
  starting = false;
  if (!wanted || document.visibilityState === 'hidden') { camera.stop(); camera = null; ui.set({ cameraStatus: 'off' }); return; }
  video.classList.add('live');
  store.set('cameraUsed', true);
  grabberKey = `${video.videoWidth}x${video.videoHeight}|${camera.track.label}`.slice(0, 80);
  try {
    // ?grabber=webgl (or 2d, webcodecs) forces one way of reading the picture, for tests
    // ?planes=0 keeps to the canvas way of reading the picture
    grabber = createGrabber({ source: video, size: BOARD, mode: params.get('grabber') ?? store.getFor('grabberModes', grabberKey) ?? 'auto', planes: params.get('planes') !== '0' });
  } catch (err) {
    stopCamera('error', `The camera picture cannot be read on this phone (${text(err)}).`);
    return;
  }
  // Pick the fastest way to read the picture on this phone now (remembered for the next visit), not in the frame
  // in which the board is first seen.
  try {
    const w = video.videoWidth, h = video.videoHeight;
    if (w) { grabber.setCorners([[0, 0], [w, 0], [w, h], [0, h]]); rememberGrabberMode(); grabber.setCorners(null); }
  } catch { /* the grabber falls back by itself on the first real grab */ }
  const mine = camera;
  camera.track.addEventListener('ended', () => { if (camera === mine) cameraLost(); });
  // more than one back camera: settings gets its "Switch camera" entry
  const cams = camera.cameras ?? [], at = Math.max(0, cams.findIndex((c) => c.deviceId === camera.deviceId));
  ui.set({ cameraChoice: cams.length > 1 ? { name: pick.cameraName(at, cams.length) } : null });
  judged = { at: now(), frames: 0, drops: 0 };
  ui.set({ cameraStatus: 'on' });    // the screen knows exactly: off, starting, on, denied, error, stopped
  showPreview(true);
  note('camera', '');
  if (hook) hook.boot.cameraOn = now() - hook.boot.t0;
  controller.start(nextFrame);
}

// The next back camera, in turn. The choice is remembered. The main camera is the default, so it is not stored.
async function switchCamera() {
  const cams = camera?.cameras ?? [];
  if (cams.length < 2 || starting) return;
  const at = Math.max(0, cams.findIndex((c) => c.deviceId === camera.deviceId)), next = cams[(at + 1) % cams.length];
  store.set('camera', next.deviceId === cams[0].deviceId ? null : next.deviceId);
  if (hook) hook.boot.switched = (hook.boot.switched ?? 0) + 1;
  stopCamera('starting', '');
  await startCamera();
}

// Is the bigger camera picture free on this phone? Judged from the work of the frames while a board is followed,
// and used at the next camera start, so the picture never changes size in the middle of a look.
let judged = { at: 0, frames: 0, drops: 0 };
function judgeSize() {
  if (!camera || !grabber || params.get('cam') || !controller.state().inView) return;
  const l = controller.load(), frames = (l.checks ?? 0) + (l.skips ?? 0);
  if (!judged.frames) { judged = { at: now(), frames, drops: l.drops }; return; }
  const n = frames - judged.frames, let_go = l.drops - judged.drops;
  if (n < 150) return;
  const key = store.get('camera') ?? 'main', big = Math.max(video.videoWidth, video.videoHeight) > 800;
  if (!big && grabber.mode === 'planes' && l.work < 5 && let_go < 0.05 * n) store.setFor('cameraSizes', key, 'big');
  else if (big && (l.work > 12 || let_go > 0.2 * n)) store.setFor('cameraSizes', key, 'small');
  judged = { at: now(), frames, drops: l.drops };
}

function stopCamera(status, message) {
  controller.stop();
  grabber?.dispose();
  grabber = null;
  camera?.stop();
  camera = null;
  showPreview(false);
  video.classList.remove('live');
  pwa?.allowSleep().catch(() => {});
  ui.set({ cameraStatus: status });
  note('camera', message);
}

// The camera went away without being asked (another app took it, the phone slept). Start it again when the page
// is in front, otherwise wait until it is.
function cameraLost() {
  stopCamera('starting', '');
  if (document.visibilityState === 'visible') restartSoon();
}
let restartTimer = 0, restarts = 0;
function restartSoon() {
  clearTimeout(restartTimer);
  restartTimer = setTimeout(async () => {
    if (!wanted || camera || starting || document.visibilityState !== 'visible') return;
    await startCamera();
    if (camera) { restarts = 0; return; }
    if (wanted && ++restarts < 3) restartSoon();
    else if (wanted) { wanted = false; restarts = 0; ui.set({ cameraStatus: 'stopped' }); note('camera', 'The camera stopped. Tap Start camera.'); }
  }, 300);
}

// A page in the background gets no camera pictures, and phones take the camera away from it. So the camera is
// closed when the page is hidden and opened again when it is back. The game on the screen stays, the board is
// read again from the first picture.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    clearTimeout(restartTimer);
    if (camera) stopCamera('starting', '');
    if (hook) hook.boot.hidden = (hook.boot.hidden ?? 0) + 1;
  } else if (wanted) { restarts = 0; restartSoon(); }
});
addEventListener('pageshow', (e) => { if (e.persisted && wanted && !camera) restartSoon(); });
// A picture that stands still (no new frame for a while, seen on phones after a call or a screen lock): the video is
// told to play again, and when that does not help the camera is opened again.
let framesAtCheck = -1, stalls = 0;
setInterval(() => {
  judgeSize();
  if (!camera || document.visibilityState !== 'visible') { framesAtCheck = -1; stalls = 0; return; }
  if (framesAtCheck !== framesSeen) stalls = 0;
  else if (++stalls > 1 || camera.track.readyState !== 'live') { stalls = 0; cameraLost(); }
  else video.play().catch(() => {});
  framesAtCheck = framesSeen;
}, 4000);

function speedTest() {
  if (!grabber) { controller.say('Start the camera first, then run the speed test.'); return; }
  const modes = grabber.benchmark().map((m) => `${m.mode} ${m.msPerFrame.toFixed(2)} ms`).join(', ');
  const snap = meter.snapshot();
  const step = (k) => (snap.steps[k].median == null ? '' : `${k} ${snap.steps[k].median.toFixed(2)} ms`);
  controller.say(`Speed test. Reading the picture: ${modes || 'no result'}. This game: ${['find', 'grab', 'diff', 'lookup', 'draw', 'overlay'].map(step).filter(Boolean).join(', ') || 'no frames yet'}. ${snap.summary}.`);
}

// ---- 3. the controller ----
let gameOver = null;
controller = createController({
  grabber: lazyGrabber, finder, tracker, brain, ui, explain: { reasonFor, explainMove, explainCompare },
  store, meter, watch, secondReader,
  probe: hook ? (row) => { row.frame = hook.frame; hook.work.push(row); if (hook.work.length > 8000) hook.work.shift(); } : null,
  sourceSize: () => [video.videoWidth, video.videoHeight],
  settings: { engineId: savedEngine ?? DEFAULT_ENGINE, level: store.get('level') },
  onStartCamera: startCamera,
  onSpeedTest: speedTest,
  onFound() {
    rememberGrabberMode();
    tendVideo();
    if (hook && hook.boot.found == null) hook.boot.found = now() - hook.boot.t0;
  },
  onGone: tendVideo,
  // Runs after the position was drawn, never inside the camera frame.
  onPosition(fen, orientation) {
    tendVideo();
    let over = null;
    try {
      const c = new Chess(fen);
      if (c.isCheckmate()) over = { result: (c.turn() === 'b') === (orientation === 'black') ? 'loss' : 'win' };
      else if (c.isGameOver()) over = { result: 'draw' };
    } catch { /* a position the rules do not accept, the tracker repairs it */ }
    if (over || gameOver) ui.set({ gameOver: (gameOver = over) });
  },
});
priorFor = (fen) => controller.priorMoves(fen);
const fresh = () => { if (gameOver) ui.set({ gameOver: (gameOver = null) }); setTimeout(tendVideo, 0); };
ui.on('reset', fresh);
ui.on('findBoard', fresh);
ui.on('readNow', fresh);
ui.on('retryLoad', () => location.reload());
ui.on('toggleSpeak', (on) => store.set('speak', !!on));
ui.on('toggleWinBar', (on) => store.set('winBar', !!on));
ui.on('toggleOthers', (on) => { othersOn = !!on; store.set('others', othersOn); loader.setOthers(setOthers()); });
ui.on('setOthers', (ids) => {
  othersTicked = ids.filter((id) => registry.has(id)).slice(0, MAX_OTHERS);
  store.set('otherEngines', othersTicked);
  loader.setOthers(setOthers());
});
ui.on('setArrows', (look) => store.set('arrows', look === 'plain' ? 'plain' : 'coloured'));
ui.on('toggleStronger', (on) => { store.set('stronger', !!on); brain.setStronger(!!on); });
ui.on('toggleReply', (on) => { replyOn = !!on; store.set('reply', replyOn); setReply(); });
ui.on('togglePremove', (on) => { store.set('premove', !!on); brain.setPremove(!!on); });
ui.on('setOppRating', (n) => { if (store.set('oppRating', n)) { oppRating = n; setReply(); } });
ui.on('setTheme', (theme) => store.set('theme', theme === 'light' ? 'light' : 'dark'));
ui.on('pickEngine', pickEngine);
ui.on('setLevel', (level) => {
  store.set('level', level);
  for (const e of [...netEngines.values(), ...spares.values()]) e.preload?.(level)?.catch?.(() => {});
});
ui.on('recalibrate', fresh);
ui.on('switchCamera', switchCamera);
ui.set({ cameraStatus: 'off', speak: store.get('speak'), winBar: store.get('winBar'), theme: store.get('theme'), arrows: store.get('arrows'), strongerOn, premoveOn });
setOthers();
brain.setStronger(strongerOn);
brain.setPremove(premoveOn);
if (replyOn) setReply(); else ui.set({ oppRating });
drawPicker();
if (hook) {
  hook.controller = controller;
  hook.boot.screen = now() - hook.boot.t0;
  // The same as a tap on the picker. Resolves when the engine is ready (true) or failed (false).
  hook.pick = (id) => { controller.setSettings({ engineId: id }); return pickEngine(id); };
  hook.brain = brain;
  hook.loader = loader;
  hook.camera = { start: startCamera, stop: stopCamera, lost: cameraLost };
  hook.parts = { grabber: lazyGrabber, finder, video };
  // Think-ahead numbers of the last positions where the bot was to move, by position.
  hook.cover = new Map();
  brain.on('stats', (st) => {
    const key = st.fen.split(' ').slice(0, 4).join(' ');
    hook.cover.delete(key);
    hook.cover.set(key, { covered: st.covered, total: st.total, good: st.good, byEngine: st.human, engine: st.engine, coveredMs: st.coveredMs, thinkMs: st.thinkMs });
    if (hook.cover.size > 200) hook.cover.delete(hook.cover.keys().next().value);
  });
  // The test clip carries the number of each picture as a row of light and dark cells in its bottom left corner
  // (rig/e2e/clip.mjs). Reading it tells the test which picture of the clip the page worked on, and when.
  if (params.has('framecode')) {
    const cv = document.createElement('canvas');
    cv.width = 16; cv.height = 1;
    const cx = cv.getContext('2d', { willReadFrequently: true });
    const take = (bit) => {
      let n = 0, sum = 0, check = 0;
      for (let i = 0; i < 12; i++) if (bit(i)) n |= 1 << i;
      for (let i = 0; i < 4; i++) if (bit(12 + i)) check |= 1 << i;
      for (let v = n; v; v >>= 4) sum += v & 15;
      if ((sum + 5) % 16 !== check || n === hook.frame) return;
      hook.frame = n;
      hook.frames.push({ at: now(), frame: n });
      if (hook.frames.length > 6000) hook.frames.shift();
    };
    hook.readCode = (picture) => {
      const h = video.videoHeight;
      if (!h) return;
      cx.drawImage(picture, 0, h - 8, 128, 8, 0, 0, 16, 1);
      const d = cx.getImageData(0, 0, 16, 1).data;
      take((i) => d[i * 4 + 1] > 60);
    };
    // The same from the camera's own brightness plane, which costs next to nothing: drawing the picture on a canvas
    // just to read the number would cost as much as all the real work of a frame. Used when the picture can be read
    // that way (?code=canvas keeps the old way).
    const strip = new Uint8Array(4096);
    if (typeof VideoFrame !== 'undefined' && params.get('code') !== 'canvas') {
      hook.codeSoon = (picture) => {
        const h = video.videoHeight;
        if (!(picture instanceof VideoFrame) || !h || picture.format == null || !/^(I420|NV12)/.test(picture.format)) { if (picture && h) hook.readCode(picture); return null; }
        return picture.copyTo(strip, { rect: { x: 0, y: h - 8, width: 128, height: 8 } }).then((layout) => {
          const o = layout[0].offset + 4 * layout[0].stride + 4;
          take((i) => strip[o + i * 8] > 75);
        }, () => { hook.readCode(picture); });
      };
    }
  }
}
// ---- warm the picture code ----
// The first look at a board should not be the first time this code runs, a browser runs fresh code slowly.
// So the board search, the corner fix and the one-look read are run a few times on a made-up picture while the
// app starts, in small pieces so that nothing else has to wait. The answers are thrown away.
function warmVision() {
  const W = 320, H = 240, q = 22, x0 = 72, y0 = 32, pic = new Uint8ClampedArray(W * H * 4), small = new Uint8ClampedArray(BOARD * BOARD * 4);
  const shade = (sx, sy) => ((sx + sy) & 1 ? [115, 149, 82] : [235, 236, 208]);
  for (let y = 0, p = 0; y < H; y++) for (let x = 0; x < W; x++, p += 4) {
    const sx = Math.floor((x - x0) / q), sy = Math.floor((y - y0) / q), c = sx >= 0 && sx < 8 && sy >= 0 && sy < 8 ? shade(sx, sy) : [48, 46, 43];
    pic[p] = c[0]; pic[p + 1] = c[1]; pic[p + 2] = c[2]; pic[p + 3] = 255;
  }
  for (let y = 0, p = 0; y < BOARD; y++) for (let x = 0; x < BOARD; x++, p += 4) {
    const c = shade(x >> 4, y >> 4), dx = (x & 15) - 8, dy = (y & 15) - 8, piece = (y < 32 || y >= 96) && dx * dx + dy * dy < 30;
    const v = piece ? (y < 32 ? 60 : 245) : -1;
    small[p] = v < 0 ? c[0] : v; small[p + 1] = v < 0 ? c[1] : v; small[p + 2] = v < 0 ? c[2] : v; small[p + 3] = 255;
  }
  let hit = null, n = 0;
  const t0 = now();
  const jobs = [
    () => { hit = finder.findBoard(pic, W, H); },
    () => { for (let i = 0; i < 4 && hit; i++) hit = finder.findBoard(pic, W, H, { corners: hit.corners, quick: true }) ?? hit; },
    () => { tracker.readNow(small); },
  ];
  const step = () => {
    if (camera && controller.state().inView) return;      // a real board is in the picture, it does the warming now
    try { jobs[n % jobs.length](); } catch { /* only a warm-up */ }
    if (++n < 12) setTimeout(step, 0);
    else if (hook) hook.boot.warm = { ms: now() - t0, found: !!hit };
  };
  setTimeout(step, 30);
}
if (!params.has('cold')) warmVision();

// The camera starts by itself when it was allowed before. A browser that cannot tell (or says "ask") waits for the tap.
(async () => {
  if (params.has('nostart')) return;
  try {
    const p = await navigator.permissions?.query({ name: 'camera' });
    if (hook) hook.boot.permission = p?.state ?? null;
    if (p?.state === 'granted' && store.get('cameraUsed') && document.visibilityState === 'visible') {
      if (hook) hook.boot.autoStart = true;
      startCamera();
    }
  } catch { /* this browser does not answer the question, the tap starts the camera */ }
})();

// ---- 4. offline copy and wake lock ----
import('./core/pwa.js').then(async (m) => {
  pwa = m;
  // Wait for the engines first. Their files are then already in the browser cache and are not fetched twice.
  await Promise.race([Promise.allSettled([sfPool.ready, firstLoad]), new Promise((r) => setTimeout(r, 20000))]);
  const mb = (n) => (n / 1048576).toFixed(0);
  const result = await m.initOffline({
    webgpu: [...netEngines.values()].some((e) => e.backend === 'webgpu'),
    local: params.has('sw'),            // on localhost the offline copy is only made when asked for
    onProgress({ bytesDone, bytesTotal, done, total }) {
      if (hook) hook.progress = (hook.progress ?? 0) + 1;
      note('offline', bytesTotal ? `Saving the app for use without internet, ${mb(bytesDone)} of ${mb(bytesTotal)} MB.` : `Saving the app for use without internet, file ${done} of ${total}.`);
    },
  });
  if (hook) hook.boot.offline = { ...result, at: now() - hook.boot.t0 };
  // An extra engine that was loaded before the offline copy existed is saved now.
  for (const id of loader.loaded()) {
    const e = registry.get(id);
    if (e?.extra && result.reason !== 'unsupported') m.saveFiles([{ path: e.worker }, ...e.files]).catch(() => {});
  }
  if (result.cached) {
    ui.set({ offlineReady: true });
    note('offline', 'Saved. The app now also works without internet.');
    setTimeout(() => note('offline', ''), 6000);
  }
  else if (result.reason === 'unsupported') note('offline', '');
  else note('offline', 'The app could not be saved for use without internet. It works while you are online.');
}).catch((err) => console.warn('offline support failed', err));
