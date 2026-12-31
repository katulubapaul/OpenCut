import type { RenderGraph, RenderNode, TrimNode } from "./graph.js";

/*
 * Rendering long Timelines in parts. FFmpeg opens every input of a filter graph at once
 * and buffers frames for each, so memory grows with the number of Clips and Transitions:
 * about 85 MB per Clip and 280 MB per Transition at 1080p, 15 GB for 58 Transitions.
 * A graph with more inputs than a budget is split into parts of whole seconds, each with
 * only the inputs it shows. The parts' pictures are encoded separately and joined without
 * re-encoding, and the sound is rendered once for the whole Timeline.
 *
 * Parts end on whole seconds, which are whole frames at every supported frame rate, and
 * never inside a Transition, so each Transition is drawn whole in one part.
 */

export interface RenderPart {
  readonly startUs: number;
  readonly endUs: number;
}

/** Inputs a graph reads at most in one part. */
export const PART_INPUT_BUDGET = 12;

const SECOND = 1_000_000;

function trimSpan(trim: TrimNode): RenderPart {
  return { startUs: trim.timelineStartUs, endUs: trim.timelineStartUs + trim.timelineDurationUs };
}

/** Picture inputs of a graph (its video trims), with their Timeline spans. */
function pictureTrims(graph: RenderGraph): TrimNode[] {
  const used = new Set(graph.nodes.flatMap((node) => (node.type === "place" ? [node.input] : [])));
  return graph.nodes.filter((node): node is TrimNode => node.type === "trim" && used.has(node.id));
}

/**
 * The parts to render a graph in: one part when it is small enough, otherwise parts of
 * whole seconds that each read at most `budget` picture inputs where possible.
 */
export function planParts(graph: RenderGraph, budget = PART_INPUT_BUDGET): RenderPart[] {
  const duration = graph.durationUs;
  const trims = pictureTrims(graph);
  if (trims.length <= budget) return [{ startUs: 0, endUs: duration }];
  const windows = graph.nodes.flatMap((node) =>
    node.type === "transition" ? [{ startUs: node.startUs, endUs: node.endUs }] : [],
  );
  const insideTransition = (timeUs: number) =>
    windows.some((window) => timeUs > window.startUs && timeUs < window.endUs);
  const inputsIn = (startUs: number, endUs: number) =>
    trims.filter((trim) => {
      const span = trimSpan(trim);
      return span.startUs < endUs && span.endUs > startUs;
    }).length;
  const parts: RenderPart[] = [];
  let start = 0;
  while (start < duration) {
    let end: number | null = null;
    for (let candidate = start + SECOND; candidate < duration; candidate += SECOND) {
      if (insideTransition(candidate)) continue;
      if (end !== null && inputsIn(start, candidate) > budget) break;
      end = candidate;
    }
    if (end === null || inputsIn(start, duration) <= budget) end = duration;
    parts.push({ startUs: start, endUs: end });
    start = end;
  }
  return parts;
}

/**
 * The picture of a graph between `startUs` and `endUs`, as a graph of its own starting at
 * time 0: only the nodes that show then, trimmed to the part. Sound is left out; it is
 * rendered once for the whole graph.
 */
export function partGraph(graph: RenderGraph, part: RenderPart): RenderGraph {
  const { startUs, endUs } = part;
  const length = endUs - startUs;
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const kept = new Map<string, RenderNode>();
  /** Picture nodes left out of the part, mapped to the node they drew over. */
  const skipped = new Map<string, string>();
  const baseOf = (id: string): string => {
    let current = id;
    while (skipped.has(current)) current = skipped.get(current) ?? current;
    return current;
  };

  for (const node of graph.nodes) {
    switch (node.type) {
      case "canvas":
        kept.set(node.id, { ...node, durationUs: length });
        break;
      case "trim": {
        const from = Math.max(node.timelineStartUs, startUs);
        const to = Math.min(node.timelineStartUs + node.timelineDurationUs, endUs);
        if (to <= from) break;
        const source = byId.get(node.input);
        const still = source?.type === "source" && source.mediaKind === "image";
        const rate = node.sourceDurationUs / node.timelineDurationUs;
        const skippedUs = from - node.timelineStartUs;
        kept.set(node.id, {
          ...node,
          sourceStartUs: still
            ? node.sourceStartUs
            : node.sourceStartUs + Math.round(skippedUs * rate),
          sourceDurationUs: still
            ? Math.max(1, to - from)
            : Math.max(1, Math.round((to - from) * rate)),
          timelineStartUs: from - startUs,
          timelineDurationUs: to - from,
        });
        break;
      }
      case "overlay": {
        const from = Math.max(node.startUs, startUs);
        const to = Math.min(node.endUs, endUs);
        const place = byId.get(node.layer);
        if (to <= from || place?.type !== "place" || !kept.has(place.input)) {
          skipped.set(node.id, node.base);
          break;
        }
        kept.set(node.layer, place);
        kept.set(node.id, {
          ...node,
          base: baseOf(node.base),
          startUs: from - startUs,
          endUs: to - startUs,
        });
        break;
      }
      case "transition": {
        if (node.endUs <= startUs || node.startUs >= endUs) {
          skipped.set(node.id, node.base);
          break;
        }
        for (const side of [node.from, node.to]) {
          const place = side === null ? undefined : byId.get(side);
          if (place?.type === "place") kept.set(place.id, place);
        }
        kept.set(node.id, {
          ...node,
          base: baseOf(node.base),
          startUs: node.startUs - startUs,
          endUs: node.endUs - startUs,
        });
        break;
      }
      case "zoom": {
        const from = Math.max(node.startUs, startUs);
        const to = Math.min(node.endUs, endUs);
        if (to <= from) {
          skipped.set(node.id, node.base);
          break;
        }
        kept.set(node.id, {
          ...node,
          base: baseOf(node.base),
          clipStartUs: node.clipStartUs - startUs,
          clipEndUs: node.clipEndUs - startUs,
          startUs: from - startUs,
          endUs: to - startUs,
        });
        break;
      }
      case "blur": {
        const from = Math.max(node.startUs, startUs);
        const to = Math.min(node.endUs, endUs);
        if (to <= from) {
          skipped.set(node.id, node.base);
          break;
        }
        kept.set(node.id, {
          ...node,
          base: baseOf(node.base),
          startUs: from - startUs,
          endUs: to - startUs,
        });
        break;
      }
      case "text": {
        const items = node.items.flatMap((item) => {
          const from = Math.max(item.startUs, startUs);
          const to = Math.min(item.endUs, endUs);
          return to <= from ? [] : [{ ...item, startUs: from - startUs, endUs: to - startUs }];
        });
        if (items.length === 0) {
          skipped.set(node.id, node.base);
          break;
        }
        kept.set(node.id, { ...node, base: baseOf(node.base), items });
        break;
      }
      case "encode":
        kept.set(node.id, { ...node, video: baseOf(node.video) });
        break;
      case "mix":
        kept.set(node.id, { ...node, inputs: [], durationUs: length });
        break;
      case "source":
      case "drawn":
      case "place":
      case "audio":
        break;
    }
  }
  // Sources of the trims that remain.
  for (const node of kept.values()) {
    if (node.type !== "trim") continue;
    const source = byId.get(node.input);
    if (source !== undefined) kept.set(source.id, source);
  }
  return {
    ...graph,
    durationUs: length,
    nodes: graph.nodes.flatMap((node) => {
      const part = kept.get(node.id);
      return part === undefined ? [] : [part];
    }),
  };
}

/** Index of the frame shown at `atUs`, kept inside a graph of `durationUs`. */
export function frameIndexAt(atUs: number, durationUs: number, fps: number): number {
  const last = Math.max(0, Math.ceil((durationUs * fps) / SECOND) - 1);
  // The allowance (a few microseconds) keeps a frame's start, rounded down to the
  // microsecond, on that frame.
  return Math.min(last, Math.max(0, Math.floor((atUs * fps) / SECOND + 1e-4)));
}

/**
 * A graph that saves the frame shown at `atUs` as a picture at `outputPath`, as the
 * export would draw it. It is the part of the graph around that frame, from the whole
 * second before it to the whole second after it, widened to whole Transitions it
 * touches. Whole seconds are whole frames at every supported frame rate, so the part
 * samples the same frames as the full export, and Transitions are drawn whole, with the
 * same progress per frame.
 */
export function stillGraph(graph: RenderGraph, atUs: number, outputPath: string): RenderGraph {
  const { fps } = graph.preset;
  const frame = frameIndexAt(atUs, graph.durationUs, fps);
  const frameStartUs = (frame * SECOND) / fps;
  const frameEndUs = ((frame + 1) * SECOND) / fps;
  let startUs = Math.floor(frameStartUs / SECOND) * SECOND;
  let endUs = Math.ceil(frameEndUs / SECOND) * SECOND;
  // Widening can reach another Transition, so repeat until nothing changes.
  for (let changed = true; changed;) {
    changed = false;
    for (const node of graph.nodes) {
      if (node.type !== "transition" || node.endUs <= startUs || node.startUs >= endUs) continue;
      const from = Math.min(startUs, Math.floor(node.startUs / SECOND) * SECOND);
      const to = Math.max(endUs, Math.ceil(node.endUs / SECOND) * SECOND);
      if (from !== startUs || to !== endUs) changed = true;
      startUs = from;
      endUs = to;
    }
  }
  endUs = Math.min(endUs, graph.durationUs);
  const part = partGraph(graph, { startUs, endUs });
  return {
    ...part,
    nodes: part.nodes.map((node) =>
      node.type === "encode"
        ? {
            ...node,
            outputPath,
            still: { atUs: Math.round(((frame - (startUs * fps) / SECOND) * SECOND) / fps) },
          }
        : node,
    ),
  };
}

/** The concat list that joins part files (by name, in the same folder) in order. */
export function concatList(names: readonly string[]): string {
  return `ffconcat version 1.0\n${names.map((name) => `file '${name.replace(/'/g, "'\\''")}'`).join("\n")}\n`;
}
