// Tiny engine for an instant first answer while the big engines are still busy.
// Nothing to load, no worker, synchronous.
//
//   search(fen, { depth, timeMs, multipv }) -> { lines: [{ uci, cp, mate?, pv }], depth }
//
// Scores are centipawns from the side to move. mate is in moves, positive when the side to move mates.
// Rules come from chess.js. Its public moves() builds SAN text and is far too slow for a search,
// so we call the internal generator (_moves, _makeMove, _undoMove), present in chess.js 1.x.
import { Chess } from '../../core/chess.js';

const MATE = 30000;
const INF = 32000;
const VALUE = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

// Piece-square tables, rank 8 first, from White's point of view.
const PST = {
  p: [
    0, 0, 0, 0, 0, 0, 0, 0, 50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10, 5, 5, 10, 25, 25, 10, 5, 5,
    0, 0, 0, 20, 20, 0, 0, 0, 5, -5, -10, 0, 0, -10, -5, 5,
    5, 10, 10, -20, -20, 10, 10, 5, 0, 0, 0, 0, 0, 0, 0, 0],
  n: [
    -50, -40, -30, -30, -30, -30, -40, -50, -40, -20, 0, 0, 0, 0, -20, -40,
    -30, 0, 10, 15, 15, 10, 0, -30, -30, 5, 15, 20, 20, 15, 5, -30,
    -30, 0, 15, 20, 20, 15, 0, -30, -30, 5, 10, 15, 15, 10, 5, -30,
    -40, -20, 0, 5, 5, 0, -20, -40, -50, -40, -30, -30, -30, -30, -40, -50],
  b: [
    -20, -10, -10, -10, -10, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 10, 10, 5, 0, -10, -10, 5, 5, 10, 10, 5, 5, -10,
    -10, 0, 10, 10, 10, 10, 0, -10, -10, 10, 10, 10, 10, 10, 10, -10,
    -10, 5, 0, 0, 0, 0, 5, -10, -20, -10, -10, -10, -10, -10, -10, -20],
  r: [
    0, 0, 0, 0, 0, 0, 0, 0, 5, 10, 10, 10, 10, 10, 10, 5,
    -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5, 0, 0, 0, 5, 5, 0, 0, 0],
  q: [
    -20, -10, -10, -5, -5, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 5, 5, 5, 0, -10, -5, 0, 5, 5, 5, 5, 0, -5,
    0, 0, 5, 5, 5, 5, 0, -5, -10, 5, 5, 5, 5, 5, 0, -10,
    -10, 0, 5, 0, 0, 0, 0, -10, -20, -10, -10, -5, -5, -10, -10, -20],
  k: [
    -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -30, -30, -40, -40, -30, -30, -20, -10, -20, -20, -20, -20, -20, -20, -10,
    20, 20, 0, 0, 0, 0, 20, 20, 20, 30, 10, 0, 0, 10, 30, 20],
  // king once the heavy pieces are gone
  e: [
    -50, -40, -30, -20, -20, -30, -40, -50, -30, -20, -10, 0, 0, -10, -20, -30,
    -30, -10, 20, 30, 30, 20, -10, -30, -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30, -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -30, 0, 0, 0, 0, -30, -30, -50, -30, -30, -30, -30, -30, -30, -50],
};

const TIMEOUT = Symbol('timeout');

// chess.js squares are 0x88 with a8 = 0, h1 = 119.
const name = (sq) => 'abcdefgh'[sq & 7] + (8 - (sq >> 4));
const toUci = (m) => name(m.from) + name(m.to) + (m.promotion || '');

function evaluate(g) {
  const board = g._board;
  let score = 0;
  let heavy = 0; // non-pawn material of both sides
  let wk = 0;
  let bk = 0;
  for (let i = 0; i < 120; i++) {
    if (i & 0x88) { i += 7; continue; }
    const p = board[i];
    if (!p) continue;
    const at = (i >> 4) * 8 + (i & 7);
    const white = p.color === 'w';
    const idx = white ? at : at ^ 56;
    if (p.type === 'k') { if (white) wk = idx; else bk = idx; continue; }
    const v = VALUE[p.type] + PST[p.type][idx];
    score += white ? v : -v;
    if (p.type !== 'p') heavy += VALUE[p.type];
  }
  const king = heavy < 2700 ? PST.e : PST.k;
  score += king[wk] - king[bk];
  return g._turn === 'w' ? score : -score;
}

function moveScore(m) {
  let s = 0;
  if (m.captured) s += 10000 + VALUE[m.captured] * 10 - VALUE[m.piece];
  if (m.promotion) s += 9000 + VALUE[m.promotion];
  return s;
}

function ordered(moves, first) {
  for (const m of moves) m.s = first && toUci(m) === first ? 1e6 : moveScore(m);
  return moves.sort((a, b) => b.s - a.s);
}

const scoreFields = (score) => {
  if (Math.abs(score) < MATE - 500) return { cp: Math.round(score) };
  const n = Math.ceil((MATE - Math.abs(score)) / 2);
  return { cp: score, mate: score > 0 ? n : -n };
};

export function search(fen, { depth = 4, timeMs = 20, multipv = 3 } = {}) {
  const start = performance.now();
  // Leave room to build the answer and for a compiler or garbage collection pause.
  const deadline = start + Math.max(0, timeMs - Math.min(6, timeMs * 0.3));
  const g = new Chess(fen);
  const check = () => { if (performance.now() >= deadline) throw TIMEOUT; };

  function quiesce(alpha, beta, ply, left) {
    check();
    const stand = evaluate(g);
    if (stand >= beta || left === 0) return stand;
    let best = stand;
    if (stand > alpha) alpha = stand;
    const us = g._turn;
    const moves = ordered(g._moves({ legal: false }).filter((m) => m.captured || m.promotion === 'q'));
    for (const m of moves) {
      // Skip captures that cannot lift the score to alpha.
      if (!m.promotion && stand + VALUE[m.captured] + 200 < alpha) continue;
      g._makeMove(m);
      let v = null;
      try {
        if (!g._isKingAttacked(us)) v = -quiesce(-beta, -alpha, ply + 1, left - 1);
      } finally { g._undoMove(); }
      if (v === null) continue;
      if (v > best) best = v;
      if (v > alpha) alpha = v;
      if (alpha >= beta) break;
    }
    return best;
  }

  // pv is filled with the best line found from this node.
  function negamax(d, alpha, beta, ply, pv) {
    check();
    const us = g._turn;
    const inCheck = g._isKingAttacked(us);
    if (d <= 0 && !inCheck) return quiesce(alpha, beta, ply, 6);
    let best = -INF;
    let legal = 0;
    for (const m of ordered(g._moves({ legal: false }))) {
      g._makeMove(m);
      const child = [];
      let v = null;
      try {
        if (!g._isKingAttacked(us)) {
          legal++;
          // In check at the horizon: look at every evasion, then settle.
          v = d <= 0 ? -quiesce(-beta, -alpha, ply + 1, 4)
            : -negamax(d - 1, -beta, -alpha, ply + 1, child);
        }
      } finally { g._undoMove(); }
      if (v === null) continue;
      if (v > best) best = v;
      if (v > alpha) {
        alpha = v;
        pv.length = 0;
        pv.push(toUci(m), ...child);
      }
      if (alpha >= beta) break;
    }
    if (!legal) return inCheck ? -(MATE - ply) : 0;
    return best;
  }

  // Depth 0 pass, never cut short: legal moves, mate in one and a cheap score for each.
  const us = g._turn;
  let root = g._moves({ legal: true }).map((m) => {
    g._makeMove(m);
    let score = -evaluate(g);
    // A piece moved onto an attacked square is probably lost, unless it took something.
    const them = g._turn;
    if (m.piece !== 'k' && g._attacked(them, m.to)) {
      score -= VALUE[m.promotion || m.piece] * (g._attacked(us, m.to) ? 0.5 : 1);
    }
    const noReply = (g._isKingAttacked(them) || g._halfMoves > 90) && g._moves({ legal: true }).length === 0;
    if (noReply) score = g._isKingAttacked(them) ? MATE - 1 : 0;
    g._undoMove();
    const uci = toUci(m);
    return { m, uci, score, pv: [uci] };
  });
  root.sort((a, b) => b.score - a.score);

  const want = Math.min(Math.max(1, multipv), root.length);
  let done = 0;
  try {
    for (let d = 1; d <= depth && root.length; d++) {
      const next = [];
      for (const r of root) {
        // Only moves that beat the current want-th best need an exact score.
        const alpha = next.length >= want ? next[want - 1].score : -INF;
        const child = [];
        g._makeMove(r.m);
        let score;
        try { score = -negamax(d - 1, -INF, -alpha, 1, child); } finally { g._undoMove(); }
        const entry = { m: r.m, uci: r.uci, score, pv: [r.uci, ...child] };
        // Insert after equal scores, so an upper bound never passes an exact score.
        let i = next.length;
        while (i > 0 && next[i - 1].score < score) i--;
        next.splice(i, 0, entry);
      }
      root = next;
      done = d;
      if (root.slice(0, want).every((r) => Math.abs(r.score) > MATE - 500)) break;
    }
  } catch (e) {
    if (e !== TIMEOUT) throw e; // an unfinished depth is dropped, the last full one stands
  }

  return {
    lines: root.slice(0, want).map((r) => ({ uci: r.uci, ...scoreFields(r.score), pv: r.pv })),
    depth: done,
  };
}
