// The engine list of the picker, and loading of the net engines in the background.
// Stockfish is always there (the brain owns it). The human engine module may be missing in a build, may fail
// to load on a phone, or one of its nets may fail. Whatever happens the app goes on with what works.

export const STOCKFISH = { id: 'stockfish', name: 'Stockfish', kind: 'classic', hasLevels: false };

/** The brain needs `id` and `kind` on the engine object. The contract only promises them in listEngines(). */
function withIdentity(engine, meta) {
  if (engine.id === meta.id && engine.kind) return engine;
  return {
    id: meta.id,
    name: meta.name,
    kind: meta.kind || 'human',
    ready: engine.ready,
    policy: (fens, o) => engine.policy(fens, o),
    levelKey: typeof engine.levelKey === 'function' ? (l) => engine.levelKey(l) : undefined,
    maxBatch: engine.maxBatch,
    get backend() { return engine.backend; },
    benchmark: () => engine.benchmark?.(),
    raw: engine,
  };
}

/**
 * @param {object} o
 * @param {object} o.brain                         brain with setNetEngine
 * @param {() => Promise<object>} o.load           imports the human engine module (listEngines, createNetEngine)
 * @param {() => void} [o.onChange]                the list or a status changed
 * @param {(msg: string, err?: any) => void} [o.log]
 * @param {'auto'|'wasm'|'webgpu'} [o.backend]
 * @param {(fn: () => any) => Promise<any>} [o.gate]  runs worker starts one at a time, see gate.js
 */
export function createEngines({ brain, load, onChange = () => {}, log = () => {}, backend = 'auto', gate = (fn) => Promise.resolve().then(fn) }) {
  /** @type {{ id: string, name: string, kind: string, hasLevels: boolean, status?: 'loading' | 'failed', license?: string }[]} */
  const nets = [];
  let mod = null;
  let moduleState = 'idle'; // 'idle' | 'loading' | 'ready' | 'missing'
  let failure = '';

  async function loadOne(entry) {
    entry.status = 'loading';
    onChange();
    try {
      const made = await mod.createNetEngine(entry.id, { backend });
      await made.ready;
      const engine = withIdentity(made, entry);
      brain.setNetEngine(engine);
      entry.status = undefined;
      entry.backend = made.backend;
      log(`engine ${entry.id} ready${made.backend ? ` (${made.backend})` : ''}`);
    } catch (e) {
      entry.status = 'failed';
      failure = `${entry.name} did not load`;
      log(`engine ${entry.id} failed`, e);
    }
    onChange();
  }

  return {
    /**
     * Loads the module and then every engine it lists, one at a time (several workers started together can
     * fail on WebKit). The human engine goes first, then the one the user picked, then the rest.
     * Never throws.
     * @param {string|null} wanted  engine id from the saved settings
     */
    async start(wanted) {
      if (moduleState !== 'idle') return;
      moduleState = 'loading';
      try {
        mod = await gate(load);
        const metas = await mod.listEngines();
        for (const m of metas) nets.push({ id: m.id, name: m.name || m.id, kind: m.kind || 'human', hasLevels: m.hasLevels ?? m.kind === 'human', license: m.license, status: 'loading' });
        moduleState = 'ready';
      } catch (e) {
        moduleState = 'missing';
        log('no human engine in this build, Stockfish only', e);
        onChange();
        return;
      }
      onChange();
      const rank = (e) => (e.kind === 'human' ? 0 : e.id === wanted ? 1 : 2);
      const order = [...nets].sort((a, b) => rank(a) - rank(b));
      for (const entry of order) await gate(() => loadOne(entry));
    },
    /** What the picker shows: Stockfish and every net that loaded or is still loading. */
    list() {
      return [...nets.filter((e) => e.status !== 'failed'), STOCKFISH];
    },
    /** The engine to use when the user never picked one: the human engine when there is one. */
    defaultId() {
      const human = nets.find((e) => e.kind === 'human' && e.status !== 'failed');
      return human ? human.id : STOCKFISH.id;
    },
    has: (id) => id === STOCKFISH.id || nets.some((e) => e.id === id && e.status !== 'failed'),
    get moduleState() { return moduleState; },
    get failure() { return failure; },
    nets,
  };
}
