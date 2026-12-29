// The colour of each engine: its arrow on the board and the small dot on its tag. Pure, runs in Node.
// A colour belongs to the engine and never changes with the picked one. docs/DESIGN-LOOK.md has the reasons.
//
// The three that are shown most (Stockfish, Human, Leela) differ in lightness too, honey is light, sea green is in the
// middle and plum is dark, so they stay apart for people who do not see red and green well.
export const ENGINE_COLOURS = {
  stockfish: '#ecc76f',   // honey
  maia: '#ab6fb8',        // plum
  lc0: '#8ad3c6',         // sea green
  balanced: '#cf7f9a',    // dusty rose
  agree: '#cdbcf5',       // pale lilac
  'sf-level': '#f3ead0',  // cream
  instant: '#6f8f86',     // slate green
  fruit: '#8f9a4a',       // olive
  toga: '#9c7355',        // clay
  sf10: '#d9966c',        // apricot
};
const LATER = '#d8cfc4';  // an engine that was added later and has no colour of its own yet

export const engineColour = (id) => (Object.hasOwn(ENGINE_COLOURS, id) ? ENGINE_COLOURS[id] : LATER);
/** '#rrggbb' -> [r, g, b] */
export const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
