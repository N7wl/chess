// Small opening book. Lines are SAN main lines, replayed once at load.
import { Chess } from '../core/chess.js';

// [name, weight, moves]
export const LINES = [
  ['Italian Game, Giuoco Piano', 10, 'e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O Re1 a6 a4 Ba7'],
  ['Italian Game, Two Knights Defense', 7, 'e4 e5 Nf3 Nc6 Bc4 Nf6 d3 Be7 O-O O-O Re1 d6 a4 Na5 Ba2 c5'],
  ['Ruy Lopez, Closed', 10, 'e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O'],
  ['Ruy Lopez, Berlin Defense', 7, 'e4 e5 Nf3 Nc6 Bb5 Nf6 O-O Nxe4 d4 Nd6 Bxc6 dxc6 dxe5 Nf5 Qxd8+ Kxd8'],
  ['Scotch Game, Mieses Variation', 5, 'e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6 Nxc6 bxc6 e5 Qe7 Qe2 Nd5 c4 Ba6'],
  ['Scotch Game, Classical Variation', 5, 'e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Bc5 Be3 Qf6 c3 Nge7 Bc4 Ne5 Be2 Qg6'],
  ['Sicilian Defense, Najdorf Variation', 10, 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3 Be7'],
  ['Sicilian Defense, Dragon Variation', 5, 'e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6 Be3 Bg7 f3 O-O Qd2 Nc6'],
  ['Sicilian Defense, Sveshnikov Variation', 7, 'e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 e5 Ndb5 d6 Bg5 a6 Na3 b5'],
  ['French Defense, Winawer Variation', 6, 'e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3 Bxc3+ bxc3 Ne7 Qg4 Qc7 Qxg7 Rg8'],
  ['French Defense, Classical Variation', 6, 'e4 e6 d4 d5 Nc3 Nf6 e5 Nfd7 f4 c5 Nf3 Nc6 Be3 cxd4 Nxd4 Bc5'],
  ['French Defense, Tarrasch Variation', 4, 'e4 e6 d4 d5 Nd2 Nf6 e5 Nfd7 Bd3 c5 c3 Nc6 Ne2 cxd4 cxd4 f6'],
  ['Caro-Kann Defense, Classical Variation', 7, 'e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 h4 h6 Nf3 Nd7 h5 Bh7'],
  ['Caro-Kann Defense, Advance Variation', 7, 'e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5 Be3 cxd4 Nxd4 Ne7 O-O Nbc6'],
  ["Queen's Gambit Declined", 10, 'd4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O Nf3 h6 Bh4 b6 cxd5 Nxd5'],
  ["Queen's Gambit Declined, Exchange Variation", 6, 'd4 d5 c4 e6 Nc3 Nf6 cxd5 exd5 Bg5 c6 e3 Be7 Bd3 O-O Qc2 Nbd7'],
  ["Queen's Gambit Accepted", 5, 'd4 d5 c4 dxc4 Nf3 Nf6 e3 e6 Bxc4 c5 O-O a6 Bb3 Nc6 Nc3 Be7'],
  ['Slav Defense, Czech Variation', 7, 'd4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5 e3 e6 Bxc4 Bb4 O-O O-O'],
  ['Semi-Slav Defense, Meran Variation', 6, 'd4 d5 c4 c6 Nf3 Nf6 Nc3 e6 e3 Nbd7 Bd3 dxc4 Bxc4 b5 Bd3 Bb7'],
  ['London System', 7, 'd4 d5 Bf4 Nf6 e3 c5 c3 Nc6 Nd2 e6 Ngf3 Bd6 Bg3 O-O Bd3 b6'],
  ["King's Indian Defense, Classical Variation", 7, 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6 d5 Ne7'],
  ["King's Indian Defense, Samisch Variation", 4, 'd4 Nf6 c4 g6 Nc3 Bg7 e4 d6 f3 O-O Be3 e5 d5 Nh5 Qd2 f5'],
  ['Nimzo-Indian Defense, Rubinstein Variation', 8, 'd4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5 O-O Nc6 a3 Bxc3'],
  ['Nimzo-Indian Defense, Classical Variation', 7, 'd4 Nf6 c4 e6 Nc3 Bb4 Qc2 O-O a3 Bxc3+ Qxc3 b6 Bg5 Bb7 e3 d6'],
  ['English Opening, Four Knights', 6, 'c4 e5 Nc3 Nf6 Nf3 Nc6 g3 d5 cxd5 Nxd5 Bg2 Nb6 O-O Be7 d3 O-O'],
  ['English Opening, Symmetrical Variation', 5, 'c4 c5 Nc3 Nc6 g3 g6 Bg2 Bg7 Nf3 Nf6 O-O O-O d4 cxd4 Nxd4 Nxd4'],
].map(([name, weight, moves]) => ({ name, weight, moves: moves.split(' ') }));

const keyOf = (fen) => String(fen ?? '').trim().split(/\s+/).slice(0, 4).join(' ');

// Replays a line; returns its steps, or null if any move is not legal.
export function playLine(moves) {
  try {
    const game = new Chess();
    const steps = [];
    for (const san of moves) {
      const before = keyOf(game.fen());
      const m = game.move(san);
      if (!m) return null;
      steps.push({
        before,
        after: keyOf(game.fen()),
        uci: m.from + m.to + (m.promotion || ''),
        san: m.san,
      });
    }
    return steps;
  } catch {
    return null;
  }
}

// Shared positions take the family name ("Ruy Lopez"), or no name when
// different families still share the position.
function commonName(a, b) {
  if (a === b) return a;
  const fa = a.split(',')[0];
  return fa === b.split(',')[0] ? fa : null;
}

const book = new Map(); // key -> [{ uci, san, weight, name }]
const names = new Map(); // key -> name, or null while still ambiguous

for (const { name, weight, moves } of LINES) {
  const steps = playLine(moves);
  if (!steps) continue;
  for (const { before, after, uci, san } of steps) {
    if (!book.has(before)) book.set(before, []);
    const list = book.get(before);
    const hit = list.find((e) => e.uci === uci);
    if (hit) {
      hit.weight += weight;
      hit.name = hit.name && commonName(hit.name, name);
    } else {
      list.push({ uci, san, weight, name });
    }
    const old = names.get(after);
    names.set(after, old === undefined ? name : old && commonName(old, name));
  }
}
for (const list of book.values()) {
  list.sort((a, b) => b.weight - a.weight);
  for (const e of list) e.name = e.name || '';
}

// Book moves for a position, heaviest first; [] when out of book.
// name is '' while the move still leads to several different openings.
export function lookup(fen) {
  return (book.get(keyOf(fen)) || []).map((e) => ({ ...e }));
}

// Opening name for a position, or null when unknown or not decided yet.
export function openingName(fen) {
  return names.get(keyOf(fen)) || null;
}
