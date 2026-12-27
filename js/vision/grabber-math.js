// Pure maths for the grabber. No DOM, runs in Node.
// Homographies are 9 numbers, row-major: [a b c, d e f, g h i].
// Every one maps board coordinates to source coordinates, because warping is a backwards lookup.

// Unit square (u right, v down, 0..1) to the quad TL, TR, BR, BL. Closed form, no solver.
export function unitToQuad(corners, out = new Float64Array(9)) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = corners;
  const dx1 = x1 - x2, dx2 = x3 - x2, sx = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, sy = y0 - y1 + y2 - y3;
  const det = dx1 * dy2 - dx2 * dy1;
  if (!(Math.abs(det) > 1e-9)) throw new Error('grabber: corners do not form a quad');
  const g = (sx * dy2 - dx2 * sy) / det;
  const h = (dx1 * sy - sx * dy1) / det;
  out[0] = x1 - x0 + g * x1; out[1] = x3 - x0 + h * x3; out[2] = x0;
  out[3] = y1 - y0 + g * y1; out[4] = y3 - y0 + h * y3; out[5] = y0;
  out[6] = g; out[7] = h; out[8] = 1;
  return out;
}

export function applyHomography(H, u, v) {
  const w = H[6] * u + H[7] * v + H[8];
  return [(H[0] * u + H[1] * v + H[2]) / w, (H[3] * u + H[4] * v + H[5]) / w];
}

// Column-major mat3 for uniformMatrix3fv. Maps the board's 0..1 square to 0..1 texture coordinates.
export function shaderMatrix(corners, width, height, out = new Float32Array(9)) {
  const H = unitToQuad(corners);
  for (let c = 0; c < 3; c++) {
    out[c * 3] = H[c] / width;
    out[c * 3 + 1] = H[3 + c] / height;
    out[c * 3 + 2] = H[6 + c];
  }
  return out;
}

// Bounding box of the quad, clipped to the frame, whole pixels.
export function boundingBox(corners, width, height) {
  const xs = corners.map((p) => p[0]), ys = corners.map((p) => p[1]);
  const x = Math.max(0, Math.floor(Math.min(...xs)));
  const y = Math.max(0, Math.floor(Math.min(...ys)));
  const r = Math.min(width, Math.ceil(Math.max(...xs)));
  const b = Math.min(height, Math.ceil(Math.max(...ys)));
  return { x, y, w: Math.max(1, r - x), h: Math.max(1, b - y) };
}

// Bilinear lookup table for an N x N warp out of a w x h RGBA image (corners in that image's pixels).
// index holds the byte offset of the top-left neighbour, fx and fy are weights 0..256.
export function buildWarpTable(corners, w, h, N) {
  const H = unitToQuad(corners);
  const index = new Int32Array(N * N), fx = new Uint16Array(N * N), fy = new Uint16Array(N * N);
  for (let y = 0, k = 0; y < N; y++) {
    for (let x = 0; x < N; x++, k++) {
      const p = applyHomography(H, (x + 0.5) / N, (y + 0.5) / N);
      const sx = Math.min(Math.max(p[0] - 0.5, 0), w - 1);
      const sy = Math.min(Math.max(p[1] - 0.5, 0), h - 1);
      const ix = Math.max(0, Math.min(Math.floor(sx), w - 2));
      const iy = Math.max(0, Math.min(Math.floor(sy), h - 2));
      index[k] = (iy * w + ix) * 4;
      fx[k] = w > 1 ? Math.round((sx - ix) * 256) : 0;
      fy[k] = h > 1 ? Math.round((sy - iy) * 256) : 0;
    }
  }
  return { index, fx, fy, stride: w * 4 };
}

export function applyWarpTable(table, src, out) {
  const { index, fx, fy, stride } = table;
  for (let k = 0, o = 0; k < index.length; k++, o += 4) {
    const i = index[k], j = i + stride, a = fx[k], b = fy[k];
    const w11 = a * b, w10 = (a << 8) - w11, w01 = (b << 8) - w11, w00 = 65536 - w11 - w10 - w01;
    out[o] = (src[i] * w00 + src[i + 4] * w10 + src[j] * w01 + src[j + 4] * w11 + 32768) >> 16;
    out[o + 1] = (src[i + 1] * w00 + src[i + 5] * w10 + src[j + 1] * w01 + src[j + 5] * w11 + 32768) >> 16;
    out[o + 2] = (src[i + 2] * w00 + src[i + 6] * w10 + src[j + 2] * w01 + src[j + 6] * w11 + 32768) >> 16;
    out[o + 3] = 255;
  }
  return out;
}

export function fitSize(width, height, maxSide) {
  const s = Math.min(1, maxSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * s)), height: Math.max(1, Math.round(height * s)) };
}
