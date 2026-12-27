// Speed test of the Stockfish pool. Runs the same in Node and in a browser (also on a real phone from the speed page).
import { createSfPool, URGENT } from './pool.js';

/** 20 middlegame positions made by self-play at low depth. */
export const POSITIONS = [
  'r5k1/p1pbq1pp/1pnppr2/5p2/P1BP1P2/2P1P3/2PN2PP/R2QK2R b KQ - 0 14',
  'r1b1k1nr/1ppp1pp1/1q5p/p3p3/4P2P/2PPPB2/PP1Q2P1/RN2K2R w KQkq - 0 11',
  'r3k2r/pppnb1p1/n2p3p/3PpqB1/Q1P4P/2N3P1/PP3P2/R3K1NR w KQkq - 2 13',
  'rn1q1b2/pp2k1p1/2ppbpBr/8/3P2p1/3QP3/PP3PPP/RN2KN1R b KQ - 3 13',
  'rq2kb1r/1bpn1ppp/1p1p1n2/3P2B1/p6P/P1N2N2/1P2PPP1/2RQKB1R b Kkq - 1 11',
  'r1bqk2r/3nnppp/2pbp3/pp6/2pPNP2/4P3/PP2BNPP/R1BQ1RK1 b kq - 3 10',
  'rn3rk1/1pn1qbpp/p2b4/2p1p3/P3Pp2/2NP1N1P/1P1BBPP1/R2QK2R w KQ - 2 16',
  '4qrk1/1ppbb1p1/2n1p1np/r3Pp2/p1QP4/N3BN2/PP3PPP/1BRR2K1 b - - 0 17',
  'rnq1kb1r/1bpp1pp1/1p2pn1p/p7/2PP4/P1N1PN1P/1P2BPP1/R1BQR1K1 b kq - 1 11',
  'r1b2qk1/1ppp2pp/2r3n1/p2NP3/2P5/P7/1P1Q1PPP/R3KB1R w KQ - 1 17',
  'rn1qk2r/1p1b1ppp/4p3/p1p5/Pbp1n3/N3PN1P/1P1PBPP1/R1BQR1K1 w kq - 2 11',
  'r3k1nr/2p1b1pp/b1p2p2/4p3/p3P3/P3BN2/1PP2PPP/1NKR2R1 b - - 5 15',
  '2rq1rk1/1p1bbpp1/p2p1n1p/2n1p3/P2NP3/2NBB2P/1PP1QPP1/R2R2K1 w - - 0 15',
  'r1b1k2r/pq1nbpp1/2p1pn1p/3p4/Q2P4/1P1BPN2/P2B1PPP/RN2K2R w KQkq - 5 11',
  'rnbq1rk1/3n1ppp/1p2p3/p1p5/2BPP3/2PN4/P2B1PPP/R2QK2R w KQ - 0 12',
  'r2qk2r/ppp2ppp/2n5/3p1b2/3Pn3/4BN2/PPP1BPPP/R2QK2R b KQkq - 6 10',
  'r2qk2r/1bpp1pbp/1pn1p1p1/p7/PP2P3/RQP1PN2/4BPPP/2B1K2R b Kkq - 1 13',
  'r3kb1r/pppq1p2/2b1p1p1/3nP2p/4BP2/2N1P3/PPQ3PP/R1B1K2R w KQkq - 6 13',
  'r1b1k2r/1ppqbppp/p1n5/4p3/3P4/3BPQ1P/PP1B1PP1/R3K1NR w KQkq - 2 11',
  'r2qk2r/bp3pp1/2p1b2p/p1P4n/1P1Q4/P2P1N1P/4BPP1/RN3RK1 b kq - 0 17',
];

const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Median, 90th percentile, mean and maximum. */
export function summary(a) {
  const s = [...a].sort((x, y) => x - y);
  const r = (x) => +x.toFixed(2);
  return { median: r(s[s.length >> 1]), p90: r(s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]), mean: r(s.reduce((x, y) => x + y, 0) / s.length), max: r(s[s.length - 1]) };
}

/** Milliseconds to reach each depth on every position, one worker, empty hash. */
export async function timeToDepth(pool, { depths = [8, 10, 12], multipv = 3, positions = POSITIONS } = {}) {
  const out = {};
  for (const depth of depths) {
    const ms = [];
    let nodes = 0;
    for (const fen of positions) {
      pool.newGame();
      const t = now();
      const r = await pool.analyse(fen, { depth, multipv }).promise;
      ms.push(now() - t);
      nodes += r.nodes;
    }
    const total = ms.reduce((a, b) => a + b, 0);
    out[depth] = { ...summary(ms), nps: Math.round((nodes / total) * 1000) };
  }
  return out;
}

/** Positions per second when the whole list is queued at once. */
export async function throughput(pool, positions, { depth, multipv = 3 }) {
  pool.newGame();
  const t = now();
  await Promise.all(positions.map((fen) => pool.analyse(fen, { depth, multipv }).promise));
  return +((positions.length / (now() - t)) * 1000).toFixed(1);
}

/** Cancel time, and time from asking to the start of an urgent job while every worker is busy. */
export async function latency(pool, { rounds = 40, positions = POSITIONS } = {}) {
  const cancel = [], start = [], first = [];
  for (let i = 0; i < rounds; i++) {
    const fen = positions[i % positions.length];
    const low = Array.from({ length: pool.size * 3 }, (_, k) => pool.analyse(positions[(i + k + 1) % positions.length], { depth: 30, multipv: 3 }));
    await sleep(15 + (i * 7) % 20);
    let t = now(), tStart = 0, tFirst = 0;
    const j = pool.analyse(fen, { depth: 6, multipv: 3, priority: URGENT, onStart: () => { tStart = now(); }, onUpdate: () => { tFirst ||= now(); } });
    await j.promise;
    start.push(tStart - t); first.push(tFirst - t);
    await sleep(15);
    const running = low.filter((x) => x.state === 'running').slice(0, 1);
    t = now();
    for (const x of running) { x.cancel(); await x.promise; }
    cancel.push(now() - t);
    pool.cancelAll();
    await Promise.all(low.map((x) => x.promise));
  }
  return { cancel: summary(cancel), urgentStart: summary(start), urgentFirstLines: summary(first) };
}

/** Everything above, for a report. `spread` is the position list for the throughput test. */
export async function runSfBench({ sizes = [1, 2, 3, 4], depths = [6, 8, 10], spread = POSITIONS, onProgress = () => {} } = {}) {
  const res = { startup: {}, throughput: {} };
  for (const size of sizes) {
    const t = now();
    const pool = createSfPool({ size });
    await pool.ready;
    res.startup[size] = { firstMs: +(now() - t).toFixed(1) };
    await pool.allReady;
    res.startup[size].allMs = +(now() - t).toFixed(1);
    await throughput(pool, spread, { depth: 8 }); // warm code
    if (size === 1) { onProgress('depth'); res.timeToDepth = await timeToDepth(pool); }
    res.throughput[size] = {};
    for (const depth of depths) { onProgress(`size ${size} depth ${depth}`); res.throughput[size][depth] = await throughput(pool, spread, { depth }); }
    if (size === sizes[sizes.length - 1]) { onProgress('latency'); res.latency = await latency(pool); res.stats = pool.stats(); }
    await pool.dispose();
  }
  return res;
}
