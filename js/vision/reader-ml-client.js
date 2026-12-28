// Page side of the trained board reader. read(boardRGBA, size) -> a promise of what reader-ml.js readBoard says.
// The read runs in a worker (reader-ml-worker.js). The picture is copied once and that copy is handed over to
// the worker, so the caller keeps its own. When the worker cannot start, or stops answering, the reader is
// loaded on the page instead and runs there: slower for the page, the same answers.
const defaultWorker = () => new Worker(new URL('./reader-ml-worker.js', import.meta.url), { type: 'module' });

export function createLearnedReader({ createWorker = defaultWorker, loadLocal = () => import('./reader-ml.js'), timeoutMs = 2000, now = () => performance.now() } = {}) {
  let worker = null, where = 'worker', local = null, nextId = 1, lastMs = 0, reads = 0;
  const waiting = new Map();

  function toPage(why) {
    if (where === 'page') return;
    where = 'page';
    try { worker?.terminate?.(); } catch { /* already gone */ }
    worker = null;
    for (const w of waiting.values()) { clearTimeout(w.timer); w.fail(new Error(why)); }
    waiting.clear();
  }
  try {
    worker = createWorker();
    worker.onmessage = (e) => {
      const m = e.data, w = m && waiting.get(m.id);
      if (!w) return;
      waiting.delete(m.id); clearTimeout(w.timer);
      if (m.error) w.fail(new Error(m.error)); else { lastMs = m.ms; reads++; w.done(m.out); }
    };
    worker.onerror = (e) => { e?.preventDefault?.(); toPage('the reader worker failed'); };
    worker.onmessageerror = () => toPage('the reader worker failed');
  } catch { toPage('no worker'); }

  async function onPage(board, size, opts) {
    local ??= loadLocal();
    const { readBoard } = await local, t0 = now(), out = readBoard(board, size, opts ?? {});
    lastMs = now() - t0; reads++;
    return out;
  }

  function read(board, size, opts) {
    if (where === 'page') return onPage(board, size, opts);
    const copy = board.slice(), id = nextId++;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => { if (waiting.has(id)) toPage('the reader worker did not answer'); }, timeoutMs);
      waiting.set(id, { done, fail, timer });
      try { worker.postMessage({ id, board: copy.buffer, size, opts }, [copy.buffer]); } catch (err) { waiting.delete(id); clearTimeout(timer); toPage('the reader worker failed'); fail(err); }
    }).catch(() => onPage(board, size, opts));      // this picture is read on the page, and so are the next ones
  }
  read.where = () => where;
  read.info = () => ({ where, reads, lastMs });
  read.dispose = () => { try { worker?.terminate?.(); } catch { /* gone */ } worker = null; where = 'page'; };
  return read;
}
