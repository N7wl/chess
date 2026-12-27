// Module worker around core.js. Imports only relative paths, because import maps do not reach workers.
import { createCore } from './core.js';

let core = null;
const say = (m, move) => self.postMessage(m, move);

self.onmessage = async ({ data }) => {
  const { id, call, args } = data;
  try {
    if (call === 'start') {
      core = createCore({ ...args[0], onChange: (info) => say({ info }) });
      await core.start(args[1]);
      say({ id, ok: core.info() });
      await core.settle();
      say({ settled: core.info() });
      return;
    }
    if (call === 'policy') {
      // Moves as one string and the chances as one array, much cheaper to send than a thousand small objects.
      const res = await core.policy(...args);
      const p = new Float32Array(res.reduce((n, r) => n + r.length, 0));
      let at = 0;
      const moves = res.map((r) => { for (const m of r) p[at++] = m.p; return r.map((m) => m.uci).join(' '); });
      say({ id, ok: { moves, p } }, [p.buffer]);
      return;
    }
    say({ id, ok: await core[call](...args) });
  } catch (e) { say(id ? { id, error: String(e?.message ?? e) } : { settled: null }); }
};
say({ hello: true });
