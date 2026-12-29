import { createWebGlTransitionDrawing, type TransitionDrawing } from "@opencut/preview-engine";
import { transitionKind } from "@opencut/transitions";
import { useEffect, useRef } from "react";

/*
 * Animated previews of Transition Kinds for the picker (Requirements 1.2, 10.4). Two
 * small sample pictures are blended with the Preview's own WebGL transitions, so each
 * thumbnail shows what the Transition will look like. A thumbnail shows one still frame
 * and plays only while hovered or focused, so the picker stays calm (and still for
 * Creators who ask for reduced motion). Without WebGL it shows a plain cross-fade, and
 * without OffscreenCanvas only the name.
 */

export const THUMB_WIDTH = 96;
export const THUMB_HEIGHT = 54;
const CYCLE_MS = 1_600;
/**
 * The still frame, a third of the way through: halfway, some kinds (circle crop, fade
 * through black) are a blank colour.
 */
const STILL_PROGRESS = 0.35;

interface Samples {
  readonly a: OffscreenCanvas;
  readonly b: OffscreenCanvas;
  readonly drawing: TransitionDrawing | null;
}

let samples: Samples | null | undefined;

/** An offscreen canvas; null where there is none (tests, very old browsers). */
function canvas(width: number, height: number): OffscreenCanvas | null {
  return typeof OffscreenCanvas === "function" ? new OffscreenCanvas(width, height) : null;
}

type Context2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function context2d(target: OffscreenCanvas | HTMLCanvasElement): Context2D | null {
  try {
    return target.getContext("2d") as Context2D | null;
  } catch {
    return null;
  }
}

/** A sample picture: a gradient sky with a sun and hills, in warm or cool colours. */
function paintSample(context: Context2D, warm: boolean): void {
  const sky = context.createLinearGradient(0, 0, 0, THUMB_HEIGHT);
  sky.addColorStop(0, warm ? "#ff9a5a" : "#3a7bd5");
  sky.addColorStop(1, warm ? "#ffd66b" : "#7fd3ff");
  context.fillStyle = sky;
  context.fillRect(0, 0, THUMB_WIDTH, THUMB_HEIGHT);
  context.fillStyle = warm ? "#fff3c4" : "#ffffff";
  context.beginPath();
  context.arc(warm ? 70 : 24, 18, 9, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = warm ? "#c2452d" : "#1d5b3a";
  context.beginPath();
  context.moveTo(0, THUMB_HEIGHT);
  context.quadraticCurveTo(30, 26, 60, 44);
  context.quadraticCurveTo(80, 34, THUMB_WIDTH, 40);
  context.lineTo(THUMB_WIDTH, THUMB_HEIGHT);
  context.fill();
}

function loadSamples(): Samples | null {
  if (samples !== undefined) return samples;
  const a = canvas(THUMB_WIDTH, THUMB_HEIGHT);
  const b = canvas(THUMB_WIDTH, THUMB_HEIGHT);
  const ca = a === null ? null : context2d(a);
  const cb = b === null ? null : context2d(b);
  if (a === null || b === null || ca === null || cb === null) {
    samples = null;
    return null;
  }
  paintSample(ca, true);
  paintSample(cb, false);
  let drawing: TransitionDrawing | null = null;
  try {
    drawing = createWebGlTransitionDrawing({
      createCanvas: (width, height) => new OffscreenCanvas(width, height),
    });
  } catch {
    drawing = null;
  }
  samples = { a, b, drawing };
  return samples;
}

/** Draws `kind` at `progress` (0 start, 1 end) onto `target`. */
export function drawFrame(target: CanvasRenderingContext2D, kind: string, progress: number): void {
  const loaded = loadSamples();
  if (loaded === null) return;
  const xfade = transitionKind(kind)?.xfade ?? "fade";
  const blended =
    loaded.drawing?.blend({
      xfade,
      ffmpegProgress: 1 - progress,
      from: loaded.a,
      to: loaded.b,
      width: THUMB_WIDTH,
      height: THUMB_HEIGHT,
      alpha: false,
    }) ?? null;
  target.globalAlpha = 1;
  if (blended !== null) {
    target.drawImage(blended as CanvasImageSource, 0, 0);
    return;
  }
  target.drawImage(loaded.a, 0, 0);
  target.globalAlpha = progress;
  target.drawImage(loaded.b, 0, 0);
  target.globalAlpha = 1;
}

export function TransitionThumbnail({ kind, playing }: { kind: string; playing: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = ref.current;
    const target =
      element === null ? null : (context2d(element) as CanvasRenderingContext2D | null);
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
