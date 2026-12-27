// Reads the weights out of one of our own .onnx files (written by scripts/models/lc0_to_onnx.py).
// The files stay plain ONNX, so any runtime can open them, but the app needs only the numbers.

function* fields(d, i, end) {
  const varint = () => {
    let v = 0;
    let m = 1;
    for (;;) {
      const b = d[i++];
      v += (b & 127) * m;
      if (b < 128) return v;
      m *= 128;
    }
  };
  while (i < end) {
    const key = varint();
    const wire = key & 7;
    if (wire === 0) yield [key >> 3, varint(), 0];
    else if (wire === 2) { const n = varint(); yield [key >> 3, i, i + n]; i += n; }
    else i += wire === 1 ? 8 : 4;
  }
}

const HALF = new Float32Array(65536);
const half = (table) => {
  if (table[0x3c00]) return table;
  const word = new Uint32Array(1);
  const real = new Float32Array(word.buffer);
  for (let h = 0; h < 65536; h++) {
    const e = (h >> 10) & 31;
    const f = h & 1023;
    if (e === 0) real[0] = f * 2 ** -24;
    else word[0] = ((e === 31 ? 255 : e + 112) << 23) | (f << 13);
    table[h] = h & 0x8000 ? -real[0] : real[0];
  }
  return table;
};

/** ONNX bytes -> Map of tensor name -> { dims, data }. float16 tensors come back widened, without the '.f16' ending. */
export function readWeights(bytes) {
  // A plain view, because slice() on a Node Buffer shares its memory.
  const d = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
  const text = new TextDecoder();
  const out = new Map();
  for (const [f, a, b] of fields(d, 0, d.length)) {
    if (f !== 7) continue; // graph
    for (const [g, c, e] of fields(d, a, b)) {
      if (g !== 5) continue; // initializer
      const dims = [];
      let type = 0;
      let name = '';
      let raw = null;
      for (const [h, v, w] of fields(d, c, e)) {
        if (h === 1) { if (w) for (const [, x] of packed(d, v, w)) dims.push(x); else dims.push(v); }
        else if (h === 2) type = v;
        else if (h === 8) name = text.decode(d.subarray(v, w));
        else if (h === 9) raw = d.slice(v, w).buffer;
      }
      let data = null;
      if (type === 1) data = new Float32Array(raw);
      else if (type === 10) {
        const small = new Uint16Array(raw);
        const table = half(HALF);
        data = new Float32Array(small.length);
        for (let i = 0; i < small.length; i++) data[i] = table[small[i]];
        name = name.replace(/\.f16$/, '');
      } else if (type === 7) data = Array.from(new BigInt64Array(raw), Number);
      out.set(name, { dims, data });
    }
  }
  if (!out.size) throw new Error('no weights in the network file');
  return out;
}

function* packed(d, i, end) {
  while (i < end) {
    let v = 0;
    let m = 1;
    for (;;) { const b = d[i++]; v += (b & 127) * m; if (b < 128) break; m *= 128; }
    yield [0, v];
  }
}

/** The parts of a network in the shape both runners use. All matrices are [out][in](...). */
export function readNet(bytes) {
  const w = readWeights(bytes);
  const pair = (name) => {
    const a = w.get(`${name}.w`);
    if (!a) throw new Error(`the network file has no ${name}`);
    return { w: a.data, b: w.get(`${name}.b`).data, dims: a.dims };
  };
  const input = pair('input');
  const blocks = [];
  for (let i = 0; w.has(`block${i}.conv1.w`); i++) {
    const p = `block${i}`;
    blocks.push({ conv1: pair(`${p}.conv1`), conv2: pair(`${p}.conv2`), se: w.has(`${p}.se.fc1.w`) ? [pair(`${p}.se.fc1`), pair(`${p}.se.fc2`)] : null });
  }
  return { inputs: input.dims[1], filters: input.dims[0], input, blocks, policy1: pair('policy1'), policy2: pair('policy2'), map: w.get('policy.map').data };
}
