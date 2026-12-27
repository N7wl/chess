// The phone screen. createUI(root) returns { set, on, showBest, video, ... }, see docs/ui.md.
// Every draw happens inside the call that asked for it. No timers, no animation, no layout reads on the fast path.
import { ARROWS, BOT_ARROW, MY_ARROW, createBoard } from './board.js';
import { fenWithPiece, formatScore, sameFen } from './geometry.js';
import { createSetup } from './setup.js';
import { TEMPLATE } from './template.js';
import { lineRows } from './linetree.js';
import { keepScreenOn } from './wake.js';

const TRACK = { tracking: ['ok', 'Following'], unsure: ['mid', 'Unsure'], lost: ['bad', 'Lost'] };
const STEPS = [['camera', 'Camera'], ['grab', 'Read the picture'], ['diff', 'Compare squares'], ['decide', 'Decide the move'], ['track', 'Compare squares and decide'], ['hop', 'Hand over to the screen'], ['lookup', 'Look up the answer'], ['draw', 'Draw'], ['total', 'Total']];
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const sizeClass = (san) => (san.length > 5 ? 's' : san.length > 4 ? 'm' : 'l');

export function createUI(root) {
  root.classList.add('chess');
  root.innerHTML = TEMPLATE;
  const $ = (s) => root.querySelector(s);
  const $$ = (s) => [...root.querySelectorAll(s)];
  const listeners = {};
  const emit = (name, value) => { for (const cb of listeners[name] || []) cb(value); };

  const state = {
    phase: 'searching', fen: START, orientation: 'white', turn: null, lastMove: null, suggestion: null, selectedUci: null, lineTree: null,
    engines: [], settings: { engineId: null, level: 0.6 }, timings: {}, cameraStatus: 'off', corners: null, videoSize: null, message: '', unsureSquares: null, result: '',
  };
  let view = 'play'; // 'play' | 'line' | 'fix'
  let fixSquare = null;
  let branch = 0; // which bot reply is shown on the board in the line view
  let fast = null; // { uci, san, fen } drawn by showBest and not yet replaced by a full suggestion

  const game = $('.game');
  const setupEl = $('.setup');
  const menu = $('.menu');
  const [dot, track, turnEl, delay] = ['.dot', '.track', '.turn', '.delay'].map($);
  const [playEl, lineEl, fixEl] = ['.play', '.line', '.fix'].map($);
  const slot = (el) => ({ el, san: el.querySelector('.san'), score: el.querySelector('.score'), why: el.querySelector('.why'), agree: el.querySelector('.agree') });
  const best = slot($('.best'));
  // Text nodes are created once and only get a new value, which is the cheapest text change there is.
  const bestSan = best.san.appendChild(document.createTextNode(''));
  const bestScore = best.score.appendChild(document.createTextNode(''));
  const bestWhy = best.why.appendChild(document.createTextNode(''));
  const bestAgree = best.agree.appendChild(document.createTextNode(''));
  const rows = [best, slot($('[data-row="1"]')), slot($('[data-row="2"]'))];
  const chips = $('.chips');
  const levelEl = $('.level');
  const range = $('.level input');
  const notice = $('.notice');

  const text = (el, v) => { if (el.textContent !== v) el.textContent = v; };
  const data = (n, v) => { if (n.data !== v) n.data = v; };
  const cls = (el, v) => { if (el.className !== v) el.className = v; };

  const board = createBoard($('.board'), tapSquare);
  const setup = createSetup(setupEl, emit);

  const turnNow = () => state.turn || (state.fen ? state.fen.split(' ')[1] : 'w');
  const mine = () => turnNow() === (state.orientation === 'black' ? 'b' : 'w');
  const suggestionNow = () => {
    const s = state.suggestion;
    return s && s.moves?.length && (!s.fen || sameFen(s.fen, state.fen)) ? s : null;
  };
  const inSetup = () => !state.phase || state.phase === 'searching';

  // ---- drawing ----

  function drawOverlay() {
    const sel = view === 'fix' ? fixSquare : null;
    const unsure = state.unsureSquares?.length ? state.unsureSquares : null;
    let arrows = [];
    const s = mine() ? suggestionNow() : null;
    if (view === 'line' && s) {
      const move = s.moves.find((m) => m.uci === state.selectedUci);
      const r = move && lineRows(state.fen, move, state.lineTree)[branch];
      arrows = [move, r?.reply, r?.answer].filter(Boolean).map((m, i) => ({ uci: m.uci, style: i === 1 ? BOT_ARROW : i ? MY_ARROW : ARROWS[0], label: String(i + 1) }));
    } else if (fast && mine()) {
      arrows = [{ uci: fast.uci, style: ARROWS[0], label: '1' }];
    } else if (s) {
      arrows = s.moves.slice(0, 3).map((m, i) => ({ uci: m.uci, style: ARROWS[i], label: String(i + 1) }));
    }
    board.setOverlay({ arrows, selected: sel, unsure });
  }

  function drawBar() {
    const [c, label] = TRACK[state.phase] || TRACK.tracking;
    cls(dot, `dot ${c}`);
    text(track, label);
    text(turnEl, state.result ? 'Game over' : mine() ? 'Your turn' : "Bot's turn");
    const t = state.timings.total;
    text(delay, t == null ? '' : `${Math.round(t)} ms`);
    cls(delay, t > 500 ? 'delay slow' : 'delay');
  }

  function drawMoves() {
    const s = suggestionNow();
    if (fast && mine() && !state.result) {
      paintFast(fast.san, fast.score);
      return;
    }
    const waiting = !mine() || !!state.result;
    const list = state.suggestion?.moves || [];
    const live = s && !waiting;
    cls(playEl, live ? 'play' : 'play wait');
    if (live) {
      const m = s.moves[0];
      data(bestSan, m.san);
      cls(best.san, `san ${sizeClass(m.san)}`);
      data(bestScore, formatScore(m));
      data(bestWhy, m.reason || '');
      data(bestAgree, m.agree?.length > 1 ? `${m.agree.length} engines agree` : '');
    } else {
      data(bestSan, state.result || (waiting ? 'Bot is thinking' : 'Working'));
      cls(best.san, 'san words');
      data(bestScore, '');
      data(bestWhy, '');
      data(bestAgree, '');
    }
    // Without a live suggestion the old rows stay readable but grey. A result clears them.
    const rest = live ? s.moves : waiting && !state.result ? list : [];
    for (let i = 1; i < 3; i++) {
      const m = rest[i];
      const r = rows[i];
      cls(r.el, m ? 'row' : 'row none');
      text(r.san, m ? m.san : '');
      text(r.score, formatScore(m));
      text(r.why, m?.reason || '');
      text(r.agree, m?.agree?.length > 1 ? `${m.agree.length} agree` : '');
    }
  }

  function paintFast(san, score) {
    cls(playEl, 'play fast');
    data(bestSan, san);
    cls(best.san, `san ${sizeClass(san)}`);
    data(bestScore, score);
    data(bestWhy, '');
    data(bestAgree, '');
  }

  function drawControls() {
    const { engineId, level } = state.settings;
    const key = `${engineId}|${state.engines.map((e) => `${e.id}:${e.name}:${e.status || ''}`).join()}`;
    if (chips.dataset.key !== key) {
      chips.dataset.key = key;
      chips.replaceChildren(...state.engines.map((e) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip';
        b.dataset.id = e.id;
        b.setAttribute('aria-pressed', String(e.id === engineId));
        b.textContent = e.status === 'loading' ? `${e.name} …` : e.name;
        if (e.status === 'failed') b.classList.add('failed');
        return b;
      }));
    }
    const e = state.engines.find((x) => x.id === engineId);
    const showLevel = !!e && (e.hasLevels ?? e.kind === 'human');
    levelEl.hidden = !showLevel;
    const v = String(Math.round(level * 100));
    if (document.activeElement !== range && range.value !== v) range.value = v;
    range.setAttribute('aria-valuetext', level < 0.34 ? 'easy to find' : level > 0.66 ? 'strongest' : 'middle');
  }

  function drawNotice() {
    let msg = state.message;
    let act = '';
    if (state.phase === 'lost') { msg = msg || "Can't see the board"; act = 'Find board'; } else if (state.phase === 'unsure') { msg = msg || (state.unsureSquares?.length ? 'Tap a red square to fix it' : 'Not sure about the board'); act = 'Fix'; }
    notice.hidden = !msg;
    text(notice.firstElementChild, msg || '');
    notice.lastElementChild.hidden = !act;
    text(notice.lastElementChild, act);
  }

  function drawLine() {
    const s = suggestionNow();
    const move = s?.moves.find((m) => m.uci === state.selectedUci);
    if (!move) return;
    const full = state.lineTree?.uci === move.uci;
    text(lineEl.querySelector('.san'), move.san);
    text(lineEl.querySelector('.score'), formatScore(move));
    const tree = lineEl.querySelector('.tree');
    const list = lineRows(state.fen, move, state.lineTree);
    const el = (tag, c, t) => { const n = document.createElement(tag); n.className = c; n.textContent = t; return n; };
    tree.replaceChildren(...list.map((r, i) => {
      const b = el('button', 'reply', '');
      b.type = 'button';
      b.dataset.i = i;
      b.setAttribute('aria-pressed', String(i === branch));
      const left = el('span', 'bot', r.reply.san);
      if (r.reply.p != null) left.append(el('small', '', `${Math.round(r.reply.p * 100)}%`));
      const right = el('span', 'me', r.answer?.san || '');
      if (r.answer) right.append(el('small', '', formatScore(r.answer) || formatScore(r.reply)));
      const then = el('span', 'then', r.next.length ? 'then ' : '');
      r.next.forEach((m, k) => then.append(el('span', k % 2 ? 'me' : 'bot', m.san)));
      b.append(left, right, then);
      return b;
    }));
    if (!full || !list.length) tree.append(el('p', 'note', full ? 'No reply. The game ends here.' : 'Looking at the other replies'));
  }

  function drawFix() {
    text(fixEl.querySelector('.what'), fixSquare ? `What is on ${fixSquare}?` : 'Tap a square on the board');
    text(fixEl.querySelector('[data-do="turn"]'), mine() ? 'Now your turn' : "Now bot's turn");
    fixEl.classList.toggle('nosq', !fixSquare);
  }

  function drawView() {
    playEl.hidden = view !== 'play';
    lineEl.hidden = view !== 'line';
    fixEl.hidden = view !== 'fix';
    if (view === 'line') drawLine();
    if (view === 'fix') drawFix();
  }

  function drawTimes() {
    if (menu.hidden) return;
    $('.times').replaceChildren(...STEPS.filter(([k]) => state.timings[k] != null).map(([k, name]) => {
      const tr = document.createElement('tr');
      tr.insertCell().textContent = name;
      tr.insertCell().textContent = `${state.timings[k].toFixed(k === 'total' || k === 'camera' ? 0 : 1)} ms`;
      return tr;
    }));
    if (!$('.times').rows.length) $('.times').insertRow().insertCell().textContent = 'No move measured yet.';
  }

  function drawScreen() {
    const s = inSetup();
    game.hidden = s;
    // The camera picture stays in the page as a 2 pixel dot during a game, because phones stop a hidden video.
    setupEl.classList.toggle('away', !s);
    root.classList.toggle('inGame', !s);
  }

  const drawBoard = () => board.setPosition({ fen: state.fen, orientation: state.orientation, lastMove: state.lastMove });

  function setView(v) {
    view = v;
    if (v !== 'line') { state.selectedUci = null; branch = 0; }
    if (v !== 'fix') fixSquare = null;
    drawView();
    drawOverlay();
  }

  // ---- public ----

  /** Merges `p` into the state and draws what changed, all before it returns. */
  function set(p) {
    const has = (...keys) => keys.some((k) => k in p);
    const oldFen = state.fen;
    const wasSetup = inSetup();
    const { settings, timings, ...rest } = p;
    Object.assign(state, rest);
    if (settings) state.settings = { ...state.settings, ...settings };
    if (timings) state.timings = { ...state.timings, ...timings };

    const newFen = 'fen' in p && !sameFen(oldFen, state.fen);
    if (fast) {
      if (newFen && !fast.fen) fast.fen = state.fen;
      if (('suggestion' in p && suggestionNow()) || (fast.fen && !sameFen(fast.fen, state.fen)) || (has('fen', 'turn') && !mine())) fast = null;
    }
    // A move on the board always brings the play view back. The user does not touch the phone in a game.
    if (view === 'line' && (newFen || ('selectedUci' in p && !p.selectedUci) || !suggestionNow())) { view = 'play'; state.selectedUci = null; branch = 0; drawView(); } else if (view !== 'line' && p.selectedUci && suggestionNow() && mine()) { view = 'line'; branch = 0; }

    if (has('phase') && wasSetup !== inSetup()) drawScreen();
    if (inSetup() || wasSetup) setup.update(state);
    if (inSetup()) return;
    const posChanged = has('fen', 'orientation', 'lastMove') || wasSetup;
    if (posChanged) drawBoard();
    if (posChanged || has('suggestion', 'selectedUci', 'lineTree', 'turn', 'unsureSquares')) drawOverlay();
    if (posChanged || has('suggestion', 'turn', 'result')) drawMoves();
    if (posChanged || has('phase', 'turn', 'timings', 'result')) drawBar();
    if (has('phase', 'message', 'unsureSquares') || wasSetup) drawNotice();
    if (has('engines', 'settings') || wasSetup) drawControls();
    if (view !== 'play') drawView();
    if (timings) drawTimes();
  }

  /**
   * Fast path. Draws only the best arrow and the big move text. Returns the script time in ms.
   * `move` (optional) may carry cp or mate for the score, and fen to draw the new position in the same call.
   */
  function showBest(uci, san, move) {
    const t0 = performance.now();
    if (inSetup()) return 0;
    if (move?.fen && move.fen !== state.fen) {
      state.fen = move.fen;
      state.turn = null;
      if ('lastMove' in move) state.lastMove = move.lastMove;
      drawBoard();
      drawBar();
    }
    const score = formatScore(move);
    fast = { uci, san, score, fen: move?.fen || null };
    board.best(uci);
    paintFast(san, score);
    if (view === 'line') { view = 'play'; state.selectedUci = null; branch = 0; drawView(); }
    return performance.now() - t0;
  }

  // ---- touches ----

  function tapSquare(sq) {
    fixSquare = sq;
    if (view === 'line') state.selectedUci = null;
    setViewFix();
    emit('tapSquare', sq);
  }
  function setViewFix() {
    view = 'fix';
    drawView();
    drawOverlay();
  }

  playEl.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (chip) {
      state.settings = { ...state.settings, engineId: chip.dataset.id };
      drawControls();
      emit('pickEngine', chip.dataset.id);
      return;
    }
    if (e.target.closest('.act')) {
      if (state.phase === 'lost') emit('recalibrate');
      else { fixSquare = state.unsureSquares?.[0] || null; setViewFix(); }
      return;
    }
    const row = e.target.closest('[data-row]');
    const m = row && mine() && !state.result && suggestionNow()?.moves[+row.dataset.row];
    if (!m) return;
    fast = null;
    state.selectedUci = m.uci;
    view = 'line';
    branch = 0;
    drawView();
    drawOverlay();
    emit('selectMove', m.uci);
  });
  range.addEventListener('change', () => {
    state.settings = { ...state.settings, level: range.value / 100 };
    range.blur();
    emit('setLevel', state.settings.level);
  });
  lineEl.addEventListener('click', (e) => {
    if (e.target.closest('.back')) { setView('play'); emit('selectMove', null); return; }
    const r = e.target.closest('.reply');
    if (r) { branch = +r.dataset.i; drawLine(); drawOverlay(); }
  });
  function putPiece(piece) {
    if (!fixSquare) return;
    state.fen = fenWithPiece(state.fen, fixSquare, piece);
    drawBoard();
    emit('setPiece', { square: fixSquare, piece });
  }
  fixEl.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.piece) { putPiece(b.dataset.piece); return; }
    if (b.classList.contains('done')) { setView('play'); return; }
    switch (b.dataset.do) {
      case 'empty': putPiece(null); break;
      case 'turn': emit('setTurn', turnNow() === 'w' ? 'b' : 'w'); break;
      case 'flip': emit('flip'); break;
      case 'reset': emit('reset'); break;
      case 'undo': emit('undo'); break;
      default:
    }
  });

  const openMenu = () => { menu.hidden = false; menu.scrollTop = 0; drawTimes(); };
  $('.menuBtn').addEventListener('click', openMenu);
  $('.menu2').addEventListener('click', openMenu);
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('button, a');
    if (!b) return;
    if (b.classList.contains('speed')) { emit('openSpeedTest'); return; }
    menu.hidden = true;
    if (b.dataset.do === 'fix') setViewFix();
    if (b.dataset.do === 'find') emit('recalibrate');
  });

  const ui = {
    set,
    on(name, cb) {
      (listeners[name] ||= new Set()).add(cb);
      return () => listeners[name].delete(cb);
    },
    showBest,
    /** The <video> of the setup screen. Give it the camera stream. It keeps playing during the game. */
    video: setup.video,
    get state() { return state; },
  };
  drawScreen();
  setup.update(state);
  keepScreenOn();
  for (const b of $$('.pc svg')) b.setAttribute('aria-hidden', 'true');
  return ui;
}
