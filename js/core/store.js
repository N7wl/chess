// Settings and calibration store. Reads come from memory. set() only updates memory and marks the key
// dirty. Serialising and storage writes happen later in a debounced (and, in browsers, idle) callback,
// so nothing here touches storage on the per-frame fast path.
//
// const store = createStore();
// store.get('level'); store.set('level', 0.7); store.reset('corners'); store.reset();
// const off = store.subscribe('engine', (value, key) => {});   // or store.subscribe((value, key) => {})
// store.setFor('grabberModes', deviceKey, 'webgl'); store.getFor('grabberModes', deviceKey);
//
// Values are kept by reference. Treat what get() returns as read-only and pass a new object to set().

const isId = (v) => typeof v === 'string' && v.length > 0;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const GRABBER_MODES = new Set(['webgl', '2d', 'webcodecs', 'planes']);

// Raise `v` when the meaning or shape of one entry changes. Saved data with another version is ignored.
// null means "not known yet", so the caller picks or measures.
export const SCHEMA = {
  engine: { v: 1, def: () => null, ok: (x) => x === null || isId(x) },
  level: { v: 1, def: () => 0.5, ok: (x) => Number.isFinite(x) && x >= 0 && x <= 1 },
  corners: { v: 1, def: () => null, ok: (x) => x === null || (Array.isArray(x) && x.length === 4 && x.every(isPoint)) },
  calibration: { v: 1, def: () => null, ok: (x) => x === null || isPlain(x) },
  grabberModes: { v: 1, def: () => ({}), ok: (x) => isPlain(x) && Object.values(x).every((m) => GRABBER_MODES.has(m)) },
  netBackend: { v: 1, def: () => null, ok: (x) => x === null || isId(x) },
  speak: { v: 1, def: () => false, ok: (x) => typeof x === 'boolean' },
  winBar: { v: 1, def: () => true, ok: (x) => typeof x === 'boolean' },         // the thin bar that shows who is winning
  others: { v: 1, def: () => false, ok: (x) => typeof x === 'boolean' },        // show what other engines would play too
  otherEngines: { v: 1, def: () => null, ok: (x) => x === null || (Array.isArray(x) && x.length <= 3 && x.every(isId)) },   // the ticked ones, null for the default
  arrows: { v: 1, def: () => 'coloured', ok: (x) => x === 'coloured' || x === 'plain' },   // how their moves look on the board
  stronger: { v: 1, def: () => true, ok: (x) => typeof x === 'boolean' },       // show Stockfish's move when it is clearly better
  reply: { v: 1, def: () => false, ok: (x) => typeof x === 'boolean' },         // show the likely reply of the other side
  oppRating: { v: 1, def: () => 1200, ok: (x) => Number.isInteger(x) && x >= 400 && x <= 2800 },   // how strong the other side is, for that guess
  premove: { v: 1, def: () => false, ok: (x) => typeof x === 'boolean' },       // show a safe premove while the other side thinks
  theme: { v: 1, def: () => 'dark', ok: (x) => x === 'dark' || x === 'light' },
  cameraUsed: { v: 1, def: () => false, ok: (x) => typeof x === 'boolean' },   // the camera ran here before, so it may start by itself
  camera: { v: 1, def: () => null, ok: (x) => x === null || isId(x) },          // the back camera the user switched to, by device id
  // per camera: 'big' when this phone was measured to read the bigger camera picture just as fast, 'small' when not
  cameraSizes: { v: 1, def: () => ({}), ok: (x) => isPlain(x) && Object.values(x).every((m) => m === 'big' || m === 'small') },
};

// Typed arrays do not survive plain JSON, and the tracker calibration may hold them.
const TYPED = { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array };
const pack = (_k, v) => {
  const name = ArrayBuffer.isView(v) ? v.constructor.name : null;
  return name && Object.hasOwn(TYPED, name) ? { $typed: name, data: Array.from(v) } : v;
};
const unpack = (_k, v) =>
  isPlain(v) && Object.hasOwn(TYPED, v.$typed) && Array.isArray(v.data) ? TYPED[v.$typed].from(v.data) : v;

function defaultStorage() {
  // Only reading the property can throw when the browser blocks site data.
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function whenIdle(fn) {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 1000 });
  else fn();
}

export function createStore({ storage = defaultStorage(), prefix = 'chess-helper.', delayMs = 400, maxWaitMs = 3000, onError = null } = {}) {
  const values = {};
  const dirty = new Set();
  const listeners = new Map(); // key or '*' -> Set of functions
  let timer = null;
  let firstSetAt = 0;
  let lastSetAt = 0;

  const report = (err, key) => { if (onError) onError(err, key); };
  const spec = (key) => {
    if (!Object.hasOwn(SCHEMA, key)) throw new Error(`unknown store key: ${key}`);
    return SCHEMA[key];
  };

  function load(key) {
    const { v, def, ok } = SCHEMA[key];
    try {
      const text = storage?.getItem(prefix + key);
      if (typeof text === 'string') {
        const saved = JSON.parse(text, unpack);
        if (saved?.v === v && ok(saved.data)) return saved.data;
      }
    } catch (err) { report(err, key); }
    return def();
  }

  function flush() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    for (const key of dirty) {
      dirty.delete(key);
      try { storage?.setItem(prefix + key, JSON.stringify({ v: SCHEMA[key].v, data: values[key] }, pack)); }
      catch (err) { report(err, key); } // full or blocked storage, the value still works from memory
    }
  }

  // The timer is re-armed when it fires, not on every set, so many quick sets cost almost nothing.
  function arm(ms) {
    timer = setTimeout(() => {
      timer = null;
      const now = performance.now();
      const wait = Math.min(lastSetAt + delayMs, firstSetAt + maxWaitMs) - now;
      if (wait > 1) arm(wait);
      else whenIdle(flush);
    }, ms);
    timer?.unref?.(); // Node only, do not keep the process alive
  }

  function change(key, value) {
    values[key] = value;
    lastSetAt = performance.now();
    if (dirty.size === 0) firstSetAt = lastSetAt;
    dirty.add(key);
    if (timer === null) arm(delayMs);
    for (const name of [key, '*']) {
      for (const fn of listeners.get(name) ?? []) {
        try { fn(value, key); } catch (err) { report(err, key); }
      }
    }
  }

  function get(key) { spec(key); return values[key]; }

  // Returns false and keeps the old value when the new one is not valid.
  function set(key, value) {
    if (!spec(key).ok(value)) return false;
    if (value === values[key] && !isPlain(value) && !Array.isArray(value)) return true;
    change(key, value);
    return true;
  }

  // Helpers for entries that hold one value per device.
  const getFor = (key, id) => { const map = get(key); return isPlain(map) && Object.hasOwn(map, id) ? map[id] : null; };
  const setFor = (key, id, value) => (getFor(key, id) === value ? true : set(key, { ...get(key), [id]: value }));

  function subscribe(key, fn) {
    if (typeof key === 'function') { fn = key; key = '*'; } else spec(key);
    if (!listeners.has(key)) listeners.set(key, new Set());
    listeners.get(key).add(fn);
    return () => { listeners.get(key).delete(fn); };
  }

  function reset(key) {
    if (key !== undefined) spec(key);
    for (const k of key === undefined ? Object.keys(SCHEMA) : [key]) change(k, SCHEMA[k].def());
  }

  for (const key of Object.keys(SCHEMA)) values[key] = load(key);

  // Phones kill background pages without warning, so save when the page is hidden.
  const doc = globalThis.document;
  const onHide = () => { if (doc.visibilityState === 'hidden') flush(); };
  doc?.addEventListener?.('visibilitychange', onHide);
  globalThis.addEventListener?.('pagehide', flush);

  function dispose() {
    flush();
    doc?.removeEventListener?.('visibilitychange', onHide);
    globalThis.removeEventListener?.('pagehide', flush);
    listeners.clear();
  }

  return { get, set, getFor, setFor, subscribe, reset, flush, dispose };
}
