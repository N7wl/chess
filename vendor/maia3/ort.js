// Loads the small wasm build unless WebGPU was asked for.
const ort = await import(globalThis.MAIA_BACKEND === 'webgpu' ? '../ort/ort.webgpu.min.mjs' : '../ort/ort.wasm.min.mjs');
export const { env, InferenceSession, Tensor } = ort;
