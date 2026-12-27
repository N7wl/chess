// Hidden panel with the numbers behind the screen. Open it with ?debug in the address, with three quick taps
// on the small delay number, or with chessHelper.debug(true) in the console. It costs nothing while closed.
import { STEPS } from './timings.js';

const f = (x, d = 1) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(d) : '-');

/** Plain text of everything worth knowing, also used by the tests. */
export function debugText({ timings, vision, brain, log }) {
  const out = [];
  const s = timings.summary();
  const c = s.counts;
  out.push(`Bot moves ${c.botMoves}. Answer ready ${c.ready}, searched first ${c.late}, none ${c.missed}.`);
  out.push(`Delay per step, fast path, ${s.n} moves${s.fromCapture === false ? ' (capture time unknown, counted from the frame reaching the page)' : ''}`);
  out.push('step      p50     p95     max');
  for (const k of STEPS) {
    const r = s.steps[k];
    if (r) out.push(`${k.padEnd(8)} ${f(r.p50, 2).padStart(6)}  ${f(r.p95, 2).padStart(6)}  ${f(r.max, 2).padStart(6)}`);
  }
  const late = timings.summary((r) => r.kind === 'bot' && r.shown === 'late');
  if (late.n) out.push(`searched first: total p50 ${f(late.steps.total?.p50)} ms, p95 ${f(late.steps.total?.p95)} ms (${late.n} moves)`);
  const v = vision.info();
  out.push('');
  out.push(`Camera ${v.status}${v.camera ? `, ${v.camera.width}x${v.camera.height}, asked ${v.camera.fpsAsked ?? '-'} fps, measured ${f(v.fps?.fps, 0)} fps` : ''}`);
  if (v.grab) out.push(`Grab ${v.grab.mode} ${v.grab.aa || ''} ${v.grab.feed || ''}, tracker on the ${v.trackerWhere || '-'}, ${f(v.grab.fps, 0)} frames/s, grab ${f(v.grab.grabMs, 2)} ms, track ${f(v.grab.trackMs, 2)} ms, camera delay ${v.grab.delayKnown ? `${f(v.grab.delayMs, 0)} ms` : 'unknown'}, dropped ${v.grab.dropped}`);
  if (v.hop) out.push(`Worker to page, last ${v.hop.n} frames: p50 ${f(v.hop.p50, 2)} ms, p95 ${f(v.hop.p95, 2)} ms, max ${f(v.hop.max, 1)} ms`);
  if (v.bench) out.push(`Benchmark: ${v.bench.map((b) => `${b.mode}${b.aa ? ' ' + b.aa : ''}${b.readback === 'async' ? ' async' : ''} ${f(b.ms, 2)}${b.chosen ? ' *' : ''}`).join(', ')}`);
  if (v.lock) out.push(`Camera lock: ${v.lock.applied.length ? v.lock.applied.map((a) => Object.keys(a).join('+')).join(', ') : 'nothing could be locked'}`);
  for (const n of v.notes || []) out.push(`note: ${n}`);
  const b = brain();
  if (b) out.push(`Brain: lookups ${b.lookups}, hits ${b.hits}, mean ${f(b.lookups ? b.lookupMs / b.lookups : NaN, 3)} ms, max ${f(b.lookupMax, 3)} ms, positions ${b.positions}, running ${b.running}${b.coverage && b.coverage.total ? `, answers ready for ${b.coverage.done} of ${b.coverage.total} bot moves (${Math.round(b.coverage.share * 100)}% of what the bot may play)` : ''}`);
  out.push('');
  out.push(...log.slice(-8));
  return out.join('\n');
}

/**
 * @param {{ root: HTMLElement, sources: object, anchor?: Element|null }} o  anchor is the element whose triple tap opens the panel
 */
export function createDebug({ root, sources, anchor = null }) {
  let el = null;
  let timer = 0;
  const draw = () => { if (el) { try { el.textContent = debugText(sources); } catch (e) { el.textContent = String(e); } } };
  function show(on = true) {
    if (on && !el) {
      el = document.createElement('pre');
      el.className = 'debugPanel';
      el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;max-height:55%;overflow:auto;margin:0;padding:8px 10px;z-index:50;font:12px/1.35 ui-monospace,Menlo,Consolas,monospace;background:rgba(0,0,0,.86);color:#d7f7d0;white-space:pre-wrap';
      el.addEventListener('click', () => show(false));
      root.append(el);
      draw();
      timer = setInterval(draw, 1000);
    } else if (!on && el) {
      clearInterval(timer);
      el.remove();
      el = null;
    }
    return on;
  }
  if (anchor) {
    let taps = [];
    anchor.addEventListener('click', () => {
      const t = performance.now();
      taps = taps.filter((x) => t - x < 900);
      taps.push(t);
      if (taps.length >= 3) { taps = []; show(!el); }
    });
  }
  return { show, get open() { return !!el; } };
}
