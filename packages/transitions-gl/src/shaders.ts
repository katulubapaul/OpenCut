/*
 * WebGL2 ports of FFmpeg's xfade transitions.
 *
 * Copyright (c) 2020 Paul B Mahol (FFmpeg, libavfilter/vf_xfade.c)
 * Copyright (c) OpenCut contributors (GLSL port)
 *
 * This library is free software; you can redistribute it and/or modify it under the
 * terms of the GNU Lesser General Public License as published by the Free Software
 * Foundation; either version 2.1 of the License, or (at your option) any later version.
 * It is distributed WITHOUT ANY WARRANTY; see the LICENSE file in this package.
 *
 * Conventions, matching vf_xfade.c on 8-bit RGB(A) planes (gbrp / gbrap):
 * - `P` is FFmpeg's progress: 1 when the transition starts (showing A, the outgoing
 *   picture) and 0 when it ends (showing B).
 * - `x`, `y` are integer pixel coordinates with y = 0 at the top; W, H the frame size.
 * - Pixel values are 0..255; `mixf(a, b, m)` is FFmpeg's `a * m + b * (1 - m)`.
 * - Results are truncated to integers, as storing a float in a uint8 does.
 */

/** Shared declarations of every transition shader. */
export const PRELUDE = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uA;
uniform sampler2D uB;
uniform sampler2D uRand;
uniform float P;
uniform ivec2 uSize;
uniform bool uAlpha;
uniform float uCell;
out vec4 fragColor;
int W;
int H;
const float PI = 3.14159265358979323846;
const vec4 BLACK = vec4(0.0, 0.0, 0.0, 255.0);
const vec4 WHITE = vec4(255.0);
vec4 A(int x, int y) { return texelFetch(uA, clamp(ivec2(x, y), ivec2(0), uSize - 1), 0) * 255.0; }
vec4 B(int x, int y) { return texelFetch(uB, clamp(ivec2(x, y), ivec2(0), uSize - 1), 0) * 255.0; }
float R(int x, int y) { return texelFetch(uRand, clamp(ivec2(x, y), ivec2(0), uSize - 1), 0).r; }
vec4 mixf(vec4 a, vec4 b, float m) { return a * m + b * (1.0 - m); }
vec4 mixf(vec4 a, vec4 b, vec4 m) { return a * m + b * (1.0 - m); }
float ss(float e0, float e1, float v) {
  float t = clamp((v - e0) / (e1 - e0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
float hyp(float a, float b) { return sqrt(a * a + b * b); }
/** floor(v / size) as exact IEEE division gives it; GPU division may be off by an ulp. */
float cell(float v, float size) {
  float q = floor(v / size);
  if ((q + 1.0) * size <= v) q += 1.0;
  else if (q * size > v) q -= 1.0;
  return q;
}
/** C's (v % m) + m * (v < 0) for |v| <= m, as the slide transitions use it. */
int wrapc(int v, int m) {
  int r = v >= 0 ? v - (v / m) * m : -((-v) - ((-v) / m) * m);
  return r + (v < 0 ? m : 0);
}
vec4 xf(int x, int y);
void main() {
  W = uSize.x;
  H = uSize.y;
  int x = int(gl_FragCoord.x);
  int y = uSize.y - 1 - int(gl_FragCoord.y);
  fragColor = floor(clamp(xf(x, y), 0.0, 255.0) + 1e-3) / 255.0;
}
`;

const body = (code: string) => `vec4 xf(int x, int y) {\n${code}\n}\n`;

const smoothMix = (smooth: string, from: "a" | "b" = "b") =>
  body(`  float smooth_ = ${smooth};
  return ${from === "b" ? "mixf(B(x, y), A(x, y), ss(0.0, 1.0, smooth_))" : "mixf(A(x, y), B(x, y), ss(0.0, 1.0, smooth_))"};`);

const fadeThrough = (bg: string) =>
  body(`  const float phase = 0.2;
  vec4 a = A(x, y);
  vec4 b = B(x, y);
  return mixf(mixf(a, ${bg}, ss(1.0 - phase, 1.0, P)), mixf(${bg}, b, ss(phase, 1.0, P)), P);`);

const slideH = (sign: string, pick: "slide" | "cover" | "reveal") =>
  body(`  int z = int((${sign}P) * float(W));
  int zx = z + x;
  int zz = wrapc(zx, W);
  bool inside = zx >= 0 && zx < W;
  return ${
    pick === "slide"
      ? "inside ? B(zz, y) : A(zz, y)"
      : pick === "cover"
        ? "inside ? B(zz, y) : A(x, y)"
        : "inside ? B(x, y) : A(zz, y)"
  };`);

const slideV = (sign: string, pick: "slide" | "cover" | "reveal") =>
  body(`  int z = int((${sign}P) * float(H));
  int zy = z + y;
  int zz = wrapc(zy, H);
  bool inside = zy >= 0 && zy < H;
  return ${
    pick === "slide"
      ? "inside ? B(x, zz) : A(x, zz)"
      : pick === "cover"
        ? "inside ? B(x, zz) : A(x, y)"
        : "inside ? B(x, y) : A(x, zz)"
  };`);

const slice = (coordinate: string) =>
  body(`  float c = ${coordinate};
  float smooth_ = ss(-0.5, 0.0, c - P * 1.5);
  float s = smooth_ <= fract(10.0 * c) ? 0.0 : 1.0;
  return mixf(B(x, y), A(x, y), s);`);

const wind = (random: string, coordinate: string) =>
  body(`  float r = ${random};
  float f = ${coordinate};
  return mixf(B(x, y), A(x, y), ss(0.0, -0.2, f * (1.0 - 0.2) + 0.2 * r - (1.0 - P) * (1.0 + 0.2)));`);

const fadeCurve = (curve: string) =>
  body(`  vec4 a = A(x, y);
  vec4 b = B(x, y);
  vec4 d = abs(a - b) / 255.0;
  return mixf(a, b, pow(vec4(P), 1.0 + log(${curve})));`);

/** Body of every xfade transition, by its FFmpeg name. */
export const XFADE_SHADERS: Readonly<Record<string, string>> = {
  fade: body("  return mixf(A(x, y), B(x, y), P);"),
  wipeleft: body("  int z = int(float(W) * P);\n  return x > z ? B(x, y) : A(x, y);"),
  wiperight: body("  int z = int(float(W) * (1.0 - P));\n  return x > z ? A(x, y) : B(x, y);"),
  wipeup: body("  int z = int(float(H) * P);\n  return y > z ? B(x, y) : A(x, y);"),
  wipedown: body("  int z = int(float(H) * (1.0 - P));\n  return y > z ? A(x, y) : B(x, y);"),
  slideleft: slideH("-", "slide"),
  slideright: slideH("", "slide"),
  slideup: slideV("-", "slide"),
  slidedown: slideV("", "slide"),
  coverleft: slideH("-", "cover"),
  coverright: slideH("", "cover"),
  coverup: slideV("-", "cover"),
  coverdown: slideV("", "cover"),
  revealleft: slideH("-", "reveal"),
  revealright: slideH("", "reveal"),
  revealup: slideV("-", "reveal"),
  revealdown: slideV("", "reveal"),
  circlecrop: body(`  float z = pow(2.0 * abs(P - 0.5), 3.0) * hyp(float(W / 2), float(H / 2));
  float dist = hyp(float(x - W / 2), float(y - H / 2));
  vec4 v = P < 0.5 ? B(x, y) : A(x, y);
  return z < dist ? BLACK : v;`),
  rectcrop: body(`  int zh = int(abs(P - 0.5) * float(H));
  int zw = int(abs(P - 0.5) * float(W));
  bool inside = abs(x - W / 2) < zw && abs(y - H / 2) < zh;
  vec4 v = P < 0.5 ? B(x, y) : A(x, y);
  return inside ? v : BLACK;`),
  distance: body(`  vec4 a = A(x, y);
  vec4 b = B(x, y);
  vec4 d = a / 255.0 - b / 255.0;
  float s = d.r * d.r + d.g * d.g + d.b * d.b + (uAlpha ? d.a * d.a : 0.0);
  float near_ = sqrt(s) <= P ? 1.0 : 0.0;
  return mixf(mixf(a, b, near_), b, P);`),
  fadeblack: fadeThrough("BLACK"),
  fadewhite: fadeThrough("WHITE"),
  fadegrays: body(`  const float phase = 0.2;
  vec4 a = A(x, y);
  vec4 b = B(x, y);
  vec4 ga = vec4(vec3(floor((a.r + a.g + a.b) / 3.0)), a.a);
  vec4 gb = vec4(vec3(floor((b.r + b.g + b.b) / 3.0)), b.a);
  return mixf(mixf(a, ga, ss(1.0 - phase, 1.0, P)), mixf(gb, b, ss(phase, 1.0, P)), P);`),
  radial: smoothMix("atan(float(x - W / 2), float(y - H / 2)) - (P - 0.5) * (PI * 2.5)"),
  smoothleft: smoothMix("1.0 + float(x) / float(W) - P * 2.0"),
  smoothright: smoothMix("1.0 + float(W - 1 - x) / float(W) - P * 2.0"),
  smoothup: smoothMix("1.0 + float(y) / float(H) - P * 2.0"),
  smoothdown: smoothMix("1.0 + float(H - 1 - y) / float(H) - P * 2.0"),
  circleopen: smoothMix(
    "hyp(float(x - W / 2), float(y - H / 2)) / hyp(float(W / 2), float(H / 2)) + (P - 0.5) * 3.0",
    "a",
  ),
  circleclose: smoothMix(
    "hyp(float(x - W / 2), float(y - H / 2)) / hyp(float(W / 2), float(H / 2)) + (1.0 - P - 0.5) * 3.0",
  ),
  vertopen: smoothMix("2.0 - abs((float(x) - float(W / 2)) / float(W / 2)) - P * 2.0"),
  vertclose: smoothMix("1.0 + abs((float(x) - float(W / 2)) / float(W / 2)) - P * 2.0"),
  horzopen: smoothMix("2.0 - abs((float(y) - float(H / 2)) / float(H / 2)) - P * 2.0"),
  horzclose: smoothMix("1.0 + abs((float(y) - float(H / 2)) / float(H / 2)) - P * 2.0"),
  dissolve: body(`  float smooth_ = R(x, y) * 2.0 + P * 2.0 - 1.5;
  return smooth_ >= 0.5 ? A(x, y) : B(x, y);`),
  pixelize:
    body(`  // Block size, computed on the CPU in 32-bit floats (see pixelizeCell): GPU compilers
  // reorder the constant arithmetic, which moves block edges by one pixel.
  float sq = uCell;
  float dist = sq;
  int sx = dist > 0.0 ? int(min((cell(float(x), sq) + 0.5) * sq, float(W - 1))) : x;
  int sy = dist > 0.0 ? int(min((cell(float(y), sq) + 0.5) * sq, float(H - 1))) : y;
  return mixf(A(sx, sy), B(sx, sy), P);`),
  diagtl: smoothMix("1.0 + float(x) / float(W) * float(y) / float(H) - P * 2.0"),
  diagtr: smoothMix("1.0 + float(W - 1 - x) / float(W) * float(y) / float(H) - P * 2.0"),
  diagbl: smoothMix("1.0 + float(x) / float(W) * float(H - 1 - y) / float(H) - P * 2.0"),
  diagbr: smoothMix("1.0 + float(W - 1 - x) / float(W) * float(H - 1 - y) / float(H) - P * 2.0"),
  hlslice: slice("float(x) / float(W)"),
  hrslice: slice("float(W - 1 - x) / float(W)"),
  vuslice: slice("float(y) / float(H)"),
  vdslice: slice("float(H - 1 - y) / float(H)"),
  hblur: body(`  float prog = P <= 0.5 ? P * 2.0 : (1.0 - P) * 2.0;
  int size = 1 + int(float(W / 2) * prog);
  int count = min(size, W - x);
  int samples = min(count, 64);
  vec4 s0 = vec4(0.0);
  vec4 s1 = vec4(0.0);
  for (int i = 0; i < 64; i++) {
    if (i >= samples) break;
    int sx = x + (samples == count ? i : int(float(i) * float(count) / float(samples)));
    s0 += A(sx, y);
    s1 += B(sx, y);
  }
  return mixf(s0 / float(samples), s1 / float(samples), P);`),
  wipetl: body(`  int zw = int(float(W) * P);
  int zh = int(float(H) * P);
  return y <= zh && x <= zw ? A(x, y) : B(x, y);`),
  wipetr: body(`  int zw = int(float(W) * (1.0 - P));
  int zh = int(float(H) * P);
  return y <= zh && x > zw ? A(x, y) : B(x, y);`),
  wipebl: body(`  int zw = int(float(W) * P);
  int zh = int(float(H) * (1.0 - P));
  return y > zh && x <= zw ? A(x, y) : B(x, y);`),
  wipebr: body(`  int zw = int(float(W) * (1.0 - P));
  int zh = int(float(H) * (1.0 - P));
  return y > zh && x > zw ? A(x, y) : B(x, y);`),
  squeezeh: body(`  float z = 0.5 + (float(y) / float(H) - 0.5) / P;
  if (z < 0.0 || z > 1.0) return B(x, y);
  return A(x, int(roundEven(z * (float(H) - 1.0))));`),
  squeezev: body(`  float z = 0.5 + (float(x) / float(W) - 0.5) / P;
  if (z < 0.0 || z > 1.0) return B(x, y);
  return A(int(roundEven(z * (float(W) - 1.0))), y);`),
  zoomin: body(`  float zf = ss(0.5, 1.0, P);
  float u = 0.5 + (float(x) / float(W) - 0.5) * zf;
  float v = 0.5 + (float(y) / float(H) - 0.5) * zf;
  vec4 zv = A(int(ceil(u * float(W - 1))), int(ceil(v * float(H - 1))));
  return mixf(zv, B(x, y), ss(0.0, 0.5, P));`),
  fadefast: fadeCurve("1.0 + d"),
  fadeslow: fadeCurve("2.0 - d"),
  hlwind: wind("R(0, y)", "1.0 - float(x) / float(W)"),
  hrwind: wind("R(0, y)", "float(x) / float(W)"),
  vuwind: wind("R(x, 0)", "1.0 - float(y) / float(H)"),
  vdwind: wind("R(x, 0)", "float(y) / float(H)"),
};

/** Transitions that read the random table (`uRand`). */
export const RANDOM_TRANSITIONS: ReadonlySet<string> = new Set([
  "dissolve",
  "hlwind",
  "hrwind",
  "vuwind",
  "vdwind",
]);

/** The complete fragment shader for an xfade transition, or null for unknown names. */
export function buildFragmentShader(xfade: string): string | null {
  const code = XFADE_SHADERS[xfade];
  return code === undefined ? null : PRELUDE + code;
}

/** A full-screen triangle; the fragment shader does all the work. */
export const VERTEX_SHADER = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

/** The pixelize block size FFmpeg uses at progress `progress`, in 32-bit floats. */
export function pixelizeCell(progress: number, width: number, height: number): number {
  const f32 = Math.fround;
  const p = f32(progress);
  const d = Math.min(p, f32(1 - p));
  const dist = f32(Math.ceil(f32(d * 50)) / 50);
  return f32(f32(f32(f32(2 * dist) * Math.min(width, height))) / 20);
}
