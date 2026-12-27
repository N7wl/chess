// Finds the earlier positions of a position. The networks were trained with the last seven positions as input and guess
// 1 to 3 more moves in a hundred with them (docs/human.md). The brain asks with plain FENs, up to two half moves ahead of
// the game, so the path from the game to the asked position is found here.
import { parseFen, toFen, legalMoves, play, keyOf } from '../brain-rules.js';

export function createPast() {
  let game = []; // FENs, oldest first, the last one is on the board
  let at = new Map(); // key -> place in game
  let last = null; // { fen, pos, kids }

  const node = (pos, fen) => ({ pos, fen, kids: null });
  const kidsOf = (n) => {
    if (!n.kids) {
      n.kids = new Map();
      for (const m of legalMoves(n.pos)) { const q = play(n.pos, m); const fen = toFen(q); n.kids.set(keyOf(fen), node(q, fen)); }
    }
    return n.kids;
  };
  const differ = (a, b, most) => {
    let d = 0;
    for (let s = 0; s < 120; s++) if (a[s] !== b[s] && ++d > most) return true;
    return false;
  };
  /** Does one legal move lead from node n to the board b? */
  const leadsTo = (n, b) => {
    if (differ(n.pos.b, b, 4)) return false; // a move changes two squares, three en passant, four when castling
    n.moves ??= legalMoves(n.pos);
    return n.moves.some((m) => !b[m.from] && b[m.to] !== n.pos.b[m.to] && !differ(play(n.pos, m).b, b, 0));
  };

  return {
    /** @param {string[]} fens the game so far, oldest first, with the position on the board at the end */
    set(fens) {
      game = fens.slice(-16);
      at = new Map(game.map((f, i) => [keyOf(f), i]));
      const fen = game[game.length - 1];
      try { last = fen ? node(parseFen(fen), fen) : null; } catch { last = null; }
    },
    /** Earlier positions, oldest first, or null when the position is not part of the game or one or two moves on. */
    of(fen) {
      if (!last) return null;
      const key = keyOf(fen);
      const i = at.get(key);
      if (i !== undefined) return i ? game.slice(0, i) : null;
      const kids = kidsOf(last);
      if (kids.has(key)) return game;
      const pos = parseFen(fen);
      if (pos.turn !== last.pos.turn) return null;
      for (const k of kids.values()) if (leadsTo(k, pos.b)) return [...game, k.fen];
      return null;
    },
  };
}
