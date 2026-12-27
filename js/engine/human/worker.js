// Module worker that holds one Maia3 session, so inference never blocks the camera loop.
// Import maps do not reach workers, so the vendored files use relative imports (scripts/vendor.d/maia3.mjs).
import { openNet, benchNet } from './net.js';

let net;
const calls = {
  async open({ backend, vendorUrl }) {
    globalThis.MAIA_BACKEND = backend; // read by vendor/maia3/ort.js, picks the smallest ort build
    // Plain fetch, because the service worker already keeps the model. The cache of maia3-js would store it twice.
    const [{ Maia3 }, modelBytes] = await Promise.all([
      import(`${vendorUrl}maia3/web/index.web.js`),
      fetch(`${vendorUrl}maia3/maia3_5m.onnx`).then((r) => {
        if (!r.ok) throw new Error(`the model did not load, HTTP ${r.status}`);
        return r.arrayBuffer();
      }),
    ]);
    net = await openNet(Maia3, {
      modelBytes,
      wasmPaths: `${vendorUrl}ort/`,
      executionProviders: [backend],
    });
  },
  bench: (opts) => benchNet(net, opts),
  run: ({ fens, opts }) => net.run(fens, opts),
};

self.onmessage = async ({ data: { id, call, arg } }) => {
  try {
    self.postMessage({ id, result: await calls[call](arg) });
  } catch (error) {
    self.postMessage({ id, error: String(error?.message ?? error) });
  }
};
