import {
  buildFragmentShader,
  frandTable,
  pixelizeCell,
  RANDOM_TRANSITIONS,
  VERTEX_SHADER,
} from "@opencut/transitions-gl";

import type { Canvas2DLike, TransitionDrawing } from "./compositor.js";

/*
 * Transition drawing with WebGL2: the two sides are painted on 2D surfaces, uploaded as
 * textures, and blended by the port of FFmpeg's xfade transition (@opencut/transitions-gl),
 * so the Preview shows the same pixels the export will.
 *
 * Without WebGL2, or when a shader fails to compile, `blend` returns null and the
 * compositor draws a dissolve instead.
 */

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

export interface WebGlTransitionOptions {
  /** Makes a canvas of a size; OffscreenCanvas or a detached <canvas>. */
  readonly createCanvas: (width: number, height: number) => AnyCanvas;
}

interface Program {
  readonly program: WebGLProgram;
  readonly uniforms: Readonly<Record<string, WebGLUniformLocation | null>>;
}

const UNIFORMS = ["uA", "uB", "uRand", "P", "uSize", "uAlpha", "uCell"] as const;

export function createWebGlTransitionDrawing(options: WebGlTransitionOptions): TransitionDrawing {
  const surfaces: ({ canvas: AnyCanvas; context: Canvas2DLike } | null)[] = [null, null];
  let output: AnyCanvas | null = null;
  let gl: WebGL2RenderingContext | null = null;
  let unavailable = false;
  const programs = new Map<string, Program | null>();
  let textures: { a: WebGLTexture; b: WebGLTexture; rand: WebGLTexture } | null = null;
  let randSize = "";

  function context(): WebGL2RenderingContext | null {
    if (gl !== null || unavailable) return gl;
    output = options.createCanvas(1, 1);
    const created = output.getContext("webgl2", {
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      antialias: false,
    }) as WebGL2RenderingContext | null;
    if (created === null) {
      unavailable = true;
      return null;
    }
    gl = created;
    const texture = () => {
      const made = created.createTexture();
      created.bindTexture(created.TEXTURE_2D, made);
      for (const name of [created.TEXTURE_MIN_FILTER, created.TEXTURE_MAG_FILTER]) {
        created.texParameteri(created.TEXTURE_2D, name, created.NEAREST);
      }
      for (const name of [created.TEXTURE_WRAP_S, created.TEXTURE_WRAP_T]) {
        created.texParameteri(created.TEXTURE_2D, name, created.CLAMP_TO_EDGE);
      }
      return made;
    };
    textures = { a: texture(), b: texture(), rand: texture() };
    return gl;
  }

  function program(target: WebGL2RenderingContext, xfade: string): Program | null {
    if (programs.has(xfade)) return programs.get(xfade) ?? null;
    const source = buildFragmentShader(xfade);
    const compile = (type: number, code: string) => {
      const shader = target.createShader(type);
      if (shader === null) return null;
      target.shaderSource(shader, code);
      target.compileShader(shader);
      return target.getShaderParameter(shader, target.COMPILE_STATUS) === true ? shader : null;
    };
    const vertex = compile(target.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = source === null ? null : compile(target.FRAGMENT_SHADER, source);
    const made = target.createProgram();
    let result: Program | null = null;
    if (vertex !== null && fragment !== null) {
      target.attachShader(made, vertex);
      target.attachShader(made, fragment);
      target.linkProgram(made);
      if (target.getProgramParameter(made, target.LINK_STATUS) === true) {
        result = {
          program: made,
          uniforms: Object.fromEntries(
            UNIFORMS.map((name) => [name, target.getUniformLocation(made, name)]),
          ),
        };
      }
    }
    programs.set(xfade, result);
    return result;
  }

  return {
    surface(slot, width, height) {
      let surface = surfaces[slot] ?? null;
      if (surface === null || surface.canvas.width !== width || surface.canvas.height !== height) {
        const canvas = options.createCanvas(width, height);
        const drawing = canvas.getContext("2d") as unknown as Canvas2DLike | null;
        if (drawing === null) throw new Error("A 2D canvas is not available.");
        surface = { canvas, context: drawing };
        surfaces[slot] = surface;
      }
      return { context: surface.context, image: surface.canvas };
    },

    blend({ xfade, ffmpegProgress, from, to, width, height, alpha }) {
      const target = context();
      if (target === null || textures === null || output === null) return null;
      const compiled = program(target, xfade);
      if (compiled === null) return null;
      if (output.width !== width || output.height !== height) {
        output.width = width;
        output.height = height;
      }
      const upload = (texture: WebGLTexture, unit: number, image: unknown) => {
        target.activeTexture(target.TEXTURE0 + unit);
        target.bindTexture(target.TEXTURE_2D, texture);
        target.texImage2D(
          target.TEXTURE_2D,
          0,
          target.RGBA8,
          target.RGBA,
          target.UNSIGNED_BYTE,
          image as TexImageSource,
        );
      };
      upload(textures.a, 0, from);
      upload(textures.b, 1, to);
      target.activeTexture(target.TEXTURE2);
      target.bindTexture(target.TEXTURE_2D, textures.rand);
      const size = `${String(width)}x${String(height)}`;
      if (RANDOM_TRANSITIONS.has(xfade) && randSize !== size) {
        target.texImage2D(
          target.TEXTURE_2D,
          0,
          target.R32F,
          width,
          height,
          0,
          target.RED,
          target.FLOAT,
          frandTable(width, height),
        );
        randSize = size;
      }
      const u = compiled.uniforms;
      target.useProgram(compiled.program);
      target.uniform1i(u["uA"] ?? null, 0);
      target.uniform1i(u["uB"] ?? null, 1);
      target.uniform1i(u["uRand"] ?? null, 2);
      const progress = Math.fround(ffmpegProgress);
      target.uniform1f(u["P"] ?? null, progress);
      target.uniform2i(u["uSize"] ?? null, width, height);
      target.uniform1i(u["uAlpha"] ?? null, alpha ? 1 : 0);
      target.uniform1f(u["uCell"] ?? null, pixelizeCell(progress, width, height));
      target.viewport(0, 0, width, height);
      target.drawArrays(target.TRIANGLES, 0, 3);
      return output;
    },
  };
}
