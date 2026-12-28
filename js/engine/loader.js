// The loading rule (docs/ENGINES.md, part 3). Stockfish, the checker, is not handled here, it is always loaded.
// Besides it only what the chosen picker entry needs is alive: the human net, or one UCI worker, or nothing.
// An engine is loaded when it is picked and the one before it is shut down. Pure, runs in Node with fakes.
// The switch "Other engines" can keep up to three more alive (setOthers). They are loaded one after the other, once
// the picked engine is up, and an engine that is both wanted and picked is loaded once.
//
//   nets, proposers   Maps the brain reads live (id -> engine). The loader fills and empties them.
//   spares            the same kind of map for the engines that are only there for setOthers
//   createNet(id)     -> net engine { ready, policy, dispose }
//   createUci(entry)  -> UCI engine { ready, policy, dispose }
//   fetchFiles(entry, onText)  optional, saves the files of an extra engine first and reports progress words
//   onChange()        the states changed, draw the picker again
//   onLoaded(id), onFailed(entry, err)
//   onOther(id, engine, err)   one of the other engines is ready, or failed with err
//   onMoved()         a loaded engine went from "other" to "picked" or back, the brain has to look again

export function createEngineLoader({
  registry, nets, proposers, spares = new Map(), createNet, createUci, fetchFiles = null,
  onChange = () => {}, onLoaded = () => {}, onFailed = () => {}, onOther = () => {}, onMoved = () => {}, netId = 'maia',
}) {
  const units = new Map(); // 'net' or 'uci:<id>' -> { key, state, engine, text, promise }
  let chosen = null;
  let others = [];
  let turn = 0; // goes up when the wanted engines change, an older round of loading then stops
  let disposed = false;

  const keyOf = (entry) => (entry?.needs === 'net' ? 'net' : entry?.needs === 'uci' ? `uci:${entry.id}` : null);
  const tell = () => { try { onChange(); } catch (e) { console.error(e); } };

  function drop(key) {
    const unit = units.get(key);
    if (!unit) return;
    units.delete(key);
    release(unit);
  }

  const idOf = (unit) => (unit.key === 'net' ? netId : unit.key.slice(4));
  const isPicked = (unit) => keyOf(registry.get(chosen)) === unit.key;

  /** Puts a loaded engine in the map of its role. Returns true when it was in another one. */
  function place(unit) {
    if (!unit.engine) return false;
    const home = !isPicked(unit) ? spares : unit.key === 'net' ? nets : proposers, id = idOf(unit);
    if (home.get(id) === unit.engine) return false;
    for (const map of [nets, proposers, spares]) if (map.get(id) === unit.engine) map.delete(id);
    home.set(id, unit.engine);
    return true;
  }

  function release(unit) {
    const id = idOf(unit);
    for (const map of [nets, proposers, spares]) if (unit.engine && map.get(id) === unit.engine) map.delete(id);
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
      place(unit);
      await engine.ready;
      if (units.get(unit.key) !== unit) return false;
      unit.state = 'ready';
      unit.text = '';
      tell();
      try { if (isPicked(unit)) onLoaded(entry.id, engine); else onOther(entry.id, engine); } catch (e) { console.error(e); }
      return true;
    } catch (err) {
      if (units.get(unit.key) !== unit) return false;
      unit.state = 'failed';
      unit.text = '';
      unit.error = err;
      release(unit);
      tell();
      try { if (isPicked(unit)) onFailed(entry, err); else onOther(entry.id, null, err); } catch (e) { console.error(e); }
      return false;
    }
  }

  /**
   * The user picked this entry (or it is the saved choice at the start). Resolves to true when what it
   * needs is ready, false when it failed or another pick came first. Never rejects.
   * also is the new list of other engines when it changes with the pick, so nothing is loaded twice.
   */
  function select(id, also = others) {
    const entry = registry.get(id);
    if (!entry || disposed) return Promise.resolve(false);
    chosen = id;
    others = also;
    const key = keyOf(entry), wanted = new Set([key, ...others.map((o) => keyOf(registry.get(o)))]);
    for (const other of [...units.keys()]) if (!wanted.has(other)) drop(other); // the one before is shut down
    let moved = false;
    for (const unit of units.values()) moved = place(unit) || moved;
    if (moved) { try { onMoved(); } catch (e) { console.error(e); } }
    const done = key ? get(key, entry) : Promise.resolve(true);
    tell();
    loadOthers(done);
    return done;
  }

  function get(key, entry) {
    let unit = units.get(key);
    if (!unit || unit.state === 'failed') { // a second tap on a failed engine tries again
      unit = { key, state: 'loading', engine: null, text: '' };
      units.set(key, unit);
      unit.promise = load(unit, entry);
    }
    return unit.promise;
  }

  async function loadOthers(picked) {
    const mine = ++turn;
    if (!others.length) return;
    await picked;
    for (const id of others) {
      if (disposed || mine !== turn) return;
      const entry = registry.get(id), key = keyOf(entry);
      if (key && !units.has(key)) await get(key, entry);
    }
  }

  /** The engines wanted besides the picked one, [] for none. What is no longer wanted is shut down. */
  function setOthers(ids) {
    const next = [...ids];
    if (next.join() === others.join()) return;
    if (chosen) select(chosen, next); else others = next;
  }

  const stateOf = (entry) => {
    if (!entry) return '';
    const key = keyOf(entry);
    return key ? units.get(key)?.state ?? '' : 'ready';
  };

  return {
    select,
    setOthers,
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
