// Pure helpers for the UCI text protocol. No DOM, no worker.

const MOVE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const NUMBERS = new Set(['depth', 'seldepth', 'multipv', 'nodes', 'nps', 'time', 'hashfull', 'tbhits']);

export const isUciMove = (s) => typeof s === 'string' && MOVE.test(s);

// 'info depth 12 multipv 1 score cp 31 pv e2e4 e7e5' ->
//   { type: 'info', depth: 12, multipv: 1, cp: 31, pv: ['e2e4', 'e7e5'] }
// cp and mate are from the side to move. `bound` is 'lower' or 'upper' when the score is not exact.
export function parseInfo(line) {
  const t = line.trim().split(/\s+/);
  if (t[0] !== 'info') return null;
  const out = { type: 'info', multipv: 1, pv: [] };
  for (let i = 1; i < t.length; i++) {
    const key = t[i];
    if (key === 'string') { out.string = t.slice(i + 1).join(' '); break; }
    if (key === 'pv') {
      while (isUciMove(t[i + 1])) out.pv.push(t[++i]);
    } else if (key === 'score') {
      const kind = t[i + 1];
      const n = Number(t[i + 2]);
      if ((kind === 'cp' || kind === 'mate') && Number.isInteger(n)) { out[kind] = n; i += 2; }
    } else if (key === 'lowerbound') out.bound = 'lower';
    else if (key === 'upperbound') out.bound = 'upper';
    else if (NUMBERS.has(key)) {
      const n = Number(t[i + 1]);
      if (Number.isFinite(n)) { out[key] = n; i++; }
    }
  }
  return out;
}

// 'bestmove e2e4 ponder e7e5'. best is null for '(none)'.
export function parseBestmove(line) {
  const t = line.trim().split(/\s+/);
  if (t[0] !== 'bestmove') return null;
  const out = { type: 'bestmove', best: isUciMove(t[1]) ? t[1] : null };
  if (t[2] === 'ponder' && isUciMove(t[3])) out.ponder = t[3];
  return out;
}

// 'option name Skill Level type spin default 20 min 0 max 20' ->
//   { name: 'Skill Level', type: 'spin', default: '20', min: 0, max: 20 }
export function parseOption(line) {
  const m = /^option\s+name\s+(.+?)\s+type\s+(\w+)(.*)$/.exec(String(line).trim());
  if (!m) return null;
  const out = { name: m[1], type: m[2] };
  const def = /\sdefault\s+(.*?)(?=\s+(?:min|max|var)\s|$)/.exec(m[3]);
  if (def) out.default = def[1];
  for (const k of ['min', 'max']) {
    const n = new RegExp(`\\s${k}\\s+(-?\\d+)`).exec(m[3]);
    if (n) out[k] = Number(n[1]);
  }
  return out;
}

export function parseLine(line) {
  const s = String(line).trim();
  if (s.startsWith('info ')) return parseInfo(s);
  if (s.startsWith('bestmove')) return parseBestmove(s);
  if (s === 'uciok' || s === 'readyok') return { type: s };
  return { type: 'other', text: s };
}

// True when the info line carries a scored line of play.
export const isPvInfo = (m) =>
  m?.type === 'info' && m.depth !== undefined && m.pv.length > 0 && (m.cp !== undefined || m.mate !== undefined);

export function toLine(info) {
  const line = { uci: info.pv[0] };
  if (info.mate !== undefined) line.mate = info.mate; else line.cp = info.cp;
  line.pv = info.pv;
  return line;
}

// searchmoves goes last because it swallows everything after it.
export function goCommand({ depth, movetime, searchmoves } = {}) {
  let cmd = 'go';
  if (depth) cmd += ` depth ${depth}`;
  if (movetime) cmd += ` movetime ${movetime}`;
  if (!depth && !movetime) cmd += ' depth 12';
  if (searchmoves?.length) cmd += ` searchmoves ${searchmoves.join(' ')}`;
  return cmd;
}

// Collects one search. A group is the set of multipv 1..k lines printed together for one depth.
// Only whole groups are kept, so a result never mixes the best move of one depth with old lines of another.
export function createCollector({ multipv = 1, searchmoves } = {}) {
  let expected = searchmoves?.length ? Math.min(multipv, new Set(searchmoves).size) : multipv;
  let group = [];
  let done = null;
  let inexact = null;

  const snapshot = (infos) => ({ depth: Math.min(...infos.map((i) => i.depth)), lines: infos.map(toLine) });
  const commit = () => { done = snapshot(group); group = []; return done; };
  // Fewer legal moves than multipv gives short groups. Learn the real size from the first one.
  const closeShort = () => {
    if (!group.length || done) { group = []; return null; }
    expected = group.length;
    return commit();
  };

  return {
    // Returns a new { depth, lines } when a depth is complete, else null.
    push(info) {
      if (!isPvInfo(info)) return null;
      if (info.bound) { if (info.multipv === 1) inexact = info; return null; }
      let update = null;
      if (info.multipv === 1) update = closeShort();
      if (info.multipv !== group.length + 1) return update;
      group.push(info);
      return group.length >= expected ? commit() : update;
    },
    result() {
      closeShort();
      return done ?? (inexact ? snapshot([inexact]) : { depth: 0, lines: [] });
    },
  };
}
