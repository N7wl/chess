// Starts things that create workers one after another. WebKit can fail to load several module workers that
// start together under a service worker (docs/sf.md), and three modules here start workers: the Stockfish
// pool, the net engines and the grabber.

export function createGate() {
  let tail = Promise.resolve();
  /**
   * Runs fn when everything queued before it has finished.
   * @param {() => any} fn
   * @param {number} [maxWaitMs]  start anyway after this long (the camera must not wait on a slow net download)
   * @returns {Promise<any>} the result of fn
   */
  return function gate(fn, maxWaitMs = Infinity) {
    const before = tail;
    const go = maxWaitMs === Infinity ? before : Promise.race([before, new Promise((r) => setTimeout(r, maxWaitMs))]);
    const p = go.then(fn);
    const done = p.then(() => {}, () => {});
    tail = Promise.all([before, done]).then(() => {});
    return p;
  };
}
