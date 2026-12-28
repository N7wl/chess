// The engine registry. One list that the picker, the loader and the brain all read.
// Built-in entries live here. Extra entries come from app/engines/extra.json (docs/ENGINES.md).
// Pure, no DOM, runs in Node.

export const EXTRA_PATH = 'engines/extra.json';
export const MAX_EXTRA = 24;
// The rating range of the level slider, the same for the human net and for Stockfish at my level.
export const LEVEL_ELO = [1100, 2300];

const SF_WORKER = 'vendor/stockfish/stockfish-17.1-lite-single-03e3232.js';
const SF_SOURCE = 'https://github.com/nmrugg/stockfish.js';

// needs: what must be loaded for the choice, besides the Stockfish checker. 'net' is the human net.
const BUILT_IN = [
  {
    id: 'maia', name: 'Human', short: 'Human', kind: 'human', needs: 'net', hasLevels: true,
    license: 'MIT', source: 'https://github.com/CSSLab/maia3',
    note: 'The move a person of your level would find',
  },
  {
    id: 'balanced', name: 'Human and safe', short: 'Safe', kind: 'mode', needs: 'net', hasLevels: true,
    license: 'MIT and GPL-3.0', source: 'https://github.com/CSSLab/maia3',
    note: 'Human moves, but only the ones close to the best',
  },
  {
    id: 'stockfish', name: 'Strongest', short: 'Stockfish', kind: 'uci', needs: null, hasLevels: false, multipv: true,
    license: 'GPL-3.0', source: SF_SOURCE, worker: SF_WORKER,
    note: 'The best moves there are, from Stockfish 17',
  },
  {
    id: 'agree', name: 'Agree', short: 'Agree', kind: 'mode', needs: 'net', hasLevels: true,
    license: 'MIT and GPL-3.0', source: 'https://github.com/CSSLab/maia3',
    note: 'Only moves that a person would find and Stockfish likes too',
  },
  {
    id: 'sf-level', name: 'Stockfish at my level', short: 'My level', kind: 'uci', needs: 'uci', hasLevels: true, multipv: true,
    license: 'GPL-3.0', source: SF_SOURCE, worker: SF_WORKER,
    // The first option the build really has is used.
    levels: [
      { option: 'UCI_Elo', min: LEVEL_ELO[0], max: LEVEL_ELO[1], set: { UCI_LimitStrength: true } },
      { option: 'Skill Level', min: 0, max: 20 },
    ],
    note: 'Stockfish held back to the level on the slider',
  },
  {
    id: 'instant', name: 'Instant', short: 'Instant', kind: 'builtin', needs: null, hasLevels: false,
    license: 'GPL-3.0', source: '',
    note: 'A tiny engine on the page, nothing to load, answers at once',
  },
];

export const DEFAULT_ENGINE = 'maia';
// "Other engines", the switch in settings: how many may take part. Until the user ticks some it is the first two of
// the list that are not the picked engine. Leela costs about 30 MB and up to half a second of its own worker a move.
export const MAX_OTHERS = 3;
export const DEFAULT_OTHERS = ['maia', 'stockfish', 'lc0'];
export const CHECKER = 'stockfish';

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const isText = (v) => typeof v === 'string' && v.trim().length > 0 && !/[\r\n\0]/.test(v);
const clip = (s, n) => (s.trim().length > n ? `${s.trim().slice(0, n - 1).trimEnd()}\u2026` : s.trim());
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A path inside app/. No scheme, no host, no climbing out, no line breaks. */
export function safePath(p) {
  if (!isText(p)) return null;
  const s = p.trim().replace(/^\.\//, '');
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('/') || s.includes('\\') || /[?#\s]/.test(s)) return null;
  if (s.split('/').some((part) => part === '..' || part === '')) return null;
  return s;
}

/** UCI option pairs as text. Pairs that could carry a second command are dropped. */
export function cleanOptions(o) {
  const out = {};
  if (!plain(o)) return out;
  for (const [name, value] of Object.entries(o)) {
    if (!isText(name) || name.length > 64 || /\bvalue\b/i.test(name)) continue;
    if (!['string', 'number', 'boolean'].includes(typeof value)) continue;
    const text = String(value);
    if (/[\r\n\0]/.test(text) || text.length > 200 || (typeof value === 'number' && !Number.isFinite(value))) continue;
    out[name.trim()] = text;
  }
  return out;
}

function cleanLevels(l) {
  const list = (Array.isArray(l) ? l : [l]).filter(plain).map((x) => {
    if (!isText(x.option) || !Number.isFinite(x.min) || !Number.isFinite(x.max) || x.max < x.min) return null;
    return { option: x.option.trim(), min: x.min, max: x.max, set: cleanOptions(x.set) };
  }).filter(Boolean);
  return list.length ? list : null;
}

function cleanFiles(f) {
  if (!Array.isArray(f)) return [];
  const out = [];
  for (const x of f.slice(0, 64)) {
    const path = safePath(typeof x === 'string' ? x : x?.path);
    if (path) out.push({ path, bytes: Number.isFinite(x?.bytes) && x.bytes > 0 ? Math.floor(x.bytes) : 0 });
  }
  return out;
}

/**
 * One entry of extra.json -> a clean registry entry. Throws an Error with a plain reason when it cannot be used.
 * taken is the set of ids that are already in use.
 */
export function cleanExtra(raw, taken = new Set()) {
  if (!plain(raw)) throw new Error('not an object');
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID.test(id)) throw new Error('id must be lower case letters, digits and -, starting with a letter');
  if (taken.has(id)) throw new Error(`id ${id} is already taken`);
  if (!isText(raw.name)) throw new Error('name is missing');
  const worker = safePath(raw.worker);
  if (!worker) throw new Error('worker must be a path inside app/');
  if (!isText(raw.license)) throw new Error('license is missing');
  const levels = cleanLevels(raw.levels);
  const limit = (v, lo, hi, def) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : def);
  return {
    id, name: clip(raw.name, 24), short: clip(isText(raw.short) ? raw.short : raw.name.trim().split(/\s+/)[0], 10), kind: 'uci', needs: 'uci', extra: true,
    license: clip(raw.license, 40), source: isText(raw.source) ? clip(raw.source, 200) : '',
    worker, workerType: raw.workerType === 'module' ? 'module' : 'classic',
    options: cleanOptions(raw.options), multipv: raw.multipv === true,
    hasLevels: raw.hasLevels === true && !!levels, levels,
    note: isText(raw.note) ? clip(raw.note, 70) : '',
    files: cleanFiles(raw.files),
    depth: limit(raw.depth, 1, 30, null), movetime: limit(raw.movetime, 20, 2000, null),
    // stop false: the engine cannot hear `stop` while it searches. Its worker ends every search by itself
    // after maxMoveTimeMs at the latest, and the only instant stop is to end the worker and start a new one.
    stop: raw.stop !== false, maxMoveTimeMs: limit(raw.maxMoveTimeMs, 20, 5000, null),
  };
}

/**
 * The engines whose move is shown next to the one of the picked engine. ticked is the saved choice, or null
 * for the default. The picked engine and ids that are not installed are left out.
 */
export function otherEngines(registry, picked, ticked = null) {
  return (ticked ?? DEFAULT_OTHERS).filter((id, i, all) => id !== picked && registry.has(id) && all.indexOf(id) === i)
    .slice(0, ticked ? MAX_OTHERS : 2);
}

/** The parsed content of extra.json -> { entries, problems }. Never throws. */
export function readExtra(json, taken = new Set(BUILT_IN.map((e) => e.id))) {
  const entries = [], problems = [];
  if (json == null) return { entries, problems };
  if (!Array.isArray(json)) return { entries, problems: ['extra.json must be an array'] };
  const used = new Set(taken);
  json.slice(0, MAX_EXTRA).forEach((raw, i) => {
    try {
      const e = cleanExtra(raw, used);
      used.add(e.id);
      entries.push(e);
    } catch (err) {
      problems.push(`entry ${i}${typeof raw?.id === 'string' ? ` (${raw.id.slice(0, 40)})` : ''}: ${err?.message ?? err}`);
    }
  });
  if (json.length > MAX_EXTRA) problems.push(`only the first ${MAX_EXTRA} entries are read`);
  return { entries, problems };
}

export const builtIn = () => BUILT_IN.map((e) => ({ options: {}, files: [], multipv: false, extra: false, stop: true, maxMoveTimeMs: null, ...e }));

/**
 * The registry object. Extra entries can be added once they are fetched, the list keeps its order:
 * built-in first, then the extras in file order.
 */
export function createRegistry(extra = []) {
  let list = builtIn();
  const reg = {
    list: () => list.map((e) => ({ ...e })),
    get: (id) => list.find((e) => e.id === id) ?? null,
    has: (id) => list.some((e) => e.id === id),
    /** Add what readExtra() gave. Returns the problems, for the console. */
    addExtra(json) {
      const { entries, problems } = readExtra(json, new Set(list.map((e) => e.id)));
      list = list.concat(entries);
      return problems;
    },
  };
  if (extra?.length) reg.addExtra(extra);
  return reg;
}

/**
 * Fetch extra.json once and add its entries. Resolves to the problems found, never rejects.
 * A missing file, an empty file and a network error all mean "no extra engines".
 */
export async function loadExtra(registry, { fetch: get = globalThis.fetch, url, timeoutMs = 8000 } = {}) {
  try {
    const stop = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = stop ? setTimeout(() => stop.abort(), timeoutMs) : null;
    let text;
    try {
      const res = await get(url, stop ? { signal: stop.signal } : undefined);
      if (!res || !res.ok) return [];
      text = await res.text();
    } finally { clearTimeout(timer); }
    if (!text.trim()) return [];
    let json;
    try { json = JSON.parse(text); } catch (err) { return [`extra.json is not valid JSON (${err.message})`]; }
    return registry.addExtra(json);
  } catch (err) {
    return [`extra.json could not be read (${err?.message ?? err})`];
  }
}

/**
 * The value of the level option for a slider position. advertised is what the engine printed for
 * the option ({ min, max }) or null.
 */
export function levelValue(spec, level, advertised) {
  const l = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0.5;
  let v = Math.round(spec.min + l * (spec.max - spec.min));
  if (Number.isFinite(advertised?.min)) v = Math.max(advertised.min, v);
  if (Number.isFinite(advertised?.max)) v = Math.min(advertised.max, v);
  return v;
}

/** What the picker shows. states: id -> 'ready' | 'loading' | 'failed' | undefined, texts: id -> progress words. */
export function pickerList(registry, states = {}, texts = {}) {
  return registry.list().map((e) => ({
    id: e.id, name: e.name, short: e.short ?? e.name, kind: e.kind, hasLevels: !!e.hasLevels, license: e.license, source: e.source,
    note: e.note, extra: !!e.extra, state: states[e.id] ?? '', ...(texts[e.id] ? { loadText: texts[e.id] } : {}),
  }));
}
