// Runs the networks with net.wasm (source in scripts/models/kernel/net.c). Works in a worker, on a page and in Node.

/** Smallest module that uses a relaxed SIMD instruction (f32x4.relaxed_madd), to ask whether the browser knows it. */
const FMA_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 20, 1, 18, 0,
  65, 0, 253, 17, 65, 0, 253, 17, 65, 0, 253, 17, 253, 133, 2, 26, 11]);

/** File names in the order to try. */
export function kernelFiles() {
  let fma = false;
  try { fma = WebAssembly.validate(FMA_PROBE); } catch { /* not known */ }
  return fma ? ['net-fma.wasm', 'net.wasm'] : ['net.wasm'];
}

/**
 * @param {(name: string) => Promise<BufferSource>} read  gives the bytes of a file next to this one
 */
export async function createWasmRunner(read, { maxBatch = 32, slots = 3, file } = {}) {
  let k = null;
  for (const f of file ? [file] : kernelFiles()) {
    try {
      const { instance } = await WebAssembly.instantiate(await read(f), {});
      k = instance.exports;
      file = f;
      break;
    } catch (e) { if (f === 'net.wasm' || file) throw e; }
  }
  let mem = null;
  const f32 = () => { if (!mem || mem.buffer !== k.memory.buffer) mem = new Float32Array(k.memory.buffer); return mem; };
  const need = (p) => { if (!p) throw new Error('not enough memory for the network'); return p; };

  const nets = []; // { key, ptr, shape, used }
  let clock = 0;
  let io = null;

  function load(key, net) {
    const hit = nets.find((n) => n.key === key);
    if (hit) { hit.used = ++clock; return hit; }
    const mid = net.blocks[0].se?.[0].dims[0] ?? 0;
    const policy = net.policy2.dims[0];
    const shape = [net.inputs, net.filters, net.blocks.length, policy, mid].join();
    // A full house. The network that was idle longest makes room, its memory is used again.
    let slot = nets.length >= slots ? nets.reduce((a, b) => (a.used < b.used ? a : b)) : null;
    if (slot && slot.shape !== shape) slot = null;
    if (!io) {
      const biggest = Math.max(net.input.w.length, net.policy2.w.length, net.blocks[0].conv1.w.length);
      io = { scratch: need(k.alloc(biggest * 4)), bias: need(k.alloc(8192)) };
      io.planes = need(k.alloc(maxBatch * net.inputs * 256));
      io.counts = need(k.alloc(maxBatch * 4));
      io.wanted = 0;
      io.room = 0;
      room(maxBatch * 80);
    }
    if (!slot) { slot = { ptr: need(k.net_new(net.inputs, net.filters, net.blocks.length, policy, mid)), shape }; nets.push(slot); }
    slot.key = key;
    slot.used = ++clock;
    const put = (at, a) => { f32().set(a, at >> 2); return at; };
    const both = (c) => [put(io.scratch, c.w), put(io.bias, c.b)];
    const t = slot.ptr;
    k.set_input(t, ...both(net.input));
    net.blocks.forEach((b, i) => {
      k.set_conv(t, 2 * i, ...both(b.conv1));
      k.set_conv(t, 2 * i + 1, ...both(b.conv2));
      if (b.se) {
        const n1 = b.se[0].w.length * 4;
        k.set_se(t, i, put(io.scratch, b.se[0].w), put(io.bias, b.se[0].b), put(io.scratch + n1, b.se[1].w), put(io.bias + 4096, b.se[1].b));
      }
    });
    k.set_conv(t, 2 * net.blocks.length, ...both(net.policy1));
    k.set_policy(t, ...both(net.policy2));
    return slot;
  }

  function room(n) {
    if (n <= io.room) return;
    io.room = n;
    io.wanted = need(k.alloc(n * 4));
    io.scores = need(k.alloc(n * 4));
  }

  return {
    kind: 'wasm',
    file,
    maxBatch,
    has: (key) => nets.some((n) => n.key === key),
    load: async (key, net) => { load(key, net); },
    /** Where to write the input of a batch, zeroed. */
    input(batch, size) {
      const a = f32().subarray(io.planes >> 2, (io.planes >> 2) + batch * size);
      a.fill(0);
      return a;
    },
    /**
     * @param {number[]} counts  scores wanted per position
     * @param {ArrayLike<number>} wanted  policy places (plane * 64 + square), one position after the other
     * @returns {Float32Array} the scores, valid until the next call
     */
    async run(key, counts, wanted) {
      const n = nets.find((x) => x.key === key);
      n.used = ++clock;
      room(wanted.length);
      const i32 = new Int32Array(k.memory.buffer);
      i32.set(counts, io.counts >> 2);
      i32.set(wanted, io.wanted >> 2);
      k.run(n.ptr, counts.length, io.planes, io.counts, io.wanted, io.scores);
      return f32().subarray(io.scores >> 2, (io.scores >> 2) + wanted.length);
    },
    memory: () => k.memory.buffer.byteLength,
    dispose() { k = null; nets.length = 0; mem = null; },
  };
}
