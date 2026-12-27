// Guesses how likely each legal move is, using simple rules and no engine.
import { Chess } from '../core/chess.js';

const VALUE = { p: 1, n: 3, b: 3.1, r: 5, q: 9, k: 100 };
const TEMPERATURE = 1.1;
const KNIGHT = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
const DIAGONAL = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const STRAIGHT = [[1, 0], [-1, 0], [0, 1], [0, -1]];

const xy = (sq) => [sq.charCodeAt(0) - 97, Number(sq[1]) - 1];

// Board as grid[rank 0-7][file 0-7], read straight from a FEN.
function gridOf(fen) {
  return fen.split(' ')[0].split('/').reverse().map((row) => {
    const out = [];
    for (const c of row) {
      if (c >= '1' && c <= '8') for (let i = 0; i < Number(c); i++) out.push(null);
      else out.push({ type: c.toLowerCase(), color: c === c.toLowerCase() ? 'b' : 'w' });
    }
    return out;
  });
}

// Value of the cheapest piece of `color` attacking the square, or Infinity.
function cheapestAttacker(grid, sq, color) {
  const [f, r] = xy(sq);
  const at = (x, y) => (grid[y] && grid[y][x]) || null;
  let best = Infinity;
  const see = (p, types) => {
    if (p && p.color === color && types.includes(p.type)) best = Math.min(best, VALUE[p.type]);
  };
  const pawnRank = color === 'w' ? r - 1 : r + 1;
  see(at(f - 1, pawnRank), 'p');
  see(at(f + 1, pawnRank), 'p');
  for (const [dx, dy] of KNIGHT) see(at(f + dx, r + dy), 'n');
  for (const [dirs, types] of [[DIAGONAL, 'bq'], [STRAIGHT, 'rq']]) {
    for (const [dx, dy] of dirs) {
      see(at(f + dx, r + dy), 'k');
      for (let x = f + dx, y = r + dy; x >= 0 && x < 8 && y >= 0 && y < 8; x += dx, y += dy) {
        const p = at(x, y);
        if (p) { see(p, types); break; }
      }
    }
  }
  return best;
}

// Small piece-square value, larger on better squares.
function squareValue(type, sq, color, endgame) {
  const [f, rank] = xy(sq);
  const r = color === 'w' ? rank : 7 - rank;
  const centre = 3.5 - Math.max(Math.abs(f - 3.5), Math.abs(rank - 3.5)); // 0 edge, 3 centre
  switch (type) {
    case 'p': return r * (endgame ? 0.2 : 0.06) + (f === 3 || f === 4 ? 0.1 * r : 0);
    case 'n': return centre * 0.3;
    case 'b': return centre * 0.18;
    case 'r': return (r === 6 ? 0.4 : 0) + (f === 3 || f === 4 ? 0.2 : 0);
    case 'q': return centre * 0.08;
    default: return endgame ? centre * 0.25 : -r * 0.4 + (f === 6 || f === 2 ? 0.2 : 0);
  }
}

function scoreMove(m, before, ctx) {
  const after = gridOf(ctx.fenAfter);
  const enemy = m.color === 'w' ? 'b' : 'w';
  const value = VALUE[m.piece];
  const landed = VALUE[m.promotion || m.piece];
  const gain = m.captured ? VALUE[m.captured] : 0;
  const attacker = cheapestAttacker(after, m.to, enemy);
  const defended = cheapestAttacker(after, m.to, m.color) < Infinity;
  const attacked = attacker < Infinity;
  let s = 0;

  if (m.captured) {
    // Most valuable victim, then least valuable attacker.
    s += 0.6 + gain * 0.45 - Math.min(value, 10) * 0.05;
    if (!attacked || gain >= value) s += 1.2;
    if (ctx.recapture === m.to) s += 1.6;
  }
  // Landing on an attacked square costs what could be lost there.
  if (attacked && m.piece !== 'k') {
    const loss = defended ? Math.max(0, landed - attacker) : landed;
    s -= Math.min(4, Math.max(0, loss - gain) * 0.6);
  }
  // Moving a piece out of danger is natural.
  if (m.piece !== 'k' && m.piece !== 'p') {
    const threat = cheapestAttacker(before, m.from, enemy);
    const guarded = cheapestAttacker(before, m.from, m.color) < Infinity;
    if (threat < value || (threat < Infinity && !guarded)) s += Math.min(1.8, value * 0.3);
  }
  if (m.san.endsWith('#')) s += 8;
  else if (m.san.endsWith('+')) s += attacked && !defended ? 0.2 : 0.9;
  if (m.promotion) s += m.promotion === 'q' ? 4 : -2;

  const castles = m.san.startsWith('O-O');
  if (castles) s += 2;
  else if (m.piece === 'k' && !ctx.endgame) s -= 0.8;

  const home = m.color === 'w' ? '1' : '8';
  if ((m.piece === 'n' || m.piece === 'b') && m.from[1] === home && m.to[1] !== home) s += 0.8;
  if (m.piece === 'q' && ctx.moveNumber <= 6 && !m.captured) s -= 0.6;
  if (m.piece === 'p' && ctx.moveNumber <= 12) {
    if ('de'.includes(m.to[0]) && '45'.includes(m.to[1])) s += 1.1;
    else if (m.to === 'c4' || m.to === 'c5') s += 0.4;
    else if ('fgh'.includes(m.from[0]) && !m.captured) s -= 0.4;
  }
  if (!castles) {
    s += squareValue(m.promotion || m.piece, m.to, m.color, ctx.endgame)
      - squareValue(m.piece, m.from, m.color, ctx.endgame);
  }
  return s;
}

const byChance = (a, b) => b.p - a.p || (a.uci < b.uci ? -1 : a.uci > b.uci ? 1 : 0);

function normalise(list) {
  const total = list.reduce((t, m) => t + m.p, 0);
  if (!(total > 0)) return list.map((m) => ({ ...m, p: 1 / list.length })).sort(byChance);
  return list.map((m) => ({ ...m, p: m.p / total })).sort(byChance);
}

/**
 * Ranks every legal move by how likely a person is to play it.
 * A FEN has no history, so recaptures are only known when the square of the
 * last capture is passed as `lastCapture` (for example 'd5').
 * @returns {{uci: string, san: string, p: number}[]} sorted by p, summing to 1
 */
export function rankMoves(fen, { lastCapture = null } = {}) {
  const chess = new Chess(fen);
  const moves = chess.moves({ verbose: true });
  if (!moves.length) return [];
  const before = gridOf(fen);
  const material = before.flat().reduce((t, p) => t + (p && !'pk'.includes(p.type) ? VALUE[p.type] : 0), 0);
  const base = {
    endgame: material <= 26,
    moveNumber: Number(fen.split(' ')[5]) || 1,
    recapture: lastCapture,
  };
  const scored = moves.map((m) => {
    chess.move({ from: m.from, to: m.to, promotion: m.promotion });
    const fenAfter = chess.fen();
    chess.undo();
    return { m, s: scoreMove(m, before, { ...base, fenAfter }) };
  });
  const top = Math.max(...scored.map((x) => x.s));
  return normalise(scored.map(({ m, s }) => ({
    uci: m.from + m.to + (m.promotion || ''),
    san: m.san,
    p: Math.exp((s - top) / TEMPERATURE),
  })));
}

/**
 * Mixes two rankings. weight is the share given to rankB, from 0 to 1.
 * A move missing from one list counts as 0 there. An empty list is ignored.
 */
export function blend(rankA, rankB, weight = 0.5) {
  const a = rankA || [];
  const b = rankB || [];
  if (!a.length && !b.length) return [];
  const w = !a.length ? 1 : !b.length ? 0 : Math.min(1, Math.max(0, Number(weight) || 0));
  const out = new Map();
  for (const [list, share] of [[a, 1 - w], [b, w]]) {
    const total = list.reduce((t, m) => t + m.p, 0) || 1;
    for (const m of list) {
      const e = out.get(m.uci) || { uci: m.uci, san: m.san, p: 0 };
      e.p += (m.p / total) * share;
      out.set(m.uci, e);
    }
  }
  return normalise([...out.values()]);
}
