// Per-step delays of every decided move, and a rolling summary (p50 and p95 per step).
// Pure, runs in Node. The controller adds one record per move, the debug panel and the tests read the summary.

/** Steps in the order they happen. `hop` only exists when the grab runs in a worker. */
export const STEPS = ['camera', 'grab', 'track', 'hop', 'lookup', 'draw', 'other', 'total'];

/** Value at percentile p (0..100) of a list of numbers, or null for an empty list. */
export function percentile(list, p) {
  if (!list.length) return null;
  const s = Float64Array.from(list).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/**
 * Turn the frame info of the grabber and the controller's own clock reads into one record.
 * @param {object} info   grabber frame info { tCapture, captureKnown, tGrab, ms, msTrack, tPosted?, tReceived? }
 * @param {{ tLookup0: number, tLookup1: number, drawMs: number, tEnd: number }} c  clock reads of the controller
 * @returns {object} steps in ms. `total` runs from the capture (or, when the browser hides the capture time,
 *   from the frame reaching our code) to the end of the draw call. `other` is what the named steps do not explain.
 */
export function stepsOf(info, c) {
  const known = !!info.captureKnown;
  const start = info.tCapture ?? info.tGrab ?? c.tLookup0;
  const out = { fromCapture: known };
  if (known && info.tGrab != null) out.camera = Math.max(0, info.tGrab - info.tCapture);
  out.grab = info.ms ?? 0;
  out.track = info.msTrack ?? 0;
  if (info.tPosted != null && info.tReceived != null) out.hop = Math.max(0, info.tReceived - info.tPosted);
  out.lookup = c.tLookup1 - c.tLookup0;
  out.draw = c.drawMs;
  out.total = Math.max(0, c.tEnd - start);
  let named = 0;
  for (const k of ['camera', 'grab', 'track', 'hop', 'lookup', 'draw']) named += out[k] || 0;
  out.other = Math.max(0, out.total - named);
  return out;
}

/**
 * @param {{ keep?: number }} [o]  how many records the rolling window holds
 */
export function createTimings({ keep = 300 } = {}) {
  const records = [];
  const counts = { moves: 0, botMoves: 0, ready: 0, late: 0, missed: 0 };
  let last = null;
  return {
    records,
    counts,
    /**
     * @param {object} r  { kind: 'bot' | 'mine' | 'other', shown: 'table' | 'late' | 'none', steps, uci?, fen?, t }
     *   'table' means the answer was looked up and drawn in the frame's own task, 'late' that it had to be searched first.
     */
    add(r) {
      records.push(r);
      if (records.length > keep) records.shift();
      counts.moves++;
      if (r.kind === 'bot') {
        counts.botMoves++;
        if (r.shown === 'table') counts.ready++; else if (r.shown === 'late') counts.late++; else counts.missed++;
        if (r.shown !== 'none') last = r;
      }
      return r;
    },
    /** The newest bot move whose answer reached the screen. Its total is the small number on the game screen. */
    last: () => last,
    /**
     * p50 and p95 per step.
     * @param {(r: object) => boolean} [filter] default: bot moves answered from the table (the fast path)
     */
    summary(filter = (r) => r.kind === 'bot' && r.shown === 'table') {
      const rows = records.filter(filter);
      const steps = {};
      for (const k of STEPS) {
        const list = rows.map((r) => r.steps[k]).filter((x) => typeof x === 'number');
        if (list.length) steps[k] = { n: list.length, p50: percentile(list, 50), p95: percentile(list, 95), max: Math.max(...list) };
      }
      return { n: rows.length, fromCapture: rows.length ? rows.every((r) => r.steps.fromCapture) : null, steps, counts: { ...counts } };
    },
    reset() { records.length = 0; last = null; for (const k in counts) counts[k] = 0; },
  };
}
