// The move chooser. Pure functions, no engines, no clock.
// Input is what Stockfish said about a position (lines per move, each with its depth) and what the
// net engines said (move probabilities). Output is the list of moves to show, best first.

/** Win chance 0..1 from centipawns (the logistic curve fitted on human games by Lichess). */
export const winProb = (cp) => 1 / (1 + Math.exp(-0.00368208 * cp));

/** Win chance of a line or score object { cp } or { mate }. */
export const wpOf = (s) => (s.mate != null ? (s.mate > 0 ? 1 : 0) : winProb(s.cp));

/** One number that sorts scores, bigger is better for the side to move. */
export const rank = (s) => (s.mate != null ? (s.mate > 0 ? 1e5 - s.mate : -1e5 - s.mate) : s.cp);

/**
 * How much a shown move may give up against the best move.
 * `wp` is win chance, so a pawn matters more in an equal game than in a won one.
 * `cp` is a second limit, so a piece is never thrown away in a won game where the win chance hardly moves.
 */
export function marginFor(level) {
  const l = Math.min(1, Math.max(0, level));
  return { wp: 0.075 - 0.055 * l, cp: 90 - 60 * l, slope: 0.06, mate: l };
}
const LOOSE = marginFor(0);
const TIGHT = marginFor(1);

/**
 * May `line` be shown when the best known score is `ref`?
 * Both are { cp } or { mate } from the side to move.
 */
export function isSafe(line, ref, m, slack = 1) {
  if (line.mate != null && line.mate < 0) {
    // Walks into mate. Fine only when every move does, and then it must hold out as long as it can.
    return ref.mate != null && ref.mate < 0 && line.mate <= ref.mate + 1;
  }
  if (ref.mate != null) {
    if (ref.mate < 0) return true;
    if (line.mate != null) return line.mate <= ref.mate + 1 + Math.round(4 * (1 - m.mate));
    // The best move mates and this one does not. Never miss a short mate. A long one may be missed
    // at the easy end when the game stays completely won.
    return ref.mate > 3 && line.cp >= 700 && 1 - winProb(line.cp) <= m.wp;
  }
  if (line.mate != null) return true;
  const loss = ref.cp - line.cp;
  if (loss <= 0) return true;
  if (loss > (m.cp + m.slope * Math.max(0, Math.abs(ref.cp) - 200)) * slack) return false;
  return winProb(ref.cp) - winProb(line.cp) <= m.wp * slack;
}

/**
 * The best score to compare a line with. Scores move as the search gets deeper, so a line is compared
 * with the best move's score from about the same depth, not with a much deeper one.
 */
export function refFor(sf, line) {
  if (line.depth >= sf.top.depth) return sf.topLine;
  let best = null;
  let gap = 99;
  for (const [d, s] of sf.bestAt) {
    const g = Math.abs(d - line.depth);
    if (g < gap || (g === gap && d > line.depth)) { gap = g; best = s; }
  }
  return best ?? sf.topLine;
}

const DRAW = { cp: 0 };

/**
 * What is known about one move: 'safe', 'unsafe' or 'unknown'.
 * sf = { lines: Map, top: { uci, depth }, topLine, bestAt: Map, floor }
 * floor = { depth, line, ucis } is the worst line of the deepest full MultiPV search. A move that is not in
 * that search scores no better than it, so when the floor is not safe, neither is the move. A check of its own
 * at the same depth or deeper counts more.
 * strict: also measure the move against the best move's newest score when that is higher than the score at
 * the move's own depth. A deeper search that found more for the best move then counts against a move that was
 * only looked at before it.
 */
export function verdict(sf, uci, m, { minDepth = 1, slack = 1, repeats, strict = false } = {}) {
  if (!sf.top) return 'unknown'; // a check can land before the first full search
  const f = sf.floor;
  if (f && f.depth >= minDepth && !f.ucis.includes(uci) && !isSafe(f.line, sf.topLine, m, slack)) {
    const l = sf.lines.get(uci);
    if (!l || l.depth < f.depth) return 'unsafe';
  }
  const line = sf.lines.get(uci);
  if (!line || line.depth < minDepth) return 'unknown';
  const eff = repeats?.(uci) && rank(line) > 0 ? DRAW : line;
  let ref = refFor(sf, line);
  if (strict && sf.topLine && uci !== sf.top.uci && rank(sf.topLine) > rank(ref)) ref = sf.topLine;
  return isSafe(eff, ref, m, slack) ? 'safe' : 'unsafe';
}

/** The net moves worth a Stockfish check, most likely first. */
export function candidates(policy, max = 4) {
  const out = [];
  let sum = 0;
  for (const x of policy) {
    if (out.length >= max || (out.length && (x.p < 0.03 || sum > 0.93))) break;
    out.push(x.uci);
    sum += x.p;
  }
  return out;
}

/** Below this share nobody really plays the move, so Stockfish's best move is the better pick. */
const MIN_P = 0.05;

/**
 * Picks the moves to show.
 * @param {object} sf        see verdict()
 * @param {object} o
 * @param {string} o.engineId   'stockfish' or a net engine id
 * @param {number} o.level      0..1
 * @param {Array<{uci,p}>=} o.policy   the chosen net's moves for this position, when known
 * @param {string[]=} o.keep    the moves on screen now, they get a little slack so that they do not flicker
 * @param {boolean=} o.hold    true when keep[0] was already checked. It stays first for as long as it is safe, a
 *                             highlighted move must not jump to another good move while the user reads it
 * @param {number=} o.minDepth  shallowest check that counts
 * @param {number=} o.humanMin  shallowest check of its own that lets a net move come first (default minDepth)
 * @param {(depth: number) => number=} o.trust  share of the margin a net move may use when its check is this
 *                             deep. A shallow check is wrong more often, so it gets less room (default 1)
 * @param {boolean=} o.strict  see verdict()
 * @param {(uci)=>boolean=} o.repeats  true when the move repeats a position of this game
 * @returns {{ ucis: string[], provisional: boolean }}  provisional means a net move still waits for its check
 */
export function choose(sf, { engineId, level, policy, keep, hold, minDepth = 1, humanMin = minDepth, trust, strict = false, repeats }) {
  if (!sf.top) return { ucis: [], provisional: true };
  const m = marginFor(level);
  // Stockfish's best move that does not throw a win away by repetition.
  const sfOrder = [...sf.lines.values()].filter((l) => l.uci === sf.top.uci || l.depth >= Math.min(minDepth, sf.top.depth));
  // A line from a much shallower search ranks behind the ones that were looked at deeply.
  const deep = (l) => l.depth >= sf.top.depth - 3;
  sfOrder.sort((a, b) => (b.uci === sf.top.uci) - (a.uci === sf.top.uci) || deep(b) - deep(a) || rank(b) - rank(a));
  const ok = (uci, mm) => verdict(sf, uci, mm, { minDepth: Math.min(minDepth, sf.top.depth), repeats, slack: keep?.includes(uci) ? 1.2 : 1, strict }) === 'safe';
  let best = sf.top.uci;
  if (repeats?.(best) && rank(sf.topLine) > 100) {
    const alt = sfOrder.find((l) => l.uci !== best && !repeats(l.uci) && ok(l.uci, LOOSE));
    if (alt) best = alt.uci;
  }

  const out = [];
  let provisional = engineId !== 'stockfish' && !policy;
  const push = (u) => { if (out.length < 3 && !out.includes(u)) out.push(u); };

  if (policy && engineId !== 'stockfish') {
    // How sure a move's own check is. The move on screen gets a little more room so that it does not flicker,
    // but never more than a deep check would give it.
    const room = (uci, held) => {
      const t = trust ? trust(sf.lines.get(uci)?.depth ?? 0) : 1;
      return held ? Math.min(1.2, t + 0.25) : t;
    };
    const heldOk = hold && (keep[0] === sf.top.uci
      ? ok(keep[0], m)
      : verdict(sf, keep[0], m, { minDepth: Math.min(minDepth, sf.top.depth), slack: room(keep[0], true), repeats, strict }) === 'safe');
    let first = heldOk ? keep[0] : null;
    const more = [];
    for (const { uci, p } of policy) {
      if (p < MIN_P && uci !== keep?.[0]) break;
      // Stockfish's own best move needs no second opinion. Any other move must have a check of its own, and
      // the best move it is measured against must be known to the same depth. A check that lands before the
      // first full search has nothing solid to be compared with.
      const v = uci === sf.top.uci
        ? verdict(sf, uci, m, { minDepth, repeats })
        : sf.top.depth < humanMin && uci !== keep?.[0] ? 'unknown'
          : verdict(sf, uci, m, { minDepth: humanMin, slack: room(uci, uci === keep?.[0]), repeats, strict });
      if (v === 'unknown') {
        // Not checked yet. Until the check lands nothing below it may take its place at the top.
        if (!first && candidates(policy).includes(uci)) { provisional = true; first = best; }
        continue;
      }
      if (v !== 'safe') continue;
      if (!first) first = uci; else if (uci !== first) more.push(uci);
    }
    push(first ?? best);
    // Two more good moves. Stockfish's best move is always one of the three.
    for (const u of more) {
      if (out.length === 2 && !out.includes(best) && u !== best) break;
      push(u);
    }
  }
  if (engineId === 'stockfish' && hold && ok(keep[0], TIGHT)) push(keep[0]);
  push(best);
  for (const l of sfOrder) if (ok(l.uci, LOOSE)) push(l.uci);
  return { ucis: out, provisional };
}
