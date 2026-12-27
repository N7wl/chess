// Turn engine lines into something to read.
import { parseFen, readMove, sanAndMake } from './board.js';

/**
 * Name every move of a line. Stops at the first move that is not legal.
 * @param {string} fen @param {string[]} pv
 * @returns {{uci:string, san:string}[]}
 */
export function describeLine(fen, pv) {
  const p = parseFen(fen), out = [];
  for (const uci of pv || []) {
    const m = readMove(p, uci);
    if (m < 0) break;
    out.push({ uci, san: sanAndMake(p, m) });
  }
  return out;
}

/**
 * Short display text with move numbers, such as "12. Nf3 d5 13. exd5" or "12... d5 13. exd5".
 * @param {string} fen @param {string[] | {san:string}[]} line a UCI line, or the result of describeLine
 * @param {{max?:number}} [opts] max is the number of single moves to show
 */
export function lineText(fen, line, { max = 8 } = {}) {
  const moves = line && typeof line[0] === 'object' ? line : describeLine(fen, (line || []).slice(0, max));
  const parts = fen.trim().split(/\s+/);
  let n = +parts[5] || 1, white = parts[1] !== 'b', s = '';
  for (let i = 0; i < moves.length && i < max; i++) {
    if (white) s += ` ${n}.`; else if (i === 0) s += ` ${n}...`;
    s += ' ' + moves[i].san;
    if (!white) n++;
    white = !white;
  }
  return s.trim();
}
