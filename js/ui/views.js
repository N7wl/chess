// What the screen says in each state. Pure, runs in Node.
// view(state) -> { full, tone, title, hint, action: { label, event, payload? } | null, picture, stale }
//   full true   the message is the only part at the bottom of the screen (nothing to play yet)
//   full false  a short message above the strip with the move, or none when title is ''
//   picture     'hero' there is no camera picture yet and the words stand alone on a clean page, otherwise 'camera' or ''
//   stale true  the moves on the screen are from an older look, they are shown dimmed
import { fenKey, isBlack, currentMoves, likelyReply, premoveOf } from './format.js';

const BLOCKED = /denied|blocked/i, BROKEN = /error|fail|missing/i, OFF = /^$|off|stop|idle/i, STARTING = /start|ask|wait/i;

const say = (title, hint = '', action = null, more = {}) => ({ full: false, tone: '', title, hint, action, picture: '', stale: false, ...more });
const act = (label, event, payload) => ({ label, event, payload });

export function cameraState(status) {
  const s = String(status || '');
  if (BLOCKED.test(s)) return 'denied';
  if (BROKEN.test(s)) return 'error';
  if (OFF.test(s)) return 'off';
  return STARTING.test(s) ? 'starting' : 'on';
}

// A look at the board that did not work. code is state.readProblem.
export function problemText(code, msg) {
  if (code === 'unknown-look') {
    return ['I do not know this board yet', 'I have not seen this board style before. Show me the start of a game once and I will remember it.'];
  }
  if (code === 'no-board') return ['I can not see a board', 'Point the phone at the whole board.'];
  return ['I could not read the board', msg || 'Hold the phone still and point it at the whole board.'];
}

export function view(state) {
  const cam = cameraState(state.cameraStatus), msg = state.message || '';
  const inGame = !!state.fen && /^(tracking|unsure|lost|occluded)$/.test(state.phase);

  if (state.gameOver) {
    const r = state.gameOver.result;
    return say(r === 'win' ? 'You won' : r === 'loss' ? 'Your opponent won' : r === 'draw' ? 'It is a draw' : 'Game over',
      state.gameOver.reason || 'Start a new game on your laptop, then tap New game.', act('New game', 'reset'), { full: true, tone: 'good' });
  }
  if (cam === 'denied') {
    return say('The camera is blocked', 'Allow the camera for this page in your browser settings. Then tap Try again.',
      act('Try again', 'startCamera'), { full: true, tone: 'bad', picture: inGame ? '' : 'hero' });
  }
  if (cam === 'error') {
    return say('The camera did not start', msg || 'Close other apps that use the camera. Then tap Try again.',
      act('Try again', 'startCamera'), { full: !inGame, tone: 'bad', picture: inGame ? '' : 'hero', stale: inGame });
  }
  if (inGame) {
    // An empty status is allowed here, the tracker can only follow a game when pictures arrive.
    if (cam === 'off' && state.cameraStatus) {
      return say('The camera stopped', 'Start it again to keep following the game.', act('Start camera', 'startCamera'), { tone: 'bad', stale: true });
    }
    if (state.reading) return say('Reading the board', 'Hold still for a moment.', null, { stale: true });
    if (state.readProblem) {
      const [title, hint] = problemText(state.readProblem, msg);
      return say(title, hint, act('Read again', 'readNow'), { tone: 'warn', picture: 'camera', stale: true });
    }
    if (state.phase === 'unsure') {
      const sq = (state.squares || [])[0];
      return sq
        ? say(state.squares.length > 1 ? 'Check these squares' : `Check ${sq}`, 'I am not sure what is there.', act('Fix it', 'fix', sq), { tone: 'warn' })
        : say('Something does not match', 'Tap the wrong square to fix it.', null, { tone: 'warn' });
    }
    if (state.phase === 'lost') {
      return say('The board is gone', 'Point at the whole board.', act('Find it', 'findBoard'), { picture: 'camera', stale: true });
    }
    return msg ? say(msg, '', null, { tone: 'warn' }) : say('');
  }
  if (cam === 'off') {
    return say('Chess Helper', 'Point your phone at a chess board and see the moves you could play.',
      act('Start camera', 'startCamera'), { full: true, picture: 'hero' });
  }
  if (cam === 'starting') {
    return say('Starting the camera', 'Tap Allow if your phone asks.', null, { full: true, picture: 'hero' });
  }
  if (state.reading) {
    return say('Reading the board', 'Hold still for a moment.', null, { full: true, picture: 'camera' });
  }
  if (state.readProblem) {
    const [title, hint] = problemText(state.readProblem, msg);
    return say(title, hint, act('Read again', 'readNow'), { full: true, tone: 'warn', picture: 'camera' });
  }
  if (state.boardFound || state.phase === 'found') {
    return say('Board found', 'Hold still for a moment. I am reading the pieces.',
      act('Search again', 'recalibrate'), { full: true, tone: 'good', picture: 'camera' });
  }
  return say('Point at the board', msg || 'I read it as soon as I see all of it.', null, { full: true, picture: 'camera' });
}

// Whose turn the screen believes it is. True when it is the side at the bottom of the board.
export function myTurn(state) {
  const turn = state.turn || fenKey(state.fen).split(' ')[1];
  return (turn === 'b') === isBlack(state.orientation);
}

// Text in the strip when there is no move to show.
export function waitingText(state) {
  if (currentMoves(state).length || !state.fen) return '';
  return myTurn(state) ? 'Finding your move' : 'Waiting for their move';
}

// The quiet words about the likely reply, under the move or under the waiting words. Empty while there is none.
export function replyText(state) {
  const r = likelyReply(state);
  if (!r) return '';
  if (premoveOf(state)) return `likely ${r.san}`;      // the two share one line
  return r.after ? `likely reply ${r.san}` : `they will likely play ${r.san}`;
}

// The words for a move that he can enter now. Empty most of the time.
export function premoveText(state) {
  const p = premoveOf(state);
  return p ? `premove ${p.san}` : '';
}

// loading: { done, total } in bytes or files, or { progress: 0..1 }, plus { error: true } when it failed.
export function loadingView(l) {
  if (!l) return null;
  if (l.error) return { failed: true, part: 0, text: 'The move finder did not load' };
  const part = Math.max(0, Math.min(1, Number.isFinite(l.progress) ? l.progress : l.total > 0 ? l.done / l.total : 0));
  if (part >= 1 && !l.warming) return null;
  const mb = (n) => Math.round(n / 1e6);
  const size = l.total >= 1e6 ? `${mb(l.done || 0)} of ${mb(l.total)} MB` : `${Math.floor(part * 100)}%`;
  return { failed: false, part, text: part >= 1 ? 'Getting the move finder ready' : `Loading the move finder ${size}` };
}

// The one line about an engine. short is for the list in Settings, where the name stands right above it.
export function engineAbout(e, short = false) {
  if (!e) return '';
  if (e.state === 'loading') {
    const size = e.loadText ? `, ${e.loadText}` : '';
    return short ? `Loading${size}` : `Loading ${e.name}${size}. Stockfish picks until it is ready.`;
  }
  if (e.state === 'failed') return short ? 'Did not load. Tap to try again.' : `${e.name} did not load. Tap it to try again.`;
  return e.note || '';
}

// The licence lines in Settings, one group for each licence and source. { names, license, source }
export function licenceGroups(engines) {
  const groups = new Map();
  for (const e of engines || []) {
    if (!e.license) continue;
    const key = `${e.license}|${e.source || ''}`;
    if (!groups.has(key)) groups.set(key, { names: [], license: e.license, source: e.source || '' });
    groups.get(key).names.push(e.name);
  }
  return [...groups.values()];
}
// The same as words for the screen, without the address prefix.
export function licenceLine(g) {
  const where = g.source ? ` Source ${g.source.replace(/^https?:\/\//, '')}` : '';
  return `${g.names.join(', ')}. Licence ${g.license}.${where}`;
}

// The small licence line as one text (kept for other callers). Engines with the same licence and source share one sentence.
export function licenceText(engines) {
  const groups = new Map();
  for (const e of engines || []) {
    if (!e.license) continue;
    const key = `${e.license}|${e.source || ''}`;
    if (!groups.has(key)) groups.set(key, { names: [], license: e.license, source: e.source || '' });
    groups.get(key).names.push(e.name);
  }
  return [...groups.values()].map((g) => `${g.names.join(', ')}: ${g.license}${g.source ? `, source ${g.source}` : ''}.`).join(' ');
}
