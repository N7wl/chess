// The controller. Wires the camera side, the tracker, the engines and the screen into the app. See docs/app.md.
//
// Order at start: read what is stored, draw the screen, start Stockfish and the brain so they are warm, load
// the human engine in the background. The camera starts on the user's one tap (phones want a tap for that).
// From then on nothing needs a touch.
import { createUI } from './ui/ui.js';
import { installPwa } from './ui/pwa.js';
import { createSfPool } from './engine/sf/pool.js';
import { createBrain } from './engine/brain.js';
import { createStore, KEYS } from './app/store.js';
import { createTimings } from './app/timings.js';
import { createEngines, STOCKFISH } from './app/engines.js';
import { createGame, START_FEN } from './app/game.js';
import { createVision } from './app/vision.js';
import { createDebug, debugText } from './app/debug.js';
import { createGate } from './app/gate.js';

const DEFAULT_LEVEL = 0.6; // a bit above a normal club player

// ---- small log, kept in memory for the debug panel and the tests
const logLines = [];
function log(msg, err) {
  const line = `${(performance.now() / 1000).toFixed(1)}s ${msg}${err ? `: ${err.message || err}` : ''}`;
  logLines.push(line);
  if (logLines.length > 80) logLines.shift();
  if (err) console.warn('[chess helper]', msg, err); else console.info('[chess helper]', msg);
}
window.addEventListener('error', (e) => log('error', e.error || e.message));
window.addEventListener('unhandledrejection', (e) => log('unhandled', e.reason));

/** Runs fn once the frame that is being built now is on the screen. Falls back to a timer on a hidden page. */
function afterPaint(fn) {
  let done = false;
  const run = () => { if (!done) { done = true; fn(); } };
  requestAnimationFrame(() => setTimeout(run, 0));
  setTimeout(run, 80);
}

// ---- 1. stored settings and the screen
const store = createStore();
const saved = store.get(KEYS.settings, {}) || {};
const settings = {
  engineId: typeof saved.engineId === 'string' ? saved.engineId : null,
  level: typeof saved.level === 'number' && saved.level >= 0 && saved.level <= 1 ? saved.level : DEFAULT_LEVEL,
  picked: !!saved.picked, // the user chose the engine by hand, so the default must not replace it
};
const saveSettings = () => store.set(KEYS.settings, settings);

const ui = createUI(document.getElementById('app'));
let engineNow = STOCKFISH.id; // what the brain is set to
ui.set({ phase: 'searching', cameraStatus: 'off', engines: [STOCKFISH], settings: { engineId: engineNow, level: settings.level } });

/** One message strip, three voices. The camera side speaks first, then the game, then a standing engine problem. */
const notes = { vision: '', game: '', engine: '' };
function say(who, text) {
  if (notes[who] === text) return;
  notes[who] = text;
  ui.set({ message: notes.vision || notes.game || notes.engine });
}

// ---- 2. engines, warm before the first move
const gate = createGate(); // worker starts go one after another
let pool;
try {
  pool = createSfPool();
} catch (e) {
  log('Stockfish pool', e);
  pool = { ready: Promise.reject(e), size: 0, newGame() {}, cancelAll() {}, stats: () => ({}), dispose() {} };
}
Promise.resolve(pool.ready).then(() => {
  log(`Stockfish ready, ${pool.size} worker${pool.size === 1 ? '' : 's'}`);
  // The start position is the one position we know will come. Have its answer ready.
  if (!game.state.fen) brain.setPosition(START_FEN, { myColor: 'w' });
}, (e) => {
  log('Stockfish did not start', e);
  say('engine', 'The chess engine did not start. The board is still followed, but no moves can be shown. Close the app and open it again.');
});
gate(() => Promise.resolve(pool.allReady || pool.ready).catch(() => {})); // the pool starts its own workers in a row
const brain = createBrain({ sfPool: pool });
brain.setSettings({ engineId: engineNow, level: settings.level });

const engines = createEngines({
  brain,
  // Another build step puts the human engine there. Without it the app runs on Stockfish alone.
  load: () => import('./engine/human/index.js'),
  onChange: showEngines,
  log, gate,
});
function showEngines() {
  const want = settings.picked && settings.engineId && engines.has(settings.engineId) ? settings.engineId : engines.defaultId();
  if (want !== engineNow) {
    engineNow = want;
    brain.setSettings({ engineId: want });
  }
  ui.set({ engines: engines.list(), settings: { engineId: engineNow, level: settings.level } });
}

// ---- 3. game and camera
const timings = createTimings();
const history = []; // position events as the app saw them, for the tests and the debug panel
const alarms = [];  // the tracker's unsure, lost and occluded events
let summarySavedAt = 0;

const game = createGame({
  ui, brain, pool, timings, afterPaint, log,
  say: (text) => say('game', text),
  tracker: (...a) => vision.tracker(...a),
  onStart(e) {
    if (e.joined) return;
    // The tracker has just learned how this screen's squares and pieces look. Keep that for the next visit.
    vision.tracker('exportCalibration').then((c) => { if (c) store.set(KEYS.calibration, c); }, (err) => log('exportCalibration', err));
  },
  onTiming() {
    const t = performance.now();
    if (t - summarySavedAt < 10000) return;
    summarySavedAt = t;
    setTimeout(() => store.set(KEYS.timings, { at: Date.now(), ...timings.summary() }), 300);
  },
});

const POSITIONAL = { move: 1, start: 1, correction: 1, takeback: 1 };
const query = new URLSearchParams(location.search);
const forced = query.get('grab'); // ?grab=webgl, 2d or webcodecs skips the benchmark, to compare the ways on a phone
const vision = createVision({
  ui, store, log, gate,
  forceGrab: ['webgl', '2d', 'webcodecs'].includes(forced) ? forced : null,
  say: (text) => say('vision', text),
  onEvents(events, info) {
    game.onEvents(events, info); // the fast path first
    for (const e of events) {
      if (!POSITIONAL[e.type]) {
        alarms.push({ type: e.type, squares: e.squares || null, t: e.t });
        if (alarms.length > 200) alarms.shift();
        continue;
      }
      history.push({ type: e.type, uci: e.uci || null, fen: e.fen, t: e.t, joined: !!e.joined, early: !!e.early });
      if (history.length > 600) history.shift();
    }
  },
  onLeaveGame: () => game.leaveGame(),
  position: () => ({ fen: game.state.fen, orientation: game.state.orientation, inGame: game.state.inGame }),
});

// ---- 4. what the user can do
ui.on('startCamera', () => { vision.start().catch((e) => log('camera start', e)); });
ui.on('recalibrate', () => { vision.recalibrate().catch((e) => log('recalibrate', e)); });
ui.on('setCorners', (c) => { vision.setCorners(c).catch((e) => log('setCorners', e)); });
ui.on('autoCorners', () => { vision.autoCorners().catch((e) => log('autoCorners', e)); });
ui.on('pickEngine', (id) => {
  settings.engineId = id; settings.picked = true;
  engineNow = id;
  brain.setSettings({ engineId: id });
  saveSettings();
  ui.set({ settings: { engineId: id, level: settings.level } });
});
ui.on('setLevel', (level) => {
  settings.level = level;
  brain.setSettings({ level });
  saveSettings();
});
ui.on('selectMove', game.hand.selectMove);
ui.on('setPiece', game.hand.setPiece);
ui.on('setTurn', game.hand.setTurn);
ui.on('undo', game.hand.undo);
ui.on('flip', game.hand.flip);
ui.on('reset', game.hand.reset);
ui.on('tapSquare', () => {}); // the screen opens its fix view by itself, the tracker hears about it when a piece is chosen
ui.on('openSpeedTest', () => { store.set(KEYS.timings, { at: Date.now(), ...timings.summary() }); });

// ---- 5. slow housekeeping
setInterval(() => {
  try { vision.watchdog(); } catch (e) { log('watchdog', e); }
}, 1000);
setInterval(() => { if (vision.status === 'running') game.poll(); }, 500);

const debug = createDebug({
  root: document.body,
  anchor: document.querySelector('#app .delay'),
  sources: { timings, vision, brain: () => brain.stats(), log: logLines },
});
if (query.has('debug')) debug.show(true);

// An update of the app may reload the page only while no camera is running.
installPwa({ idle: () => !vision.running }).catch((e) => log('offline support', e));

engines.start(settings.picked ? settings.engineId : null).catch((e) => log('engines', e));

/** For the tests, the speed test page and the console. */
window.chessHelper = {
  ui,
  history,
  alarms,
  log: logLines,
  timings: {
    records: timings.records,
    counts: timings.counts,
    /** p50 and p95 per step of the bot moves answered from the table. */
    summary: () => timings.summary(),
    /** The same for bot moves whose answer had to be searched first. */
    late: () => timings.summary((r) => r.kind === 'bot' && r.shown === 'late'),
    last: () => timings.last(),
  },
  state: () => ({ ...game.state, pending: !!game.state.pending, engineId: engineNow, level: settings.level, notes: { ...notes } }),
  vision: () => vision.info(),
  brain: () => brain.stats(),
  engines: () => engines.list(),
  debug: (on = true) => debug.show(on),
  /** The same calls the buttons make, plus bump(dx, dy) which shifts the corners as if the phone had been knocked. */
  actions: { start: () => vision.start(), recalibrate: () => vision.recalibrate(), setCorners: (c) => vision.setCorners(c), autoCorners: () => vision.autoCorners(), bump: (dx, dy) => vision.bump(dx, dy) },
  debugText: () => debugText({ timings, vision, brain: () => brain.stats(), log: logLines }),
};
