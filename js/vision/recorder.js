// Raw capture, only with ?rec in the address. Keeps the last 20 seconds of small camera pictures (JPEG) and what the tracker
// and the screen said about them, in memory only. A button shares or saves them as one file, which
// rig/tools/replay-video.mjs plays through the app again. Nothing leaves the phone unless the button is pressed.
//
// The file: the text "chess-rec 1", a line of JSON { made, agent, frames: [{ t, n, w, h, ... }], events }, then the
// JPEGs one after another (n bytes each).
const MAGIC = 'chess-rec 1\n';

export function packRecording(head, pictures) {
  const text = new TextEncoder().encode(MAGIC + JSON.stringify(head) + '\n'), out = new Uint8Array(text.length + pictures.reduce((n, p) => n + p.length, 0));
  out.set(text); let at = text.length;
  for (const p of pictures) { out.set(p, at); at += p.length; }
  return out;
}
export function unpackRecording(bytes) {
  const start = new TextDecoder().decode(bytes.subarray(0, MAGIC.length));
  if (start !== MAGIC) return null;
  const end = bytes.indexOf(10, MAGIC.length), head = JSON.parse(new TextDecoder().decode(bytes.subarray(MAGIC.length, end)));
  let at = end + 1;
  return { ...head, frames: head.frames.map((f) => { const jpeg = bytes.subarray(at, at + f.n); at += f.n; return { ...f, jpeg }; }) };
}

/**
 * createRecorder({ video, state }) -> { frame(t), event(e, t), save(), button(parent) }
 * state() -> what the screen shows, a small object that is kept with every picture.
 */
export function createRecorder({ video, state = () => ({}), seconds = 20, side = 640, gapMs = 66, quality = 0.82, now = () => performance.now(), makeCanvas = () => document.createElement('canvas') } = {}) {
  const frames = [], events = []; let canvas = null, ctx = null, busy = false, last = -Infinity;
  const trim = (t) => { while (frames.length && frames[0].t < t - seconds * 1000) frames.shift(); while (events.length && events[0].at < t - seconds * 1000) events.shift(); };
  function frame(t = now()) {
    if (busy || t - last < gapMs || !video.videoWidth) return false;
    last = t; busy = true;
    const k = Math.min(1, side / Math.max(video.videoWidth, video.videoHeight)), w = Math.round(video.videoWidth * k), h = Math.round(video.videoHeight * k);
    if (!canvas) { canvas = makeCanvas(); ctx = canvas.getContext('2d', { alpha: false }); }
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    try {
      ctx.drawImage(video, 0, 0, w, h);
      const s = state();
      canvas.toBlob((blob) => { busy = false; if (blob) { frames.push({ t, w, h, blob, ...s }); trim(t); } }, 'image/jpeg', quality);
    } catch { busy = false; return false; }
    return true;
  }
  const event = (e, t = now()) => { events.push({ ...e, at: t }); };
  async function file() {
    const list = frames.slice(), data = await Promise.all(list.map(async (f) => new Uint8Array(await f.blob.arrayBuffer())));
    const head = { made: new Date().toISOString(), agent: globalThis.navigator?.userAgent ?? '', camera: [video.videoWidth, video.videoHeight], frames: list.map(({ blob, ...f }, i) => ({ ...f, n: data[i].length })), events: events.slice() };
    return new File([packRecording(head, data)], `chess-rec-${head.made.slice(0, 19).replace(/[:T]/g, '-')}.bin`, { type: 'application/octet-stream' });
  }
  async function save() {
    const f = await file();
    try { if (navigator.canShare?.({ files: [f] })) { await navigator.share({ files: [f] }); return 'shared'; } } catch (err) { if (err?.name === 'AbortError') return 'stopped'; }
    const a = document.createElement('a'), url = URL.createObjectURL(f);
    a.href = url; a.download = f.name; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return 'saved';
  }
  function button(parent = document.body) {
    const b = document.createElement('button');
    b.type = 'button'; b.id = 'rec-save'; b.textContent = 'Save last 20 seconds';
    b.style.cssText = 'position:fixed;left:12px;top:calc(64px + env(safe-area-inset-top));z-index:99;padding:10px 14px;border:0;border-radius:12px;background:rgba(10,20,40,.72);color:#dfe9ff;font:500 14px Inter,system-ui,sans-serif';
    b.onclick = async () => { b.disabled = true; try { b.textContent = await save() === 'stopped' ? 'Save last 20 seconds' : 'Saved'; } catch { b.textContent = 'That did not work'; } b.disabled = false; setTimeout(() => { b.textContent = 'Save last 20 seconds'; }, 2500); };
    parent.append(b); return b;
  }
  return { frame, event, file, save, button, get size() { return frames.length; } };
}
