// Speed meter for the fast path. Pure logic, runs in the browser and in Node.
// mark(), frame() and moveDelay() never allocate, so they are safe to call for every camera frame.
// Only snapshot() and summary() build objects or strings, call those at screen refresh pace or slower.

export const STEPS = Object.freeze(['camera', 'find', 'grab', 'diff', 'decide', 'lookup', 'draw', 'overlay', 'total']);

// Milliseconds, from the time budget table in docs/DESIGN.md. The camera delay is outside our control,
// so it has no budget and is left out of the total. The total is the sum of the other steps.
// find is the check of the board corners (a hand never holds still) and overlay is moving the marks on the camera
// picture. find has no budget of its own, it is skipped on frames where it is not due.
export const DEFAULT_BUDGETS = Object.freeze({
  camera: null, find: null, grab: 3, diff: 1, decide: 0.5, lookup: 0.2, draw: 2, overlay: 0.5, total: 7.2,
});

const valid = (ms) => typeof ms === 'number' && ms >= 0 && ms < Infinity;

class Ring {
  constructor(size) {
    this.data = new Float32Array(size);
    this.next = 0;
    this.count = 0;
  }
  push(v) {
    this.data[this.next] = v;
    this.next = this.next + 1 === this.data.length ? 0 : this.next + 1;
    if (this.count < this.data.length) this.count++;
  }
  clear() {
    this.next = 0;
    this.count = 0;
  }
  last() {
    if (!this.count) return null;
    return this.data[this.next === 0 ? this.data.length - 1 : this.next - 1];
  }
  stats(scratch) {
    const n = this.count;
    if (!n) return { count: 0, last: null, avg: null, median: null, p95: null, worst: null };
    const s = scratch.subarray(0, n);
    s.set(this.data.subarray(0, n)); // the filled part is always the first n slots
    s.sort();
    let sum = 0;
    for (let i = 0; i < n; i++) sum += s[i];
    const mid = n >> 1;
    return {
      count: n,
      last: this.last(),
      avg: sum / n,
      median: n % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2,
      p95: s[Math.ceil((n * 95) / 100) - 1], // nearest rank
      worst: s[n - 1],
    };
  }
}

/**
 * @param {object} [opts]
 * @param {object} [opts.budgets]  overrides per step in ms, null means no budget
 * @param {number} [opts.size]     how many samples each step remembers
 * @param {number} [opts.moveSize] how many move delays are remembered
 */
export function createTimings({ budgets = {}, size = 240, moveSize = 64 } = {}) {
  if (!(Number.isInteger(size) && size > 0 && Number.isInteger(moveSize) && moveSize > 0)) {
    throw new RangeError('size and moveSize must be positive whole numbers');
  }
  const limits = { ...DEFAULT_BUDGETS, ...budgets };
  // A changed step budget moves the total too, unless the caller set the total.
  if (budgets.total === undefined) {
    limits.total = 0;
    for (const s of STEPS) if (s !== 'camera' && s !== 'total') limits.total += limits[s] ?? 0;
  }
  const rings = {};
  for (const s of STEPS) rings[s] = new Ring(size);
  const moves = new Ring(moveSize);
  const scratch = new Float32Array(Math.max(size, moveSize));

  let pending = 0; // sum of the steps marked since the last frame()
  let marked = false;
  let totalMarked = false;
  let frames = 0;

  // Samples are stored as 32 bit floats, so round the budget the same way before comparing.
  const isOver = (v, budget) => v !== null && budget != null && v > Math.fround(budget);

  /** Record one step in ms. Bad values (NaN, negative) are ignored and return false. */
  function mark(step, ms) {
    const ring = rings[step];
    if (ring === undefined) throw new Error('unknown timing step: ' + step);
    if (!valid(ms)) return false;
    ring.push(ms);
    if (step === 'total') totalMarked = true;
    else if (step !== 'camera') {
      pending += ms;
      marked = true;
    }
    return true;
  }

  /** End of a camera frame. Records the total from the marked steps unless total was marked by hand. */
  function frame() {
    if (marked && !totalMarked) rings.total.push(pending);
    pending = 0;
    marked = false;
    totalMarked = false;
    frames++;
  }

  /** Delay in ms from the first changed frame to the drawn move. Both times must use the same clock. */
  function moveDelay(tChangeSeen, tDrawn) {
    const ms = tDrawn - tChangeSeen;
    if (!valid(ms)) return null;
    moves.push(ms);
    return ms;
  }

  /** Plain words for the newest move. */
  function summary() {
    const ms = moves.last();
    if (ms === null) return 'No move timed yet';
    if (ms < 10) return 'Under 0.01 s from move to screen';
    return (ms / 1000).toFixed(2) + ' s from move to screen';
  }

  /** over is true when the 95th percentile breaks the budget, lastOver when the newest sample does. */
  function snapshot() {
    const steps = {};
    for (const s of STEPS) {
      const st = rings[s].stats(scratch);
      const budget = limits[s] ?? null;
      steps[s] = { ...st, budget, over: isOver(st.p95, budget), lastOver: isOver(st.last, budget) };
    }
    return { frames, steps, move: moves.stats(scratch), summary: summary() };
  }

  function reset() {
    for (const s of STEPS) rings[s].clear();
    moves.clear();
    pending = 0;
    marked = false;
    totalMarked = false;
    frames = 0;
  }

  return { mark, frame, moveDelay, snapshot, summary, reset };
}
