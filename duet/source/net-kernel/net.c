/* Runs an lc0 style network (input block, SE residual tower, conv policy head) on 8x8 boards.
 * Built to WebAssembly SIMD by build.sh, no libraries. Used by app/js/engine/human/wasm-net.js.
 *
 * Why it is faster than a general runtime
 * - 3x3 convolutions use Winograd F(4x4, 3x3). The board is exactly four 4x4 tiles, so each needs 4x fewer multiplications.
 * - The input is almost empty, so the first convolution only adds the kernels of the occupied squares.
 * - Only the policy scores that are asked for (the legal moves) are worked out.
 *
 * Activations are [position][square][channel]. Matrices are packed as [frequency][out/8][in][8].
 */
#include <wasm_simd128.h>

typedef v128_t v4;
typedef unsigned int u32;
#define EXPORT(name) __attribute__((export_name(#name)))
#define ld wasm_v128_load
#define st wasm_v128_store
#define add wasm_f32x4_add
#define sub wasm_f32x4_sub
#define mul wasm_f32x4_mul
#define dup wasm_f32x4_splat
#ifdef __wasm_relaxed_simd__
#define madd(a, b, c) wasm_f32x4_relaxed_madd(a, b, c) /* a * b + c */
#else
#define madd(a, b, c) add(mul(a, b), c)
#endif

enum { MAXB = 8, MAXC = 256, MAXBLOCKS = 40 };

typedef struct { float *w, *bias; int in, out; } Conv;
typedef struct { float *w1, *b1, *w2, *b2; int mid; } Se;
typedef struct {
  int n, blocks, inputs, policy;
  float *inw, *inb, *ones;       /* first convolution: [plane][dy 3][dx 3][n], bias, answers to the filled planes [plane][sq][n] */
  float *polw, *polb;            /* last convolution, direct: [out][9][n] */
  Conv conv[2 * MAXBLOCKS + 1];  /* the last one is the first policy convolution */
  Se se[MAXBLOCKS];
} Net;

extern unsigned char __heap_base;
static u32 top;

EXPORT(alloc) void *alloc(u32 bytes) {
  if (!top) top = (u32)&__heap_base;
  u32 at = (top + 63) & ~63u;
  u32 end = at + bytes;
  u32 have = (u32)__builtin_wasm_memory_size(0) << 16;
  if (end > have && __builtin_wasm_memory_grow(0, (end - have + 65535) >> 16) == (unsigned long)-1) return 0;
  top = end;
  return (void *)at;
}
EXPORT(heap_top) u32 heap_top(void) { if (!top) top = (u32)&__heap_base; return top; }

static float *floats(u32 n) { return alloc(n * 4); }

/* ---------------------------------------------------------------- loading. The weights arrive in ONNX order [out][in][y][x]. */

EXPORT(net_new) Net *net_new(int inputs, int n, int blocks, int policy, int se_mid) {
  if (n % 8 || n > MAXC || blocks > MAXBLOCKS) return 0;
  Net *t = alloc(sizeof(Net));
  t->n = n; t->blocks = blocks; t->inputs = inputs; t->policy = policy;
  t->inw = floats(inputs * 9 * n);
  t->inb = floats(n);
  t->ones = floats(8 * 64 * n);
  t->polw = floats(policy * 9 * n);
  t->polb = floats(policy);
  for (int i = 0; i < 2 * blocks + 1; i++) {
    t->conv[i].in = t->conv[i].out = n;
    t->conv[i].w = floats(36 * n * n);
    t->conv[i].bias = floats(n);
  }
  for (int i = 0; i < blocks; i++) {
    Se *s = &t->se[i];
    s->mid = se_mid;
    if (!se_mid) continue;
    s->w1 = floats(se_mid * n); s->b1 = floats(se_mid);
    s->w2 = floats(2 * n * se_mid); s->b2 = floats(2 * n);
  }
  return t;
}

EXPORT(set_input) void set_input(Net *t, const float *w, const float *b) {
  int n = t->n;
  for (int o = 0; o < n; o++) {
    t->inb[o] = b[o];
    for (int i = 0; i < t->inputs; i++)
      for (int k = 0; k < 9; k++) t->inw[(i * 9 + k) * n + o] = w[(o * t->inputs + i) * 9 + k];
  }
  /* What a plane full of ones gives on every square, for the last 8 planes. */
  for (int p = 0; p < 8; p++)
    for (int s = 0; s < 64; s++)
      for (int o = 0; o < n; o++) {
        float sum = 0;
        for (int k = 0; k < 9; k++) {
          int y = (s >> 3) + k / 3 - 1, x = (s & 7) + k % 3 - 1;
          if (y >= 0 && y < 8 && x >= 0 && x < 8) sum += t->inw[((t->inputs - 8 + p) * 9 + k) * n + o];
        }
        t->ones[(p * 64 + s) * n + o] = sum;
      }
}

EXPORT(set_policy) void set_policy(Net *t, const float *w, const float *b) {
  int n = t->n;
  for (int o = 0; o < t->policy; o++) {
    t->polb[o] = b[o];
    for (int i = 0; i < n; i++)
      for (int k = 0; k < 9; k++) t->polw[(o * 9 + k) * n + i] = w[(o * n + i) * 9 + k];
  }
}

static const double G[6][3] = {
  {1. / 4, 0, 0}, {-1. / 6, -1. / 6, -1. / 6}, {-1. / 6, 1. / 6, -1. / 6},
  {1. / 24, 1. / 12, 1. / 6}, {1. / 24, -1. / 12, 1. / 6}, {0, 0, 1}};

EXPORT(set_conv) void set_conv(Net *t, int which, const float *w, const float *b) {
  Conv *c = &t->conv[which];
  for (int o = 0; o < c->out; o++) {
    c->bias[o] = b[o];
    for (int i = 0; i < c->in; i++) {
      const float *k = w + (o * c->in + i) * 9;
      double a[6][3];
      for (int r = 0; r < 6; r++)
        for (int x = 0; x < 3; x++) a[r][x] = G[r][0] * k[x] + G[r][1] * k[3 + x] + G[r][2] * k[6 + x];
      for (int r = 0; r < 6; r++)
        for (int q = 0; q < 6; q++)
          c->w[(((r * 6 + q) * (c->out / 8) + o / 8) * c->in + i) * 8 + (o & 7)] =
              (float)(a[r][0] * G[q][0] + a[r][1] * G[q][1] + a[r][2] * G[q][2]);
    }
  }
}

/* w1 is [mid][n], w2 is [2n][mid] */
EXPORT(set_se) void set_se(Net *t, int block, const float *w1, const float *b1, const float *w2, const float *b2) {
  Se *s = &t->se[block];
  int n = t->n;
  for (int i = 0; i < s->mid * n; i++) s->w1[i] = w1[i];
  for (int i = 0; i < s->mid; i++) s->b1[i] = b1[i];
  for (int o = 0; o < 2 * n; o++) {
    s->b2[o] = b2[o];
    for (int m = 0; m < s->mid; m++) s->w2[m * 2 * n + o] = w2[o * s->mid + m];
  }
}

/* ---------------------------------------------------------------- running */

static float *freq_in, *freq_out, *act_a, *act_b, *act_c;
static int work_n;

static void reserve(int n) {
  if (work_n >= n) return;
  work_n = n;
  freq_in = floats(36 * MAXB * 4 * n);
  freq_out = floats(36 * MAXB * 4 * n);
  act_a = floats(MAXB * 64 * n);
  act_b = floats(MAXB * 64 * n);
  act_c = floats(MAXB * 64 * n);
}

#define BT(d0, d1, d2, d3, d4, d5, o0, o1, o2, o3, o4, o5)       \
  do {                                                           \
    v4 e_ = sub(d4, mul(four, d2)), o_ = sub(d3, mul(four, d1)); \
    v4 g_ = sub(d4, d2), h_ = mul(two, sub(d3, d1));             \
    o0 = add(sub(mul(four, d0), mul(five, d2)), d4);             \
    o1 = add(e_, o_); o2 = sub(e_, o_);                          \
    o3 = add(g_, h_); o4 = sub(g_, h_);                          \
    o5 = add(sub(mul(four, d1), mul(five, d3)), d5);             \
  } while (0)

static void to_freq(const float *x, float *v, int n, int batch) {
  const v4 two = dup(2), four = dup(4), five = dup(5), zero = dup(0);
  const int plane = batch * 4 * n;
  for (int b = 0; b < batch; b++)
    for (int t = 0; t < 4; t++) {
      const float *src = x + b * 64 * n;
      float *dst = v + (b * 4 + t) * n;
      const int y0 = (t >> 1) * 4 - 1, x0 = (t & 1) * 4 - 1;
      for (int c = 0; c < n; c += 4) {
        v4 d[6][6];
        for (int r = 0; r < 6; r++) {
          const int y = y0 + r;
          v4 q[6];
          for (int k = 0; k < 6; k++) {
            const int xx = x0 + k;
            q[k] = ((y | xx) & ~7) ? zero : ld(src + (y * 8 + xx) * n + c);
          }
          BT(q[0], q[1], q[2], q[3], q[4], q[5], d[r][0], d[r][1], d[r][2], d[r][3], d[r][4], d[r][5]);
        }
        for (int k = 0; k < 6; k++) {
          v4 u0, u1, u2, u3, u4, u5;
          BT(d[0][k], d[1][k], d[2][k], d[3][k], d[4][k], d[5][k], u0, u1, u2, u3, u4, u5);
          st(dst + (0 + k) * plane + c, u0); st(dst + (6 + k) * plane + c, u1); st(dst + (12 + k) * plane + c, u2);
          st(dst + (18 + k) * plane + c, u3); st(dst + (24 + k) * plane + c, u4); st(dst + (30 + k) * plane + c, u5);
        }
      }
    }
}

/* out[tile][o] = sum over i of in[tile][i] * w[i][o], tiles is a multiple of 4 */
static void multiply(const float *in, float *out, const float *w, int ni, int no, int tiles) {
  for (int o = 0; o < no; o += 8, w += ni * 8) {
    for (int t = 0; t < tiles; t += 4) {
      const float *x0 = in + t * ni, *x1 = x0 + ni, *x2 = x1 + ni, *x3 = x2 + ni, *k = w;
      v4 a0 = dup(0), a1 = a0, b0 = a0, b1 = a0, c0 = a0, c1 = a0, d0 = a0, d1 = a0;
      for (int i = 0; i < ni; i++, k += 8) {
        const v4 k0 = ld(k), k1 = ld(k + 4);
        v4 s = wasm_v128_load32_splat(x0 + i);
        a0 = madd(s, k0, a0); a1 = madd(s, k1, a1);
        s = wasm_v128_load32_splat(x1 + i);
        b0 = madd(s, k0, b0); b1 = madd(s, k1, b1);
        s = wasm_v128_load32_splat(x2 + i);
        c0 = madd(s, k0, c0); c1 = madd(s, k1, c1);
        s = wasm_v128_load32_splat(x3 + i);
        d0 = madd(s, k0, d0); d1 = madd(s, k1, d1);
      }
      float *y = out + t * no + o;
      st(y, a0); st(y + 4, a1); y += no;
      st(y, b0); st(y + 4, b1); y += no;
      st(y, c0); st(y + 4, c1); y += no;
      st(y, d0); st(y + 4, d1);
    }
  }
}

#define AT(d0, d1, d2, d3, d4, d5, o0, o1, o2, o3)      \
  do {                                                  \
    v4 p_ = add(d1, d2), m_ = sub(d1, d2);              \
    v4 q_ = add(d3, d4), r_ = sub(d3, d4);              \
    o0 = add(add(d0, p_), q_);                          \
    o1 = add(m_, mul(two, r_));                         \
    o2 = add(p_, mul(four, q_));                        \
    o3 = add(add(m_, mul(eight, r_)), d5);              \
  } while (0)

static void from_freq(const float *v, float *y, const float *bias, int n, int batch, int relu) {
  const v4 two = dup(2), four = dup(4), eight = dup(8), zero = dup(0);
  const int plane = batch * 4 * n;
  for (int b = 0; b < batch; b++)
    for (int t = 0; t < 4; t++) {
      const float *src = v + (b * 4 + t) * n;
      float *dst = y + (b * 64 + (t >> 1) * 32 + (t & 1) * 4) * n;
      for (int c = 0; c < n; c += 4) {
        const v4 bi = ld(bias + c);
        v4 d[6][4];
        for (int r = 0; r < 6; r++) {
          const float *s = src + r * 6 * plane + c;
          AT(ld(s), ld(s + plane), ld(s + 2 * plane), ld(s + 3 * plane), ld(s + 4 * plane), ld(s + 5 * plane),
             d[r][0], d[r][1], d[r][2], d[r][3]);
        }
        for (int k = 0; k < 4; k++) {
          v4 o0, o1, o2, o3;
          AT(d[0][k], d[1][k], d[2][k], d[3][k], d[4][k], d[5][k], o0, o1, o2, o3);
          o0 = add(o0, bi); o1 = add(o1, bi); o2 = add(o2, bi); o3 = add(o3, bi);
          if (relu) {
            o0 = wasm_f32x4_pmax(zero, o0); o1 = wasm_f32x4_pmax(zero, o1);
            o2 = wasm_f32x4_pmax(zero, o2); o3 = wasm_f32x4_pmax(zero, o3);
          }
          float *p = dst + k * n + c;
          st(p, o0); st(p + 8 * n, o1); st(p + 16 * n, o2); st(p + 24 * n, o3);
        }
      }
    }
}

static void conv3(const Conv *c, const float *x, float *y, int batch, int relu) {
  const int ti = batch * 4 * c->in, to = batch * 4 * c->out;
  to_freq(x, freq_in, c->in, batch);
  for (int k = 0; k < 36; k++) multiply(freq_in + k * ti, freq_out + k * to, c->w + k * c->in * c->out, c->in, c->out, batch * 4);
  from_freq(freq_out, y, c->bias, c->out, batch, relu);
}

static float expo(float x) {
  if (x < -87.f) return 0;
  if (x > 88.f) x = 88.f;
  float z = __builtin_floorf(x * 1.44269504f + .5f);
  float r = x - z * 0.693359375f + z * 2.12194440e-4f;
  float p = 1.f + r * (1.f + r * (.5f + r * (1.6666666e-1f + r * (4.1665795e-2f + r * (8.3334519e-3f + r * 1.3981999e-3f)))));
  union { int i; float f; } u = {((int)z + 127) << 23};
  return p * u.f;
}

/* y = relu(gate * y + shift + x) with gate and shift from the squeeze and excite part */
static void finish_block(const Se *s, float *y, const float *x, int n, int batch) {
  const v4 zero = dup(0);
  for (int b = 0; b < batch; b++, y += 64 * n, x += 64 * n) {
    if (!s->mid) {
      for (int i = 0; i < 64 * n; i += 4) st(y + i, wasm_f32x4_pmax(zero, add(ld(y + i), ld(x + i))));
      continue;
    }
    float mean[MAXC] __attribute__((aligned(16))), out[2 * MAXC] __attribute__((aligned(16)));
    for (int c = 0; c < n; c += 4) st(mean + c, zero);
    for (int q = 0; q < 64; q++)
      for (int c = 0; c < n; c += 4) st(mean + c, add(ld(mean + c), ld(y + q * n + c)));
    for (int o = 0; o < 2 * n; o += 4) st(out + o, ld(s->b2 + o));
    for (int m = 0; m < s->mid; m++) {
      v4 a = zero;
      for (int c = 0; c < n; c += 4) a = madd(ld(mean + c), ld(s->w1 + m * n + c), a);
      const float v = (wasm_f32x4_extract_lane(a, 0) + wasm_f32x4_extract_lane(a, 1) + wasm_f32x4_extract_lane(a, 2) + wasm_f32x4_extract_lane(a, 3)) / 64.f + s->b1[m];
      if (v <= 0) continue;
      const v4 vv = dup(v);
      for (int o = 0; o < 2 * n; o += 4) st(out + o, madd(vv, ld(s->w2 + m * 2 * n + o), ld(out + o)));
    }
    for (int c = 0; c < n; c++) out[c] = 1.f / (1.f + expo(-out[c]));
    for (int q = 0; q < 64; q++) {
      float *p = y + q * n;
      const float *r = x + q * n;
      for (int c = 0; c < n; c += 4) st(p + c, wasm_f32x4_pmax(zero, add(madd(ld(p + c), ld(out + c), ld(out + n + c)), ld(r + c))));
    }
  }
}

static void first(const Net *t, const float *planes, float *y, int batch) {
  const int n = t->n, sparse = t->inputs - 8;
  const v4 zero = dup(0);
  for (int b = 0; b < batch; b++, planes += t->inputs * 64, y += 64 * n) {
    for (int s = 0; s < 64; s++)
      for (int c = 0; c < n; c += 4) st(y + s * n + c, ld(t->inb + c));
    for (int p = 0; p < sparse; p++) {
      const float *in = planes + p * 64;
      for (int s = 0; s < 64; s += 8) {
        if (!wasm_v128_any_true(wasm_v128_or(ld(in + s), ld(in + s + 4)))) continue;
        for (int q = s; q < s + 8; q++) {
          if (in[q] == 0.f) continue;
          const v4 v = dup(in[q]);
          for (int k = 0; k < 9; k++) {
            /* square q is the neighbour k of the output square */
            const int yy = (q >> 3) + 1 - k / 3, xx = (q & 7) + 1 - k % 3;
            if ((yy | xx) & ~7) continue;
            float *o = y + (yy * 8 + xx) * n;
            const float *w = t->inw + (p * 9 + k) * n;
            for (int c = 0; c < n; c += 4) st(o + c, madd(v, ld(w + c), ld(o + c)));
          }
        }
      }
    }
    for (int p = 0; p < 8; p++) {
      const float f = planes[(sparse + p) * 64];
      if (f == 0.f) continue;
      const v4 v = dup(f);
      const float *w = t->ones + p * 64 * n;
      for (int i = 0; i < 64 * n; i += 4) st(y + i, madd(v, ld(w + i), ld(y + i)));
    }
    for (int i = 0; i < 64 * n; i += 4) st(y + i, wasm_f32x4_pmax(zero, ld(y + i)));
  }
}

/* wanted holds counts[b] places (output plane * 64 + square) for each position, one after the other. */
EXPORT(run) void run(const Net *t, int batch, const float *planes, const int *counts, const int *wanted, float *scores) {
  const int n = t->n;
  reserve(n);
  while (batch > 0) {
    const int b = batch > MAXB ? MAXB : batch;
    float *x = act_a, *y = act_b;
    first(t, planes, x, b);
    for (int i = 0; i < t->blocks; i++) {
      conv3(&t->conv[2 * i], x, act_c, b, 1);
      conv3(&t->conv[2 * i + 1], act_c, y, b, 0);
      finish_block(&t->se[i], y, x, n, b);
      float *z = x; x = y; y = z;
    }
    conv3(&t->conv[2 * t->blocks], x, y, b, 1);
    for (int p = 0; p < b; p++) {
      const float *f = y + p * 64 * n;
      for (int i = *counts++; i > 0; i--, wanted++, scores++) {
        const int plane = *wanted >> 6, sq = *wanted & 63;
        const float *w = t->polw + plane * 9 * n;
        v4 a = dup(0);
        for (int k = 0; k < 9; k++, w += n) {
          const int yy = (sq >> 3) + k / 3 - 1, xx = (sq & 7) + k % 3 - 1;
          if ((yy | xx) & ~7) continue;
          const float *g = f + (yy * 8 + xx) * n;
          for (int c = 0; c < n; c += 4) a = madd(ld(g + c), ld(w + c), a);
        }
        *scores = wasm_f32x4_extract_lane(a, 0) + wasm_f32x4_extract_lane(a, 1) + wasm_f32x4_extract_lane(a, 2) + wasm_f32x4_extract_lane(a, 3) + t->polb[plane];
      }
    }
    planes += b * t->inputs * 64;
    batch -= b;
  }
}
