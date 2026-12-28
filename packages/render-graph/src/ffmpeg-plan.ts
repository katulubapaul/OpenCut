import { fileURLToPath } from "node:url";

import { assScript } from "./ass.js";
import type { RenderGraph, RenderNode, SourceNode, TrimNode } from "./graph.js";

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
}

/** Escapes a value for an option inside an FFmpeg filter graph (both escaping levels). */
export function escapeFilterValue(value: string): string {
  const level1 = value.replace(/[\\':]/g, "\\$&");
  return level1.replace(/[\\'[\],;]/g, "\\$&");
}

const secondsOf = (us: number) => (us / 1_000_000).toFixed(6);

export function buildFfmpegPlan(graph: RenderGraph, options: FfmpegPlanOptions): FfmpegRenderPlan {
  const byId = new Map<string, RenderNode>(graph.nodes.map((node) => [node.id, node]));
  const { preset } = graph;
  const fps = String(preset.fps);
  const inputs: FfmpegPlanInput[] = [];
  const inputIndex = new Map<string, number>();
  const filters: string[] = [];
  const scripts: { path: string; content: string }[] = [];
  const label = (id: string) => `[${id.replace(/[^A-Za-z0-9_]/g, "_")}]`;

  const trimOf = (id: string): { trim: TrimNode; source: SourceNode } => {
    const trim = byId.get(id);
    const source = trim?.type === "trim" ? byId.get(trim.input) : undefined;
    if (trim?.type !== "trim" || source?.type !== "source")
      throw new Error(`Render node ${id} is not a trimmed source.`);
    return { trim, source };
  };
  const inputFor = (trimId: string): number => {
    const existing = inputIndex.get(trimId);
    if (existing !== undefined) return existing;
    const { trim, source } = trimOf(trimId);
    const index = inputs.length;
    inputs.push({
      path: fileURLToPath(source.uri),
      options:
        source.mediaKind === "image"
          ? ["-loop", "1", "-framerate", fps, "-t", secondsOf(trim.timelineDurationUs)]
          : ["-ss", secondsOf(trim.sourceStartUs), "-t", secondsOf(trim.sourceDurationUs)],
    });
    inputIndex.set(trimId, index);
    return index;
  };

  let textBatch = 0;
  for (const node of graph.nodes) {
    switch (node.type) {
      case "source":
      case "trim":
        break;
      case "canvas":
        filters.push(
          `color=c=black:s=${String(node.width)}x${String(node.height)}:r=${String(node.fps)}:d=${secondsOf(node.durationUs)},format=rgba${label(node.id)}`,
        );
        break;
      case "place": {
        const { trim, source } = trimOf(node.input);
        const index = inputFor(node.input);
        const rate =
          source.mediaKind === "image" ? 1 : trim.timelineDurationUs / trim.sourceDurationUs;
        const overlay = graph.nodes.find(
          (item) => item.type === "overlay" && item.layer === node.id,
        );
        const startUs = overlay?.type === "overlay" ? overlay.startUs : 0;
        const radians = (node.rotationDeg * Math.PI) / 180;
        // After input seeking, decoders can return pre-roll with negative timestamps;
        // drop it so the Clip starts exactly at its source start.
        const chain = [
          ...(source.mediaKind === "image" ? [] : ["trim=start=0"]),
          `setpts=(PTS-STARTPTS)*${rate.toFixed(6)}+${secondsOf(startUs)}/TB`,
          `fps=${fps}`,
          `crop=${String(node.crop.width)}:${String(node.crop.height)}:${String(node.crop.x)}:${String(node.crop.y)}`,
          `scale=${String(node.width)}:${String(node.height)}:flags=bicubic`,
          "format=rgba",
          ...(node.rotationDeg === 0
            ? []
            : [
                `rotate=a=${radians.toFixed(6)}:ow=rotw(${radians.toFixed(6)}):oh=roth(${radians.toFixed(6)}):c=none`,
              ]),
        ];
        filters.push(`[${String(index)}:v]${chain.join(",")}${label(node.id)}`);
        break;
      }
      case "overlay": {
        const place = byId.get(node.layer);
        if (place?.type !== "place") throw new Error(`Overlay ${node.id} has no placed layer.`);
        filters.push(
          `${label(node.base)}${label(node.layer)}overlay=x=${place.centerX.toFixed(2)}-w/2:y=${place.centerY.toFixed(2)}-h/2:eof_action=pass:enable='gte(t,${secondsOf(node.startUs)})*lt(t,${secondsOf(node.endUs)})'${label(node.id)}`,
        );
        break;
      }
      case "text": {
        const path = options.scriptPath(textBatch);
        textBatch += 1;
        scripts.push({
          path,
          content: assScript({ width: preset.width, height: preset.height }, node.items),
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
            ...(Math.abs(rate - 1) < 1e-9 ? [] : [`atempo=${(1 / rate).toFixed(6)}`]),
            `asetpts=PTS-STARTPTS+${secondsOf(node.delayUs)}/TB`,
            `aresample=${String(preset.audio.sampleRate)}:async=1:first_pts=0`,
            "aformat=sample_fmts=fltp:channel_layouts=stereo",
            `volume=${node.gain.toFixed(6)}`,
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
          const sum =
            node.inputs.length === 1
              ? ""
              : `amix=inputs=${String(node.inputs.length)}:normalize=0:dropout_transition=0,`;
          filters.push(
            `${node.inputs.map(label).join("")}${sum}apad,atrim=duration=${duration},asetpts=PTS-STARTPTS${label(node.id)}`,
          );
        }
        break;
      }
      case "encode":
        filters.push(
          `${label(node.video)}format=${preset.video.pixelFormat},setsar=1${label("vout")}`,
        );
        break;
    }
  }
  const encode = byId.get(graph.outputNodeId);
  if (encode?.type !== "encode") throw new Error("The render graph has no encode step.");
  return {
    inputs,
    filterComplex: filters.join(";"),
    outputOptions: [
      "-map",
      label("vout"),
      "-map",
      label(encode.audio),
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
      "-c:a",
      preset.audio.encoder,
      "-b:a",
      `${String(preset.audio.bitrateKbps)}k`,
      "-ar",
      String(preset.audio.sampleRate),
      "-ac",
      String(preset.audio.channels),
      "-movflags",
      "+faststart",
      "-t",
      secondsOf(graph.durationUs),
      "-f",
      "mp4",
    ],
    scripts,
    outputPath: encode.outputPath,
  };
}
