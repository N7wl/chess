// The loading rule (docs/ENGINES.md, part 3). Stockfish, the checker, is not handled here, it is always loaded.
// Besides it only what the chosen picker entry needs is alive: the human net, or one UCI worker, or nothing.
// An engine is loaded when it is picked and the one before it is shut down. Pure, runs in Node with fakes.
//
//   nets, proposers   Maps the brain reads live (id -> engine). The loader fills and empties them.
//   createNet(id)     -> net engine { ready, policy, dispose }
//   createUci(entry)  -> UCI engine { ready, policy, dispose }
//   fetchFiles(entry, onText)  optional, saves the files of an extra engine first and reports progress words
//   onChange()        the states changed, draw the picker again
//   onLoaded(id), onFailed(entry, err)

export function createEngineLoader({
  registry, nets, proposers, createNet, createUci, fetchFiles = null,
  onChange = () => {}, onLoaded = () => {}, onFailed = () => {}, netId = 'maia',
}) {
  const units = new Map(); // 'net' or 'uci:<id>' -> { key, state, engine, text, promise }
  let chosen = null;
  let disposed = false;

  const keyOf = (entry) => (entry?.needs === 'net' ? 'net' : entry?.needs === 'uci' ? `uci:${entry.id}` : null);
  const tell = () => { try { onChange(); } catch (e) { console.error(e); } };

  function drop(key) {
    const unit = units.get(key);
    if (!unit) return;
    units.delete(key);
    release(unit);
  }

  function release(unit) {
    const map = unit.key === 'net' ? nets : proposers;
    const id = unit.key === 'net' ? netId : unit.key.slice(4);
    if (unit.engine && map.get(id) === unit.engine) map.delete(id);
    try { Promise.resolve(unit.engine?.dispose?.()).catch(() => {}); } catch { /* already gone */ }
    unit.engine = null;
  }

  async function load(unit, entry) {
    try {
      if (unit.key !== 'net' && fetchFiles) {
        // Best effort. Without the saved copy the worker still loads its files from the network.
        await Promise.resolve(fetchFiles(entry, (text) => {
          if (units.get(unit.key) !== unit) return;
          unit.text = text;
          tell();
        })).catch(() => {});
      }
      if (units.get(unit.key) !== unit) return false; // another engine was picked meanwhile
      const engine = unit.key === 'net' ? createNet(netId) : createUci(entry);
      unit.engine = engine;
      // In the brain's hands at once. It waits for engine.ready by itself and Stockfish answers until then.
      (unit.key === 'net' ? nets : proposers).set(unit.key === 'net' ? netId : entry.id, engine);
      await engine.ready;
      if (units.get(unit.key) !== unit) return false;
      unit.state = 'ready';
      unit.text = '';
      tell();
      try { onLoaded(entry.id, engine); } catch (e) { console.error(e); }
      return true;
    } catch (err) {
      if (units.get(unit.key) !== unit) return false;
      unit.state = 'failed';
      unit.text = '';
      unit.error = err;
      release(unit);
      tell();
      try { onFailed(entry, err); } catch (e) { console.error(e); }
      return false;
    }
  }

  /**
   * The user picked this entry (or it is the saved choice at the start). Resolves to true when what it
   * needs is ready, false when it failed or another pick came first. Never rejects.
   */
  function select(id) {
    const entry = registry.get(id);
    if (!entry || disposed) return Promise.resolve(false);
    chosen = id;
    const key = keyOf(entry);
    for (const other of [...units.keys()]) if (other !== key) drop(other); // the one before is shut down
    if (!key) { tell(); return Promise.resolve(true); }
    let unit = units.get(key);
    if (!unit || unit.state === 'failed') { // a second tap on a failed engine tries again
      unit = { key, state: 'loading', engine: null, text: '' };
      units.set(key, unit);
      unit.promise = load(unit, entry);
    }
    tell();
    return unit.promise;
  }

  const stateOf = (entry) => {
    if (!entry) return '';
    const key = keyOf(entry);
    return key ? units.get(key)?.state ?? '' : 'ready';
  };

  return {
    select,
    get chosen() { return chosen; },
    /** id -> 'ready' | 'loading' | 'failed' | '' (not loaded) for every entry of the registry. */
    states: () => Object.fromEntries(registry.list().map((e) => [e.id, stateOf(e)])),
    /** id -> progress words of an engine that is being fetched. */
    texts() {
      const out = {};
      for (const e of registry.list()) {
        const text = units.get(keyOf(e))?.text;
        if (text) out[e.id] = text;
      }
      return out;
    },
    state: (id) => stateOf(registry.get(id)),
    /** What is alive right now, for the tests and the debug hook. */
    loaded: () => [...units.values()].filter((u) => u.engine).map((u) => (u.key === 'net' ? netId : u.key.slice(4))),
    engine: (id) => units.get(keyOf(registry.get(id)))?.engine ?? null,
    dispose() {
      disposed = true;
      for (const key of [...units.keys()]) drop(key);
    },
  };
}
