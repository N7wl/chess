// Opens the back camera tuned for low delay. Browser only.
import { openTries, pickModes, pickLocks, pickAuto, droppedBetween, explainCameraError, mainBackCamera, backCameras } from './camera-pick.js';

export class CameraError extends Error {
  constructor({ code, message }, cause) {
    super(message, { cause });
    this.name = 'CameraError';
    this.code = code; // 'no-camera' | 'denied' | 'busy' | 'unsupported' | 'failed'
  }
}

const caps = (track) => track.getCapabilities?.() ?? {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * openCamera({ width, height, rates, deviceId, video, lock = true, settleMs = 1200 })
 *   -> { video, track, settings, fps, locked, relock(), stop(), onFrame(cb) }
 * Resolves as soon as the picture runs. Auto focus and exposure get settleMs to settle
 * before the lock, and `locked` is a promise for the list of controls that were locked.
 * onFrame(cb) calls cb({ now, captureTime, presentedFrames, dropped, width, height, video })
 * and returns a function that stops it. captureTime is null where the browser hides it.
 */
export async function openCamera(opts = {}) {
  if (!globalThis.navigator?.mediaDevices?.getUserMedia) {
    throw new CameraError({ code: 'unsupported', message: 'This browser cannot use the camera here. Open the page over https in Chrome or Safari.' });
  }
  // Some phones refuse the full wish list (size, rate and back camera together). Then ask for less, down to "any camera".
  // A refusal by the user or a camera that is busy ends the tries at once.
  let stream = null, used = null, lastErr = null, chosen = !!opts.deviceId;
  const soft = (err) => /Overconstrained|NotFound|DevicesNotFound|TypeError|ConstraintNotSatisfied/.test(err?.name ?? '');
  // A camera the user picked on an earlier visit comes first. When it is gone (another phone, cleared site data)
  // the usual list follows, as if nothing had been picked.
  const tries = chosen ? [...openTries(opts).slice(0, 2), ...openTries({ ...opts, deviceId: undefined })] : openTries(opts);
  for (const constraints of tries) {
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
      used = constraints;
      break;
    } catch (err) {
      lastErr = err;
      if (!soft(err)) break;
    }
  }
  if (!stream) throw new CameraError(explainCameraError(lastErr), lastErr);
  if (chosen && !used.video?.deviceId) chosen = false;
  // A phone with several back cameras may have opened a wide or a tele lens. Open the main one instead when it is known.
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices?.() ?? []; } catch { /* no list, the camera that is open stays */ }
  if (!chosen) {
    try {
      const id = mainBackCamera(stream.getVideoTracks()[0]?.label, devices);
      if (id) {
        const better = await navigator.mediaDevices.getUserMedia(openTries({ ...opts, deviceId: id })[1]);
        for (const t of stream.getTracks()) t.stop();
        stream = better;
        used = { ...used, mainBackCamera: true };
      }
    } catch { /* the camera that is open stays */ }
  }
  const track = stream.getVideoTracks()[0];
  if (!track) { for (const t of stream.getTracks()) t.stop(); throw new CameraError({ code: 'no-camera', message: 'No camera was found on this device.' }); }
  const video = opts.video ?? document.createElement('video');
  let stopped = false;
  let mode = null;
  const loops = new Set();

  function stop() {
    if (stopped) return;
    stopped = true;
    for (const cancel of [...loops]) cancel();
    for (const t of stream.getTracks()) t.stop();
    video.srcObject = null;
  }

  try {
    for (const m of pickModes(caps(track), opts)) {
      try {
        await track.applyConstraints(m);
      } catch {
        continue; // this rate is not offered at this size
      }
      mode = m;
      const got = track.getSettings().frameRate;
      if (!got || got >= m.frameRate.min) break;
    }
    // iPhone shows a video full screen and Android refuses to start it unless it is muted, inline and set to play by itself
    video.muted = true;
    video.defaultMuted = true;
    video.autoplay = true;
    video.playsInline = true;
    for (const name of ['muted', 'autoplay', 'playsinline', 'webkit-playsinline']) video.setAttribute(name, '');
    video.srcObject = stream;
    await video.play();
    // a picture without a size cannot be read. Wait for the first frame, but not for ever.
    for (let i = 0; i < 100 && video.videoWidth === 0 && !stopped; i++) await sleep(30);
    // A phone in the hand: keep focus, exposure and white balance adjusting by themselves when nothing is locked.
    if (opts.lock === false) {
      const auto = pickAuto(caps(track));
      if (Object.keys(auto).length) track.applyConstraints({ ...mode, advanced: [auto] }).catch(() => {});
    }
  } catch (err) {
    stop();
    throw new CameraError(explainCameraError(err), err);
  }

  const readFps = () => track.getSettings().frameRate ?? 0;

  async function applyLock(lock) {
    // applyConstraints replaces the earlier set, so keep the size and rate in it.
    // Some Chrome versions refuse the mix, and there the lock alone keeps the mode.
    try {
      await track.applyConstraints({ ...mode, advanced: [lock] });
    } catch {
      await track.applyConstraints({ advanced: [lock] });
    }
  }

  async function lockAll() {
    const done = [];
    let merged = {};
    for (const lock of pickLocks(caps(track), track.getSettings(), readFps())) {
      if (stopped) break;
      const next = { ...merged, ...lock };
      try {
        await applyLock(next);
        merged = next;
        const name = Object.keys(lock)[0];
        // A browser may skip an advanced constraint silently, so check the result.
        if (track.getSettings()[name] === 'manual') done.push(name);
      } catch { /* not lockable on this phone */ }
    }
    return done;
  }

  async function settleAndLock() {
    await sleep(opts.settleMs ?? 1200);
    return stopped ? [] : lockAll();
  }

  /** Back to auto, settle, lock again. Use it after the phone was moved. */
  async function relock() {
    const auto = pickAuto(caps(track));
    if (Object.keys(auto).length) await applyLock(auto).catch(() => {});
    return settleAndLock();
  }

  function onFrame(cb) {
    let id = 0;
    let live = !stopped;
    let last;
    const rvfc = typeof video.requestVideoFrameCallback === 'function';
    const cancel = () => {
      live = false;
      loops.delete(cancel);
      if (rvfc) video.cancelVideoFrameCallback(id);
      else cancelAnimationFrame(id);
    };
    const emit = (now, captureTime, presentedFrames) => {
      const dropped = droppedBetween(last, presentedFrames);
      last = presentedFrames;
      cb({ now, captureTime, presentedFrames, dropped, width: video.videoWidth, height: video.videoHeight, video });
    };
    // The next frame is booked before cb runs, so an error in cb cannot end the loop.
    const step = rvfc
      ? (now, meta) => {
          if (!live) return;
          id = video.requestVideoFrameCallback(step);
          emit(now, meta.captureTime ?? null, meta.presentedFrames);
        }
      : (now) => {
          if (!live) return;
          id = requestAnimationFrame(step);
          const n = video.getVideoPlaybackQuality?.().totalVideoFrames;
          if (video.readyState < 2 || (n > 0 && n === last)) return;
          emit(now, null, n > 0 ? n : (last ?? 0) + 1);
        };
    if (live) {
      loops.add(cancel);
      id = rvfc ? video.requestVideoFrameCallback(step) : requestAnimationFrame(step);
    }
    return cancel;
  }

  return {
    video,
    track,
    get settings() { return track.getSettings(); },
    get fps() { return readFps(); },
    constraints: used,
    /** The back cameras of this phone, the main one first: [{ deviceId, label }]. Empty when the phone does not say. */
    cameras: backCameras(devices).map(({ deviceId, label }) => ({ deviceId, label })),
    /** The id of the camera that is open, and whether the user picked it. */
    get deviceId() { return track.getSettings().deviceId ?? null; },
    picked: chosen,
    locked: opts.lock === false ? Promise.resolve([]) : settleAndLock(),
    relock,
    stop,
    onFrame,
  };
}
