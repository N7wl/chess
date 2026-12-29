// Phone screen. The camera picture fills the screen and the move is marked on the real board in it.
// ui.set() is synchronous and only touches the parts whose inputs changed.
// The look is described in docs/DESIGN-LOOK.md.
// Events and payloads:
//   pickEngine id | setLevel 0..1 | selectMove uci or null | tapSquare 'e4'
//   setPiece { square, piece } (piece like 'wP' or 'bK', the tracker format, or null for empty)
//   setTurn 'w' or 'b' | toggleSpeak true or false | toggleWinBar true or false | toggleOthers true or false
//   setArrows 'coloured' or 'plain' | toggleStronger true or false
//   togglePremove true or false | toggleReply true or false | setOppRating 400 to 2800 | setOthers [engine ids], at most 3 | setTheme 'dark' or 'light'
//   startCamera, recalibrate, findBoard, flip, reset, openSpeedTest, retryLoad, readNow, switchCamera have no payload
// engines is the picker list: [{ id, name, hasLevels, note, license, source, state, loadText }]
//   state 'loading' or 'failed' is shown on the row, note is the one line under the name
// Extra state fields, all optional:
//   boardFound, squares, preview, corners, loading, offlineReady, gameOver, speak   (see views.js)
//   reading true while one look at the board is being read, readProblem 'unknown-look', 'no-board' or another code
//   theme 'dark' (default) or 'light'
//   cameraChoice { name } when the phone has more than one back camera: settings then offers "Switch camera"
//   score { cp } or { mate } from the side at the bottom, for the thin bar at the left edge. winBar false hides the bar
//   flash { fen, square } a short red flash on the board in the picture, the move to that square was bad. null ends it
//   othersOn true shows what other engines would play, others [{ id, uci, san, cp | mate, reason, explain }] are their
//   moves (null for none yet) and othersPick are the ids that take part. engines[i].short is the name on a tag
//   arrows 'coloured' draws each of those moves as a thin arrow in the colour of its engine, with a dot in the same colour on
//   its tag. 'plain' is the thin white outline
//   strongerOn true shows stronger { id, uci, san, cp | mate, reason, explain }, Stockfish's move while it is clearly better than
//   the best move of the picked engine, also with othersOn false. Its arrow is a bit thicker and its tag says "stronger"
//   replyOn true shows the likely reply of the other side, replies [{ after, uci, san }] are the guesses (after is the move
//   of the user it answers, null when the other side is to move) and oppRating is the rating on the slider under the switch
//   premoveOn true shows premove { uci, san }, a move he can enter while the other side is to move (null for none)
//   suggestion.moves[i].explain  one or two sentences about the move, may arrive after the move itself
// The camera picture and the marks on it:
//   preview  the video element (or a canvas). It fills the screen, cut like object-fit cover.
//   corners  the four corners of the board in camera pixels, top left, top right, bottom right, bottom left.
//   ui.setOverlay({ corners, uci, orientation, others }) is the fast way to move the marks, made for a call
//   on every camera frame. It draws on one canvas and touches nothing else. Every field is optional.
//   Without uci the screen marks the move in focus from its own state. uci, orientation and others
//   (more moves, drawn as thin white arrows) hold until the next ui.set that changes the position or the moves.
import {
  formatScore, formatDelay, parseUci, squareToScreen, screenToSquare, fenToScreen, fenKey,
  currentMoves, otherTags, otherArrows, shownMoves, likelyReply, premoveOf, arrowPoints, levelText, winShare, flashAlpha, FLASH_MS, timingRows, isBlack,
} from './format.js';
import { drawPiece } from './pieces.js';
import { view, waitingText, replyText, premoveText, loadingView, engineAbout, licenceGroups, licenceLine, myTurn } from './views.js';
import { MAX_OTHERS } from '../engine/registry.js';
import { createSpeaker } from './speak.js';
import { engineColour, rgbOf } from './engine-colours.js';
import { homography, project, squareQuad, moveShapes, squareAt, arrowShape, arrowLanes, quadSize, OTHER_ARROW, STRONG_ARROW, NEXT_ARROW } from './overlay-math.js';

// The one accent of the screen belongs to the best move. Another move in focus is white.
// BOARD is the small drawn board. COLORS holds the dark screen in the order best move, second, third.
const BOARD = {
  dark: { light: '#7c8aa3', dark: '#303d57', accent: '#5b9dff', others: ['rgba(255, 255, 255, .72)', 'rgba(255, 255, 255, .48)'], focus: 'rgba(255, 255, 255, .95)',
    edge: 'rgba(6, 10, 18, .5)', mark: '#ffffff', lightInk: 'rgba(16, 23, 38, .6)', darkInk: 'rgba(255, 255, 255, .5)' },
  light: { light: '#d6dce7', dark: '#93a1ba', accent: '#2f6fe4', others: ['rgba(11, 18, 32, .62)', 'rgba(11, 18, 32, .36)'], focus: 'rgba(11, 18, 32, .9)',
    edge: 'rgba(255, 255, 255, .6)', mark: '#0b1220', lightInk: 'rgba(11, 18, 32, .5)', darkInk: 'rgba(11, 18, 32, .55)' },
};
export const COLORS = [BOARD.dark.accent, ...BOARD.dark.others];
const PAGE = { dark: '#080c16', light: '#ffffff' };
const FACE = 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const NAMES = { K: 'king', Q: 'queen', R: 'rook', B: 'bishop', N: 'knight', P: 'pawn' };
// The marks on the camera picture. The picture is the same in both themes, so these are too.
const MARK = { accent: [91, 157, 255], white: [255, 255, 255], red: [255, 92, 92], quiet: [190, 199, 216], edge: 'rgba(6, 10, 18, .55)' };
const rgba = (c, a) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${a})`;

// Two colours mixed, both as #rrggbb. part is how much of the second one.
function mix(a, b, part) {
  const n = (h, i) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  return `rgb(${[0, 1, 2].map((i) => Math.round(n(a, i) + (n(b, i) - n(a, i)) * part)).join(', ')})`;
}
for (const t of Object.values(BOARD)) { t.lightHit = mix(t.light, t.accent, 0.5); t.darkHit = mix(t.dark, t.accent, 0.5); }

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  if (tag === 'button') e.type = 'button';
  return e;
}
function setText(node, t) { if (node._t !== t) { node._t = t; node.textContent = t; } }
function show(node, on) { if (node.hidden === on) node.hidden = !on; }
function setClass(node, name, on) { if (node.classList.contains(name) !== on) node.classList.toggle(name, on); }

export function createUI(root) {
  const listeners = new Map();
  const state = {
    phase: 'idle', fen: null, orientation: 'white', turn: null, suggestion: null, selectedUci: null,
    lineTree: null, engines: [], settings: { engineId: null, level: 1 }, timings: null, cameraStatus: '', message: '',
    boardFound: false, squares: null, preview: null, corners: null, loading: null, offlineReady: false, gameOver: null, speak: false,
    reading: false, readProblem: null, theme: 'dark', turnGuessed: false, score: null, winBar: true, flash: null,
    othersOn: false, othersPick: [], others: null, arrows: 'coloured', strongerOn: true, stronger: null, replyOn: false, replies: null, oppRating: 1200, premoveOn: false, premove: null,
  };
  let sheet = null, fixSquare = null, dragging = false, now = view(state), spoken = '', treeOpen = false;
  const speaker = createSpeaker();

  function emit(name, data) { for (const cb of listeners.get(name) || []) cb(data); }
  function button(text, cls, fn) {
    const b = el('button', cls, text);
    b.addEventListener('click', fn);
    return b;
  }
  // A switch is a button with a label and a small lever.
  function lever(label, cls, fn) {
    const b = button('', `ch-switch ${cls}`, fn);
    b.setAttribute('role', 'switch');
    b.append(el('span', '', label), el('i'));
    return b;
  }
  function setLever(b, on) {
    setClass(b, 'on', on);
    b.setAttribute('aria-checked', String(on));
  }

  // ---- build once ----
  root.textContent = '';
  const app = el('div', 'ch');

  // The camera picture with one canvas for the marks on top of it.
  const stage = el('div', 'ch-stage');
  const over = el('canvas', 'ch-over');
  over.setAttribute('role', 'img');
  over.setAttribute('aria-label', 'Camera picture with the move marked on the board');
  // Who is winning, a thin bar at the left edge under the marks. The bottom part is the side at the bottom, in its piece colour.
  const win = el('div', 'ch-win'), winFill = el('i');
  win.setAttribute('aria-hidden', 'true');
  win.append(winFill);
  stage.append(win, over);

  // The small drawn board. It lives in the sheet with the moves, as a check of what was read.
  const boardBox = el('div', 'ch-board');
  const canvas = el('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Chess board');
  boardBox.append(canvas);

  // Three small controls in the top corners: the engine, whose turn it is, settings.
  const top = el('div', 'ch-top');
  const engineBtn = button('Engine', 'ch-chip ch-engine', () => openSheet('engine'));
  engineBtn.setAttribute('aria-label', 'Engine, tap to choose');
  const turnBtn = button('', 'ch-chip ch-turn', () => setTurn(!myTurn(state)));
  turnBtn.setAttribute('aria-label', 'Whose turn it is, tap to change');
  const moreBtn = button('', 'ch-chip ch-more', () => openSheet('settings'));
  moreBtn.setAttribute('aria-label', 'Settings');
  top.append(engineBtn, turnBtn, moreBtn);

  // Loading is a thin line at the very top. Its words show on the first page and when it failed.
  const load = el('div', 'ch-load');
  const loadText = el('span'), loadBar = el('div', 'ch-bar'), loadFill = el('i');
  loadBar.append(loadFill);
  load.append(loadBar, loadText, button('Try again', 'ch-key', () => emit('retryLoad')));

  // The bottom of the screen: a message when there is one, then the strip with the move.
  const panel = el('div', 'ch-panel');
  const note = el('div', 'ch-note');
  const noteText = el('div'), noteTitle = el('h1'), noteHint = el('p');
  noteText.append(noteTitle, noteHint);
  const noteBtn = button('', 'ch-go', () => {
    const a = now.action;
    if (!a) return;
    if (a.event === 'fix') openPicker(a.payload);
    else emit(a.event);
  });
  note.append(noteText, noteBtn);
  const offline = el('div', 'ch-offline', 'Ready to use without internet');

  const strip = button('', 'ch-strip', () => openSheet('moves'));
  strip.setAttribute('aria-label', 'The move, tap for more');
  const stripSan = el('span', 'san'), stripWhy = el('span', 'why'), stripAgree = el('span', 'agree'), stripScore = el('span', 'score');
  const wait = el('span', 'ch-wait');
  // The likely reply, a second quiet line. Its room is kept while the switch is on, so a late guess moves nothing.
  // A premove shares that line.
  const stripNext = el('span', 'next'), stripReply = el('span'), stripPre = el('b');
  stripNext.append(stripReply, stripPre);
  strip.append(stripSan, stripWhy, wait, stripAgree, stripScore, stripNext);
  // What the other engines would play, one small tag each, right on top of the strip. The strip stays where it is.
  const others = el('div', 'ch-others');
  others.setAttribute('role', 'group');
  others.setAttribute('aria-label', 'Other engines');
  const tags = Array.from({ length: MAX_OTHERS }, (_, i) => {
    const b = button('', 'ch-tag', () => tapTag(i)), dot = el('i'), name = el('span'), san = el('b'), more = el('em');
    b.append(dot, name, san, more);
    others.append(b);
    return { b, dot, name, san, more };
  });
  panel.append(note, offline, others, strip);

  // Sheets slide up over the picture. A tap outside closes them.
  const scrim = el('div', 'ch-scrim');
  scrim.addEventListener('click', () => openSheet(null));
  function makeSheet(title, cls = '') {
    const s = el('div', `ch-sheet ${cls}`.trim()), head = el('div', 'ch-head'), h = el('h2', '', title);
    head.append(h, button('Close', 'ch-key', () => openSheet(null)));
    s.append(head);
    s.hidden = true;
    s.title_ = h;
    return s;
  }

  // The sheet behind the strip: the moves, what the move in focus does, and the board that was read.
  const detail = el('div', 'ch-sheet ch-detail');
  detail.hidden = true;
  const grab = button('', 'ch-grab', () => openSheet(null));
  grab.setAttribute('aria-label', 'Close');
  const list = el('div', 'ch-moves');
  const rows = [0, 1, 2, 3].map((i) => {      // the fourth is for the move of another engine, while it is in focus
    const b = el('button', `ch-move m${i}${i ? '' : ' best'}`);
    const san = el('span', 'san'), why = el('span', 'why'), sub = el('span', 'sub'), agree = el('span', 'agree'), score = el('span', 'score');
    b.append(san, why, sub, agree, score);
    b.addEventListener('click', () => tapMove(i));
    list.append(b);
    return { b, san, score, sub, why, agree };
  });
  // One or two sentences about the move in focus. Its room is kept when the words are not here yet.
  const explain = el('div', 'ch-explain'), explainText = el('p');
  explain.setAttribute('aria-live', 'polite');
  const explainNext = el('p', 'next');
  explain.append(explainText, explainNext);
  const tree = el('div', 'ch-tree');
  const check = el('div', 'ch-check'), side = el('div', 'ch-side');
  const readBtn = button('Read again', 'ch-key ch-read', () => { openSheet(null); emit('readNow'); });   // the sheet goes, the picture is what counts now
  const nextBtn = button('Next moves', 'ch-key ch-next', () => {
    const moves = shownMoves(state), k = focusIndex(moves);
    if (moves[k]) openTree(moves[k], !treeOpen);
  });
  const delay = button('', 'ch-plain ch-delay', () => openSheet('times'));
  delay.setAttribute('aria-label', 'Delay, tap for details');
  side.append(readBtn, nextBtn, delay);
  check.append(boardBox, side);
  detail.append(grab, list, explain, tree, check);

  const tool = (label, text, fn) => {
    const b = button('', 'ch-tool', () => { openSheet(null); fn(); });
    b.append(el('b', '', label), el('span', '', text));
    return b;
  };
  const settings = makeSheet('Settings');
  const speakBtn = lever('Say the move', 'ch-tool', () => {
    const on = !state.speak;
    ui.set({ speak: on });         // inside the tap, iPhone unlocks speech only here
    emit('toggleSpeak', on);
  });
  const winBtn = lever('Winning bar', 'ch-tool', () => {
    const on = !state.winBar;
    ui.set({ winBar: on });
    emit('toggleWinBar', on);
  });
  const othersBtn = lever('Other engines', 'ch-tool', () => {
    const on = !state.othersOn;
    ui.set({ othersOn: on });
    emit('toggleOthers', on);
  });
  // Which engines take part, small chips under the switch while it is on.
  const ticks = el('div', 'ch-ticks');
  ticks.setAttribute('role', 'group');
  ticks.setAttribute('aria-label', 'Which engines, at most 3');
  // How their moves look on the board, two small words under the chips.
  const look = el('div', 'ch-look');
  look.setAttribute('role', 'group');
  look.setAttribute('aria-label', 'Arrows');
  const looks = [['coloured', 'Coloured'], ['plain', 'Plain']].map(([id, label]) => {
    const b = button(label, 'ch-tick', () => {
      if (state.arrows === id) return;
      ui.set({ arrows: id });
      emit('setArrows', id);
    });
    return { id, b };
  });
  look.append(el('span', '', 'Arrows'), ...looks.map((l) => l.b));
  const strongBtn = lever('Stronger move', 'ch-tool', () => {
    const on = !state.strongerOn;
    ui.set({ strongerOn: on });
    emit('toggleStronger', on);
  });
  const replyBtn = lever('Likely reply', 'ch-tool', () => {
    const on = !state.replyOn;
    ui.set({ replyOn: on });
    emit('toggleReply', on);
  });
  // How strong the other side is, for the guess. Only the label moves with the finger, the choice counts when he lets go.
  const rating = el('label', 'ch-rating'), ratingIn = el('input'), ratingNo = el('b');
  Object.assign(ratingIn, { type: 'range', min: '400', max: '2800', step: '100' });
  ratingIn.setAttribute('aria-label', 'Opponent rating');
  ratingIn.addEventListener('input', () => setText(ratingNo, ratingIn.value));
  ratingIn.addEventListener('change', () => {
    const v = +ratingIn.value;
    ui.set({ oppRating: v });
    emit('setOppRating', v);
  });
  rating.append(el('span', '', 'Opponent rating'), ratingIn, ratingNo);
  const preBtn = lever('Premove', 'ch-tool', () => {
    const on = !state.premoveOn;
    ui.set({ premoveOn: on });
    emit('togglePremove', on);
  });
  const themeBtn = lever('Light screen', 'ch-tool', () => {
    const theme = state.theme === 'light' ? 'dark' : 'light';
    ui.set({ theme });
    emit('setTheme', theme);
  });
  const cam = el('p', 'ch-small');
  const licences = el('div', 'ch-small ch-licence');
  // only on a phone with more than one back camera. The second line says which one is in use.
  const camBtn = tool('Switch camera', '', () => emit('switchCamera'));
  camBtn.hidden = true;
  settings.append(speakBtn, winBtn, othersBtn, ticks, look, strongBtn, replyBtn, rating, preBtn, themeBtn,
    tool('Flip board', 'Put the other colour at the bottom', () => emit('flip')),
    tool('Recalibrate', 'Find and learn the board again', () => emit('recalibrate')),
    tool('Reset', 'Forget this game and wait for a new one', () => emit('reset')), camBtn, cam, licences);

  // Every engine with its one line. The level sits above the list, it belongs to the chosen engine.
  const engineSheet = makeSheet('Engine');
  const levelBox = el('label', 'ch-level');
  const slider = el('input');
  Object.assign(slider, { type: 'range', min: '0', max: '1', step: '0.05' });
  slider.setAttribute('aria-label', 'Level');
  const release = () => { dragging = false; drawLevel(); };
  slider.addEventListener('pointerdown', () => { dragging = true; });
  slider.addEventListener('pointerup', release);
  slider.addEventListener('pointercancel', release);
  slider.addEventListener('input', () => {
    const level = +slider.value;
    state.settings = { ...state.settings, level };
    slider.setAttribute('aria-valuetext', levelText(level));
    emit('setLevel', level);
  });
  levelBox.append(el('span', '', 'Easy to find'), slider, el('span', '', 'Strongest'));
  const engineList = el('div', 'ch-list ch-engines');
  engineList.setAttribute('role', 'group');
  engineList.setAttribute('aria-label', 'Engine');
  engineSheet.append(levelBox, engineList);

  const times = makeSheet('Delay');
  const timesRows = el('div', 'ch-times');
  times.append(timesRows, button('Speed test', 'ch-key', () => emit('openSpeedTest')));

  const picker = makeSheet('', 'ch-picker');
  const grid = el('div', 'ch-grid');
  for (const p of [...'KQRBNPkqrbnp', null]) {
    const b = button(p ? null : 'Empty square', p ? (p < 'a' ? 'w' : 'b') : 'ch-key x', () => choosePiece(p));
    if (p) {
      const c = el('canvas');
      c.width = c.height = 128;
      drawPiece(c.getContext('2d'), p, 128);
      b.append(c);
      b.setAttribute('aria-label', `${p < 'a' ? 'White' : 'Black'} ${NAMES[p.toUpperCase()]}`);
    }
    grid.append(b);
  }
  const turnRow = el('div', 'ch-pair');
  const turnBtns = ['My turn', 'Their turn'].map((label, i) => {
    const b = button(label, 'ch-key', () => setTurn(i === 0));
    turnRow.append(b);
    return b;
  });
  picker.append(grid, turnRow);

  app.append(stage, load, top, panel, scrim, detail, settings, engineSheet, times, picker);
  root.append(app);

  function setTurn(mine) {
    const t = mine === isBlack(state.orientation) ? 'b' : 'w';
    ui.set({ turn: t, turnGuessed: false });
    emit('setTurn', t);
  }
  function openSheet(name) {
    const was = sheet;
    sheet = name;
    show(detail, name === 'moves');
    show(settings, name === 'settings');
    show(engineSheet, name === 'engine');
    show(times, name === 'times');
    show(picker, name === 'picker');
    show(scrim, !!name);
    setClass(app, 'open', !!name);
    if (name !== 'picker' && fixSquare) { fixSquare = null; drawBoard(); drawOverlay(); }
    if (name === 'times') drawTimings();
    placeBoard();   // the small board is drawn only while its sheet is open
    // Leaving the sheet with the moves also leaves the next moves.
    if (was === 'moves' && name !== 'moves' && treeOpen) {
      const m = shownMoves(state).find((x) => x.uci === state.selectedUci);
      if (m) openTree(m, false); else { treeOpen = false; drawTree(); }
    }
  }
  function openPicker(square) {
    fixSquare = square;
    setText(picker.title_, `What is on ${square}?`);
    drawTurn();
    openSheet('picker');
    drawBoard();
    drawOverlay();
  }
  function choosePiece(p) {
    const square = fixSquare;
    openSheet(null);
    if (!square) return;
    if (state.squares) ui.set({ squares: state.squares.filter((s) => s !== square) });
    emit('setPiece', { square, piece: p ? (p < 'a' ? 'w' : 'b') + p.toUpperCase() : null });
  }
  function drawTurn() {
    const mine = myTurn(state);
    // a question mark when the picture did not show who moved last, so the side was only guessed
    setText(turnBtn, (mine ? 'My turn' : 'Their turn') + (state.turnGuessed ? '?' : ''));
    show(turnBtn, !!state.fen);
    turnBtns.forEach((b, i) => { setClass(b, 'on', mine === !i); b.setAttribute('aria-pressed', String(mine === !i)); });
  }

  // The move in focus is the one that is marked on the board and explained. Without a choice it is the best move.
  function focusIndex(moves) {
    const k = state.selectedUci ? moves.findIndex((m) => m.uci === state.selectedUci) : -1;
    return k < 0 ? 0 : k;
  }
  // A tap on another move puts it in focus. A tap on the move in focus opens its next moves, one more closes them.
  function tapMove(i) {
    const moves = shownMoves(state), m = moves[i];
    if (!m) return;
    if (treeOpen || focusIndex(moves) === i) { openTree(m, !treeOpen); return; }
    const uci = i ? m.uci : null;
    ui.set({ selectedUci: uci });
    emit('selectMove', uci);
  }
  // A tap on a tag puts the move of that engine in focus. One more tap goes back to the best move.
  function tapTag(i) {
    const t = otherTags(state)[i];
    if (!t) return;
    const uci = t.same || state.selectedUci === t.uci ? null : t.uci;
    if (state.selectedUci === uci) return;
    ui.set({ selectedUci: uci });
    emit('selectMove', uci);
  }
  function openTree(m, on) {
    treeOpen = on;
    const uci = on ? m.uci : null;
    if (state.selectedUci !== uci) { ui.set({ selectedUci: uci }); emit('selectMove', uci); } else { drawMoves(); drawTree(); }
  }

  // Pinch zoom on iPhone ignores the viewport tag, so stop the gesture itself.
  for (const t of ['gesturestart', 'gesturechange']) root.addEventListener(t, (e) => e.preventDefault(), { passive: false });

  // ---- the marks on the camera picture. One canvas, no layout, no DOM changes. ----
  const octx = over.getContext('2d');
  const quad = new Float64Array(8), sq = new Float64Array(8), hom = new Float64Array(8);
  let ow = 0, oh = 0, unit = 1, dirty = null, H = null;
  // What setOverlay asked for. undefined means "take it from the state".
  const asked = { uci: undefined, orientation: undefined, others: null };

  function sizeOverlay() {
    const r = Math.min(window.devicePixelRatio || 1, 3), w = Math.round(stage.clientWidth * r), h = Math.round(stage.clientHeight * r);
    if (!w || !h || (w === ow && h === oh)) return;
    ow = over.width = w; oh = over.height = h; unit = r;
    dirty = null;
    drawOverlay();
  }
  function trace(q, n) {
    octx.beginPath();
    octx.moveTo(q[0], q[1]);
    for (let i = 1; i < n; i++) octx.lineTo(q[i * 2], q[i * 2 + 1]);
    octx.closePath();
  }
  // A crisp thin line with a fine dark edge, so it reads on a light and on a dark board.
  function outline(color) {
    octx.lineWidth = 4 * unit; octx.strokeStyle = MARK.edge; octx.stroke();
    octx.lineWidth = 2 * unit; octx.strokeStyle = color; octx.stroke();
  }
  function markSquare(name, orientation, c, fill) {
    const s = squareToScreen(name, orientation);
    trace(squareQuad(H, s.sx, s.sy, sq), 4);
    if (fill) { octx.fillStyle = rgba(c, fill); octx.fill(); }
    outline(rgba(c, 1));
  }
  // between draws what lies on the two squares but under the arrow.
  function markMove(uci, orientation, c, thin, between) {
    const m = moveShapes(H, uci, orientation);
    if (!m) return;
    if (!thin) {
      trace(m.from, 4); octx.fillStyle = rgba(c, 0.3); octx.fill(); outline(rgba(c, 1));
      trace(m.to, 4); octx.fillStyle = rgba(c, 0.55); octx.fill(); outline(rgba(c, 1));
    }
    if (between) between();
    if (!m.arrow) return;
    trace(m.arrow, 7);
    octx.lineWidth = 2 * unit; octx.strokeStyle = MARK.edge; octx.stroke();
    octx.fillStyle = rgba(c, thin ? 0.8 : 1); octx.fill();
  }

  // The move of another engine as an arrow in the colour of that engine, thin and a little see-through, with a light tint
  // on its target. When two engines play the same move the one arrow has both colours, one after the other.
  const ends = [0, 0, 0, 0], shaft = new Float64Array(14);
  function markOther(l) {
    project(H, l.x1 / 8, l.y1 / 8, ends, 0);
    project(H, l.x2 / 8, l.y2 / 8, ends, 2);
    squareQuad(H, l.sx, l.sy, sq);
    const c = l.colours, a = l.strong ? 1 : 0.86;
    if (l.alone) { trace(sq, 4); octx.fillStyle = rgba(c[0], l.strong ? 0.42 : 0.3); octx.fill(); }
    const pts = arrowShape(ends[0], ends[1], ends[2], ends[3], quadSize(sq), shaft, l.strong ? STRONG_ARROW : OTHER_ARROW);
    if (!pts) return;
    let paint = rgba(c[0], a);
    if (c.length > 1) {
      paint = octx.createLinearGradient((pts[0] + pts[12]) / 2, (pts[1] + pts[13]) / 2, ends[2], ends[3]);
      c.forEach((x, i) => { paint.addColorStop(i / c.length, rgba(x, a)); paint.addColorStop((i + 1) / c.length, rgba(x, a)); });
    }
    trace(pts, 7);
    octx.lineWidth = 1.5 * unit; octx.strokeStyle = MARK.edge; octx.stroke();
    octx.fillStyle = paint; octx.fill();
  }

  // The move of another engine, much weaker than the main mark: a fine white line around its two squares and one between.
  function markQuiet(uci, orientation) {
    const m = moveShapes(H, uci, orientation);
    if (!m) return;
    const fine = () => {
      octx.lineWidth = 2.5 * unit; octx.strokeStyle = 'rgba(6, 10, 18, .35)'; octx.stroke();
      octx.lineWidth = 1.25 * unit; octx.strokeStyle = rgba(MARK.white, 0.8); octx.stroke();
    };
    trace(m.from, 4); fine();
    trace(m.to, 4); fine();
    if (!m.arrow) return;
    // from the start of the arrow to its tip, without a head
    octx.beginPath();
    octx.moveTo((m.arrow[0] + m.arrow[12]) / 2, (m.arrow[1] + m.arrow[13]) / 2);
    octx.lineTo(m.arrow[6], m.arrow[7]);
    fine();
  }

  // The likely reply of the other side: a thin dashed grey line to its target, which gets a dashed edge. No fill and no
  // head, so it never looks like a move to play.
  function markReply(uci, orientation, edge) {
    const m = moveShapes(H, uci, orientation);
    if (!m || !m.arrow) return;
    const dashed = () => {
      octx.setLineDash([]); octx.lineWidth = 3.5 * unit; octx.strokeStyle = 'rgba(6, 10, 18, .4)'; octx.stroke();
      octx.setLineDash([5 * unit, 4 * unit]); octx.lineWidth = 1.75 * unit; octx.strokeStyle = rgba(MARK.quiet, 1); octx.stroke();
      octx.setLineDash([]);
    };
    octx.beginPath();
    octx.moveTo((m.arrow[0] + m.arrow[12]) / 2, (m.arrow[1] + m.arrow[13]) / 2);
    octx.lineTo(m.arrow[6], m.arrow[7]);
    dashed();
    if (edge) { trace(m.to, 4); dashed(); }
  }

  // A premove: the outline of an arrow in the accent and a thin line around its target. Nothing is filled, so it reads as
  // prepared and not as the move to play now.
  function markPremove(uci, orientation) {
    const m = moveShapes(H, uci, orientation, NEXT_ARROW);
    if (!m || !m.arrow) return;
    const line = (w) => {
      octx.lineWidth = (w + 1.5) * unit; octx.strokeStyle = 'rgba(6, 10, 18, .45)'; octx.stroke();
      octx.lineWidth = w * unit; octx.strokeStyle = rgba(MARK.accent, 1); octx.stroke();
    };
    trace(m.to, 4); line(1.5);
    trace(m.arrow, 7); line(1.75);
  }

  // The bad move: a soft red line around the board and a tint on the square he moved to. It is drawn with the marks,
  // so it stays on the board while the hand moves. When the bot has answered already only the line is left.
  const calm = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  let flashAt = 0, flashRun = 0;
  function markFlash(orientation) {
    const a = flashAlpha(performance.now() - flashAt, calm.matches);
    if (!a || now.stale) return;
    if (fenKey(state.flash.fen) === fenKey(state.fen)) {
      const s = squareToScreen(state.flash.square, orientation);
      trace(squareQuad(H, s.sx, s.sy, sq), 4);
      octx.fillStyle = rgba(MARK.red, 0.42 * a); octx.fill();
    }
    trace(quad, 4);
    octx.lineWidth = 10 * unit; octx.strokeStyle = rgba(MARK.red, 0.28 * a); octx.stroke();
    octx.lineWidth = 3 * unit; octx.strokeStyle = rgba(MARK.red, 0.85 * a); octx.stroke();
  }
  function runFlash() {
    const run = ++flashRun;
    flashAt = performance.now();
    const tick = () => {
      if (run !== flashRun) return;
      const done = !state.flash || performance.now() - flashAt >= FLASH_MS;
      if (done) state.flash = null;
      if (done || !calm.matches) drawOverlay();
      if (!done) requestAnimationFrame(tick);
    };
    if (state.flash) requestAnimationFrame(tick);
  }

  // The move to mark and whether it is the best one. Nothing while the answer is from an older look.
  function markedMove() {
    if (now.full || now.stale || !state.fen) return null;
    const moves = shownMoves(state), k = focusIndex(moves);
    return moves[k] ? { uci: moves[k].uci, best: k === 0, colour: k && colourOf(moves[k].uci) } : null;
  }

  function drawOverlay() {
    if (!ow) return;
    if (dirty) { octx.clearRect(dirty[0], dirty[1], dirty[2], dirty[3]); dirty = null; }
    H = null;
    const c = state.corners, v = state.preview;
    if (!c || c.length !== 4 || !v) return;
    const vw = v.videoWidth || v.width, vh = v.videoHeight || v.height;
    if (!vw || !vh) return;
    // the picture is laid out like object-fit cover
    const s = Math.max(ow / vw, oh / vh), ox = (ow - vw * s) / 2, oy = (oh - vh * s) / 2;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < 4; i++) {
      const x = quad[i * 2] = c[i][0] * s + ox, y = quad[i * 2 + 1] = c[i][1] * s + oy;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    H = homography(quad, hom);
    if (!H) return;
    const pad = 6 * unit;
    dirty = [Math.floor(x0 - pad), Math.floor(y0 - pad), Math.ceil(x1 - x0 + 2 * pad), Math.ceil(y1 - y0 + 2 * pad)];
    octx.lineJoin = 'round';
    const orientation = asked.orientation || state.orientation;
    if (now.full || !state.fen) {
      // no game yet. The board that was found gets a thin frame, so he sees what the app looks at.
      if (state.boardFound || state.phase === 'found') { trace(quad, 4); outline('#fff'); }
      return;
    }
    if (state.flash) markFlash(orientation);
    if (state.phase === 'unsure') for (const name of state.squares || []) markSquare(name, orientation, MARK.white, 0);
    if (fixSquare) markSquare(fixSquare, orientation, MARK.white, 0.3);
    if (asked.others) for (const uci of asked.others) markMove(uci, orientation, MARK.white, true);
    const own = asked.uci === undefined ? markedMove() : asked.uci ? { uci: asked.uci, best: true } : null;
    // the other engines first, so the main mark lies on top. While one of their moves is in focus it stands alone.
    const beside = own && own.best && asked.uci === undefined && arrows.length > 0, plain = state.arrows === 'plain';
    if (beside && plain) for (const a of arrows) if (!a.strong) markQuiet(a.uci, orientation);
    // The likely reply lies under the main mark too. When it takes the piece that just moved, only its line is drawn, on top.
    const next = asked.uci === undefined && !now.stale ? likelyReply(state) : null;
    const takes = next && own && next.uci.slice(2, 4) === own.uci.slice(2, 4);
    if (next && !takes) markReply(next.uci, orientation, true);
    const others = beside ? () => { for (const l of lanesFor(own.uci, orientation)) if (!plain || l.strong) markOther(l); } : null;
    if (own) markMove(own.uci, orientation, own.best ? MARK.accent : own.colour || MARK.white, false, others);
    if (takes) markReply(next.uci, orientation, false);
    const pre = asked.uci === undefined && !now.stale ? premoveOf(state) : null;
    if (pre) markPremove(pre.uci, orientation);
  }

  // A tap on a square in the picture. A doubtful square opens the small picker.
  over.addEventListener('click', (e) => {
    if (!H) return;
    const r = over.getBoundingClientRect();
    const square = squareAt(H, (e.clientX - r.left) * ow / r.width, (e.clientY - r.top) * oh / r.height, asked.orientation || state.orientation);
    if (!square) return;
    emit('tapSquare', square);
    if (state.fen && state.phase === 'unsure') openPicker(square);
  });

  // ---- the small drawn board, one canvas, drawn from scratch each time, and only while it is on the screen ----
  const ctx = canvas.getContext('2d', { alpha: false });
  let size = 0, sprites = {};

  function resize() {
    const px = Math.floor(canvas.clientWidth * Math.min(window.devicePixelRatio || 1, 3) / 8) * 8;
    if (!px || px === size) return;
    size = canvas.width = canvas.height = px;
    sprites = {};
    for (const p of 'KQRBNPkqrbnp') sprite(p);   // now, so the first drawing does not pay for it
    drawBoard();
  }

  // Each piece is drawn once per board size, after that it is a plain image copy.
  function sprite(p) {
    if (sprites[p]) return sprites[p];
    const s = sprites[p] = document.createElement('canvas');
    s.width = s.height = size / 8;
    drawPiece(s.getContext('2d'), p, size / 8);
    return s;
  }

  function drawBase(best, t) {
    const c = size / 8;
    ctx.fillStyle = t.light;
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = t.dark;
    for (let y = 0; y < 8; y++) for (let x = 1 - y % 2; x < 8; x += 2) ctx.fillRect(x * c, y * c, c, c);
    const m = parseUci(best);
    if (m) for (const name of [m.from, m.to]) {
      const s = squareToScreen(name, state.orientation);
      ctx.fillStyle = (s.sx + s.sy) % 2 ? t.darkHit : t.lightHit;
      ctx.fillRect(s.sx * c, s.sy * c, c, c);
    }
    if (canvas.clientWidth >= 240) {   // coordinates only when the board is big enough to read them
      ctx.font = `600 ${Math.round(c * 0.2)}px ${FACE}`;
      ctx.textBaseline = 'alphabetic';
      for (let i = 0; i < 8; i++) {
        ctx.textAlign = 'left';
        ctx.fillStyle = i % 2 ? t.darkInk : t.lightInk;
        ctx.fillText(screenToSquare(0, i, state.orientation)[1], c * 0.07, (i + 0.24) * c);
        ctx.textAlign = 'right';
        ctx.fillStyle = i % 2 ? t.lightInk : t.darkInk;
        ctx.fillText(screenToSquare(i, 7, state.orientation)[0], (i + 0.93) * c, 7.93 * c);
      }
    }
    fenToScreen(state.fen, state.orientation).forEach((p, i) => { if (p) ctx.drawImage(sprite(p), (i % 8) * c, (i >> 3) * c); });
  }

  // A thin frame inside a square, with a fine edge so it reads on both square colours.
  function frameSquare(name, t, c, filled) {
    const s = squareToScreen(name, state.orientation), w = Math.max(2, Math.round(c * 0.055));
    if (filled) { ctx.globalAlpha = 0.22; ctx.fillStyle = t.mark; ctx.fillRect(s.sx * c, s.sy * c, c, c); ctx.globalAlpha = 1; }
    ctx.lineJoin = 'miter';
    for (const [col, k] of [[t.edge, 1.6], [t.mark, 1]]) {
      ctx.lineWidth = w * k;
      ctx.strokeStyle = col;
      ctx.strokeRect(s.sx * c + w, s.sy * c + w, c - 2 * w, c - 2 * w);
    }
  }

  // An arrow is one flat shape. A fine edge keeps it apart from a square of a similar tone.
  function arrow(uci, color, width, c, t) {
    const pts = arrowPoints(uci, state.orientation, c, width, 0.36);
    if (!pts) return;
    ctx.beginPath();
    pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.lineWidth = c * 0.035;
    ctx.strokeStyle = t.edge;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fill();
  }

  // The best move is the accent arrow. The others are thin and grey, the one in focus is the thick one.
  let boardOn = false;
  function drawBoard() {
    if (!size || !boardOn) return;   // nothing to draw while the board is not on the screen
    const moves = shownMoves(state), c = size / 8, k = focusIndex(moves), t = BOARD[state.theme === 'light' ? 'light' : 'dark'];
    drawBase(moves[0] ? moves[0].uci : '', t);
    ctx.lineJoin = 'round';
    for (let i = moves.length - 1; i > 0; i--) if (i !== k) arrow(moves[i].uci, t.others[i - 1], 0.075, c, t);
    if (moves[0]) arrow(moves[0].uci, t.accent, k ? 0.1 : 0.17, c, t);
    if (k && moves[k]) arrow(moves[k].uci, t.focus, 0.15, c, t);   // the arrow in focus last, so nothing covers it
    const next = likelyReply(state), line = next && arrowPoints(next.uci, state.orientation, c, 0.05, 0.36);
    if (line) {
      ctx.beginPath(); ctx.moveTo((line[0][0] + line[6][0]) / 2, (line[0][1] + line[6][1]) / 2); ctx.lineTo(line[3][0], line[3][1]);
      ctx.setLineDash([c * 0.12, c * 0.09]); ctx.lineWidth = Math.max(1, c * 0.05); ctx.strokeStyle = t.focus; ctx.stroke(); ctx.setLineDash([]);
    }
    const pre = premoveOf(state), shape = pre && arrowPoints(pre.uci, state.orientation, c, 0.16, 0.36);
    if (shape) {
      ctx.beginPath(); shape.forEach(([x, y], n) => (n ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath();
      ctx.lineWidth = Math.max(1, c * 0.045); ctx.strokeStyle = t.accent; ctx.stroke();
    }
    if (state.phase === 'unsure') for (const name of state.squares || []) frameSquare(name, t, c, false);
    if (fixSquare) frameSquare(fixSquare, t, c, true);
  }

  canvas.addEventListener('click', (e) => {
    const r = canvas.getBoundingClientRect();
    const at = (v, len) => Math.max(0, Math.min(7, Math.floor(v / len * 8)));
    const square = screenToSquare(at(e.clientX - r.left, r.width), at(e.clientY - r.top, r.height), state.orientation);
    emit('tapSquare', square);
    if (state.fen) { if (fixSquare === square) openSheet(null); else openPicker(square); }
  });

  // ---- the strip and the sheet with the moves ----
  function drawMoves() {
    const moves = shownMoves(state), k = focusIndex(moves);
    rows.forEach((r, i) => {
      const m = moves[i];
      show(r.b, !!m);
      if (!m) return;
      const score = formatScore(m), words = score.length > 5;   // "mate in 3" goes to the line of words
      setText(r.san, m.san || m.uci);
      setText(r.score, words ? '' : score);
      setText(r.sub, words ? score : '');
      setText(r.why, m.reason || '');
      const n = m.agree ? m.agree.length : 0;
      setText(r.agree, n > 1 ? String(n) : '');
      setClass(r.b, 'sel', i === k);
      const on = i === k && (i > 0 || treeOpen);
      if (r.on !== on) { r.on = on; r.b.classList.toggle('on', on); }
      const open = treeOpen && i === k;
      if (r.open !== open) { r.open = open; r.b.setAttribute('aria-expanded', String(open)); }
    });
    if (list.dataset.n !== String(moves.length)) list.dataset.n = String(moves.length);
    // The strip holds the move in focus, or a few words while there is none.
    const m = moves[k];
    setText(wait, waitingText(state));
    setClass(strip, 'waiting', !m);
    setClass(strip, 'best', !!m && k === 0);
    setText(stripSan, m ? m.san || m.uci : '');
    setText(stripWhy, (m && m.reason) || '');
    setText(stripScore, m ? formatScore(m) : '');
    const n = m && m.agree ? m.agree.length : 0;
    setText(stripAgree, n > 1 ? String(n) : '');
    if (strip.disabled !== !m) strip.disabled = !m;
    show(explain, !!m);
    setText(explainText, (m && m.explain) || '');
    show(nextBtn, !!m);
    drawReply();
    if (!m && sheet === 'moves') openSheet(null);
  }
  function drawReply() {
    const words = replyText(state), room = !!state.replyOn || !!state.premoveOn;
    show(stripNext, room);
    show(explainNext, !!state.replyOn && !treeOpen);
    setText(stripReply, words);
    setText(stripPre, premoveText(state));
    setText(explainNext, words && words[0].toUpperCase() + words.slice(1));
    setClass(strip, 'two', room);
  }

  // The tags on the strip. A move that is the same as the best one gets a small tick in place of its name.
  let arrows = [];     // the moves that differ, each once, for the marks on the board
  let lanes = null, laneKey = '';
  function readOthers() { arrows = otherArrows(state); lanes = null; }
  // The arrows with their place on the board. Kept until the moves change, a camera frame only projects them.
  function lanesFor(main, orientation) {
    const key = `${main} ${orientation} ${state.arrows}`;
    if (lanes && laneKey === key) return lanes;
    laneKey = key;
    const by = new Map(arrows.map((a) => [a.uci, a])), plain = state.arrows === 'plain';
    lanes = arrowLanes(main, arrows.filter((a) => !plain || a.strong).map((a) => a.uci), orientation);
    for (const l of lanes) {
      const a = by.get(l.uci);
      l.strong = a.strong;
      l.colours = plain ? [MARK.white] : a.ids.map((id) => rgbOf(engineColour(id)));
    }
    lanes.sort((a, b) => a.strong - b.strong);       // the stronger one on top of the others
    return lanes;
  }
  // The colour of a move in focus that came from another engine, null for one of the picked engine's own.
  function colourOf(uci) {
    const a = state.arrows === 'plain' ? null : arrows.find((x) => x.uci === uci);
    return a ? rgbOf(engineColour(a.ids[0])) : null;
  }
  function drawOthers() {
    const list = otherTags(state);
    show(others, list.length > 0 && !now.full);
    setClass(panel, 'tagged', list.length > 0 && !now.full);
    setClass(others, 'tight', list.length > 2 && (state.arrows !== 'plain' || list.some((o) => o.strong)));
    tags.forEach((t, i) => {
      const o = list[i];
      show(t.b, !!o);
      if (!o) return;
      setText(t.name, o.name);
      setText(t.san, o.same ? '' : o.san || o.uci);
      setText(t.more, o.strong ? 'stronger' : '');
      // the dot has the colour of the arrow. An engine that agrees has no arrow, so it has no dot either
      const colour = o.same || state.arrows === 'plain' ? '' : engineColour(o.id);
      show(t.dot, !!colour);
      if (t.colour !== colour) { t.colour = colour; t.dot.style.background = colour; }
      setClass(t.b, 'same', o.same);
      const on = !o.same && state.selectedUci === o.uci;
      setClass(t.b, 'on', on);
      t.b.setAttribute('aria-pressed', String(on));
      t.b.setAttribute('aria-label', o.same ? `${o.name} plays the same move` : `${o.name} plays ${o.san || o.uci}${o.strong ? ', a stronger move' : ''}`);
    });
  }
  function drawRating() {
    setLever(replyBtn, !!state.replyOn);
    setLever(preBtn, !!state.premoveOn);
    show(rating, !!state.replyOn);
    if (+ratingIn.value !== state.oppRating) ratingIn.value = String(state.oppRating);
    setText(ratingNo, String(state.oppRating));
  }
  let ticksKey = '';
  function drawTicks() {
    setLever(othersBtn, !!state.othersOn);
    setLever(strongBtn, !!state.strongerOn);
    show(ticks, !!state.othersOn);
    show(look, !!state.othersOn);
    for (const l of looks) { setClass(l.b, 'on', state.arrows === l.id); l.b.setAttribute('aria-pressed', String(state.arrows === l.id)); }
    if (!state.othersOn) return;
    const list = (state.engines || []).filter((e) => e.id !== state.settings.engineId), key = list.map((e) => `${e.id}=${e.short || e.name}`).join('|');
    if (key !== ticksKey) {
      ticksKey = key;
      ticks.textContent = '';
      for (const e of list) {
        const b = button(e.short || e.name, 'ch-tick', () => {
          const has = state.othersPick.includes(e.id);
          if (!has && state.othersPick.length >= MAX_OTHERS) return;
          const pick = has ? state.othersPick.filter((id) => id !== e.id) : [...state.othersPick, e.id];
          ui.set({ othersPick: pick });
          emit('setOthers', pick);
        });
        b.dataset.id = e.id;
        ticks.append(b);
      }
    }
    const full = state.othersPick.length >= MAX_OTHERS;
    for (const b of ticks.children) {
      const on = state.othersPick.includes(b.dataset.id);
      setClass(b, 'on', on);
      b.setAttribute('aria-pressed', String(on));
      if (b.disabled !== (full && !on)) b.disabled = full && !on;
    }
  }

  function say() {
    const m = currentMoves(state)[0], key = m ? `${fenKey(state.fen)} ${m.uci}` : '';
    if (!key || key === spoken) return;
    spoken = key;
    speaker.say(m.san);
  }

  function replies(items) {
    const ul = el('ul');
    for (const r of items) {
      const li = el('li'), line = el('div', 'ln');
      const bot = el('span', 'bot', r.san || r.uci);
      if (Number.isFinite(r.p)) bot.append(el('small', '', `${Math.round(r.p * 100)}%`));
      line.append(bot);
      if (r.answer) {
        line.append(el('b', 'me', r.answer.san || r.answer.uci), el('span', 'sc', formatScore(r.answer) || formatScore(r)));
      }
      li.append(line);
      if (r.next && r.next.length) li.append(replies(r.next));
      ul.append(li);
    }
    return ul;
  }
  let treeKey = null, treeObj = null;
  function drawTree() {
    const m = treeOpen ? shownMoves(state).find((x) => x.uci === state.selectedUci) : null;
    if (!m) treeOpen = false;
    show(tree, !!m);
    setClass(detail, 'reading', !!m);
    setText(nextBtn, m ? 'Back to the moves' : 'Next moves');
    if (!m) return;
    const t = state.lineTree && state.lineTree.uci === m.uci ? state.lineTree : null;
    if (treeKey === m.uci && treeObj === t) return;
    treeKey = m.uci; treeObj = t;
    tree.textContent = '';
    tree.scrollTop = 0;
    if (!t) tree.append(el('p', '', 'Working out the next moves'));
    else if (!t.replies || !t.replies.length) tree.append(el('p', '', 'There is no reply.'));
    else {
      const head = el('div', 'ln hd');
      head.append(el('span', 'bot', 'If they play'), el('span', 'me', 'I play'), el('span', 'sc', 'Score'));
      tree.append(head, replies(t.replies));
    }
  }

  let engineKey = '';
  function drawEngines() {
    const items = state.engines || [], key = items.map((e) => `${e.id}=${e.name}=${e.note || ''}=${e.license || ''}`).join('|');
    if (key !== engineKey) {
      engineKey = key;
      engineList.textContent = '';
      for (const e of items) {
        const t = button('', 'ch-tool', () => {
          openSheet(null);
          ui.set({ settings: { engineId: e.id } });
          emit('pickEngine', e.id);
        });
        t.append(el('b', '', e.name), el('span'));
        t.dataset.id = e.id;
        engineList.append(t);
      }
      licences.textContent = '';
      for (const g of licenceGroups(items)) licences.append(el('p', '', licenceLine(g)));
    }
    // Only classes and words change here, so a loading message that ticks does not rebuild the rows.
    const byId = new Map(items.map((e) => [e.id, e]));
    for (const b of engineList.children) {
      const e = byId.get(b.dataset.id), on = b.dataset.id === state.settings.engineId;
      setClass(b, 'on', on);
      b.setAttribute('aria-pressed', String(on));
      setClass(b, 'busy', e.state === 'loading');
      setClass(b, 'bad', e.state === 'failed');
      setText(b.lastChild, engineAbout(e, true));
    }
    const chosen = byId.get(state.settings.engineId);
    setText(engineBtn, chosen ? chosen.name : 'Engine');
    setClass(engineBtn, 'busy', !!chosen && chosen.state === 'loading');
    setClass(engineBtn, 'bad', !!chosen && chosen.state === 'failed');
    drawLevel();
  }
  function drawLevel() {
    const e = (state.engines || []).find((x) => x.id === state.settings.engineId);
    show(levelBox, !!(e && e.hasLevels));
    const v = Number.isFinite(state.settings.level) ? state.settings.level : 1;
    if (!dragging && +slider.value !== v) slider.value = String(v);
    slider.setAttribute('aria-valuetext', levelText(v));
  }

  function drawTimings() {
    const t = state.timings;
    const d = formatDelay(t && t.total);
    setText(delay, d ? `Delay ${d}` : 'Delay');
    if (sheet !== 'times') return;
    timesRows.textContent = '';
    const items = timingRows(t);
    if (!items.length) timesRows.append(el('p', '', 'The numbers show up after their first move.'));
    for (const [n, v] of items) {
      const d = el('div');
      d.append(el('span', '', n), el('b', '', v));
      timesRows.append(d);
    }
  }

  function drawStatus() {
    now = view(state);
    setClass(app, 'intro', now.picture === 'hero');   // no camera yet, the words stand alone on a clean page
    setClass(panel, 'full', now.full);
    setClass(app, 'stale', !!now.stale);
    show(note, !!now.title);
    setText(noteTitle, now.title);
    setText(noteHint, now.hint);
    show(noteHint, !!now.hint);
    show(noteBtn, !!now.action);
    if (now.action) { setText(noteBtn, now.action.label); setClass(noteBtn, 'quiet', /^(recalibrate|readNow|findBoard)$/.test(now.action.event)); }
    if (note.dataset.tone !== now.tone) note.dataset.tone = now.tone;
    show(strip, !now.full && !!state.fen);
    if (now.full && sheet === 'moves') openSheet(null);
    setText(cam, state.offlineReady ? 'This app works without internet now.' : 'Keep this page open until the first loading is done.');
    show(offline, now.full && !!state.offlineReady && !loadingView(state.loading));
    placeBoard();
  }

  // The drawn board is on the screen in the sheet with the moves. Without a camera picture it also
  // stands in for the picture, so a game can still be followed.
  function placeBoard() {
    const big = !state.preview && !!state.fen && now.picture !== 'hero', home = big ? stage : check;
    if (boardBox.parentNode !== home) home.prepend(boardBox);
    setClass(app, 'drawn', big);
    const on = big || sheet === 'moves';
    if (on !== boardOn) { boardOn = on; if (on) { resize(); drawBoard(); } }
  }

  function drawPreview() {
    const v = state.preview;
    for (const n of [...stage.children]) if (n !== over && n !== win && n !== boardBox && n !== v) n.remove();
    if (v && v.parentNode !== stage) stage.prepend(v);
  }

  function drawLoading() {
    const l = loadingView(state.loading);
    show(load, !!l);
    if (!l) return;
    setText(loadText, l.text);
    setClass(load, 'failed', l.failed);
    loadFill.style.width = `${(l.part * 100).toFixed(1)}%`;
  }

  function drawSpeak() {
    speaker.setEnabled(!!state.speak);
    show(speakBtn, speaker.supported);
    setLever(speakBtn, !!state.speak);
  }

  let share = -1;
  function drawWin() {
    const p = winShare(state.score), black = isBlack(state.orientation), turned = win.classList.contains('black') !== black;
    if (turned) { win.classList.toggle('black', black); win.classList.add('turned'); }
    show(win, state.winBar && p != null && !!state.fen && !now.full);
    if (p != null && p !== share) { share = p; winFill.style.transform = `scaleY(${p.toFixed(3)})`; }
    if (turned) { winFill.getBoundingClientRect(); win.classList.remove('turned'); }     // in place at once, then it glides again
    setLever(winBtn, state.winBar);
  }

  // The page colour belongs to the theme too, so the browser bars match the screen.
  function drawTheme() {
    const theme = state.theme === 'light' ? 'light' : 'dark', html = document.documentElement;
    if (html.dataset.theme !== theme) { html.dataset.theme = theme; drawBoard(); }
    setLever(themeBtn, theme === 'light');
    for (const [name, value] of [['theme-color', PAGE[theme]], ['color-scheme', theme]]) {
      const meta = document.querySelector(`meta[name="${name}"]`);
      if (meta && meta.content !== value) meta.content = value;
    }
  }

  const ui = {
    set(patch) {
      const has = (...ks) => ks.some((k) => k in patch && patch[k] !== state[k]);
      const settingsIn = 'settings' in patch;
      const position = has('fen', 'suggestion', 'orientation');
      const board = position || has('squares', 'phase', 'selectedUci');
      const othersIn = has('others', 'othersOn', 'arrows', 'stronger', 'strongerOn');
      const replyIn = has('replies', 'replyOn', 'premove', 'premoveOn') || (state.premoveOn && has('phase', 'turnGuessed'));
      const moves = othersIn || has('fen', 'suggestion', 'selectedUci', 'turn', 'orientation');
      const line = moves || has('lineTree');
      const eng = settingsIn || has('engines');
      const tagsIn = moves || eng || othersIn;
      const time = 'timings' in patch;
      const loading = 'loading' in patch;
      const preview = has('preview');
      const status = loading || preview || has('cameraStatus', 'message', 'phase', 'fen', 'boardFound', 'squares', 'gameOver', 'offlineReady', 'reading', 'readProblem');
      const marks = board || moves || replyIn || status || 'corners' in patch;
      const speakIn = has('speak');
      const themeIn = has('theme');
      const guess = has('turnGuessed');
      const winIn = has('score', 'winBar', 'orientation');
      const flashIn = has('flash');
      const moved = has('fen');
      const rateIn = has('replyOn', 'oppRating', 'premoveOn');
      const ticksIn = has('othersOn', 'othersPick', 'arrows', 'strongerOn');
      Object.assign(state, patch, settingsIn ? { settings: { ...state.settings, ...patch.settings } } : null);
      if (board || moves) { asked.uci = undefined; asked.orientation = undefined; asked.others = null; }
      if (tagsIn) readOthers();
      if (moved && sheet === 'picker') openSheet(null);
      if (preview) drawPreview();
      if (status) drawStatus();       // first, the marks and the strip follow what it says
      if (flashIn) runFlash();
      if (marks || flashIn) drawOverlay();       // the mark on the board goes before the words
      if (board || replyIn) drawBoard();
      if (line) drawTree();           // before the moves, it knows whether the next moves are still open
      if (moves) drawMoves(); else if (replyIn) drawReply();
      if (rateIn) drawRating();
      if (tagsIn || status) drawOthers();
      if (eng || ticksIn) drawTicks();
      if (eng) drawEngines();
      if (time) drawTimings();
      if (loading) drawLoading();
      if (winIn || status) drawWin();
      if (speakIn) drawSpeak();
      if (themeIn) drawTheme();
      if ('cameraChoice' in patch) { show(camBtn, !!state.cameraChoice); setText(camBtn.lastChild, state.cameraChoice?.name ?? ''); }
      if (moves || guess) drawTurn();
      if (position && state.speak) say();
    },
    // The fast way to move the marks on the camera picture. See the notes at the top of this file.
    setOverlay(o) {
      if (o) {
        if ('corners' in o) state.corners = o.corners;
        if ('uci' in o) asked.uci = o.uci;
        if ('orientation' in o) asked.orientation = o.orientation;
        if ('others' in o) asked.others = o.others;
      }
      drawOverlay();
    },
    on(name, cb) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(cb);
      return () => listeners.get(name).delete(cb);
    },
  };

  openSheet(null);
  drawStatus(); drawTree(); drawMoves(); drawEngines(); drawTimings(); drawLoading(); drawSpeak(); drawWin(); drawTheme(); drawTurn(); drawOthers(); drawTicks(); drawRating();
  if (window.ResizeObserver) {
    new ResizeObserver(sizeOverlay).observe(stage);
    new ResizeObserver(resize).observe(boardBox);
  } else window.addEventListener('resize', () => { sizeOverlay(); resize(); });
  sizeOverlay();
  resize();
  // The typeface may come in after the first drawing. The small board has letters, draw it once more with them.
  if (document.fonts && document.fonts.load) document.fonts.load(`600 30px ${FACE}`).then(drawBoard).catch(() => {});
  // A video knows its size only after its first frame. Draw the marks again then.
  root.addEventListener('loadedmetadata', drawOverlay, true);
  root.addEventListener('resize', drawOverlay, true);
  return ui;
}
