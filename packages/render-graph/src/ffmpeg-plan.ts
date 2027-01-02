import { fileURLToPath } from "node:url";

import { PREVIEW_CANVAS_SIZES, transitionProgress } from "@opencut/preview-engine";

import { assScript } from "./ass.js";

import {
  chromaKeyLuts,
  zoomViewAt,
  type ChromaKeyCoefficients,
  type ColorMatrix,
} from "@opencut/contracts";
import type {
  AudioDucking,
  PlaceNode,
  RenderGraph,
  RenderNode,
  TransitionNode,
  ZoomNode,
  TrimNode,
} from "./graph.js";

/*
 * Turns a validated render graph into one FFmpeg command: an input per Clip (seeked to
 * its source range), a filter graph that composes the canvas in graph order, and the
 * preset's encoder settings. Values that reach the filter graph are numbers the plan
 * formats itself, except caption script paths, which are escaped for both levels of
 * FFmpeg's filter syntax.
 */

export interface FfmpegPlanInput {
  readonly path: string;
  readonly options: readonly string[];
}

export interface FfmpegRenderPlan {
  readonly inputs: readonly FfmpegInputPlan[];
  readonly filterComplex: string;
  /** Options before the output path. */
  readonly outputOptions: readonly string[];
  /** ASS scripts the worker must write before running FFmpeg. */
  readonly scripts: readonly { readonly path: string; readonly content: string }[];
  readonly outputPath: string;
}

export type FfmpegInputPlan = FfmpegPlanInput;

export interface FfmpegPlanOptions {
  /** Where to write the caption script of text batch `index`. */
  readonly scriptPath: (index: number) => string;
  /** Extra font directory for libass. */
  readonly fontsDir?: string;
  /**
   * Where to write green screen lookup table `index` (`rgb` or `alpha`). Defaults to next
   * to the caption scripts.
   */
  readonly keyLutPath?: (index: number, table: "rgb" | "alpha") => string;
  /**
   * The file the Render Worker drew for a drawn node: a lossless video of the canvas, or a
   * single picture (`still`) when no frame changes. Required when the graph has drawn nodes.
   */
  readonly drawnInput?: (nodeId: string) => { readonly path: string; readonly still: boolean };
  /**
   * What to render: the finished video with sound (the default), only the picture as an
   * MPEG-TS part for joining (`video`), or only the sound as PCM WAV (`audio`).
   */
  readonly streams?: "both" | "video" | "audio";
  /** Where to write, instead of the graph's output path (for parts). */
  readonly outputPath?: string;
}

/** Escapes a value for an option inside an FFmpeg filter graph (both escaping levels). */
export function escapeFilterValue(value: string): string {
  const level1 = value.replace(/[\\':]/g, "\\$&");
  return level1.replace(/[\\'[\],;]/g, "\\$&");
}

/** Above this many inputs, each decoder gets a single thread. */
export const MANY_INPUTS = 12;

const secondsOf = (us: number) => (us / 1_000_000).toFixed(6);

/**
 * Tempo filters for a sound played `factor` times as fast, keeping its pitch. One
 * `atempo` goes from 0.5 to 100, so slower speeds are reached in steps of 0.5.
 */
export function atempoChain(factor: number): string[] {
  if (Math.abs(factor - 1) < 1e-9) return [];
  const steps: string[] = [];
  let rest = factor;
  while (rest < 0.5) {
    steps.push("atempo=0.5");
    rest /= 0.5;
  }
  if (Math.abs(rest - 1) >= 1e-9) steps.push(`atempo=${rest.toFixed(6)}`);
  return steps;
}

/**
 * A volume filter that lowers the sound under speech, evaluated on every audio frame:
 * 1 - (1 - level) * depth, where depth is 1 during a range and ramps over `fadeUs` on
 * each side. The ranges' fades never overlap (see speechRanges), so their sum is the
 * depth. `t` is Timeline time here, as the sound was placed by its timestamps.
 */
export function duckingVolume(ducking: AudioDucking): string {
  const s = (us: number) => (us / 1_000_000).toFixed(6);
  const terms = ducking.ranges.map((range) =>
    ducking.fadeUs === 0
      ? `between(t,${s(range.startUs)},${s(range.endUs)})`
      : `clip(min((t-${s(range.startUs - ducking.fadeUs)})/${s(ducking.fadeUs)},(${s(range.endUs + ducking.fadeUs)}-t)/${s(ducking.fadeUs)}),0,1)`,
  );
  return `volume=eval=frame:volume='1-${(1 - ducking.level).toFixed(6)}*(${terms.join("+")})'`;
}

/**
 * FFmpeg's colorchannelmixer with a colour matrix. Its alpha column (ra, ga, ba) adds the
 * offsets: the placed layer is opaque, so alpha is 1 there. Values are clamped once.
 */
export function colorMixer(matrix: ColorMatrix): string {
  const options = (["r", "g", "b"] as const).flatMap((out, row) =>
    (["r", "g", "b", "a"] as const).map(
      (input, column) => `${out}${input}=${(matrix[row]?.[column] ?? 0).toFixed(6)}`,
    ),
  );
  return `colorchannelmixer=${options.join(":")}`;
}

export function buildFfmpegPlan(graph: RenderGraph, options: FfmpegPlanOptions): FfmpegRenderPlan {
  const byId = new Map<string, RenderNode>(graph.nodes.map((node) => [node.id, node]));
  const { preset } = graph;
  const fps = String(preset.fps);
  const inputs: FfmpegPlanInput[] = [];
  const inputIndex = new Map<string, number>();
  const filters: string[] = [];
  const scripts: { path: string; content: string }[] = [];
  // Green screen tables, one pair per distinct setting, written with the scripts.
  const luts = new Map<string, { rgb: string; alpha: string }>();
  let keyCount = 0;
  const lutPath =
    options.keyLutPath ??
    ((index: number, table: "rgb" | "alpha") =>
      `${options.scriptPath(0).replace(/[^/\\]*$/, "")}key-${String(index)}-${table}.cube`);
  const keyLuts = (key: ChromaKeyCoefficients): { rgb: string; alpha: string } => {
    const signature = JSON.stringify(key);
    const existing = luts.get(signature);
    if (existing !== undefined) return existing;
    const paths = { rgb: lutPath(luts.size, "rgb"), alpha: lutPath(luts.size, "alpha") };
    const tables = chromaKeyLuts(key);
    scripts.push(
      { path: paths.rgb, content: tables.rgb },
      { path: paths.alpha, content: tables.alpha },
    );
    luts.set(signature, paths);
    return paths;
  };
  const label = (id: string) => `[${id.replace(/[^A-Za-z0-9_]/g, "_")}]`;

  /** A source as the plan reads it: a file, and whether it is one picture. */
  interface PlanSource {
    readonly path: string;
    readonly image: boolean;
    readonly drawn: boolean;
  }
  const trimOf = (id: string): { trim: TrimNode; source: PlanSource } => {
    const trim = byId.get(id);
    const source = trim?.type === "trim" ? byId.get(trim.input) : undefined;
    if (trim?.type === "trim" && source?.type === "source") {
      return {
        trim,
        source: {
          path: fileURLToPath(source.uri),
          image: source.mediaKind === "image",
          drawn: false,
        },
      };
    }
    if (trim?.type === "trim" && source?.type === "drawn") {
      const drawn = options.drawnInput?.(source.id);
      if (drawn === undefined) throw new Error(`The overlay ${source.id} was not drawn.`);
      return { trim, source: { path: drawn.path, image: drawn.still, drawn: true } };
    }
    throw new Error(`Render node ${id} is not a trimmed source.`);
  };
  const inputFor = (trimId: string): number => {
    const existing = inputIndex.get(trimId);
    if (existing !== undefined) return existing;
    const { trim, source } = trimOf(trimId);
    const index = inputs.length;
    inputs.push({
      path: source.path,
      options: source.image
        ? ["-loop", "1", "-framerate", fps, "-t", secondsOf(trim.timelineDurationUs)]
        : ["-ss", secondsOf(trim.sourceStartUs), "-t", secondsOf(trim.sourceDurationUs)],
    });
    inputIndex.set(trimId, index);
    return index;
  };

  /**
   * The filter chain that decodes, times, crops, scales, and rotates a placed layer, with
   * timestamps measured from Timeline time `originUs`.
   */
  const placeChain = (node: PlaceNode, originUs: number): string => {
    const { trim, source } = trimOf(node.input);
    const index = inputFor(node.input);
    const rate = source.image ? 1 : trim.timelineDurationUs / trim.sourceDurationUs;
    const offsetUs = trim.timelineStartUs - originUs;
    const radians = (node.rotationDeg * Math.PI) / 180;
    // After input seeking, decoders can return pre-roll with negative timestamps; drop it
    // so the Clip starts exactly at its source start.
    const timing = [
      ...(source.image ? [] : ["trim=start=0"]),
      `setpts=(PTS-STARTPTS)*${rate.toFixed(6)}${offsetUs < 0 ? "-" : "+"}${secondsOf(Math.abs(offsetUs))}/TB`,
      `fps=${fps}`,
    ];
    const color = node.color === undefined ? [] : [colorMixer(node.color)];
    const keyed = (chain: readonly string[], after: readonly string[]): string => {
      const key = node.key === undefined ? null : keyLuts(node.key);
      const head = `[${String(index)}:v]${chain.join(",")}`;
      if (key === null) return [head, ...after].join(",");
      // Green screen: the colour and the alpha looked up from the pixel's colour, the
      // alpha multiplied by the layer's own (drawn overlays are see-through around).
      const t = `k${String(keyCount++)}`;
      const lut = (path: string) => `lut3d=file=${escapeFilterValue(path)}:interp=tetrahedral`;
      return [
        `${head},split=3[${t}a][${t}b][${t}c]`,
        `[${t}a]format=rgb24,${lut(key.rgb)}[${t}rgb]`,
        `[${t}b]format=rgb24,${lut(key.alpha)},format=gray[${t}key]`,
        `[${t}c]alphaextract[${t}own]`,
        `[${t}key][${t}own]blend=all_mode=multiply[${t}alpha]`,
        `[${t}rgb][${t}alpha]alphamerge${["format=rgba", ...after].map((f) => `,${f}`).join("")}`,
      ].join(";");
    };
    // Drawn overlays are already the whole canvas, in place.
    if (source.drawn) return keyed([...timing, "format=rgba", ...color], []);
    const chain = [
      ...timing,
      `crop=${String(node.crop.width)}:${String(node.crop.height)}:${String(node.crop.x)}:${String(node.crop.y)}`,
      `scale=${String(node.width)}:${String(node.height)}:flags=bicubic`,
      "format=rgba",
      ...color,
    ];
    const after = [
      ...(node.opacity === undefined ? [] : [`colorchannelmixer=aa=${node.opacity.toFixed(6)}`]),
      ...(node.rotationDeg === 0
        ? []
        : [
            `rotate=a=${radians.toFixed(6)}:ow=rotw(${radians.toFixed(6)}):oh=roth(${radians.toFixed(6)}):c=none`,
          ]),
    ];
    return keyed(chain, after);
  };

  /**
   * Filters of Transition number `count`. Both sides are drawn over the background for
   * the frames in the Transition's window, then blended by xfade.
   *
   * xfade computes its progress from the outgoing frame's timestamp: 1 - (pts - start) /
   * duration, where start is the first frame's timestamp plus `offset`. With linear
   * easing one xfade covers the window, its offset placing the first frame where it lies
   * in the window. Other easings need a progress per frame, so each frame gets its own
   * one-frame xfade whose (negative) offset gives exactly that frame's eased progress, and
   * the frames are joined again. Timestamps are in microseconds there, so the progress
   * is exact to a microsecond, and are set back to the frame grid afterwards.
   */
  const transitionFilters = (node: TransitionNode, count: number): string[] => {
    const out: string[] = [];
    const firstFrame = Math.ceil((node.startUs * preset.fps) / 1_000_000);
    const frames = Math.ceil((node.endUs * preset.fps) / 1_000_000) - firstFrame;
    if (frames <= 0) {
      out.push(`${label(node.base)}null${label(node.id)}`);
      return out;
    }
    const originUs = (firstFrame * 1_000_000) / preset.fps;
    const durationUs = node.endUs - node.startUs;
    const tag = `T${String(count)}`;
    const background = node.background === "black" ? "black" : "black@0";
    const planes = node.background === "black" ? "gbrp" : "gbrap";
    for (const [name, place] of [
      ["a", node.from],
      ["b", node.to],
    ] as const) {
      const canvasChain = `color=c=${background}:s=${String(preset.width)}x${String(preset.height)}:r=${fps},trim=end_frame=${String(frames)},format=rgba`;
      const tail = `format=${planes},settb=AVTB[${tag}${name}]`;
      const layer = place === null ? undefined : byId.get(place);
      if (layer?.type !== "place") {
        out.push(`${canvasChain},${tail}`);
        continue;
      }
      out.push(
        `${canvasChain}[${tag}${name}c]`,
        `${placeChain(layer, originUs)}[${tag}${name}l]`,
        // format=auto keeps the side in RGB: overlay's default, yuv420, would halve its
        // colour resolution before the blend (the Preview blends full-resolution RGB).
        `[${tag}${name}c][${tag}${name}l]overlay=x=${layer.centerX.toFixed(2)}-w/2:y=${layer.centerY.toFixed(2)}-h/2:format=auto,${tail}`,
      );
    }
    const xfade = (a: string, b: string, offsetUs: number, output: string) =>
      `[${a}][${b}]xfade=transition=${node.xfade}:duration=${String(durationUs)}us:offset=${String(-offsetUs)}us[${output}]`;
    /** Eased progress, as Preview computes it, of frame `k` of the window. */
    const progress = (k: number) =>
      transitionProgress(
        node.easing,
        (originUs + (k * 1_000_000) / preset.fps - node.startUs) / durationUs,
      );
    const finish = `settb=1/${fps},setpts=N+${String(firstFrame)},format=rgba`;
    if (node.easing === "linear" || frames === 1) {
      out.push(xfade(`${tag}a`, `${tag}b`, Math.round(progress(0) * durationUs), `${tag}x`));
      out.push(`[${tag}x]${finish}[${tag}]`);
    } else {
      const each = Array.from({ length: frames }, (_, k) => k);
      out.push(
        `[${tag}a]split=${String(frames)}${each.map((k) => `[${tag}a${String(k)}]`).join("")}`,
      );
      out.push(
        `[${tag}b]split=${String(frames)}${each.map((k) => `[${tag}b${String(k)}]`).join("")}`,
      );
      for (const k of each) {
        const one = `trim=start_frame=${String(k)}:end_frame=${String(k + 1)}`;
        out.push(`[${tag}a${String(k)}]${one}[${tag}p${String(k)}]`);
        out.push(`[${tag}b${String(k)}]${one}[${tag}q${String(k)}]`);
        out.push(
          xfade(
            `${tag}p${String(k)}`,
            `${tag}q${String(k)}`,
            Math.round(progress(k) * durationUs),
            `${tag}x${String(k)}`,
          ),
        );
      }
      out.push(
        `${each.map((k) => `[${tag}x${String(k)}]`).join("")}concat=n=${String(frames)}:v=1:a=0,${finish}[${tag}]`,
      );
    }
    out.push(
      `${label(node.base)}[${tag}]overlay=x=0:y=0:eof_action=pass:enable='gte(t,${secondsOf(node.startUs)})*lt(t,${secondsOf(node.endUs)})'${label(node.id)}`,
    );
    return out;
  };

  /**
   * Filters of Zoom number `count`. Each frame of its window shows the part of the frame
   * below that `zoomViewAt` gives at that frame's time, cropped and scaled to the canvas.
   * Frames that show the same part (the hold between the ease in and out) share one crop;
   * the parts are joined in order and laid over the frame during the window, as a
   * Transition is.
   */
  const zoomFilters = (node: ZoomNode, count: number): string[] => {
    const { width: W, height: H } = preset;
    const firstFrame = Math.ceil((node.startUs * preset.fps) / 1_000_000);
    const endFrame = Math.ceil((node.endUs * preset.fps) / 1_000_000);
    if (endFrame <= firstFrame) return [`${label(node.base)}null${label(node.id)}`];
    const settings = {
      center: { x: node.centerX, y: node.centerY },
      scale: node.scale,
      rampUs: node.rampUs,
    };
    const durationUs = node.clipEndUs - node.clipStartUs;
    const segments: { from: number; to: number; crop: string }[] = [];
    for (let frame = firstFrame; frame < endFrame; frame += 1) {
      const atUs = (frame * 1_000_000) / preset.fps - node.clipStartUs;
      const view = zoomViewAt(settings, atUs, durationUs);
      const width = Math.min(W, Math.max(2, Math.round(view.width * W)));
      const height = Math.min(H, Math.max(2, Math.round(view.height * H)));
      const x = Math.min(W - width, Math.max(0, Math.round(view.x * W)));
      const y = Math.min(H - height, Math.max(0, Math.round(view.y * H)));
      const crop = `crop=${String(width)}:${String(height)}:${String(x)}:${String(y)}`;
      const last = segments.at(-1);
      if (last !== undefined && last.crop === crop) last.to = frame + 1;
      else segments.push({ from: frame, to: frame + 1, crop });
    }
    const tag = `Z${String(count)}`;
    const out = [
      `${label(node.base)}split=${String(segments.length + 1)}[${tag}m]${segments.map((_, index) => `[${tag}s${String(index)}]`).join("")}`,
    ];
    segments.forEach((segment, index) => {
      out.push(
        `[${tag}s${String(index)}]trim=start_frame=${String(segment.from)}:end_frame=${String(segment.to)},${segment.crop},scale=${String(W)}:${String(H)}:flags=bicubic,setsar=1[${tag}c${String(index)}]`,
      );
    });
    // One part needs no join; several are joined in order.
    const parts = segments.map((_, index) => `[${tag}c${String(index)}]`).join("");
    const join =
      segments.length === 1 ? parts : `${parts}concat=n=${String(segments.length)}:v=1:a=0,`;
    out.push(`${join}settb=1/${fps},setpts=N+${String(firstFrame)},format=rgba[${tag}]`);
    out.push(
      `[${tag}m][${tag}]overlay=x=0:y=0:eof_action=pass:enable='gte(t,${secondsOf(node.startUs)})*lt(t,${secondsOf(node.endUs)})'${label(node.id)}`,
    );
    return out;
  };

  const sides = new Set(
    graph.nodes.flatMap((node) =>
      node.type === "transition"
        ? [node.from, node.to].filter((id): id is string => id !== null)
        : [],
    ),
  );
  let transitionCount = 0;
  let zoomCount = 0;
  let textBatch = 0;
  const output = byId.get(graph.outputNodeId);
  const still = output?.type === "encode" ? output.still : undefined;
  // A still has no sound: only its picture is drawn.
  const streams = still === undefined ? (options.streams ?? "both") : "video";
  const pictureNodes: ReadonlySet<RenderNode["type"]> = new Set([
    "canvas",
    "place",
    "overlay",
    "transition",
    "text",
    "blur",
    "zoom",
  ]);
  for (const node of graph.nodes) {
    if (streams === "video" && (node.type === "audio" || node.type === "mix")) continue;
    if (streams === "audio" && (pictureNodes.has(node.type) || node.type === "encode")) continue;
    switch (node.type) {
      case "source":
      case "drawn":
      case "trim":
        break;
      case "canvas":
        filters.push(
          `color=c=black:s=${String(node.width)}x${String(node.height)}:r=${String(node.fps)}:d=${secondsOf(node.durationUs)},format=rgba${label(node.id)}`,
        );
        break;
      case "place":
        // Transition sides are drawn with their Transition.
        if (!sides.has(node.id)) filters.push(`${placeChain(node, 0)}${label(node.id)}`);
        break;
      case "overlay": {
        const place = byId.get(node.layer);
        if (place?.type !== "place") throw new Error(`Overlay ${node.id} has no placed layer.`);
        filters.push(
          `${label(node.base)}${label(node.layer)}overlay=x=${place.centerX.toFixed(2)}-w/2:y=${place.centerY.toFixed(2)}-h/2:eof_action=pass:enable='gte(t,${secondsOf(node.startUs)})*lt(t,${secondsOf(node.endUs)})'${label(node.id)}`,
        );
        break;
      }
      case "blur": {
        // Blur the region with its padding, keep the region, and lay it over the frame.
        const { padding: pad } = node;
        const split = `${node.id}_split`;
        const region = [
          `crop=${String(node.width + pad.left + pad.right)}:${String(node.height + pad.top + pad.bottom)}:${String(node.x - pad.left)}:${String(node.y - pad.top)}`,
          `gblur=sigma=${node.sigma.toFixed(3)}`,
          `crop=${String(node.width)}:${String(node.height)}:${String(pad.left)}:${String(pad.top)}`,
          ...(node.shape === "ellipse"
            ? [
                "format=rgba",
                "geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='255*lte(pow((X+0.5-W/2)/(W/2),2)+pow((Y+0.5-H/2)/(H/2),2),1)'",
              ]
            : []),
        ].join(",");
        filters.push(
          `${label(node.base)}split=2${label(`${split}_a`)}${label(`${split}_b`)}`,
          `${label(`${split}_b`)}${region}${label(`${split}_blurred`)}`,
          `${label(`${split}_a`)}${label(`${split}_blurred`)}overlay=x=${String(node.x)}:y=${String(node.y)}:enable='gte(t,${secondsOf(node.startUs)})*lt(t,${secondsOf(node.endUs)})'${label(node.id)}`,
        );
        break;
      }
      case "zoom":
        filters.push(...zoomFilters(node, zoomCount));
        zoomCount += 1;
        break;
      case "transition":
        filters.push(...transitionFilters(node, transitionCount));
        transitionCount += 1;
        break;
      case "text": {
        const path = options.scriptPath(textBatch);
        textBatch += 1;
        scripts.push({
          path,
          // Laid out on the Timeline's canvas (1920x1080 or 1080x1920); libass scales it to
          // the output, so captions keep their size in a 4K export.
          content: assScript(PREVIEW_CANVAS_SIZES[preset.aspectRatio], node.items),
        });
        const fonts =
          options.fontsDir === undefined ? "" : `:fontsdir=${escapeFilterValue(options.fontsDir)}`;
        filters.push(
          `${label(node.base)}ass=filename=${escapeFilterValue(path)}${fonts}${label(node.id)}`,
        );
        break;
      }
      case "audio": {
        const { trim } = trimOf(node.input);
        const index = inputFor(node.input);
        const rate = trim.timelineDurationUs / trim.sourceDurationUs;
        // The sound is placed by timestamp and the gap before it is filled with silence
        // from time 0 (`first_pts=0`); adelay with padding and trimming drifted.
        filters.push(
          `[${String(index)}:a]${[
            "atrim=start=0",
            ...atempoChain(1 / rate),
            `asetpts=PTS-STARTPTS+${secondsOf(node.delayUs)}/TB`,
            `aresample=${String(preset.audio.sampleRate)}:async=1:first_pts=0`,
            "aformat=sample_fmts=fltp:channel_layouts=stereo",
            ...node.fades.map(
              (fade) =>
                `afade=t=${fade.type}:st=${String(fade.startUs)}us:d=${String(fade.durationUs)}us:curve=tri`,
            ),
            `volume=${node.gain.toFixed(6)}`,
            ...(node.ducking === undefined ? [] : [duckingVolume(node.ducking)]),
          ].join(",")}${label(node.id)}`,
        );
        break;
      }
      case "mix": {
        const duration = secondsOf(node.durationUs);
        if (node.inputs.length === 0) {
          filters.push(
            `anullsrc=r=${String(preset.audio.sampleRate)}:cl=stereo,atrim=duration=${duration}${label(node.id)}`,
          );
        } else {
          // amix in FFmpeg 7.0 can lose its output timestamps when an input ends before
          // the others, after which apad and atrim never end; the mix is continuous from
          // time 0, so its timestamps are counted from its samples instead.
          const sum =
            node.inputs.length === 1
              ? ""
              : `amix=inputs=${String(node.inputs.length)}:normalize=0:dropout_transition=0,asetpts=N/SR/TB,`;
          filters.push(
            `${node.inputs.map(label).join("")}${sum}apad,atrim=duration=${duration},asetpts=PTS-STARTPTS${label(node.id)}`,
          );
        }
        break;
      }
      case "encode":
        filters.push(
          still === undefined
            ? `${label(node.video)}format=${preset.video.pixelFormat},setsar=1${label("vout")}`
            : // The one frame, in full-resolution RGB: a picture is not chroma-subsampled.
              `${label(node.video)}trim=start_frame=${String(Math.round((still.atUs * preset.fps) / 1_000_000))}:end_frame=${String(Math.round((still.atUs * preset.fps) / 1_000_000) + 1)},format=rgb24,setsar=1${label("vout")}`,
        );
        break;
    }
  }
  const encode = byId.get(graph.outputNodeId);
  if (encode?.type !== "encode") throw new Error("The render graph has no encode step.");
  // Every input has its own decoder, and FFmpeg gives each one a thread per core by
  // default. With many Clips and Transitions that means thousands of threads and their
  // frame buffers (15 GB for 58 Transitions at 1080p), so long Timelines decode each
  // input on one thread; the inputs still run in parallel with each other.
  const decodeThreads =
    inputs.length > MANY_INPUTS
      ? inputs.map((input) => ({ ...input, options: ["-threads", "1", ...input.options] }))
      : inputs;
  const videoOptions = [
    "-c:v",
    preset.video.encoder,
    "-preset",
    preset.video.speed,
    "-crf",
    String(preset.video.crf),
    "-profile:v",
    preset.video.profile,
    "-pix_fmt",
    preset.video.pixelFormat,
    "-maxrate",
    `${String(preset.video.maxBitrateKbps)}k`,
    "-bufsize",
    `${String(preset.video.maxBitrateKbps * 2)}k`,
    "-r",
    fps,
  ];
  const audioOptions = [
    "-c:a",
    preset.audio.encoder,
    "-b:a",
    `${String(preset.audio.bitrateKbps)}k`,
    "-ar",
    String(preset.audio.sampleRate),
    "-ac",
    String(preset.audio.channels),
  ];
  const duration = ["-t", secondsOf(graph.durationUs)];
  const outputOptions =
    still !== undefined
      ? ["-map", label("vout"), "-frames:v", "1", "-c:v", "png", "-update", "1", "-f", "image2"]
      : streams === "video"
        ? ["-map", label("vout"), ...videoOptions, "-an", ...duration, "-f", "mpegts"]
        : streams === "audio"
          ? [
              ...["-map", label(encode.audio), "-c:a", "pcm_s16le"],
              ...["-ar", String(preset.audio.sampleRate), "-ac", String(preset.audio.channels)],
              ...duration,
              ...["-f", "wav"],
            ]
          : [
              ...["-map", label("vout"), "-map", label(encode.audio)],
              ...videoOptions,
              ...audioOptions,
              ...["-movflags", "+faststart", ...duration, "-f", "mp4"],
            ];
  return {
    inputs: decodeThreads,
    filterComplex: filters.join(";"),
    outputOptions,
    scripts,
    outputPath: options.outputPath ?? encode.outputPath,
  };
}

/** Encoder options of the finished file's sound, for joining parts. */
export function audioEncodeOptions(graph: RenderGraph): string[] {
  const { audio } = graph.preset;
  return [
    ...["-c:a", audio.encoder, "-b:a", `${String(audio.bitrateKbps)}k`],
    ...["-ar", String(audio.sampleRate), "-ac", String(audio.channels)],
  ];
}
