// Pure helpers for the phone screen. No DOM, runs in Node.
import { MAX_OTHERS } from '../engine/registry.js';

const EMPTY = new Array(64).fill(null);

// {cp, mate} from the user's point of view -> "+0.8", "-1.2", "0.0", "mate in 2", "mated in 3"
export function formatScore(s) {
  if (!s) return '';
  if (Number.isFinite(s.mate)) {
    if (s.mate === 0) return 'mate';
    return s.mate > 0 ? `mate in ${s.mate}` : `mated in ${-s.mate}`;
  }
  if (!Number.isFinite(s.cp)) return '';
  const t = (Math.abs(s.cp) / 100).toFixed(1);
  return t === '0.0' ? '0.0' : (s.cp > 0 ? '+' : '-') + t;
}

export function formatMs(ms) {
  if (!Number.isFinite(ms)) return '';
  return ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`;
}

// The small delay number, always in seconds. 82 -> "0.08 s"
export function formatDelay(ms) {
  return Number.isFinite(ms) ? `${Math.max(0.01, ms / 1000).toFixed(2)} s` : '';
}

export function parseUci(uci) {
  const m = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/.exec(uci || '');
  return m ? { from: m[1], to: m[2], promotion: m[3] || null } : null;
}

// Square name <-> screen square, sx and sy 0..7 from the top left.
export function squareToScreen(sq, orientation = 'white') {
  const f = sq.charCodeAt(0) - 97, r = +sq[1];
  return isBlack(orientation) ? { sx: 7 - f, sy: r - 1 } : { sx: f, sy: 8 - r };
}
export function screenToSquare(sx, sy, orientation = 'white') {
  const b = isBlack(orientation);
  return String.fromCharCode(97 + (b ? 7 - sx : sx)) + (b ? sy + 1 : 8 - sy);
}
export function isBlack(o) { return o === 'black' || o === 'b'; }

// FEN -> 64 entries in screen order (row by row from the top), a FEN letter or null.
export function fenToScreen(fen, orientation = 'white') {
  if (!fen) return EMPTY;
  const out = [];
  for (const c of fen.split(' ')[0]) {
    if (c === '/') continue;
    if (c >= '1' && c <= '8') for (let i = 0; i < +c; i++) out.push(null);
    else out.push(c);
  }
  if (out.length !== 64) return EMPTY;
  return isBlack(orientation) ? out.reverse() : out;
}

// Pieces plus side to move. Used to drop a suggestion made for another position.
export function fenKey(fen) { return fen ? fen.split(' ', 2).join(' ') : ''; }

// The moves to show, or none when the suggestion is for an older position.
export function currentMoves(state) {
  const s = state.suggestion;
  if (!s || !s.moves) return [];
  if (s.fen && state.fen && fenKey(s.fen) !== fenKey(state.fen)) return [];
  return s.moves.slice(0, 3);
}

// The moves of the other engines as tags: { ...move, name, same }. same means it is the best move of the picked one.
// None while the switch is off or while there is no move to compare with. A clearly stronger move of Stockfish
// (strong true) comes with the switch off too. It takes the place of Stockfish's own tag. There are never more than
// MAX_OTHERS tags, so when Stockfish does not take part it stands in for one that agrees, or else for the last one.
export function otherTags(state) {
  const best = currentMoves(state)[0], strong = strongerMove(state);
  if (!best || !(strong || (state.othersOn && state.others))) return [];
  const names = new Map((state.engines || []).map((e) => [e.id, e.short || e.name]));
  const list = state.othersOn && state.others ? state.others.filter((o) => o.id !== state.settings.engineId).slice(0, MAX_OTHERS) : [];
  if (strong) {
    const own = list.findIndex((o) => o.id === strong.id);
    if (own >= 0) list[own] = strong;
    else {
      if (list.length >= MAX_OTHERS) { const same = list.findLastIndex((o) => o.uci === best.uci); list.splice(same < 0 ? list.length - 1 : same, 1); }
      list.unshift(strong);
    }
  }
  return list.map((o) => ({ ...o, name: names.get(o.id) || o.id, same: o.uci === best.uci, strong: o === strong }));
}
// Stockfish's move while it is clearly better than the marked one, or null.
export function strongerMove(state) {
  const s = state.strongerOn ? state.stronger : null, best = s && currentMoves(state)[0];
  return best && s.uci !== best.uci && state.settings.engineId !== 'stockfish' ? s : null;
}
// What the tags put on the board: each move that differs from the best one once, with every engine that would play it.
export function otherArrows(state) {
  const out = new Map();
  for (const t of otherTags(state)) {
    if (t.same) continue;
    const a = out.get(t.uci) || { uci: t.uci, ids: [], strong: false };
    a.ids.push(t.id);
    if (t.strong) a.strong = true;
    out.set(t.uci, a);
  }
  return [...out.values()];
}
// The rows of the sheet: the moves, and the move of another engine when that one is in focus.
export function shownMoves(state) {
  const moves = currentMoves(state), uci = state.selectedUci;
  if (!uci || moves.some((m) => m.uci === uci)) return moves;
  const other = otherTags(state).find((o) => o.uci === uci);
  return other ? [...moves, other] : moves;
}

// The likely reply of the other side to the move in focus, or the move it will most likely play now when it is to move.
// { after, uci, san } or null while the switch is off or nothing is known.
export function likelyReply(state) {
  if (!state.replyOn || !state.replies || !state.fen) return null;
  const moves = shownMoves(state), focus = moves.find((m) => m.uci === state.selectedUci) || moves[0];
  return state.replies.find((r) => (focus ? r.after === focus.uci : !r.after)) || null;
}

// The move he can enter while the other side still thinks, or null. Never on his own turn, and never while the board or
// the side to move is in doubt.
export function premoveOf(state) {
  if (!state.premoveOn || !state.premove || !state.fen || state.turnGuessed || state.phase === 'unsure' || currentMoves(state).length) return null;
  const turn = state.turn || fenKey(state.fen).split(' ')[1];
  return (turn === 'b') === isBlack(state.orientation) ? null : state.premove;
}

// Arrow outline as 7 points. Tail starts a little off the from-square centre, tip is at the to-square centre.
// cell is the square size in pixels, width the shaft width and tail the gap at the start, both as a part of a square.
export function arrowPoints(uci, orientation, cell, width = 0.2, tail = 0.25) {
  const m = parseUci(uci);
  if (!m) return null;
  const a = squareToScreen(m.from, orientation), b = squareToScreen(m.to, orientation);
  const x1 = (a.sx + 0.5) * cell, y1 = (a.sy + 0.5) * cell;
  const x2 = (b.sx + 0.5) * cell, y2 = (b.sy + 0.5) * cell;
  const len = Math.hypot(x2 - x1, y2 - y1);
  if (!len) return null;
  const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
  const w = width * cell / 2, hw = w * 2.3, hl = Math.min(w * 4, len * 0.6), t = Math.min(cell * tail, len - hl - cell * 0.1);
  const p = (d, s) => [x1 + ux * d - uy * s, y1 + uy * d + ux * s];
  return [p(t, w), p(len - hl, w), p(len - hl, hw), p(len, 0), p(len - hl, -hw), p(len - hl, -w), p(t, -w)];
}

export function levelText(level) {
  const v = Number.isFinite(level) ? level : 1;
  if (v < 0.2) return 'easy to find';
  if (v < 0.4) return 'fairly easy';
  if (v < 0.6) return 'medium';
  if (v < 0.85) return 'strong';
  return 'strongest';
}

const STEPS = [['camera', 'Camera'], ['grab', 'Take picture'], ['diff', 'Compare squares'], ['decide', 'Read their move'], ['lookup', 'Look up my move'], ['draw', 'Draw'], ['total', 'Total']];
export function timingRows(t) {
  return t ? STEPS.filter(([k]) => Number.isFinite(t[k])).map(([k, n]) => [n, formatMs(t[k])]) : [];
}

// How much of the winning bar belongs to the side at the bottom, 0 to 1. score is { cp } or { mate } from that side.
// A pawn is worth a lot near an even game and little when it is won anyway. The ends never fill completely.
export function winShare(score) {
  if (!score) return null;
  if (Number.isFinite(score.mate)) return score.mate > 0 ? 0.97 : 0.03;
  if (!Number.isFinite(score.cp)) return null;
  return Math.max(0.03, Math.min(0.97, 1 / (1 + Math.exp(-0.0037 * score.cp))));
}

// The strength of the red flash after ms, 0 to 1. It comes fast, stays a moment and goes softly. still is for people
// who asked for less motion: the same mark at one strength for the same time.
export const FLASH_MS = 750;
export function flashAlpha(ms, still = false) {
  if (!(ms >= 0) || ms >= FLASH_MS) return 0;
  if (still) return 0.8;
  if (ms < 90) return (ms + 16) / 106;
  return ms < 330 ? 1 : 1 - (ms - 330) / (FLASH_MS - 330);
}
