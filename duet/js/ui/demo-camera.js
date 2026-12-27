// Fake camera picture for the demo, a laptop with a tilted chess board. Not used by the app.
import { fenToPieces } from './geometry.js';
import { PIECE_SVG } from './pieces.js';

const quad = [[395, 95], [905, 150], [880, 610], [375, 640]];
export const computeQuad = () => quad.map((p) => [...p]);
const imgs = {};
for (const [k, s] of Object.entries(PIECE_SVG)) { imgs[k] = new Image(); imgs[k].src = `data:image/svg+xml,${encodeURIComponent(s)}`; }
const at = (u, v) => {
  const [a, b, c, d] = quad;
  return [0, 1].map((i) => (a[i] * (1 - u) + b[i] * u) * (1 - v) + (d[i] * (1 - u) + c[i] * u) * v);
};
export function drawLaptop(canvas, fen) {
  const g = canvas.getContext('2d');
  g.fillStyle = '#5a5048'; g.fillRect(0, 0, 1280, 720);
  g.fillStyle = '#17191c'; g.beginPath(); g.moveTo(180, 20); g.lineTo(1240, 90); g.lineTo(1190, 690); g.lineTo(150, 715); g.fill();
  g.fillStyle = '#302e2b'; g.beginPath(); g.moveTo(200, 42); g.lineTo(1220, 108); g.lineTo(1172, 668); g.lineTo(172, 694); g.fill();
  const p = fenToPieces(fen);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    const c = [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]].map(([u, v]) => at(u / 8, v / 8));
    g.fillStyle = (x + y) & 1 ? '#739552' : '#ebecd0';
    g.beginPath(); c.forEach((q) => g.lineTo(...q)); g.fill();
    const k = p[y * 8 + x];
    if (k && imgs[k].complete) g.drawImage(imgs[k], c[0][0] + 2, c[0][1] + 2, c[1][0] - c[0][0] - 4, c[3][1] - c[0][1] - 4);
  }
}
