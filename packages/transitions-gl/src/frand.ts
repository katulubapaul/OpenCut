/*
 * FFmpeg's frand() from libavfilter/vf_xfade.c, computed with 32-bit floats as C does.
 *
 * Copyright (c) 2020 Paul B Mahol (FFmpeg)
 * Copyright (c) OpenCut contributors (JavaScript port)
 * Licensed under the GNU Lesser General Public License, version 2.1 or later; see the
 * LICENSE file in this package.
 *
 *   static float frand(int x, int y) {
 *       const float r = sinf(x * 12.9898f + y * 78.233f) * 43758.545f;
 *       return r - floorf(r);
 *   }
 *
 * GPUs evaluate sin() of large arguments with little precision, so the shaders read
 * these values from a texture instead of computing them.
 */

const f32 = Math.fround;
const K1 = f32(12.9898);
const K2 = f32(78.233);
const K3 = f32(43758.545);

export function frand(x: number, y: number): number {
  const argument = f32(f32(f32(x) * K1) + f32(f32(y) * K2));
  const r = f32(f32(Math.sin(argument)) * K3);
  return f32(r - Math.floor(r));
}

/** frand for every pixel of a frame, row by row (y = 0 first), for an R32F texture. */
export function frandTable(width: number, height: number): Float32Array {
  const table = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) table[y * width + x] = frand(x, y);
  }
  return table;
}
