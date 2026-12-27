// Plays sample games with a chess.com-like look, so the phone app can be tried without chess.com.
// Address options: ?game=g03&theme=brown&anim=300&think=700&extra=arrows&size=680&paused=1&ply=12
import { Chess } from '../vendor/chess/chess.js';
import { buildTimeline } from './shared/timeline.js';
import { THEMES, sqIndex } from './shared/look.js';
import { drawBoard, loadPieces, stillState } from './shared/canvas-board.js';

const $ = (id) => document.getElementById(id);
const { games } = await (await fetch(new URL('./shared/games.json', import.meta.url))).json();
const query = new URLSearchParams(location.search);
for (const g of games) $('game').add(new Option(`${g.bot}, you play ${g.userColor}`, g.id));
for (const [t, name] of Object.entries({ green: 'green, the usual one', brown: 'brown', blue: 'blue', gray: 'gray', stone: 'stone with texture' })) if (THEMES[t]) $('theme').add(new Option(name, t));
for (const k of ['game', 'theme', 'anim', 'think', 'extra']) if (query.has(k)) $(k).value = query.get(k);

const canvas = $('board'), ctx = canvas.getContext('2d', { alpha: false });
const EXTRA = { arrows: { hints: 0.5, threats: 0.4 }, marks: { userMarks: 0.7 }, undo: { undo: 0.25 }, box: { infoBox: 6000 } };
const HOLD = 10000; // time to point the phone at the start position
let game, tl, pieces, playing = true, t = 0, last = 0, still = null, shownPly = -1, size = 0;

async function layout() {
  // the real page has a 680 px board in a window that is 813 px high
  const room = Math.min(innerHeight - 133, innerWidth > 800 ? innerWidth - 380 : innerWidth - 16);
  const css = Math.max(160, Math.floor(Math.min(Number(query.get('size')) || Infinity, room) / 8) * 8);
  const dpr = devicePixelRatio || 1;
  size = Math.round((css * dpr) / 8) * 8;
  canvas.width = canvas.height = size;
  canvas.style.width = canvas.style.height = css + 'px';
  pieces = await loadPieces($('theme').value === 'stone' ? 'stone' : 'club', size / 8);
  document.body.classList.toggle('light', THEMES[$('theme').value].page[0] > 128);
  document.body.classList.toggle('stone', $('theme').value === 'stone');
}

function load() {
  game = games.find((g) => g.id === $('game').value);
  tl = buildTimeline({ Chess, moves: game.moves.split(' '), orientation: game.userColor, seed: Date.now() & 0xffff, animMs: Number($('anim').value), thinkCap: Number($('think').value), startHold: HOLD, endHold: 6000, ...EXTRA[$('extra').value] });
  t = 0; still = null; shownPly = -1;
  $('bot').children[1].textContent = game.bot;
  $('bot').lastElementChild.classList.toggle('w', game.userColor === 'black');
  $('me').lastElementChild.classList.toggle('w', game.userColor === 'white');
}

const history = (time) => { // moves on the board now, takebacks taken out
  const out = [];
  for (const m of tl.truth) { if (m.t > time) break; if (m.type === 'takeback') out.length -= (m.undoneAll || [0]).length; else out.push(m); }
  return out;
};
const allMoves = () => history(Infinity);

const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
function side(state) {
  const wait = !still && t < tl.truth[0].t ? Math.ceil((tl.truth[0].t - t) / 1000) : 0;
  const line = wait ? (playing ? `First move in ${wait} s` : 'Paused') : !playing && !still ? 'Paused' : '';
  if ($('count').textContent !== line) $('count').textContent = line;
  if (state.ply === shownPly) return;
  shownPly = state.ply;
  const me = game.userColor[0], bot = me === 'w' ? 'b' : 'w';
  $('me').lastElementChild.textContent = mmss(state.clocks[me]);
  $('bot').lastElementChild.textContent = mmss(state.clocks[bot]);
  const box = $('moves');
  box.textContent = '';
  (still ? allMoves() : history(t)).slice(0, state.ply).forEach((m, i) => {
    if (i % 2 === 0) { const n = document.createElement('i'); n.textContent = i / 2 + 1 + '.'; box.append(n); }
    const s = document.createElement('span'); s.textContent = m.san; box.append(s);
  });
  box.scrollTop = box.scrollHeight;
}

function setPlaying(v) {
  playing = v;
  if (v && still) { const m = allMoves()[still.ply - 1]; t = m ? m.tSettled : 0; still = null; }
  $('play').textContent = v ? 'Pause' : 'Play';
}

/** Show the position after `ply` moves with no slide. */
function stepTo(ply) {
  const list = allMoves();
  ply = Math.max(0, Math.min(list.length, ply));
  setPlaying(false);
  const m = list[ply - 1];
  still = stillState(m ? m.fenAfter : tl.startFen, { ply, tint: m ? [sqIndex(m.uci.slice(0, 2)), sqIndex(m.uci.slice(2, 4))] : [] });
}
const plyNow = () => (still || tl.stateAt(t)).ply;

function frame(now) {
  const dt = Math.min(100, now - last); last = now;
  if (playing && !document.hidden) t += dt;
  if (t > tl.duration) { $('game').selectedIndex = ($('game').selectedIndex + 1) % games.length; load(); }
  const s = still || tl.stateAt(t);
  if (pieces) drawBoard(ctx, s, { x: 0, y: 0, size, theme: $('theme').value, orientation: game.userColor, pieces, club: true, result: { '1/2-1/2': 'Draw', '*': 'Game over' }[game.result] || ((game.result === '1-0') === (game.userColor === 'white') ? 'You Won!' : `${game.bot} Won`) });
  side(s);
  requestAnimationFrame(frame);
}

$('play').onclick = () => setPlaying(!playing);
$('restart').onclick = () => { load(); setPlaying(true); };
$('back').onclick = () => stepTo(plyNow() - 1);
$('fwd').onclick = () => stepTo(plyNow() + 1);
for (const k of ['game', 'anim', 'think', 'extra']) $(k).onchange = () => { load(); setPlaying(true); };
$('theme').onchange = layout;
addEventListener('resize', layout);
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'SELECT') return;
  const act = { ' ': () => setPlaying(!playing), ArrowLeft: () => stepTo(plyNow() - 1), ArrowRight: () => stepTo(plyNow() + 1), r: () => $('restart').click() }[e.key];
  if (act) { e.preventDefault(); act(); }
});

load();
await layout();
if (query.has('ply')) stepTo(Number(query.get('ply')));
else if (query.has('paused')) setPlaying(false);
requestAnimationFrame((n) => { last = n; frame(n); });
