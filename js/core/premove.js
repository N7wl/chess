// Is there a move the user can safely enter while the other side still thinks? Pure, runs in Node.
//
// A premove is played at once when their move arrives, if it is still legal then, and dropped if it is not. So it has to
// be right for the move they will play, and harmless after every other one. No premove is the normal answer.
//
// All scores are Stockfish's, from the user's side: { cp } in centipawns or { mate } (above 0 the user mates).
import { isMistake, WON } from './mistake.js';

// An obvious capture: the least share of the human net, how much less the move gets that it likes next, and how much worse
// every other move is for them by Stockfish.
export const CLEAR = { p: 0.6, gap: 0.35, lead: 80 };
// The same for a premove that can only be played after a capture on that very square. The site drops it after anything
// else, so a wrong guess costs nothing.
export const PLAIN = { p: 0.5, gap: 0.2, lead: 20 };
export const FORCED_LEAD = 300;   // every other move loses a piece or more, so theirs is as good as forced
export const GOOD = 50;           // the answer may be this far behind the best one
export const HARM = 100;          // after a move they were not expected to play it may cost this much. A bad move costs 150
export const EASY = WON + 300;    // so far ahead that a deeper look will not call it a bad move
export const MAX_OPEN = 12;       // a premove that stays legal after more of their moves than this is not looked at
export const MIN_DEPTH = 8;       // a score of a shallower look proves nothing

const known = (s) => !!s && (Number.isFinite(s.mate) || Number.isFinite(s.cp));
const mates = (s) => Number.isFinite(s.mate) && s.mate > 0;
const mated = (s) => Number.isFinite(s.mate) && s.mate <= 0;
const worth = (s) => (mates(s) ? 100000 - s.mate : mated(s) ? -100000 - s.mate : s.cp);

/** The answer to the expected move is as good as the best one. */
export function isGood(best, answer) {
  if (!known(best) || !known(answer) || mated(best) || mated(answer)) return false;
  return mates(answer) || (!mates(best) && best.cp - answer.cp <= GOOD);
}

/** Stricter than the rule for a bad move, so that a deeper look does not turn it into one. */
export function isHarmless(best, played) {
  if (!known(best) || !known(played) || isMistake(best, played)) return false;
  if (mates(played)) return true;
  if (mated(played)) return mated(best);
  if (mated(best)) return true;
  if (mates(best)) return played.cp >= EASY;       // a mate that is let go counts as bad unless the win stays very clear
  return best.cp - played.cp <= (played.cp >= EASY ? 3 * HARM : HARM);
}

/**
 * The one move they will clearly play as { reply, sure }, or null. sure false: likely, enough for a premove that only takes back. replies are all their legal moves:
 *   { uci, takes, p, best }  p is the share the human net gives it (left out when there is no net), best the user's score after it
 */
export function expectedReply(replies) {
  if (!replies.length || !replies.every((r) => known(r.best))) return null;
  if (replies.length === 1) return { reply: replies[0], sure: true };
  const [first, second] = [...replies].sort((a, b) => worth(a.best) - worth(b.best));
  const lead = worth(second.best) - worth(first.best);
  const liked = replies.filter((r) => r.p != null).sort((a, b) => b.p - a.p);
  if (liked.length && liked[0] !== first) return null;           // the two guessers do not agree
  if (lead >= FORCED_LEAD) return { reply: first, sure: true };
  if (!first.takes || !liked.length) return null;
  const gap = first.p - (liked[1]?.p ?? 0), clear = (k) => first.p >= k.p && gap >= k.gap && lead >= k.lead;
  return clear(PLAIN) ? { reply: first, sure: clear(CLEAR) } : null;
}

/**
 * replies as above, and on each of them
 *   over        the game ends there, so no premove is played
 *   asked       how deep `best` and `answer` were looked at, depth how deep that look got
 *   answer      the move that is prepared for it, { uci, san, cp | mate }
 *   can(uci)    is this move of the user legal after it
 *   scoreOf(uci)  { cp | mate, asked, depth } of this move after it, or null
 * Returns null for no premove, { ask: [{ after, uci }] } for scores that are still missing (uci null means the best answer
 * after that move), or { move, after }, the premove and the move it answers.
 */
export function judgePremove({ on = true, myTurn = false, replies, depth = MIN_DEPTH }) {
  if (!on || myTurn || !replies?.length) return null;
  const { reply: expected, sure } = expectedReply(replies) ?? {};
  if (!expected || expected.over || !expected.answer) return null;
  if (expected.asked < depth) return { ask: [{ after: expected.uci, uci: null }] };
  const move = expected.answer;
  if (move.uci[4] && move.uci[4] !== 'q') return null;            // both sites make a queen out of a premoved pawn
  if (!isGood(expected.best, move)) return null;
  // Where the move is not legal any more the site drops it. Everywhere else it must do no harm.
  const open = replies.filter((r) => !r.over && r.can(move.uci));
  const takesBack = (r) => r.takes && r.uci.slice(2, 4) === expected.uci.slice(2, 4);
  if (open.length > MAX_OPEN || (!sure && !open.every(takesBack))) return null;
  const ask = [];
  let shallow = false;
  for (const r of open) {
    const s = r.scoreOf(move.uci);
    if (known(s) && !isHarmless(r.best, s)) return null;
    if (r.asked < depth) ask.push({ after: r.uci, uci: null });
    else if (!known(s) || s.asked < depth) ask.push({ after: r.uci, uci: move.uci });
    else if (Math.min(r.depth, s.depth) < MIN_DEPTH) shallow = true;
  }
  if (ask.length) return { ask };
  return shallow ? null : { move, after: expected };
}
