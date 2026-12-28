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

// ---------- the band: one small picture of the board region, read once per camera frame ----------

/**
 * Which part of the camera picture to read for a board with these corners, and how small. The box is the bounding
 * box of the corners plus a rim (the board may have moved a little since the corners were measured), in whole
 * camera pixels. It is shrunk so that the longer side is about `target` band pixels, never enlarged.
 * halvings says how many times the picture must be halved first so that the last shrink is by less than two:
 * a plain shrink by more than two skips camera pixels, and the tracker needs them averaged.
 * Returns { x, y, w, h, width, height, kx, ky, halvings } or null when the box is empty.
 */
export function bandBox(corners, width, height, target = 288, rim = 0.045) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of corners) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  const pad = Math.max(6, rim * Math.max(x1 - x0, y1 - y0));
  // multiples of 4, so that up to two halvings land on whole pixels
  const x = Math.max(0, Math.floor((x0 - pad) / 4) * 4), y = Math.max(0, Math.floor((y0 - pad) / 4) * 4);
  let w = Math.min(width, Math.ceil((x1 + pad) / 4) * 4) - x, h = Math.min(height, Math.ceil((y1 + pad) / 4) * 4) - y;
  w -= w % 4; h -= h % 4;
  if (!(w >= 16 && h >= 16)) return null;
  let halvings = 0, big = Math.max(w, h);
  while (halvings < 2 && big / target > 2) { halvings++; big /= 2; }
  const k = Math.min(1, target / big), ow = Math.max(8, Math.round((w >> halvings) * k)), oh = Math.max(8, Math.round((h >> halvings) * k));
  return { x, y, w, h, width: ow, height: oh, kx: ow / w, ky: oh / h, halvings };
}

/** True when the corners lie inside the box of a band, with `room` camera pixels to spare. */
export function bandCovers(band, corners, room = 0) {
  for (const [x, y] of corners) if (x < band.x + room || y < band.y + room || x > band.x + band.w - room || y > band.y + band.h - room) return false;
  return true;
}

/** Reference band maker on the CPU, for Node (tests and rigs). The browser does this with drawImage or a shader. */
export function cropBand(rgba, width, height, box, out) {
  const { x, y, w, h, width: ow, height: oh } = box, data = out && out.length === ow * oh * 4 ? out : new Uint8ClampedArray(ow * oh * 4);
  const fx = w / ow, fy = h / oh, nx = Math.max(1, Math.round(fx)), ny = Math.max(1, Math.round(fy)), inv = 1 / (nx * ny);
  for (let j = 0, o = 0; j < oh; j++) for (let i = 0; i < ow; i++, o += 4) {
    let r = 0, g = 0, b = 0;
    for (let q = 0; q < ny; q++) for (let p = 0; p < nx; p++) {
      const sx = Math.min(width - 1.001, Math.max(0, x + (i + (p + 0.5) / nx) * fx - 0.5)), sy = Math.min(height - 1.001, Math.max(0, y + (j + (q + 0.5) / ny) * fy - 0.5));
      const ix = sx | 0, iy = sy | 0, ax = sx - ix, ay = sy - iy, a = (iy * width + ix) * 4, c = a + width * 4;
      const w00 = (1 - ax) * (1 - ay), w10 = ax * (1 - ay), w01 = (1 - ax) * ay, w11 = ax * ay;
      r += rgba[a] * w00 + rgba[a + 4] * w10 + rgba[c] * w01 + rgba[c + 4] * w11;
      g += rgba[a + 1] * w00 + rgba[a + 5] * w10 + rgba[c + 1] * w01 + rgba[c + 5] * w11;
      b += rgba[a + 2] * w00 + rgba[a + 6] * w10 + rgba[c + 2] * w01 + rgba[c + 6] * w11;
    }
    data[o] = r * inv; data[o + 1] = g * inv; data[o + 2] = b * inv; data[o + 3] = 255;
  }
  return { ...box, data };
}

const scratchH = new Float64Array(9), scratchQ = [[0, 0], [0, 0], [0, 0], [0, 0]];
/**
 * Cuts the board out of a band: N x N RGBA into out, row 0 is the top of the board. corners are in camera pixels.
 * One bilinear reading per board pixel (the band is made about twice as fine as the board, so that reading is an
 * average of the camera pixels under it). No table and no allocation, the corners may change on every frame.
 * The exact place in the band is worked out at every eighth pixel of a row and the pixels between are spaced
 * evenly, in whole-number steps. On a board seen at a slant that is off by less than a hundredth of a pixel.
 */
export function warpBand(band, corners, N, out) {
  const { data, width: w, height: h, x: bx, y: by, kx, ky } = band;
  for (let i = 0; i < 4; i++) { scratchQ[i][0] = (corners[i][0] - bx) * kx; scratchQ[i][1] = (corners[i][1] - by) * ky; }
  const H = unitToQuad(scratchQ, scratchH);
  const xm = (w - 1.01) * 65536, ym = (h - 1.01) * 65536, stride = w * 4, step = 1 / N, SEG = 8;
  for (let y = 0, o = 0; y < N; y++) {
    const v = (y + 0.5) * step;
    const ax = H[1] * v + H[2], ay = H[4] * v + H[5], aw = H[7] * v + H[8];
    let u = 0.5 * step, q = 1 / (H[6] * u + aw);
    let px = ((H[0] * u + ax) * q - 0.5) * 65536, py = ((H[3] * u + ay) * q - 0.5) * 65536;
    for (let x = 0; x < N; x += SEG) {
      // the place of the pixel one segment on, and even steps up to it
      u = (x + SEG + 0.5) * step; q = 1 / (H[6] * u + aw);
      const nx = ((H[0] * u + ax) * q - 0.5) * 65536, ny = ((H[3] * u + ay) * q - 0.5) * 65536;
      const dx = (nx - px) / SEG, dy = (ny - py) / SEG;
      const end = Math.min(N, x + SEG);
      let fx = px, fy = py;
      for (let k = x; k < end; k++, o += 4, fx += dx, fy += dy) {
        const sx = fx < 0 ? 0 : fx > xm ? xm : fx | 0, sy = fy < 0 ? 0 : fy > ym ? ym : fy | 0;
        const a = (sx >> 8) & 255, b = (sy >> 8) & 255, i = (sy >> 16) * stride + (sx >> 16) * 4, j = i + stride;
        const w11 = a * b, w10 = (a << 8) - w11, w01 = (b << 8) - w11, w00 = 65536 - w11 - w10 - w01;
        out[o] = (data[i] * w00 + data[i + 4] * w10 + data[j] * w01 + data[j + 4] * w11 + 32768) >> 16;
        out[o + 1] = (data[i + 1] * w00 + data[i + 5] * w10 + data[j + 1] * w01 + data[j + 5] * w11 + 32768) >> 16;
        out[o + 2] = (data[i + 2] * w00 + data[i + 6] * w10 + data[j + 2] * w01 + data[j + 6] * w11 + 32768) >> 16;
        out[o + 3] = 255;
      }
      px = nx; py = ny;
    }
  }
  return out;
}

// ---------- the band straight from the camera's own pixels (brightness and colour planes) ----------

// How the camera's numbers become red, green and blue, times 256. The camera says which rule it uses, or the
// grabber finds out by comparing with what a canvas draws (grabber.js).
export const YUV_RULES = {
  '601': { y0: 16, ky: 298, rv: 409, gu: -100, gv: -208, bu: 516 },
  '601-full': { y0: 0, ky: 256, rv: 359, gu: -88, gv: -183, bu: 454 },
  '709': { y0: 16, ky: 298, rv: 459, gu: -55, gv: -136, bu: 541 },
  '709-full': { y0: 0, ky: 256, rv: 403, gu: -48, gv: -120, bu: 475 },
};

/**
 * Makes the band out of raw camera planes. buf holds the region box.w x box.h of the picture as the camera stores
 * it: one plane of brightness, and colour at half the size, either as two planes (format 'I420') or as one plane
 * with the two values side by side ('NV12'). layout is [{ offset, stride }] per plane, as VideoFrame.copyTo gives it.
 * Brightness is read between the camera pixels (so the band keeps the board's place to a fraction of a pixel), and
 * averaged over a few readings when the region shrinks by more than two. Colour is read at the nearest place.
 * scratch may hold the tables of an earlier call for the same sizes: { key, xi, xf, yi, yf }.
 * Returns out (RGBA, box.width x box.height), or null for a format this does not know.
 */
export function planesToBand(buf, layout, format, box, rule, out, scratch = {}) {
  const nv = format === 'NV12';
  if (!nv && format !== 'I420' && format !== 'I420A') return null;
  const { w, h, width: ow, height: oh } = box;
  const fx = w / ow, fy = h / oh, m = Math.max(1, Math.ceil(Math.max(fx, fy) / 2.2));
  const key = `${w},${h},${ow},${oh}`;
  if (scratch.key !== key) {
    scratch.key = key;
    // per band column (and row) and reading: the camera pixel to the left (above) and the weight of the next one
    scratch.xi = new Int32Array(ow * m); scratch.xf = new Int32Array(ow * m);
    scratch.yi = new Int32Array(oh * m); scratch.yf = new Int32Array(oh * m);
    scratch.cx = new Int32Array(ow);
    const fill = (n, f, size, at, fr) => {
      for (let i = 0; i < n; i++) for (let t = 0; t < m; t++) {
        const p = Math.min(size - 1.001, Math.max(0, (i + (t + 0.5) / m) * f - 0.5)), q = Math.floor(p);
        at[i * m + t] = q; fr[i * m + t] = Math.round((p - q) * 256);
      }
    };
    fill(ow, fx, w, scratch.xi, scratch.xf); fill(oh, fy, h, scratch.yi, scratch.yf);
    for (let i = 0; i < ow; i++) scratch.cx[i] = Math.min(((w + 1) >> 1) - 1, ((i + 0.5) * fx) >> 1) * (nv ? 2 : 1);
    // the nearest whole camera pixel of every reading, for the shrinks by more than two
    scratch.near = new Int32Array(ow * m);
    for (let i = 0; i < ow * m; i++) scratch.near[i] = scratch.xi[i] + (scratch.xf[i] >> 7);
  }
  const { xi, xf, yi, yf, cx, near } = scratch;
  const yo = layout[0].offset | 0, ys = layout[0].stride | 0, uo = layout[1].offset | 0, us = layout[1].stride | 0;
  const vo = (nv ? uo + 1 : layout[2].offset) | 0, vs = (nv ? us : layout[2].stride) | 0;
  const ch = (h + 1) >> 1;
  const y0 = rule.y0 | 0, ky = rule.ky | 0, rv = rule.rv | 0, gu = rule.gu | 0, gv = rule.gv | 0, bu = rule.bu | 0;
  for (let j = 0, o = 0; j < oh; j++) {
    const cy = Math.min(ch - 1, ((j + 0.5) * fy) >> 1), urow = (uo + cy * us) | 0, vrow = (vo + cy * vs) | 0;
    if (m === 1) {
      const row = (yo + yi[j] * ys) | 0, b = yf[j] | 0, nb = (256 - b) | 0;
      for (let i = 0; i < ow; i++, o += 4) {
        const p = (row + xi[i]) | 0, a = xf[i] | 0, na = (256 - a) | 0;
        const Y = ((buf[p] * na + buf[p + 1] * a) * nb + (buf[p + ys] * na + buf[p + ys + 1] * a) * b + 32768) >> 16;
        const k = cx[i], c = ((Y - y0) * ky + 128) | 0, d = (buf[urow + k] - 128) | 0, e = (buf[vrow + k] - 128) | 0;
        out[o] = (c + rv * e) >> 8; out[o + 1] = (c + gu * d + gv * e) >> 8; out[o + 2] = (c + bu * d) >> 8; out[o + 3] = 255;
      }
    } else if (m === 2) {
      // four camera pixels spread over the place of the band pixel, at whole pixels
      const j2 = j * 2, r0 = (yo + (yi[j2] + (yf[j2] >> 7)) * ys) | 0, r1 = (yo + (yi[j2 + 1] + (yf[j2 + 1] >> 7)) * ys) | 0;
      for (let i = 0, i2 = 0; i < ow; i++, i2 += 2, o += 4) {
        const x0 = near[i2], x1 = near[i2 + 1];
        const Y = (buf[r0 + x0] + buf[r0 + x1] + buf[r1 + x0] + buf[r1 + x1] + 2) >> 2;
        const k = cx[i], c = ((Y - y0) * ky + 128) | 0, d = (buf[urow + k] - 128) | 0, e = (buf[vrow + k] - 128) | 0;
        out[o] = (c + rv * e) >> 8; out[o + 1] = (c + gu * d + gv * e) >> 8; out[o + 2] = (c + bu * d) >> 8; out[o + 3] = 255;
      }
    } else {
      const mm = m * m;
      for (let i = 0; i < ow; i++, o += 4) {
        let sum = 0;
        for (let q = 0; q < m; q++) { const row = (yo + (yi[j * m + q] + (yf[j * m + q] >> 7)) * ys) | 0; for (let t = 0; t < m; t++) sum = (sum + buf[row + near[i * m + t]]) | 0; }
        const Y = (sum / mm) | 0;
        const k = cx[i], c = ((Y - y0) * ky + 128) | 0, d = (buf[urow + k] - 128) | 0, e = (buf[vrow + k] - 128) | 0;
        out[o] = (c + rv * e) >> 8; out[o + 1] = (c + gu * d + gv * e) >> 8; out[o + 2] = (c + bu * d) >> 8; out[o + 3] = 255;
      }
    }
  }
  return out;
}

/** Mean difference per colour value between two RGBA pictures of the same size, read at every third pixel. */
export function pictureDiff(a, b) {
  let sum = 0, n = 0;
  for (let i = 0; i + 2 < a.length && i + 2 < b.length; i += 12) { sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); n += 3; }
  return n ? sum / n : Infinity;
}
