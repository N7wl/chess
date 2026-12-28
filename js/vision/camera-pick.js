// Pure camera choices. No DOM, so it runs in Node too.

export const FRAME_RATES = [120, 60, 30];
export const DEFAULT_SIZE = { width: 1280, height: 720 };
// What the app asks for. SMALL is enough to read a board that fills a third of the picture, and a canvas reads it
// in a third of the time of BIG. BIG looks sharper on the phone screen. The app starts small and takes the big one
// on later visits once it has measured that this phone reads it just as fast (main.js).
export const SMALL_SIZE = { width: 640, height: 480 };
export const BIG_SIZE = { width: 1280, height: 720 };

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, r) => Math.min(finite(r?.max) ? r.max : v, Math.max(finite(r?.min) ? r.min : v, v));

/** Constraints for the first getUserMedia call, before the capabilities are known. */
export function openConstraints(opts = {}) {
  const { width, height } = { ...DEFAULT_SIZE, ...opts };
  const video = {
    width: { ideal: width },
    height: { ideal: height },
    frameRate: { ideal: opts.frameRate ?? FRAME_RATES[0] },
  };
  if (opts.deviceId) video.deviceId = { exact: opts.deviceId };
  else video.facingMode = { ideal: 'environment' };
  return { audio: false, video };
}

/**
 * What to ask getUserMedia for, most wanted first. A phone may refuse the first wish list as a whole, so each next
 * one asks for less: no frame rate, then only the back camera, then any camera at all.
 */
export function openTries(opts = {}) {
  const first = openConstraints(opts);
  const { frameRate: _rate, ...sized } = first.video;
  const tries = [first, { audio: false, video: sized }];
  if (!opts.deviceId) tries.push({ audio: false, video: { facingMode: 'environment' } });
  tries.push({ audio: false, video: true });
  return tries;
}

const FRONT = /front|user|selfie|facetime/i;
const BACK = /back|rear|environment|world/i;
// lenses that are no good for reading a screen: too wide, too close, too far, or not a colour camera at all
const ODD_LENS = /ultra|wide|macro|tele|zoom|depth|mono|infra|\bir\b|tof|fish/i;

/**
 * The back cameras in a device list (navigator.mediaDevices.enumerateDevices), the main one first, as
 * [{ deviceId, label, score }]. Labels are only there once the camera was allowed, without them the list is empty.
 * Android names its cameras "camera2 0, facing back", "camera2 2, facing back" and so on: number 0 is the main
 * camera, the others are the wide, macro or tele lenses. An iPhone says "Back Camera", "Back Ultra Wide Camera".
 */
export function backCameras(devices = []) {
  const out = [];
  for (const d of devices) {
    const label = d?.label || '';
    if (d?.kind !== 'videoinput' || !d.deviceId || !BACK.test(label) || FRONT.test(label)) continue;
    let score = 0;
    const n = /camera2?\s*(\d+)/i.exec(label);
    if (n) score -= +n[1];                       // the lower the number, the more it is the main camera
    if (ODD_LENS.test(label)) score -= 100;
    if (/dual|triple|quad/i.test(label)) score -= 1;   // a camera that switches lenses by itself, the plain one is steadier
    out.push({ deviceId: d.deviceId, label, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

/**
 * Android phones with several back cameras sometimes hand a wide or a tele lens to the browser, and a phone may
 * open the front camera when it cannot do the wish list. Given the label of the camera that was opened and the list
 * of devices, returns the id of the main back camera when a worse one was opened, else null.
 */
export function mainBackCamera(label, devices = []) {
  const list = backCameras(devices);
  if (!list.length || !label) return null;
  const best = list[0], opened = list.find((d) => d.label === label);
  if (!opened) return FRONT.test(label) ? best.deviceId : null;      // a camera with an unknown name is left alone
  return best.deviceId !== opened.deviceId && best.score > opened.score ? best.deviceId : null;
}

/** A short name for the settings screen: "Main camera", "Camera 2 of 3". i counts from 0 in the backCameras order. */
export function cameraName(i, n) {
  return i <= 0 ? (n > 1 ? `Main camera, 1 of ${n}` : 'Main camera') : `Camera ${i + 1} of ${n}`;
}

/** Frame rates worth trying, fastest first. Unknown capabilities give the whole list. */
export function pickRates(caps = {}, rates = FRAME_RATES) {
  const max = caps?.frameRate?.max;
  if (!finite(max) || max <= 0) return [...rates];
  // 59.94 counts as 60.
  const ok = rates.filter((r) => r <= max * 1.02);
  return ok.length ? ok : [max];
}

/**
 * Size and rate constraints to try in order. The rate has a hard minimum, so the
 * browser refuses a rate it cannot reach and the caller moves to the next one.
 * A fast rate is tried at a smaller size too, because many phones only offer it there.
 */
export function pickModes(caps = {}, opts = {}) {
  const want = { ...DEFAULT_SIZE, ...opts };
  const sizes = [[want.width, want.height]];
  if (want.width > 640) sizes.push([640, Math.round((640 * want.height) / want.width)]);
  const modes = [];
  for (const rate of pickRates(caps, opts.rates)) {
    for (const [w, h] of rate > 30 ? sizes : sizes.slice(0, 1)) {
      modes.push({
        width: { ideal: clamp(w, caps?.width) },
        height: { ideal: clamp(h, caps?.height) },
        frameRate: { min: rate * 0.9, ideal: rate },
      });
    }
  }
  return modes;
}

/**
 * Lock constraints, one object per control so one refusal does not lose the others.
 * Current settings are passed back so the lock keeps what auto mode settled on.
 * exposureTime is in units of 100 microseconds and is capped at one frame.
 */
export function pickLocks(caps = {}, settings = {}, fps = 0) {
  const has = (name, mode) => Array.isArray(caps?.[name]) && caps[name].includes(mode);
  const locks = [];
  if (has('focusMode', 'manual')) {
    const c = { focusMode: 'manual' };
    if (caps.focusDistance && finite(settings.focusDistance)) c.focusDistance = clamp(settings.focusDistance, caps.focusDistance);
    locks.push(c);
  }
  if (has('exposureMode', 'manual')) {
    const c = { exposureMode: 'manual' };
    if (caps.exposureTime && finite(settings.exposureTime) && settings.exposureTime > 0) {
      const frame = fps > 0 ? 10000 / fps : Infinity;
      c.exposureTime = clamp(Math.min(settings.exposureTime, frame), caps.exposureTime);
    }
    if (caps.iso && finite(settings.iso) && settings.iso > 0) c.iso = clamp(settings.iso, caps.iso);
    locks.push(c);
  }
  if (has('whiteBalanceMode', 'manual')) {
    const c = { whiteBalanceMode: 'manual' };
    if (caps.colorTemperature && finite(settings.colorTemperature) && settings.colorTemperature > 0) {
      c.colorTemperature = clamp(settings.colorTemperature, caps.colorTemperature);
    }
    locks.push(c);
  }
  return locks;
}

/** Constraints that hand the supported controls back to auto. */
export function pickAuto(caps = {}) {
  const out = {};
  for (const k of ['focusMode', 'exposureMode', 'whiteBalanceMode']) {
    if (Array.isArray(caps?.[k]) && caps[k].includes('continuous')) out[k] = 'continuous';
  }
  return out;
}

/** Frames missed between two presented-frame counts. */
export function droppedBetween(prev, now) {
  return finite(prev) && finite(now) && now > prev ? now - prev - 1 : 0;
}

/** Turn a getUserMedia error into { code, message } in plain words. */
export function explainCameraError(err) {
  switch (err?.name) {
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return { code: 'no-camera', message: 'No camera was found on this device.' };
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return { code: 'denied', message: 'Camera access is blocked. Allow the camera for this site in the browser settings, then try again.' };
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return { code: 'busy', message: 'The camera is busy. Close other apps that use it, then try again.' };
    default:
      return { code: 'failed', message: 'The camera could not start. Reload the page and try again.' };
  }
}
