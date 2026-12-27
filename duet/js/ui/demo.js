// Drives the screen with made-up state. demo.html?s=game|wait|line|fix|setup|found|denied|unsure|lost|over|fast|menu|long|black
// Without ?s= it plays a short game by itself. No camera and no engine here.
import { Chess } from '../core/chess.js';
import { createUI } from './ui.js';
import { piecesReady } from './board.js';
import { computeQuad, drawLaptop } from './demo-camera.js';

const ui = createUI(document.getElementById('app'));
window.ui = ui;
window.events = [];
for (const n of ['pickEngine', 'setLevel', 'selectMove', 'tapSquare', 'setPiece', 'setTurn', 'startCamera', 'setCorners', 'autoCorners', 'recalibrate', 'flip', 'reset', 'undo', 'openSpeedTest']) {
  ui.on(n, (v) => { window.events.push([n, v]); console.log(n, v); });
}
const engines = [
  { id: 'maia', name: 'Maia', kind: 'human', hasLevels: true },
  { id: 'stockfish', name: 'Stockfish', kind: 'classic', hasLevels: false },
  { id: 'leela', name: 'Leela', kind: 'net', hasLevels: false },
];
const settings = { engineId: 'maia', level: 0.6 };
const timings = { camera: 34, grab: 2.4, diff: 0.4, decide: 0.2, lookup: 0.1, draw: 1.1, total: 118 };

function after(...sans) {
  const g = new Chess();
  let last;
  for (const s of sans) last = g.move(s);
  return { fen: g.fen(), lastMove: last.from + last.to };
}
// Bxf7+ and friends in an Italian game, white to move.
const A = after('e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'd3', 'h6', 'O-O', 'd6', 'c3', 'Bg4');
const sugA = { fen: A.fen, stage: 'refined', moves: [
  { uci: 'h2h3', san: 'h3', cp: 80, pv: ['h2h3', 'g4h5', 'b1d2', 'f8e7', 'f1e1', 'e8g8'], agree: ['maia', 'stockfish'], safe: true, reason: 'Pushes the bishop away' },
  { uci: 'd1b3', san: 'Qb3', cp: 60, pv: ['d1b3', 'd8d7', 'b3b7', 'a8b8'], agree: ['leela'], safe: true, reason: 'Attacks b7 and f7 together' },
  { uci: 'b1d2', san: 'Nbd2', cp: 40, pv: ['b1d2', 'f8e7', 'h2h3'], agree: ['maia', 'leela'], safe: true, reason: 'Brings out the knight' },
] };
const treeA = { uci: 'h2h3', san: 'h3', cp: 80, replies: [
  { uci: 'g4h5', san: 'Bh5', p: 0.62, cp: 80, answer: { uci: 'b1d2', san: 'Nbd2', cp: 80 }, next: [{ uci: 'f8e7', san: 'Be7' }, { uci: 'f1e1', san: 'Re1' }, { uci: 'e8g8', san: 'O-O' }] },
  { uci: 'g4f3', san: 'Bxf3', p: 0.27, cp: 100, answer: { uci: 'd1f3', san: 'Qxf3', cp: 100 }, next: [{ uci: 'f8e7', san: 'Be7' }, { uci: 'b1d2', san: 'Nd2' }] },
  { uci: 'g4d7', san: 'Bd7', p: 0.08, cp: 90, answer: { uci: 'f1e1', san: 'Re1', cp: 90 }, next: [{ uci: 'f8e7', san: 'Be7' }, { uci: 'd3d4', san: 'd4' }] },
  { uci: 'g4e6', san: 'Be6', p: 0.03, cp: 70, answer: { uci: 'c4e6', san: 'Bxe6', cp: 70 }, next: [{ uci: 'f7e6', san: 'fxe6' }, { uci: 'd1b3', san: 'Qb3' }] },
] };
const B = after('e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'd3', 'h6', 'O-O', 'd6', 'c3', 'Bg4', 'h3');
// Black to move, long move names, close arrows.
const C = after('d4', 'd5', 'c4', 'dxc4', 'e3', 'b5', 'a4', 'c6', 'axb5', 'cxb5', 'Qf3');
const sugC = { fen: C.fen, moves: [
  { uci: 'b8c6', san: 'Nc6', cp: -230, agree: ['maia', 'stockfish', 'leela'], reason: 'Saves the rook, gives up the knight', pv: ['b8c6', 'f3c6', 'c8d7'] },
  { uci: 'c8b7', san: 'Bb7', cp: -510, agree: ['maia'], reason: 'Blocks the attack on the rook', pv: ['c8b7', 'f3b7'] },
  { uci: 'd8d5', san: 'Qd5', cp: -890, agree: [], reason: 'Offers a queen trade', pv: ['d8d5', 'f3d5'] },
] };
const D = { fen: '6k1/5ppp/8/8/8/2q5/1P3PPP/1N1R2K1 w - - 0 1', lastMove: 'c7c3' };
const sugD = { fen: D.fen, moves: [
  { uci: 'd1d8', san: 'Rd8#', mate: 1, agree: ['maia', 'stockfish', 'leela'], reason: 'Checkmate on the back row', pv: ['d1d8'] },
  { uci: 'b1c3', san: 'Nxc3', cp: 1240, agree: ['stockfish'], reason: 'Takes the free queen', pv: ['b1c3'] },
  { uci: 'b2c3', san: 'bxc3', cp: 1130, agree: [], reason: 'Takes the queen with the pawn', pv: ['b2c3'] },
] };
// Same target for all three, the longest move names there are.
const E = { fen: '3r2k1/5ppp/2n5/8/8/8/3Q1PPP/R2R2K1 w - - 0 1', lastMove: 'e8d8' };
const sugE = { fen: E.fen, moves: [
  { uci: 'd2d8', san: 'Qxd8+', cp: 560, agree: ['maia', 'stockfish'], reason: 'Wins a rook, the knight takes back', pv: ['d2d8', 'c6d8', 'd1d8'] },
  { uci: 'a1a8', san: 'Ra8', cp: 480, agree: [], reason: 'Pins the rook to the king', pv: ['a1a8'] },
  { uci: 'd2e3', san: 'Qe3', cp: 210, agree: [], reason: 'Threatens mate on e8', pv: ['d2e3'] },
] };

const playing = { phase: 'tracking', orientation: 'white', turn: null, engines, settings, timings, message: '' };
const game = () => ui.set({ ...playing, ...A, suggestion: sugA });

async function camera(found) {
  const c = document.createElement('canvas');
  c.width = 1280; c.height = 720;
  drawLaptop(c, A.fen);
  const stream = c.captureStream(5);
  ui.video.srcObject = stream;
  setInterval(() => drawLaptop(c, A.fen), 200);
  await ui.video.play().catch(() => {});
  ui.set({ phase: 'searching', cameraStatus: 'on', corners: found ? computeQuad(c) : null });
}

const scenes = {
  game,
  black: () => ui.set({ ...playing, ...C, orientation: 'black', suggestion: sugC, settings: { engineId: 'stockfish' } }),
  mate: () => ui.set({ ...playing, ...D, suggestion: sugD }),
  long: () => ui.set({ ...playing, ...E, suggestion: sugE }),
  fast: () => { game(); ui.showBest('d1b3', 'Qb3', { cp: 60 }); },
  wait: () => { game(); ui.set({ ...B }); },
  line: () => { game(); ui.set({ selectedUci: 'h2h3', lineTree: treeA }); },
  linepv: () => { game(); ui.set({ selectedUci: 'd1b3' }); },
  fix: () => { game(); document.querySelector('.game').dispatchEvent(new Event('x')); tap('g4'); },
  unsure: () => { game(); ui.set({ phase: 'unsure', unsureSquares: ['g4', 'c8'] }); },
  lost: () => { game(); ui.set({ phase: 'lost', timings: { total: 612 } }); },
  over: () => ui.set({ ...playing, ...D, fen: '3R2k1/5ppp/8/8/8/2q5/1P3PPP/1N4K1 b - - 0 1', lastMove: 'd1d8', result: 'Checkmate. You win.' }),
  menu: () => { game(); document.querySelector('.menuBtn').click(); },
  setup: () => ui.set({ phase: 'searching', cameraStatus: 'off' }),
  denied: () => ui.set({ phase: 'searching', cameraStatus: 'denied' }),
  look: () => camera(false),
  found: () => camera(true),
};
function tap(sq) {
  const c = document.querySelector('.board canvas:last-child');
  const r = c.getBoundingClientRect();
  const x = r.left + ((sq.charCodeAt(0) - 97 + 0.5) * r.width) / 8;
  const y = r.top + ((56 - sq.charCodeAt(1) + 0.5) * r.height) / 8;
  c.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, bubbles: true }));
}
window.scenes = scenes;
window.treeA = treeA;
await piecesReady;
const want = new URLSearchParams(location.search).get('s');
if (want) {
  await scenes[want]();
} else {
  const loop = ['found', 'game', 'wait', 'long', 'mate', 'over', 'black'];
  let i = 0;
  const step = () => { ui.set({ result: '' }); scenes[loop[i++ % loop.length]](); };
  step();
  setInterval(step, 3000);
}
ui.on('selectMove', (uci) => { if (uci === 'h2h3') setTimeout(() => ui.set({ lineTree: treeA }), 60); });
ui.on('startCamera', () => camera(true));
ui.on('recalibrate', () => camera(true));
ui.on('flip', () => ui.set({ orientation: ui.state.orientation === 'white' ? 'black' : 'white' }));
ui.on('setTurn', (t) => ui.set({ turn: t }));
document.documentElement.dataset.ready = '1';
