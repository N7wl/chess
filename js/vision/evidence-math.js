// The arithmetic of evidence.js on its own, with no imports: reader-ml.js needs it inside its worker, and a worker cannot
// load the chess rules (they come through the import map of the page).
export const NC = 13;
export const ORDER = ' PNBRQKpnbrqk';         // the classes of reader-ml.js as FEN letters
const FLOOR = 0.04;                    // no single picture may be more certain than this allows
export const TOP = Math.log(1 - FLOOR + FLOOR / NC) - Math.log(FLOOR / NC);        // the most one square of one picture can say, about 5.7

/** Chances (64 x 13) -> bounded logarithms, so a picture that is sure and wrong cannot outvote the others for ever. */
export function toEvidence(probs) {
  const out = new Float32Array(64 * NC);
  for (let i = 0; i < out.length; i++) out[i] = Math.log((1 - FLOOR) * probs[i] + FLOOR / NC);
  return out;
}
export function addEvidence(list) {
  const out = new Float32Array(64 * NC);
  for (const e of list) for (let i = 0; i < out.length; i++) out[i] += e[i];
  return out;
}

