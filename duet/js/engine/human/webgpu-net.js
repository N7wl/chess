// Runs the networks on the graphics chip with WebGPU compute shaders. Same interface as wasm-net.js.
// One compute pass for the whole network, buffers and bind groups are made once per network.

const CONV = (inputs, relu, planes) => /* wgsl */`
@group(0) @binding(0) var<storage, read> x: array<${planes ? 'f32' : 'vec4f'}>;
@group(0) @binding(1) var<storage, read> w: array<mat4x4f>; // [out][k][in]
@group(0) @binding(2) var<storage, read> bias: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> y: array<vec4f>;
const NI = ${inputs / 4}u;
const NO = NOUTu;
@compute @workgroup_size(16, 4) fn main(@builtin(global_invocation_id) id: vec3u) {
  let o = id.x; let sq = id.y % 64u; let b = id.y / 64u;
  if (o >= NO) { return; }
  let row = i32(sq / 8u); let col = i32(sq % 8u);
  var sum = bias[o];
  for (var k = 0; k < 9; k++) {
    let r = row + k / 3 - 1; let c = col + k % 3 - 1;
    if (r < 0 || r > 7 || c < 0 || c > 7) { continue; }
    let s = u32(r * 8 + c);
    let wk = (o * 9u + u32(k)) * NI;
    ${planes ? `let at = b * ${inputs * 64}u + s;
    for (var i = 0u; i < NI; i++) {
      let p = at + i * 256u;
      let v = vec4f(x[p], x[p + 64u], x[p + 128u], x[p + 192u]);
      if (any(v != vec4f())) { sum += w[wk + i] * v; }
    }` : `let at = (b * 64u + s) * NI;
    for (var i = 0u; i < NI; i++) { sum += w[wk + i] * x[at + i]; }`}
  }
  y[(b * 64u + sq) * NO + o] = ${relu ? 'max(sum, vec4f())' : 'sum'};
}`;

const MEAN = /* wgsl */`
@group(0) @binding(0) var<storage, read> x: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> y: array<vec4f>;
@compute @workgroup_size(16) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= NOUTu) { return; }
  var sum = vec4f();
  for (var s = 0u; s < 64u; s++) { sum += x[(id.y * 64u + s) * NOUTu + id.x]; }
  y[id.y * NOUTu + id.x] = sum / 64.0;
}`;

const SE = /* wgsl */`
@group(0) @binding(0) var<storage, read> m: array<vec4f>;
@group(0) @binding(1) var<storage, read> w1: array<vec4f>; // [mid][n / 4]
@group(0) @binding(2) var<storage, read> b1: array<f32>;
@group(0) @binding(3) var<storage, read> w2: array<vec4f>; // [mid][2n / 4]
@group(0) @binding(4) var<storage, read> b2: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> y: array<vec4f>;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= NOUTu * 2u) { return; }
  var sum = b2[id.x];
  for (var k = 0u; k < MIDu; k++) {
    var v = b1[k];
    for (var c = 0u; c < NOUTu; c++) { v += dot(m[id.y * NOUTu + c], w1[k * NOUTu + c]); }
    sum += max(v, 0.0) * w2[k * NOUTu * 2u + id.x];
  }
  if (id.x < NOUTu) { sum = 1.0 / (1.0 + exp(-clamp(sum, vec4f(-60.0), vec4f(60.0)))); }
  y[id.y * NOUTu * 2u + id.x] = sum;
}`;

const FINISH = (se) => /* wgsl */`
@group(0) @binding(0) var<storage, read> x: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> y: array<vec4f>;
${se ? '@group(0) @binding(2) var<storage, read> s: array<vec4f>;' : ''}
@compute @workgroup_size(16, 4) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= NOUTu) { return; }
  let i = id.y * NOUTu + id.x;
  ${se ? 'let g = (id.y / 64u) * NOUTu * 2u + id.x;\n  y[i] = max(y[i] * s[g] + s[g + NOUTu] + x[i], vec4f());' : 'y[i] = max(y[i] + x[i], vec4f());'}
}`;

/** One result per wanted policy score. want holds position * 2^16 + place. */
const PICK = /* wgsl */`
@group(0) @binding(0) var<storage, read> x: array<vec4f>;
@group(0) @binding(1) var<storage, read> w: array<vec4f>; // [plane][k][n / 4]
@group(0) @binding(2) var<storage, read> bias: array<f32>;
@group(0) @binding(3) var<storage, read> want: array<u32>;
@group(0) @binding(4) var<storage, read_write> y: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let q = want[id.x];
  if (q == 0xffffffffu) { return; }
  let b = q >> 16u; let plane = (q & 0xffffu) >> 6u; let sq = q & 63u;
  let row = i32(sq / 8u); let col = i32(sq % 8u);
  var sum = bias[plane];
  for (var k = 0; k < 9; k++) {
    let r = row + k / 3 - 1; let c = col + k % 3 - 1;
    if (r < 0 || r > 7 || c < 0 || c > 7) { continue; }
    let at = (b * 64u + u32(r * 8 + c)) * NOUTu;
    let wk = (plane * 9u + u32(k)) * NOUTu;
    for (var i = 0u; i < NOUTu; i++) { sum += dot(x[at + i], w[wk + i]); }
  }
  y[id.x] = sum;
}`;

export async function createWebgpuRunner({ maxBatch = 32, slots = 3, gpu = globalThis.navigator?.gpu } = {}) {
  if (!gpu) throw new Error('no WebGPU here');
  const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  let lost = null;
  device.lost.then((e) => { lost = new Error(`the graphics chip was taken away (${e.reason || e.message})`); });
  const { STORAGE, COPY_DST, COPY_SRC, MAP_READ } = GPUBufferUsage;
  const nets = [];
  let clock = 0;
  let io = null;

  const make = (size, usage = STORAGE) => device.createBuffer({ size: Math.max(16, size), usage });
  const fill = (data) => { const b = make(data.byteLength, STORAGE | COPY_DST); device.queue.writeBuffer(b, 0, data); return b; };

  async function prepare(net) {
    const n = net.filters;
    const mid = net.blocks[0].se?.[0].dims[0] ?? 0;
    const pipeline = (code) => device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: code.replaceAll('NOUT', String(n / 4)).replaceAll('MID', String(mid)) }), entryPoint: 'main' },
    });
    device.pushErrorScope('validation');
    const [first, convRelu, conv, mean, se, finish, pick] = await Promise.all(
      [CONV(net.inputs, true, true), CONV(n, true), CONV(n, false), mid && MEAN, mid && SE, FINISH(!!mid), PICK].map((c) => (c ? pipeline(c) : null)));
    const act = () => make(maxBatch * 64 * n * 4);
    const room = maxBatch * 256;
    io = {
      shape: `${n},${mid},${net.inputs}`,
      p: { first, convRelu, conv, mean, se, finish, pick },
      staging: new Float32Array(maxBatch * net.inputs * 64),
      planes: make(maxBatch * net.inputs * 256, STORAGE | COPY_DST),
      a: act(), b: act(), c: act(),
      mean: make(maxBatch * n * 4), gate: make(maxBatch * n * 8),
      room,
      want: make(room * 4, STORAGE | COPY_DST),
      scores: make(room * 4, STORAGE | COPY_SRC),
      read: make(room * 4, MAP_READ | COPY_DST),
    };
    const err = await device.popErrorScope();
    if (err) throw new Error(err.message);
  }

  // [out][in][3][3] -> matrices [out / 4][k][in / 4], one column per input channel
  const convWeights = ({ w }, no, ni) => {
    const m = new Float32Array(w.length);
    for (let o = 0; o < no; o++) for (let i = 0; i < ni; i++) for (let k = 0; k < 9; k++) {
      m[(((o >> 2) * 9 + k) * (ni >> 2) + (i >> 2)) * 16 + (i & 3) * 4 + (o & 3)] = w[(o * ni + i) * 9 + k];
    }
    return m;
  };

  async function load(key, net) {
    const hit = nets.find((n) => n.key === key);
    if (hit) { hit.used = ++clock; return; }
    const n = net.filters;
    const mid = net.blocks[0].se?.[0].dims[0] ?? 0;
    if (!io) await prepare(net);
    if (io.shape !== `${n},${mid},${net.inputs}`) throw new Error('networks of different shapes need their own runner');
    if (nets.length >= slots) {
      const old = nets.reduce((a, b) => (a.used < b.used ? a : b));
      nets.splice(nets.indexOf(old), 1);
      for (const b of old.buffers) b.destroy();
    }
    const buffers = [];
    const own = (data) => { const b = fill(data); buffers.push(b); return b; };
    const steps = [];
    const step = (p, list, x, y) => steps.push({ p, g: device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: list.map((buffer, binding) => ({ binding, resource: { buffer } })) }), x, y });
    const { p } = io;
    const perSquare = Math.ceil(n / 64);
    const conv = (pipe, c, ni, from, to) => step(pipe, [from, own(convWeights(c, n, ni)), own(c.b), to], perSquare, 16);
    conv(p.first, net.input, net.inputs, io.planes, io.a);
    let [x, y] = [io.a, io.b];
    for (const b of net.blocks) {
      conv(p.convRelu, b.conv1, n, x, io.c);
      conv(p.conv, b.conv2, n, io.c, y);
      if (mid) {
        step(p.mean, [y, io.mean], perSquare, 1);
        const flip = new Float32Array(2 * n * mid);
        for (let o = 0; o < 2 * n; o++) for (let m = 0; m < mid; m++) flip[m * 2 * n + o] = b.se[1].w[o * mid + m];
        step(p.se, [io.mean, own(b.se[0].w), own(b.se[0].b), own(flip), own(b.se[1].b), io.gate], Math.ceil(n / 64), 1);
      }
      step(p.finish, mid ? [x, y, io.gate] : [x, y], perSquare, 16);
      [x, y] = [y, x];
    }
    conv(p.convRelu, net.policy1, n, x, y);
    const planes = net.policy2.dims[0];
    const w = new Float32Array(net.policy2.w.length);
    for (let o = 0; o < planes; o++) for (let i = 0; i < n; i++) for (let k = 0; k < 9; k++) w[(o * 9 + k) * n + i] = net.policy2.w[(o * n + i) * 9 + k];
    step(p.pick, [y, own(w), own(net.policy2.b), io.want, io.scores], 0, 0);
    nets.push({ key, steps, buffers, used: ++clock });
  }

  async function run(key, counts, wanted) {
    if (lost) throw lost;
    const net = nets.find((n) => n.key === key);
    net.used = ++clock;
    const batch = counts.length;
    if (wanted.length > io.room) throw new Error('too many moves for one batch');
    const want = new Uint32Array(Math.ceil(wanted.length / 64) * 64).fill(0xffffffff);
    let at = 0;
    for (let b = 0; b < batch; b++) for (let i = 0; i < counts[b]; i++, at++) want[at] = b * 65536 + wanted[at];
    device.queue.writeBuffer(io.planes, 0, io.staging, 0, batch * (io.staging.length / maxBatch));
    device.queue.writeBuffer(io.want, 0, want);
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    for (const s of net.steps) {
      pass.setPipeline(s.p);
      pass.setBindGroup(0, s.g);
      if (s.x) pass.dispatchWorkgroups(s.x, s.y * batch);
      else pass.dispatchWorkgroups(want.length / 64);
    }
    pass.end();
    enc.copyBufferToBuffer(io.scores, 0, io.read, 0, wanted.length * 4);
    device.queue.submit([enc.finish()]);
    await io.read.mapAsync(GPUMapMode.READ, 0, wanted.length * 4);
    const out = new Float32Array(io.read.getMappedRange(0, wanted.length * 4)).slice();
    io.read.unmap();
    return out;
  }

  return {
    kind: 'webgpu',
    file: adapter.info?.description || adapter.info?.architecture || adapter.info?.vendor || 'webgpu',
    maxBatch,
    has: (key) => nets.some((n) => n.key === key),
    load,
    input: (batch, size) => { const a = io.staging.subarray(0, batch * size); a.fill(0); return a; },
    run,
    memory: () => 0,
    dispose() { nets.length = 0; device.destroy(); },
  };
}
