// The warps. One camera frame in, one N x N board image out. No dependency on the page, so the page (grabber.js) and
// the worker (grab-worker.js) share this file.
//
//   GLWarper        WebGL2. Upload the frame, sample it through the homography, readPixels.
//   Canvas2DWarper  drawImage of the board's bounding box, getImageData, lookup table.
//   PlaneWarper     VideoFrame.copyTo of the board's bounding box straight out of the camera buffer, lookup table on
//                   the YUV planes. Touches no canvas and no graphics chip, so there is no readback to wait for.
//
// All three sample the same points with the same anti-aliasing, so the tracker cannot tell them apart.

import { computeHomography, unitToUvMatrix, boardBounds, buildWarpLUT, applyWarpLUT } from './homography.js';

export function makeCanvas(w, h) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

/** Can this thread make a WebGL2 context? The test context is given back at once, phones allow only a few. */
export function testWebGL2() {
  try {
    const gl = makeCanvas(2, 2).getContext('webgl2');
    if (!gl) return false;
    const ext = gl.getExtension('WEBGL_lose_context');
    if (ext) ext.loseContext();
    return true;
  } catch (e) { return false; }
}

/**
 * Give a fresh tracker what another one knew. With the learned looks it reads the running game off the board, which
 * is right even when moves were played during the change. Only without them it is told the last position, because
 * then it would learn the looks from a picture that may no longer show that position.
 * state is { calibration, fen, orientation } from saveTracker in grabber.js.
 */
export function restoreTracker(tracker, state) {
  if (state.calibration && tracker.importCalibration && tracker.importCalibration(state.calibration) !== false) {
    if (state.orientation && tracker.setOrientation) tracker.setOrientation(state.orientation);
  } else if (state.fen && tracker.reset) tracker.reset(state.fen, state.orientation || undefined);
}

/** Pixel size of any frame source (video, canvas, ImageBitmap, VideoFrame). */
export function sourceSize(src) {
  if (!src) return [0, 0];
  if (src.videoWidth !== undefined) return [src.videoWidth, src.videoHeight];
  if (src.displayWidth !== undefined) return [src.displayWidth, src.displayHeight];
  return [src.width || 0, src.height || 0];
}

export const AA_MODES = ['taps1', 'taps4', 'taps16', 'mipmap'];

/**
 * Anti-aliasing that fits how much the board is shrunk. One bilinear tap is clean up to about 1.5 camera pixels
 * per board pixel, four taps up to 3, sixteen beyond (tests/finder/aa-eval.mjs has the numbers).
 */
export function aaFor(corners, size) {
  let edge = 0;
  for (let i = 0; i < 4; i++) { const a = corners[i], b = corners[(i + 1) % 4]; edge = Math.max(edge, Math.hypot(a[0] - b[0], a[1] - b[1])); }
  const shrink = edge / size;
  return shrink <= 1.5 ? 'taps1' : shrink <= 3 ? 'taps4' : 'taps16';
}
export const TAPS = { taps1: 1, taps4: 2, taps16: 4, mipmap: 1 };

const VERT = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

const fragSrc = (taps) => `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform mat3 uH;
uniform float uN;
out vec4 o;
vec3 smp(vec2 b) { vec3 p = uH * vec3(b, 1.0); return texture(uTex, p.xy / p.z).rgb; }
void main() {
  // Framebuffer row 0 is the top of the board, so readPixels returns the rows in board order.
  vec2 px = gl_FragCoord.xy;
  vec3 c = vec3(0.0);
  const int T = ${taps};
  for (int j = 0; j < T; j++) {
    for (int i = 0; i < T; i++) {
      vec2 off = (vec2(float(i), float(j)) + 0.5) / float(T) - 0.5;
      c += smp((px + off) / uN);
    }
  }
  o = vec4(c / float(T * T), 1.0);
}`;

/** WebGL2 warp. Works on an HTMLCanvasElement or an OffscreenCanvas, on the page or in a worker. */
export class GLWarper {
  constructor(canvas, { size = 128, aa = 'taps4', crop = false } = {}) {
    this.size = size;
    this.crop = crop && typeof VideoFrame === 'function'; // upload only the board's box of a frame
    this.box = null;
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { antialias: false, depth: false, stencil: false, alpha: false, premultipliedAlpha: false, preserveDrawingBuffer: false, desynchronized: true, powerPreference: 'high-performance' });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl;
    this.programs = {};
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    // Render target.
    this.target = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.target);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, size, size);
    this.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.target, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('WebGL framebuffer is incomplete');
    gl.viewport(0, 0, size, size);
    // One big triangle.
    this.vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    this.pbo = null; this.sync = null;
    this.matrix = null;
    this.out = new Uint8ClampedArray(size * size * 4);
    this.out8 = new Uint8Array(this.out.buffer);
    this.lost = false;
    if (canvas.addEventListener) {
      canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; });
    }
    this.setAA(aa);
  }

  _program(taps) {
    if (this.programs[taps]) return this.programs[taps];
    const gl = this.gl;
    const mk = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`shader: ${gl.getShaderInfoLog(s)}`);
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, VERT)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fragSrc(taps)));
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`program: ${gl.getProgramInfoLog(p)}`);
    const prog = { p, uH: gl.getUniformLocation(p, 'uH'), uN: gl.getUniformLocation(p, 'uN'), uTex: gl.getUniformLocation(p, 'uTex') };
    this.programs[taps] = prog;
    return prog;
  }

  setAA(aa) {
    if (!TAPS[aa]) throw new Error(`unknown aa mode ${aa}`);
    const gl = this.gl;
    this.aa = aa;
    this.prog = this._program(TAPS[aa]);
    gl.useProgram(this.prog.p);
    gl.uniform1f(this.prog.uN, this.size);
    gl.uniform1i(this.prog.uTex, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, aa === 'mipmap' ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    if (this.matrix) gl.uniformMatrix3fv(this.prog.uH, false, this.matrix);
  }

  /** corners in source pixels, TL TR BR BL. */
  setCorners(corners, srcW, srcH) {
    this.box = null;
    if (this.crop) {
      const b = boardBounds(corners, srcW, srcH, 2), x = b.x & ~1, y = b.y & ~1;
      this.box = { x, y, width: Math.min(srcW & ~1, (b.x + b.w + 1) & ~1) - x, height: Math.min(srcH & ~1, (b.y + b.h + 1) & ~1) - y };
      this.matrix = unitToUvMatrix(corners.map((p) => [p[0] - x, p[1] - y]), this.box.width, this.box.height);
    } else this.matrix = unitToUvMatrix(corners, srcW, srcH);
    if (this.matrix) this.gl.uniformMatrix3fv(this.prog.uH, false, this.matrix);
    return !!this.matrix;
  }

  /** True when the browser took the context away (memory pressure, app switch). A new warper is needed then. */
  isLost() { return this.lost || this.gl.isContextLost(); }

  /** Upload a frame and draw the warp into the target. */
  draw(source) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    let cut = null;
    if (this.box) {
      const vr = source.visibleRect, b = this.box;
      if (source.rotation) throw new Error('a rotated frame cannot be cropped');
      cut = new VideoFrame(source, { timestamp: source.timestamp ?? 0, visibleRect: vr ? { x: vr.x + b.x, y: vr.y + b.y, width: b.width, height: b.height } : b });
    }
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cut || source); } finally { if (cut) cut.close(); }
    if (this.aa === 'mipmap') gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Blocking readback into the reused output buffer. */
  read(out) {
    const gl = this.gl;
    const dst = out ? new Uint8Array(out.buffer, out.byteOffset, out.byteLength) : this.out8;
    gl.readPixels(0, 0, this.size, this.size, gl.RGBA, gl.UNSIGNED_BYTE, dst);
    return out || this.out;
  }

  /** Upload, warp, read. The returned buffer is reused by the next call unless `out` is given. */
  grab(source, out) {
    this.draw(source);
    return this.read(out);
  }

  /**
   * Non-blocking readback. Starts a copy into a pixel buffer object and resolves when the GPU is done.
   * The page is not blocked, but the pixels arrive at least one task later.
   */
  grabAsync(source, out) {
    const gl = this.gl;
    this.draw(source);
    if (!this.pbo) {
      this.pbo = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, this.size * this.size * 4, gl.STREAM_READ);
    } else gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
    gl.readPixels(0, 0, this.size, this.size, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const dst = out ? new Uint8Array(out.buffer, out.byteOffset, out.byteLength) : this.out8;
    return new Promise((resolve, reject) => {
      let tries = 0;
      const ch = typeof MessageChannel === 'function' ? new MessageChannel() : null;
      const again = () => { if (ch && tries < 200) ch.port2.postMessage(0); else setTimeout(poll, 0); };
      const poll = () => {
        tries++;
        const st = gl.clientWaitSync(sync, 0, 0);
        if (st === gl.WAIT_FAILED || tries > 2000) { gl.deleteSync(sync); if (ch) ch.port1.close(); reject(new Error('async readback failed')); return; }
        if (st === gl.TIMEOUT_EXPIRED) { again(); return; }
        gl.deleteSync(sync);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, dst);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        if (ch) ch.port1.close();
        resolve(out || this.out);
      };
      if (ch) ch.port1.onmessage = poll;
      again();
    });
  }

  dispose() {
    const gl = this.gl;
    const ext = gl.getExtension('WEBGL_lose_context');
    if (ext) ext.loseContext();
  }
}

/** 2D canvas warp. Unscaled crop of the board's bounding box, then a lookup table with the same taps as the shader. */
export class Canvas2DWarper {
  /** @param {{size?: number, aa?: string, oversample?: number}} [o] oversample shrinks the crop first (faster to read, blurs less evenly) */
  constructor({ size = 128, aa = 'taps4', oversample = Infinity } = {}) {
    this.size = size; this.oversample = oversample; this.aa = aa;
    this.canvas = makeCanvas(8, 8);
    // No `desynchronized` here. It asks for a low-latency path to the screen, this canvas is only ever read.
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true, alpha: false });
    if (!this.ctx) throw new Error('2D canvas is not available');
    this.out = new Uint8ClampedArray(size * size * 4);
    this.lut = null; this.box = null; this.last = null;
  }

  setAA(aa) {
    if (!TAPS[aa]) throw new Error(`unknown aa mode ${aa}`);
    if (aa === this.aa) return;
    this.aa = aa;
    if (this.last) this.setCorners(...this.last);
  }

  setCorners(corners, srcW, srcH) {
    this.last = [corners, srcW, srcH];
    const box = boardBounds(corners, srcW, srcH, 2);
    const want = this.size * this.oversample;
    const k = Math.min(1, want / Math.max(box.w, box.h)); // never upscale the crop
    const cw = Math.max(2, Math.round(box.w * k)), ch = Math.max(2, Math.round(box.h * k));
    if (this.canvas.width !== cw || this.canvas.height !== ch) { this.canvas.width = cw; this.canvas.height = ch; }
    this.ctx.imageSmoothingEnabled = true;
    this.ctx.imageSmoothingQuality = 'medium';
    this.box = box; this.cw = cw; this.ch = ch;
    this.lut = buildWarpLUT(corners, box, cw, ch, this.size, this.aa === 'mipmap' ? 4 : TAPS[this.aa]);
    return true;
  }

  isLost() { return false; }

  grab(source, out) {
    const { box, cw, ch } = this;
    this.ctx.drawImage(source, box.x, box.y, box.w, box.h, 0, 0, cw, ch);
    const img = this.ctx.getImageData(0, 0, cw, ch);
    return applyWarpLUT(this.lut, img.data, out || this.out);
  }

  dispose() {}
}

/** Y'CbCr to RGB factors. [scale of Y, offset of Y, R from V, G from U, G from V, B from U] */
function yuvFactors(cs) {
  const m = cs && cs.matrix;
  const kr = m === 'bt709' ? 0.2126 : m === 'bt2020-ncl' ? 0.2627 : 0.299;
  const kb = m === 'bt709' ? 0.0722 : m === 'bt2020-ncl' ? 0.0593 : 0.114;
  const kg = 1 - kr - kb;
  const full = !!(cs && cs.fullRange);
  const c = full ? 1 : 255 / 224;
  return [full ? 1 : 255 / 219, full ? 0 : 16, 2 * (1 - kr) * c, (2 * kb * (1 - kb) / kg) * c, (2 * kr * (1 - kr) / kg) * c, 2 * (1 - kb) * c];
}

const PLANES = { I420: 'i420', I420A: 'i420', NV12: 'nv12', NV12A: 'nv12', RGBA: 'rgba', RGBX: 'rgba', BGRA: 'bgra', BGRX: 'bgra' };

/**
 * Warp from the raw planes of a VideoFrame. Only the board's box is copied out. Every board pixel is the mean of a
 * 4 x 4 grid of single camera pixels (2 x 2 on the colour planes). For the usual shrink of 2 to 5 that is the same box
 * filter the shader's 16 taps give.
 */
export class PlaneWarper {
  constructor({ size = 128 } = {}) {
    this.size = size;
    this.out = new Uint8ClampedArray(size * size * 4);
    this.buf = new Uint8Array(0);
    this.corners = null; this.box = null; this.key = '';
    this.yIdx = new Uint32Array(size * size * 16);
    this.cIdx = new Uint32Array(size * size * 4);
    this.canvas = null;
  }

  setAA() {}
  isLost() { return false; }

  setCorners(corners, srcW, srcH) {
    const b = boardBounds(corners, srcW, srcH, 2);
    // Colour planes have half the resolution, so the box starts and ends on even pixels.
    const x = b.x & ~1, y = b.y & ~1;
    this.box = { x, y, w: Math.min(srcW & ~1, (b.x + b.w + 1) & ~1) - x, h: Math.min(srcH & ~1, (b.y + b.h + 1) & ~1) - y };
    this.corners = corners; this.w = srcW; this.h = srcH; this.key = '';
    return true;
  }

  /** Board pixel to byte offsets in the copied planes. Rebuilt only when the corners or the layout change. */
  _table(kind, layout) {
    const N = this.size, { x: bx, y: by, w, h } = this.box, H = computeHomography(this.corners, N);
    const at = (px, py) => { const q = H[6] * px + H[7] * py + H[8]; return [(H[0] * px + H[1] * py + H[2]) / q - bx, (H[3] * px + H[4] * py + H[5]) / q - by]; };
    const lim = (v, hi) => (v < 0 ? 0 : v > hi ? hi : v | 0);
    const rgb = kind === 'rgba' || kind === 'bgra', step = rgb ? 4 : 1;
    const L0 = layout[0], L1 = layout[1], cw = w >> 1, ch = h >> 1;
    let k = 0, c = 0;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      for (let q = 0; q < 4; q++) for (let p = 0; p < 4; p++) {
        const [x, y] = at(i + (p + 0.5) / 4, j + (q + 0.5) / 4);
        this.yIdx[k++] = L0.offset + lim(y, h - 1) * L0.stride + lim(x, w - 1) * step;
      }
      if (!rgb) for (let q = 0; q < 2; q++) for (let p = 0; p < 2; p++) {
        const [x, y] = at(i + (p + 0.5) / 2, j + (q + 0.5) / 2);
        this.cIdx[c++] = L1.offset + lim(y / 2, ch - 1) * L1.stride + lim(x / 2, cw - 1) * (kind === 'nv12' ? 2 : 1);
      }
    }
  }

  /** @param {VideoFrame} frame @returns {Promise<Uint8ClampedArray>} */
  async grab(frame, out = this.out) {
    const kind = PLANES[frame.format];
    if (!kind) throw new Error(`frame format ${frame.format} cannot be read`);
    const vr = frame.visibleRect;
    if (frame.rotation || frame.flip || vr.width !== frame.displayWidth || vr.height !== frame.displayHeight) throw new Error('rotated or scaled frames cannot be read plane by plane');
    if (vr.width !== this.w || vr.height !== this.h) throw new Error('frame size differs from the corners');
    const box = this.box, rect = { x: vr.x + box.x, y: vr.y + box.y, width: box.w, height: box.h };
    const need = frame.allocationSize({ rect });
    if (this.buf.length < need) this.buf = new Uint8Array(need);
    const layout = await frame.copyTo(this.buf, { rect });
    if (this.box !== box) return this.grab(frame, out); // the corners moved while the copy ran
    const key = `${kind} ${layout.map((l) => `${l.offset}/${l.stride}`).join(' ')}`;
    if (key !== this.key) { this._table(kind, layout); this.key = key; }
    const { buf, yIdx, cIdx } = this, n = this.size * this.size;
    if (kind === 'rgba' || kind === 'bgra') {
      const R = kind === 'rgba' ? 0 : 2, B = 2 - R;
      for (let i = 0, k = 0, o = 0; i < n; i++, o += 4) {
        let r = 8, g = 8, b = 8;
        for (const e = k + 16; k < e; k++) { const p = yIdx[k]; r += buf[p + R]; g += buf[p + 1]; b += buf[p + B]; }
        out[o] = r >> 4; out[o + 1] = g >> 4; out[o + 2] = b >> 4; out[o + 3] = 255;
      }
      return out;
    }
    const [ys, yo, rv, gu, gv, bu] = yuvFactors(frame.colorSpace);
    const vOff = kind === 'nv12' ? 1 : layout[2].offset - layout[1].offset; // both colour planes have the same stride
    for (let i = 0, k = 0, c = 0, o = 0; i < n; i++, k += 16, c += 4, o += 4) {
      const y = ((buf[yIdx[k]] + buf[yIdx[k + 1]] + buf[yIdx[k + 2]] + buf[yIdx[k + 3]] + buf[yIdx[k + 4]] + buf[yIdx[k + 5]] + buf[yIdx[k + 6]] + buf[yIdx[k + 7]]
        + buf[yIdx[k + 8]] + buf[yIdx[k + 9]] + buf[yIdx[k + 10]] + buf[yIdx[k + 11]] + buf[yIdx[k + 12]] + buf[yIdx[k + 13]] + buf[yIdx[k + 14]] + buf[yIdx[k + 15]]) * 0.0625 - yo) * ys;
      const a0 = cIdx[c], a1 = cIdx[c + 1], a2 = cIdx[c + 2], a3 = cIdx[c + 3];
      const u = (buf[a0] + buf[a1] + buf[a2] + buf[a3]) * 0.25 - 128;
      const v = (buf[a0 + vOff] + buf[a1 + vOff] + buf[a2 + vOff] + buf[a3 + vOff]) * 0.25 - 128;
      out[o] = y + rv * v; out[o + 1] = y - gu * u - gv * v; out[o + 2] = y + bu * u; out[o + 3] = 255;
    }
    return out;
  }

  dispose() {}
}

/** Low-res copy of the whole frame for findBoard. Returns { rgba, width, height } or null when there is no frame yet. */
export function grabFullFrame(source, maxSide = 480, state = {}) {
  const [w, h] = sourceSize(source);
  if (!w || !h) return null;
  const k = Math.min(1, maxSide / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * k)), ch = Math.max(1, Math.round(h * k));
  if (!state.canvas) {
    state.canvas = makeCanvas(cw, ch);
    state.ctx = state.canvas.getContext('2d', { willReadFrequently: true, alpha: false });
  }
  if (state.canvas.width !== cw || state.canvas.height !== ch) { state.canvas.width = cw; state.canvas.height = ch; }
  state.ctx.imageSmoothingEnabled = true;
  state.ctx.imageSmoothingQuality = k < 0.6 ? 'medium' : 'low';
  state.ctx.drawImage(source, 0, 0, w, h, 0, 0, cw, ch);
  const img = state.ctx.getImageData(0, 0, cw, ch);
  return { rgba: img.data, width: cw, height: ch, scale: k, sourceWidth: w, sourceHeight: h };
}
