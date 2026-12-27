// What the app keeps on the phone between visits. One localStorage key per item, all under one prefix.
// Everything is optional. A phone in private mode, a full store or a broken value never stops the app.

const PREFIX = 'chessHelper.';
/** Bump when the shape of a stored item changes, old values are then ignored. */
const VERSION = 1;

/**
 * @param {Storage} [storage] defaults to localStorage, tests pass a fake
 * @returns {{ get: (key: string, fallback?: any) => any, set: (key: string, value: any) => boolean, remove: (key: string) => void, keys: () => string[] }}
 */
export function createStore(storage) {
  let ls = storage;
  if (!ls) {
    try { ls = globalThis.localStorage; } catch { ls = null; } // Safari throws when cookies are blocked
  }
  const mem = new Map(); // used when there is no storage, so one visit still behaves the same
  return {
    get(key, fallback = null) {
      try {
        const raw = ls ? ls.getItem(PREFIX + key) : mem.get(key);
        if (raw == null) return fallback;
        const box = JSON.parse(raw);
        return box && box.v === VERSION && box.data !== undefined ? box.data : fallback;
      } catch { return fallback; }
    },
    set(key, value) {
      const raw = JSON.stringify({ v: VERSION, t: Date.now(), data: value });
      try {
        if (ls) ls.setItem(PREFIX + key, raw); else mem.set(key, raw);
        return true;
      } catch { return false; }
    },
    remove(key) {
      try { if (ls) ls.removeItem(PREFIX + key); else mem.delete(key); } catch { /* nothing to do */ }
    },
    keys() {
      try {
        if (!ls) return [...mem.keys()];
        const out = [];
        for (let i = 0; i < ls.length; i++) { const k = ls.key(i); if (k && k.startsWith(PREFIX)) out.push(k.slice(PREFIX.length)); }
        return out;
      } catch { return []; }
    },
  };
}

/** The items the controller stores. Listed here so docs/app.md and the code agree. */
export const KEYS = {
  settings: 'settings',       // { engineId, level, picked }  picked is true once the user chose an engine by hand
  grab: 'grab',               // { mode, aa, readback, ms, ua }  winner of the grabber benchmark on this device
  calibration: 'calibration', // tracker.exportCalibration(), the learned looks of squares and pieces
  corners: 'corners',         // { corners, width, height }  where the board was in the camera picture last time
  timings: 'timings',         // rolling summary of the step delays, read by the speed test page
};
