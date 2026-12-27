// Per-square features for the move tracker. This is the only code that touches pixels on the fast path.
//
// Each of the 64 squares is cut into 3 x 3 cells over its inner part (a margin of 1/8 square is left out,
// because the warp can be off by about a tenth of a square). A feature is the mean R, G, B of a cell,
// so a square has 27 numbers. Cell means are linear in the pixels, which lets the tracker predict the look of
// "piece P on background B" without touching pixels again (see tracker-looks.js).

export const CELLS = 9;
export const K = 27; // features per square

/**
 * @param {number} N board image side in pixels (8 * S)
 * @returns {{ N:number, S:number, margin:number, cellStart:Int32Array, cellEnd:Int32Array,
 *   extract(rgba:Uint8ClampedArray, raw:Float32Array, sat:Float32Array):void }}
 */
export function createExtractor(N = 128) {
  const S = N >> 3;
  const margin = Math.max(1, Math.round(S / 8));
  const inner = S - 2 * margin;
  const cellStart = new Int32Array(3), cellEnd = new Int32Array(3);
  for (let i = 0; i < 3; i++) { cellStart[i] = margin + Math.round(i * inner / 3); cellEnd[i] = margin + Math.round((i + 1) * inner / 3); }
  // 24 column segments (8 squares x 3 cells): byte offset of the first pixel in a row, and pixel count
  const segOff = new Int32Array(24), segLen = new Int32Array(24);
  for (let sx = 0; sx < 8; sx++) for (let c = 0; c < 3; c++) { segOff[sx * 3 + c] = (sx * S + cellStart[c]) * 4; segLen[sx * 3 + c] = cellEnd[c] - cellStart[c]; }
  const acc = new Int32Array(24 * 3);
  const SAT = 251.5; // a cell counts as burnt out (glare) when all three channels are clipped

  function extract(rgba, raw, sat) {
    const rowBytes = N * 4;
    for (let sy = 0; sy < 8; sy++) {
      for (let cy = 0; cy < 3; cy++) {
        acc.fill(0);
        const y0 = sy * S + cellStart[cy], y1 = sy * S + cellEnd[cy];
        for (let y = y0; y < y1; y++) {
          const base = y * rowBytes;
          for (let seg = 0, a = 0; seg < 24; seg++, a += 3) {
            let o = base + segOff[seg];
            const end = o + segLen[seg] * 4;
            let r = 0, g = 0, b = 0;
            for (; o < end; o += 4) { r += rgba[o]; g += rgba[o + 1]; b += rgba[o + 2]; }
            acc[a] += r; acc[a + 1] += g; acc[a + 2] += b;
          }
        }
        const rows = y1 - y0;
        for (let seg = 0, a = 0; seg < 24; seg++, a += 3) {
          const sx = (seg / 3) | 0, cx = seg - sx * 3;
          const inv = 1 / (rows * segLen[seg]);
          const o = (sy * 8 + sx) * K + (cy * 3 + cx) * 3;
          const r = acc[a] * inv, g = acc[a + 1] * inv, b = acc[a + 2] * inv;
          raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
          if (cy === 0 && cx === 0) { sat[sy * 8 + sx] = 0; corner[sy * 8 + sx] = 0; }
          if (r > SAT && g > SAT && b > SAT) { sat[sy * 8 + sx] += 1 / CELLS; if (cy !== 1 && cx !== 1) corner[sy * 8 + sx] = 1; }
        }
      }
    }
    // A white piece can fill a cell with clipped pixels too, but never a corner cell. Glare burns the background as
    // well: without a burnt corner cell the square is not counted as burnt.
    for (let s = 0; s < 64; s++) if (!corner[s]) sat[s] = 0;
  }
  const corner = new Uint8Array(64);
  return { N, S, margin, cellStart, cellEnd, extract };
}
