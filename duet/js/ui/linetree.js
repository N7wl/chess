// Turns a LineTree (or just a pv) into the short rows of the line view. No DOM.
import { Chess } from '../core/chess.js';

/** pv (UCI list) -> [{uci, san}], stops at the first move that is not legal. */
export function pvToSan(fen, pv) {
  const out = [];
  try {
    const g = new Chess(fen);
    for (const uci of pv) {
      const m = g.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      out.push({ uci, san: m.san });
    }
  } catch { /* keep what was legal */ }
  return out;
}

/** The moves after an answer as one flat list, whatever nesting `next` uses. */
export function flatNext(next, max = 4) {
  const out = [];
  let list = next;
  while (Array.isArray(list) && list.length && out.length < max) {
    if (list[0].answer || list[0].next) { // nested replies, follow the most likely one
      const r = list[0];
      out.push({ uci: r.uci, san: r.san });
      if (r.answer) out.push({ uci: r.answer.uci, san: r.answer.san });
      list = r.next || r.answer?.next;
    } else {
      out.push(...list);
      break;
    }
  }
  return out.slice(0, max);
}

/**
 * Rows for the line view. Each row is one bot reply, my answer to it and what may follow.
 * Without a tree the row comes from the pv, so the view is never empty.
 */
export function lineRows(fen, move, tree, max = 6) {
  if (tree && tree.uci === move.uci && tree.replies?.length) {
    return tree.replies.slice(0, max).map((r) => ({ reply: r, answer: r.answer || null, next: flatNext(r.next || r.answer?.next) }));
  }
  const line = pvToSan(fen, move.pv?.length ? move.pv : [move.uci]);
  if (line.length < 2) return [];
  return [{ reply: line[1], answer: line[2] || null, next: line.slice(3, 7) }];
}
