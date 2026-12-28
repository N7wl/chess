// Camera frame -> small straight board image. Browser only, the maths is in grabber-math.js.
// corners are TL, TR, BR, BL in full-size source pixels (scale up what findBoard returns for a grabFull image).
// grab() returns the same object and the same pixel buffer every time. Copy it if you need to keep it.
// hold() pins the camera picture of this moment, so that everything read afterwards comes from the very same
// picture even when the work takes longer than a camera frame (a slow phone). The board corners found in one
// picture must not be used to cut the board out of the next one. release() lets the picture go. Without hold()
// every call reads whatever the camera shows at that moment.
//
// One read per camera frame. Reading pixels back from the camera picture is the dear part on a phone, so it is
// done once: band(corners) reads the region around the board as a small picture (about 288 pixels on its longer
// side, the camera pixels averaged). The corner follower (follow.js) works on that band, and warp(corners) cuts the
// straight board out of the same band on the processor. grab() is the two in one call.
// Two ways to make the band at once: '2d' (drawImage and getImageData on a canvas kept in memory) and 'webgl' (the
// picture as a texture, a shader that averages, readPixels). 'webcodecs' is webgl fed with a VideoFrame. Which one
// is faster depends on the phone, so 'auto' times them on the first use and keeps the faster one.
// A third way, 'planes', skips the canvas: bandSoon(corners) copies only the board region of the camera's own
// brightness and colour planes (VideoFrame.copyTo with a rectangle) and turns that into the band here. A canvas
// converts the WHOLE camera picture to colour on every draw, so its cost grows with the camera size. The planes
// way costs the same for a small and a big camera picture. It answers a moment later (a promise), it is checked
// against the canvas way on its first use (same colours, and really faster), and it is dropped when it is not.
import { bandBox, bandCovers, warpBand, fitSize, planesToBand, pictureDiff, YUV_RULES } from './grabber-math.js';

const VERT = 'attribute vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }';
// 4 x 4 bilinear taps per band pixel, spread over the camera pixels under it, so nothing is skipped when the
// region shrinks. Row 0 of the target is the top of the band, so readPixels needs no flip.
const FRAG = `precision highp float;
uniform sampler2D tex; uniform vec4 box;
void main() {
  vec3 sum = vec3(0.0);
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    vec2 o = (vec2(float(i), float(j)) - 1.5) * 0.25;
    sum += texture2D(tex, box.xy + (gl_FragCoord.xy + o) * box.zw).rgb;
  }
  gl_FragColor = vec4(sum / 16.0, 1.0);
}`;

const now = () => performance.now();
const BAND = 224;            // longer side of the band in pixels, a good one and a half times the board picture
const ROOM = 232;            // the canvas and the render target are this big, whatever the band of a frame needs

function sourceSize(s) {
  if (typeof s.videoWidth === 'number') return s.readyState >= 2 ? [s.videoWidth, s.videoHeight] : [0, 0];
  return [s.naturalWidth || s.displayWidth || s.width || 0, s.naturalHeight || s.displayHeight || s.height || 0];
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

// Every maker returns { read(src, box, srcW, srcH) -> Uint8ClampedArray | null, dispose() }.
// box is what bandBox gives. The pixels are box.width x box.height RGBA, top row first.
function createGl() {
  const canvas = makeCanvas(ROOM, ROOM);
  const attrs = { alpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' };
  const gl = canvas.getContext('webgl2', attrs) || canvas.getContext('webgl', attrs);
  if (!gl) throw new Error('grabber: no WebGL');
  const prog = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error('grabber shader: ' + gl.getShaderInfoLog(sh));
    gl.attachShader(prog, sh);
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('grabber link: ' + gl.getProgramInfoLog(prog));
  gl.useProgram(prog);
  // One triangle that covers the whole target.
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const uBox = gl.getUniformLocation(prog, 'box');
  const makeTex = () => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return t;
  };
  const target = makeTex();
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ROOM, ROOM, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
  makeTex(); // source texture, stays bound
  // one buffer for every read, so a frame leaves nothing for the garbage collector
  const buffer = new ArrayBuffer(ROOM * ROOM * 4), bytes = new Uint8Array(buffer);
  let view = null, viewLen = 0;
  return {
    read(src, box, w, h) {
      if (gl.isContextLost()) return null;
      const ow = box.width, oh = box.height;
      gl.viewport(0, 0, ow, oh);
      gl.uniform4f(uBox, box.x / w, box.y / h, 1 / (box.kx * w), 1 / (box.ky * h));
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.readPixels(0, 0, ow, oh, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      if (viewLen !== ow * oh * 4) { viewLen = ow * oh * 4; view = new Uint8ClampedArray(buffer, 0, viewLen); }
      return view;
    },
    dispose() { gl.getExtension('WEBGL_lose_context')?.loseContext(); },
  };
}

// Same shader, but the frame goes in as a VideoFrame. copyTo is async and would be a frame late.
function createCodecs() {
  if (typeof VideoFrame === 'undefined') throw new Error('grabber: no VideoFrame');
  const inner = createGl();
  const opts = { timestamp: 0 };
  return {
    dispose: inner.dispose,
    read(src, box, w, h) {
      if (typeof VideoFrame !== 'undefined' && src instanceof VideoFrame) return inner.read(src, box, w, h);
      const frame = new VideoFrame(src, opts);
      try { return inner.read(frame, box, w, h); } finally { frame.close(); }
    },
  };
}

// Canvas 2D draws the region small and reads it. A shrink by two is an exact average of four camera pixels, and
// the last step shrinks by less than two, so no camera pixel is skipped and the browser never has to build
// smaller copies of the whole picture (which the 'medium' quality setting would do on every frame).
// getImageData always allocates, the browser gives no way round that.
function create2d() {
  const make = (w, h) => {
    const canvas = makeCanvas(w, h), ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false });
    if (!ctx) throw new Error('grabber: no 2D canvas');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'low';
    return { canvas, ctx };
  };
  const main = make(ROOM, ROOM);
  const half = [null, null];
  const room = (i, w, h) => {
    if (!half[i]) half[i] = make(Math.max(ROOM, w), Math.max(ROOM, h));
    const c = half[i].canvas;
    if (c.width < w || c.height < h) { c.width = Math.max(c.width, w); c.height = Math.max(c.height, h); half[i].ctx.imageSmoothingQuality = 'low'; }
    return half[i];
  };
  return {
    read(src, box) {
      let from = src, sx = box.x, sy = box.y, sw = box.w, sh = box.h;
      for (let i = 0; i < box.halvings; i++) {
        const t = room(i, sw >> 1, sh >> 1);
        t.ctx.drawImage(from, sx, sy, sw, sh, 0, 0, sw >> 1, sh >> 1);
        from = t.canvas; sx = sy = 0; sw >>= 1; sh >>= 1;
      }
      main.ctx.drawImage(from, sx, sy, sw, sh, 0, 0, box.width, box.height);
      return main.ctx.getImageData(0, 0, box.width, box.height).data;
    },
    dispose() { main.canvas.width = main.canvas.height = 0; for (const t of half) if (t) t.canvas.width = t.canvas.height = 0; },
  };
}

const MAKERS = { webgl: createGl, '2d': create2d, webcodecs: createCodecs };

export function createGrabber({ source, size = 128, mode = 'auto', planes: wantPlanes = true }) {
  if (mode === 'planes') mode = '2d';        // remembered from an earlier visit: the canvas way stays as the stand-in
  if (mode !== 'auto' && !MAKERS[mode]) throw new Error('grabber: unknown mode ' + mode);
  const N = size;
  const board = new Uint8ClampedArray(N * N * 4);
  const result = { board, tCapture: 0, tGrab: 0, ms: 0 };
  let active = mode === 'auto' ? null : mode;
  let backend = null, corners = null;
  let frameTime = 0, rvfc = 0, disposed = false, fullCanvas = null, fullCtx = null;
  let pinned = null, snap = null, snapCtx = null, canFrame = typeof VideoFrame !== 'undefined', frameFails = 0;
  // the band of the picture in hand. fresh says that it was read from the picture that is pinned right now.
  const strip = { data: null, width: 0, height: 0, x: 0, y: 0, w: 0, h: 0, kx: 1, ky: 1, halvings: 0 };
  let fresh = false;
  // the planes way: 'untried' until its first use, then 'on' or 'off'
  let planes = wantPlanes && canFrame ? 'untried' : 'off', rule = null, raw = new Uint8Array(0), triedW = 0, triedH = 0, proof = null;
  const tables = {}, planeOut = new ArrayBuffer(ROOM * ROOM * 4);
  let planeView = null;

  if (typeof source.requestVideoFrameCallback === 'function') {
    const onFrame = (_t, meta) => {
      // captureTime exists for camera streams only. presentationTime is the next best.
      frameTime = meta.captureTime ?? meta.presentationTime;
      if (!disposed) rvfc = source.requestVideoFrameCallback(onFrame);
    };
    rvfc = source.requestVideoFrameCallback(onFrame);
  }

  function unpin() {
    if (pinned && pinned !== snap) { try { pinned.close(); } catch { /* already closed */ } }
    pinned = null;
    fresh = false;
  }

  // Times every way of reading the band on this device, fastest first. Each one is run for real: the picture goes
  // in, the pixels come back, the board is cut out.
  function benchmark() {
    const [w, h] = sourceSize(source);
    if (!w) return [];
    const quad = corners || [[0.2 * w, 0.1 * h], [0.8 * w, 0.1 * h], [0.8 * w, 0.9 * h], [0.2 * w, 0.9 * h]];
    const box = bandBox(quad, w, h, BAND);
    const out = [], scratch = new Uint8ClampedArray(N * N * 4);
    if (!box) return out;
    for (const name of Object.keys(MAKERS)) {
      let b = null;
      try {
        b = MAKERS[name]();
        const once = () => {
          const data = b.read(pinned ?? source, box, w, h);
          if (!data) return false;
          warpBand({ ...box, data }, quad, N, scratch);
          return true;
        };
        let ok = true;
        for (let i = 0; i < 4 && ok; i++) ok = once(); // warm up
        const t0 = now();
        let n = 0, t = t0;
        while (ok && n < 30 && t - t0 < 60) { ok = once(); n++; t = now(); }
        if (ok && n) out.push({ mode: name, msPerFrame: (t - t0) / n });
      } catch { /* this mode does not work on this device */ }
      b?.dispose();
    }
    return out.sort((a, b) => a.msPerFrame - b.msPerFrame);
  }

  function start() {
    if (!active) active = benchmark()[0]?.mode || '2d';
    try {
      backend = MAKERS[active]();
    } catch (e) {
      if (mode !== 'auto' || active === '2d') throw e;
      active = '2d';
      backend = MAKERS[active]();
    }
  }

  /**
   * Reads the region around these corners from the picture in hand. Returns the band (the same object every time,
   * its pixels are only good until the next call) or null. See follow.js for what a band is.
   */
  function band(c) {
    if (disposed || !c) return null;
    const [w, h] = sourceSize(source);
    if (!w) return null;
    const box = bandBox(c, w, h, BAND);
    if (!box) return null;
    if (!backend) start();
    let data;
    try { data = backend.read(pinned ?? source, box, w, h); } catch (err) {
      // a browser that cannot read from a pinned VideoFrame this way: go on with the live picture, and pin by canvas from now on
      if (!pinned || pinned === snap) throw err;
      unpin(); canFrame = false;
      data = backend.read(source, box, w, h);
    }
    if (!data) { backend = null; fresh = false; return null; }     // the GPU context was lost, a new one is built on the next call
    Object.assign(strip, box);
    strip.data = data;
    fresh = !!pinned;
    return strip;
  }

  // ---- the planes way ----
  const usable = (frame, w, h) => frame && frame !== snap && typeof frame.copyTo === 'function' && !frame.rotation && !frame.flip
    && frame.displayWidth === w && frame.displayHeight === h && (frame.format === 'I420' || frame.format === 'I420A' || frame.format === 'NV12');
  async function copyRegion(frame, box) {
    const rect = { x: box.x, y: box.y, width: box.w, height: box.h };
    const need = frame.allocationSize({ rect });
    if (raw.length < need) raw = new Uint8Array(need + 65536);
    return frame.copyTo(raw, { rect });
  }
  function fromPlanes(layout, format, box, r) {
    const len = box.width * box.height * 4;
    if (!planeView || planeView.length !== len) planeView = new Uint8ClampedArray(planeOut, 0, len);
    return planesToBand(raw, layout, format, box, r, planeView, tables);
  }
  function take(box, data) {
    Object.assign(strip, box);
    strip.data = data;
    fresh = !!pinned;
    return strip;
  }
  // First use: the same region is read the canvas way and the planes way. The colour rule that comes closest to
  // the canvas is kept, and the planes way is dropped at once when its picture does not match. Then it runs on
  // trial for a few frames (fresh code is slow, so the first use says little about speed), the canvas way is
  // timed once more, and the planes way stays only when it is clearly the faster one.
  const TRIAL = 8;
  let trial = [], canvasMs = Infinity;
  async function prove(c, w, h) {
    planes = 'off'; triedW = w; triedH = h; trial = [];
    const frame = pinned, box = bandBox(c, w, h, BAND);
    if (!box || !usable(frame, w, h)) return null;
    if (!backend) start();
    const t = now();
    const ref = backend.read(frame, box, w, h);
    canvasMs = now() - t;
    if (!ref) return null;
    const keep = ref.slice();
    const layout = await copyRegion(frame, box);
    if (disposed || pinned !== frame) return null;
    let best = null, bestDiff = Infinity;
    for (const name of Object.keys(YUV_RULES)) {
      const d = pictureDiff(keep, fromPlanes(layout, frame.format, box, YUV_RULES[name]));
      if (d < bestDiff) { bestDiff = d; best = name; }
    }
    proof = { rule: best, diff: bestDiff, planesMs: null, canvasMs, format: frame.format, kept: false };
    if (bestDiff < 6) { planes = 'trial'; rule = YUV_RULES[best]; }
    return take(box, keep);
  }
  /**
   * The band for these corners by the planes way. Returns a promise of the band, or null when the planes way is
   * not in use (then call band()). The promise gives null when it did not work this time.
   */
  function bandSoon(c) {
    if (disposed || !c || planes === 'off' || !pinned || pinned === snap) return null;
    const [w, h] = sourceSize(source);
    if (!w) return null;
    if (planes !== 'untried' && (w !== triedW || h !== triedH)) planes = 'untried';      // the phone was turned
    if (planes === 'untried') return prove(c, w, h).catch(() => { planes = 'off'; return null; });
    const frame = pinned, box = bandBox(c, w, h, BAND);
    if (!box || !usable(frame, w, h)) return null;
    const t = now();
    return copyRegion(frame, box).then((layout) => {
      if (disposed || pinned !== frame) return null;
      const t1 = now();
      const data = fromPlanes(layout, frame.format, box, rule);
      if (planes === 'trial') {
        (proof.waits ??= []).push(+(t1 - t).toFixed(2)); (proof.turns ??= []).push(+(now() - t1).toFixed(2));
        trial.push(now() - t);
        if (trial.length >= TRIAL) {
          const a = now();
          if (backend?.read(frame, box, w, h)) canvasMs = Math.min(canvasMs, now() - a);
          const fast = trial.slice(-5).sort((x, y) => x - y)[2];
          planes = fast < 0.85 * canvasMs ? 'on' : 'off';
          proof = { ...proof, planesMs: fast, canvasMs, kept: planes === 'on' };
        }
      }
      return data ? take(box, data) : null;
    }, () => { planes = 'off'; return null; });
  }

  /** Cuts the board with these corners out of the band in hand. Reads a new band when that one does not hold them. */
  function warp(c) {
    if (disposed || !c) return null;
    const t0 = now();
    const b = fresh && strip.data && bandCovers(strip, c, 1) ? strip : band(c);
    if (!b) return null;
    warpBand(b, c, N, board);
    const t1 = now();
    result.tCapture = frameTime || t0; result.tGrab = t1; result.ms = t1 - t0;
    return result;
  }

  return {
    get mode() { return planes === 'on' || planes === 'trial' ? 'planes' : active; },
    /** How the planes way did against the canvas way: { rule, diff, planesMs, canvasMs, format, kept } or null. */
    get proof() { return proof; },

    setCorners(c) {
      corners = c ? c.map((p) => [p[0], p[1]]) : null;
      // Pick and warm the mode now, so the first real grab is already fast.
      if (corners && !backend && sourceSize(source)[0]) start();
    },

    band,
    bandSoon,
    warp,
    /** The board for the corners given to setCorners. One read of the picture and one cut. */
    grab() { return corners ? warp(corners) : null; },

    grabFull(maxSide = 480) {
      const [w, h] = sourceSize(source);
      if (disposed || !w) return null;
      const { width, height } = fitSize(w, h, maxSide);
      if (!fullCanvas) {
        fullCanvas = makeCanvas(width, height);
        fullCtx = fullCanvas.getContext('2d', { willReadFrequently: true, alpha: false });
      }
      if (fullCanvas.width !== width || fullCanvas.height !== height) {
        fullCanvas.width = width; fullCanvas.height = height;
      }
      try { fullCtx.drawImage(pinned ?? source, 0, 0, width, height); } catch (err) {
        if (!pinned || pinned === snap) throw err;
        unpin(); canFrame = false;
        fullCtx.drawImage(source, 0, 0, width, height);
      }
      return { rgba: fullCtx.getImageData(0, 0, width, height).data, width, height };
    },

    benchmark,

    hold() {
      if (pinned) return true;
      const [w, h] = sourceSize(source);
      if (disposed || !w) return false;
      fresh = false;
      if (canFrame) {
        // a VideoFrame is the picture itself, taking it copies nothing
        try { pinned = new VideoFrame(source, { timestamp: 0 }); frameFails = 0; return true; } catch { if (++frameFails > 2) canFrame = false; }
      }
      // older browsers: one copy of the picture on a canvas
      try {
        if (!snap) { snap = makeCanvas(w, h); snapCtx = snap.getContext('2d', { alpha: false }); }
        if (snap.width !== w || snap.height !== h) { snap.width = w; snap.height = h; }
        snapCtx.drawImage(source, 0, 0, w, h);
        pinned = snap;
        return true;
      } catch { return false; }
    },
    release: unpin,
    /** What grab() reads from right now: the pinned picture, or the live source. */
    get picture() { return pinned ?? source; },

    dispose() {
      disposed = true;
      unpin();
      if (rvfc) source.cancelVideoFrameCallback?.(rvfc);
      backend?.dispose();
      backend = null;
    },
  };
}
