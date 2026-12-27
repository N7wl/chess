// The moves of the game that is being followed, from its first move. The human net plays more like a person
// when it knows how the game went (engine/human, priorMoves). Pure, runs in Node.
// A game that was joined in the middle has no known first moves, then priorFor() gives null and the net
// works from the position alone.
import { Chess } from './chess.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const key = (fen) => fen.split(' ').slice(0, 4).join(' ');
const step = (game, uci) => game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });

export function createGameLine() {
  let game = null, moves = [], next = null;
  const at = new Map();                 // position -> how many moves lead to it

  function clear() { game = null; moves = []; next = null; at.clear(); }
  function begin() { game = new Chess(); moves = []; next = null; at.clear(); at.set(key(game.fen()), 0); }
  function push(uci, fen) {
    try { step(game, uci); } catch { clear(); return; }
    if (key(game.fen()) !== key(fen)) { clear(); return; }
    moves.push(uci); next = null;
    at.set(key(fen), moves.length);
  }
  function pop() {
    at.delete(key(game.fen()));
    game.undo(); moves.pop(); next = null;
  }

  return {
    /** Give it every tracker event, in order. */
    feed(e) {
      if (!e) return;
      if (e.type === 'start') { if (!e.joined && key(e.fen) === key(START)) begin(); else clear(); return; }
      if (!game) return;
      if (e.type === 'move') push(e.uci, e.fen);
      else if (e.type === 'takeback') { if (!moves.length) clear(); else { pop(); if (key(game.fen()) !== key(e.fen)) clear(); } }
      else if (e.type === 'correction') {
        // the last move was another one, or the whole board was read again
        if (e.uci && moves.length && !e.reread) { pop(); push(e.uci, e.fen); } else if (key(game.fen()) !== key(e.fen)) clear();
      } else if (e.type === 'read' && e.kept === false) clear();
    },
    /**
     * The moves from the start position for a question about this position: all of them when it is a position of
     * the game or one move after the newest one, null when the game is not known from its start or the position is not near it.
     */
    priorFor(fen) {
      if (!game) return null;
      const k = key(fen), n = at.get(k);
      if (n != null) return moves.slice(0, n);
      if (!next) {
        next = new Set();
        for (const m of game.moves({ verbose: true })) next.add(key(m.after));
      }
      return next.has(k) ? moves.slice() : null;
    },
    moves: () => moves.slice(),
    known: () => game !== null,
    clear,
  };
}
