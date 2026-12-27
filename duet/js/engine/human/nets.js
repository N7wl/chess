// The networks and how the level slider picks one of them.

/** Lichess ratings the Maia networks were trained on. 2200 is a community network of the same shape. */
export const RATINGS = [1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2200];

/** Level 0..1 -> rating people of that level have. 0.6, the default of the app, is 1760 (network 1800). */
export function levelToRating(level) {
  const l = Math.min(1, Math.max(0, Number.isFinite(level) ? level : 0.6));
  return l <= 0.6 ? 1100 + (l / 0.6) * 660 : 1760 + ((l - 0.6) / 0.4) * 440;
}

/** Place in RATINGS of the network for a level. */
export function levelToNet(level) {
  const r = levelToRating(level);
  let best = 0;
  RATINGS.forEach((x, i) => { if (Math.abs(x - r) < Math.abs(RATINGS[best] - r)) best = i; });
  return best;
}

export const fileOf = (i) => `maia-${RATINGS[i]}.onnx`;

/** The network itself, then its neighbours, then the rest from near to far. */
export function loadOrder(i) {
  return RATINGS.map((_, k) => k).sort((a, b) => Math.abs(a - i) - Math.abs(b - i) || b - a);
}
