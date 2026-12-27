// Camera frame -> small straight board image. Browser only, the maths is in grabber-math.js.
// corners are TL, TR, BR, BL in full-size source pixels (scale up what findBoard returns for a grabFull image).
// grab() returns the same object and the same pixel buffer every time. Copy it if you need to keep it.
// hold() pins the camera picture of this moment, so that grabFull() and grab() read the very same picture even when
// the work between them takes longer than a camera frame (a slow phone). The board corners found in one picture
// must not be used to cut the board out of the next one. release() lets the picture go. Without hold() every call
// reads whatever the camera shows at that moment, as before.
import { shaderMatrix, boundingBox, buildWarpTable, applyWarpTable, fitSize } from './grabber-math.js';

const VERT = 'attribute vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }';
// 4 x 4 bilinear taps per board pixel, so a big board does not alias when it shrinks to N pixels.
// Row 0 of the target is the top of the board, so readPixels needs no flip.
const FRAG = `precision highp float;
uniform sampler2D tex; uniform mat3 H; uniform float inv;
void main() {
  vec3 sum = vec3(0.0);
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    vec2 o = (vec2(float(i), float(j)) - 1.5) * 0.25;
    vec3 q = H * vec3((gl_FragCoord.xy + o) * inv, 1.0);
    sum += texture2D(tex, q.xy / q.z).rgb;
  }
  gl_FragColor = vec4(sum / 16.0, 1.0);
}`;

const now = () => performance.now();

function sourceSize(s) {
  if (typeof s.videoWidth === 'number') return s.readyState >= 2 ? [s.videoWidth, s.videoHeight] : [0, 0];
  return [s.naturalWidth || s.displayWidth || s.width || 0, s.naturalHeight || s.displayHeight || s.height || 0];
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function createGl(N, bytes) {
  const canvas = makeCanvas(N, N);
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
  gl.uniform1f(gl.getUniformLocation(prog, 'inv'), 1 / N);
  const uH = gl.getUniformLocation(prog, 'H');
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
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, N, N, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
  gl.viewport(0, 0, N, N);
  makeTex(); // source texture, stays bound
  const matrix = new Float32Array(9);
  return {
    configure(corners, w, h) { gl.uniformMatrix3fv(uH, false, shaderMatrix(corners, w, h, matrix)); },
    run(src) {
      if (gl.isContextLost()) return false;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.readPixels(0, 0, N, N, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      return true;
    },
    dispose() { gl.getExtension('WEBGL_lose_context')?.loseContext(); },
  };
}

// Same shader, but the frame goes in as a VideoFrame. copyTo is async and would be a frame late.
function createCodecs(N, bytes) {
  if (typeof VideoFrame === 'undefined') throw new Error('grabber: no VideoFrame');
  const inner = createGl(N, bytes);
  const opts = { timestamp: 0 };
  return {
    configure: inner.configure,
    dispose: inner.dispose,
    run(src) {
      const frame = new VideoFrame(src, opts);
      try { return inner.run(frame); } finally { frame.close(); }
    },
  };
}

// Canvas 2D shrinks the board's bounding box to about 2N, then a lookup table straightens it.
// getImageData always allocates, the browser gives no way round that.
function create2d(N, board) {
  const canvas = makeCanvas(2 * N, 2 * N);
  const ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false });
  if (!ctx) throw new Error('grabber: no 2D canvas');
  // The tracker needs an averaged board picture. A big board shrinks by more than two here, and the plain setting
  // would then skip source pixels. 'medium' makes the browser average them (it shrinks through smaller copies).
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'medium';
  let box, table, sw, sh;
  return {
    configure(corners, w, h) {
      box = boundingBox(corners, w, h);
      ({ width: sw, height: sh } = fitSize(box.w, box.h, 2 * N));
      const kx = sw / box.w, ky = sh / box.h;
      table = buildWarpTable(corners.map(([x, y]) => [(x - box.x) * kx, (y - box.y) * ky]), sw, sh, N);
    },
    run(src) {
      ctx.drawImage(src, box.x, box.y, box.w, box.h, 0, 0, sw, sh);
      applyWarpTable(table, ctx.getImageData(0, 0, sw, sh).data, board);
      return true;
    },
    dispose() { canvas.width = canvas.height = 0; },
  };
}

const MAKERS = { webgl: createGl, '2d': create2d, webcodecs: createCodecs };

export function createGrabber({ source, size = 128, mode = 'auto' }) {
  if (mode !== 'auto' && !MAKERS[mode]) throw new Error('grabber: unknown mode ' + mode);
  const N = size;
  const buffer = new ArrayBuffer(N * N * 4);
  const board = new Uint8ClampedArray(buffer), bytes = new Uint8Array(buffer);
  const result = { board, tCapture: 0, tGrab: 0, ms: 0 };
  let active = mode === 'auto' ? null : mode;
  let backend = null, corners = null, srcW = 0, srcH = 0, dirty = true;
  let frameTime = 0, rvfc = 0, disposed = false, fullCanvas = null, fullCtx = null;
  let pinned = null, snap = null, snapCtx = null, canFrame = typeof VideoFrame !== 'undefined', frameFails = 0;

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
  }

  function make(name) {
    return MAKERS[name](N, name === '2d' ? board : bytes);
  }

  function benchmark() {
    const [w, h] = sourceSize(source);
    if (!w) return [];
    const quad = corners || [[0, 0], [w, 0], [w, h], [0, h]];
    const out = [];
    for (const name of Object.keys(MAKERS)) {
      let b = null;
      try {
        b = make(name);
        b.configure(quad, w, h);
        let ok = true;
        for (let i = 0; i < 4 && ok; i++) ok = b.run(source); // warm up
        const t0 = now();
        let n = 0, t = t0;
        while (ok && n < 30 && t - t0 < 60) { ok = b.run(source); n++; t = now(); }
        if (ok && n) out.push({ mode: name, msPerFrame: (t - t0) / n });
      } catch { /* this mode does not work on this device */ }
      b?.dispose();
    }
    return out.sort((a, b) => a.msPerFrame - b.msPerFrame);
  }

  function start() {
    if (!active) active = benchmark()[0]?.mode || '2d';
    try {
      backend = make(active);
    } catch (e) {
      if (mode !== 'auto' || active === '2d') throw e;
      active = '2d';
      backend = make(active);
    }
    dirty = true;
  }

  return {
    get mode() { return active; },

    setCorners(c) {
      corners = c ? c.map((p) => [p[0], p[1]]) : null;
      dirty = true;
      // Pick and warm the mode now, so the first real grab is already fast.
      if (corners && !backend && sourceSize(source)[0]) start();
    },

    grab() {
      if (disposed || !corners) return null;
      const [w, h] = sourceSize(source);
      if (!w) return null;
      if (!backend) start();
      const t0 = now();
      if (dirty || w !== srcW || h !== srcH) {
        backend.configure(corners, w, h);
        srcW = w; srcH = h; dirty = false;
      }
      const tCapture = frameTime || t0;
      let ok;
      try { ok = backend.run(pinned ?? source); } catch (err) {
        // a browser that cannot read from a pinned VideoFrame this way: go on with the live picture, and pin by canvas from now on
        if (!pinned || pinned === snap) throw err;
        unpin(); canFrame = false;
        ok = backend.run(source);
      }
      if (!ok) { // the GPU context was lost, build a new one on the next call
        backend = null;
        return null;
      }
      const t1 = now();
      result.tCapture = tCapture; result.tGrab = t1; result.ms = t1 - t0;
      return result;
    },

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
