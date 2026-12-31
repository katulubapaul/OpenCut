import { extname, isAbsolute, relative, resolve, sep } from "node:path";

import { TRANSITION_KINDS } from "@opencut/transitions";

import { RENDER_GRAPH_ISSUE_CODES as CODES, type RenderGraphIssue } from "./errors.js";
import { nodeInputs, type RenderGraph, type RenderNode } from "./graph.js";
import {
  MAX_DIMENSION,
  SUPPORTED_AUDIO_ENCODERS,
  SUPPORTED_FPS,
  SUPPORTED_VIDEO_ENCODERS,
} from "./presets.js";

/*
 * Structural and safety checks on a render graph, run after compilation and again by the
 * Render Worker before it starts FFmpeg. A graph is usable only when every node ID is
 * unique, every input exists, there is no cycle, exactly one encode node is the output,
 * dimensions and frame rate are valid for H.264 in yuv420p, the encoders are the
 * supported ones, and the output is an .mp4 (a .png for a still) inside the render
 * directory.
 */

/** FFmpeg's longest xfade duration (the filter's limit). */
export const MAX_TRANSITION_US = 60_000_000;

const XFADE_NAMES: ReadonlySet<string> = new Set(TRANSITION_KINDS.map((kind) => kind.xfade));

export interface ValidateRenderGraphOptions {
  /** Absolute directory every output must be inside. */
  readonly renderRoot: string;
}

function validDimension(value: number): boolean {
  return Number.isInteger(value) && value >= 2 && value <= MAX_DIMENSION && value % 2 === 0;
}

export function isInsideDirectory(root: string, path: string): boolean {
  if (!isAbsolute(root) || !isAbsolute(path) || path.includes("\0")) return false;
  const rel = relative(resolve(root), resolve(path));
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

export function validateRenderGraph(
  graph: RenderGraph,
  options: ValidateRenderGraphOptions,
): RenderGraphIssue[] {
  const issues: RenderGraphIssue[] = [];
  const byId = new Map<string, RenderNode>();
  for (const node of graph.nodes) {
    if (byId.has(node.id)) {
      issues.push({
        code: CODES.duplicateNode,
        nodeId: node.id,
        message: `The render graph has two nodes named ${node.id}.`,
      });
    }
    byId.set(node.id, node);
  }
  for (const node of graph.nodes) {
    for (const input of nodeInputs(node)) {
      if (!byId.has(input)) {
        issues.push({
          code: CODES.danglingInput,
          nodeId: node.id,
          message: `Render node ${node.id} reads ${input}, which does not exist.`,
        });
      }
    }
  }

  // Depth-first search for a cycle, independent of node order.
  const state = new Map<string, "visiting" | "done">();
  let cycleAt: string | null = null;
  const visit = (id: string): void => {
    if (cycleAt !== null) return;
    const seen = state.get(id);
    if (seen === "done") return;
    if (seen === "visiting") {
      cycleAt = id;
      return;
    }
    state.set(id, "visiting");
    const node = byId.get(id);
    for (const input of node === undefined ? [] : nodeInputs(node)) visit(input);
    state.set(id, "done");
  };
  for (const node of graph.nodes) visit(node.id);
  if (cycleAt !== null) {
    issues.push({
      code: CODES.cycle,
      nodeId: cycleAt,
      message: `The render graph has a cycle through ${String(cycleAt)}.`,
    });
  }

  const encodes = graph.nodes.filter((node) => node.type === "encode");
  const output = byId.get(graph.outputNodeId);
  if (encodes.length !== 1 || output?.type !== "encode") {
    issues.push({
      code: CODES.outputCount,
      message: "The render graph must end in exactly one encode step.",
    });
  }

  const { preset } = graph;
  if (!validDimension(preset.width) || !validDimension(preset.height)) {
    issues.push({
      code: CODES.dimensions,
      message: `The output size ${String(preset.width)} x ${String(preset.height)} is not valid. Use even sizes up to ${String(MAX_DIMENSION)} pixels.`,
    });
  }
  for (const node of graph.nodes) {
    if (
      node.type === "canvas" &&
      (node.width !== preset.width ||
        node.height !== preset.height ||
        !validDimension(node.width) ||
        !validDimension(node.height))
    ) {
      issues.push({
        code: CODES.dimensions,
        nodeId: node.id,
        message: "The canvas size does not match the export size.",
      });
    }
    if (
      node.type === "place" &&
      (!Number.isFinite(node.width) ||
        !Number.isFinite(node.height) ||
        node.width < 1 ||
        node.height < 1 ||
        node.width > 4 * MAX_DIMENSION ||
        node.height > 4 * MAX_DIMENSION)
    ) {
      issues.push({
        code: CODES.dimensions,
        nodeId: node.id,
        message: `A layer would be ${String(node.width)} x ${String(node.height)} pixels; scale it down before exporting.`,
      });
    }
  }
  for (const node of graph.nodes) {
    if (node.type !== "transition") continue;
    const durationUs = node.endUs - node.startUs;
    if (!XFADE_NAMES.has(node.xfade) || durationUs <= 0 || durationUs > MAX_TRANSITION_US) {
      issues.push({
        code: CODES.transition,
        nodeId: node.id,
        message: XFADE_NAMES.has(node.xfade)
          ? "A transition must last more than 0 and at most 60 seconds."
          : "A transition uses an effect OpenCut does not know.",
      });
    }
    for (const side of [node.from, node.to]) {
      if (side !== null && byId.get(side)?.type !== "place") {
        issues.push({
          code: CODES.transition,
          nodeId: node.id,
          message: `Transition ${node.id} must blend placed layers.`,
        });
      }
    }
  }
  if (!SUPPORTED_FPS.has(preset.fps)) {
    issues.push({
      code: CODES.frameRate,
      message: `${String(preset.fps)} frames per second is not supported.`,
    });
  }
  if (graph.durationUs <= 0) {
    issues.push({
      code: CODES.emptyTimeline,
      message: "The timeline is empty, so there is nothing to export.",
    });
  }
  if (
    !SUPPORTED_VIDEO_ENCODERS.has(preset.video.encoder) ||
    !SUPPORTED_AUDIO_ENCODERS.has(preset.audio.encoder)
  ) {
    issues.push({
      code: CODES.encoder,
      message: "The export uses an encoder OpenCut does not support.",
    });
  }
  if (output?.type === "encode") {
    const extension = output.still === undefined ? ".mp4" : ".png";
    if (
      !isAbsolute(options.renderRoot) ||
      !isInsideDirectory(options.renderRoot, output.outputPath) ||
      extname(output.outputPath).toLowerCase() !== extension
    ) {
      issues.push({
        code: CODES.outputPath,
        nodeId: output.id,
        message: `The export must be a${extension === ".mp4" ? "n" : ""} ${extension} file inside the project's export folder.`,
      });
    }
    if (
      output.still !== undefined &&
      graph.durationUs > 0 &&
      output.still.atUs >= graph.durationUs
    ) {
      issues.push({
        code: CODES.outputPath,
        nodeId: output.id,
        message: "The frame to save is after the end of the timeline.",
      });
    }
  }
  return issues;
}
