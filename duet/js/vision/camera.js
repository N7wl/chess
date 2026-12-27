// Camera setup for speed. Opens the main back lens at the highest frame rate the phone gives at a moderate
// size, keeps focus continuous while searching, and after the board is found locks a short exposure, the white
// balance and the focus where the browser lets us (Android Chrome through the Image Capture constraints).
// Everything is feature-detected at run time. What a browser does not offer is reported, never assumed.
//
// The helpers at the top are pure and run in Node. openCamera needs a browser.

/** Labels that mean "not the main lens". */
const NOT_MAIN = /ultra|0[.,]5|wide[- ]?angle|tele|macro|depth|infra|\bir\b|mono|periscope/i;
const FRONT = /front|user|face|selfie/i;
const BACK = /back|rear|environment|world/i;

/**
 * Choose the main back camera from enumerateDevices(). Labels are only filled in after permission.
 * iOS names are "Back Camera", "Back Ultra Wide Camera", "Back Telephoto Camera", "Back Dual Wide Camera",
 * "Back Triple Camera". Android Chrome names look like "camera2 0, facing back".
 * @param {{kind: string, label: string, deviceId: string}[]} devices
 * @returns {{deviceId: string, label: string, why: string}|null}
 */
export function pickBackCamera(devices) {
  const cams = (devices || []).filter((d) => d.kind === 'videoinput');
  if (!cams.length) return null;
  const back = cams.filter((d) => BACK.test(d.label) && !FRONT.test(d.label));
  if (!back.length) return null; // labels hidden or no back camera, keep what facingMode gave us
  const scored = back.map((d) => {
    let s = 0;
    const l = d.label.toLowerCase();
    if (/^back camera$/.test(l.trim())) s += 100; // iOS main wide lens
    if (NOT_MAIN.test(l)) s -= 50;
    if (/dual|triple/.test(l)) s -= 10; // iOS virtual multi-lens devices may switch lenses on their own
    const m = l.match(/camera2?\s*(\d+)/); // Android. The lowest id facing back is the main sensor.
    if (m) s -= Number(m[1]);
    return { d, s };
  }).sort((a, b) => b.s - a.s);
  const best = scored[0];
  return { deviceId: best.d.deviceId, label: best.d.label, why: scored.length > 1 ? 'best label among back cameras' : 'only back camera' };
}

/**
 * How old a frame is when JavaScript sees it.
 * @param {number} now performance.now() read inside the callback. Not the callback's first argument, that one
 *   is the start of the display frame and can lie before the capture time.
 * @param {object} [md] requestVideoFrameCallback metadata, or { captureTime } taken from a VideoFrame
 * @returns {{known: boolean, delayMs: number|null, source: string|null, tCapture: number|null, presentLagMs: number|null}}
 *   known is false when the browser gives no capture time (iOS Safari at the time of writing, Firefox).
 *   presentLagMs is only the part between the frame being handed to the page and our code running.
 */
export function frameDelay(now, md) {
  const out = { known: false, delayMs: null, source: null, tCapture: null, presentLagMs: null };
  if (!md) return out;
  if (typeof md.presentationTime === 'number' && md.presentationTime > 0) out.presentLagMs = now - md.presentationTime;
  const ct = md.captureTime;
  if (typeof ct === 'number' && ct > 0) {
    const d = now - ct;
    if (d >= -5 && d < 2000) { out.known = true; out.delayMs = Math.max(0, d); out.source = 'captureTime'; out.tCapture = ct; }
  }
  return out;
}

/** Share of pixels that are blown out. Tells the caller that the picture is over-exposed. */
export function clippedShare(rgba, level = 250, step = 4) {
  let n = 0, c = 0;
  for (let i = 0; i < rgba.length; i += 4 * step) { n++; if (rgba[i] >= level && rgba[i + 1] >= level && rgba[i + 2] >= level) c++; }
  return n ? c / n : 0;
}

function snap(v, range) {
  if (!range) return v;
  let x = Math.min(range.max ?? v, Math.max(range.min ?? v, v));
  if (range.step && range.step > 0) x = (range.min ?? 0) + Math.round((x - (range.min ?? 0)) / range.step) * range.step;
  return Math.min(range.max ?? x, Math.max(range.min ?? x, x));
}

/**
 * Decide which constraints to set to freeze the picture once the board is found. Pure.
 * exposureTime is in units of 100 microseconds (Image Capture spec), so 8 ms is 80.
 * @param {object} caps track.getCapabilities() @param {object} settings track.getSettings()
 * @param {{maxExposureMs?: number, gain?: number, lockFocus?: boolean, lockWhiteBalance?: boolean}} [opts]
 *   gain is the brightness change wanted (1 keeps it, 0.5 halves it), from the measured board brightness
 * @returns {{steps: object[], supported: {exposure: boolean, iso: boolean, whiteBalance: boolean, focus: boolean}, notes: string[]}}
 */
export function exposurePlan(caps = {}, settings = {}, opts = {}) {
  const maxExposure = (opts.maxExposureMs ?? 8) * 10;
  const gain = opts.gain ?? 1;
  const steps = [], notes = [];
  const has = (k, v) => Array.isArray(caps[k]) && caps[k].includes(v);
  const supported = {
    exposure: has('exposureMode', 'manual') && !!caps.exposureTime,
    iso: !!caps.iso,
    whiteBalance: has('whiteBalanceMode', 'manual'),
    focus: has('focusMode', 'manual'),
  };
  if (supported.exposure) {
    const cur = settings.exposureTime || maxExposure;
    // Light collected is exposure x iso. Shorten the exposure to the cap, then make up for it with iso.
    let want = cur * gain;
    const t = snap(Math.min(want, maxExposure), caps.exposureTime);
    const step = { exposureMode: 'manual', exposureTime: t };
    if (supported.iso && settings.iso) {
      const iso = snap(settings.iso * (want / t), caps.iso);
      step.iso = iso;
      if (iso >= (caps.iso.max ?? Infinity)) notes.push('iso at its limit, the picture may be darker than before');
    } else if (t < want * 0.8) {
      notes.push('exposure shortened without an iso control, the picture will be darker');
    }
    steps.push(step);
  } else if (caps.exposureCompensation && gain !== 1) {
    const ev = snap((settings.exposureCompensation || 0) + Math.log2(gain), caps.exposureCompensation);
    steps.push({ exposureCompensation: ev });
    notes.push('no manual exposure, used exposure compensation only');
  } else {
    notes.push('this browser does not let a page set the exposure');
  }
  if (opts.lockWhiteBalance !== false) {
    if (supported.whiteBalance) {
      const step = { whiteBalanceMode: 'manual' };
      if (caps.colorTemperature && settings.colorTemperature) step.colorTemperature = snap(settings.colorTemperature, caps.colorTemperature);
      steps.push(step);
    } else notes.push('white balance cannot be locked here');
  }
  if (opts.lockFocus !== false) {
    if (supported.focus) {
      const step = { focusMode: 'manual' };
      if (caps.focusDistance && settings.focusDistance) step.focusDistance = snap(settings.focusDistance, caps.focusDistance);
      steps.push(step);
    } else notes.push('focus cannot be locked here');
  }
  return { steps, supported, notes };
}

async function applyAdvanced(track, step) {
  try {
    await track.applyConstraints({ advanced: [step] });
    return true;
  } catch (e) {
    return false;
  }
}

function hasRvfc(video) {
  return typeof video.requestVideoFrameCallback === 'function';
}

/**
 * Measure the real frame rate. Counts new frames for `ms` milliseconds.
 * With requestVideoFrameCallback the count comes from presentedFrames, so frames the page was too slow to see
 * still count. Note that a page never gets more callbacks per second than the display refreshes.
 * @returns {Promise<{fps: number, frames: number, method: string, callbacks: number}>}
 */
export function measureFps(video, ms = 1000) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    if (hasRvfc(video)) {
      let first = null, last = null, callbacks = 0, tFirst = 0, tLast = 0;
      const cb = (now, md) => {
        callbacks++;
        if (first === null) { first = md.presentedFrames; tFirst = now; }
        last = md.presentedFrames; tLast = now;
        if (now - t0 < ms) video.requestVideoFrameCallback(cb);
        else {
          const frames = last - first;
          resolve({ fps: tLast > tFirst ? frames * 1000 / (tLast - tFirst) : 0, frames, method: 'requestVideoFrameCallback', callbacks });
        }
      };
      video.requestVideoFrameCallback(cb);
      // No frames at all (paused or hidden video). Give up after twice the window.
      setTimeout(() => { if (first === null) resolve({ fps: 0, frames: 0, method: 'requestVideoFrameCallback', callbacks: 0 }); }, ms * 2 + 500);
    } else {
      let frames = 0, lastT = video.currentTime, tFirst = 0, tLast = 0;
      const tick = (now) => {
        if (video.currentTime !== lastT) { lastT = video.currentTime; frames++; if (frames === 1) tFirst = now; tLast = now; }
        if (now - t0 < ms) requestAnimationFrame(tick);
        else resolve({ fps: frames > 1 ? (frames - 1) * 1000 / (tLast - tFirst) : 0, frames, method: 'currentTime', callbacks: frames });
      };
      requestAnimationFrame(tick);
    }
  });
}

/**
 * Keep a small, nearly invisible camera video running. WebKit pauses a video that started through the autoplay
 * attribute when it is no longer visible, while one started with play() may go on (webkit.org/blog/6784). So the
 * attribute goes away and play() does the work. A pause that nobody asked for (app switch, phone call, screen lock) is
 * undone as soon as the page is visible.
 * @param {HTMLVideoElement} video @param {() => boolean} wanted false when the camera is off on purpose
 * @returns {() => void} stops watching
 */
export function keepPlaying(video, wanted) {
  video.playsInline = true; video.muted = true; video.autoplay = false;
  video.setAttribute('playsinline', ''); video.setAttribute('muted', ''); video.removeAttribute('autoplay');
  const wake = () => {
    if (!video.paused || !video.srcObject || !wanted() || document.visibilityState === 'hidden') return;
    const p = video.play();
    if (p && p.catch) p.catch(() => { /* the grabber's watch tries again */ });
  };
  video.addEventListener('pause', wake);
  document.addEventListener('visibilitychange', wake);
  return () => { video.removeEventListener('pause', wake); document.removeEventListener('visibilitychange', wake); };
}

/**
 * Open the back camera tuned for speed.
 * @param {object} [opts]
 * @param {HTMLVideoElement} [opts.video] element to play the stream in, one is created when missing.
 *   On iOS the element must be in the document (it may be tiny) or the stream pauses.
 * @param {number} [opts.width] wanted width, default 1280 @param {number} [opts.height] default 720
 * @param {number[]} [opts.fpsList] frame rates to try, highest first, default [120, 60, 30]
 * @param {string} [opts.deviceId] force a camera
 * @param {number} [opts.minWidth] do not accept a frame rate that forces the picture below this width, default 640
 * @returns {Promise<object>} camera, see the returned object below
 */
export async function openCamera(opts = {}) {
  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) throw new Error('This browser has no camera access (getUserMedia). The page must be served over https or localhost.');
  const width = opts.width ?? 1280, height = opts.height ?? 720;
  const fpsList = opts.fpsList ?? [120, 60, 30];
  const minWidth = opts.minWidth ?? 640;
  const log = [];
  const base = { width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: fpsList[0] } };
  const first = opts.deviceId ? { ...base, deviceId: { exact: opts.deviceId } } : { ...base, facingMode: { ideal: 'environment' } };
  let stream = await md.getUserMedia({ audio: false, video: first });
  let track = stream.getVideoTracks()[0];
  // Main lens, not the ultra-wide. Labels are readable now that permission is given.
  if (!opts.deviceId && md.enumerateDevices) {
    try {
      const pick = pickBackCamera(await md.enumerateDevices());
      const cur = track.getSettings ? track.getSettings().deviceId : null;
      if (pick && cur && pick.deviceId !== cur) {
        const better = await md.getUserMedia({ audio: false, video: { ...base, deviceId: { exact: pick.deviceId } } }).catch(() => null);
        if (better) {
          track.stop();
          stream = better; track = stream.getVideoTracks()[0];
          log.push(`switched to "${pick.label}" (${pick.why})`);
        }
      }
    } catch (e) { log.push(`could not list cameras: ${e.message}`); }
  }
  // Highest frame rate first. A required minimum makes the browser say no instead of quietly giving less.
  let asked = null;
  for (const fps of fpsList) {
    try {
      await track.applyConstraints({ width: { ideal: width }, height: { ideal: height }, frameRate: { min: fps * 0.92, ideal: fps } });
      const s = track.getSettings();
      if (s.width && Math.max(s.width, s.height) < minWidth) { log.push(`${fps} fps only at ${s.width}x${s.height}, too small`); continue; }
      asked = fps;
      break;
    } catch (e) {
      log.push(`${fps} fps not available (${e.name || 'error'})`);
    }
  }
  if (asked === null) {
    await track.applyConstraints({ width: { ideal: width }, height: { ideal: height } }).catch(() => {});
    log.push('kept the default frame rate');
  }
  const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
  // Continuous focus while searching. A multi-lens device stays on the main lens at zoom 1.
  if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) await applyAdvanced(track, { focusMode: 'continuous' });
  if (caps.zoom && caps.zoom.min < 1 && caps.zoom.max >= 1) { if (await applyAdvanced(track, { zoom: 1 })) log.push('zoom set to 1 to stay off the ultra-wide lens'); }
  const video = opts.video || document.createElement('video');
  const letGo = keepPlaying(video, () => track.readyState === 'live');
  video.srcObject = stream;
  await video.play().catch((e) => { log.push(`video.play failed: ${e.message}`); video.autoplay = true; });
  if (!video.videoWidth) await new Promise((r) => { video.addEventListener('loadedmetadata', r, { once: true }); setTimeout(r, 3000); });

  let measured = null;
  let locked = null;
  const before = {};
  const camera = {
    video, stream, track, log,
    /** Capabilities as the browser reports them, {} when it has no getCapabilities. */
    capabilities: caps,
    /** Frame rate asked for, or null when none of the list was accepted. */
    fpsAsked: asked,
    /** What the camera really delivers. Call measure() once for the measured frame rate. */
    info() {
      const s = track.getSettings ? track.getSettings() : {};
      const c = caps;
      return {
        label: track.label, deviceId: s.deviceId || null, facingMode: s.facingMode || null,
        width: video.videoWidth || s.width || 0, height: video.videoHeight || s.height || 0,
        fpsAsked: asked, fpsSetting: s.frameRate || null, fpsMeasured: measured ? measured.fps : null,
        fpsMax: c.frameRate ? c.frameRate.max : null,
        controls: {
          exposure: Array.isArray(c.exposureMode) && c.exposureMode.includes('manual') && !!c.exposureTime,
          exposureCompensation: !!c.exposureCompensation, iso: !!c.iso,
          whiteBalance: Array.isArray(c.whiteBalanceMode) && c.whiteBalanceMode.includes('manual'),
          focus: Array.isArray(c.focusMode) && c.focusMode.includes('manual'),
          zoom: !!c.zoom, torch: !!c.torch,
        },
        frameCallback: hasRvfc(video) ? 'requestVideoFrameCallback' : 'requestAnimationFrame',
        trackProcessor: typeof globalThis.MediaStreamTrackProcessor === 'function' ? 'window' : 'not on window (Safari has it in workers only)',
        locked: locked ? locked.applied : null,
      };
    },
    /** Measure the delivered frame rate over `ms`. */
    async measure(ms = 1000) {
      measured = await measureFps(video, ms);
      return measured;
    },
    /** Per-frame delay from requestVideoFrameCallback metadata, see frameDelay. */
    frameDelay,
    /**
     * Freeze exposure, white balance and focus. Call after the board is found and the picture has settled.
     * @param {{maxExposureMs?: number, gain?: number, lockFocus?: boolean, lockWhiteBalance?: boolean}} [o]
     * @returns {Promise<{applied: object[], failed: object[], supported: object, notes: string[]}>}
     */
    async lock(o = {}) {
      const s = track.getSettings ? track.getSettings() : {};
      if (!locked) Object.assign(before, { exposureMode: s.exposureMode, whiteBalanceMode: s.whiteBalanceMode, focusMode: s.focusMode, exposureCompensation: s.exposureCompensation });
      const plan = exposurePlan(caps, s, o);
      const applied = [], failed = [];
      for (const step of plan.steps) (await applyAdvanced(track, step) ? applied : failed).push(step);
      locked = { applied, failed, supported: plan.supported, notes: plan.notes };
      return locked;
    },
    /** Back to automatic exposure, white balance and focus. */
    async unlock() {
      const has = (k, v) => Array.isArray(caps[k]) && caps[k].includes(v);
      if (has('exposureMode', 'continuous')) await applyAdvanced(track, { exposureMode: 'continuous' });
      if (has('whiteBalanceMode', 'continuous')) await applyAdvanced(track, { whiteBalanceMode: 'continuous' });
      if (has('focusMode', 'continuous')) await applyAdvanced(track, { focusMode: 'continuous' });
      locked = null;
    },
    /**
     * One step against a blown-out picture while searching. Pass a frame, get back what was done.
     * A bright screen in a dark room makes auto exposure wash out the board. Lowering the exposure
     * compensation fixes that on browsers that have the control.
     */
    async easeOverexposure(rgba) {
      const share = clippedShare(rgba);
      if (share < 0.03) return { clipped: share, changed: false };
      if (!caps.exposureCompensation) return { clipped: share, changed: false, note: 'no exposure compensation control' };
      const s = track.getSettings();
      const ev = snap((s.exposureCompensation || 0) - Math.max(caps.exposureCompensation.step || 0.5, 0.5), caps.exposureCompensation);
      const ok = await applyAdvanced(track, { exposureCompensation: ev });
      return { clipped: share, changed: ok, exposureCompensation: ev };
    },
    async setZoom(z) { return caps.zoom ? applyAdvanced(track, { zoom: snap(z, caps.zoom) }) : false; },
    async setTorch(on) { return caps.torch ? applyAdvanced(track, { torch: !!on }) : false; },
    stop() {
      letGo();
      for (const t of stream.getTracks()) t.stop();
      video.srcObject = null;
    },
  };
  return camera;
}
