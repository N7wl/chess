// The Maia3 network behind one small interface. Runs in the worker (browser) or in process (Node).
export const BENCH_BATCH = 8; // same size as the batches of the brain

const MID = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';
const now = () => performance.now();

/**
 * Maia3 is the class of maia3-js, options go to its constructor.
 * net.run(fens, { selfElo, oppoElo, priorMoves }) -> [[{ uci, p }]] in one batched call.
 */
export async function openNet(Maia3, options) {
  const maia = new Maia3({ variant: '5m', ...options });
  await maia.load();
  let queue = Promise.resolve(); // ort sessions must not run at the same time

  async function predict(fens, { selfElo, oppoElo, priorMoves }) {
    // One move list for all positions, or one list per position.
    const perFen = Array.isArray(priorMoves?.[0]);
    const input = (i, prior) => ({ fen: fens[i], selfElo, oppoElo, ...(prior?.length ? { priorMoves: prior } : null) });
    const opts = { topK: 0, maxBatchSize: Math.max(1, fens.length), onError: 'collect' };
    const out = await maia.predictBatch(fens.map((_, i) => input(i, perFen ? priorMoves[i] : priorMoves)), opts);
    // Moves that do not fit the game must not cost the answer, so ask again without them.
    if (priorMoves?.length && out.some((r) => r instanceof Error)) {
      const failed = out.flatMap((r, i) => (r instanceof Error ? [i] : []));
      const again = await maia.predictBatch(failed.map((i) => input(i)), opts);
      failed.forEach((i, j) => { out[i] = again[j]; });
    }
    // A finished game has no moves to list. It must not spoil the rest of the batch.
    return out.map((r) => (r instanceof Error ? [] : Array.from(r.moves, ([uci, p]) => ({ uci, p }))));
  }

  return {
    run(fens, opts) {
      const job = queue.then(() => predict(fens, opts));
      queue = job.catch(() => {});
      return job;
    },
    async close() {
      await queue;
      await maia.close();
    },
  };
}

/** Warms the net up and times it. Returns the best run and the answer, to compare backends. */
export async function benchNet(net, { batch = BENCH_BATCH, runs = 2 } = {}) {
  const fens = Array(batch).fill(MID);
  const opts = { selfElo: 1700, oppoElo: 1700 };
  let [sample] = await net.run(fens, opts); // the first run compiles, not counted
  let ms = Infinity;
  for (let i = 0; i < runs; i++) {
    const t0 = now();
    [sample] = await net.run(fens, opts);
    ms = Math.min(ms, now() - t0);
  }
  return { ms, msPerPosition: ms / batch, sample };
}
