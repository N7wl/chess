// The phone's own speed numbers. One tap runs everything: camera, ways to grab, engines, and a short built-in game
// through the real modules. Ends with one table (step, budget, measured) and one total.
// Every module is loaded if it exists. A missing one is shown as missing, never guessed.
// Address options: ?auto starts at once, ?camera=0 skips the camera, ?mode=webgl|2d|webcodecs forces one way to grab,
// ?engines=0 leaves the engines out.
import { Chess } from '../vendor/chess/chess.js';
import { buildTimeline } from '../demo-board/shared/timeline.js';
import { THEMES } from '../demo-board/shared/look.js';
import { drawBoard, loadPieces } from '../demo-board/shared/canvas-board.js';

const $ = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const N = 128;
const BUDGET = { grab: 3, push: 1.5, lookup: 0.2, draw: 2, frames: 2, total: 200 };
const MOVES = 'e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 c2c3 g8f6 d2d4 e5d4 c3d4 c5b4 b1c3 f6e4 e1g1 b4c3'.split(' ');
const TEST_FENS = ['r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/2P2N2/PP1P1PPP/RNBQK2R w KQkq - 1 5', 'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2B1P3/2PP1N2/PP3PPP/RNBQ1RK1 w - - 0 7', '8/5pk1/6p1/3R4/1r6/6PP/5PK1/8 b - - 3 40'];
const BOARD = { x: 384, y: 104, size: 512 }; // where the sample clip draws its board in the 1280 x 720 picture
const CORNERS = [[BOARD.x, BOARD.y], [BOARD.x + BOARD.size, BOARD.y], [BOARD.x + BOARD.size, BOARD.y + BOARD.size], [BOARD.x, BOARD.y + BOARD.size]];

const say = (s) => { $('status').textContent = s; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => { if (!a?.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const fmt = (x, d = 2) => (x === null || x === undefined ? '-' : x.toFixed(d));
/** Short name of a grab mode, with its variant when the grabber tells one. */
const modeName = (m) => [m.mode, m.aa, m.readback === 'async' ? 'async' : ''].filter(Boolean).join(' ');
const withTimeout = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`${what} took more than ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(t)); };
const results = { page: 'speedtest', userAgent: navigator.userAgent, steps: {}, details: {}, camera: null };
window.speedtestResults = results; // for browser tests

const missing = [];
async function load(path) {
  const url = new URL(path, import.meta.url);
  const there = await fetch(url, { method: 'HEAD' }).then((r) => r.ok, () => false);
  if (!there) { missing.push(path.replace('../js/', '')); return null; }
  try { return await import(url); } catch (e) { console.error(path, e); missing.push(`${path.replace('../js/', '')} (${e.message})`); return null; }
}
const mods = {};
async function loadAll() {
  if (mods.done) return;
  say('Loading.');
  const names = { grabber: 'vision/grabber.js', camera: 'vision/camera.js', tracker: 'vision/tracker.js', brain: 'engine/brain.js', sf: 'engine/sf/pool.js', human: 'engine/human/index.js', ui: 'ui/ui.js' };
  await Promise.all(Object.entries(names).map(async ([k, p]) => { mods[k] = await load(`../js/${p}`); }));
  mods.done = true;
}

function cells(tr, list) { for (const [text, cls, small, smallCls] of list) { const td = document.createElement('td'); td.textContent = text; if (cls) td.className = cls; if (small) { const s = document.createElement('small'); s.textContent = small; if (smallCls) s.className = smallCls; td.append(s); } tr.append(td); } }
const mark = (x, budget) => (x === null || typeof budget !== 'number' ? '' : x <= budget ? 'ok' : 'over');
function row(name, budget, list, { d = 2, note = '', unit = ' ms' } = {}) {
  const p50 = pct(list, 50), p95 = pct(list, 95);
  results.steps[name] = { budget, p50, p95, note };
  const tr = document.createElement('tr');
  cells(tr, [[name, '', note], [typeof budget === 'number' ? `${budget}${unit}` : 'none'], p50 === null ? ['-'] : [`${fmt(p50, d)}${unit}`, mark(p50, budget), `slow 5%: ${fmt(p95, d)}`, mark(p95, budget)]]);
  $('steps').append(tr);
}
function detail(name, value) { results.details[name] = value; const tr = document.createElement('tr'); cells(tr, [[name], [value]]); $('details').append(tr); }

/** Stand-in when grabber.js is not there: crop with a 2D canvas. Works only because the sample board is not tilted. */
function plainGrabber(source) {
  const c = document.createElement('canvas'); c.width = c.height = N;
  const x = c.getContext('2d', { willReadFrequently: true });
  return { mode: 'plain 2D crop', setCorners() {}, grab() { x.drawImage(source, BOARD.x, BOARD.y, BOARD.size, BOARD.size, 0, 0, N, N); return { board: x.getImageData(0, 0, N, N).data }; }, dispose() {} };
}
const closeGrabber = (g) => (g.destroy || g.dispose)?.call(g);

/** Opens the back camera the way the app does and measures the real frame rate and, where the browser tells it, the delay. */
async function testCamera() {
  const cam = $('cam'), out = {};
  results.cameraWaits = null; results.cameraFps = null;
  let stream = null, close = null;
  try {
    say('Opening the camera. Please allow it.');
    cam.hidden = false;
    if (mods.camera?.openCamera) {
      const c = await mods.camera.openCamera({ video: cam });
      stream = c.stream; close = () => c.stop?.();
    } else {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 120 } } });
      cam.srcObject = stream;
      await cam.play();
    }
    const track = stream.getVideoTracks()[0], set = track.getSettings(), caps = track.getCapabilities?.() || {};
    out['Picture size'] = `${cam.videoWidth} x ${cam.videoHeight}`;
    out['Rate the camera promises'] = set.frameRate ? `${fmt(set.frameRate, 0)} per second` : 'not told';
    if (caps.frameRate?.max) out['Highest rate it lists'] = `${fmt(caps.frameRate.max, 0)} per second`;
    say('Counting camera pictures for 4 seconds.');
    const gaps = [], waits = [], useCb = 'requestVideoFrameCallback' in cam;
    let shown0 = null, shown1 = null, at0 = 0, at1 = 0;
    await new Promise((done) => {
      let last = null; const end = performance.now() + 4000;
      const cb = (now, meta) => {
        const at = useCb ? meta.mediaTime * 1000 : cam.currentTime * 1000;
        if (last !== null && at > last) gaps.push(at - last);
        if (at > (last ?? -1)) last = at;
        if (useCb) { shown0 ??= meta.presentedFrames; shown1 = meta.presentedFrames; at0 ||= now; at1 = now; }
        if (meta?.captureTime) { const w = performance.now() - meta.captureTime; if (w > -5 && w < 2000) waits.push(Math.max(0, w)); }
        if (performance.now() < end) (useCb ? cam.requestVideoFrameCallback(cb) : requestAnimationFrame(cb)); else done();
      };
      useCb ? cam.requestVideoFrameCallback(cb) : requestAnimationFrame(cb);
      setTimeout(done, 5000);
    });
    // presentedFrames also counts pictures that this page was too slow to see
    const fps = useCb && at1 > at0 && shown1 > shown0 ? ((shown1 - shown0) * 1000) / (at1 - at0) : gaps.length ? 1000 / (gaps.reduce((a, b) => a + b, 0) / gaps.length) : null;
    results.cameraFps = fps;
    out['Real rate'] = fps ? `${fmt(fps, 1)} per second` : 'could not measure';
    if (gaps.length) out['Time between pictures'] = `${fmt(pct(gaps, 50), 1)} ms, slow 5% ${fmt(pct(gaps, 95), 1)} ms`;
    out['From camera to this page'] = waits.length ? `${fmt(pct(waits, 50), 0)} ms, slow 5% ${fmt(pct(waits, 95), 0)} ms` : 'this browser does not tell';
    results.cameraWaits = waits.length ? { p50: pct(waits, 50), p95: pct(waits, 95) } : null;
    if (mods.grabber) {
      say('Reading the board area from the camera in every way.');
      try {
        const g = await mods.grabber.createGrabber({ source: cam, size: N, mode: 'auto' });
        await g.ready;
        const w = cam.videoWidth, h = cam.videoHeight, s = Math.min(w, h) * 0.7;
        g.setCorners([[(w - s) / 2, (h - s) / 2], [(w + s) / 2, (h - s) / 2], [(w + s) / 2, (h + s) / 2], [(w - s) / 2, (h + s) / 2]]);
        const list = await withTimeout(g.benchmark(), 40000, 'the grab test');
        results.cameraGrab = list;
        for (const m of list) out[`Read the board, ${modeName(m)}${m.chosen ? ' (fastest, used)' : ''}`] = `${fmt(m.msPerFrame)} ms`;
        closeGrabber(g);
      } catch (e) { out['Read the board'] = `failed (${e.message})`; }
    }
  } catch (e) {
    out['Camera'] = e.name === 'NotAllowedError' ? 'permission was not given' : `did not open (${e.message})`;
  }
  close?.();
  stream?.getTracks().forEach((t) => t.stop());
  cam.srcObject = null; cam.hidden = true;
  results.camera = out;
  for (const [k, v] of Object.entries(out)) detail(k, v);
}

/** Stockfish, the human engine if there is one, and the brain on top. */
async function startEngines() {
  let pool = null, brain = null, net = null;
  if (!mods.brain || !mods.sf || query.get('engines') === '0') return { pool, brain, net, engineId: null };
  say('Starting Stockfish.');
  try {
    pool = mods.sf.createSfPool({});
    await withTimeout(pool.ready, 30000, 'Stockfish');
    await withTimeout(pool.allReady || pool.ready, 30000, 'Stockfish').catch(() => {});
    const a = performance.now(); let n = 0;
    for (const fen of TEST_FENS) { await pool.analyse(fen, { depth: 10, multipv: 3 }).promise; n++; }
    detail('Stockfish, one position to depth 10', `${fmt((performance.now() - a) / n, 0)} ms, ${pool.size ?? 1} running side by side in a game`);
    brain = mods.brain.createBrain({ sfPool: pool, netEngines: {} });
    brain.setSettings?.({ engineId: 'stockfish', level: 0.6 });
  } catch (e) { console.error(e); missing.push(`engines (${e.message})`); return { pool, brain: null, net, engineId: null }; }
  let engineId = 'stockfish';
  results.human = 'not in this build';
  if (mods.human) {
    try {
      say('Starting the human engine.');
      const meta = (await mods.human.listEngines()).find((e) => e.kind === 'human') || (await mods.human.listEngines())[0];
      const made = mods.human.createNetEngine(meta.id, { backend: 'auto' });
      net = made;
      const a = performance.now();
      await withTimeout(made.ready, 60000, meta.name);
      const start = performance.now() - a;
      const times = [];
      for (let i = 0; i < 12; i++) { const b = performance.now(); await made.policy([TEST_FENS[i % 3]], { level: 0.6 }); if (i > 1) times.push(performance.now() - b); }
      detail(`${meta.name}, one position`, `${fmt(pct(times, 50), 1)} ms on ${made.backend || 'an unnamed backend'}, ready after ${fmt(start / 1000, 1)} s`);
      brain.setNetEngine({ id: meta.id, name: meta.name, kind: meta.kind || 'human', ready: made.ready, maxBatch: made.maxBatch, levelKey: made.levelKey && ((l) => made.levelKey(l)), policy: (f, o) => made.policy(f, o) });
      brain.setSettings({ engineId: meta.id, level: 0.6 });
      engineId = meta.id;
      results.human = `${meta.name} (${made.backend || '?'})`;
    } catch (e) { console.error(e); results.human = `failed (${e.message})`; missing.push(`human engine (${e.message})`); }
  }
  return { pool, brain, net, engineId };
}

/** The app screen, in a frame of its own. */
async function startScreen() {
  if (!mods.ui) return null;
  try {
    const doc = $('ui').contentDocument;
    const m = await new Promise((res, rej) => { // load the module inside the frame, so it draws there
      const w = $('ui').contentWindow; w.__got = res; w.__bad = rej;
      const s = doc.createElement('script'); s.type = 'module';
      s.textContent = "import('./js/ui/ui.js').then(window.__got, window.__bad)";
      doc.body.append(s);
    });
    return m.createUI(doc.getElementById('app'));
  } catch (e) { console.error(e); missing.push(`screen (${e.message})`); return null; }
}

async function run() {
  $('run').disabled = $('copy').disabled = true;
  $('steps').textContent = ''; $('details').textContent = ''; $('big').textContent = ''; $('bignote').textContent = '';
  results.done = false; results.error = undefined; missing.length = 0;
  document.body.classList.add('running');
  let lock = null; // a phone that dims its screen in the middle slows down
  navigator.wakeLock?.request('screen').then((l) => { lock = l; }, () => {});
  await loadAll();

  if (query.get('camera') !== '0') await testCamera();

  const film = $('film'), ctx = film.getContext('2d', { alpha: false });
  const theme = 'green', pieces = await loadPieces('club', BOARD.size / 8);
  const tl = buildTimeline({ Chess, moves: MOVES, orientation: 'white', seed: 5, animMs: 200, thinkCap: 1500, startHold: 1500, endHold: 600, gameOver: false });
  const draw = (t) => {
    ctx.fillStyle = '#302e2b'; ctx.fillRect(0, 0, 1280, 720);
    ctx.fillStyle = '#262522'; ctx.fillRect(930, 60, 300, 600);
    ctx.fillStyle = '#fff'; ctx.fillRect(350, 104, 22, 512); ctx.fillRect(796, 626, 100, 34);
    drawBoard(ctx, tl.stateAt(t), { ...BOARD, theme, orientation: 'white', pieces, club: true });
  };
  draw(0);

  // every way of grabbing, the fastest wins
  let modes = null, grabber = null;
  if (mods.grabber) {
    say('Trying every way to read the picture.');
    try {
      grabber = await mods.grabber.createGrabber({ source: film, size: N, mode: 'auto' });
      await grabber.ready;
      grabber.setCorners(CORNERS);
      modes = await grabber.benchmark?.();
      if (query.get('mode')) await grabber.setMode(query.get('mode')); // to compare ways under load
    } catch (e) { console.error(e); missing.push(`grabber on a canvas (${e.message})`); grabber = null; }
  }
  const real = !!grabber;
  grabber ||= plainGrabber(film);

  const { pool, brain, net, engineId } = await startEngines();
  const ui = await startScreen();

  // play the clip in real time, at the camera's own rate when that is lower than the screen's
  const tracker = mods.tracker?.createTracker({ size: N });
  const time = { grab: [], push: [], lookup: [], draw: [], delay: [], frames: [], total: [], gap: [] };
  let decided = 0, wrong = 0, hits = 0, mine = 0, raw = null, drawsWithMove = 0;
  const seen = new Map(); // move index -> { frame, wall } of the first frame that showed it
  let n = 0, idx = -1;
  const pushed = grabber.mode === 'webcodecs';
  const camGap = results.cameraFps ? 1000 / results.cameraFps : 0;
  say(`Playing a sample game of ${Math.round(tl.duration / 1000)} seconds.`);
  await new Promise((done) => {
    let start = null, last = null, lastShot = -1e9;
    const tick = (now) => {
      start ??= now;
      const t = now - start;
      if (t > tl.duration) { done(); return; }
      if (now - lastShot < camGap - 4) { requestAnimationFrame(tick); return; }
      lastShot = now;
      if (last !== null) time.gap.push(now - last);
      last = now;
      draw(t);
      while (idx + 1 < tl.truth.length && tl.truth[idx + 1].t <= t) { idx++; seen.set(idx, { frame: n, t: performance.now() }); }
      if (!pushed) {
        const a = performance.now();
        const g = grabber.grab();
        if (g) handle(g.board, performance.now() - a);
      }
      n++;
      requestAnimationFrame(tick);
    };
    // One warped board: compare, decide, look up, draw.
    const handle = (board, grabMs) => {
      const b = performance.now();
      time.grab.push(grabMs);
      raw = board;
      if (!tracker) return;
      const ev = tracker.push(board, b) || [];
      time.push.push(performance.now() - b);
      for (const e of ev) {
        if (e.type === 'start') brain?.setPosition(e.fen, { myColor: 'w' });
        if (e.type !== 'move' && e.type !== 'correction') continue;
        const m = tl.truth.findIndex((x) => x.fenAfter.split(' ').slice(0, 2).join() === e.fen.split(' ').slice(0, 2).join());
        if (m < 0) wrong++;
        const x = performance.now();
        const sug = brain?.setPosition(e.fen, { myColor: 'w' }) || null;
        const y = performance.now(), myTurn = e.fen.split(' ')[1] === 'w';
        if (brain && myTurn) { time.lookup.push(y - x); mine++; if (sug?.moves?.length) hits++; }
        if (ui) {
          const best = myTurn && sug?.moves?.[0];
          const frame = $('ui').contentDocument.body;
          if (best && ui.showBest) { // the app's fast path: the best move first, the rest after it
            ui.showBest(best.uci, best.san, { cp: best.cp, mate: best.mate, fen: e.fen, lastMove: e.uci });
            void frame.offsetHeight; // make the browser lay it out now, so the time is real
            time.draw.push(performance.now() - y); drawsWithMove++;
          }
          const s = seen.get(m);
          if (m >= 0 && s && !s.done && best) { s.shown = performance.now(); }
          ui.set({ phase: 'tracking', fen: e.fen, orientation: 'white', turn: e.fen.split(' ')[1], lastMove: e.uci, suggestion: sug });
          if (!best || !ui.showBest) { void frame.offsetHeight; if (!brain) time.draw.push(performance.now() - y); }
        }
        if (m >= 0 && seen.has(m) && !seen.get(m).done) {
          const s = seen.get(m); s.done = true; decided++;
          time.frames.push(n - s.frame + (pushed ? 0 : 1)); // the worker mode answers after the picture counter moved on
          time.total.push((s.shown || performance.now()) - s.t);
        }
      }
    };
    requestAnimationFrame(tick);
    // The worker mode sends its boards by itself, one per drawn picture.
    if (pushed) grabber.start({ wantBoard: true, onFrame: (f) => { if (f.board) handle(f.board, f.ms); } });
  });
  if (pushed) grabber.stop();

  const need = (what) => `needs ${what}, not in this build`;
  row('Read the board from the picture', BUDGET.grab, time.grab, { note: real ? `way used: ${[grabber.mode, grabber.aa].filter(Boolean).join(' ')}` : 'simple stand-in, ' + need('grabber.js') });
  row('Compare squares and decide the move', BUDGET.push, time.push, { note: tracker ? '' : need('tracker.js') });
  row('Look up the answer', BUDGET.lookup, time.lookup, { d: 3, note: brain ? `answer was ready ${hits} of ${mine} times` : need('the engines') });
  row('Draw the best move', BUDGET.draw, time.draw, { note: ui ? '' : need('ui.js') });
  row('Pictures needed to see a move', BUDGET.frames, time.frames, { d: 0, unit: '', note: tracker ? `found ${decided} of ${tl.truth.length} moves, ${wrong} wrong` : need('tracker.js') });

  const wait = results.cameraWaits, t50 = pct(time.total, 50), t95 = pct(time.total, 95);
  const total = t50 === null ? null : { p50: t50 + (wait?.p50 || 0), p95: t95 + (wait?.p95 || 0) };
  results.steps['Total'] = { budget: BUDGET.total, p50: total?.p50 ?? null, p95: total?.p95 ?? null, note: wait ? 'with the camera delay' : 'without the camera delay' };
  const tr = document.createElement('tr'); tr.className = 'total';
  cells(tr, [['Total'], [`${BUDGET.total} ms`], total ? [`${fmt(total.p50, 0)} ms`, mark(total.p50, BUDGET.total), `slow 5%: ${fmt(total.p95, 0)}`, mark(total.p95, BUDGET.total)] : ['-']]);
  if (wait) { const c = document.createElement('tr'); cells(c, [['Camera to this page', '', 'told by the browser'], ['none'], [`${fmt(wait.p50, 0)} ms`, '', `slow 5%: ${fmt(wait.p95, 0)}`]]); $('steps').prepend(c); }
  $('steps').append(tr);
  $('big').textContent = total ? `${fmt(total.p50, 0)} ms` : 'No total';
  $('big').className = total ? mark(total.p50, BUDGET.total) : '';
  $('bignote').textContent = total ? `from the picture with the bot's move to the best move on the phone. The goal is under ${BUDGET.total} ms. 95 of 100 took ${fmt(total.p95, 0)} ms or less. ${wait ? 'The camera delay is counted.' : query.get('camera') === '0' ? 'The camera was not tested.' : results.cameraFps ? 'This browser does not tell the camera delay, so it is not counted. Expect some tens of ms more.' : 'The camera was not measured, so its delay is not counted.'}` : 'No move was found in the sample game, so there is nothing to add up.';

  results.screenFps = 1000 / pct(time.gap, 50);
  results.missing = missing.slice(); results.grabModes = modes; results.moves = { decided, wrong, all: tl.truth.length }; results.lastBoardBytes = raw?.length || 0;
  results.engine = engineId;
  detail('Pictures per second in the sample game', fmt(results.screenFps, 0));
  for (const m of modes || []) detail(`Read the sample picture, ${modeName(m)}`, `${fmt(m.msPerFrame)} ms`);
  detail('Moves shown by', engineId || 'no engine');
  if (missing.length) detail('Missing or stopped', missing.join(', '));
  detail('Browser', navigator.userAgent);
  brain?.dispose?.(); pool?.dispose?.(); net?.dispose?.(); closeGrabber(grabber);
  lock?.release?.().catch(() => {});
  results.done = true;
  say('Done.');
  finish();
}

function finish() {
  document.body.classList.remove('running');
  $('run').disabled = $('copy').disabled = false;
  $('run').textContent = 'Run again';
}

/** Plain text of the whole result, for a chat message. */
function asText() {
  const lines = [`Speed test ${new Date().toISOString().slice(0, 16)}`, `Total ${$('big').textContent}`, ''];
  for (const [k, v] of Object.entries(results.steps)) lines.push(`${k}. budget ${v.budget}, measured ${fmt(v.p50, 3)}, slow 5% ${fmt(v.p95, 3)}${v.note ? ` (${v.note})` : ''}`);
  if (results.cameraWaits) lines.push(`Camera to this page. ${fmt(results.cameraWaits.p50, 1)} ms, slow 5% ${fmt(results.cameraWaits.p95, 1)}`);
  lines.push('', ...Object.entries(results.details).map(([k, v]) => `${k}. ${v}`));
  return lines.join('\n');
}
results.asText = asText;

$('run').onclick = () => run().catch((e) => { console.error(e); results.error = e.message; say('Stopped. ' + e.message); finish(); });
$('copy').onclick = async () => {
  const text = asText();
  try { await navigator.clipboard.writeText(text); say('Copied.'); } catch { // no clipboard permission: select it for a long press
    const box = $('text'); box.hidden = false; box.value = text; box.focus(); box.select();
    say(document.execCommand?.('copy') ? 'Copied.' : 'Press and hold the text to copy it.');
  }
};
if (query.has('auto')) $('run').click();
