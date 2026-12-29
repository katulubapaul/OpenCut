import { useEffect, useRef } from "react";

import {
  context2d,
  CYCLE_MS,
  drawFrame,
  loadSamples,
  STILL_PROGRESS,
  THUMB_HEIGHT,
  THUMB_WIDTH,
} from "./transition-thumbnail-draw.js";

/* A picker thumbnail: a still frame that plays while hovered or focused. */

export function TransitionThumbnail({ kind, playing }: { kind: string; playing: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = ref.current;
    // Without sample pictures there is nothing to draw; the name still shows.
    if (element === null || loadSamples() === null) return;
    const target = context2d(element) as CanvasRenderingContext2D | null;
    if (target === null) return;
    if (!playing) {
      drawFrame(target, kind, STILL_PROGRESS);
      return;
    }
    let frame = 0;
    const started = performance.now();
    const step = (now: number) => {
      // Play the Transition, then hold the end for a moment before starting again.
      const phase = ((now - started) % CYCLE_MS) / CYCLE_MS;
      drawFrame(target, kind, Math.min(1, phase / 0.75));
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [kind, playing]);
  return (
    <canvas
      ref={ref}
      className="transition-thumb"
      width={THUMB_WIDTH}
      height={THUMB_HEIGHT}
      aria-hidden="true"
    />
  );
}
