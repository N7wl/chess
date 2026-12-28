// What a page paints on the squares besides the last move. chess.com needs nothing from here: its highlight colour is
// learned from the screen, a clicked piece gets that same colour and a premove is red. Lichess paints a clicked piece
// dark green and a premove grey blue, and both would pass for the highlight of a move that was played. So the brown
// Lichess board is known by its colours, and what is painted on it is told apart by the direction of the colour change.
// Numbers from the Lichess style sheet, see docs/DESIGN.md. Pure, shared by the tracker and the trained reader.
const BOARDS = [
  { name: 'lichess', light: [240, 217, 181], dark: [181, 136, 99], last: [155, 199, 0, 0.41], premove: [20, 30, 85, 0.5], selected: [20, 85, 30, 0.5] },
];

/** The board whose square colours these are, or null. six: light then dark square colour as the camera shows them. */
export function boardOf(six) {
  // dark over light per channel: the light of the room and the white balance drop out. Brown keeps most of its red and loses most of its blue.
  const r = six[3] / (six[0] || 1), g = six[4] / (six[1] || 1), b = six[5] / (six[2] || 1), rg = Math.log(r / g), gb = Math.log(g / b);
  return rg > 0.05 && rg < 0.36 && gb > 0.015 && gb < 0.36 && r > 0.5 && r < 0.93 ? BOARDS[0] : null;
}

/**
 * How each mark should change the colour of a light and of a dark square in this picture, brightness taken out:
 * { last: [light, dark], premove: [..], selected: [..] }, each [r, g, b]. The camera's own colours are taken from the
 * two square colours, a straight line per channel.
 */
export function marksOn(board, six) {
  const lineOf = (c) => {
    const k = Math.max(0.2, Math.min(1.6, (six[c] - six[3 + c]) / (board.light[c] - board.dark[c])));
    return (v) => six[c] + k * (v - board.light[c]);
  }, line = [0, 1, 2].map(lineOf), out = {};
  for (const kind of ['last', 'premove', 'selected']) out[kind] = [0, 3].map((o) => {
    const p = board[kind], d = [0, 1, 2].map((c) => p[3] * (line[c](p[c]) - six[o + c])), m = (d[0] + d[1] + d[2]) / 3;
    return [d[0] - m, d[1] - m, d[2] - m];
  });
  return out;
}

const KINDS = ['last', 'premove', 'selected'];
/**
 * Which mark explains a colour change on a square: 'last' | 'premove' | 'selected' | null. shade 0 light, 1 dark.
 * r, g, b: the change with the brightness part m taken out.
 */
export function kindOf(marks, shade, r, g, b, m) {
  const n = Math.hypot(r, g, b); let best = null, top = 0.6;
  for (const kind of KINDS) {
    const v = marks[kind][shade], w = Math.hypot(v[0], v[1], v[2]) || 1, cos = (r * v[0] + g * v[1] + b * v[2]) / (n * w || 1);
    if (cos > top && n > 0.45 * w) { top = cos; best = kind; }
  }
  // a clicked piece and a premove make the square a good deal darker as well
  return best && best !== 'last' && m > -0.6 * n ? null : best;
}
