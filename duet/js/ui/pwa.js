// Registers the service worker and lets an update in only when nothing is going on.
/**
 * @param {{ idle?: () => boolean }} opts  idle() must be true only when a page reload would not disturb the user
 *   (no camera running, no game). Off on localhost unless the page has ?sw=1.
 */
export async function installPwa({ idle = () => false } = {}) {
  if (!('serviceWorker' in navigator)) return null;
  const local = /^(localhost|127\.)/.test(location.hostname);
  if (local && !new URLSearchParams(location.search).has('sw')) return null;
  const sw = navigator.serviceWorker;
  let reg;
  try {
    reg = await sw.register('./sw.js', { updateViaCache: 'none' });
  } catch (e) {
    console.warn('offline support is off:', e.message);
    return null;
  }
  let reloaded = false;
  sw.addEventListener('controllerchange', () => {
    if (reloaded || !idle()) return;
    reloaded = true;
    location.reload();
  });
  const offer = (w) => { if (w && sw.controller && idle()) w.postMessage('activate'); };
  offer(reg.waiting);
  reg.addEventListener('updatefound', () => {
    const w = reg.installing;
    w?.addEventListener('statechange', () => { if (w.state === 'installed') offer(w); });
  });
  return reg;
}
