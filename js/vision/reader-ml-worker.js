// Module worker that runs the trained board reader (reader-ml.js) off the page thread, so a read of 11 to 18 ms
// on a desktop (several times that on a phone) never holds up a camera frame. See reader-ml-client.js.
import { readBoard } from './reader-ml.js';

self.onmessage = (e) => {
  const { id, board, size, opts } = e.data;
  try {
    const t0 = performance.now(), out = readBoard(new Uint8ClampedArray(board), size, opts ?? {});
    self.postMessage({ id, out, ms: performance.now() - t0 });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message ?? err) });
  }
};
self.postMessage({ ready: true });
