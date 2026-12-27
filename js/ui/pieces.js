// Our own chess pieces. Plain flat shapes, drawn as vector paths in a 100 by 100 box. No fonts, no outside pictures.
// A piece is a few simple solid parts that overlap (base, body, head). The parts are stroked first and
// filled after, so only the outer edge of the whole piece shows.
// PIECES[letter] = { parts: [path, ...], marks: [path, ...] }   marks are thin lines in the edge colour.
const box = (x, y, w, h, r) => `M${x + r} ${y}H${x + w - r}a${r} ${r} 0 0 1 ${r} ${r}V${y + h - r}a${r} ${r} 0 0 1 ${-r} ${r}H${x + r}a${r} ${r} 0 0 1 ${-r} ${-r}V${y + r}a${r} ${r} 0 0 1 ${r} ${-r}Z`;
const dot = (x, y, r) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;
const foot = (w) => box(50 - w / 2, 78, w, 11, 3.5);
const SKIRT = 'M38 60H62C62 70 68 73 69 80H31C32 73 38 70 38 60Z';

export const PIECES = {
  p: { parts: [dot(50, 34, 12.5), box(40, 45, 20, 5.5, 2.75), 'M45 49H55C56 63 63 67 64 80H36C37 67 44 63 45 49Z', foot(42)], marks: [] },
  r: { parts: ['M27 19H38V26H44.5V19H55.5V26H62V19H73V37a2 2 0 0 1 -2 2H29a2 2 0 0 1 -2 -2Z', 'M35 37H65L67 80H33Z', foot(52)], marks: [] },
  n: { parts: ['M33 80C33 67 42 60 46 50C42 55 36 60 29 62C24 63 20 59 21 54C23 44 32 32 44 22L47 10L56 19C71 27 76 52 70 80Z', foot(50)], marks: ['M39.5 35.5h1'] },
  b: { parts: [dot(50, 14, 5), 'M50 18C62 28 67 42 60 56H40C33 42 38 28 50 18Z', box(37, 54, 26, 6, 3), 'M43 58H57C57 68 65 72 66 80H34C35 72 43 68 43 58Z', foot(48)], marks: ['M55.5 30L48 41'] },
  q: { parts: [dot(24, 29, 4), dot(37, 21, 4), dot(50, 18, 4), dot(63, 21, 4), dot(76, 29, 4),
    'M24 29L34 45L37 21L44 43L50 18L56 43L63 21L66 45L76 29L67 58H33Z', box(31, 56, 38, 6, 3), SKIRT, foot(52)], marks: [] },
  k: { parts: [box(47, 6, 6, 22, 1.5), box(40.5, 11.5, 19, 6, 1.5), 'M29 35C29 27 44 25 50 32C56 25 71 27 71 35L66 58H34Z', box(31, 56, 38, 6, 3), SKIRT, foot(52)], marks: [] },
};

// White is solid white with a thin dark edge. Black is solid dark with a thin light edge, so it reads on a dark square.
export const INKS = {
  white: { fill: '#f4f6fa', edge: '#0a0f1a' },
  black: { fill: '#0c111b', edge: '#a3aec4' },
};
export const EDGE = 1.7;   // how far the edge stands out from the shape, in the 100 box
const MARK = 3;

let cache = null;
function shapes(letter) {
  if (!cache) cache = {};
  return cache[letter] || (cache[letter] = {
    parts: PIECES[letter].parts.map((d) => new Path2D(d)),
    marks: PIECES[letter].marks.map((d) => new Path2D(d)),
  });
}

// piece is a FEN letter. Draws into the c x c box at 0, 0 of a 2D canvas.
export function drawPiece(ctx, piece, c) {
  const s = shapes(piece.toLowerCase()), ink = piece < 'a' ? INKS.white : INKS.black;
  ctx.save();
  ctx.scale(c / 100, c / 100);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = ink.edge;
  ctx.lineWidth = EDGE * 2;
  for (const p of s.parts) ctx.stroke(p);
  ctx.fillStyle = ink.fill;
  for (const p of s.parts) ctx.fill(p);
  ctx.lineWidth = MARK;
  for (const p of s.marks) ctx.stroke(p);
  ctx.restore();
}

// The same piece as SVG markup in a 100 by 100 box, for the app icon.
export function pieceSvg(piece, ink = piece < 'a' ? INKS.white : INKS.black) {
  const p = PIECES[piece.toLowerCase()];
  const parts = p.parts.map((x) => `<path d="${x}"/>`).join('');
  return `<g stroke-linejoin="round" stroke-linecap="round"><g fill="none" stroke="${ink.edge}" stroke-width="${EDGE * 2}">${parts}</g>`
    + `<g fill="${ink.fill}">${parts}</g>`
    + p.marks.map((m) => `<path fill="none" stroke="${ink.edge}" stroke-width="${MARK}" d="${m}"/>`).join('') + '</g>';
}
