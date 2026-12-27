// Per-position facts ("raw ingredients") in a bounded cache.
// A node keeps what Stockfish and the nets said about one position. Suggestions are built from it on demand,
// so changing the engine or the level needs no new search when the facts are already there.
import { parseFen, toFen, legalMoves, play, uciOf, sanOf, terminal, keyOf, findMove } from './brain-rules.js';
import { rank, wpOf } from './brain-choose.js';

let serial = 0;

export class Node {
  constructor(key, fen) {
    this.key = key;
    this.fen = fen;
    this.id = ++serial;
    this.ver = 1;            // grows with every new fact, stored suggestions carry it
    this.lines = new Map();  // uci -> { uci, cp?, mate?, depth, pv }, side to move's view
    this.bestAt = new Map(); // depth -> best score found at that depth
    this.top = null;         // { uci, depth } best move of the deepest search
    this.floor = null;       // see verdict() in brain-choose.js
    this.openDepth = 0;      // depth of the deepest finished search over all moves
    this.sweepDepth = 0;     // depth of the child sweep (positions where the bot is to move)
    this.pol = new Map();    // `${engineId}|${levelKey}` -> [{ uci, p }]
    this.san = new Map();
    this.sug = null;         // last built suggestion
    this.fresh = 0;          // when the last fact arrived
  }

  /** Same position, newer move counters. */
  setFen(fen) { this.fen = fen; this._pos = this._kids = undefined; this._order = null; }

  get pos() { return this._pos ??= parseFen(this.fen); }
  get moves() { return this._moves ??= legalMoves(this.pos); }
  get term() { return this._term === undefined ? (this._term = terminal(this.pos, this.moves)) : this._term; }
  get topLine() { return this.top ? this.lines.get(this.top.uci) : null; }

  /** Child positions, [{ uci, key, fen }]. */
  get kids() {
    return this._kids ??= this.moves.map((m) => {
      const fen = toFen(play(this.pos, m));
      return { uci: uciOf(m), key: keyOf(fen), fen };
    });
  }

  kid(uci) { return this.kids.find((k) => k.uci === uci) ?? null; }

  sanFor(uci) {
    let s = this.san.get(uci);
    if (s === undefined) {
      const m = findMove(this.pos, uci, this.moves);
      s = m ? sanOf(this.pos, m, this.moves) : uci;
      this.san.set(uci, s);
    }
    return s;
  }

  /**
   * Takes in Stockfish lines.
   * mode 'open' = a MultiPV search over all moves, 'check' = only the listed moves, 'group' = a check whose
   * best move may be taken as the best move of the position.
   */
  addLines(lines, depth, mode, full = true) {
    let changed = false;
    let facts = false; // anything a suggestion or a goal depends on
    let best = null;
    for (const l of lines) {
      if (!l || (l.cp == null && l.mate == null)) continue;
      const d = l.depth ?? depth;
      const old = this.lines.get(l.uci);
      const line = { uci: l.uci, depth: d, pv: l.pv?.length ? l.pv : [l.uci] };
      if (l.mate != null) line.mate = l.mate; else line.cp = l.cp;
      if (!old || d >= old.depth) {
        if (line.pv.length === 1 && old && old.pv.length > 1) line.pv = old.pv;
        this.lines.set(l.uci, line);
        changed = true;
      }
      if (!best || rank(line) > rank(best)) best = line;
    }
    if (!best) return false;
    if (mode !== 'check') {
      const b = this.bestAt.get(depth);
      if (!b || mode === 'open' || rank(best) > rank(b)) { this.bestAt.set(depth, best); facts = true; }
      if (!this.top || depth >= this.top.depth) { this.top = { uci: best.uci, depth }; facts = true; }
      if (mode === 'open') {
        if (depth > this.openDepth) { this.openDepth = depth; facts = true; }
        if (full && lines.length < this.moves.length && lines.length > 1 && (!this.floor || depth >= this.floor.depth)) {
          this.floor = { depth, line: lines.reduce((a, b2) => (rank(b2) < rank(a) ? b2 : a)), ucis: lines.map((l) => l.uci) };
          facts = true;
        }
      }
    }
    // A checked move can turn out better than the best move of an equally deep search.
    if (this.top) {
      const t = this.lines.get(this.top.uci);
      for (const l of lines) {
        const x = this.lines.get(l.uci);
        if (x && x.depth >= this.top.depth && x.depth >= t.depth && rank(x) > rank(this.topLine)) { this.top = { uci: x.uci, depth: this.top.depth }; facts = true; }
      }
    }
    // Stored suggestions and goal memos carry the version, so it must move with every fact, not only with a new line.
    if (changed || facts) this.ver++;
    return changed;
  }

  /** A search over all moves reached this depth (it can end without a new line). */
  opened(depth) { if (depth > this.openDepth) { this.openDepth = depth; this.ver++; } }

  /** Takes in a net's move chances. Moves that are not legal here are dropped, whatever the net says. */
  addPolicy(id, moves) {
    const legal = this._ucis ??= new Set(this.moves.map(uciOf));
    let ok = true;
    for (const m of moves) if (!legal.has(m.uci)) { ok = false; break; }
    this.pol.set(id, ok ? moves : moves.filter((m) => legal.has(m.uci)));
    this.ver++;
    this._order = null;
  }
}

/** LRU of nodes. */
export class Store {
  constructor(max) { this.max = max; this.map = new Map(); this.epoch = 1; this.pin = null; }

  /** Drops the oldest nodes. The pinned node (the position on the board) is never dropped. */
  trim() {
    for (let guard = 0; this.map.size > this.max && guard < 4; guard++) {
      const [key, node] = this.map.entries().next().value;
      this.map.delete(key);
      if (node === this.pin) this.map.set(key, node);
    }
  }

  peek(key) { return this.map.get(key) ?? null; }

  /**
   * Finds or makes the node and marks it as used. Think-ahead asks for the same nodes thousands of times per
   * position, so a node is moved to the fresh end only once per epoch (the brain starts a new epoch with every
   * new position on the board). The rest of the time this is one Map read.
   */
  get(key, fen) {
    let n = this.map.get(key);
    if (n) {
      if (n.used === this.epoch) return n;
      this.map.delete(key);
    } else n = new Node(key, fen);
    n.used = this.epoch;
    this.map.set(key, n);
    this.trim();
    return n;
  }

  /** Marks a node as used without a lookup. Puts it back when it was pushed out, so the object stays the one in use. */
  touch(node) {
    if (node.used === this.epoch && this.map.get(node.key) === node) return;
    node.used = this.epoch;
    this.map.delete(node.key);
    this.map.set(node.key, node);
    this.trim();
  }

  get size() { return this.map.size; }
}

/** A bot move's score as the score of the position after it, from the user's side. */
export function flipScore(l) {
  if (l.mate != null) return { mate: l.mate > 0 ? -(l.mate - 1) : -l.mate };
  return { cp: 0 - l.cp };
}

/** Move chances from Stockfish scores alone: a soft pick that prefers good moves but allows weaker ones. */
export function softScores(lines, temp = 0.05) {
  const out = new Map();
  let best = -1;
  for (const l of lines.values()) best = Math.max(best, wpOf(l));
  let sum = 0;
  for (const l of lines.values()) { const w = Math.exp((wpOf(l) - best) / temp) + 1e-4; out.set(l.uci, w); sum += w; }
  for (const [u, w] of out) out.set(u, w / sum);
  return out;
}
