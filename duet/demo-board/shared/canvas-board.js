// Draws a ScreenState (see timeline.js) on a 2D canvas with the same look as the Node renderer.
import { THEMES, DOT, HOVER, MARKS, INFO_BOX, toScreen, fromScreen } from './look.js';
import { pieceSvg, PIECE_CODES } from './pieces.js';
import { stoneTile } from './texture.js';

const BADGE = { best: '#81b64c', excellent: '#81b64c', good: '#95b776', book: '#d5a47d', inaccuracy: '#f7c631', mistake: '#ffa459', blunder: '#fa412d' };
const rgb = (c) => `rgb(${c.join(',')})`;

const tiles = new Map();
/** One square of a textured board as a canvas, made once per size. */
function texture(theme, tint, sx, sy, q) {
  const key = `${theme}${tint}${sx}${sy}${q}`;
  if (tiles.has(key)) return tiles.get(key);
  const dark = (sx + sy) % 2 === 1, rgb = stoneTile(sx, sy, q, THEMES[theme][tint ? (dark ? 'tintDark' : 'tintLight') : dark ? 'dark' : 'light'], dark);
  const c = document.createElement('canvas'); c.width = c.height = q;
  const img = new ImageData(q, q);
  for (let i = 0, d = 0; i < rgb.length; i += 3, d += 4) { img.data[d] = rgb[i]; img.data[d + 1] = rgb[i + 1]; img.data[d + 2] = rgb[i + 2]; img.data[d + 3] = 255; }
  c.getContext('2d').putImageData(img, 0, 0);
  if (tiles.size > 300) tiles.clear();
  tiles.set(key, c);
  return c;
}

/** An arrow from square to square, a knight's one bends. */
function arrow(ctx, { from, to, kind }, q, orientation) {
  const c = (i) => toScreen(i, orientation).map((v) => (v + 0.5) * q), a = c(from), b = c(to), [r, g, bl, al] = MARKS[kind];
  const kx = Math.abs(a[0] - b[0]) / q, ky = Math.abs(a[1] - b[1]) / q;
  const mid = Math.round(Math.min(kx, ky)) === 1 && Math.round(Math.max(kx, ky)) === 2 ? (kx > ky ? [b[0], a[1]] : [a[0], b[1]]) : null;
  const s = mid || a, len = Math.hypot(b[0] - s[0], b[1] - s[1]), ux = (b[0] - s[0]) / len, uy = (b[1] - s[1]) / len, h = q * 0.36, w = q * 0.11;
  const e = [b[0] - ux * h, b[1] - uy * h], f = mid || e, l = Math.hypot(f[0] - a[0], f[1] - a[1]), vx = (f[0] - a[0]) / l, vy = (f[1] - a[1]) / l;
  const st = [a[0] + vx * h, a[1] + vy * h], n = [-uy, ux], m = [-vy, vx];
  ctx.fillStyle = `rgba(${r},${g},${bl},${al})`;
  ctx.beginPath(); // one outline, so that nothing is painted twice
  const p = (x, y, i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
  p(st[0] + m[0] * w, st[1] + m[1] * w, 0);
  if (mid) p(mid[0] + (m[0] + n[0]) * w, mid[1] + (m[1] + n[1]) * w, 1);
  p(e[0] + n[0] * w, e[1] + n[1] * w, 1); p(e[0] + n[0] * q * 0.26, e[1] + n[1] * q * 0.26, 1); p(b[0], b[1], 1); p(e[0] - n[0] * q * 0.26, e[1] - n[1] * q * 0.26, 1); p(e[0] - n[0] * w, e[1] - n[1] * w, 1);
  if (mid) p(mid[0] - (m[0] + n[0]) * w, mid[1] - (m[1] + n[1]) * w, 1);
  p(st[0] - m[0] * w, st[1] - m[1] * w, 1);
  ctx.closePath(); ctx.fill();
}

/** Rasterises the piece set once at the wanted size, so drawing a frame is only bitmap copies. */
export async function loadPieces(style, size) {
  const out = {};
  await Promise.all(PIECE_CODES.map(async (code) => {
    const img = new Image();
    img.src = 'data:image/svg+xml,' + encodeURIComponent(pieceSvg(code, style));
    await img.decode();
    const c = document.createElement('canvas');
    c.width = c.height = size;
    c.getContext('2d').drawImage(img, 0, 0, size, size);
    out[code] = c;
  }));
  return out;
}

/**
 * @param {CanvasRenderingContext2D} ctx
 * @param {object} s  ScreenState
 * @param {{ x: number, y: number, size: number, theme: string, orientation: string, pieces: object, result?: string, club?: boolean }} o  club = labels as measured on the real page
 */
export function drawBoard(ctx, s, o) {
  const th = THEMES[o.theme], q = o.size / 8, { pieces, orientation } = o;
  ctx.save();
  ctx.translate(o.x, o.y);
  ctx.beginPath(); ctx.rect(0, 0, o.size, o.size); ctx.clip();
  for (let sy = 0; sy < 8; sy++) for (let sx = 0; sx < 8; sx++) {
    const i = fromScreen(sx, sy, orientation), dark = (sx + sy) % 2 === 1, tint = s.tint.includes(i);
    if (th.texture) ctx.drawImage(texture(o.theme, tint, sx, sy, Math.round(q)), sx * q, sy * q, q, q);
    else { ctx.fillStyle = rgb(th[tint ? (dark ? 'tintDark' : 'tintLight') : dark ? 'dark' : 'light']); ctx.fillRect(sx * q, sy * q, q, q); }
    if (s.marks?.some((m) => m.squares.includes(i))) { const [r, g, b, a] = MARKS.square; ctx.fillStyle = `rgba(${r},${g},${b},${a})`; ctx.fillRect(sx * q, sy * q, q, q); }
    ctx.fillStyle = rgb(o.club && tint ? (dark ? th.tintLight : th.tintDark) : dark ? th.light : th.dark);
    ctx.font = o.club ? `700 ${q * 0.215}px system-ui, sans-serif` : `600 ${q * 0.2}px system-ui, sans-serif`;
    if (sx === 0) { ctx.textAlign = 'left'; ctx.fillText(8 - (i >> 3), q * (o.club ? 0.06 : 0.05), sy * q + q * (o.club ? 0.265 : 0.2)); }
    if (sy === 7) { ctx.textAlign = 'right'; ctx.fillText('abcdefgh'[i & 7], sx * q + q * (o.club ? 0.93 : 0.95), sy * q + q * (o.club ? 0.945 : 0.94)); }
  }
  if (s.hover >= 0) {
    ctx.strokeStyle = `rgba(255,255,255,${HOVER.alpha})`; ctx.lineWidth = q * HOVER.width;
    ctx.strokeRect((s.hover & 7) * q + ctx.lineWidth / 2, (s.hover >> 3) * q + ctx.lineWidth / 2, q - ctx.lineWidth, q - ctx.lineWidth);
  }
  s.board.forEach((p, i) => { if (p) { const [x, y] = toScreen(i, orientation); ctx.drawImage(pieces[p], x * q, y * q, q, q); } });
  ctx.fillStyle = ctx.strokeStyle = `rgba(0,0,0,${DOT.alpha})`;
  for (const i of s.dots) { const [x, y] = toScreen(i, orientation); ctx.beginPath(); ctx.arc((x + 0.5) * q, (y + 0.5) * q, q * DOT.radius, 0, 7); ctx.fill(); }
  ctx.lineWidth = q * (DOT.ringOuter - DOT.ringInner);
  for (const i of s.rings) { const [x, y] = toScreen(i, orientation); ctx.beginPath(); ctx.arc((x + 0.5) * q, (y + 0.5) * q, (q * (DOT.ringOuter + DOT.ringInner)) / 2, 0, 7); ctx.stroke(); }
  if (s.badge) {
    const [bx, by] = toScreen(s.badge.sq, orientation), r = q * 0.21;
    const x = Math.min(8 * q - r, (bx + 1) * q - r * 0.2), y = Math.max(r, by * q + r * 0.2);
    ctx.fillStyle = BADGE[s.badge.kind]; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = r * 0.24; ctx.beginPath(); ctx.moveTo(x - r * 0.4, y); ctx.lineTo(x - r * 0.1, y + r * 0.32); ctx.lineTo(x + r * 0.42, y - r * 0.32); ctx.stroke();
  }
  for (const sp of s.sprites) ctx.drawImage(pieces[sp.piece], sp.x * q, sp.y * q, q, q);
  if (s.marks) for (const m of s.marks) for (const a of m.arrows) arrow(ctx, a, q, orientation);
  if (s.dim < 1) { ctx.fillStyle = `rgba(0,0,0,${1 - s.dim})`; ctx.fillRect(0, 0, o.size, o.size); }
  if (s.overlay === 'infobox') {
    const x = INFO_BOX.x * q, y = INFO_BOX.y * q, w = INFO_BOX.w * q, h = INFO_BOX.h * q;
    ctx.fillStyle = '#262421'; ctx.fillRect(x, y, w, h);
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.font = `700 ${q * 0.33}px system-ui, sans-serif`; ctx.fillText('Before you start', x + w / 2, y + h * 0.5);
    ctx.fillStyle = '#6da544'; ctx.fillRect(x + w * 0.07, y + h * 0.82, w * 0.86, h * 0.12);
  }
  if (s.overlay?.type === 'promotion') {
    const { x, dir, color } = s.overlay, order = dir > 0 ? 'QNRB' : 'BRNQ', y0 = dir > 0 ? 0 : 4;
    ctx.fillStyle = '#fff'; ctx.fillRect(x * q, y0 * q, q, 4 * q);
    [...order].forEach((p, k) => ctx.drawImage(pieces[color + p], x * q, (y0 + k) * q, q, q));
  } else if (s.overlay === 'gameover') {
    const w = q * 4.6, h = q * 4.4, x = 4 * q - w / 2, y = 4 * q - h / 2;
    ctx.fillStyle = '#fff'; ctx.fillRect(x, y, w, h);
    ctx.fillStyle = '#4b4847'; ctx.fillRect(x, y, w, q * 1.1);
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.font = `700 ${q * 0.4}px system-ui, sans-serif`; ctx.fillText(o.result || 'Game over', 4 * q, y + q * 0.68);
    ctx.fillStyle = '#81b64c'; ctx.fillRect(x + q * 0.4, y + q * 2.8, w - q * 0.8, q * 0.65);
    ctx.fillStyle = '#fff'; ctx.font = `700 ${q * 0.27}px system-ui, sans-serif`; ctx.fillText('Game Review', 4 * q, y + q * 3.23);
    ctx.fillStyle = '#e3e1df'; ctx.fillRect(x + q * 0.4, y + q * 3.6, w / 2 - q * 0.5, q * 0.5); ctx.fillRect(4 * q + q * 0.1, y + q * 3.6, w / 2 - q * 0.5, q * 0.5);
  }
  if (s.cursor) {
    const x = s.cursor[0] * q, y = s.cursor[1] * q, k = q / 88;
    ctx.fillStyle = '#000'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.2 * k;
    ctx.beginPath(); [[0, 0], [0, 18], [4.2, 14], [7, 20.6], [10, 19.3], [7.2, 13], [13, 13]].forEach(([a, b], i) => (i ? ctx.lineTo(x + a * k, y + b * k) : ctx.moveTo(x + a * k, y + b * k)));
    ctx.closePath(); ctx.fill(); ctx.stroke();
  }
  ctx.restore();
}

/** ScreenState of a still position. */
export function stillState(fen, extra = {}) {
  const board = [];
  for (const ch of fen.split(' ')[0].replaceAll('/', '')) {
    if (/\d/.test(ch)) for (let i = 0; i < +ch; i++) board.push('');
    else board.push((ch === ch.toLowerCase() ? 'b' : 'w') + ch.toUpperCase());
  }
  return { board, tint: [], dots: [], rings: [], sprites: [], hover: -1, cursor: null, overlay: null, badge: null, ply: 0, clocks: { w: 600, b: 600 }, ...extra };
}
