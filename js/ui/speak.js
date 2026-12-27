// Optional "say the move" voice, built on the Web Speech API. Off by default.
// say() only stores the move and sets a timer, so the fast path never waits for speech.
import { moveToWords } from './speak-words.js';

const TAPS = ['touchend', 'click', 'keydown'];
const AFTER_CANCEL_MS = 40; // some phones drop a phrase that starts in the same tick as cancel()

/** Best English voice. On-device voices come first because network voices start late. */
export function pickVoice(voices) {
  let best = null;
  let bestScore = -1;
  for (const v of voices || []) {
    const lang = String(v.lang || '').replace('_', '-').toLowerCase();
    if (!/^en(-|$)/.test(lang)) continue;
    const score = (v.localService ? 4 : 0) + (lang === 'en-us' || lang === 'en-gb' ? 2 : 0) + (v.default ? 1 : 0);
    if (score > bestScore) { best = v; bestScore = score; }
  }
  return best;
}

/**
 * createSpeaker({ enabled, rate }) -> { supported, enabled, say, setEnabled, setRate, stop, destroy }
 * Call setEnabled(true) from a tap handler when possible, because iPhone unlocks speech only on a tap.
 */
export function createSpeaker({ enabled = false, rate = 1.15 } = {}) {
  const synth = globalThis.speechSynthesis;
  const Utterance = globalThis.SpeechSynthesisUtterance;
  const supported = !!(synth && Utterance);
  let on = false;
  let voice = null;
  let timer = 0;
  let armed = false;
  let current = null; // keep a reference, some browsers drop a collected utterance

  function loadVoice() {
    try { voice = pickVoice(synth.getVoices()); } catch { voice = null; }
  }

  function speak(text, volume = 1) {
    try {
      const u = new Utterance(text);
      u.lang = voice ? voice.lang.replace('_', '-') : 'en-US';
      if (voice) u.voice = voice;
      u.rate = rate;
      u.volume = volume;
      current = u;
      synth.speak(u);
    } catch { current = null; } // speech is a bonus, it must never break the app
  }

  function warmUp() {
    if (!voice) loadVoice();
    if (!synth.speaking && !synth.pending) speak(' ', 0);
  }

  function onTap() {
    disarm();
    warmUp();
  }

  function arm() {
    if (armed) return;
    armed = true;
    for (const t of TAPS) globalThis.addEventListener?.(t, onTap, { passive: true });
  }

  function disarm() {
    armed = false;
    for (const t of TAPS) globalThis.removeEventListener?.(t, onTap);
  }

  function stop() {
    clearTimeout(timer);
    timer = 0;
    if (!supported) return;
    try { synth.cancel(); } catch { /* nothing to stop */ }
    current = null;
  }

  function flush(san) {
    timer = 0;
    const text = moveToWords(san);
    if (!text) return;
    if (synth.speaking || synth.pending) {
      try { synth.cancel(); } catch { /* speak anyway */ }
      timer = setTimeout(() => { timer = 0; speak(text); }, AFTER_CANCEL_MS);
    } else {
      speak(text);
    }
  }

  function say(san) {
    if (!on) return;
    clearTimeout(timer); // the newest move wins
    timer = setTimeout(flush, 0, san);
  }

  function setEnabled(value) {
    const next = supported && !!value;
    if (next === on) return;
    on = next;
    if (on) {
      arm();
      warmUp(); // works at once if this call came from a tap, else the next tap does it
    } else {
      disarm();
      stop();
    }
  }

  if (supported) {
    loadVoice(); // often empty at first, the event below fills it in
    synth.addEventListener?.('voiceschanged', loadVoice);
  }
  setEnabled(enabled);

  return {
    supported,
    get enabled() { return on; },
    say,
    setEnabled,
    setRate(r) { if (r > 0) rate = r; },
    stop,
    destroy() {
      setEnabled(false);
      if (supported) synth.removeEventListener?.('voiceschanged', loadVoice);
    },
  };
}
