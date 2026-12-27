// Finds the first camera frame in which the board picture changed, so the delay from that frame
// to the drawn move can be measured. Pure, no DOM. push() reads 16 pixels per square and never allocates.
// It compares colour (blue against red and green), not brightness, so exposure drift and flicker
// bands do not count as a change. The last-move tint and a moving piece do.
export function createChangeWatch({ size = 128, threshold = 12, stillMs = 300, giveUpMs = 700 } = {}) {
  const s = size / 8;
  const at = new Int32Array(64 * 16);
  for (let q = 0, k = 0; q < 64; q++) {
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
      const x = Math.floor((q & 7) * s + (i + 0.5) * s / 4), y = Math.floor((q >> 3) * s + (j + 0.5) * s / 4);
      at[k++] = (y * size + x) * 4;
    }
  }
  const prev = new Float32Array(64), ref = new Float32Array(64);
  // since: time of the first frame that differs from the quiet picture, -1 when the picture is quiet.
  // hold: a move was taken, wait until its slide has ended before learning the new quiet picture.
  // stillFrom: time of the first frame of the current run of frames without motion.
  let have = false, since = -1, hold = false, stillFrom = -1;

  function push(board, t) {
    let moved = false, differs = false;
    for (let q = 0, k = 0; q < 64; q++) {
      let v = 0;
      for (let j = 0; j < 16; j++) { const o = at[k++]; v += board[o + 2] - ((board[o] + board[o + 1]) >> 1); }
      v /= 16;
      let d = v - prev[q];
      if (d > threshold || d < -threshold) moved = true;
      d = v - ref[q];
      if (d > threshold || d < -threshold) differs = true;
      prev[q] = v;
    }
    if (!have) { ref.set(prev); have = true; stillFrom = t; return; }
    if (moved) stillFrom = -1; else if (stillFrom < 0) stillFrom = t;
    const still = stillFrom < 0 ? 0 : t - stillFrom;
    if (hold) {
      if (still >= stillMs) { ref.set(prev); hold = false; }
    } else if (differs) {
      if (since < 0) since = t;
      else if (still >= giveUpMs) { ref.set(prev); since = -1; }   // nobody took it as a move, learn the new picture
    } else {
      since = -1;
      for (let q = 0; q < 64; q++) ref[q] += (prev[q] - ref[q]) * 0.2;   // follow slow drift
    }
  }

  return {
    push,
    /** Time of the first changed frame since the last quiet picture, or null. Clears it. */
    take() {
      const t = since;
      since = -1; hold = true; stillFrom = -1;
      return t < 0 ? null : t;
    },
    peek: () => (since < 0 ? null : since),
    reset() { have = false; since = -1; hold = false; stillFrom = -1; },
  };
}
