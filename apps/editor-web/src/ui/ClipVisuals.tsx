import type { ClipV1, MediaJobV1 } from "@opencut/contracts";
import { useEffect, useRef, useState } from "react";

import type { WaveformPeaks } from "../api/responses.js";
import { useEditor, useEditorState } from "./editor-context.js";

/*
 * Pictures inside Timeline clips: a waveform for audio and a thumbnail strip for video.
 * Both are decorative (the clip's accessible name says what it is) and never take
 * pointer events, so dragging and trimming work as before.
 */

/** Update time of the newest completed job of this kind for the asset, if any. */
function useCompletedJob(
  assetId: string | null,
  operation: MediaJobV1["operation"],
): string | undefined {
  return useEditorState((state) => {
    if (assetId === null) return undefined;
    let latest: string | undefined;
    for (const job of state.mediaJobs) {
      if (job.assetId !== assetId || job.operation !== operation || job.status !== "completed")
        continue;
      if (latest === undefined || latest < job.updatedAt) latest = job.updatedAt;
    }
    return latest;
  });
}

/** Canvases wider than this are drawn at this width and stretched, to stay within limits. */
const MAX_CANVAS_CSS_PX = 4096;

/**
 * Min and max of the peaks between two source times, as fractions of full scale
 * (-1 to 1). Exported for tests.
 */
export function peakRange(
  peaks: WaveformPeaks,
  fromUs: number,
  toUs: number,
): { min: number; max: number } | null {
  const perSecond = peaks.sample_rate / peaks.samples_per_pixel;
  const first = Math.max(0, Math.floor((fromUs / 1_000_000) * perSecond));
  const last = Math.min(
    peaks.length,
    Math.max(first + 1, Math.ceil((toUs / 1_000_000) * perSecond)),
  );
  if (first >= last) return null;
  let min = 0;
  let max = 0;
  for (let index = first; index < last; index += 1) {
    const low = peaks.data[index * 2] ?? 0;
    const high = peaks.data[index * 2 + 1] ?? 0;
    if (low < min) min = low;
    if (high > max) max = high;
  }
  return { min: min / 32_768, max: max / 32_767 };
}

/** The loudest sample in the peaks, as a fraction of full scale. */
function loudest(peaks: WaveformPeaks): number {
  let peak = 0;
  for (const value of peaks.data) {
    const level = Math.abs(value) / 32_768;
    if (level > peak) peak = level;
  }
  return peak;
}

export function ClipWaveform({ clip, widthPx }: { clip: ClipV1; widthPx: number }) {
  const { store } = useEditor();
  const version = useCompletedJob(clip.assetId, "waveform");
  const [peaks, setPeaks] = useState<WaveformPeaks | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (clip.assetId === null || version === undefined) return;
    let current = true;
    void store.waveform(clip.assetId, version).then((loaded) => {
      if (current) setPeaks(loaded);
    });
    return () => {
      current = false;
    };
  }, [store, clip.assetId, version]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null || peaks === null) return;
    const cssWidth = Math.max(1, Math.min(MAX_CANVAS_CSS_PX, Math.round(widthPx)));
    const cssHeight = canvas.clientHeight || 30;
    const ratio = Math.min(2, globalThis.devicePixelRatio || 1);
    canvas.width = Math.round(cssWidth * ratio);
    canvas.height = Math.round(cssHeight * ratio);
    const context = canvas.getContext("2d");
    if (context === null) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "rgba(255, 255, 255, 0.5)";
    const middle = canvas.height / 2;
    // Scale to the file's loudest point, so quiet recordings are still readable. This is
    // only for display; the audio is unchanged.
    const scale = 0.9 / Math.max(loudest(peaks), 0.05);
    const columns = canvas.width;
    const perColumnUs = clip.sourceDurationUs / columns;
    for (let x = 0; x < columns; x += 1) {
      const from = clip.sourceStartUs + x * perColumnUs;
      const range = peakRange(peaks, from, from + perColumnUs);
      if (range === null) continue;
      const top = middle - Math.min(1, range.max * scale) * middle;
      const bottom = middle - Math.max(-1, range.min * scale) * middle;
      context.fillRect(x, top, 1, Math.max(1, bottom - top));
    }
  }, [peaks, widthPx, clip.sourceStartUs, clip.sourceDurationUs]);

  if (peaks === null) return null;
  return (
    <canvas
      ref={canvasRef}
      className="timeline-waveform"
      data-testid={`waveform-${clip.id}`}
      aria-hidden="true"
    />
  );
}

export function ClipFilmstrip({ clip }: { clip: ClipV1 }) {
  const { store } = useEditor();
  const version = useCompletedJob(clip.assetId, "thumbnail");
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (clip.assetId === null || version === undefined) return;
    let current = true;
    void store.thumbnailUrl(clip.assetId).then((link) => {
      if (current) setUrl(link);
    });
    return () => {
      current = false;
    };
  }, [store, clip.assetId, version]);

  if (url === null) return null;
  return (
    <span
      className="timeline-filmstrip"
      data-testid={`filmstrip-${clip.id}`}
      aria-hidden="true"
      style={{ backgroundImage: `url("${url}")` }}
    />
  );
}
