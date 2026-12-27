// Keeps the screen on while the app is in front (Screen Wake Lock API).
let lock = null;
let wanted = false;

async function acquire() {
  if (!wanted || lock || document.visibilityState !== 'visible' || !navigator.wakeLock) return;
  try {
    const l = await navigator.wakeLock.request('screen');
    lock = l;
    l.addEventListener('release', () => { if (lock === l) lock = null; });
  } catch { /* low battery or not allowed yet, the next tap or return to the app tries again */ }
}

export function keepScreenOn() {
  if (wanted) return;
  wanted = true;
  document.addEventListener('visibilitychange', acquire);
  document.addEventListener('pointerup', acquire);
  acquire();
}
export const screenIsHeld = () => !!lock;
