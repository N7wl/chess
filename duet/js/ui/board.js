// The board picture. Two stacked canvases. The lower one holds squares and pieces,
// the upper one holds arrows and marks, so a new best move only redraws the arrows.
import { PIECE_SVG } from './pieces.js';
import { arrowPoints, badgeSpots, fenToPieces, squareToXY, xyToSquare } from './geometry.js';

export const LIGHT = '#e9ecef';
export const DARK = '#9fb0bf';
const LAST = 'rgba(255, 214, 0, 0.62)';
const FONT = '-apple-system, system-ui, Roboto, "Segoe UI", sans-serif';

export const ARROWS = [
  { fill: '#00b050', w: 0.30, head: 0.84, badge: 0.27 },
  { fill: '#1668ff', w: 0.15, head: 0.46, badge: 0.21 },
  { fill: '#f07800', w: 0.15, head: 0.46, badge: 0.21 },
];
/** Arrow of a bot move in the line view. */
export const BOT_ARROW = { fill: '#c4122f', w: 0.17, head: 0.5, badge: 0.23 };
export const MY_ARROW = { fill: '#00b050', w: 0.17, head: 0.5, badge: 0.23 };

const images = {};
export const piecesReady = typeof Image === 'undefined' ? Promise.resolve() : Promise.all(Object.entries(PIECE_SVG).map(([k, svg]) => {
  const img = new Image();
  img.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  images[k] = img;
  return img.decode().catch(() => {});
}));

export function createBoard(host, onTap) {
  const base = document.createElement('canvas');
  const over = document.createElement('canvas');
  base.className = over.className = 'layer';
  base.setAttribute('role', 'img');
  base.setAttribute('aria-label', 'Chess board');
  host.append(base, over);
  const b = base.getContext('2d', { alpha: false });
  const o = over.getContext('2d');
  let px = 0; // backing pixels per square
  let sprites = null;
  let position = { fen: null, orientation: 'white', lastMove: null };
  let overlay = { arrows: [], selected: null, unsure: null };

  function makeSprites() {
    sprites = {};
    for (const k of Object.keys(images)) {
      const c = document.createElement('canvas');
      c.width = c.height = px;
      c.getContext('2d').drawImage(images[k], 0, 0, px, px);
      sprites[k] = c;
    }
  }

  function resize(css) {
    const next = Math.max(8, Math.round((css * Math.min(3, window.devicePixelRatio || 1)) / 8));
    if (next === px) return;
    px = next;
    base.width = base.height = over.width = over.height = px * 8;
    makeSprites();
    drawBase();
    drawOverlay();
  }

  function drawBase() {
    if (!px) return;
    const { fen, orientation, lastMove } = position;
    b.fillStyle = LIGHT;
    b.fillRect(0, 0, px * 8, px * 8);
    b.fillStyle = DARK;
    for (let y = 0; y < 8; y++) for (let x = 1 - (y & 1); x < 8; x += 2) b.fillRect(x * px, y * px, px, px);
    if (lastMove) {
      b.fillStyle = LAST;
      for (const sq of [lastMove.slice(0, 2), lastMove.slice(2, 4)]) {
        const [x, y] = squareToXY(sq, orientation);
        b.fillRect(x * px, y * px, px, px);
      }
    }
    b.font = `600 ${Math.round(px * 0.2)}px ${FONT}`;
    b.fillStyle = '#3c4a57';
    b.textBaseline = 'alphabetic';
    for (let i = 0; i < 8; i++) {
      const file = String.fromCharCode(97 + (orientation === 'black' ? 7 - i : i));
      const rank = String(orientation === 'black' ? i + 1 : 8 - i);
      b.textAlign = 'right';
      b.fillText(file, (i + 1) * px - px * 0.05, 8 * px - px * 0.06);
      b.textAlign = 'left';
      b.fillText(rank, px * 0.05, i * px + px * 0.2);
    }
    const p = fenToPieces(fen);
    const flip = orientation === 'black';
    for (let i = 0; i < 64; i++) {
      const k = p[i];
      if (!k) continue;
      const j = flip ? 63 - i : i;
      b.drawImage(sprites[k], (j & 7) * px, (j >> 3) * px);
    }
  }

  function outline(sq, color, width) {
    const [x, y] = squareToXY(sq, position.orientation);
    o.strokeStyle = color;
    o.lineWidth = width * px;
    o.strokeRect((x + width / 2) * px, (y + width / 2) * px, (1 - width) * px, (1 - width) * px);
  }

  function drawArrow(uci, style, cut) {
    const pts = arrowPoints(uci.slice(0, 2), uci.slice(2, 4), position.orientation, { w: style.w, head: style.head, cut });
    o.beginPath();
    o.moveTo(pts[0] * px, pts[1] * px);
    for (let i = 2; i < 14; i += 2) o.lineTo(pts[i] * px, pts[i + 1] * px);
    o.closePath();
    // White edge with a thin dark rim, so the arrow stands out on pieces of both colours.
    o.lineJoin = 'round';
    o.strokeStyle = '#111';
    o.lineWidth = px * 0.13;
    o.stroke();
    o.strokeStyle = '#fff';
    o.lineWidth = px * 0.085;
    o.stroke();
    o.fillStyle = style.fill;
    o.fill();
  }

  function drawOverlay() {
    if (!px) return;
    o.clearRect(0, 0, px * 8, px * 8);
    const { arrows, selected, unsure } = overlay;
    if (unsure) for (const sq of unsure) outline(sq, '#e00020', 0.1);
    if (selected) outline(selected, '#7a00e6', 0.12);
    const n = arrows.length;
    if (!n) return;
    // Green frames on the two squares of the best move, they catch the eye even when the move is one step.
    if (arrows[0].style === ARROWS[0]) for (const sq of [arrows[0].uci.slice(0, 2), arrows[0].uci.slice(2, 4)]) outline(sq, ARROWS[0].fill, 0.09);
    for (let i = n - 1; i >= 0; i--) drawArrow(arrows[i].uci, arrows[i].style, i && arrows[i].uci.slice(2, 4) === arrows[0].uci.slice(2, 4) ? 0.3 : i ? 0 : -0.3);
    const spots = badgeSpots(arrows.map((a) => [a.uci.slice(0, 2), a.uci.slice(2, 4)]), position.orientation);
    o.textAlign = 'center';
    o.textBaseline = 'middle';
    for (let i = n - 1; i >= 0; i--) {
      const { style, label } = arrows[i];
      const x = spots[i][0] * px;
      const y = spots[i][1] * px;
      o.beginPath();
      o.arc(x, y, style.badge * px, 0, 6.2832);
      o.fillStyle = '#fff';
      o.fill();
      o.lineWidth = px * 0.06;
      o.strokeStyle = style.fill;
      o.stroke();
      o.fillStyle = '#000';
      o.font = `800 ${Math.round(style.badge * 1.65 * px)}px ${FONT}`;
      o.fillText(label, x, y + px * 0.02);
    }
  }

  over.addEventListener('click', (e) => {
    const r = over.getBoundingClientRect();
    const sq = xyToSquare(((e.clientX - r.left) / r.width) * 8, ((e.clientY - r.top) / r.height) * 8, position.orientation);
    if (sq) onTap(sq);
  });
  new ResizeObserver((es) => resize(es[0].contentRect.width)).observe(host);
  resize(host.clientWidth || 320);
  piecesReady.then(() => { makeSprites(); drawBase(); });

  return {
    setPosition(p) { position = p; drawBase(); },
    setOverlay(v) { overlay = v; drawOverlay(); },
    /** Fast path. Replaces all arrows with the best one. */
    best(uci) { overlay = { arrows: [{ uci, style: ARROWS[0], label: '1' }], selected: null, unsure: overlay.unsure }; drawOverlay(); },
  };
}
